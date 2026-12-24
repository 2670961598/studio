/**
 * control/proposal-import/l3-recovery —— L3 状态解析与 pending 补写恢复（从 l3-trigger 拆件，满足 600 行阈）
 *
 * 依据：docs/quality/proposal-import-l3.md §4.2（pending 恢复/不重复建单/审计至多一次重复）。
 */
import type { EventRecord, IssueRecord } from '@studio-next/contract'
import type { ProposalAutoDeps } from './types.ts'
import {
  buildAutoIndexValue,
  buildAutoPatrolNote,
  buildAutoPatrolRecord,
  autoIdKey,
  autoSeenKey,
  descriptionHasProposalId,
  sanitizeAutoError,
  type AutoPending,
} from './materialize.ts'

export interface AutoRunRecord {
  status: 'done' | 'blocked' | 'running'
  triage_sha256: string
  auto_day: string
  started_at: string
  created_day?: string
  decided_at?: string
  reason?: string
}

export function parseRun(raw: string | null): AutoRunRecord | undefined {
  if (raw === null || raw === '') return undefined
  try {
    const o: unknown = JSON.parse(raw)
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return undefined
    const r = o as Record<string, unknown>
    if (r['status'] !== 'done' && r['status'] !== 'blocked' && r['status'] !== 'running') return undefined
    if (typeof r['triage_sha256'] !== 'string' || typeof r['auto_day'] !== 'string' || typeof r['started_at'] !== 'string') return undefined
    return {
      status: r['status'], triage_sha256: r['triage_sha256'], auto_day: r['auto_day'], started_at: r['started_at'],
      ...(typeof r['created_day'] === 'string' ? { created_day: r['created_day'] } : {}),
      ...(typeof r['decided_at'] === 'string' ? { decided_at: r['decided_at'] } : {}),
      ...(typeof r['reason'] === 'string' ? { reason: r['reason'] } : {}),
    }
  } catch { return undefined }
}

export function parsePending(raw: string): AutoPending | undefined {
  try {
    const o: unknown = JSON.parse(raw)
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return undefined
    const r = o as Record<string, unknown>
    if (typeof r['issue_id'] !== 'string' || typeof r['auto_day'] !== 'string' || typeof r['created_day'] !== 'string' || typeof r['content_hash'] !== 'string') return undefined
    return {
      issue_id: r['issue_id'], index_written: r['index_written'] === true, patrol_written: r['patrol_written'] === true,
      auto_day: r['auto_day'], created_day: r['created_day'], content_hash: r['content_hash'],
      ...(typeof r['dedupe_key'] === 'string' ? { dedupe_key: r['dedupe_key'] } : {}),
      ...(typeof r['triage_ref'] === 'string' ? { triage_ref: r['triage_ref'] } : {}),
      ...(typeof r['domain'] === 'string' ? { domain: r['domain'] } : {}),
      ...(r['proposal_kind'] === 'ops' ? { proposal_kind: 'ops' } : {}),
      ...(r['mode'] === 'canary' || r['mode'] === 'on' ? { mode: r['mode'] } : {}),
      ...(typeof r['decided_at'] === 'string' ? { decided_at: r['decided_at'] } : {}),
    }
  } catch { return undefined }
}

export function parseAttempt(raw: string | null): { auto_day: string; attempts: number; last_reason: string } | undefined {
  if (raw === null || raw === '') return undefined
  try {
    const o: unknown = JSON.parse(raw)
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return undefined
    const r = o as Record<string, unknown>
    if (typeof r['auto_day'] !== 'string' || typeof r['attempts'] !== 'number' || !Number.isInteger(r['attempts'])) return undefined
    return { auto_day: r['auto_day'], attempts: r['attempts'], last_reason: typeof r['last_reason'] === 'string' ? r['last_reason'] : '' }
  } catch { return undefined }
}

export function clearKv(store: ProposalAutoDeps['store'], key: string): void {
  if (typeof store.kvDelete === 'function') store.kvDelete(key)
  else store.kvSet(key, '')
}

export async function recoverAutoPending(
  deps: ProposalAutoDeps,
  pendingKey: string,
  pending: AutoPending,
  pid: string,
  alerts: string[],
  nowIso: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const dirs = [deps.companyDir, deps.rootDir]
  const alert = (code: string, detail = ''): void => {
    alerts.push(code)
    deps.log(`[proposal-auto][ALERT] ${code}${detail === '' ? '' : ` ${detail}`}`)
  }
  if (typeof deps.platform.issues.list !== 'function') {
    alert('platform-double-check-unavailable', `proposal=${pid}`)
    return { ok: false, reason: 'platform-double-check-unavailable' }
  }
  let issues: readonly IssueRecord[]
  try { issues = await deps.platform.issues.list({}) } catch (err) {
    alert('pending-platform-check-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
    return { ok: false, reason: 'platform-double-check-unavailable' }
  }
  const found = issues.find((issue) => issue.id === pending.issue_id || (typeof issue.description === 'string' && descriptionHasProposalId(issue.description, pid)))
  if (found === undefined) {
    alert('pending-ticket-not-found', `proposal=${pid}`)
    return { ok: false, reason: 'pending-ticket-not-found' }
  }
  let updated: AutoPending = { ...pending }
  const idKey = autoIdKey(pid)
  let existingSeen: string | null = null
  let existingId: string | null = null
  try {
    if (pending.dedupe_key !== undefined) existingSeen = deps.store.kvGet(autoSeenKey(pending.dedupe_key))
    existingId = deps.store.kvGet(idKey)
  } catch (err) {
    alert('index-read-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
    return { ok: false, reason: 'index-read-failed' }
  }
  const seenMissing = existingSeen === null || existingSeen === ''
  const idMissing = existingId === null || existingId === ''
  if (seenMissing || idMissing) {
    if (seenMissing && pending.dedupe_key === undefined) {
      alert('pending-metadata-missing', `proposal=${pid}`)
      return { ok: false, reason: 'pending-metadata-missing' }
    }
    let value: string
    if (!seenMissing && existingSeen !== null) {
      value = existingSeen
    } else if (!idMissing && existingId !== null) {
      value = existingId
    } else {
      if (pending.dedupe_key === undefined || pending.triage_ref === undefined || pending.domain === undefined || pending.proposal_kind !== 'ops' || pending.mode === undefined) {
        alert('pending-metadata-missing', `proposal=${pid}`)
        return { ok: false, reason: 'pending-metadata-missing' }
      }
      value = buildAutoIndexValue({
        proposal_id: pid, dedupe_key: pending.dedupe_key, triage_ref: pending.triage_ref,
        priority: 'P2', risk_level: 'low', domain: pending.domain, proposal_kind: pending.proposal_kind, issue_id: pending.issue_id,
        decided_at: pending.decided_at ?? nowIso, mode: pending.mode, auto_day: pending.auto_day,
        created_day: pending.created_day, content_hash: pending.content_hash,
      })
    }
    let writeFailed = false
    if (seenMissing && pending.dedupe_key !== undefined) {
      try { deps.store.kvSet(autoSeenKey(pending.dedupe_key), value) } catch (err) {
        alert('index-write-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
        writeFailed = true
      }
    }
    if (idMissing) {
      try { deps.store.kvSet(idKey, value) } catch (err) {
        alert('index-write-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
        writeFailed = true
      }
    }
    if (writeFailed) return { ok: false, reason: 'index-write-failed' }
  }
  let verifySeen: string | null = null
  let verifyId: string | null = null
  try {
    if (pending.dedupe_key !== undefined) verifySeen = deps.store.kvGet(autoSeenKey(pending.dedupe_key))
    verifyId = deps.store.kvGet(idKey)
  } catch (err) {
    alert('index-read-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
    return { ok: false, reason: 'index-read-failed' }
  }
  if (pending.dedupe_key === undefined || verifySeen === null || verifySeen === '' || verifyId === null || verifyId === '') {
    alert('index-incomplete', `proposal=${pid}`)
    return { ok: false, reason: 'index-incomplete' }
  }
  if (updated.index_written !== true) {
    updated = { ...updated, index_written: true }
    try { deps.store.kvSet(pendingKey, JSON.stringify(updated)) } catch (err) {
      alert('pending-write-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
      return { ok: false, reason: 'pending-write-failed' }
    }
  }
  if (!updated.patrol_written) {
    if (typeof deps.store.appendEvent === 'function') {
      try {
        deps.writeMode?.assertEventAllowed('PATROL')
        const note = buildAutoPatrolNote({
          candidate: {
            proposal_id: pid,
            dedupe_key: pending.dedupe_key ?? '',
            triage_ref: pending.triage_ref ?? '',
            mode: pending.mode ?? 'canary',
            auto_day: pending.auto_day,
            created_day: pending.created_day,
            content_hash: pending.content_hash,
            decided_at: pending.decided_at ?? nowIso,
          },
        })
        const rec: EventRecord = buildAutoPatrolRecord(deps, found, note, deps.clock())
        deps.store.appendEvent(rec)
      } catch (err) {
        alert('patrol-write-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
        return { ok: false, reason: 'patrol-write-failed' }
      }
    }
    updated = { ...updated, patrol_written: true }
    try { deps.store.kvSet(pendingKey, JSON.stringify(updated)) } catch (err) {
      alert('pending-write-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
      return { ok: false, reason: 'pending-write-failed' }
    }
  }
  try { clearKv(deps.store, pendingKey) } catch (err) {
    alert('pending-clear-failed', `proposal=${pid} err=${sanitizeAutoError(err, dirs)}`)
    return { ok: false, reason: 'pending-clear-failed' }
  }
  deps.log(`[proposal-auto] pending 恢复完成 proposal=${pid} issue=${found.id}`)
  return { ok: true }
}
