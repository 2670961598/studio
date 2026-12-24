/**
 * control/proposal-import/l3-trigger —— L3 自动建单触发/幂等/失败恢复面（默认关）
 *
 * 依据：docs/quality/proposal-import-l3.md §2.2（触发模型/幂等/结果）、§3.3/§3.4（去重/日帽）、
 * §4.2（pending/失败即停/审计）、§5（交叉开关/kill/hold）。每拍 check() 至多一次；
 * 不调用 LLM；不读 approvals/不验签；不自动 assign/approve/派发/合并/部署。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { IssueRecord } from '@studio-next/contract'
import {
  AUTO_ACTOR,
  PROPOSAL_AUTO_HOLD_KV_KEY,
  PROPOSAL_AUTO_MAX_ATTEMPTS,
  PROPOSAL_AUTO_MODES,
  PROPOSAL_AUTO_RESULT_SCHEMA,
  PROPOSAL_KILL_KV_KEY,
  type ProposalAutoCheckContext,
  type ProposalAutoDeps,
  type ProposalAutoFace,
  type ProposalAutoOutcome,
} from './types.ts'
import { isProposalKillEngaged } from './consumer.ts'
import {
  analyzeAuto,
  autoTicketPayload,
  evaluateAutoEligibility,
  parseStrictL0ForAuto,
  parseStrictTriageForAuto,
  type AutoCandidate,
} from './l3-auto.ts'
import {
  buildAutoIndexValue,
  buildAutoPatrolNote,
  buildAutoPatrolRecord,
  autoAttemptKey,
  autoFirstSeenKey,
  autoIdKey,
  autoIndexFieldsFromCandidate,
  autoPendingKey,
  autoRunKey,
  autoSeenKey,
  countAutoCreatedWithPending,
  descriptionHasProposalId,
  effectiveAutoCap,
  sanitizeAutoError,
  sanitizeNotePart,
  type AutoPending,
} from './materialize.ts'
import { clearKv, parseAttempt, parsePending, parseRun, recoverAutoPending, type AutoRunRecord } from './l3-recovery.ts'

interface ResultSkipped { proposal_id: string; reason: string }
interface ResultCreated { proposal_id: string; issue_id: string }
import {
  dayDiff,
  isAfterRunTime,
  listTriageDates,
  localDate,
  readControlSecure,
  readProposalReport,
  sha256HexText,
  writeProposalAutoResult,
} from './proposal-auto-io.ts'

export function createProposalAutoFace(deps: ProposalAutoDeps): ProposalAutoFace {
  const rootDir = path.resolve(deps.rootDir)
  const companyDir = path.resolve(deps.companyDir)
  const tz = deps.l3.timezone
  const dirs = [companyDir, rootDir]
  let inFlight = false

  const log = (line: string): void => { deps.log(line) }
  const alert = (alerts: string[], code: string, detail = ''): void => {
    alerts.push(code)
    log(`[proposal-auto][ALERT] ${code}${detail === '' ? '' : ` ${detail}`}`)
  }
  const errText = (err: unknown): string => sanitizeAutoError(err, dirs)

  const listEntries = (): ReadonlyArray<{ key: string; value: string }> | null => {
    if (typeof deps.store.listProposalEntries !== 'function') return null
    try { return deps.store.listProposalEntries() } catch { return null }
  }

  const writeResult = (date: string, result: Record<string, unknown>): void => {
    try { writeProposalAutoResult(rootDir, date, result) } catch (err) {
      log(`[proposal-auto] 结果文件写入失败（不阻断已建单）：${errText(err)}`)
    }
  }

  const setHold = (reason: string, nowIso: string): void => {
    try {
      deps.store.kvSet(PROPOSAL_AUTO_HOLD_KV_KEY, JSON.stringify({ reason, at: nowIso, by: AUTO_ACTOR }))
    } catch (err) {
      log(`[proposal-auto] hold 写入失败：${errText(err)}`)
    }
  }

  const updateAttempt = (pid: string, date: string, reason: string): number => {
    const key = autoAttemptKey(pid)
    let prev: { auto_day: string; attempts: number } | undefined
    try { prev = parseAttempt(deps.store.kvGet(key)) } catch { prev = undefined }
    const attempts = (prev !== undefined && prev.auto_day === date ? prev.attempts : 0) + 1
    try { deps.store.kvSet(key, JSON.stringify({ auto_day: date, attempts, last_reason: reason })) } catch (err) {
      log(`[proposal-auto] attempt 写入失败：${errText(err)}`)
    }
    return attempts
  }

  const clearFirstSeen = (date: string): void => {
    try { clearKv(deps.store, autoFirstSeenKey(date)) } catch (err) {
      log(`[proposal-auto] firstSeen 清理失败：${errText(err)}`)
    }
  }

  const setRun = (date: string, rec: AutoRunRecord): void => {
    deps.store.kvSet(autoRunKey(date), JSON.stringify(rec))
  }

  const check = async (ctx: ProposalAutoCheckContext = {}): Promise<ProposalAutoOutcome> => {
    const mode = deps.switches.proposalAutoCreate
    const switchesOn = deps.switches.programEnabled && deps.switches.l2 && deps.switches.importEnabled &&
      PROPOSAL_AUTO_MODES.has(mode) && mode !== 'false'
    if (!switchesOn) return { kind: 'disabled' }
    if (inFlight) return { kind: 'busy' }
    inFlight = true
    const alerts: string[] = []
    try {
      let killRaw: string | null
      let holdRaw: string | null
      try {
        killRaw = deps.store.kvGet(PROPOSAL_KILL_KV_KEY)
        holdRaw = deps.store.kvGet(PROPOSAL_AUTO_HOLD_KV_KEY)
      } catch (err) {
        log(`[proposal-auto] kill/hold 读取失败（fail-closed 不动作）：${errText(err)}`)
        return { kind: 'held', reason: 'kill-read-failed' }
      }
      if (isProposalKillEngaged(killRaw)) {
        log('[proposal-auto] proposal.kill 已置位（未知态同样 fail-closed）——不动作')
        return { kind: 'killed' }
      }
      if (isProposalKillEngaged(holdRaw)) {
        log('[proposal-auto] proposal.auto.hold 已置位（仅停 L3；未知态 fail-closed）——不动作')
        return { kind: 'held', reason: 'hold-engaged' }
      }
      const now = deps.clock()
      const nowIso = new Date(now).toISOString()
      if (!isAfterRunTime(now, deps.l3.runAfter, tz)) return { kind: 'noop', reason: 'before-run-after' }
      const today = localDate(now, tz)
      const autoMode: 'canary' | 'on' = mode === 'canary' ? 'canary' : 'on'

      const listed = listTriageDates(companyDir)
      if (!listed.ok) {
        alert(alerts, 'proposals-dir-unsafe', listed.reason)
        return { kind: 'failed', reason: listed.reason }
      }
      const eligibleDates = listed.dates.filter((d) => d <= today)
      const trigger = deps.l3.trigger
      let dates = eligibleDates
      if (trigger === 'ready') {
        dates = eligibleDates.filter((d) => existsSync(path.join(companyDir, 'reports', 'proposals', `triage-${d}.ready`)))
      } else if (trigger === 'manual') {
        dates = eligibleDates.filter((d) => existsSync(path.join(rootDir, 'control', `proposal-auto-trigger-${d}.json`)))
      }
      const date = dates[0]
      if (date === undefined) return { kind: 'absent' }
      let startedAt = nowIso

      const triageRead = readProposalReport(companyDir, `triage-${date}.json`)
      if (!triageRead.ok) {
        if (triageRead.kind === 'absent') return { kind: 'absent' }
        const reason = `triage-${triageRead.reason}`
        alert(alerts, reason, `day=${date}`)
        try {
          setRun(date, { status: 'blocked', triage_sha256: '', auto_day: date, started_at: nowIso, decided_at: nowIso, reason })
        } catch (err) {
          log(`[proposal-auto] blocked 状态写入失败：${errText(err)}`)
        }
        clearFirstSeen(date)
        writeResult(date, { schema_version: PROPOSAL_AUTO_RESULT_SCHEMA, date, auto_day: date, created_day: today, mode: autoMode, trigger, triage_sha256: '', created: [], skipped: [], alerts, blocked: true, reason })
        return { kind: 'blocked', date, reason }
      }
      const triageSha = sha256HexText(triageRead.text)
      const runKey = autoRunKey(date)
      let runRaw: string | null
      try { runRaw = deps.store.kvGet(runKey) } catch (err) {
        alert(alerts, 'run-read-failed', `day=${date} err=${errText(err)}`)
        setHold('run-read-failed', nowIso)
        return { kind: 'held', reason: 'run-read-failed' }
      }
      const run = parseRun(runRaw)
      if (run !== undefined && (run.status === 'done' || run.status === 'blocked')) {
        if (run.triage_sha256 !== triageSha) {
          alert(alerts, run.status === 'done' ? 'triage-rewritten-after-done' : 'triage-rewritten-after-blocked', `day=${date}`)
        }
        return run.status === 'blocked'
          ? { kind: 'blocked', date, reason: run.reason ?? 'blocked' }
          : { kind: 'noop', reason: 'done' }
      }

      const lag = dayDiff(today, date)
      if (lag > deps.l3.maxLagDays) {
        const reason = 'stale-exceeds-maxlag'
        try {
          setRun(date, { status: 'done', triage_sha256: triageSha, auto_day: date, started_at: nowIso, decided_at: nowIso, reason })
        } catch (err) {
          alert(alerts, 'run-write-failed', `day=${date} err=${errText(err)}`)
          return { kind: 'failed', date, reason: 'run-write-failed' }
        }
        clearFirstSeen(date)
        alert(alerts, reason, `day=${date}`)
        writeResult(date, { schema_version: PROPOSAL_AUTO_RESULT_SCHEMA, date, auto_day: date, created_day: today, mode: autoMode, trigger, triage_sha256: triageSha, created: [], skipped: [], alerts, reason })
        return { kind: 'done', date, created: 0, skipped: 0 }
      }

      const blockDay = async (reason: string): Promise<ProposalAutoOutcome> => {
        const day: string = date
        alert(alerts, reason, `day=${day}`)
        try {
          setRun(day, { status: 'blocked', triage_sha256: triageSha, auto_day: day, started_at: startedAt, decided_at: nowIso, reason })
        } catch (err) {
          log(`[proposal-auto] blocked 状态写入失败：${errText(err)}`)
        }
        clearFirstSeen(day)
        writeResult(day, { schema_version: PROPOSAL_AUTO_RESULT_SCHEMA, date: day, auto_day: day, created_day: localDate(deps.clock(), tz), mode: autoMode, trigger, triage_sha256: triageSha, created: [], skipped: [], alerts, blocked: true, reason })
        return { kind: 'blocked', date: day, reason }
      }

      if (trigger === 'ready') {
        const ready = readProposalReport(companyDir, `triage-${date}.ready`, 64 * 1024)
        if (!ready.ok) {
          if (ready.kind === 'absent') return { kind: 'absent' }
          const reason = `ready-${ready.reason}`
          return await blockDay(reason)
        }
        let readyObj: unknown
        try { readyObj = JSON.parse(ready.text) } catch { return await blockDay('ready-invalid-json') }
        if (typeof readyObj !== 'object' || readyObj === null || Array.isArray(readyObj)) return await blockDay('ready-invalid-shape')
        const ro = readyObj as Record<string, unknown>
        if (ro['date'] !== date) return await blockDay('ready-date-mismatch')
        if (ro['triage_sha256'] !== triageSha) return await blockDay('ready-hash-mismatch')
      } else if (trigger === 'manual') {
        const ctrl = readControlSecure(rootDir, `proposal-auto-trigger-${date}.json`)
        if (!ctrl.ok) {
          if (ctrl.kind === 'absent') return { kind: 'absent' }
          return await blockDay(`manual-trigger-${ctrl.reason}`)
        }
        let obj: unknown
        try { obj = JSON.parse(ctrl.text) } catch { return await blockDay('manual-trigger-invalid-json') }
        if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return await blockDay('manual-trigger-invalid-shape')
        const mo = obj as Record<string, unknown>
        if (mo['date'] !== date) return await blockDay('manual-trigger-date-mismatch')
        if (typeof mo['requested_by'] !== 'string' || mo['requested_by'].trim() === '' || mo['requested_by'].length > 128) {
          return await blockDay('manual-trigger-invalid-requester')
        }
        const ra = mo['requested_at']
        if (typeof ra !== 'string' && typeof ra !== 'number') return await blockDay('manual-trigger-invalid-time')
      }

      const l0Read = readProposalReport(companyDir, `l0-${date}.jsonl`)
      if (!l0Read.ok) {
        if (l0Read.kind === 'absent') return await blockDay('missing-l0-file')
        return await blockDay(`l0-${l0Read.reason}`)
      }

      const settleCutoff = now - deps.l3.settleSeconds * 1000
      if (triageRead.mtimeMs > settleCutoff || l0Read.mtimeMs > settleCutoff) {
        const fsKey = autoFirstSeenKey(date)
        let firstRaw: string | null
        try { firstRaw = deps.store.kvGet(fsKey) } catch (err) {
          alert(alerts, 'firstSeen-read-failed', `day=${date} err=${errText(err)}`)
          return { kind: 'failed', date, reason: 'firstSeen-read-failed' }
        }
        if (firstRaw === null || firstRaw === '') {
          try { deps.store.kvSet(fsKey, nowIso) } catch (err) {
            alert(alerts, 'firstSeen-write-failed', `day=${date} err=${errText(err)}`)
            return { kind: 'failed', date, reason: 'firstSeen-write-failed' }
          }
          log(`[proposal-auto] 等待文件稳定 day=${date} settleSeconds=${String(deps.l3.settleSeconds)}`)
          return { kind: 'noop', reason: 'wait-settle' }
        }
        const seenMs = Date.parse(firstRaw)
        const baseMs = Number.isNaN(seenMs) ? now : seenMs
        if (now - baseMs > deps.l3.graceMinutes * 60_000) {
          return await blockDay('settle-timeout')
        }
        return { kind: 'noop', reason: 'wait-settle' }
      }

      const parsedTriage = parseStrictTriageForAuto(triageRead.text, date)
      if (!parsedTriage.ok) return await blockDay(`triage-${parsedTriage.reason}`)
      const parsedL0 = parseStrictL0ForAuto(l0Read.text, date)
      if (!parsedL0.ok) return await blockDay(`l0-${parsedL0.reason}`)

      startedAt = run !== undefined && run.status === 'running' && run.triage_sha256 === triageSha ? run.started_at : nowIso
      if (run !== undefined && run.status === 'running' && run.triage_sha256 !== triageSha) {
        return await blockDay('triage-rewritten-after-running')
      }
      try {
        setRun(date, { status: 'running', triage_sha256: triageSha, auto_day: date, started_at: startedAt, created_day: today })
      } catch (err) {
        alert(alerts, 'run-write-failed', `day=${date} err=${errText(err)}`)
        return { kind: 'failed', date, reason: 'run-write-failed' }
      }

      const makeResult = (created: ResultCreated[], skipped: ResultSkipped[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
        schema_version: PROPOSAL_AUTO_RESULT_SCHEMA,
        date,
        auto_day: date,
        created_day: localDate(deps.clock(), tz),
        mode: autoMode,
        trigger,
        triage_sha256: triageSha,
        created,
        skipped,
        alerts,
        ...extra,
      })
      const failStop = (created: ResultCreated[], skipped: ResultSkipped[], reason: string, extra: Record<string, unknown> = {}): ProposalAutoOutcome => {
        writeResult(date, makeResult(created, skipped, { reason, ...extra }))
        return { kind: 'failed', date, reason }
      }
      // pending 先恢复：上一拍建单成功但索引/PATROL 未落账（先补写、不重复建单）
      const created: ResultCreated[] = []
      const skipped: ResultSkipped[] = []
      const exhaustedPending = new Set<string>()
      let entries = listEntries()
      if (entries === null) {
        alert(alerts, 'index-list-unavailable', `day=${date}`)
        return failStop(created, skipped, 'index-list-unavailable')
      }
      const pendingOnes = entries.filter((e) => e.key.startsWith('proposal.auto.pending.') && e.value !== '')
      for (const entry of pendingOnes) {
        const pid = entry.key.slice('proposal.auto.pending.'.length)
        const pending = parsePending(entry.value)
        if (pending === undefined) {
          alert(alerts, 'pending-corrupt', `proposal=${pid}`)
          return failStop(created, skipped, 'pending-corrupt')
        }
        const recovered = await recoverAutoPending(deps, entry.key, pending, pid, alerts, nowIso)
        if (!recovered.ok) {
          const attempts = updateAttempt(pid, pending.auto_day, recovered.reason)
          if (attempts >= PROPOSAL_AUTO_MAX_ATTEMPTS) {
            alert(alerts, 'retry-exhausted', `proposal=${pid}`)
            skipped.push({ proposal_id: pid, reason: 'retry-exhausted' })
            exhaustedPending.add(pid)
            try { clearKv(deps.store, entry.key) } catch (err) {
              alert(alerts, 'pending-clear-failed', `proposal=${pid} err=${errText(err)}`)
            }
            continue
          }
          return failStop(created, skipped, recovered.reason)
        }
      }
      if (pendingOnes.length > 0) {
        entries = listEntries()
        if (entries === null) {
          alert(alerts, 'index-list-unavailable', `day=${date}`)
          return failStop(created, skipped, 'index-list-unavailable')
        }
      }

      const l2PendingIds = new Set<string>(ctx.l2PendingIds ?? [])
      try {
        const req = readControlSecure(rootDir, deps.l2RequestFile ?? 'proposal-import.request.json')
        if (req.ok) {
          const o: unknown = JSON.parse(req.text)
          if (typeof o === 'object' && o !== null && !Array.isArray(o)) {
            const pid = (o as Record<string, unknown>)['proposal_id']
            if (typeof pid === 'string') l2PendingIds.add(pid)
          }
        }
      } catch { /* L2 自身会拒绝坏请求；L3 不据此推断 */ }

      const cap = effectiveAutoCap(autoMode, deps.autoDailyCap ?? 3)
      const skippedByCap = new Set<string>()
      const l2Handled = ctx.l2HandledIds ?? new Set<string>()
      const triageRef = `reports/proposals/triage-${date}.json`
      const l0Ref = `reports/proposals/l0-${date}.jsonl`

      for (const item of parsedTriage.triage.items) {
        const pid = item.proposal_id
        const skip = (reason: string): void => { skipped.push({ proposal_id: pid, reason }) }
        if (item.duplicateInBatch === true) { skip('duplicate-in-batch'); continue }
        if (exhaustedPending.has(pid)) continue
        if (l2Handled.has(pid)) { skip('l2-handled'); continue }
        if (l2PendingIds.has(pid)) { skip('l2-pending'); continue }
        if (skippedByCap.has(pid)) { skip('auto-daily-cap'); continue }
        const attemptRaw = (() => {
          try { return deps.store.kvGet(autoAttemptKey(pid)) } catch { return null }
        })()
        const prevAttempt = parseAttempt(attemptRaw)
        if (prevAttempt !== undefined && prevAttempt.auto_day === date && prevAttempt.attempts >= PROPOSAL_AUTO_MAX_ATTEMPTS) {
          if (!exhaustedPending.has(pid)) skip('retry-exhausted')
          continue
        }
        const elig = evaluateAutoEligibility({ item, l0: parsedL0.l0.byId.get(pid), config: { domainAllowlist: deps.l3.domainAllowlist } })
        if (!elig.eligible) { skip(elig.reason); continue }
        const analyzed = analyzeAuto({
          triage: parsedTriage.triage, item, l0: parsedL0.l0, config: { domainAllowlist: deps.l3.domainAllowlist },
          mode: autoMode, triageRef, l0Ref, autoDay: date, createdDay: today, now,
        })
        if (!analyzed.ok) { skip(analyzed.reason); continue }
        const candidate: AutoCandidate = analyzed.candidate
        const seenKey = autoSeenKey(candidate.dedupe_key)
        const idKey = autoIdKey(candidate.proposal_id)
        let existingSeen: string | null
        let existingId: string | null
        try {
          existingSeen = deps.store.kvGet(seenKey)
          existingId = deps.store.kvGet(idKey)
        } catch (err) {
          alert(alerts, 'index-read-failed', `proposal=${pid} err=${errText(err)}`)
          setHold('index-read-failed', nowIso)
          return { kind: 'held', reason: 'index-read-failed' }
        }
        if ((existingSeen !== null && existingSeen !== '') || (existingId !== null && existingId !== '')) {
          skip('already-indexed')
          continue
        }
        // 平台二次校验：不可用/抛错 -> fail-closed 不建单
        if (typeof deps.platform.issues.list !== 'function') {
          alert(alerts, 'platform-double-check-unavailable', `proposal=${pid}`)
          skip('platform-double-check-unavailable')
          const attempts = updateAttempt(pid, date, 'platform-double-check-unavailable')
          if (attempts >= PROPOSAL_AUTO_MAX_ATTEMPTS) {
            alert(alerts, 'retry-exhausted', `proposal=${pid}`)
            skipped.pop()
            skip('retry-exhausted')
            continue
          }
          return failStop(created, skipped, 'platform-double-check-unavailable')
        }
        let issues: readonly IssueRecord[]
        try {
          issues = await deps.platform.issues.list({})
        } catch (err) {
          alert(alerts, 'platform-double-check-unavailable', `proposal=${pid} err=${errText(err)}`)
          skip('platform-double-check-unavailable')
          const attempts = updateAttempt(pid, date, 'platform-double-check-unavailable')
          if (attempts >= PROPOSAL_AUTO_MAX_ATTEMPTS) {
            alert(alerts, 'retry-exhausted', `proposal=${pid}`)
            skipped.pop()
            skip('retry-exhausted')
            continue
          }
          return failStop(created, skipped, 'platform-double-check-unavailable')
        }
        const dup = issues.find((issue) => typeof issue.description === 'string' && descriptionHasProposalId(issue.description, pid))
        if (dup !== undefined) {
          const fields = autoIndexFieldsFromCandidate(candidate, dup.id)
          const value = buildAutoIndexValue(fields)
          try {
            deps.store.kvSet(seenKey, value)
            deps.store.kvSet(idKey, value)
          } catch (err) {
            alert(alerts, 'index-write-failed', `proposal=${pid} err=${errText(err)}`)
            const pending: AutoPending = {
              issue_id: dup.id, index_written: false, patrol_written: true, auto_day: date, created_day: today,
              content_hash: candidate.content_hash, dedupe_key: candidate.dedupe_key, triage_ref: triageRef,
              domain: candidate.domain, proposal_kind: candidate.proposal_kind, mode: autoMode, decided_at: candidate.decided_at,
            }
            try { deps.store.kvSet(autoPendingKey(pid), JSON.stringify(pending)) } catch { /* 平台兜底 */ }
            return failStop(created, skipped, 'index-write-failed')
          }
          skip('already-created')
          continue
        }
        // 日帽：每次建单前重算（含 pending）；created_day/auto_day 取严
        const currentEntries = listEntries()
        if (currentEntries === null) {
          alert(alerts, 'index-list-unavailable', `proposal=${pid}`)
          return failStop(created, skipped, 'index-list-unavailable')
        }
        const counts = countAutoCreatedWithPending(currentEntries, localDate(deps.clock(), tz), date)
        if (counts.createdToday >= cap || counts.createdAutoDay >= cap) {
          skippedByCap.add(pid)
          skip('auto-daily-cap')
          continue
        }
        try {
          deps.writeMode?.assertWritable('proposal-import:issues.create')
        } catch (err) {
          alert(alerts, 'write-mode-read-only', `proposal=${pid} err=${errText(err)}`)
          const attempts = updateAttempt(pid, date, 'write-mode-read-only')
          if (attempts >= PROPOSAL_AUTO_MAX_ATTEMPTS) {
            alert(alerts, 'retry-exhausted', `proposal=${pid}`)
            skip('retry-exhausted')
            continue
          }
          return failStop(created, skipped, 'write-mode-read-only')
        }
        let createdIssue: IssueRecord
        try {
          createdIssue = await deps.platform.issues.create(autoTicketPayload(candidate))
        } catch (err) {
          alert(alerts, 'platform-create-failed', `proposal=${pid} err=${errText(err)}`)
          const attempts = updateAttempt(pid, date, 'platform-create-failed')
          if (attempts >= PROPOSAL_AUTO_MAX_ATTEMPTS) {
            alert(alerts, 'retry-exhausted', `proposal=${pid}`)
            skip('retry-exhausted')
            continue
          }
          return failStop(created, skipped, 'platform-create-failed')
        }
        const createdNow = deps.clock()
        const createdDay = localDate(createdNow, tz)
        candidate.created_day = createdDay
        candidate.decided_at = new Date(createdNow).toISOString()
        const pendingKey = autoPendingKey(pid)
        let pending: AutoPending = {
          issue_id: createdIssue.id, index_written: false, patrol_written: false, auto_day: date, created_day: createdDay,
          content_hash: candidate.content_hash, dedupe_key: candidate.dedupe_key, triage_ref: triageRef,
          domain: candidate.domain, proposal_kind: candidate.proposal_kind, mode: autoMode, decided_at: candidate.decided_at,
        }
        try {
          deps.store.kvSet(pendingKey, JSON.stringify(pending))
        } catch (err) {
          alert(alerts, 'pending-write-failed', `proposal=${pid} err=${errText(err)}`)
          created.push({ proposal_id: pid, issue_id: createdIssue.id })
          return failStop(created, skipped, 'pending-write-failed')
        }
        const indexValue = buildAutoIndexValue(autoIndexFieldsFromCandidate(candidate, createdIssue.id))
        try {
          deps.store.kvSet(seenKey, indexValue)
          deps.store.kvSet(idKey, indexValue)
        } catch (err) {
          alert(alerts, 'index-write-failed', `proposal=${pid} err=${errText(err)}`)
          created.push({ proposal_id: pid, issue_id: createdIssue.id })
          return failStop(created, skipped, 'index-write-failed')
        }
        pending = { ...pending, index_written: true }
        try {
          deps.store.kvSet(pendingKey, JSON.stringify(pending))
        } catch (err) {
          alert(alerts, 'pending-write-failed', `proposal=${pid} err=${errText(err)}`)
          created.push({ proposal_id: pid, issue_id: createdIssue.id })
          return failStop(created, skipped, 'pending-write-failed')
        }
        if (typeof deps.store.appendEvent === 'function') {
          try {
            deps.writeMode?.assertEventAllowed('PATROL')
            const note = buildAutoPatrolNote({ candidate })
            deps.store.appendEvent(buildAutoPatrolRecord(deps, createdIssue, note, deps.clock()))
          } catch (err) {
            alert(alerts, 'patrol-write-failed', `proposal=${pid} err=${errText(err)}`)
            created.push({ proposal_id: pid, issue_id: createdIssue.id })
            log(`[proposal-auto] created proposal=${sanitizeNotePart(pid)} issue=${sanitizeNotePart(createdIssue.id)} mode=${autoMode} day=${createdDay} audit=pending`)
            return failStop(created, skipped, 'patrol-write-failed')
          }
        }
        pending = { ...pending, patrol_written: true }
        try {
          deps.store.kvSet(pendingKey, JSON.stringify(pending))
          clearKv(deps.store, pendingKey)
        } catch (err) {
          alert(alerts, 'pending-clear-failed', `proposal=${pid} err=${errText(err)}`)
          created.push({ proposal_id: pid, issue_id: createdIssue.id })
          return failStop(created, skipped, 'pending-clear-failed')
        }
        created.push({ proposal_id: pid, issue_id: createdIssue.id })
        log(`[proposal-auto] created proposal=${sanitizeNotePart(pid)} issue=${sanitizeNotePart(createdIssue.id)} mode=${autoMode} day=${createdDay}`)
      }

      const decidedAt = new Date(deps.clock()).toISOString()
      try {
        setRun(date, { status: 'done', triage_sha256: triageSha, auto_day: date, started_at: startedAt, decided_at: decidedAt, created_day: localDate(deps.clock(), tz) })
      } catch (err) {
        alert(alerts, 'run-write-failed', `day=${date} err=${errText(err)}`)
        return failStop(created, skipped, 'run-write-failed')
      }
      clearFirstSeen(date)
      writeResult(date, makeResult(created, skipped))
      log(`[proposal-auto] done day=${date} created=${String(created.length)} skipped=${String(skipped.length)}`)
      return { kind: 'done', date, created: created.length, skipped: skipped.length }
    } catch (err) {
      const reason = errText(err)
      log(`[proposal-auto][ALERT] check-exception（fail-closed）：${reason}`)
      try {
        const nowIso = new Date(deps.clock()).toISOString()
        setHold('check-exception', nowIso)
      } catch { /* ignore */ }
      return { kind: 'failed', reason }
    } finally {
      inFlight = false
    }
  }

  return { check }
}
