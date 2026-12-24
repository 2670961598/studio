#!/usr/bin/env node
/**
 * proposal-implement.mjs —— 部件 A（L4 自动实现）只读 dry-run（不写平台/台账/kv/公司目录/网络/LLM）
 *
 * 依据：docs/quality/proposal-import-l4.md §6.1/AC-L4-13。给定台账/模式/公司/时刻，只读重算
 * L3 来源索引、白名单/kind/验收元数据（索引层）、stop 开关、日帽与 release 记录，输出
 * would-dispatch / skip 原因；不验证 release HMAC（只读台账无密钥）仅标记 present-unverified；
 * 不写任何事实源；输出不含密钥/宿主绝对路径。
 */
import { existsSync } from 'node:fs'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const DISPATCH = 'proposal.l4.dispatch.'
const RELEASE = 'proposal.l4.release.'
const ALLOWED = new Set(['docs', 'tests', 'readonly-ops', 'observability'])

function parseJson(raw) { try { const o = JSON.parse(raw); return o && typeof o === 'object' && !Array.isArray(o) ? o : null } catch { return null } }
function engaged(raw) { return !(raw === null || raw === undefined || raw === '' || raw === 'false') }

export function dryRun({ entries, mode = 'false', now = Date.now(), company = null, ticket = null }) {
  const day = new Date(now).toISOString().slice(0, 10)
  const kill = engaged(entries.find((e) => e.key === 'proposal.kill')?.value ?? null)
  const l4Hold = engaged(entries.find((e) => e.key === 'proposal.l4.hold')?.value ?? null)
  const autoHold = engaged(entries.find((e) => e.key === 'proposal.auto.hold')?.value ?? null)
  const stopped = mode === 'false' || mode === '' ? 'l4-off' : kill ? 'kill' : l4Hold ? 'l4-hold' : autoHold ? 'l3-hold' : null
  const dispatches = new Map()
  for (const e of entries) {
    if (!e.key.startsWith(DISPATCH)) continue
    const o = parseJson(e.value)
    if (o !== null) dispatches.set(e.key.slice(DISPATCH.length), o)
  }
  const releases = new Map()
  for (const e of entries) {
    if (!e.key.startsWith(RELEASE)) continue
    const o = parseJson(e.value)
    if (o !== null) releases.set(e.key.slice(RELEASE.length), o)
  }
  const todayTickets = new Set([...dispatches.entries()].filter(([, r]) => r.created_day === day && (r.status === 'authorized' || r.status === 'dispatched' || r.status === 'dispatch-failed')).map(([t]) => t))
  const cap = 1
  const l3 = []
  for (const e of entries) {
    const m = /^proposal\.(PROP-\d{8}-\d{2,})$/.exec(e.key)
    if (m === null) continue
    const o = parseJson(e.value)
    if (o === null || o.created_by !== 'l3-auto') continue
    l3.push({ proposal_id: m[1], ...o })
  }
  const decisions = []
  for (const rec of l3) {
    const t = typeof rec.issue_id === 'string' ? rec.issue_id : ''
    if (t === '' || (ticket !== null && t !== ticket)) continue
    const why = (reason) => decisions.push({ ticket: t, proposal_id: rec.proposal_id, wouldDispatch: false, reason })
    if (stopped !== null) { why(stopped); continue }
    if (dispatches.has(t)) {
      const st = dispatches.get(t).status
      why(st === 'authorized' ? 'already-authorized' : st === 'dispatch-failed' ? 'dispatch-failed' : 'already-dispatched')
      continue
    }
    if (!ALLOWED.has(rec.domain)) { why('domain-not-allowed'); continue }
    if (rec.priority !== 'P2') { why('not-p2'); continue }
    if (rec.risk_level !== 'low') { why('risk-not-low'); continue }
    if (rec.proposal_kind === 'feature') { why('proposal-kind-feature'); continue }
    if (rec.proposal_kind !== 'ops') { why('proposal-kind-unrecognized'); continue }
    const rel = releases.get(t)
    const releaseOk = rel !== undefined && typeof rel.assignee === 'string' && rel.assignee.trim() !== '' && rel.proposal_id === rec.proposal_id
    if (!releaseOk) { why('unassigned-or-release-missing'); continue }
    if (todayTickets.size >= cap) { why('daily-cap'); continue }
    decisions.push({ ticket: t, proposal_id: rec.proposal_id, wouldDispatch: true, reason: 'eligible-release-present-unverified', domain: rec.domain, mode })
  }
  return {
    schema_version: 'proposal-implement-dryrun-v1',
    readOnly: true,
    ...(company !== null ? { company } : {}),
    mode,
    day,
    stopped,
    cap,
    usedToday: todayTickets.size,
    l3Indexed: l3.length,
    wouldDispatchCount: decisions.filter((d) => d.wouldDispatch).length,
    decisions,
  }
}

function readEntries(dbPath) {
  if (dbPath === null || !existsSync(dbPath)) return []
  const require = createRequire(import.meta.url)
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare("SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.%'").all()
      .filter((r) => typeof r.key === 'string' && typeof r.value === 'string')
      .map((r) => ({ key: r.key, value: r.value }))
  } finally { db.close() }
}

function main() {
  const argv = process.argv.slice(2)
  const o = { ledger: null, company: null, now: null, mode: 'false', ticket: null, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--ledger') o.ledger = argv[++i] ?? null
    else if (a === '--company') o.company = argv[++i] ?? null
    else if (a === '--now') o.now = argv[++i] ?? null
    else if (a === '--mode') o.mode = argv[++i] ?? 'false'
    else if (a === '--ticket') o.ticket = argv[++i] ?? null
    else if (a === '--json') o.json = true
    else if (a === '--help' || a === '-h') { console.log('用法：node scripts/ops/proposal-implement.mjs [--ledger <sqlite>] [--company <slug>] [--now <ISO>] [--mode false|canary|on] [--ticket <id>] [--json]'); process.exit(0) }
    else { console.error('未知参数'); process.exit(2) }
  }
  if (!['false', 'canary', 'on'].includes(o.mode)) { console.error('mode 须为 false|canary|on'); process.exit(2) }
  let entries = []
  try { entries = readEntries(o.ledger) } catch { entries = [] }
  const now = o.now !== null && !Number.isNaN(Date.parse(o.now)) ? Date.parse(o.now) : Date.now()
  const out = dryRun({ entries, mode: o.mode, now, company: o.company, ticket: o.ticket })
  console.log(JSON.stringify({ ...out, ...(o.now !== null ? { now: o.now } : {}) }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
