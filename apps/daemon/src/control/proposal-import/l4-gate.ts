/**
 * control/proposal-import/l4-gate —— 部件 A：L4 自动放行闸（默认关，由 l4-wire 装配）
 *
 * 依据：docs/quality/proposal-import-l4.md v2 §4.1/§4.2/§4.3/§5.1/§5.3。
 * 仅经 S 确认的 L3 来源单进入判定；A 关/停闸/非白名单/硬禁止/验收无效/无具名 assignee 或
 * 合法 release/超帽一律 hold 停在 `新单`（不占泳道/不耗 attempt/不伪 decision）。日帽占位在
 * decide 返回 dispatch 后、占泳道前事务化写 `proposal.l4.dispatch.<ticket>`。actor 恒
 * `daemon:auto-l4`；不自动 approve/assign/合并/部署/关单。
 */
import { renameSync } from 'node:fs'
import path from 'node:path'
import type { EventRecord, IssueRecord } from '@studio-next/contract'
import { isProposalKillEngaged } from './consumer.ts'
import { readControlSecure, localDate, sha256HexText } from './proposal-auto-io.ts'
import { canonicalJson } from './validation.ts'
import {
  evaluateL4Diff,
  evaluateL4Eligibility,
  isL4DomainAllowed,
  parseL4Description,
  parseL4IndexValue,
  parseL4ReleaseRequest,
  signL4ReleaseRecord,
  verifyL4ReleaseRecord,
  verifyL4ReleaseRequest,
  type L4DiffEntry,
  type L4Eligibility,
  type L4IndexMeta,
  type L4ReleaseRecord,
} from './l4-policy.ts'
import {
  PROPOSAL_IMPORT_RELEASE_FILE,
  PROPOSAL_KILL_KV_KEY,
  PROPOSAL_L4_ACTOR,
  PROPOSAL_L4_ALLOWED_DOMAINS,
  PROPOSAL_L4_DISPATCH_PREFIX,
  PROPOSAL_L4_HOLD_KV_KEY,
  PROPOSAL_L4_RELEASE_CONSUMED_PREFIX,
  PROPOSAL_L4_RELEASE_PREFIX,
  PROPOSAL_L4_VIOLATION_PREFIX,
  PROPOSAL_AUTO_HOLD_KV_KEY,
  PROP_ID_RE,
  type ProposalApprovalKey,
  type ProposalImportStore,
} from './types.ts'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const safePart = (v: string): string => v.replaceAll(';', '；').replace(/[\r\n]/g, ' ').slice(0, 128)

function engagedOrReadFailed(raw: string | null): 'off' | 'on' | 'error' {
  if (raw === null || raw === '' || raw === 'false') return 'off'
  return 'on'
}
function engagedL4(raw: string | null): 'off' | 'on' | 'error' {
  if (raw === null || raw === '' || raw === 'false') return 'off'
  return 'on'
}

export type L4Verdict =
  | { allow: true }
  | { allow: false; reason: string; escalate: boolean }

export interface ProposalL4GateTick {
  evaluate(issue: IssueRecord, sourceReason: string): L4Verdict
  shouldReserve(ticket: string): boolean
  reserve(issue: IssueRecord): { ok: true } | { ok: false; reason: string }
  markDispatched(ticket: string): void
  markFailed(ticket: string, reason: string): void
}

export interface ProposalL4GateFace {
  beginTick(): ProposalL4GateTick
  /** 执行位显式前置用：本拍放行单的合法 assignee（release/ticket）；不触发自动选人 */
  assigneeFor(ticket: string): string | undefined
  isL3Source(ticket: string): boolean
  /** 合并前 diff 越权判定：非 L4 单 checked=false；违规/不可判定写 violation+ESCALATE 并拒 */
  checkMergeDiff(ticket: string, entries: readonly L4DiffEntry[] | undefined): { checked: boolean; allow: boolean; reason?: string }
  /** 派发成功收口（幂等；仅既有 L4 dispatch 记录的 authorized→dispatched） */
  markDispatched(ticket: string): void
  /** 派发失败收口（dispatch-failed 终态+ESCALATE；仍计帽不自动重派） */
  markFailed(ticket: string, reason: string): void
}

export interface ProposalL4GateDeps {
  enabled?: boolean
  mode: 'canary' | 'on'
  dailyCap: number
  store: ProposalImportStore
  company: string
  rootDir: string
  clock: () => number
  makeId: (ts: number) => string
  timezone?: string
  approvalKeys: readonly ProposalApprovalKey[]
  allowedDomains?: readonly string[]
  deptFallback?: string
  log?: (line: string) => void
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
  hasEscalate?: (ticket: string, reason: string) => boolean
  /** authorized 崩溃对账事实（台帐/平台事实：true=已派发/false=未派发/undefined=不可判定；缺省=不可判定） */
  lookupDispatchFact?: (ticket: string) => boolean | undefined
}

interface EntryMap {
  byIssue: Map<string, { proposalId: string; index: L4IndexMeta }>
  l3Issues: Set<string>
  dispatchByTicket: Map<string, Record<string, unknown>>
  todayCount: number
  unavailable: boolean
}

export function createProposalL4Gate(deps: ProposalL4GateDeps): ProposalL4GateFace | undefined {
  if (deps.enabled === false) return undefined
  const rootDir = path.resolve(deps.rootDir)
  const effectiveCap = Math.min(1, Math.max(0, Number.isFinite(deps.dailyCap) ? Math.floor(deps.dailyCap) : 0))
  const escalated = new Set<string>()
  const log = (line: string): void => { try { deps.log?.(line) } catch { /* log 不改变 hold */ } }

  const appendEvent = (issueId: string, event: 'PATROL' | 'ESCALATE', note: string, issue?: IssueRecord): boolean => {
    try {
      deps.writeMode?.assertEventAllowed(event)
      deps.writeMode?.assertWritable('proposal-l4:event')
      if (typeof deps.store.appendEvent !== 'function') return false
      const ts = deps.clock()
      const rec: EventRecord = {
        id: deps.makeId(ts), ts, company: deps.company, issue: issueId, event,
        actor: PROPOSAL_L4_ACTOR, attempt: 1,
        level: Math.min(9, Math.max(1, issue?.level ?? 1)),
        dept: issue?.dept ?? deps.deptFallback ?? 'HQ', tokens: { input: 0 }, note,
      }
      deps.store.appendEvent(rec)
      return true
    } catch (err) {
      log(`[proposal-l4] ${event} 写入失败：${err instanceof Error ? err.name : 'Error'}`)
      return false
    }
  }

  const escalateOnce = (issueId: string, reason: string, issue?: IssueRecord): boolean => {
    const key = `${issueId}|${reason}`
    if (escalated.has(key)) return false
    try { if (deps.hasEscalate?.(issueId, reason) === true) { escalated.add(key); return false } } catch { /* 查询失败按未写 */ }
    const note = `intent=proposal-auto-implement;class=proposal;ticket=${safePart(issueId)};code=L4_AUTO_HOLD;reason=${safePart(reason)};actor=${PROPOSAL_L4_ACTOR}（L4 fail-closed hold；不自动派发）`
    const ok = appendEvent(issueId, 'ESCALATE', note, issue)
    escalated.add(key)
    return ok
  }

  const patrol = (issueId: string, note: string, issue?: IssueRecord): boolean => appendEvent(issueId, 'PATROL', note, issue)

  const recordOf = (ticket: string): Record<string, unknown> | undefined => {
    const raw = deps.store.kvGet(`${PROPOSAL_L4_DISPATCH_PREFIX}${ticket}`)
    if (raw === null || raw === '') return undefined
    try { const o: unknown = JSON.parse(raw); return isObj(o) ? o : undefined } catch { return undefined }
  }

  const writeDispatchShared = (ticket: string, status: 'authorized' | 'dispatched' | 'dispatch-failed', base: Record<string, unknown>, reason?: string): void => {
    const next = { ...base, status, ...(reason !== undefined ? { reason } : {}), updated_at: new Date(deps.clock()).toISOString() }
    deps.store.kvSet(`${PROPOSAL_L4_DISPATCH_PREFIX}${ticket}`, JSON.stringify(next))
  }

  // boot-orphan 受控重派：仅「已派发记录 + 平台回退新单 + 完整授权字段」复用同一授权，
  // 不新建 release、不自动选人；其余已派发记录一律保持 already-dispatched。
  const orphanEligibility = (issue: IssueRecord, existing: Record<string, unknown>): (L4Eligibility & { allow: true }) | undefined => {
    if (issue.state !== '新单') return undefined
    if (existing['status'] !== 'dispatched') return undefined
    const assignee = existing['assignee']
    const authorizationRef = existing['authorization_ref']
    const proposalId = existing['proposal_id']
    const domain = existing['domain']
    const mode = existing['mode']
    if (typeof assignee !== 'string' || assignee.trim() === '') return undefined
    if (typeof authorizationRef !== 'string' || authorizationRef.trim() === '') return undefined
    if (typeof proposalId !== 'string' || !PROP_ID_RE.test(proposalId)) return undefined
    if (typeof domain !== 'string' || !isL4DomainAllowed(domain)) return undefined
    if (!(deps.allowedDomains ?? PROPOSAL_L4_ALLOWED_DOMAINS).includes(domain)) return undefined
    if (mode !== 'canary' && mode !== 'on') return undefined
    return { allow: true, proposalId, domain, mode, assignee, authorizationRef }
  }

  const autoHoldReasons = new Set<string>()
  const engageAutoHold = (reason: string, ticket?: string): void => {
    const key = `${ticket ?? '-'}|${reason}`
    if (autoHoldReasons.has(key)) return
    autoHoldReasons.add(key)
    try {
      const existing = deps.store.kvGet(PROPOSAL_L4_HOLD_KV_KEY)
      if (existing === null || existing === '' || existing === 'false') {
        deps.writeMode?.assertWritable('proposal-l4:auto-hold')
        deps.store.kvSet(PROPOSAL_L4_HOLD_KV_KEY, JSON.stringify({
          reason, at: new Date(deps.clock()).toISOString(), actor: PROPOSAL_L4_ACTOR,
          ...(ticket !== undefined ? { ticket } : {}),
        }))
      }
    } catch (err) {
      log(`[proposal-l4][ALERT] auto-hold 写入失败：${err instanceof Error ? err.name : 'Error'} reason=${safePart(reason)}`)
    }
    try { deps.log?.(`[proposal-l4][ALERT] 自动降级 hold 已置位（不自动清）reason=${safePart(reason)}${ticket !== undefined ? ` ticket=${safePart(ticket)}` : ''}`) } catch { /* 日志失败不改变 hold */ }
    escalateOnce(ticket ?? 'proposal-l4-hold', `auto-hold:${reason}`)
  }

  const markDispatchedShared = (ticket: string): void => {
    const existing = recordOf(ticket)
    if (existing === undefined || existing['status'] !== 'authorized') return
    try { writeDispatchShared(ticket, 'dispatched', existing, 'dispatched') } catch {
      log(`[proposal-l4][ALERT] dispatched 状态更新失败 ticket=${safePart(ticket)}`)
      engageAutoHold('dispatched-state-write-failed', ticket)
      return
    }
    const note = `intent=proposal-auto-implement;class=proposal;ticket=${safePart(ticket)};reason=dispatched;actor=${PROPOSAL_L4_ACTOR}`
    if (!patrol(ticket, note)) engageAutoHold('audit-write-failed', ticket)
  }

  const markFailedShared = (ticket: string, reason: string): void => {
    const existing = recordOf(ticket)
    if (existing === undefined) return
    try { writeDispatchShared(ticket, 'dispatch-failed', existing, 'dispatch-failed') } catch { /* keep hold */ }
    escalateOnce(ticket, `dispatch-failed:${reason}`)
    engageAutoHold('dispatch-failed', ticket)
  }

  const recordViolation = (ticket: string, kind: 'violation' | 'hold', reason: string, issue?: IssueRecord): void => {
    try {
      deps.writeMode?.assertWritable('proposal-l4:violation')
      deps.store.kvSet(`${PROPOSAL_L4_VIOLATION_PREFIX}${ticket}`, JSON.stringify({
        ticket, kind, reason, at: new Date(deps.clock()).toISOString(), actor: PROPOSAL_L4_ACTOR,
      }))
    } catch (err) {
      log(`[proposal-l4][ALERT] violation 写入失败：${err instanceof Error ? err.name : 'Error'} ticket=${safePart(ticket)}`)
    }
    escalateOnce(ticket, `${kind}:${reason}`, issue)
    engageAutoHold(`diff-${kind}:${reason}`, ticket)
  }

  const checkMergeDiffShared = (ticket: string, entries: readonly L4DiffEntry[] | undefined): { checked: boolean; allow: boolean; reason?: string } => {
    const existing = recordOf(ticket)
    if (existing === undefined) return { checked: false, allow: true }
    try {
      if (deps.store.kvGet(`${PROPOSAL_L4_VIOLATION_PREFIX}${ticket}`) !== null) return { checked: true, allow: false, reason: 'violation-recorded' }
    } catch { recordViolation(ticket, 'hold', 'state-unavailable'); return { checked: true, allow: false, reason: 'state-unavailable' } }
    const domain = typeof existing['domain'] === 'string' ? existing['domain'] : ''
    const verdict = evaluateL4Diff(domain, entries === undefined ? [] : entries)
    if (verdict.ok) return { checked: true, allow: true }
    recordViolation(ticket, verdict.kind, verdict.reason)
    return { checked: true, allow: false, reason: verdict.reason }
  }

  const reconcileAuthorized = (em: EntryMap): void => {
    for (const [ticket, rec] of em.dispatchByTicket) {
      if (rec['status'] !== 'authorized') continue
      let fact: boolean | undefined
      try { fact = deps.lookupDispatchFact?.(ticket) } catch { fact = undefined }
      if (fact === true) {
        let stateOk = false
        try {
          writeDispatchShared(ticket, 'dispatched', rec, 'reconciled-dispatched')
          em.dispatchByTicket.set(ticket, { ...rec, status: 'dispatched', reason: 'reconciled-dispatched' })
          stateOk = true
        } catch {
          log(`[proposal-l4][ALERT] authorized 对账状态写失败（保持 authorized，下拍重试）ticket=${safePart(ticket)}`)
          engageAutoHold('reconcile-write-failed', ticket)
        }
        if (stateOk && !patrol(ticket, `intent=proposal-auto-implement;class=proposal;ticket=${safePart(ticket)};reason=reconciled-dispatched;actor=${PROPOSAL_L4_ACTOR}`)) {
          engageAutoHold('audit-write-failed', ticket)
        }
      } else {
        const why = fact === false ? 'authorized-unreconciled' : 'reconcile-unavailable'
        try {
          writeDispatchShared(ticket, 'dispatch-failed', rec, why)
          em.dispatchByTicket.set(ticket, { ...rec, status: 'dispatch-failed', reason: why })
        } catch { /* keep authorized */ }
        escalateOnce(ticket, `authorized:${why}`)
        engageAutoHold(why, ticket)
      }
    }
  }

  const entryMap = (today: string): EntryMap => {
    const out: EntryMap = {
      byIssue: new Map(), l3Issues: new Set(), dispatchByTicket: new Map(),
      todayCount: 0, unavailable: false,
    }
    let entries: ReadonlyArray<{ key: string; value: string }> | null
    let dispatchEntries: ReadonlyArray<{ key: string; value: string }>
    try {
      entries = typeof deps.store.listProposalEntries === 'function' ? deps.store.listProposalEntries() : null
      if (entries === null) { out.unavailable = true; return out }
      dispatchEntries = typeof deps.store.listL4DispatchEntries === 'function'
        ? deps.store.listL4DispatchEntries()
        : entries.filter((e) => e.key.startsWith(PROPOSAL_L4_DISPATCH_PREFIX))
    } catch { out.unavailable = true; return out }
    const todayTickets = new Set<string>()
    for (const entry of dispatchEntries) {
      const { key, value } = entry
      if (!key.startsWith(PROPOSAL_L4_DISPATCH_PREFIX)) continue
      const ticket = key.slice(PROPOSAL_L4_DISPATCH_PREFIX.length)
      if (ticket === '') continue
      let o: unknown
      try { o = JSON.parse(value) } catch { continue }
      if (!isObj(o)) continue
      out.dispatchByTicket.set(ticket, o)
      const status = o['status']
      if ((status === 'authorized' || status === 'dispatched' || status === 'dispatch-failed') && o['created_day'] === today) {
        todayTickets.add(ticket)
      }
    }
    for (const entry of entries) {
      const { key, value } = entry
      if (key.startsWith('proposal.auto.pending.') && value !== '') {
        const pid = key.slice('proposal.auto.pending.'.length)
        let o: unknown
        try { o = JSON.parse(value) } catch { continue }
        if (!isObj(o) || typeof o['issue_id'] !== 'string' || o['issue_id'].trim() === '') continue
        const issueId = o['issue_id']
        out.l3Issues.add(issueId)
        const meta: L4IndexMeta = {
          proposalId: pid, createdBy: 'l3-auto',
          ...(typeof o['domain'] === 'string' ? { domain: o['domain'] } : {}),
          ...(typeof o['priority'] === 'string' ? { priority: o['priority'] } : {}),
          ...(typeof o['risk_level'] === 'string' ? { riskLevel: o['risk_level'] } : {}),
          ...(typeof o['proposal_kind'] === 'string' ? { proposalKind: o['proposal_kind'] } : {}),
        }
        if (!out.byIssue.has(issueId)) out.byIssue.set(issueId, { proposalId: pid, index: meta })
        continue
      }
      // 仅消费三族索引中的 seen/PROP；l4.*/auto.run.* 等累积键不进入 A 映射。
      if (key.startsWith('proposal.seen.') || key.startsWith('proposal.PROP-')) {
        let o: unknown
        try { o = JSON.parse(value) } catch { continue }
        if (!isObj(o) || typeof o['issue_id'] !== 'string' || o['issue_id'].trim() === '') continue
        const issueId = o['issue_id']
        const isL3 = o['created_by'] === 'l3-auto' || o['actor'] === 'daemon:auto-l3'
        if (!isL3) continue
        out.l3Issues.add(issueId)
        const pid = typeof o['proposal_id'] === 'string' ? o['proposal_id'] : (/^proposal\.(PROP-\d{8}-\d{2,})$/.exec(key)?.[1] ?? '')
        if (pid === '') continue
        const meta = parseL4IndexValue(value) ?? {}
        if (!out.byIssue.has(issueId)) out.byIssue.set(issueId, { proposalId: pid, index: meta })
      }
    }
    out.todayCount = todayTickets.size
    return out
  }

  const readGateState = (): { kill: boolean; l4Hold: boolean; autoHold: boolean; readError: boolean } => {
    try {
      const kill = isProposalKillEngaged(deps.store.kvGet(PROPOSAL_KILL_KV_KEY))
      const l4 = engagedL4(deps.store.kvGet(PROPOSAL_L4_HOLD_KV_KEY))
      const auto = engagedOrReadFailed(deps.store.kvGet(PROPOSAL_AUTO_HOLD_KV_KEY))
      if (l4 === 'error' || auto === 'error') return { kill: false, l4Hold: false, autoHold: false, readError: true }
      return { kill, l4Hold: l4 === 'on', autoHold: auto === 'on', readError: false }
    } catch {
      return { kill: false, l4Hold: false, autoHold: false, readError: true }
    }
  }

  const consumeReleaseFile = (em: EntryMap, now: number): void => {
    const read = readControlSecure(rootDir, PROPOSAL_IMPORT_RELEASE_FILE)
    if (!read.ok) {
      if (read.kind === 'absent') return
      const reason = `release-${read.reason}`
      escalateOnce('proposal-import-release', reason)
      try { renameSync(path.join(rootDir, 'control', PROPOSAL_IMPORT_RELEASE_FILE), path.join(rootDir, 'control', `${PROPOSAL_IMPORT_RELEASE_FILE}.consume`)) } catch { /* fail-closed */ }
      return
    }
    const reject = (reason: string): void => {
      escalateOnce('proposal-import-release', reason)
      try { renameSync(path.join(rootDir, 'control', PROPOSAL_IMPORT_RELEASE_FILE), path.join(rootDir, 'control', `${PROPOSAL_IMPORT_RELEASE_FILE}.consume`)) } catch { /* insecure/absent */ }
    }
    let raw: unknown
    try { raw = JSON.parse(read.text) } catch { return reject('release-invalid-json') }
    const parsed = parseL4ReleaseRequest(raw)
    if (!parsed.ok) return reject(`release-${parsed.reason}`)
    const req = parsed.request
    const verified = verifyL4ReleaseRequest(req, deps.approvalKeys, now)
    if (!verified.ok) return reject(`release-${verified.reason}`)
    let nonceConsumed: boolean
    try {
      nonceConsumed = deps.store.kvGet(`${PROPOSAL_L4_RELEASE_CONSUMED_PREFIX}${verified.nonceHash}`) !== null
    } catch {
      engageAutoHold('state-unavailable')
      return reject('release-state-unavailable')
    }
    if (nonceConsumed) return reject('release-replay')
    const gateState = readGateState()
    if (gateState.readError) {
      engageAutoHold('state-unavailable')
      return reject('release-state-unavailable')
    }
    if (gateState.kill) return reject('release-kill')
    if (gateState.l4Hold) return reject('release-l4-hold')
    if (gateState.autoHold) return reject('release-l3-hold')
    const rec = em.byIssue.get(req.ticket)
    if (rec === undefined || rec.proposalId !== req.proposal_id) return reject('release-ticket-mismatch')
    if (rec.index.createdBy !== undefined && rec.index.createdBy !== 'l3-auto' && rec.index.createdBy !== 'l3') return reject('release-not-l3')
    const domain = rec.index.domain
    const priority = rec.index.priority
    const risk = rec.index.riskLevel
    const kind = rec.index.proposalKind
    if (!isL4DomainAllowed(domain) || (deps.allowedDomains !== undefined && domain !== undefined && !deps.allowedDomains.includes(domain))) {
      return reject('release-domain-not-allowed')
    }
    if (priority !== undefined && priority !== 'P2') return reject('release-not-p2')
    if (risk !== undefined && risk !== 'low') return reject('release-not-low')
    if (kind !== 'ops') return reject('release-proposal-kind-not-ops')
    const unsigned: Omit<L4ReleaseRecord, 'record_signature'> = {
      ticket: req.ticket, proposal_id: req.proposal_id, assignee: req.assignee, actor: req.actor, role: req.role,
      reason: req.reason, at: req.at, expires_at: req.expires_at, nonce_hash: verified.nonceHash,
      authorization_ref: verified.nonceHash, content_hash: req.content_hash, key_id: req.key_id,
    }
    const record = signL4ReleaseRecord(unsigned, verified.key)
    try {
      deps.writeMode?.assertWritable('proposal-l4:release-record')
      deps.store.kvSet(`${PROPOSAL_L4_RELEASE_CONSUMED_PREFIX}${verified.nonceHash}`, JSON.stringify({ ticket: req.ticket, at: new Date(now).toISOString() }))
      deps.store.kvSet(`${PROPOSAL_L4_RELEASE_PREFIX}${req.ticket}`, JSON.stringify(record))
      const auditNote = `intent=proposal-l4-release;class=proposal;ticket=${safePart(req.ticket)};proposal=${safePart(req.proposal_id)};actor=${safePart(req.actor)};role=${req.role};reason=${safePart(req.reason)};at=${safePart(req.at)};authorization_ref=${verified.nonceHash}`
      const ok = patrol(req.ticket, auditNote)
      if (!ok) {
        try { deps.store.kvDelete?.(`${PROPOSAL_L4_RELEASE_PREFIX}${req.ticket}`); deps.store.kvDelete?.(`${PROPOSAL_L4_RELEASE_CONSUMED_PREFIX}${verified.nonceHash}`) } catch { /* audit failure stop */ }
        engageAutoHold('release-audit-failed', req.ticket)
        return reject('release-audit-failed')
      }
      renameSync(path.join(rootDir, 'control', PROPOSAL_IMPORT_RELEASE_FILE), path.join(rootDir, 'control', `${PROPOSAL_IMPORT_RELEASE_FILE}.consume`))
    } catch (err) {
      engageAutoHold('release-consume-failed', req.ticket)
      reject('release-consume-failed')
      log(`[proposal-l4] release 消费失败：${err instanceof Error ? err.name : 'Error'}`)
    }
  }
  let currentAllowed = new Map<string, L4Eligibility & { allow: true }>()
  let currentL3 = new Set<string>()
  return {
    assigneeFor(ticket: string): string | undefined {
      const a = currentAllowed.get(ticket)
      return a !== undefined && a.allow ? a.assignee : undefined
    },
    isL3Source(ticket: string): boolean { return currentL3.has(ticket) },
    beginTick(): ProposalL4GateTick {
      const now = deps.clock()
      const today = localDate(now, deps.timezone)
      // 每拍仅构建一次映射（consume/reconcile 的写入由精确单键/映射更新反映，不再二次全量读）。
      const em = entryMap(today)
      if (!em.unavailable) {
        consumeReleaseFile(em, now)
        reconcileAuthorized(em)
      }
      const allowed = new Map<string, L4Eligibility & { allow: true }>()
      currentAllowed = allowed
      currentL3 = new Set([...em.l3Issues, ...em.byIssue.keys()])
      let reserved = false
      const auditFailure = { count: 0 }

      const dispatchAllowed = (issue: IssueRecord): L4Eligibility => {
        if (em.unavailable) { engageAutoHold('state-unavailable'); return { allow: false, reason: 'state-unavailable' } }
        const gateState = readGateState()
        if (gateState.readError) { engageAutoHold('state-unavailable'); return { allow: false, reason: 'state-unavailable' } }
        if (gateState.kill) return { allow: false, reason: 'kill' }
        if (gateState.l4Hold) return { allow: false, reason: 'l4-hold' }
        if (gateState.autoHold) return { allow: false, reason: 'l3-hold' }
        try {
          if (deps.store.kvGet(`${PROPOSAL_L4_VIOLATION_PREFIX}${issue.id}`) !== null) return { allow: false, reason: 'violation-recorded' }
        } catch {
          engageAutoHold('state-unavailable')
          return { allow: false, reason: 'state-unavailable' }
        }
        const existing = recordOf(issue.id)
        if (existing !== undefined) {
          const status = existing['status']
          if (status === 'authorized') return { allow: false, reason: 'already-authorized' }
          if (status === 'dispatch-failed') return { allow: false, reason: 'dispatch-failed' }
          const orphan = orphanEligibility(issue, existing)
          if (orphan === undefined) return { allow: false, reason: 'already-dispatched' }
          const selfToday = existing['created_day'] === today ? 1 : 0
          if (em.todayCount - selfToday + (reserved ? 1 : 0) >= effectiveCap) return { allow: false, reason: 'daily-cap' }
          return orphan
        }
        const rec = em.byIssue.get(issue.id)
        const index = rec?.index
        const desc = parseL4Description(issue.description)
        const proposalId = rec?.proposalId ?? desc.proposalId
        if (proposalId === undefined) return { allow: false, reason: 'metadata-unavailable' }
        let release: { assignee: string; authorizationRef: string } | undefined
        let releaseRaw: string | null
        try {
          releaseRaw = deps.store.kvGet(`${PROPOSAL_L4_RELEASE_PREFIX}${issue.id}`)
        } catch {
          engageAutoHold('state-unavailable')
          return { allow: false, reason: 'state-unavailable' }
        }
        if (releaseRaw !== null) {
          let parsed: unknown
          try { parsed = JSON.parse(releaseRaw) } catch { parsed = undefined }
          const verified = verifyL4ReleaseRecord(parsed, deps.approvalKeys, now, issue.id, proposalId)
          let nonceConsumed = false
          if (verified.ok) {
            try {
              nonceConsumed = deps.store.kvGet(`${PROPOSAL_L4_RELEASE_CONSUMED_PREFIX}${verified.nonceHash}`) !== null
            } catch {
              engageAutoHold('state-unavailable')
              return { allow: false, reason: 'state-unavailable' }
            }
          }
          if (verified.ok && nonceConsumed) {
            release = { assignee: verified.assignee, authorizationRef: verified.authorizationRef }
          } else if ((issue.assignee ?? '').trim() === '') {
            return { allow: false, reason: 'release-invalid' }
          }
        }
        const eligibility = evaluateL4Eligibility({
          sourceReason: 'provenance-l3', issue, ...(index !== undefined ? { index } : {}),
          mode: deps.mode, allowedDomains: deps.allowedDomains ?? PROPOSAL_L4_ALLOWED_DOMAINS,
          ...(release !== undefined ? { release } : {}),
        })
        if (!eligibility.allow) return eligibility
        if (em.todayCount + (reserved ? 1 : 0) >= effectiveCap) return { allow: false, reason: 'daily-cap' }
        return eligibility
      }

      return {
        evaluate(issue: IssueRecord, sourceReason: string): L4Verdict {
          if (sourceReason !== 'provenance-l3') {
            return { allow: false, reason: `provenance:${sourceReason}`, escalate: escalateOnce(issue.id, `provenance:${sourceReason}`, issue) }
          }
          const eligibility = dispatchAllowed(issue)
          if (!eligibility.allow) {
            return { allow: false, reason: eligibility.reason, escalate: escalateOnce(issue.id, eligibility.reason, issue) }
          }
          allowed.set(issue.id, eligibility)
          return { allow: true }
        },
        shouldReserve(ticket: string): boolean { return allowed.has(ticket) },
        reserve(issue: IssueRecord): { ok: true } | { ok: false; reason: string } {
          const eligibility = allowed.get(issue.id)
          if (eligibility === undefined) return { ok: false, reason: 'not-allowed' }
          if (reserved) return { ok: false, reason: 'daily-cap' }
          const gateState = readGateState()
          if (gateState.readError) { engageAutoHold('state-unavailable', issue.id); return { ok: false, reason: 'state-unavailable' } }
          if (gateState.kill) return { ok: false, reason: 'kill' }
          if (gateState.l4Hold) return { ok: false, reason: 'l4-hold' }
          if (gateState.autoHold) return { ok: false, reason: 'l3-hold' }
          const now2 = deps.clock()
          const today2 = localDate(now2, deps.timezone)
          // 同拍复用 beginTick 的映射（每拍 ≤1 次列表读）；仅跨日边界需按新日期重读。
          const fresh = today2 === today ? em : entryMap(today2)
          if (fresh.unavailable) { engageAutoHold('state-unavailable', issue.id); return { ok: false, reason: 'state-unavailable' } }
          const existing = fresh.dispatchByTicket.get(issue.id)
          const orphan = existing !== undefined ? orphanEligibility(issue, existing) : undefined
          if (existing !== undefined && orphan === undefined) { engageAutoHold('duplicate-dispatch', issue.id); return { ok: false, reason: 'already-dispatched' } }
          const selfToday = orphan !== undefined && existing?.['created_day'] === today2 ? 1 : 0
          const usedToday = fresh.todayCount - selfToday
          if (usedToday > effectiveCap) { engageAutoHold('daily-cap-overrun', issue.id); return { ok: false, reason: 'daily-cap' } }
          if (usedToday >= effectiveCap) return { ok: false, reason: 'daily-cap' }
          const base: Record<string, unknown> = {
            proposal_id: eligibility.proposalId, domain: eligibility.domain, mode: eligibility.mode,
            created_day: today2, actor: PROPOSAL_L4_ACTOR, at: new Date(now2).toISOString(),
            assignee: eligibility.assignee,
            ...(eligibility.authorizationRef !== undefined ? { authorization_ref: eligibility.authorizationRef } : {}),
            ...(orphan !== undefined ? { redispatch: 'orphan-redispatch' } : {}),
            reason: 'authorized',
          }
          const dkey = `${PROPOSAL_L4_DISPATCH_PREFIX}${issue.id}`
          const prevRaw = orphan !== undefined ? (deps.store.kvGet(dkey) ?? JSON.stringify(existing)) : null
          try {
            deps.writeMode?.assertWritable('proposal-l4:dispatch-write')
            deps.store.kvSet(dkey, JSON.stringify({ ...base, status: 'authorized' }))
          } catch (err) {
            log(`[proposal-l4][ALERT] 占帽写失败（不派发）ticket=${safePart(issue.id)}：${err instanceof Error ? err.name : 'Error'}`)
            engageAutoHold('state-unavailable', issue.id)
            return { ok: false, reason: 'state-unavailable' }
          }
          const dedupe = sha256HexText(canonicalJson({ ticket: issue.id, proposal: eligibility.proposalId, day: today2, mode: eligibility.mode, domain: eligibility.domain }))
          const note = `intent=proposal-auto-implement;class=proposal;proposal=${safePart(eligibility.proposalId)};ticket=${safePart(issue.id)};dedupe=${dedupe};mode=${eligibility.mode};domain=${safePart(eligibility.domain)};created_day=${today2};reason=authorized${eligibility.authorizationRef !== undefined ? `;authorization_ref=${eligibility.authorizationRef}` : ''}${orphan !== undefined ? ';redispatch=orphan-redispatch' : ''}`
          if (!patrol(issue.id, note, issue)) {
            if (orphan !== undefined) {
              try { deps.store.kvSet(dkey, prevRaw ?? JSON.stringify(existing)) } catch (err) {
                log(`[proposal-l4][ALERT] 孤儿 dispatch 恢复失败（不删键）ticket=${safePart(issue.id)}：${err instanceof Error ? err.name : 'Error'}`)
              }
            } else {
              try { deps.store.kvDelete?.(dkey) } catch { /* 取消失败由终态/审计兜底 */ }
            }
            auditFailure.count += 1
            engageAutoHold('audit-write-failed', issue.id)
            return { ok: false, reason: 'audit-write-failed' }
          }
          reserved = true
          return { ok: true }
        },
        markDispatched(ticket: string): void { markDispatchedShared(ticket) },
        markFailed(ticket: string, reason: string): void { markFailedShared(ticket, reason) },
      }
    },
    checkMergeDiff(ticket: string, entries: readonly L4DiffEntry[] | undefined): { checked: boolean; allow: boolean; reason?: string } {
      return checkMergeDiffShared(ticket, entries)
    },
    markDispatched(ticket: string): void { markDispatchedShared(ticket) },
    markFailed(ticket: string, reason: string): void { markFailedShared(ticket, reason) },
  }
}
