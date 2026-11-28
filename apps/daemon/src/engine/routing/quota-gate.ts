/**
 * engine/routing/quota-gate —— 供给级配额门控接线（task-157 / FIX-03；docs/quality/supply-quota-gating.md §2）
 *
 * 纯逻辑在 core `supply/`（分类 supply/error-kind.ts、池状态机 supply/supply-quota.ts）；本件只做
 * daemon 侧接线，不持第二套状态机：
 *   §2.2 阻塞登记 `recordRoutedFailure`（launch 换源面＋harvest 回填面共用：源级冷却照旧登记，
 *        quota 类**另**记池阻塞并持久化 `model-routing.quota`）；
 *   §2.3 决策级门控 `quotaGateVerdict`（state-diff：dispatch 后、占泳道前；路由激活条件镜像 execute）；
 *   §2.4 探针生命周期（认领随门控／`settleQuotaProbe` 派发未成释放／`resolveRoutedPool` 成功放开）；
 *   §2.5 execute 级兜底记因在 router.ts `selectModelSource`；探针 DISPATCH 尾段 `quotaProbeNote`；
 *   §3 观测：`noteQuotaHold`（ESCALATE 每阻塞期一条，routingWarnings 去重）、`quotaHealthRows`。
 * 纪律：只认正向证据——无 reset 不延长阻塞（回退=源冷却，到期单探针收敛）；拿不准不 hold。
 */
import { tierOfExecutorName } from '@studio-next/adapters'
import type { EventRecord, IssueRecord, TicketId } from '@studio-next/contract'
import {
  claimQuotaProbe,
  classifySupplyError,
  errorKindNote,
  pruneSupplyQuota,
  quotaBlockOf,
  quotaPoolKeyOf,
  quotaPoolVerdict,
  quotaRecoveringBlockOf,
  recordQuotaBlock,
  releaseQuotaProbe,
  releaseQuotaProbesOf,
  resolveQuotaOpen,
  serializeSupplyQuotaState,
} from '@studio-next/core'
import type { ErrorClassification, ModelSourceSpec, QuotaWindow, QuotaWindowBlock, SupplyQuotaState, TierId } from '@studio-next/core'
import { resumeDispatchFace } from '../intents/relay-resume-faces.ts'
import type { ResumeDispatchPlan } from '../intents/relay-resume.ts'
import type { EventIndex } from '../sentinel/events-index.ts'
import type { EngineRuntime } from '../runtime/types.ts'
import { modelTierDispatchFace, resolveModelTier } from '../tier/model-tier.ts'
import { applyDispatchSelection } from '../work/dispatch-selection.ts'
import { COOLDOWN_DEFAULTS, emptyRoutingState, recordSourceFailure, serializeRoutingState, type FailureClass } from './router.ts'
import { adapterForSource, sameExecutorFamily, sourceExecutorFamilies } from './source-executor.ts'

/** daemon_kv 键（与 model-routing.state 并存、各自序列化；坏值保守重置为空=全开） */
export const SUPPLY_QUOTA_KV_KEY = 'model-routing.quota'

/** 被阻塞/探针在途的池（hold 载荷逐池一项；ESCALATE 逐池一条） */
export interface QuotaHoldPool {
  readonly provider: string
  readonly window: QuotaWindow
  readonly blockedUntil: number
  readonly resetAt?: number
  /** 恢复期他单探针在途（probe-other）时携带 */
  readonly probeTicket?: string
  /** 本档 sources 中属该池的路由源 id（选择序） */
  readonly sources: readonly string[]
}

/** 决策级 hold 载荷（TickReport.decisions[].quota；render 行签名去重） */
export interface QuotaHoldPayload {
  readonly tier: string
  /** 约束池（blockedUntil 最早者——日志行/决策主锚） */
  readonly provider: string
  readonly window: QuotaWindow
  readonly blockedUntil: number
  readonly resetAt?: number
  readonly probeTicket?: string
  readonly sources: readonly string[]
  readonly pools: readonly QuotaHoldPool[]
}

/** 门控判定：hold=拦（§2.3）；claimed=本单已认领恢复期探针并放行（§2.4） */
export interface QuotaGateOutcome {
  readonly hold?: QuotaHoldPayload
  readonly claimed: boolean
  /** claimed 时的认领池（本档 enabled 源里首个可认领池） */
  readonly claimPool?: string | undefined
}

/** healthz `routing.quota[]` 行形（只列有记录的池） */
export interface QuotaHealthRow {
  readonly provider: string
  readonly state: 'blocked' | 'recovering' | 'probe'
  readonly window: QuotaWindow
  readonly blockedUntil: number
  readonly resetAt?: number
  readonly probeTicket?: string
  /** 全档位 sources 中属该池的路由源 id（配置序） */
  readonly sources: readonly string[]
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** 池状态读取：supplyQuota（含单源档）优先，兼容只装 modelRouting 的旧单测桩 */
function quotaStateOf(rt: EngineRuntime): SupplyQuotaState | undefined {
  return rt.supplyQuota ?? rt.modelRouting?.quota
}

/** 池状态替换＋持久化（无变更=同一引用不落 kv；supplyQuota 与 modelRouting.quota 同步保单一事实源） */
function withQuota(rt: EngineRuntime, next: SupplyQuotaState): void {
  const current = quotaStateOf(rt)
  if (current === undefined || next === current) return
  if (rt.supplyQuota !== undefined) rt.supplyQuota = next
  if (rt.modelRouting !== undefined) rt.modelRouting.quota = next
  rt.ledger.kvSet(SUPPLY_QUOTA_KV_KEY, serializeSupplyQuotaState(next))
}

const hasProbeOf = (quota: SupplyQuotaState, ticket: TicketId): boolean =>
  Object.values(quota.pools).some((record) => record.probe?.ticket === ticket)

/** task-168：dsh 派工执行位判定（裸 dsh 或 dsh-high/dsh-mid/dsh-low 档位；排除 dsh-judge/kimi/agy/fake） */
export function isDshDispatchAdapter(name: string): boolean {
  return name === 'dsh' || tierOfExecutorName(name)?.family === 'dsh'
}

/** task-168：有效岗锚（事件索引优先；同拍定时岗物化写入 tickEvents 的 PATROL 在索引之后，补扫 tickEvents） */
export function effectiveJobAnchor(index: EventIndex, ticket: TicketId, tickEvents?: readonly EventRecord[]): string | undefined {
  const indexed = index.jobAnchorOf(ticket)
  if (indexed !== undefined || tickEvents === undefined) return indexed
  for (let i = tickEvents.length - 1; i >= 0; i -= 1) {
    const ev = tickEvents[i]
    if (ev === undefined || ev.event !== 'PATROL' || ev.issue !== ticket) continue
    const job = ev.note?.split(';').find((s) => s.startsWith('job='))?.slice('job='.length)
    if (job !== undefined && job !== '') return job
  }
  return undefined
}

/**
 * 路由源失败登记（§2.2；launch 换源面与 harvest 回填面唯一入口）：源级冷却照旧＋持久化；
 * quota 类另记池阻塞（`blockedUntil = resetAt ?? now + 源冷却Ms`，清该池探针认领）。
 * `ticket` 给定（收割面）且失败非 quota → 释放本单探针认领（§2.4：池停留恢复期，下一位再认领）。
 * 返回审计段素材：class/cooldownMs（既有 note 字段）＋ `note`=core `errorKindNote` 尾段。
 */
export function recordRoutedFailure(
  rt: EngineRuntime,
  source: ModelSourceSpec,
  err: unknown,
  at: number,
  ticket?: TicketId,
): { class: FailureClass; cooldownMs: number; note: string; cls: ErrorClassification } {
  const rec = recordSourceFailure(rt.modelRouting?.state ?? emptyRoutingState(), source, err, at)
  if (rt.modelRouting !== undefined) {
    rt.modelRouting.state = rec.state
    rt.ledger.kvSet('model-routing.state', serializeRoutingState(rec.state))
  }
  const quota = quotaStateOf(rt)
  if (quota !== undefined) {
    if (rec.cls.kind === 'quota') {
      withQuota(rt, recordQuotaBlock(quota, {
        pool: quotaPoolKeyOf(source.provider),
        window: rec.cls.quotaWindow ?? 'unknown',
        resetAt: rec.cls.resetAt,
        now: at,
        fallbackMs: rec.cooldownMs,
        sourceId: source.id,
        providerCode: rec.cls.providerCode,
      }))
    } else if (ticket !== undefined && hasProbeOf(quota, ticket)) {
      withQuota(rt, releaseQuotaProbesOf(quota, ticket))
    }
  }
  return { class: rec.class, cooldownMs: rec.cooldownMs, note: errorKindNote(rec.cls, { provider: source.provider }), cls: rec.cls }
}

/**
 * 非路由面（dsh-mid/dsh-high/dsh-low 或单源档）供给失败登记（task-168）：分类为 quota → 登记池阻塞
 * 并持久化 `model-routing.quota`（无 reset 回退 quota 缺省冷却 15m）；非 quota 且本单持探针 → 释放认领。
 */
export function recordSupplyQuotaFailure(
  rt: EngineRuntime,
  input: { readonly provider: string; readonly sourceId: string; readonly err: unknown; readonly at: number; readonly ticket?: TicketId },
): ErrorClassification {
  const cls = classifySupplyError(input.err, input.at)
  const quota = quotaStateOf(rt)
  if (quota === undefined) return cls
  if (cls.kind === 'quota') {
    withQuota(rt, recordQuotaBlock(quota, {
      pool: quotaPoolKeyOf(input.provider),
      window: cls.quotaWindow ?? 'unknown',
      resetAt: cls.resetAt,
      now: input.at,
      fallbackMs: COOLDOWN_DEFAULTS.quota.baseMs,
      sourceId: input.sourceId,
      providerCode: cls.providerCode,
    }))
  } else if (input.ticket !== undefined && hasProbeOf(quota, input.ticket)) {
    withQuota(rt, releaseQuotaProbesOf(quota, input.ticket))
  }
  return cls
}

/** 流异常直落 fault 面（绕过 finalizeHarvest）的配额/探针收口（task-168） */
export function recordHarvestFaultQuota(
  rt: EngineRuntime,
  entry: { ticket: TicketId; routedSourceId?: string; routedTier?: TierId; supplyProvider?: string; supplyTier?: TierId; foldTerminalError?: string },
  detail: string,
  at: number,
): void {
  const err = { message: entry.foldTerminalError ?? detail }
  if (rt.modelRouting !== undefined && entry.routedSourceId !== undefined && entry.routedTier !== undefined) {
    const source = rt.modelRouting.sources[entry.routedTier]?.find((s) => s.id === entry.routedSourceId)
    if (source !== undefined) {
      recordRoutedFailure(rt, source, err, at, entry.ticket)
      return
    }
  }
  if (entry.supplyProvider !== undefined && entry.supplyTier !== undefined) {
    recordSupplyQuotaFailure(rt, { provider: entry.supplyProvider, sourceId: `tier:${entry.supplyTier}`, err, at, ticket: entry.ticket })
    return
  }
  const quota = quotaStateOf(rt)
  if (quota !== undefined && hasProbeOf(quota, entry.ticket)) withQuota(rt, releaseQuotaProbesOf(quota, entry.ticket))
}

/** 供给池成功回填放开（§2.4：探针成功=删池记录=全开；池仍在阻塞期不动） */
export function resolveSupplyPool(rt: EngineRuntime, provider: string, at: number): void {
  const quota = quotaStateOf(rt)
  const pool = quotaPoolKeyOf(provider)
  if (quota === undefined || quota.pools[pool] === undefined) return
  if (quotaPoolVerdict(quota, pool, '', at) === 'blocked') return
  withQuota(rt, resolveQuotaOpen(quota, pool))
}

/**
 * 路由源成功回填后的池放开（§2.4：探针成功=删池记录=全开）。池仍在阻塞期（阻塞登记晚于本单
 * 派发）→ 在途旧单成功不是恢复证据，不动。
 */
export function resolveRoutedPool(rt: EngineRuntime, source: ModelSourceSpec, at: number): void {
  resolveSupplyPool(rt, source.provider, at)
}

/** 池级探针 DISPATCH 尾段＋派发即认领（§2.5；多源路由面与单源/tier 档位面共用） */
export function quotaProbeNoteForPool(rt: EngineRuntime, provider: string, ticket: TicketId, at: number): string {
  const quota = quotaStateOf(rt)
  if (quota === undefined) return ''
  const pool = quotaPoolKeyOf(provider)
  let next = quota
  for (const key of Object.keys(quota.pools)) {
    if (key !== pool && quota.pools[key]?.probe?.ticket === ticket) next = releaseQuotaProbe(next, key, ticket)
  }
  if (next.pools[pool]?.probe?.ticket !== ticket) next = claimQuotaProbe(next, pool, ticket, at)
  if (next !== quota) withQuota(rt, next)
  return next.pools[pool]?.probe?.ticket === ticket ? `;routing-quota-probe=1;routing-quota-pool=${pool}` : ''
}

/**
 * 探针派发 DISPATCH 尾段（§2.5；选中路由源后、launch 前调用）：
 * 委托 `quotaProbeNoteForPool` 完成「持票尾段 / 释放他池 / 派发即认领」。非探针=''。
 */
export function quotaProbeNote(rt: EngineRuntime, source: ModelSourceSpec, ticket: TicketId, at: number): string {
  return quotaProbeNoteForPool(rt, source.provider, ticket, at)
}

/**
 * 非路由面（dsh-mid/dsh-high/dsh-low 或单源档）execute 级兜底门控＋派发即认领（task-168）：
 * 直调 executeDispatch 或决策级门控未开时在此 fail-closed（零 budget reserve / 零 launch）；
 * 恢复期放行即经同一 core 转移 `claimQuotaProbe` 认领单探针并返回 DISPATCH 尾段。
 */
export function guardTierSupplyQuota(
  rt: EngineRuntime,
  input: { readonly provider: string | undefined; readonly tier: TierId; readonly adapterName: string; readonly ticket: TicketId; readonly at: number },
): { readonly ok: true; readonly probeNote: string } | { readonly ok: false; readonly detail: string } {
  if (input.provider === undefined || !isDshDispatchAdapter(input.adapterName)) return { ok: true, probeNote: '' }
  const quota = quotaStateOf(rt)
  if (quota === undefined) return { ok: true, probeNote: '' }
  const pool = quotaPoolKeyOf(input.provider)
  const verdict = quotaPoolVerdict(quota, pool, input.ticket, input.at)
  if (verdict === 'blocked') {
    const block = quotaBlockOf(quota, pool, input.at)
    const resetAt = block?.resetAt !== undefined ? `;resetAt=${iso(block.resetAt)}` : ''
    const until = iso(block?.blockedUntil ?? input.at)
    return {
      ok: false,
      detail: `MODEL_ROUTING_FAIL;tier=${input.tier};reason=ALL_SOURCES_UNAVAILABLE;tier=${input.tier} 全部源不可用（冷却/禁用/额度耗尽）：tier:${input.tier}:quota-window(window=${block?.window ?? 'unknown'}${resetAt};until=${until})（task-168 fail-closed 不降档）`,
    }
  }
  if (verdict === 'probe-other') {
    const holder = quota.pools[pool]?.probe?.ticket ?? 'n/a'
    return {
      ok: false,
      detail: `MODEL_ROUTING_FAIL;tier=${input.tier};reason=ALL_SOURCES_UNAVAILABLE;tier=${input.tier} 全部源不可用（冷却/禁用/额度耗尽）：tier:${input.tier}:quota-probe-pending(ticket=${holder})（task-168 fail-closed 不降档）`,
    }
  }
  return { ok: true, probeNote: quotaProbeNoteForPool(rt, input.provider, input.ticket, input.at) }
}

/** 派发未成（executeDispatch !ok）→ 释放本单全部探针认领（§2.4） */
export function settleQuotaProbe(rt: EngineRuntime, ticket: TicketId, ok: boolean): void {
  const quota = quotaStateOf(rt)
  if (ok || quota === undefined || !hasProbeOf(quota, ticket)) return
  withQuota(rt, releaseQuotaProbesOf(quota, ticket))
}

/**
 * 决策级门控（§2.3 + task-168 全入口统一）：覆盖多源路由面（dsh/executorArmed）与单源/tier 执行器面
 * （dsh-high/dsh-mid/dsh-low 及单源 dsh）——所有进入 state-diff dispatch 的入口（activity/mirror/
 * relay/resume/schedule/circuit half-open）均经此处先查供给池：
 *   - 任一可用源 open/probe-mine → 放行；
 *   - 恢复期可认领 → 本单认领探针后放行；
 *   - 否则 → HOLD_QUOTA_WAIT（不占泳道/不烧 attempt/不落 GATE_FAIL/不计断路连击）。
 * 链锁定到非源家族外置执行器（task-141 F3）或选择链拒派/人位未定 → 不拦（交 execute 级兜底）。
 */
export function quotaGateVerdict(
  rt: EngineRuntime,
  ticket: TicketId,
  issue: IssueRecord,
  personId: string | undefined,
  resumePlan: ResumeDispatchPlan | undefined,
  index: EventIndex,
  at: number,
  tickEvents?: readonly EventRecord[],
): QuotaGateOutcome | undefined {
  let quota = quotaStateOf(rt)
  if (quota === undefined || rt.catalog === undefined || personId === undefined) return undefined
  if (Object.keys(quota.pools).length === 0) return undefined
  withQuota(rt, pruneSupplyQuota(quota, at)) // TTL 修剪（§2.1）：到期池记录保留 24h 后忘记
  quota = quotaStateOf(rt)
  if (quota === undefined || Object.keys(quota.pools).length === 0) return undefined
  const tierResolve = resolveModelTier({
    ticket,
    assignee: issue.assignee,
    people: rt.people,
    jobAnchor: effectiveJobAnchor(index, ticket, tickEvents),
    jobTierOf: (id) => rt.ledger.getJob(id)?.model_tier,
  }, rt.config)
  if (tierResolve === undefined) return undefined
  const tierFallback = rt.registry.pick()
  if (tierFallback === undefined) return undefined
  const tierFace = modelTierDispatchFace(rt.registry, tierResolve.tier, tierFallback, rt.config.tierExecutors?.[tierResolve.tier])
  const resumeFace = resumePlan !== undefined ? resumeDispatchFace(rt.registry, resumePlan, tierFace?.adapter ?? tierFallback) : undefined
  const tierCandidate = resumeFace?.adapter ?? tierFace?.adapter ?? tierFallback
  const explicitSources = rt.modelRouting?.sources[tierResolve.tier]
  const executorArmed = (explicitSources ?? []).some((source) => source.executor !== undefined)
  let adapter = tierCandidate
  let chainLocked = false
  if (rt.deps.dispatchSelection !== undefined) {
    const sourceFamilies = sourceExecutorFamilies(explicitSources)
    const selectionDeps = sourceFamilies.size > 0 ? { ...rt.deps.dispatchSelection, sourceExecutors: sourceFamilies } : rt.deps.dispatchSelection
    const selection = applyDispatchSelection({ registry: rt.registry, deps: selectionDeps, ticket, personId, candidate: tierCandidate, resumeActive: resumeFace?.active === true })
    if (selection.kind === 'err') return undefined
    adapter = selection.adapter
    chainLocked = adapter !== tierCandidate
  }
  if (rt.modelRouting !== undefined && explicitSources !== undefined && explicitSources.length > 0 && (adapter.name === 'dsh' || executorArmed)) {
    if (chainLocked && executorArmed) {
      const sameFamily = explicitSources.some((source) => {
        const picked = adapterForSource(source, rt.registry, tierCandidate)
        return picked.kind === 'ok' && sameExecutorFamily(picked.value, adapter)
      })
      if (!sameFamily) return undefined // task-141 F3：选择链锁定外置执行器（非源家族），不按源池门控
    }
    return quotaHoldOf(explicitSources, tierResolve.tier, ticket, at, quota)
  }
  if (!isDshDispatchAdapter(adapter.name)) return undefined
  const tierSpec = rt.catalog.tiers().find((t) => t.tier === tierResolve.tier)
  if (tierSpec === undefined) return undefined
  const tierSource: ModelSourceSpec = {
    id: explicitSources?.[0]?.id ?? `tier:${tierSpec.tier}`,
    provider: tierSpec.provider,
    model: tierSpec.model,
    priority: 0,
    price: tierSpec.price,
  }
  return quotaHoldOf([tierSource], tierResolve.tier, ticket, at, quota)
}

/**
 * 逐源判定（纯函数；enabled 源按选择序）：任一源 open/probe-mine → 放行（undefined）；
 * 首个 probe-claimable 池 → 本单认领（claimed）；否则全部 blocked/probe-other → hold 载荷
 * （逐池一项，blockedUntil 升序；主锚=约束池）。池为空=undefined（不拦）。
 */
export function quotaHoldOf(
  sources: readonly ModelSourceSpec[],
  tier: string,
  ticket: TicketId,
  at: number,
  quota: SupplyQuotaState,
): QuotaGateOutcome | undefined {
  const ordered = sources.filter((source) => source.enabled !== false).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
  if (ordered.length === 0 || Object.keys(quota.pools).length === 0) return undefined
  const held = new Map<string, QuotaHoldPool>()
  let claimable: string | undefined
  for (const source of ordered) {
    const pool = quotaPoolKeyOf(source.provider)
    const verdict = quotaPoolVerdict(quota, pool, ticket, at)
    if (verdict === 'open' || verdict === 'probe-mine') return undefined
    if (verdict === 'probe-claimable') {
      claimable ??= pool
      continue
    }
    const block: QuotaWindowBlock | undefined = verdict === 'blocked' ? quotaBlockOf(quota, pool, at) : quotaRecoveringBlockOf(quota, pool)
    const probe = quota.pools[pool]?.probe
    const prev = held.get(pool)
    if (prev === undefined) {
      held.set(pool, {
        provider: pool,
        window: block?.window ?? 'unknown',
        blockedUntil: block?.blockedUntil ?? at,
        ...(block?.resetAt !== undefined ? { resetAt: block.resetAt } : {}),
        ...(verdict === 'probe-other' && probe !== undefined ? { probeTicket: probe.ticket } : {}),
        sources: [source.id],
      })
    } else if (!prev.sources.includes(source.id)) {
      held.set(pool, { ...prev, sources: [...prev.sources, source.id] })
    }
  }
  // 恢复期可认领池在前（execute 按选择序跳过阻塞池源、落到该池源=本单探针），即使他池仍阻塞
  if (claimable !== undefined) return { claimed: true, claimPool: claimable }
  if (held.size === 0) return undefined
  const pools = [...held.values()].sort((a, b) => a.blockedUntil - b.blockedUntil || a.provider.localeCompare(b.provider))
  const primary = pools[0]!
  return {
    claimed: false,
    hold: {
      tier,
      provider: primary.provider,
      window: primary.window,
      blockedUntil: primary.blockedUntil,
      ...(primary.resetAt !== undefined ? { resetAt: primary.resetAt } : {}),
      ...(primary.probeTicket !== undefined ? { probeTicket: primary.probeTicket } : {}),
      sources: primary.sources,
      pools,
    },
  }
}

/** 恢复期认领（§2.4；仅 `claimed` 结论后调用、池=本档源所在池；持久化） */
export function claimProbeFor(rt: EngineRuntime, ticket: TicketId, at: number, pool: string | undefined): boolean {
  const quota = quotaStateOf(rt)
  if (quota === undefined || pool === undefined) return false
  if (quotaPoolVerdict(quota, pool, ticket, at) !== 'probe-claimable') return false
  withQuota(rt, claimQuotaProbe(quota, pool, ticket, at))
  return true
}

/**
 * 阻塞期 ESCALATE（§3；每池每窗口每 resetAt 每 tier 一条——routingWarnings 去重键
 * `quota-hold|<pool>|<w>|<resetAt>|<tier>`；hold 无台账事件，本条=阻塞期唯一台账留痕）。返回落账条数。
 */
export function noteQuotaHold(rt: EngineRuntime, issue: IssueRecord, hold: QuotaHoldPayload, attempt: number, tickEvents: EventRecord[]): number {
  let emitted = 0
  for (const pool of hold.pools) {
    const key = `quota-hold|${pool.provider}|${pool.window}|${pool.resetAt ?? ''}|${hold.tier}`
    if (rt.routingWarnings.has(key)) continue
    rt.routingWarnings.add(key)
    emitted += 1
    rt.makeEvent('ESCALATE', issue, attempt, tickEvents, {
      note:
        `MODEL_ROUTING_QUOTA_HOLD;tier=${hold.tier};provider=${pool.provider};account=-;quotaWindow=${pool.window}` +
        `${pool.resetAt !== undefined ? `;resetAt=${iso(pool.resetAt)}` : ''};blockedUntil=${iso(pool.blockedUntil)}` +
        `${pool.probeTicket !== undefined ? `;probeTicket=${pool.probeTicket}` : ''};sources=${pool.sources.join(',')}` +
        `;ticket=${issue.id}（同池窗口未到：决策级 hold 不占泳道不烧 attempt；恢复期单探针——task-157）`,
    })
  }
  return emitted
}

/** healthz `routing.quota[]`（§3；只列有记录的池，provider 升序；now=引擎钟） */
export function quotaHealthRows(rt: EngineRuntime, now: number): QuotaHealthRow[] {
  const quota = quotaStateOf(rt)
  if (quota === undefined) return []
  const members = new Map<string, string[]>()
  for (const sources of Object.values(rt.modelRouting?.sources ?? {})) {
    for (const source of sources ?? []) {
      const ids = members.get(quotaPoolKeyOf(source.provider)) ?? []
      if (!ids.includes(source.id)) ids.push(source.id)
      members.set(quotaPoolKeyOf(source.provider), ids)
    }
  }
  const rows: QuotaHealthRow[] = []
  for (const provider of Object.keys(quota.pools)) {
    const block = quotaBlockOf(quota, provider, now) ?? quotaRecoveringBlockOf(quota, provider)
    const probe = quota.pools[provider]?.probe
    const leased = probe !== undefined && probe.leaseUntil > now
    let sources = members.get(provider)
    if (sources === undefined || sources.length === 0) {
      const tierIds = (rt.catalog?.tiers() ?? []).filter((t) => quotaPoolKeyOf(t.provider) === provider).map((t) => `tier:${t.tier}`)
      sources = tierIds.length > 0 ? tierIds : block !== undefined ? [block.sourceId] : []
    }
    rows.push({
      provider,
      state: block !== undefined && block.blockedUntil > now ? 'blocked' : leased ? 'probe' : 'recovering',
      window: block?.window ?? 'unknown',
      blockedUntil: block?.blockedUntil ?? 0,
      ...(block?.resetAt !== undefined ? { resetAt: block.resetAt } : {}),
      ...(leased ? { probeTicket: probe.ticket } : {}),
      sources,
    })
  }
  return rows.sort((a, b) => a.provider.localeCompare(b.provider))
}

/** 在途单实际路由源或单源/tier 档的 provider（GATE_FAIL 尾段 `provider=`；无=undefined→note 作 `-`） */
export function routedProviderOf(rt: EngineRuntime, entry: { routedSourceId?: string; routedTier?: TierId; supplyProvider?: string }): string | undefined {
  const id = entry.routedSourceId
  if (id !== undefined && entry.routedTier !== undefined) {
    const found = rt.modelRouting?.sources[entry.routedTier]?.find((source) => source.id === id)?.provider
    if (found !== undefined) return found
  }
  return entry.supplyProvider
}
