#!/usr/bin/env node
/**
 * proposal-auto-monitor.mjs —— L3 自动建单只读监控（不写平台/台账/kv/公司目录/网络/LLM）
 *
 * 依据：docs/quality/proposal-import-l3.md §6（指标口径）/AC-21。只读台账 daemon_kv +
 * 结果文件；输出自动建单数（created_day/auto_day）、pending、skip 原因、帽触发、失败/blocked、
 * kill/hold 状态、重复/最近结果；不含密钥/宿主绝对路径。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const PROP_RE = /^proposal\.(PROP-\d{8}-\d{2,})$/
const PENDING_RE = /^proposal\.auto\.pending\.(PROP-\d{8}-\d{2,})$/

export function engaged(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'false') return false
  return true
}

export function collectMetrics({ entries, results, killRaw, holdRaw }) {
  const createdIds = new Map()
  const pending = []
  const byCreatedDay = {}
  const byAutoDay = {}
  const indexRecords = []
  for (const e of entries) {
    const pm = PENDING_RE.exec(e.key)
    if (pm !== null && e.value !== '') {
      let o = null
      try { o = JSON.parse(e.value) } catch { o = null }
      pending.push({ proposal_id: pm[1], issue_id: o && typeof o.issue_id === 'string' ? o.issue_id : null, auto_day: o?.auto_day ?? null, created_day: o?.created_day ?? null })
      if (o && typeof o.created_day === 'string') byCreatedDay[o.created_day] = (byCreatedDay[o.created_day] ?? 0) + 1
      if (o && typeof o.auto_day === 'string') byAutoDay[o.auto_day] = (byAutoDay[o.auto_day] ?? 0) + 1
      createdIds.set(pm[1], { issue_id: o?.issue_id ?? null, source: 'pending' })
      continue
    }
    const m = PROP_RE.exec(e.key)
    if (m === null) continue
    let o
    try { o = JSON.parse(e.value) } catch { continue }
    if (!o || typeof o !== 'object' || o.created_by !== 'l3-auto') continue
    const pid = typeof o.proposal_id === 'string' ? o.proposal_id : m[1]
    indexRecords.push({
      pid,
      issue_id: typeof o.issue_id === 'string' ? o.issue_id : null,
      dedupe_key: typeof o.dedupe_key === 'string' ? o.dedupe_key : null,
    })
    if (createdIds.has(pid) && createdIds.get(pid).source === 'index') continue
    createdIds.set(pid, { issue_id: o.issue_id ?? null, source: 'index' })
    if (typeof o.created_day === 'string') byCreatedDay[o.created_day] = (byCreatedDay[o.created_day] ?? 0) + 1
    if (typeof o.auto_day === 'string') byAutoDay[o.auto_day] = (byAutoDay[o.auto_day] ?? 0) + 1
  }
  const duplicatePairs = new Set()
  const addGroups = (keyOf) => {
    const groups = new Map()
    for (const rec of indexRecords) {
      const k = keyOf(rec)
      if (k === null || k === '') continue
      const list = groups.get(k) ?? []
      list.push(rec.pid)
      groups.set(k, list)
    }
    for (const pids of groups.values()) {
      const uniq = [...new Set(pids)]
      for (let i = 0; i < uniq.length; i += 1) {
        for (let j = i + 1; j < uniq.length; j += 1) {
          const a = String(uniq[i])
          const b = String(uniq[j])
          duplicatePairs.add(a < b ? `${a}|${b}` : `${b}|${a}`)
        }
      }
    }
  }
  addGroups((r) => r.issue_id)
  addGroups((r) => r.dedupe_key)
  const skipReasons = {}
  const alerts = []
  const recentResults = []
  let blocked = 0
  let failed = 0
  let capHits = 0
  let retryExhausted = 0
  let indexWriteFailures = 0
  let patrolWriteFailures = 0
  let duplicates = duplicatePairs.size
  for (const r of results) {
    const date = typeof r.date === 'string' ? r.date : null
    if (date !== null) {
      recentResults.push({
        date, mode: r.mode ?? null, trigger: r.trigger ?? null,
        created: Array.isArray(r.created) ? r.created.length : 0,
        skipped: Array.isArray(r.skipped) ? r.skipped.length : 0,
        blocked: r.blocked === true, reason: typeof r.reason === 'string' ? r.reason : null,
        alerts: Array.isArray(r.alerts) ? r.alerts.filter((a) => typeof a === 'string') : [],
      })
    }
    if (r.blocked === true) blocked += 1
    else if (typeof r.reason === 'string' && r.reason !== 'stale-exceeds-maxlag') failed += 1
    for (const a of Array.isArray(r.alerts) ? r.alerts : []) {
      if (typeof a !== 'string') continue
      alerts.push(a)
      if (a === 'index-write-failed') indexWriteFailures += 1
      if (a === 'patrol-write-failed') patrolWriteFailures += 1
    }
    for (const s of Array.isArray(r.skipped) ? r.skipped : []) {
      if (!s || typeof s.reason !== 'string') continue
      const key = s.reason
      skipReasons[key] = (skipReasons[key] ?? 0) + 1
      if (key === 'auto-daily-cap') capHits += 1
      if (key === 'retry-exhausted') retryExhausted += 1
      if (key === 'already-created' || key === 'already-indexed' || key === 'duplicate-in-batch') duplicates += 1
    }
  }
  recentResults.sort((a, b) => String(b.date).localeCompare(String(a.date)))
  return {
    schema_version: 'proposal-auto-monitor-v1',
    readOnly: true,
    kill: { engaged: engaged(killRaw), state: killRaw === null || killRaw === '' ? 'unset' : killRaw === 'false' ? 'false' : 'engaged-or-unknown' },
    hold: { engaged: engaged(holdRaw), state: holdRaw === null || holdRaw === '' ? 'unset' : holdRaw === 'false' ? 'false' : 'engaged-or-unknown' },
    autoCreatedTotal: createdIds.size,
    autoCreatedByCreatedDay: byCreatedDay,
    autoCreatedByAutoDay: byAutoDay,
    pending,
    skipReasons,
    alerts,
    blocked,
    failed,
    capHits,
    retryExhausted,
    indexWriteFailures,
    patrolWriteFailures,
    duplicates,
    recentResults: recentResults.slice(0, 10),
  }
}

function readLedgerEntries(dbPath) {
  if (dbPath === null || !existsSync(dbPath)) return []
  // 只读打开：node:sqlite DatabaseSync({ readOnly: true })；失败返回空（脚本本身不写）
  const { DatabaseSync } = requireSqlite()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare("SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.%'").all()
    return rows.filter((r) => typeof r.key === 'string' && typeof r.value === 'string').map((r) => ({ key: r.key, value: r.value }))
  } finally {
    db.close()
  }
}

function requireSqlite() {
  // 延迟加载 node:sqlite，仅 CLI 读台账时使用；测试可直接调 collectMetrics
  const require = createRequire(import.meta.url)
  return require('node:sqlite')
}

function readResults(dir) {
  if (dir === null || !existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir).sort()) {
    if (!/^proposal-auto-\d{4}-\d{2}-\d{2}\.result\.json$/.test(name)) continue
    try { out.push(JSON.parse(readFileSync(path.join(dir, name), 'utf8'))) } catch { /* skip corrupt */ }
  }
  return out
}

function main() {
  const argv = process.argv.slice(2)
  const o = { ledger: null, resultsDir: null, company: null, now: null, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--ledger') o.ledger = argv[++i] ?? null
    else if (a === '--results-dir') o.resultsDir = argv[++i] ?? null
    else if (a === '--company') o.company = argv[++i] ?? null
    else if (a === '--now') o.now = argv[++i] ?? null
    else if (a === '--json') o.json = true
    else if (a === '--help' || a === '-h') { console.log('用法：node scripts/ops/proposal-auto-monitor.mjs [--ledger <sqlite>] [--results-dir <dir>] [--company <slug>] [--now <ISO>] [--json]'); process.exit(0) }
    else { console.error('未知参数'); process.exit(2) }
  }
  let entries = []
  try { entries = readLedgerEntries(o.ledger) } catch { entries = [] }
  const results = readResults(o.resultsDir)
  const kvVal = (key) => entries.find((e) => e.key === key)?.value ?? null
  const metrics = collectMetrics({ entries, results, killRaw: kvVal('proposal.kill'), holdRaw: kvVal('proposal.auto.hold') })
  const out = { ...metrics, ...(o.company !== null ? { company: o.company } : {}), ...(o.now !== null ? { now: o.now } : {}) }
  console.log(JSON.stringify(out, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
