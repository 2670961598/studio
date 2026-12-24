#!/usr/bin/env node
/**
 * proposal-l4-monitor.mjs —— 部件 A（L4 自动实现）只读监控（不写平台/台账/kv/公司目录/网络/LLM）
 *
 * 依据：docs/quality/proposal-import-l4.md §7.3/AC-L4-13（S3 指标口径）。只读 daemon_kv +
 * 事件表；输出 authorized/dispatched/dispatch-failed/stuck-pending、release 来源与授权人、
 * hold 原因分布、日帽/自动实现率双分母、停闸状态；不含密钥/宿主绝对路径。
 */
import { existsSync } from 'node:fs'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const DISPATCH = 'proposal.l4.dispatch.'
const RELEASE = 'proposal.l4.release.'
const RELEASE_CONSUMED = 'proposal.l4.releaseConsumed.'
const VIOLATION = 'proposal.l4.violation.'
const ALLOWED = new Set(['docs', 'tests', 'readonly-ops', 'observability'])

export function engaged(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'false') return false
  return true
}

function parseJson(raw) {
  try { const o = JSON.parse(raw); return o && typeof o === 'object' && !Array.isArray(o) ? o : null } catch { return null }
}

export function collectL4Metrics({ entries, events = [], now = Date.now(), killRaw = null, l4HoldRaw = null, autoHoldRaw = null }) {
  const dispatches = []
  const releases = []
  let consumed = 0
  const violations = []
  const l3 = []
  for (const e of entries) {
    if (typeof e.key !== 'string' || typeof e.value !== 'string') continue
    if (e.key.startsWith(DISPATCH)) {
      const ticket = e.key.slice(DISPATCH.length)
      const o = parseJson(e.value)
      if (ticket !== '' && o !== null) dispatches.push({ ticket, ...o })
      continue
    }
    if (e.key.startsWith(RELEASE)) {
      const ticket = e.key.slice(RELEASE.length)
      const o = parseJson(e.value)
      if (ticket !== '' && o !== null) releases.push({ ticket, ...o })
      continue
    }
    if (e.key.startsWith(RELEASE_CONSUMED)) { consumed += 1; continue }
    if (e.key.startsWith(VIOLATION)) {
      const o = parseJson(e.value)
      violations.push({ ticket: e.key.slice(VIOLATION.length), ...(o ?? {}) })
      continue
    }
    const m = /^proposal\.(PROP-\d{8}-\d{2,})$/.exec(e.key)
    if (m !== null) {
      const o = parseJson(e.value)
      if (o !== null && o.created_by === 'l3-auto') l3.push({ proposal_id: m[1], ...o })
    }
  }
  const byStatus = { authorized: 0, dispatched: 0, 'dispatch-failed': 0, other: 0 }
  const byDay = {}
  const stuckPending = []
  const stuckMs = 15 * 60 * 1000
  for (const d of dispatches) {
    if (d.status === 'authorized' || d.status === 'dispatched' || d.status === 'dispatch-failed') byStatus[d.status] += 1
    else byStatus.other += 1
    if (typeof d.created_day === 'string') byDay[d.created_day] = (byDay[d.created_day] ?? 0) + 1
    if (d.status === 'authorized') {
      const at = typeof d.at === 'string' ? Date.parse(d.at) : Number.NaN
      if (!Number.isFinite(at) || now - at > stuckMs) stuckPending.push(d.ticket)
    }
  }
  const dispatchTickets = new Set(dispatches.map((d) => d.ticket))
  const releaseByActor = {}
  const releaseByRole = {}
  for (const r of releases) {
    const a = typeof r.actor === 'string' ? r.actor : 'unknown'
    const role = typeof r.role === 'string' ? r.role : 'unknown'
    releaseByActor[a] = (releaseByActor[a] ?? 0) + 1
    releaseByRole[role] = (releaseByRole[role] ?? 0) + 1
  }
  const releaseNotDispatched = releases.filter((r) => !dispatchTickets.has(r.ticket)).map((r) => r.ticket)
  const holdReasons = {}
  for (const ev of events) {
    if (ev.event !== 'ESCALATE' || ev.actor !== 'daemon:auto-l4' || typeof ev.note !== 'string') continue
    const m = /(?:^|;)reason=([^;]+)/.exec(ev.note)
    if (m === null) continue
    const reason = String(m[1]).slice(0, 96)
    holdReasons[reason] = (holdReasons[reason] ?? 0) + 1
  }
  const eligibleL3 = l3.filter((r) => ALLOWED.has(r.domain) && r.priority === 'P2' && r.risk_level === 'low' && r.proposal_kind === 'ops')
  const dispatchedUnique = new Set(dispatches.filter((d) => d.status === 'dispatched').map((d) => d.ticket)).size
  const autoState = (raw) => (raw === null || raw === '' ? 'unset' : raw === 'false' ? 'false' : 'engaged-or-unknown')
  const alerts = []
  if (stuckPending.length > 0) alerts.push(`stuck-pending:${stuckPending.length}`)
  if (byStatus['dispatch-failed'] > 0) alerts.push(`dispatch-failed:${byStatus['dispatch-failed']}`)
  if (violations.length > 0) alerts.push(`violations:${violations.length}`)
  if (engaged(killRaw)) alerts.push('stop:proposal.kill')
  if (engaged(l4HoldRaw)) alerts.push('stop:proposal.l4.hold')
  if (engaged(autoHoldRaw)) alerts.push('stop:proposal.auto.hold')
  if (releaseNotDispatched.length > 0) alerts.push(`release-not-dispatched:${releaseNotDispatched.length}`)
  const degradationAdvice = []
  if (violations.length > 0) degradationAdvice.push('越权/违规记录>0：人工复核并保持 proposal.l4.hold / 降 proposalAutoImplement=false（授权路径）')
  if (byStatus['dispatch-failed'] > 0) degradationAdvice.push('存在 dispatch-failed 终态：人工复核原因，不自动重派')
  if (stuckPending.length > 0) degradationAdvice.push('存在 authorized 超时未派发：人工核对平台/台账事实并按授权处置')
  if (engaged(killRaw) || engaged(l4HoldRaw) || engaged(autoHoldRaw)) degradationAdvice.push('停闸已置位：不自动清除，恢复须授权留痕')
  if (degradationAdvice.length === 0) degradationAdvice.push('无自动降级建议：继续只读观察')
  const holdState = {
    kill: { engaged: engaged(killRaw), state: autoState(killRaw) },
    l4Hold: { engaged: engaged(l4HoldRaw), state: autoState(l4HoldRaw) },
    autoHold: { engaged: engaged(autoHoldRaw), state: autoState(autoHoldRaw) },
  }
  return {
    schema_version: 'proposal-l4-monitor-v1',
    readOnly: true,
    kill: holdState.kill,
    l4Hold: holdState.l4Hold,
    autoHold: holdState.autoHold,
    hold: holdState,
    alerts,
    degradationAdvice,
    dispatchByStatus: byStatus,
    dispatchByCreatedDay: byDay,
    stuckPending,
    releaseTotal: releases.length,
    releaseConsumed: consumed,
    releaseByActor,
    releaseByRole,
    releaseNotDispatched,
    holdReasons,
    violations: violations.length,
    autoImplementRate: {
      dispatchedUnique,
      eligibleL3: eligibleL3.length,
      allL3: l3.length,
      overEligible: eligibleL3.length === 0 ? null : dispatchedUnique / eligibleL3.length,
      overAllL3: l3.length === 0 ? null : dispatchedUnique / l3.length,
    },
  }
}

function sqlite() {
  const require = createRequire(import.meta.url)
  return require('node:sqlite')
}

function readLedger(dbPath, company) {
  if (dbPath === null || !existsSync(dbPath)) return { entries: [], events: [] }
  const { DatabaseSync } = sqlite()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const entries = db.prepare("SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.%'").all()
      .filter((r) => typeof r.key === 'string' && typeof r.value === 'string')
      .map((r) => ({ key: r.key, value: r.value }))
    let events = []
    try {
      const rows = company === null
        ? db.prepare("SELECT event, actor, note FROM events WHERE event = 'ESCALATE' AND actor = 'daemon:auto-l4'").all()
        : db.prepare("SELECT event, actor, note FROM events WHERE event = 'ESCALATE' AND actor = 'daemon:auto-l4' AND company = ?").all(company)
      events = rows.filter((r) => typeof r.event === 'string')
    } catch { events = [] }
    return { entries, events }
  } finally { db.close() }
}

function main() {
  const argv = process.argv.slice(2)
  const o = { ledger: null, company: null, now: null, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--ledger') o.ledger = argv[++i] ?? null
    else if (a === '--company') o.company = argv[++i] ?? null
    else if (a === '--now') o.now = argv[++i] ?? null
    else if (a === '--json') o.json = true
    else if (a === '--help' || a === '-h') { console.log('用法：node scripts/ops/proposal-l4-monitor.mjs [--ledger <sqlite>] [--company <slug>] [--now <ISO>] [--json]'); process.exit(0) }
    else { console.error('未知参数'); process.exit(2) }
  }
  let data = { entries: [], events: [] }
  try { data = readLedger(o.ledger, o.company) } catch { data = { entries: [], events: [] } }
  const kv = (k) => data.entries.find((e) => e.key === k)?.value ?? null
  const now = o.now !== null && !Number.isNaN(Date.parse(o.now)) ? Date.parse(o.now) : Date.now()
  const metrics = collectL4Metrics({
    entries: data.entries, events: data.events, now,
    killRaw: kv('proposal.kill'), l4HoldRaw: kv('proposal.l4.hold'), autoHoldRaw: kv('proposal.auto.hold'),
  })
  console.log(JSON.stringify({ ...metrics, ...(o.company !== null ? { company: o.company } : {}), ...(o.now !== null ? { now: o.now } : {}) }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
