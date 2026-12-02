/**
 * engine/acceptance —— 单子验收口径（task-39；提案 task-38 已批）
 *
 * 分层（叠加不替换）：测试层 verify:v2 证明代码正确；本面证明**功能达到任务书意图**：
 *   - 每单强制 `acceptance_criteria`（issue.description 内固定标记块；可测判据）；
 *   - 功能类派发入口校验：新单缺失→拒派（enforce）/告警（observe）；存量 legacy 不阻塞；
 *   - 功能类 CLOSE 前验收闸：无 pass/waived 结论→HOLD（enforce）/告警（observe）；
 *   - 验收结论留痕复用既有事件词 `APPROVE`（note `ACCEPTANCE;status=...`），不新增事件词。
 * 默认 observe（提案 §7：先观察后强制）；daemon.yaml `acceptanceEnforce: off|observe|enforce` 切换。
 *
 * D0（task-202 评审 F1(a)；2026-12-02）：CLOSE 闸对**通过口径**结论（pass|waived）增「验收人须具名且
 * 非交付者」——与 merge push 闸（R7）同一判定函数（./identity.ts），自批/别名自批/匿名词/空串的结论
 * **不作 CLOSE 依据**：enforce HOLD、observe/legacy 告警放行（沿既有模式语义，不静默通过）。
 * 不改四要件/报告类豁免/存量线/status 判据；`--by` 仍为自报串——冒名（F1(b)）无凭据不可判，不在
 * 本单（凭据通道另提案：task-202 r2 §2.7／待裁 ③）。
 */
import type { EventRecord, IssueRecord, TicketId } from '@studio-next/contract'
import type { Ledger, ShadowKvLedgerLike } from '@studio-next/store'
import { recordAcceptanceShadow, type AcceptReleaseShadowMode } from '../accept-release/shadow.ts'
import { judgeVerifierIndependence, type PersonIdentityRef } from './identity.ts'

export type AcceptanceEnforcement = 'off' | 'observe' | 'enforce'
export type AcceptanceStatus = 'pass' | 'return' | 'need-evidence' | 'waived'
export type AcceptanceRisk = 'low' | 'medium' | 'high'

export interface AcceptanceCriterion {
  readonly id: string
  readonly check: string
  readonly evidence: string
}
export interface AcceptanceCriteria {
  readonly criteria: readonly AcceptanceCriterion[]
  readonly riskLevel: AcceptanceRisk
  readonly signoffLevel: 'lead-verifier' | 'eng0' | 'producer'
  readonly verificationMode: 'code' | 'report' | 'proposal'
}

export interface AcceptanceDecision {
  readonly status: AcceptanceStatus
  readonly by: string
  readonly at: string
  readonly evidence: string
  readonly signoff: string
  readonly eventId: string
}

/** CLOSE 前允许的验收状态（return/need-evidence 不算通过） */
const PASSING: ReadonlySet<AcceptanceStatus> = new Set(['pass', 'waived'])
/** 报告/巡检/策划/提案类：沿用四要件+QA，不要求功能验收字段 */
const REPORT_LIKE_TYPES: ReadonlySet<string> = new Set(['report', 'patrol', 'proposal', 'pricing', 'review', 'research'])
/** scheduler 岗 payload.type 的 report-like 集合（与平台 issue.type 归一，task-50） */
const REPORT_LIKE_JOB_TYPES: ReadonlySet<string> = new Set(['report', 'patrol', 'proposal', 'pricing', 'review', 'research', 'audit'])
const ACCEPTANCE_NOTE_PREFIX = 'ACCEPTANCE;'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}
function asRisk(value: unknown): AcceptanceRisk {
  return value === 'medium' || value === 'high' ? value : 'low'
}
function signoffForRisk(risk: AcceptanceRisk): AcceptanceCriteria['signoffLevel'] {
  return risk === 'high' ? 'producer' : risk === 'medium' ? 'eng0' : 'lead-verifier'
}

/** 从 issue.description 解析验收标准标记块；缺=missing，坏 JSON/坏形状=invalid（均不静默放行） */
export function parseAcceptanceCriteria(description: string | undefined): { ok: true; criteria: AcceptanceCriteria } | { ok: false; reason: 'missing' | 'invalid'; detail: string } {
  if (description === undefined || description.trim() === '') return { ok: false, reason: 'missing', detail: 'issue.description 为空' }
  const marker = /<!--\s*acceptance\s*:\s*([\s\S]*?)-->/i.exec(description)
  const fenced = /```acceptance\s*\r?\n([\s\S]*?)```/i.exec(description)
  const raw = marker?.[1] ?? fenced?.[1]
  if (raw === undefined) return { ok: false, reason: 'missing', detail: '缺 <!-- acceptance: {...} --> 或 ```acceptance 块' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch (err) {
    return { ok: false, reason: 'invalid', detail: `acceptance 块 JSON 解析失败：${err instanceof Error ? err.message : String(err)}` }
  }
  if (!isObject(parsed) || !Array.isArray(parsed['criteria']) || parsed['criteria'].length === 0) {
    return { ok: false, reason: 'invalid', detail: 'acceptance 块须含非空 criteria[]' }
  }
  const criteria: AcceptanceCriterion[] = []
  for (const [i, item] of parsed['criteria'].entries()) {
    if (!isObject(item)) return { ok: false, reason: 'invalid', detail: `criteria[${String(i)}] 须为对象` }
    const id = asString(item['id']) ?? `A${String(i + 1)}`
    const check = asString(item['check'])
    const evidence = asString(item['evidence'])
    if (check === undefined || evidence === undefined) return { ok: false, reason: 'invalid', detail: `criteria[${String(i)}] 缺可测 check/evidence` }
    criteria.push({ id, check, evidence })
  }
  const riskLevel = asRisk(parsed['risk_level'] ?? parsed['riskLevel'])
  const signoffLevel = asString(parsed['signoff_level'] ?? parsed['signoffLevel']) === 'producer'
    ? 'producer'
    : asString(parsed['signoff_level'] ?? parsed['signoffLevel']) === 'eng0'
      ? 'eng0'
      : signoffForRisk(riskLevel)
  const mode = asString(parsed['verification_mode'] ?? parsed['verificationMode'])
  return {
    ok: true,
    criteria: { criteria, riskLevel, signoffLevel, verificationMode: mode === 'report' || mode === 'proposal' ? mode : 'code' },
  }
}

/** scheduler 岗 payload.type → 是否 report-like（平台 issue.type 不可靠时按来源归一；task-50） */
export function isReportLikeJobType(jobType: string | undefined): boolean {
  return jobType !== undefined && REPORT_LIKE_JOB_TYPES.has(jobType)
}

/**
 * 功能类=非报告/巡检/策划/提案类；缺 type 按功能类（保守，需验收）。
 * 优先用**派发来源的 job payload.type** 归一：scheduler 物化的日报/巡检单在平台可能落成
 * type=task（#1488 实证），不能据此当功能类——否则 observe 噪音、enforce 停摆定时岗。
 */
export function isFunctionalIssue(issue: Pick<IssueRecord, 'type'>, jobType?: string): boolean {
  if (isReportLikeJobType(jobType)) return false
  return issue.type === undefined || issue.type === '' || !REPORT_LIKE_TYPES.has(issue.type)
}

/**
 * 从该单的 PATROL 留痕取 job_id → jobs 表 payload.type（只读；不新字段/不改契约）：
 * schedule 物化器 PATROL note 形如 `intent=...;job=<id>;cron=...;role=...`。
 * 取最新一条有效 PATROL；无 job/无 payload.type 返回 undefined（按 issue.type 判定）。
 */
function scheduledJobTypeOf(cfg: AcceptanceGateConfig, ticket: TicketId): string | undefined {
  const events = cfg.ledger.queryEvents({ issue: ticket })
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]
    if (e === undefined || e.event !== 'PATROL' || e.note === undefined) continue
    const jobId = /(?:^|;)job=([^;]+)/.exec(e.note)?.[1]
    if (jobId === undefined) continue
    const job = cfg.ledger.getJob(jobId)
    const type = (job?.payload as { type?: unknown } | undefined)?.type
    if (typeof type === 'string' && type !== '') return type
  }
  return undefined
}

/** 验收结论解析（APPROVE note 前缀；最新一条生效） */
export function acceptanceDecisionOf(events: readonly EventRecord[]): AcceptanceDecision | undefined {
  let latest: AcceptanceDecision | undefined
  for (const e of events) {
    if (e.event !== 'APPROVE' || e.note === undefined || !e.note.startsWith(ACCEPTANCE_NOTE_PREFIX)) continue
    const field = (name: string): string | undefined => new RegExp(`(?:^|;)${name}=([^;]+)`).exec(e.note as string)?.[1]
    const status = field('status')
    if (status !== 'pass' && status !== 'return' && status !== 'need-evidence' && status !== 'waived') continue
    latest = { status, by: field('by') ?? 'unknown', at: field('at') ?? new Date(e.ts).toISOString(), evidence: field('evidence') ?? '', signoff: field('signoff') ?? 'unknown', eventId: e.id }
  }
  return latest
}

export interface AcceptanceGateConfig {
  readonly mode: AcceptanceEnforcement
  /** 存量判定线（epoch ms）：ticket_mirror.created < 此值=legacy，不阻塞但告警 */
  readonly enforceSince: number
  readonly ledger: Ledger
  readonly company: string
  /** 告警去重集（ticket+kind；进程内） */
  readonly warned?: Set<string>
  /**
   * 在册名册 thunk（D0）：CLOSE 闸同一人判定经名册归并 login/唯一 name/aliases（热替换经 thunk 取活值，
   * L1 热载后零重绑）；缺省＝只比归一化串（id 字面/大小写/@ 前缀）。
   */
  readonly people?: (() => readonly PersonIdentityRef[] | undefined) | undefined
}

export interface AcceptanceGateResult {
  readonly allow: boolean
  readonly kind:
    | 'ok'
    | 'legacy'
    | 'observe-missing'
    | 'observe-independence'
    | 'blocked-missing'
    | 'blocked-no-decision'
    | 'blocked-return'
    | 'blocked-independence'
  readonly note?: string | undefined
}

function warnOnce(cfg: AcceptanceGateConfig, key: string): boolean {
  const set = cfg.warned
  if (set === undefined) return true
  if (set.has(key)) return false
  set.add(key)
  return true
}

function legacyOf(cfg: AcceptanceGateConfig, ticket: TicketId): { legacy: boolean; created?: number } {
  const mirror = cfg.ledger.getTicketMirror(ticket)
  const created = mirror?.created
  if (created === undefined) return { legacy: false }
  return { legacy: created < cfg.enforceSince, created }
}

/** 派发入口验收：功能类新单缺/坏 acceptance_criteria → enforce 拒派；observe 告警放行；legacy 告警放行 */
export function evaluateDispatchAcceptance(cfg: AcceptanceGateConfig, issue: IssueRecord): AcceptanceGateResult {
  const jobType = scheduledJobTypeOf(cfg, issue.id)
  if (cfg.mode === 'off' || !isFunctionalIssue(issue, jobType)) return { allow: true, kind: 'ok' }
  const result = parseAcceptanceCriteria(issue.description)
  if (result.ok) return { allow: true, kind: 'ok' }
  const leg = legacyOf(cfg, issue.id)
  const note = `ACCEPTANCE_${result.reason === 'missing' ? 'MISSING' : 'INVALID'};ticket=${issue.id};mode=dispatch;${leg.legacy ? 'legacy=true;' : ''}detail=${result.detail}（task-39；提案 task-38）`
  if (leg.legacy) return { allow: true, kind: 'legacy', note: warnOnce(cfg, `${issue.id}|global`) ? note : undefined }
  if (cfg.mode === 'observe') return { allow: true, kind: 'observe-missing', note: warnOnce(cfg, `${issue.id}|global`) ? note : undefined }
  return { allow: false, kind: 'blocked-missing', note: `ACCEPTANCE_BLOCKED;ticket=${issue.id};${result.detail}（enforce：缺验收标准拒派——task-39）` }
}

/**
 * 交付者候选集（CLOSE 闸同一人判定的对手方，D0）：该单**全部**工时单 person_id ∪ 平台 assignee。
 * 取全部而非末位——任一 attempt 的施工者都算交付者（验者不得为本单任何施工者；比 R7 只比合并跑
 * 本人更严，fail-closed）。两者皆无＝交付者不可判：只余匿名/具名判定（同 R7 deliverer 为空语义）。
 */
function deliverersOf(cfg: AcceptanceGateConfig, issue: IssueRecord): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (value: string | undefined): void => {
    if (value === undefined) return
    const trimmed = value.trim()
    if (trimmed !== '' && !seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  add(issue.assignee)
  for (const record of cfg.ledger.listWorkRecords({ issue: issue.id })) add(record.person_id)
  return out
}

/** note 内联主体串净化（ESCALATE note 以 `;` 分隔字段——自报 by 不得注入/截断字段） */
function noteActor(value: string): string {
  return value.replace(/[;\r\n]/g, ',')
}

/**
 * CLOSE 前验收：功能类需 pass/waived 结论；return/need-evidence/缺失 → enforce HOLD，observe/legacy 告警放行。
 * D0：通过口径结论还须验收人**具名且非交付者**（judgeVerifierIndependence，与 R7 同函数）——否则该结论
 * 不作 CLOSE 依据：enforce `blocked-independence`（HOLD），observe `observe-independence`／legacy 告警放行。
 */
export function evaluateCloseAcceptance(cfg: AcceptanceGateConfig, issue: IssueRecord): AcceptanceGateResult {
  const jobType = scheduledJobTypeOf(cfg, issue.id)
  if (cfg.mode === 'off' || !isFunctionalIssue(issue, jobType)) return { allow: true, kind: 'ok' }
  const events = cfg.ledger.queryEvents({ issue: issue.id })
  const decision = acceptanceDecisionOf(events)
  const passing = decision !== undefined && PASSING.has(decision.status)
  const independence = passing
    ? judgeVerifierIndependence({ by: decision.by, deliverers: deliverersOf(cfg, issue), people: cfg.people?.() })
    : undefined
  if (passing && independence?.ok) return { allow: true, kind: 'ok' }
  const leg = legacyOf(cfg, issue.id)
  const status = decision === undefined ? 'missing' : decision.status
  const rejected = independence !== undefined && !independence.ok
  const independenceNote = rejected
    ? `independence=${independence.code};by=${independence.by === '' ? 'empty' : noteActor(independence.by)}${independence.code === 'self-approved' ? `;deliverer=${noteActor(independence.deliverer)}` : ''};`
    : ''
  const note = `ACCEPTANCE_HOLD;ticket=${issue.id};status=${status};mode=close;${independenceNote}${leg.legacy ? 'legacy=true;' : ''}（task-39：功能类 CLOSE 前需 pass/waived+证据${rejected ? '；验收人须具名且非交付者（D0/task-202 F1a）' : ''}）`
  // F1（task-43）：legacy 判断必须在 enforce blocked-return 之前——存量单已有 return/need-evidence/
  // 缺结论都不得阻塞 CLOSE（只告警）；新单 enforce 语义不变。（D0 独立性同此：legacy 只告警）
  if (leg.legacy) return { allow: true, kind: 'legacy', note: warnOnce(cfg, `${issue.id}|close`) ? note : undefined }
  if (rejected && cfg.mode === 'enforce') return { allow: false, kind: 'blocked-independence', note }
  if (decision !== undefined && !PASSING.has(decision.status) && cfg.mode === 'enforce') return { allow: false, kind: 'blocked-return', note }
  if (cfg.mode === 'observe') {
    return { allow: true, kind: rejected ? 'observe-independence' : 'observe-missing', note: warnOnce(cfg, `${issue.id}|close`) ? note : undefined }
  }
  return { allow: false, kind: 'blocked-no-decision', note }
}

/** 记录验收决定（既有事件词 APPROVE；不新增事件名；shadow 模式下旁路落 daemon_kv，不阻断既有验收/CLOSE） */
export function recordAcceptance(input: {
  readonly ledger: Pick<Ledger, 'appendEvent'> & Partial<ShadowKvLedgerLike>
  readonly company: string
  readonly ticket: TicketId
  readonly status: AcceptanceStatus
  readonly by: string
  readonly evidence: string
  readonly signoff: string
  readonly at: number
  readonly makeId: (ts: number) => string
  readonly acceptReleaseShadowMode?: AcceptReleaseShadowMode
}): EventRecord {
  if (input.by.trim() === '' || input.evidence.trim() === '') throw new Error('验收记录须有 by 与 evidence（不伪造验收方/证据）')
  const ts = input.at
  const event: EventRecord = {
    id: input.makeId(ts),
    ts,
    company: input.company,
    issue: input.ticket,
    event: 'APPROVE',
    actor: input.by,
    attempt: 1,
    level: 1,
    dept: 'departments/工程部',
    tokens: { input: 0 },
    note: `${ACCEPTANCE_NOTE_PREFIX}status=${input.status};by=${input.by};at=${new Date(ts).toISOString()};evidence=${input.evidence};signoff=${input.signoff}`,
  }
  input.ledger.appendEvent(event)
  if (
    input.ledger.db !== undefined &&
    typeof input.ledger.kvGet === 'function' &&
    typeof input.ledger.kvSet === 'function'
  ) {
    recordAcceptanceShadow({
      ...(input.acceptReleaseShadowMode !== undefined ? { mode: input.acceptReleaseShadowMode } : {}),
      ledger: { db: input.ledger.db, kvGet: input.ledger.kvGet, kvSet: input.ledger.kvSet },
      company: input.company,
      ticket: input.ticket,
      status: input.status,
      by: input.by,
      evidence: input.evidence,
      eventId: event.id,
      at: ts,
    })
  }
  return event
}
