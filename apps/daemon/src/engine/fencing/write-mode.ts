/**
 * engine/fencing/write-mode —— 运行时写态控制器（ARCH-02 I6：宿主/平台不可达只读禁写）
 *
 * 规格依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md §2 I6 / §3 A6,B6,C1 / 制作人裁决 R3
 *   - 接管/恢复顺序对齐 ARCH-01：read-only(host_unreachable|fenced) → takeover_reconcile（仍禁写）
 *     → 对账通过（链校验 + 平台可读）→ read-write；对账失败保持只读（fail-closed）。
 *
 * 覆盖写面：
 *   1. 平台写（createGatedPlatform via PlatformWriteFence / WriteModeGate）→ 0 底层写；
 *   2. 公司 git 写/推（company-commit / reports-commit / merge git push）→ 0 commit/push；
 *   3. 台账「已发生」类事件（GATE_PASS / MERGE / CLOSE）→ 0 落账（ESCALATE 审计仍可落账）；
 *   4. 状态持久化至 daemon_kv `runtime.write_mode`，供门户（:8800）与监控面（:8791）跨进程观测。
 *
 * 纪律：不新增事件词（审计复用既有 ESCALATE）；不改 SQLite schema；不改契约包。
 */
import type { ClassifiedError, EventRecord, FlowPlatform } from '@studio-next/contract'
import { DEFAULT_FLOW_TABLE, flowAnchors, resolveTicketFlow, type FlowTable } from '@studio-next/core'
import { verifyEventsChain, type Ledger } from '@studio-next/store'
import type { CommitFenceGrant, CommitFenceGuard } from '../company-commit/types.ts'
import type { PlatformFenceGrant, PlatformWriteFence } from '../tools/gated-platform.ts'
import { makeUlid } from '../tools/id.ts'

export type ReadOnlyReason = 'host_unreachable' | 'fenced' | 'takeover_reconcile'

export type WriteMode =
  | { readonly mode: 'read-write' }
  | {
      readonly mode: 'read-only'
      readonly reason: ReadOnlyReason
      readonly since: number
      readonly detail: string
    }

/** 已发生类事件：只读态一律禁落账（避免在宿主不可达或未对账期间制造既成事实） */
export const OCCURRED_EVENTS: ReadonlySet<string> = new Set(['GATE_PASS', 'MERGE', 'CLOSE'])

/** daemon_kv 持久化键（不改 SQLite schema，门户/面板跨进程只读观测同源） */
export const WRITE_MODE_KV_KEY = 'runtime.write_mode'

/** 连续探测失败切只读阈值环境变量（缺省 1；正整数） */
export const HOST_UNREACHABLE_THRESHOLD_ENV = 'STUDIO_HOST_UNREACHABLE_THRESHOLD'

export interface WriteModeAuditEntry {
  readonly at: number
  readonly action: 'transition' | 'blocked' | 'reconcile_failed'
  readonly from: string
  readonly to: string
  readonly reason?: ReadOnlyReason
  readonly op?: string
  readonly detail: string
}

export interface WriteModeControllerOptions {
  readonly owner?: string
  readonly leaseId?: string
  readonly ledger?: Pick<Ledger, 'kvGet' | 'kvSet' | 'appendEvent'>
  readonly company?: string
  readonly dept?: string
  readonly actor?: string
  readonly clock?: () => number
  readonly makeId?: (ts: number) => string
  readonly log?: (line: string) => void
  /** 连续宿主/平台失败多少次切 host_unreachable（缺省读 env 或 1） */
  readonly unreachableThreshold?: number
  /** 初始态（缺省 read-write） */
  readonly initial?: WriteMode
}

function stallReadOnly(reason: ReadOnlyReason, op: string, detail: string): Error & ClassifiedError {
  const err = new Error(`STALL/write-mode-read-only:${reason}:${op}：${detail}`) as Error & ClassifiedError
  err.category = 'STALL'
  err.subcause = `write-mode-read-only:${reason}`
  err.detail = detail
  return err
}

export function parseUnreachableThreshold(envValue?: string): number {
  if (envValue === undefined || envValue.trim() === '') return 1
  const n = Number.parseInt(envValue.trim(), 10)
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 1
}

function parseWriteModeJson(raw: string): WriteMode | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const o = parsed as Record<string, unknown>
  if (o['mode'] === 'read-write') return { mode: 'read-write' }
  if (o['mode'] === 'read-only') {
    const reason = o['reason']
    if (reason !== 'host_unreachable' && reason !== 'fenced' && reason !== 'takeover_reconcile') return null
    const since = typeof o['since'] === 'number' && Number.isFinite(o['since']) ? o['since'] : 0
    const detail = typeof o['detail'] === 'string' ? o['detail'] : ''
    return { mode: 'read-only', reason, since, detail }
  }
  return null
}

/** 从 daemon_kv 读取持久化写态（缺失→read-write；损坏→fail-closed read-only） */
export function readPersistedWriteMode(ledger: Pick<Ledger, 'kvGet'>): WriteMode {
  let raw: string | null
  try {
    raw = ledger.kvGet(WRITE_MODE_KV_KEY)
  } catch {
    return { mode: 'read-only', reason: 'host_unreachable', since: 0, detail: '台账写态读取失败（fail-closed 只读）' }
  }
  if (raw === null || raw.trim() === '') return { mode: 'read-write' }
  const parsed = parseWriteModeJson(raw)
  if (parsed === null) {
    return { mode: 'read-only', reason: 'host_unreachable', since: 0, detail: '持久化写态 JSON 损坏（fail-closed 只读）' }
  }
  return parsed
}

function modeLabel(m: WriteMode): string {
  return m.mode === 'read-write' ? 'read-write' : `read-only(${m.reason})`
}

function safeNote(text: string): string {
  return text.replace(/[;\r\n]/g, '，').slice(0, 300)
}

/**
 * 写态控制器（单点状态机 + 持久化 + 审计留痕 + 各写口适配）
 */
export class WriteModeController {
  private state: WriteMode
  private tokenSeq = 1
  private consecutiveHostFailures = 0
  private readonly owner: string
  private readonly leaseId: string
  private readonly threshold: number
  private readonly clock: () => number
  private readonly makeId: (ts: number) => string
  private readonly log: (line: string) => void
  private readonly ledger?: Pick<Ledger, 'kvGet' | 'kvSet' | 'appendEvent'>
  private readonly company?: string
  private readonly dept: string
  private readonly actor: string
  private readonly audits: WriteModeAuditEntry[] = []

  constructor(opts: WriteModeControllerOptions = {}) {
    this.owner = opts.owner ?? 'daemon'
    this.leaseId = opts.leaseId ?? 'write-mode-local'
    this.threshold = Math.max(
      1,
      Math.trunc(opts.unreachableThreshold ?? parseUnreachableThreshold(process.env[HOST_UNREACHABLE_THRESHOLD_ENV])),
    )
    this.clock = opts.clock ?? ((): number => Date.now())
    this.makeId = opts.makeId ?? makeUlid
    this.log = opts.log ?? ((): void => {})
    if (opts.ledger !== undefined) this.ledger = opts.ledger
    if (opts.company !== undefined) this.company = opts.company
    this.dept = opts.dept ?? 'departments/系统'
    this.actor = opts.actor ?? 'daemon'
    if (opts.initial !== undefined) {
      this.state = opts.initial
      this.persist()
    } else if (this.ledger !== undefined) {
      let raw: string | null = null
      let readFailed = false
      try {
        raw = this.ledger.kvGet(WRITE_MODE_KV_KEY)
      } catch {
        readFailed = true
      }
      if (readFailed) {
        this.state = {
          mode: 'read-only',
          reason: 'host_unreachable',
          since: this.clock(),
          detail: '启动读取持久化写态失败（fail-closed 只读）',
        }
        this.consecutiveHostFailures = this.threshold
        this.log(`[write-mode] 启动读 kv 失败，保持只读：${this.state.detail}`)
      } else if (raw === null || raw.trim() === '') {
        this.state = { mode: 'read-write' }
        this.persist()
      } else {
        const parsed = parseWriteModeJson(raw)
        if (parsed === null) {
          this.state = {
            mode: 'read-only',
            reason: 'host_unreachable',
            since: this.clock(),
            detail: '启动持久化写态 JSON 损坏（fail-closed 只读）',
          }
          this.consecutiveHostFailures = this.threshold
          this.log(`[write-mode] 启动持久化写态损坏，保持只读：${this.state.detail}`)
        } else {
          this.state = parsed
          if (parsed.mode === 'read-only') {
            if (parsed.reason === 'host_unreachable') {
              this.consecutiveHostFailures = this.threshold
            }
            this.log(`[write-mode] 启动恢复既有只读态：${modeLabel(parsed)}（须经 takeover_reconcile 对账通过才恢复写）`)
          }
        }
      }
    } else {
      this.state = { mode: 'read-write' }
    }
  }

  current(): WriteMode {
    return this.state
  }

  isReadOnly(): boolean {
    return this.state.mode === 'read-only'
  }

  auditTrail(): readonly WriteModeAuditEntry[] {
    return [...this.audits]
  }

  private persist(): void {
    if (this.ledger === undefined) return
    try {
      this.ledger.kvSet(WRITE_MODE_KV_KEY, JSON.stringify(this.state))
    } catch (err) {
      this.log(`[write-mode] 写态落 kv 失败（不改变内存只读裁决）：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private emitAuditEvent(at: number, note: string): void {
    if (this.ledger === undefined || this.company === undefined) return
    try {
      const rec: EventRecord = {
        id: this.makeId(at),
        ts: at,
        company: this.company,
        issue: '-',
        event: 'ESCALATE',
        actor: this.actor,
        attempt: 1,
        level: 1,
        dept: this.dept,
        tokens: { input: 0 },
        note,
      }
      this.ledger.appendEvent(rec)
    } catch (err) {
      this.log(`[write-mode] 审计事件落账失败（已留内存审计）：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private transitionTo(next: WriteMode, at: number, detail: string): void {
    const prev = this.state
    const fromLabel = modeLabel(prev)
    const toLabel = modeLabel(next)
    this.state = next
    this.persist()
    this.audits.push({
      at,
      action: 'transition',
      from: fromLabel,
      to: toLabel,
      ...(next.mode === 'read-only' ? { reason: next.reason } : {}),
      detail,
    })
    if (fromLabel !== toLabel) {
      const tag = next.mode === 'read-only' ? `READ_ONLY;reason=${next.reason}` : 'RECOVERED'
      const note = `WRITE_MODE;${tag};from=${fromLabel};to=${toLabel};detail=${safeNote(detail)}`
      this.log(`[write-mode] ${fromLabel} → ${toLabel}：${detail}`)
      this.emitAuditEvent(at, note)
    }
  }

  markHostUnreachable(at: number, detail: string): void {
    this.consecutiveHostFailures = Math.max(this.consecutiveHostFailures, this.threshold)
    this.transitionTo({ mode: 'read-only', reason: 'host_unreachable', since: at, detail }, at, detail)
  }

  markFenced(at: number, detail: string): void {
    this.transitionTo({ mode: 'read-only', reason: 'fenced', since: at, detail }, at, detail)
  }

  /** 记录一次宿主/平台探测失败；达到阈值切 read-only(host_unreachable) */
  recordHostProbeFailure(at: number, detail: string): boolean {
    this.consecutiveHostFailures += 1
    if (this.consecutiveHostFailures >= this.threshold) {
      if (this.state.mode !== 'read-only' || this.state.reason !== 'host_unreachable') {
        this.markHostUnreachable(at, detail)
      }
      return true
    }
    return false
  }

  /**
   * 记录一次宿主/平台探测成功：重置失败计数。
   * 若此前处于 host_unreachable，禁止直接恢复 read-write——自动转入 takeover_reconcile（仍禁写）。
   */
  recordHostProbeSuccess(at: number, detail = 'host probe reachable'): boolean {
    this.consecutiveHostFailures = 0
    if (this.state.mode === 'read-only' && this.state.reason === 'host_unreachable') {
      this.beginTakeoverReconcile(at, detail)
      return true
    }
    return false
  }

  /** 宿主恢复后不得直接恢复写：先进入 takeover_reconcile（仍只读） */
  beginTakeoverReconcile(at: number, detail: string): void {
    this.transitionTo({ mode: 'read-only', reason: 'takeover_reconcile', since: at, detail }, at, detail)
  }

  /** 对账通过才允许恢复 read-write；未先进入 takeover_reconcile 或对账失败均保持只读（fail-closed） */
  async completeReconcile(
    reconcileFn: () => Promise<{ ok: boolean; detail: string }>,
    at: number = this.clock(),
  ): Promise<{ ok: boolean; detail: string }> {
    if (this.state.mode !== 'read-only' || this.state.reason !== 'takeover_reconcile') {
      const msg = '必须先进入 takeover_reconcile 才能完成对账恢复（fail-closed 拒直接恢复写）'
      this.audits.push({ at, action: 'reconcile_failed', from: modeLabel(this.state), to: modeLabel(this.state), detail: msg })
      return { ok: false, detail: msg }
    }
    let res: { ok: boolean; detail: string }
    try {
      res = await reconcileFn()
    } catch (err) {
      res = { ok: false, detail: err instanceof Error ? err.message : String(err) }
    }
    if (!res.ok) {
      const failDetail = `对账失败保持只读：${res.detail}`
      this.state = { mode: 'read-only', reason: 'takeover_reconcile', since: at, detail: failDetail }
      this.persist()
      this.audits.push({
        at,
        action: 'reconcile_failed',
        from: 'read-only(takeover_reconcile)',
        to: 'read-only(takeover_reconcile)',
        reason: 'takeover_reconcile',
        detail: failDetail,
      })
      this.emitAuditEvent(at, `WRITE_MODE;RECONCILE_FAILED;detail=${safeNote(res.detail)}`)
      return res
    }
    this.tokenSeq += 1
    this.consecutiveHostFailures = 0
    this.transitionTo({ mode: 'read-write' }, at, `takeover_reconcile 通过：${res.detail}`)
    return res
  }

  /** 写前总闸：只读态一律抛 STALL/write-mode-read-only:<reason> 并留审计 */
  assertWritable(op: string): PlatformFenceGrant {
    if (this.state.mode === 'read-only') {
      const at = this.clock()
      this.audits.push({
        at,
        action: 'blocked',
        from: modeLabel(this.state),
        to: modeLabel(this.state),
        reason: this.state.reason,
        op,
        detail: this.state.detail,
      })
      throw stallReadOnly(this.state.reason, op, this.state.detail)
    }
    return { token: this.tokenSeq, leaseId: this.leaseId, owner: this.owner }
  }

  /** 台账事件写入闸：只读态阻断已发生类事件（GATE_PASS / MERGE / CLOSE） */
  assertEventAllowed(eventName: string): void {
    if (this.state.mode === 'read-only' && OCCURRED_EVENTS.has(eventName)) {
      this.assertWritable(`event:${eventName}`)
    }
  }

  /** 守卫台账事件写入（非抛出式接口，兼容 spike/调用方） */
  appendEventGuarded(
    ledger: Pick<Ledger, 'appendEvent'>,
    event: EventRecord,
  ): { ok: true } | { ok: false; code: string; detail: string } {
    if (this.state.mode === 'read-only' && OCCURRED_EVENTS.has(event.event)) {
      const at = this.clock()
      this.audits.push({
        at,
        action: 'blocked',
        from: modeLabel(this.state),
        to: modeLabel(this.state),
        reason: this.state.reason,
        op: `event:${event.event}`,
        detail: this.state.detail,
      })
      return {
        ok: false,
        code: `write-mode-read-only:${this.state.reason}`,
        detail: `只读态(${this.state.reason})禁止落账已发生事件 ${event.event}：${this.state.detail}`,
      }
    }
    ledger.appendEvent(event)
    return { ok: true }
  }

  /** 适配/包装 createGatedPlatform 的 PlatformWriteFence：先验写态再验代次围栏 */
  asPlatformWriteFence(inner?: PlatformWriteFence): PlatformWriteFence {
    return {
      assertCurrent: (op: string): PlatformFenceGrant => {
        const own = this.assertWritable(op)
        return inner !== undefined ? inner.assertCurrent(op) : own
      },
      ...(inner?.checkTargetHighWater !== undefined
        ? { checkTargetHighWater: (grant: PlatformFenceGrant, op: string) => inner.checkTargetHighWater!(grant, op) }
        : {}),
      ...(inner?.onReceiptUnknown !== undefined ? { onReceiptUnknown: inner.onReceiptUnknown } : {}),
    }
  }

  /** 适配/包装 company-commit / reports-commit 的 CommitFenceGuard */
  asGitCommitFence(inner?: CommitFenceGuard): CommitFenceGuard {
    return {
      assertCurrent: (op: string): CommitFenceGrant => {
        const own = this.assertWritable(op)
        return inner !== undefined ? inner.assertCurrent(op) : own
      },
      ...(inner?.afterCommitHook !== undefined ? { afterCommitHook: inner.afterCommitHook } : {}),
    }
  }

  /** 守卫 git push（merge-run / company git push 通用）：只读态零 push */
  async pushGuarded<T extends { ok: boolean; note: string }>(
    op: string,
    pushFn: () => Promise<T>,
  ): Promise<T | { ok: false; code: string; note: string }> {
    if (this.state.mode === 'read-only') {
      const at = this.clock()
      this.audits.push({
        at,
        action: 'blocked',
        from: modeLabel(this.state),
        to: modeLabel(this.state),
        reason: this.state.reason,
        op,
        detail: this.state.detail,
      })
      return {
        ok: false,
        code: `write-mode-read-only:${this.state.reason}`,
        note: `只读态(${this.state.reason})禁止 ${op}：${this.state.detail}`,
      }
    }
    return pushFn()
  }
}

/**
 * ARCH-02 I6 真实对账执行体（只读查询，零写副作用）：
 *   1. events 哈希链完整校验；
 *   2. 平台只读探活（fields.schema）；
 *   3. 核查全部未收口 running 工时单与平台单态一致性：
 *      - 平台只读查询（platform.issues.get）失败/缺失/无 state → 状态不确定，拒绝恢复写；
 *      - 本地 ticket_mirror.state 与平台 live.state 不一致 → 平台单态漂移，拒绝恢复写；
 *      - 平台 live.state 偏离 running 工时单所处预期在途态（普通派工=dispatched，合并跑=approval；流未定义=不确定）→ 拒绝恢复写。
 * 任一漂移/不确定即返回 ok:false（调用方 completeReconcile 保持 RO 并落 ESCALATE 审计）。
 */
export async function reconcileWriteModeState(deps: {
  readonly ledger: Ledger
  readonly platform: FlowPlatform
  readonly flows?: FlowTable
}): Promise<{ ok: boolean; detail: string }> {
  const chain = verifyEventsChain(deps.ledger.db)
  if (!(chain.events >= 0)) {
    return { ok: false, detail: 'events 哈希链核验异常（拒绝恢复写）' }
  }
  const schema = await deps.platform.fields.schema()
  if (!Array.isArray(schema)) {
    return { ok: false, detail: '平台 schema 返回非数组（状态不确定，拒绝恢复写）' }
  }
  const running = deps.ledger.listWorkRecords().filter((r) => r.status === 'running' && r.ended_at === undefined)
  const flowTable = deps.flows ?? DEFAULT_FLOW_TABLE
  for (const rec of running) {
    let live
    try {
      live = await deps.platform.issues.get(rec.issue)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        detail: `running 工时单 ${rec.issue}#att${String(rec.attempt)} 平台只读查询失败（不确定，拒绝恢复写）：${msg}`,
      }
    }
    if (live === undefined || live === null || typeof live.state !== 'string' || live.state.trim() === '') {
      return {
        ok: false,
        detail: `running 工时单 ${rec.issue}#att${String(rec.attempt)} 平台单态缺失（不确定，拒绝恢复写）`,
      }
    }
    const mirror = deps.ledger.getTicketMirror(rec.issue)
    if (mirror !== undefined && mirror.state !== live.state) {
      return {
        ok: false,
        detail: `running 工时单 ${rec.issue}#att${String(rec.attempt)} 平台单态漂移（本地镜像=${mirror.state}，平台=${live.state}），拒绝恢复写`,
      }
    }
    const flow = resolveTicketFlow(flowTable, live.type, live.level)
    if (flow === undefined) {
      return {
        ok: false,
        detail: `running 工时单 ${rec.issue}#att${String(rec.attempt)} 状态流未定义（平台态=${live.state}，不确定，拒绝恢复写）`,
      }
    }
    const anchors = flowAnchors(flow)
    const ticketEvents = deps.ledger.queryEvents({ issue: rec.issue })
    const isMergeRun = ticketEvents.some(
      (e) => e.event === 'DISPATCH' && e.attempt === rec.attempt && (e.note ?? '').includes('merge-run'),
    )
    const expectedState = isMergeRun ? anchors.approval : anchors.dispatched
    if (live.state !== expectedState) {
      return {
        ok: false,
        detail: `running 工时单 ${rec.issue}#att${String(rec.attempt)} 平台单态漂移（预期=${expectedState}，平台=${live.state}），拒绝恢复写`,
      }
    }
  }
  return {
    ok: true,
    detail: `events=${String(chain.events)};schemaFields=${String(schema.length)};running=${String(running.length)}`,
  }
}
