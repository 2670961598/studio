/**
 * control/proposal-import/materialize —— L3 自动建单共享口径（索引/审计/日帽/平台整行校验）
 *
 * 依据：docs/quality/proposal-import-l3.md §3.3/§3.4/§4.2/§4.3。与 L2 共用同一索引键
 * `proposal.seen.<dedupe>`/`proposal.<id>`、整行精确 `- proposal_id:` 平台二次校验、
 * 同一 issues.create 形状（type=task/初始态=新单/level=0/不 assign 不 approve）；
 * L3 actor 显式 `daemon:auto-l3`，不沿用 L2 人工 actor；不写 approved_* 与 key_id。
 */
import type { EventRecord, IssueRecord } from '@studio-next/contract'
import {
  AUTO_ACTOR,
  PROPOSAL_ID_PREFIX,
  PROPOSAL_SEEN_PREFIX,
  PROPOSAL_AUTO_PENDING_PREFIX,
} from './types.ts'
import type { ProposalAutoDeps, ProposalAutoOutcome } from './types.ts'
import type { AutoCandidate } from './l3-auto.ts'

export interface AutoIndexFields {
  proposal_id: string
  dedupe_key: string
  triage_ref: string
  priority: 'P2'
  risk_level: 'low'
  domain: string
  proposal_kind: 'ops'
  issue_id: string
  decided_at: string
  mode: 'canary' | 'on'
  auto_day: string
  created_day: string
  content_hash: string
}

export interface AutoPending {
  issue_id: string
  index_written: boolean
  patrol_written: boolean
  auto_day: string
  created_day: string
  content_hash: string
  dedupe_key?: string
  triage_ref?: string
  domain?: string
  proposal_kind?: 'ops'
  mode?: 'canary' | 'on'
  decided_at?: string
}

export function autoSeenKey(dedupeKey: string): string {
  return `${PROPOSAL_SEEN_PREFIX}${dedupeKey}`
}
export function autoIdKey(proposalId: string): string {
  return `${PROPOSAL_ID_PREFIX}${proposalId}`
}
export function autoPendingKey(proposalId: string): string {
  return `${PROPOSAL_AUTO_PENDING_PREFIX}${proposalId}`
}
export function autoRunKey(date: string): string {
  return `proposal.auto.run.${date}`
}
export function autoFirstSeenKey(date: string): string {
  return `proposal.auto.firstSeen.${date}`
}
export function autoAttemptKey(proposalId: string): string {
  return `proposal.auto.attempt.${proposalId}`
}

/** 整行精确匹配 `- proposal_id: <id>`（不回退子串；PROP-...-2 不命中 PROP-...-20） */
export function descriptionHasProposalId(description: string, proposalId: string): boolean {
  const target = `- proposal_id: ${proposalId}`
  return description.split(/\r?\n/).some((line) => line.trim() === target)
}

export function sanitizeNotePart(value: string): string {
  return value.replaceAll(';', '；').replaceAll('\n', ' ').replaceAll('\r', ' ').slice(0, 128)
}

export function sanitizeAutoError(err: unknown, dirs: readonly string[]): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  let safe = raw
  for (const p of dirs) {
    if (p !== '') safe = safe.replaceAll(p, '<dir>')
  }
  safe = safe.replace(/(?:\/(?:Users|home|Volumes|private|var|tmp|opt|etc|root|mnt|srv)\/|[A-Za-z]:[\\/])[^\s'"]*/gi, '<path>')
  return safe.slice(0, 200)
}

/** 自动索引值（L2 既有字段 + L3 附加；无 approved_at/key_id/approved_content_hash） */
export function buildAutoIndexValue(input: AutoIndexFields): string {
  return JSON.stringify({
    state: 'ticket-created',
    issue_id: input.issue_id,
    triage_ref: input.triage_ref,
    decided_at: input.decided_at,
    actor: AUTO_ACTOR,
    proposal_id: input.proposal_id,
    dedupe_key: input.dedupe_key,
    priority: input.priority,
    risk_level: input.risk_level,
    domain: input.domain,
    proposal_kind: input.proposal_kind,
    created_by: 'l3-auto',
    auto_mode: input.mode,
    auto_day: input.auto_day,
    created_day: input.created_day,
    content_hash: input.content_hash,
  })
}

export function autoIndexFieldsFromCandidate(candidate: AutoCandidate, issueId: string): AutoIndexFields {
  return {
    proposal_id: candidate.proposal_id,
    dedupe_key: candidate.dedupe_key,
    triage_ref: candidate.triage_ref,
    priority: 'P2',
    risk_level: 'low',
    domain: candidate.domain,
    proposal_kind: candidate.proposal_kind,
    issue_id: issueId,
    decided_at: candidate.decided_at,
    mode: candidate.mode,
    auto_day: candidate.auto_day,
    created_day: candidate.created_day,
    content_hash: candidate.content_hash,
  }
}

/** 自动 PATROL note（显式 actor=daemon:auto-l3；无审批 actor/approved_at/key_id） */
export function buildAutoPatrolNote(input: {
  candidate: Pick<AutoCandidate, 'proposal_id' | 'dedupe_key' | 'triage_ref' | 'mode' | 'auto_day' | 'created_day' | 'content_hash' | 'decided_at'>
}): string {
  const c = input.candidate
  return (
    `intent=proposal-auto-create;class=proposal;auto=l3;proposal=${sanitizeNotePart(c.proposal_id)};` +
    `dedupe=${c.dedupe_key};triage_ref=${sanitizeNotePart(c.triage_ref)};mode=${c.mode};` +
    `auto_day=${sanitizeNotePart(c.auto_day)};created_day=${sanitizeNotePart(c.created_day)};` +
    `content_hash=${c.content_hash};decided_at=${sanitizeNotePart(c.decided_at)}`
  )
}

export function buildAutoPatrolRecord(deps: ProposalAutoDeps, issue: IssueRecord, note: string, ts: number): EventRecord {
  return {
    id: deps.makeId(ts),
    ts,
    company: deps.company,
    issue: issue.id,
    event: 'PATROL',
    actor: AUTO_ACTOR,
    attempt: 1,
    level: Math.min(9, Math.max(1, issue.level ?? 1)),
    dept: issue.dept ?? 'HQ',
    tokens: { input: 0 },
    note,
  }
}

/** 读取 L2 当前待处理请求的 proposal_id（用于同拍 L2 优先跳过；不推进/不消费） */
export function l2PendingProposalId(rootDir: string, requestFile: string, readText: (file: string) => { ok: true; text: string } | { ok: false; kind: string }): string | undefined {
  const file = `${rootDir.replace(/\/+$/, '')}/control/${requestFile}`
  const r = readText(file)
  if (!r.ok) return undefined
  try {
    const o: unknown = JSON.parse(r.text)
    if (typeof o === 'object' && o !== null && !Array.isArray(o)) {
      const pid = (o as Record<string, unknown>)['proposal_id']
      if (typeof pid === 'string' && /^PROP-\d{8}-\d{2,}$/.test(pid)) return pid
    }
  } catch { /* 坏请求由 L2 自身拒绝；L3 不据此推断 */ }
  return undefined
}

export interface AutoCapCounts {
  createdToday: number
  createdAutoDay: number
  total: number
}

/**
 * 日帽统计（与 L2 独立）：精确 `proposal.PROP-*` 且 created_by='l3-auto'，
 * 并集仍存在的 `proposal.auto.pending.*`（按唯一 proposal_id 去重），按 created_day/auto_day 双口径。
 */
export function countAutoCreatedWithPending(
  entries: ReadonlyArray<{ key: string; value: string }>,
  today: string,
  autoDay: string,
): AutoCapCounts {
  const todayIds = new Set<string>()
  const autoDayIds = new Set<string>()
  const allIds = new Set<string>()
  for (const entry of entries) {
    if (!entry.key.startsWith(PROPOSAL_ID_PREFIX) || entry.key.startsWith(PROPOSAL_SEEN_PREFIX)) continue
    if (entry.key.startsWith('proposal.import.') || entry.key.startsWith('proposal.auto.')) continue
    const m = /^proposal\.(PROP-\d{8}-\d{2,})$/.exec(entry.key)
    if (m?.[1] === undefined) continue
    let o: unknown
    try { o = JSON.parse(entry.value) } catch { continue }
    if (typeof o !== 'object' || o === null || Array.isArray(o)) continue
    const rec = o as Record<string, unknown>
    if (rec['created_by'] !== 'l3-auto') continue
    const pid = typeof rec['proposal_id'] === 'string' ? rec['proposal_id'] : m[1]
    allIds.add(pid)
    if (rec['created_day'] === today) todayIds.add(pid)
    if (rec['auto_day'] === autoDay) autoDayIds.add(pid)
    if (typeof rec['created_day'] !== 'string' || typeof rec['auto_day'] !== 'string') {
      const decided = typeof rec['decided_at'] === 'string' ? rec['decided_at'] : ''
      if (decided.startsWith(today)) todayIds.add(pid)
    }
  }
  for (const entry of entries) {
    if (!entry.key.startsWith(PROPOSAL_AUTO_PENDING_PREFIX) || entry.value === '') continue
    const pid = entry.key.slice(PROPOSAL_AUTO_PENDING_PREFIX.length)
    if (!/^PROP-\d{8}-\d{2,}$/.test(pid)) continue
    let o: unknown
    try { o = JSON.parse(entry.value) } catch { continue }
    if (typeof o !== 'object' || o === null || Array.isArray(o)) continue
    const rec = o as Record<string, unknown>
    allIds.add(pid)
    if (rec['created_day'] === today) todayIds.add(pid)
    if (rec['auto_day'] === autoDay) autoDayIds.add(pid)
  }
  return { createdToday: todayIds.size, createdAutoDay: autoDayIds.size, total: allIds.size }
}

export function effectiveAutoCap(mode: 'canary' | 'on', configured: number): number {
  const hard = mode === 'canary' ? 1 : 3
  return Math.max(0, Math.min(hard, configured))
}

export function formatAutoOutcomeError(outcome: ProposalAutoOutcome): string {
  return outcome.kind === 'blocked' || outcome.kind === 'failed'
    ? outcome.reason
    : outcome.kind === 'held' && outcome.reason !== undefined ? outcome.reason : outcome.kind
}
