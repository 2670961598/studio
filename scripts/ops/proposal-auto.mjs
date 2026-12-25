#!/usr/bin/env node
/**
 * proposal-auto.mjs —— L3 自动建单只读 dry-run（不写平台/台账/kv/公司目录/网络/LLM）
 *
 * 依据：docs/quality/proposal-import-l3.md §7.1/AC-21。给定 triage/l0（可选 --seen/--now/--mode）
 * 重算资格/白名单/去重/帽，输出 would-create 与 skip 原因；历史无 domain triage 全 skip。
 * 仅显式 proposal_kind='ops' 可建（feature→proposal-kind-feature，缺失/未知→proposal-kind-unrecognized）。
 * 输出不含宿主绝对路径/密钥/原始坏行；确定性（无 cwd/时间戳，--now 固定）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ALLOWED = new Set(['docs', 'tests', 'readonly-ops', 'scripts', 'config-ops', 'observability'])
const DENIED = new Set(['cross-dept', 'contract', 'permission', 'security', 'production-config', 'budget', 'organization', 'deployment', 'credentials'])
const DOMAIN_RE = /^[a-z][a-z0-9-]{0,31}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const PROP_RE = /^PROP-\d{8}-\d{2,}$/
const HOST_RE = /(?:\/(?:Users|home|Volumes|private|var|tmp|opt|etc|root|mnt|srv)\/|[A-Za-z]:[\\/])/i

const usage = () => {
  console.error('用法：node scripts/ops/proposal-auto.mjs --triage <file> --l0 <file> [--date YYYY-MM-DD] [--mode canary|on] [--seen <file>] [--now <ISO|epochMs>] [--company <slug>]')
}

function parseArgs(argv) {
  const o = { triage: null, l0: null, date: null, mode: 'canary', seen: null, now: null, company: null }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--triage') o.triage = argv[++i] ?? null
    else if (a === '--l0') o.l0 = argv[++i] ?? null
    else if (a === '--date') o.date = argv[++i] ?? null
    else if (a === '--mode') o.mode = argv[++i] ?? null
    else if (a === '--seen') o.seen = argv[++i] ?? null
    else if (a === '--now') o.now = argv[++i] ?? null
    else if (a === '--company') o.company = argv[++i] ?? null
    else if (a === '--help' || a === '-h') { usage(); process.exit(0) }
    else { usage(); process.exit(2) }
  }
  if (o.triage === null || o.l0 === null) { usage(); process.exit(2) }
  if (o.mode !== 'canary' && o.mode !== 'on') { console.error('mode 须为 canary|on'); process.exit(2) }
  return o
}

function parseInner(v) {
  if (typeof v !== 'string') return v && typeof v === 'object' ? v : null
  try { return JSON.parse(v) } catch { return null }
}

function loadSeen(file) {
  const state = { indexed: new Set(), created: [] }
  if (file === null) return state
  const raw = readFileSync(file, 'utf8')
  const addCreated = (pid, o, fromPending) => {
    if (typeof pid !== 'string' || !PROP_RE.test(pid)) return
    if (!fromPending && o !== null && typeof o === 'object' && o.created_by !== undefined && o.created_by !== 'l3-auto') return
    state.created.push({
      proposal_id: pid,
      dedupe_key: o && typeof o === 'object' && typeof o.dedupe_key === 'string' ? o.dedupe_key : null,
      auto_day: o && typeof o === 'object' && typeof o.auto_day === 'string' ? o.auto_day : null,
      created_day: o && typeof o === 'object' && typeof o.created_day === 'string' ? o.created_day : null,
    })
  }
  const addIndexed = (o) => {
    if (o === null || typeof o !== 'object') return
    if (typeof o.dedupe_key === 'string') state.indexed.add(`proposal.seen.${o.dedupe_key}`)
    if (typeof o.proposal_id === 'string' && PROP_RE.test(o.proposal_id)) state.indexed.add(`proposal.${o.proposal_id}`)
  }
  const addObj = (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof k !== 'string') continue
      if (PROP_RE.test(k)) state.indexed.add(`proposal.${k}`)
      if (k.startsWith('proposal.seen.') || k.startsWith('proposal.PROP-') || k.startsWith('proposal.auto.pending.')) state.indexed.add(k)
      const inner = parseInner(v)
      if (k.startsWith('proposal.auto.pending.')) {
        if (inner !== null) addCreated(k.slice('proposal.auto.pending.'.length), inner, true)
        continue
      }
      if (k.startsWith('proposal.PROP-') && inner !== null && typeof inner === 'object' && inner.created_by === 'l3-auto') {
        addCreated(typeof inner.proposal_id === 'string' ? inner.proposal_id : k.slice('proposal.'.length), inner, false)
      }
      addIndexed(inner)
    }
  }
  const parsed = JSON.parse(raw)
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (typeof item === 'string') state.indexed.add(item)
      else if (item && typeof item === 'object') {
        addIndexed(item)
        if (item.created_by === 'l3-auto' && typeof item.proposal_id === 'string') addCreated(item.proposal_id, item, false)
      }
    }
  } else if (parsed && typeof parsed === 'object') addObj(parsed)
  return state
}

function parseL0(text) {
  const byId = new Map()
  const seenDedupe = new Set()
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim()
    if (line === '') continue
    let o
    try { o = JSON.parse(line) } catch { return { ok: false, reason: `l0-line-${i + 1}-invalid-json` } }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, reason: `l0-line-${i + 1}-not-object` }
    if (typeof o.proposal_id !== 'string' || !PROP_RE.test(o.proposal_id)) return { ok: false, reason: `l0-line-${i + 1}-invalid-proposal-id` }
    if (typeof o.dedupe_key !== 'string' || !HEX64_RE.test(o.dedupe_key)) return { ok: false, reason: `l0-line-${i + 1}-invalid-dedupe-key` }
    if (byId.has(o.proposal_id) || seenDedupe.has(o.dedupe_key)) return { ok: false, reason: 'l0-duplicate' }
    if (typeof o.source_report !== 'string' || o.source_report.startsWith('/') || o.source_report.includes('..') || HOST_RE.test(o.source_report)) {
      return { ok: false, reason: `l0-line-${i + 1}-invalid-source-report` }
    }
    byId.set(o.proposal_id, o)
    seenDedupe.add(o.dedupe_key)
  }
  return { ok: true, byId }
}

function mergeProblems(l0, review) {
  const seen = new Set()
  for (const list of [l0, review]) {
    if (list === undefined) continue
    if (!Array.isArray(list)) return ['not-array']
    for (const c of list) {
      if (!c || typeof c !== 'object') return ['shape']
      if (typeof c.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(c.id) || typeof c.check !== 'string' || c.check.trim() === '' || typeof c.evidence !== 'string' || c.evidence.trim() === '') return ['fields']
      if (HOST_RE.test(c.id) || HOST_RE.test(c.check) || HOST_RE.test(c.evidence)) return ['host-path']
      seen.add(c.id)
    }
  }
  return seen.size === 0 ? ['empty'] : []
}

function eligibility(item, l0, seen) {
  if (item.verdict !== 'adopt') return { ok: false, reason: 'not-adopt' }
  if (typeof item.domain !== 'string' || item.domain === '') return { ok: false, reason: 'white-list-domain-missing' }
  if (!DOMAIN_RE.test(item.domain)) return { ok: false, reason: 'white-list-domain-invalid' }
  if (DENIED.has(item.domain) || item.domain === 'other' || !ALLOWED.has(item.domain)) return { ok: false, reason: 'white-list-domain-denied' }
  // L1 显式 proposal_kind：仅 ops 可自动；feature 拒；缺失/未知/非法=unrecognized（对齐 l3-auto.ts:297-300）
  if (item.proposal_kind === undefined || item.proposal_kind === '') return { ok: false, reason: 'proposal-kind-unrecognized' }
  if (item.proposal_kind === 'feature') return { ok: false, reason: 'proposal-kind-feature' }
  if (item.proposal_kind !== 'ops') return { ok: false, reason: 'proposal-kind-unrecognized' }
  if (item.status !== 'collected') return { ok: false, reason: 'not-collected' }
  if (item.priority !== 'P2') return { ok: false, reason: 'not-p2' }
  // 风险权威=L1 triage item.risk_level；L0 源 low/medium 允许（medium→low 须 rationale/scores）；
  // L0 high 永不自动下调（对齐 l3-auto.ts evaluateAutoEligibility）。
  if (item.risk_level === undefined) return { ok: false, reason: 'risk-missing' }
  if (item.risk_level !== 'low') return { ok: false, reason: 'risk-not-low' }
  const m = item.mechanical
  if (!m || typeof m !== 'object') return { ok: false, reason: 'mechanical-missing' }
  if (m.schema_ok !== true) return { ok: false, reason: 'mechanical-schema-not-ok' }
  if (m.acceptance_complete !== true) return { ok: false, reason: 'mechanical-acceptance-incomplete' }
  if (m.forced_verdict !== null) return { ok: false, reason: 'mechanical-forced-verdict' }
  if (!Array.isArray(m.risk_keyword_flags) || m.risk_keyword_flags.length > 0) return { ok: false, reason: 'mechanical-risk-keyword' }
  if (item.acceptance_criteria === undefined || item.acceptance_criteria === null) return { ok: false, reason: 'missing-acceptance-criteria' }
  if (!Array.isArray(item.acceptance_criteria)) return { ok: false, reason: 'invalid-acceptance-criteria' }
  if (item.acceptance_criteria.length === 0) return { ok: false, reason: 'missing-acceptance-criteria' }
  if (l0 === undefined) return { ok: false, reason: 'l0-missing-record' }
  if (l0.priority !== 'P2') return { ok: false, reason: 'l0-not-p2' }
  if (l0.risk_level === 'high') return { ok: false, reason: 'risk-source-high' }
  if (l0.risk_level !== 'low' && l0.risk_level !== 'medium') return { ok: false, reason: 'risk-not-low' }
  if (l0.risk_level === 'medium') {
    const hasRationale = typeof item.rationale === 'string' && item.rationale.trim() !== ''
    const hasScores = item.scores !== null && typeof item.scores === 'object' && !Array.isArray(item.scores) && Object.keys(item.scores).length > 0
    if (!hasRationale && !hasScores) return { ok: false, reason: 'risk-override-unsubstantiated' }
  }
  if (l0.title !== item.title || l0.source_report !== item.source_report || l0.dedupe_key !== item.dedupe_key) return { ok: false, reason: 'triage-l0-mismatch' }
  const problems = mergeProblems(l0.acceptance_criteria, item.acceptance_criteria)
  if (problems.length > 0) return { ok: false, reason: problems.includes('host-path') ? 'invalid-acceptance-criteria' : 'acceptance-incomplete' }
  if (seen.has(`proposal.seen.${item.dedupe_key}`) || seen.has(`proposal.${item.proposal_id}`)) return { ok: false, reason: 'already-indexed' }
  return { ok: true }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const now = opts.now === null ? null : (/^\d+$/.test(opts.now) ? Number(opts.now) : Date.parse(opts.now))
  if (opts.now !== null && (now === null || Number.isNaN(now))) { console.error('now 非法'); process.exit(2) }
  const date = opts.date ?? /triage-(\d{4}-\d{2}-\d{2})\.json$/.exec(path.basename(opts.triage))?.[1] ?? null
  if (date === null) { console.error('无法从文件名推导 date；请给 --date'); process.exit(2) }
  let triageRaw
  try { triageRaw = readFileSync(opts.triage, 'utf8') } catch { console.error('triage 读取失败'); process.exit(1) }
  let triage
  try { triage = JSON.parse(triageRaw) } catch { console.error('triage 非 JSON'); process.exit(1) }
  if (!triage || typeof triage !== 'object' || Array.isArray(triage)) { console.error('triage 根须为对象'); process.exit(1) }
  let l0Raw
  try { l0Raw = readFileSync(opts.l0, 'utf8') } catch { console.error('l0 读取失败'); process.exit(1) }
  const l0 = parseL0(l0Raw)
  if (!l0.ok) {
    console.log(JSON.stringify({ schema_version: 'proposal-auto-dry-run-v1', dryRun: true, mode: opts.mode, date, wouldCreate: [], skipped: [], blocked: true, reason: l0.reason, alerts: [l0.reason] }, null, 2))
    process.exit(0)
  }
  let seenState
  try { seenState = loadSeen(opts.seen) } catch { console.error('seen 读取失败'); process.exit(1) }
  const seen = seenState.indexed
  const killed = process.env.PROPOSAL_KILL !== undefined && process.env.PROPOSAL_KILL !== '' && process.env.PROPOSAL_KILL !== '0' && process.env.PROPOSAL_KILL !== 'false'
  const cap = opts.mode === 'canary' ? 1 : 3
  const today = now === null ? null : new Date(now).toISOString().slice(0, 10)
  const todayIds = new Set()
  const autoDayIds = new Set()
  for (const c of seenState.created) {
    if (c.auto_day === date) autoDayIds.add(c.proposal_id)
    if (today !== null && c.created_day === today) todayIds.add(c.proposal_id)
  }
  const wouldCreate = []
  const skipped = []
  const items = Array.isArray(triage.items) ? triage.items : []
  if (triage.date !== date || triage.schema_version !== 'proposal-review-v1') {
    console.log(JSON.stringify({ schema_version: 'proposal-auto-dry-run-v1', dryRun: true, mode: opts.mode, date, wouldCreate: [], skipped: [], blocked: true, reason: triage.date !== date ? 'triage-date-mismatch' : 'invalid-triage-schema', alerts: ['triage-invalid'] }, null, 2))
    process.exit(0)
  }
  for (const item of items) {
    if (!item || typeof item !== 'object') { skipped.push({ proposal_id: 'unknown', reason: 'invalid-item' }); continue }
    const pid = typeof item.proposal_id === 'string' ? item.proposal_id : 'unknown'
    if (killed) { skipped.push({ proposal_id: pid, reason: 'killed' }); continue }
    const r = eligibility(item, l0.byId.get(pid), seen)
    if (!r.ok) skipped.push({ proposal_id: pid, reason: r.reason })
    else if (todayIds.size >= cap || autoDayIds.size >= cap) skipped.push({ proposal_id: pid, reason: 'auto-daily-cap' })
    else {
      wouldCreate.push({ proposal_id: pid, dedupe_key: item.dedupe_key, domain: item.domain, priority: 'P2', risk_level: 'low' })
      autoDayIds.add(pid)
      todayIds.add(pid)
    }
  }
  const out = {
    schema_version: 'proposal-auto-dry-run-v1',
    dryRun: true,
    company: opts.company,
    mode: opts.mode,
    date,
    now: now === null ? null : new Date(now).toISOString(),
    killed,
    allowedDomains: [...ALLOWED],
    wouldCreate,
    skipped,
    alerts: [],
  }
  console.log(JSON.stringify(out, null, 2))
}

main()
