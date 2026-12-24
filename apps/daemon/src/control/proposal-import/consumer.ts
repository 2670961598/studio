/**
 * control/proposal-import/consumer —— L2 拍边界消费：开关/kill/幂等/日帽/验签/网关建单/索引/PATROL
 *
 * 依据：docs/quality/proposal-import-l2.md §2.1（前置条件）/§2.2（建单动作边界）/§3/§4。
 * 纪律：默认关（缺配置=关；proposalAutoCreate 必须严格 false）；kill 未知态 fail-closed；
 *   网关成功后才写索引，失败不写索引、不吞错、下一拍重试；请求带 id 消费改名 .consume；
 *   建单仅经注入的 gated platform.issues.create（初始态=新单/type=task/不 assign 不 approve）；
 *   PATROL note 复用既有事件词；拒绝/失败日志不含密钥/宿主绝对路径。
 */
import path from 'node:path'
import type { EventRecord, IssueRecord } from '@studio-next/contract'
import {
  consumeProposalImportRequest,
  proposalImportRequestFile,
  readSecureText,
  writeProposalImportResult,
} from './channel.ts'
import {
  PROPOSAL_ID_PREFIX,
  PROPOSAL_IMPORT_APPROVALS_FILE,
  PROPOSAL_IMPORT_LAST_SEEN_KV_KEY,
  PROPOSAL_KILL_KV_KEY,
  PROPOSAL_SEEN_PREFIX,
  type ProposalImportDeps,
  type ProposalImportFace,
  type ProposalImportOutcome,
  type ProposalImportRequest,
  type ProposalImportResult,
} from './types.ts'
import { analyzeProposal, parseRequest } from './validation.ts'

/** kill 开关语义（fail-closed）：仅缺省/空串/明确 false 视为未置位；其余一律停机 */
export function isProposalKillEngaged(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined || raw === '') return false
  return raw !== 'false'
}

function dayOf(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10)
}

function descriptionHasProposalId(description: string, proposalId: string): boolean {
  const target = `- proposal_id: ${proposalId}`
  return description.split(/\r?\n/).some((line) => line.trim() === target)
}

function sanitizeNotePart(value: string): string {
  return value.replaceAll(';', '；').replaceAll('\n', ' ').replaceAll('\r', ' ').slice(0, 128)
}

function sanitizeError(err: unknown, deps: ProposalImportDeps): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  let safe = raw
  for (const p of [deps.companyDir, deps.rootDir]) {
    if (p !== '') safe = safe.replaceAll(p, '<dir>')
  }
  safe = safe.replace(/(?:\/(?:Users|home|Volumes|private|var|tmp|opt|etc|root|mnt|srv)\/|[A-Za-z]:[\\/])[^\s'"]*/gi, '<path>')
  return safe.slice(0, 200)
}

function errorReason(outcome: ProposalImportOutcome): string {
  return outcome.kind === 'rejected' || outcome.kind === 'failed' ? outcome.reason : outcome.kind
}

function buildPatrolRecord(deps: ProposalImportDeps, issue: IssueRecord, note: string, ts: number): EventRecord {
  return {
    id: deps.makeId(ts),
    ts,
    company: deps.company,
    issue: issue.id,
    event: 'PATROL',
    actor: deps.auditActor,
    attempt: 1,
    level: Math.min(9, Math.max(1, issue.level ?? 1)),
    dept: issue.dept ?? deps.auditDeptFallback,
    tokens: { input: 0 },
    note,
  }
}

function countDailyPriority(entries: ReadonlyArray<{ key: string; value: string }>, day: string, priority: 'P0' | 'P1'): number {
  const seen = new Set<string>()
  let count = 0
  for (const entry of entries) {
    if (!entry.key.startsWith(PROPOSAL_ID_PREFIX) || entry.key.startsWith(PROPOSAL_SEEN_PREFIX) || entry.key.startsWith('proposal.import.')) continue
    if (!entry.key.startsWith('proposal.<') && !/^proposal\.(PROP-\d{8}-\d{2,})$/.test(entry.key)) continue
    let value: unknown
    try { value = JSON.parse(entry.value) } catch { continue }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const o = value as Record<string, unknown>
    if (o['priority'] !== priority || typeof o['decided_at'] !== 'string' || !o['decided_at'].startsWith(day)) continue
    const id = typeof o['proposal_id'] === 'string' ? o['proposal_id'] : entry.key
    if (seen.has(id)) continue
    seen.add(id)
    count += 1
  }
  return count
}

function terminalReject(
  deps: ProposalImportDeps,
  rootDir: string,
  requestFile: string | undefined,
  id: string,
  proposalId: string | undefined,
  reason: string,
): ProposalImportOutcome {
  try {
    deps.store.kvSet(PROPOSAL_IMPORT_LAST_SEEN_KV_KEY, id)
  } catch (err) {
    deps.log(`[proposal-import] lastSeenId 写入失败：${sanitizeError(err, deps)}`)
  }
  consumeProposalImportRequest(rootDir, requestFile)
  const result: ProposalImportResult = {
    id,
    ok: false,
    status: 'rejected',
    ...(proposalId !== undefined ? { proposal_id: proposalId } : {}),
    reason,
  }
  try {
    writeProposalImportResult(rootDir, result, requestFile)
  } catch (err) {
    deps.log(`[proposal-import] 拒绝回执写入失败：${sanitizeError(err, deps)}`)
  }
  deps.log(`[proposal-import] 拒绝建单（id=${sanitizeNotePart(id)}${proposalId !== undefined ? ` proposal=${proposalId}` : ''} reason=${sanitizeNotePart(reason)}）`)
  return { kind: 'rejected', ...(proposalId !== undefined ? { proposalId } : {}), reason }
}

function finishSkipped(
  deps: ProposalImportDeps,
  rootDir: string,
  requestFile: string | undefined,
  id: string,
  proposalId: string,
  issueId?: string,
): ProposalImportOutcome {
  try { deps.store.kvSet(PROPOSAL_IMPORT_LAST_SEEN_KV_KEY, id) } catch { /* 去重位兜底失败不阻断回执 */ }
  consumeProposalImportRequest(rootDir, requestFile)
  try {
    writeProposalImportResult(rootDir, {
      id,
      ok: true,
      status: 'skipped',
      proposal_id: proposalId,
      reason: 'already-created',
      ...(issueId !== undefined ? { issue_id: issueId } : {}),
    }, requestFile)
  } catch { /* 回执写失败不吞掉幂等跳过结论 */ }
  deps.log(`[proposal-import] 幂等跳过（id=${sanitizeNotePart(id)} proposal=${proposalId} reason=already-created）`)
  return { kind: 'skipped', proposalId, reason: 'already-created' }
}

/** 创建 L2 控制面消费面（runServe 拍边界调用 check()） */
export function createProposalImportFace(deps: ProposalImportDeps): ProposalImportFace {
  const rootDir = path.resolve(deps.rootDir)
  const companyDir = path.resolve(deps.companyDir)
  const requestFile = deps.requestFile
  const p0Cap = deps.p0DailyCap ?? 1
  const p1Cap = deps.p1DailyCap ?? 2
  let inFlight = false

  const switchesOn = (): boolean =>
    deps.switches.programEnabled && deps.switches.l2 && deps.switches.importEnabled && (deps.switches.proposalAutoCreate === 'false' || deps.switches.proposalAutoCreate === 'canary' || deps.switches.proposalAutoCreate === 'on')

  const check = async (): Promise<ProposalImportOutcome> => {
    if (!switchesOn()) return { kind: 'disabled' }
    if (inFlight) return { kind: 'busy' }
    inFlight = true
    try {
      let killRaw: string | null
      try {
        killRaw = deps.store.kvGet(PROPOSAL_KILL_KV_KEY)
      } catch (err) {
        deps.log(`[proposal-import] kill 开关读取失败（fail-closed 不动作）：${sanitizeError(err, deps)}`)
        return { kind: 'killed' }
      }
      if (isProposalKillEngaged(killRaw)) {
        deps.log('[proposal-import] proposal.kill 已置位（未知态同样 fail-closed）——不动作')
        return { kind: 'killed' }
      }

      const reqPath = proposalImportRequestFile(rootDir, requestFile)
      const reqRead = readSecureText(reqPath, { requireNoGroupOtherWrite: true, label: 'request' })
      if (!reqRead.ok) {
        if (reqRead.kind === 'absent') return { kind: 'absent' }
        deps.log(`[proposal-import] 请求文件安全读取失败（fail-closed 不动作）：${reqRead.reason}`)
        return { kind: 'rejected', reason: reqRead.reason }
      }
      let parsedRaw: unknown
      try {
        parsedRaw = JSON.parse(reqRead.text)
      } catch {
        deps.log('[proposal-import] 请求文件不是合法 JSON（fail-closed 不动作）')
        return { kind: 'rejected', reason: 'invalid-request-json' }
      }
      const parsed = parseRequest(parsedRaw)
      if (!parsed.ok) {
        deps.log(`[proposal-import] 请求校验失败（fail-closed 不动作）：${parsed.reason}`)
        return { kind: 'rejected', reason: parsed.reason }
      }
      const request: ProposalImportRequest = parsed.request
      const id = request.id

      let lastSeen: string | null = null
      try { lastSeen = deps.store.kvGet(PROPOSAL_IMPORT_LAST_SEEN_KV_KEY) } catch { lastSeen = null }
      if (lastSeen === id) {
        consumeProposalImportRequest(rootDir, requestFile)
        return { kind: 'duplicate', id }
      }

      const triagePath = path.resolve(companyDir, request.triage_file)
      const l0Path = path.resolve(companyDir, request.l0_file)
      for (const p of [triagePath, l0Path]) {
        if (!p.startsWith(`${companyDir}${path.sep}`)) {
          return terminalReject(deps, rootDir, requestFile, id, request.proposal_id, 'path-escape')
        }
      }
      const triageRead = readSecureText(triagePath, { label: 'triage' })
      if (!triageRead.ok) {
        return terminalReject(deps, rootDir, requestFile, id, request.proposal_id, triageRead.kind === 'absent' ? 'missing-triage-file' : `triage-${triageRead.reason}`)
      }
      const l0Read = readSecureText(l0Path, { label: 'l0' })
      if (!l0Read.ok) {
        return terminalReject(deps, rootDir, requestFile, id, request.proposal_id, l0Read.kind === 'absent' ? 'missing-l0-file' : `l0-${l0Read.reason}`)
      }
      const approvalName = deps.approvalsFile ?? PROPOSAL_IMPORT_APPROVALS_FILE
      const approvalsPath = path.resolve(companyDir, 'control', approvalName)
      if (!approvalsPath.startsWith(`${companyDir}${path.sep}`)) {
        return terminalReject(deps, rootDir, requestFile, id, request.proposal_id, 'approvals-path-escape')
      }
      const approvalsRead = readSecureText(approvalsPath, { requireNoGroupOtherWrite: true, label: 'approvals' })
      if (!approvalsRead.ok) {
        const reason = approvalsRead.kind === 'absent'
          ? 'unconfirmed'
          : approvalsRead.kind === 'problem'
            ? `approvals-${approvalsRead.reason}`
            : approvalsRead.reason
        return terminalReject(deps, rootDir, requestFile, id, request.proposal_id, reason)
      }

      const now = deps.clock()
      const analyzed = analyzeProposal({
        proposalId: request.proposal_id,
        triageText: triageRead.text,
        l0Text: l0Read.text,
        approvalsText: approvalsRead.text,
        keys: deps.approvalKeys,
        people: deps.people(),
        now,
      })
      if (!analyzed.ok) {
        return terminalReject(deps, rootDir, requestFile, id, request.proposal_id, analyzed.reason)
      }
      const candidate = analyzed.candidate

      const seenKey = `${PROPOSAL_SEEN_PREFIX}${candidate.dedupe_key}`
      const idKey = `${PROPOSAL_ID_PREFIX}${candidate.proposal_id}`
      let existingSeen: string | null = null
      let existingId: string | null = null
      try {
        existingSeen = deps.store.kvGet(seenKey)
        existingId = deps.store.kvGet(idKey)
      } catch (err) {
        deps.log(`[proposal-import] 幂等索引读取失败（fail-closed 不建单）：${sanitizeError(err, deps)}`)
        return { kind: 'failed', proposalId: candidate.proposal_id, reason: 'index-read-failed' }
      }
      if (existingSeen !== null || existingId !== null) {
        return finishSkipped(deps, rootDir, requestFile, id, candidate.proposal_id)
      }
      // 二次校验：平台侧已有同 proposal_id 描述的单（防崩溃窗口重复建单）
      if (typeof deps.platform.issues.list === 'function') {
        try {
          const issues = await deps.platform.issues.list({})
          const dup = issues.find((issue) => typeof issue.description === 'string' && descriptionHasProposalId(issue.description, candidate.proposal_id))
          if (dup !== undefined) {
            const decidedAt = new Date(now).toISOString()
            const indexValue = JSON.stringify({
              state: 'ticket-created', issue_id: dup.id, triage_ref: candidate.triage_ref, decided_at: decidedAt,
              actor: candidate.approval.actor, proposal_id: candidate.proposal_id, dedupe_key: candidate.dedupe_key,
              priority: candidate.priority, approved_at: candidate.approval.approved_at,
              approved_content_hash: candidate.approval.approved_content_hash, key_id: candidate.approval.key_id,
            })
            try {
              deps.store.kvSet(seenKey, indexValue)
              deps.store.kvSet(idKey, indexValue)
            } catch { /* 已存在平台单时索引写失败不改跳过结论 */ }
            return finishSkipped(deps, rootDir, requestFile, id, candidate.proposal_id, dup.id)
          }
        } catch (err) {
          deps.log(`[proposal-import] 平台二次校验读取失败（fail-closed 不建单）：${sanitizeError(err, deps)}`)
          return { kind: 'failed', proposalId: candidate.proposal_id, reason: 'platform-double-check-failed' }
        }
      }
      // 日帽（P0≤1 / P1≤2 默认；按当日已建索引计；超限拒绝不绕过）
      if (candidate.priority === 'P0' || candidate.priority === 'P1') {
        if (typeof deps.store.listProposalEntries !== 'function') {
          return terminalReject(deps, rootDir, requestFile, id, candidate.proposal_id, 'daily-cap-unavailable')
        }
        let entries: ReadonlyArray<{ key: string; value: string }>
        try { entries = deps.store.listProposalEntries() } catch {
          return terminalReject(deps, rootDir, requestFile, id, candidate.proposal_id, 'daily-cap-unavailable')
        }
        const day = dayOf(now)
        const count = countDailyPriority(entries, day, candidate.priority)
        const cap = candidate.priority === 'P0' ? p0Cap : p1Cap
        if (count >= cap) {
          return terminalReject(deps, rootDir, requestFile, id, candidate.proposal_id, candidate.priority === 'P0' ? 'daily-cap-p0' : 'daily-cap-p1')
        }
      }

      try {
        deps.writeMode?.assertWritable('proposal-import:issues.create')
      } catch (err) {
        deps.log(`[proposal-import] 写态闸拒绝（不建单）：${sanitizeError(err, deps)}`)
        return { kind: 'failed', proposalId: candidate.proposal_id, reason: 'write-mode-read-only' }
      }

      let created: IssueRecord
      try {
        created = await deps.platform.issues.create({
          title: candidate.ticket.title,
          description: candidate.ticket.description,
          type: 'task',
          initialState: '新单',
          level: candidate.ticket.level,
        })
      } catch (err) {
        const reason = sanitizeError(err, deps)
        deps.log(`[proposal-import] 网关建单失败（不写索引，下一拍重试同键幂等）：${reason}`)
        try {
          writeProposalImportResult(rootDir, {
            id, ok: false, status: 'failed', proposal_id: candidate.proposal_id, reason,
          }, requestFile)
        } catch { /* 失败回执写不出不吞掉失败结论 */ }
        return { kind: 'failed', proposalId: candidate.proposal_id, reason: 'platform-create-failed' }
      }

      const decidedAt = new Date(now).toISOString()
      const indexValue = JSON.stringify({
        state: 'ticket-created',
        issue_id: created.id,
        triage_ref: candidate.triage_ref,
        decided_at: decidedAt,
        actor: candidate.approval.actor,
        proposal_id: candidate.proposal_id,
        dedupe_key: candidate.dedupe_key,
        priority: candidate.priority,
        approved_at: candidate.approval.approved_at,
        approved_content_hash: candidate.approval.approved_content_hash,
        key_id: candidate.approval.key_id,
      })
      deps.store.kvSet(seenKey, indexValue)
      deps.store.kvSet(idKey, indexValue)

      const note =
        `intent=proposal-import;class=proposal;proposal=${sanitizeNotePart(candidate.proposal_id)};` +
        `dedupe=${candidate.dedupe_key};triage=${sanitizeNotePart(candidate.triage_ref)};` +
        `actor=${sanitizeNotePart(candidate.approval.actor)};approved_at=${sanitizeNotePart(candidate.approval.approved_at)};` +
        `content_hash=${candidate.approval.approved_content_hash};key_id=${candidate.approval.key_id}`
      if (typeof deps.store.appendEvent === 'function') {
        try {
          deps.writeMode?.assertEventAllowed('PATROL')
          deps.store.appendEvent(buildPatrolRecord(deps, created, note, deps.clock()))
        } catch (err) {
          deps.log(`[proposal-import] PATROL 审计落账失败（已建单不回滚）：${sanitizeError(err, deps)}`)
        }
      }
      deps.store.kvSet(PROPOSAL_IMPORT_LAST_SEEN_KV_KEY, id)
      consumeProposalImportRequest(rootDir, requestFile)
      try {
        writeProposalImportResult(rootDir, {
          id, ok: true, status: 'created', proposal_id: candidate.proposal_id, issue_id: created.id,
        }, requestFile)
      } catch (err) {
        deps.log(`[proposal-import] 成功回执写入失败：${sanitizeError(err, deps)}`)
      }
      deps.log(`[proposal-import] 已建单（proposal=${candidate.proposal_id} issue=${created.id} priority=${candidate.priority} 初始态=新单/不派工）`)
      return { kind: 'created', proposalId: candidate.proposal_id, issueId: created.id, dedupeKey: candidate.dedupe_key }
    } catch (err) {
      const reason = sanitizeError(err, deps)
      deps.log(`[proposal-import] 消费异常（不吞错，fail-closed）：${reason}`)
      return { kind: 'failed', reason }
    } finally {
      inFlight = false
    }
  }

  return { check }
}

export { errorReason }
