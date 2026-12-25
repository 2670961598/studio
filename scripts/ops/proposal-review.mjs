#!/usr/bin/env node
/**
 * proposal-review.mjs —— L1 提案独立评审闸（observe，只读 triage）（task-221）
 *
 * 规则唯一源 = docs/quality/proposal-review.md（冲突以文档为准）。
 * 两段模式：
 *   --prepare  [--in <l0.jsonl>] [--format json|md] [--out <file>]
 *       读 L0 JSONL（文件或 stdin）→ 机械预检（schema/缺验收强制 pending-info/重复键/风险关键词/
 *       验收完整度/优先级/来源/去重键）→ worksheet（JSON/MD，默认 stdout）。
 *   --finalize --review <worksheet.json> [--in <l0.jsonl>] [--date YYYY-MM-DD]
 *        [--out-dir <dir>] [--format json|md] [--seen <file>]
 *       校验评审填写的 6 项评分(0–2+理由)/三档结论/验收补全/去重键 → triage-<date>.json|md
 *       （默认 stdout；--out-dir 才原子写两份文件）。
 * 不变量：proposalAutoCreate 硬编码 false；observe 只读；不建单/不改单/不写平台/台账/公司仓；
 *   无网络、无模型调用、无时间戳/cwd/宿主绝对路径；同输入同字节；坏输入跳过留痕；
 *   同键只评一次（--seen 可选 + 进程内去重）；--kill-switch 或 PROPOSAL_KILL=1 立即 fail-closed 不产出 triage。
 * 退出码：0=成功；1=校验/运行失败；2=用法错误。
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { ALLOWED_DOMAINS, validateDomain } from './proposal-review-domain.mjs'
import { PROPOSAL_KINDS, validateProposalKind } from './proposal-review-kind.mjs'

const EXIT = { ok: 0, fail: 1, usage: 2 }
const SCHEMA_VERSION = 'proposal-review-v1'
const WORKSHEET_VERSION = 'proposal-review-worksheet-v1'
const SCORE_KEYS = ['mission', 'acceptance', 'value_cost', 'duplication', 'dependency', 'contract_security']
const SCORE_LABELS = {
  mission: '①使命/战役一致性',
  acceptance: '②可验收性',
  value_cost: '③收益 vs 成本',
  duplication: '④重复度',
  dependency: '⑤依赖/前置',
  contract_security: '⑥契约/权限/安全',
}
const VERDICTS = ['adopt', 'pending-info', 'reject']
const ROLES = ['PLN', 'INT', 'ENG', 'ARCH', 'QA', 'OPS', 'PR', 'RV', 'unknown']
const PRIORITIES = ['P0', 'P1', 'P2', 'P3']
const RISKS = ['low', 'medium', 'high']
const PROP_ID_RE = /^PROP-\d{8}-\d{2,}$/
const HEX64_RE = /^[0-9a-f]{64}$/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const USAGE = `用法：
  node scripts/ops/proposal-review.mjs --prepare [--in <l0.jsonl>] [--format json|md] [--out <file>]
  node scripts/ops/proposal-review.mjs --finalize --review <worksheet.json> [--in <l0.jsonl>] [--date YYYY-MM-DD]
       [--out-dir <dir>] [--format json|md] [--seen <file>]
  公共：--kill-switch 或环境变量 PROPOSAL_KILL=1 立即停新评审/不产出；--help/-h
说明：--prepare 缺 --in 读 stdin；--finalize 默认 stdout（--format json|md，缺省 json），
     --out-dir 才写 triage-<date>.json + triage-<date>.md；proposalAutoCreate 恒为 false；
     adopt 项必填 domain（允许域：${ALLOWED_DOMAINS.join('|')}）与 proposal_kind（${PROPOSAL_KINDS.join('|')}）；
     均不预填/不推断；proposal_kind 缺失/未知在 L3/L4 视为 unrecognized。`

const usageError = (msg) => Object.assign(new Error(msg), { usage: true })
const failError = (msg) => Object.assign(new Error(msg), { usage: false })
const squash = (s) => String(s ?? '').replace(/\s+/gu, ' ').trim()
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0
const safeSourceReport = (v) => nonEmpty(v) && !path.isAbsolute(v) && !/^[A-Za-z]:[\\/]/.test(v) && !v.split(/[\\/]/).includes('..')
const cmpCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const envKillSwitch = (env) => String(env?.PROPOSAL_KILL ?? '').trim() === '1'
const seenKeyOf = (v) => {
  const s = String(v ?? '').trim()
  const m = /^proposal\.seen\.([0-9a-f]{64})$/i.exec(s)
  if (m) return m[1].toLowerCase()
  return HEX64_RE.test(s) ? s.toLowerCase() : null
}

/** 原子写：同目录临时文件（独占创建）→ fsync → rename；失败清理。 */
function writeFileAtomic(file, content) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`)
  let fd
  try {
    fd = openSync(tmp, 'wx', 0o644)
    writeFileSync(fd, content)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, file)
  } catch (e) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* 已关闭 */ } }
    try { unlinkSync(tmp) } catch { /* 未创建 */ }
    throw e
  }
}

/** 验收标准完整度：数组非空且每项 id/check/evidence 均非空字符串。 */
export function acceptanceCompleteness(criteria) {
  if (!Array.isArray(criteria)) return { complete: false, reason: 'acceptance-not-array', criteria: [] }
  if (criteria.length === 0) return { complete: false, reason: 'missing-acceptance-criteria', criteria: [] }
  const out = []
  for (const item of criteria) {
    if (!isObj(item)) return { complete: false, reason: 'invalid-acceptance-item', criteria: [] }
    const id = nonEmpty(item.id) ? item.id.trim() : ''
    const check = nonEmpty(item.check) ? item.check.trim() : ''
    const evidence = nonEmpty(item.evidence) ? item.evidence.trim() : ''
    if (!id || !check || !evidence) return { complete: false, reason: 'invalid-acceptance-item', criteria: [] }
    out.push({ id, check, evidence })
  }
  return { complete: true, reason: null, criteria: out }
}

/** 风险关键词（与 L0 口径一致；只做机械标记，不替代评审判断）。 */
export function riskKeywords(text) {
  const s = String(text ?? '')
  const hits = new Set()
  for (const m of s.matchAll(/契约|权限|凭据|凭证|密钥|合同|部署|发布|上线|预算/gu)) hits.add(m[0])
  for (const m of s.matchAll(/\b(contract|permission|credential|secret|deploy|release|budget)\b/gi)) hits.add(m[1].toLowerCase())
  return [...hits].sort()
}

/** 校验一条 L0 记录 schema；返回 {ok, reason?, value?}。 */
export function validateL0Record(rec) {
  if (!isObj(rec)) return { ok: false, reason: 'schema:not-object' }
  if (!PROP_ID_RE.test(rec.proposal_id ?? '')) return { ok: false, reason: 'schema:proposal_id' }
  if (!ROLES.includes(rec.source_role)) return { ok: false, reason: 'schema:source_role' }
  if (!nonEmpty(rec.title)) return { ok: false, reason: 'schema:title' }
  if (typeof rec.background !== 'string') return { ok: false, reason: 'schema:background' }
  if (typeof rec.expected !== 'string') return { ok: false, reason: 'schema:expected' }
  if (!Array.isArray(rec.acceptance_criteria)) return { ok: false, reason: 'schema:acceptance_criteria' }
  if (!PRIORITIES.includes(rec.priority)) return { ok: false, reason: 'schema:priority' }
  if (!RISKS.includes(rec.risk_level)) return { ok: false, reason: 'schema:risk_level' }
  if (!safeSourceReport(rec.source_report)) return { ok: false, reason: 'schema:source_report' }
  if (!HEX64_RE.test(rec.dedupe_key ?? '')) return { ok: false, reason: 'schema:dedupe_key' }
  if (!['collected', 'pending-info'].includes(rec.status)) return { ok: false, reason: 'schema:status' }
  return { ok: true, value: rec }
}

/** 对合法 L0 记录做机械预检（不替评审下 adopt/reject 结论）。 */
export function precheck(rec) {
  const acc = acceptanceCompleteness(rec.acceptance_criteria)
  const text = [rec.title, rec.background, rec.expected].join('\n')
  const forcedReason = !acc.complete ? acc.reason : (rec.status === 'pending-info' ? 'source-status-pending-info' : null)
  return {
    schema_ok: true,
    acceptance_complete: acc.complete,
    acceptance_reason: acc.reason,
    forced_verdict: forcedReason ? 'pending-info' : null,
    forced_verdict_reason: forcedReason,
    risk_keyword_flags: riskKeywords(text),
    risk_level: rec.risk_level,
    priority: rec.priority,
    source_role: rec.source_role,
    dedupe_key_valid: true,
    source_report_safe: true,
  }
}

/** 解析 L0 JSONL 文本：坏行/坏 schema 跳过留痕，重复 dedupe_key/proposal_id 跳过留痕。 */
export function parseL0Jsonl(text) {
  const records = []
  const skippedDetails = []
  const seenKeys = new Set()
  const seenIds = new Set()
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim()
    if (!raw) continue
    let obj
    try { obj = JSON.parse(raw) } catch { skippedDetails.push({ line: i + 1, reason: 'invalid-json' }); continue }
    const v = validateL0Record(obj)
    if (!v.ok) { skippedDetails.push({ line: i + 1, reason: v.reason }); continue }
    const rec = { ...obj, dedupe_key: obj.dedupe_key.toLowerCase() }
    if (seenKeys.has(rec.dedupe_key)) { skippedDetails.push({ line: i + 1, proposal_id: rec.proposal_id, reason: 'duplicate-dedupe-key' }); continue }
    if (seenIds.has(rec.proposal_id)) { skippedDetails.push({ line: i + 1, proposal_id: rec.proposal_id, reason: 'duplicate-proposal-id' }); continue }
    seenKeys.add(rec.dedupe_key)
    seenIds.add(rec.proposal_id)
    records.push(rec)
  }
  return { records, skippedDetails }
}

function emptyScores() {
  const scores = {}
  for (const key of SCORE_KEYS) scores[key] = { score: null, reason: '' }
  return scores
}

function worksheetItem(rec, mech) {
  return {
    proposal_id: rec.proposal_id,
    source_role: rec.source_role,
    title: rec.title,
    background: rec.background,
    expected: rec.expected,
    acceptance_criteria: rec.acceptance_criteria,
    priority: rec.priority,
    risk_level: rec.risk_level,
    source_report: rec.source_report,
    dedupe_key: rec.dedupe_key,
    status: rec.status,
    mechanical: mech,
    domain: '',
    proposal_kind: '',
    review: {
      verdict: '',
      domain: '',
      proposal_kind: '',
      priority: rec.priority,
      risk_level: '',
      scores: emptyScores(),
      acceptance_criteria: [],
      acceptance_suggestion: '',
      rationale: '',
    },
  }
}

/** 构造 prepare worksheet（纯函数；同输入同字节）。 */
export function buildWorksheet(jsonlText) {
  const { records, skippedDetails } = parseL0Jsonl(jsonlText)
  const items = records.map((rec) => worksheetItem(rec, precheck(rec)))
  return {
    schema_version: WORKSHEET_VERSION,
    mode: 'prepare',
    observe: true,
    proposalAutoCreate: false,
    killSwitch: false,
    counts: {
      found: records.length + skippedDetails.length,
      parsed: records.length,
      forced_pending_info: items.filter((it) => it.mechanical.forced_verdict === 'pending-info').length,
      skipped: skippedDetails.length,
    },
    items,
    skipped_details: skippedDetails,
  }
}

const mdCell = (v) => squash(v).replace(/\|/g, '\\|')
function renderWorksheetMd(ws) {
  const out = []
  out.push('# 提案评审 worksheet（L1 observe）', '')
  out.push('> proposalAutoCreate=false · 只读预检；评审需填写 review.verdict/domain/proposal_kind/scores/acceptance_criteria/acceptance_suggestion/rationale（adopt 必填 domain 与 proposal_kind）', '')
  out.push(`- domain 允许域：${ALLOWED_DOMAINS.join('|')}（仅 adopt 必填；不预填/不推断）`, '')
  out.push(`- proposal_kind 允许值：${PROPOSAL_KINDS.join('|')}（仅 adopt 必填；不预填/不推断；缺失/未知在 L3/L4 视为 unrecognized）`, '')
  out.push(`- 解析 ${ws.counts.parsed} 条｜机械强制 pending-info ${ws.counts.forced_pending_info} 条｜跳过 ${ws.counts.skipped} 条`, '')
  out.push('| 提案 | 优先级 | 风险 | 来源 | 验收完整 | 机械强制 | 风险关键词 | 去重键 |', '|---|---|---|---|---|---|---|---|')
  for (const it of ws.items) {
    const m = it.mechanical
    out.push(`| ${mdCell(it.proposal_id)} ${mdCell(it.title)} | ${it.priority} | ${it.risk_level} | ${it.source_role} | ${m.acceptance_complete ? '是' : '否'} | ${m.forced_verdict ?? '—'} | ${m.risk_keyword_flags.join('、') || '—'} | \`${it.dedupe_key}\` |`)
  }
  if (ws.skipped_details.length) {
    out.push('', '## 跳过留痕', '')
    for (const s of ws.skipped_details) out.push(`- 行 ${s.line}：${s.reason}${s.proposal_id ? `（${s.proposal_id}）` : ''}`)
  }
  return `${out.join('\n')}\n`
}

function parseJsonlMaybe(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return []
  try {
    const v = JSON.parse(trimmed)
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
    if (isObj(v)) {
      const arr = Array.isArray(v.seen) ? v.seen : (Array.isArray(v.keys) ? v.keys : null)
      if (arr) return arr.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
      return Object.keys(v).map((k) => k.trim()).filter(Boolean)
    }
  } catch { /* 按行文本 */ }
  return trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
}

function readSeen(file) {
  const keys = new Set()
  if (!file) return keys
  let text
  try { text = readFileSync(file, 'utf8') } catch { throw failError(`cannot read --seen file: ${path.basename(file)}`) }
  for (const raw of parseJsonlMaybe(text)) {
    const key = seenKeyOf(raw)
    if (key) keys.add(key)
  }
  return keys
}

function validateScores(scores, label) {
  if (!isObj(scores)) throw failError(`${label}: scores must be an object`)
  const out = {}
  let total = 0
  for (const key of SCORE_KEYS) {
    const s = scores[key]
    if (!isObj(s)) throw failError(`${label}: missing score ${key}`)
    if (!Number.isInteger(s.score) || s.score < 0 || s.score > 2) throw failError(`${label}: score ${key} must be integer 0-2`)
    if (!nonEmpty(s.reason)) throw failError(`${label}: score ${key} needs reason`)
    out[key] = { score: s.score, reason: s.reason.trim() }
    total += s.score
  }
  return { scores: out, total }
}

/** 校验并构造 triage（纯函数；reviewText + 可选 L0 文本 + seenKeys）。 */
export function buildTriage(reviewText, { l0Text = null, seenKeys = new Set(), dateOverride = null } = {}) {
  let review
  try { review = JSON.parse(reviewText) } catch { throw failError('review file is not valid JSON') }
  if (!isObj(review)) throw failError('review root must be an object')
  if (review.proposalAutoCreate !== undefined && review.proposalAutoCreate !== false) {
    throw failError('proposalAutoCreate must be false (hard boundary)')
  }
  const date = dateOverride ?? review.date
  if (!nonEmpty(date) || !DATE_RE.test(date)) throw failError('date must be YYYY-MM-DD (review.date or --date)')
  if (dateOverride && review.date && dateOverride !== review.date) throw failError('--date differs from review.date')
  if (!Array.isArray(review.items)) throw failError('review.items must be an array')
  const reviewer = nonEmpty(review.reviewer) ? review.reviewer.trim() : 'PR-1'
  const l0 = l0Text === null ? { records: [], skippedDetails: [] } : parseL0Jsonl(l0Text)
  const l0ById = new Map(l0.records.map((r) => [r.proposal_id, r]))
  const l0ByKey = new Map(l0.records.map((r) => [r.dedupe_key, r]))
  const skippedDetails = [...l0.skippedDetails.map((s) => ({ ...s, reason: `l0:${s.reason}` }))]
  const activeSeen = new Set([...seenKeys].map((k) => String(k).toLowerCase()))
  const outItems = []
  for (let idx = 0; idx < review.items.length; idx++) {
    const item = review.items[idx]
    if (!isObj(item)) throw failError(`items[${idx}]: must be an object`)
    const reviewFields = isObj(item.review) ? item.review : item
    const pid = item.proposal_id
    if (!PROP_ID_RE.test(pid ?? '')) throw failError(`items[${idx}]: invalid proposal_id`)
    let key = item.dedupe_key
    if (typeof key !== 'string' || !HEX64_RE.test(key)) throw failError(`${pid}: invalid dedupe_key`)
    key = key.toLowerCase()
    let base = null
    if (l0Text !== null) {
      base = l0ById.get(pid) ?? l0ByKey.get(key)
      if (!base) throw failError(`${pid}: not found in L0 input`)
      if (base.proposal_id !== pid) throw failError(`${pid}: proposal_id/dedupe_key mismatch in L0`)
      if (base.dedupe_key !== key) throw failError(`${pid}: dedupe_key mismatch with L0`)
    }
    if (activeSeen.has(key)) {
      skippedDetails.push({ proposal_id: pid, dedupe_key: key, reason: 'duplicate-key-seen' })
      continue
    }
    activeSeen.add(key)
    const label = pid
    const verdict = reviewFields.verdict
    if (!VERDICTS.includes(verdict)) throw failError(`${label}: verdict must be adopt|pending-info|reject`)
    const rawDomain = reviewFields.domain !== undefined ? reviewFields.domain : item.domain
    const domainCheck = validateDomain(rawDomain, { verdict, label })
    if (!domainCheck.ok) throw failError(domainCheck.reason)
    const rawKind = (reviewFields.proposal_kind !== undefined && reviewFields.proposal_kind !== '') ? reviewFields.proposal_kind : item.proposal_kind
    const kindCheck = validateProposalKind(rawKind, { verdict, label })
    if (!kindCheck.ok) throw failError(kindCheck.reason)
    const { scores, total } = validateScores(reviewFields.scores, label)
    const rawReviewAcc = reviewFields.acceptance_criteria
    const reviewAcc = acceptanceCompleteness(rawReviewAcc ?? [])
    if (reviewAcc.complete === false && rawReviewAcc !== undefined && !Array.isArray(rawReviewAcc)) {
      throw failError(`${label}: acceptance_criteria must be an array`)
    }
    if (Array.isArray(rawReviewAcc) && rawReviewAcc.length > 0 && !reviewAcc.complete) {
      throw failError(`${label}: acceptance_criteria invalid (${reviewAcc.reason})`)
    }
    const baseAcc = base ? acceptanceCompleteness(base.acceptance_criteria) : { complete: false, reason: null, criteria: [] }
    const mergedAccMap = new Map()
    if (reviewAcc.complete) for (const c of reviewAcc.criteria) mergedAccMap.set(c.id, c)
    if (baseAcc.complete) for (const c of baseAcc.criteria) if (!mergedAccMap.has(c.id)) mergedAccMap.set(c.id, c)
    const mergedCriteria = [...mergedAccMap.values()]
    const acc = {
      complete: mergedCriteria.length > 0,
      reason: mergedCriteria.length > 0 ? null : (reviewAcc.reason ?? baseAcc.reason ?? 'missing-acceptance-criteria'),
      criteria: mergedCriteria,
    }
    if (verdict === 'adopt' && (!acc.complete || acc.criteria.length === 0)) {
      throw failError(`${label}: adopt requires completed valid acceptance_criteria`)
    }
    const suggestion = typeof reviewFields.acceptance_suggestion === 'string' ? reviewFields.acceptance_suggestion.trim() : ''
    if (verdict === 'pending-info' && !suggestion) throw failError(`${label}: pending-info requires acceptance_suggestion`)
    const rationale = typeof reviewFields.rationale === 'string' ? reviewFields.rationale.trim() : ''
    if (!rationale) throw failError(`${label}: rationale is required`)
    const assignedPriority = reviewFields.priority ?? item.priority ?? base?.priority ?? 'P2'
    if (!PRIORITIES.includes(assignedPriority)) throw failError(`${label}: invalid priority`)
    if (verdict === 'adopt' && assignedPriority === 'P3') throw failError(`${label}: adopt priority must be P0-P2`)
    if (l0Text !== null && base) {
      if (reviewFields.priority !== undefined && !PRIORITIES.includes(reviewFields.priority)) throw failError(`${label}: invalid review.priority`)
    }
    const rawRisk = reviewFields.risk_level
    const hasRiskOverride = rawRisk !== undefined && rawRisk !== ''
    if (hasRiskOverride) {
      if (verdict !== 'adopt') throw failError(`${label}: risk_level override only allowed for adopt`)
      if (typeof rawRisk !== 'string' || !RISKS.includes(rawRisk)) throw failError(`${label}: invalid review.risk_level (low|medium|high)`)
    }
    const meta = base ?? {
      source_role: ROLES.includes(item.source_role) ? item.source_role : 'unknown',
      title: typeof item.title === 'string' ? item.title : '',
      background: typeof item.background === 'string' ? item.background : '',
      expected: typeof item.expected === 'string' ? item.expected : '',
      priority: PRIORITIES.includes(item.priority) ? item.priority : 'P2',
      risk_level: RISKS.includes(item.risk_level) ? item.risk_level : 'medium',
      source_report: typeof item.source_report === 'string' ? item.source_report : '',
      status: ['collected', 'pending-info'].includes(item.status) ? item.status : 'pending-info',
    }
    if (!safeSourceReport(meta.source_report) && meta.source_report !== '') throw failError(`${label}: unsafe source_report`)
    // MF-2：mechanical 一律由输入重算，忽略/不信任 review 文件里的 mechanical/forced 字段。
    let mech
    if (base) {
      const p = precheck(base)
      mech = {
        schema_ok: true,
        acceptance_complete: p.acceptance_complete,
        acceptance_reason: p.acceptance_reason,
        forced_verdict: p.forced_verdict,
        forced_verdict_reason: p.forced_verdict_reason,
        risk_keyword_flags: p.risk_keyword_flags,
      }
    } else {
      const itemAcc = acceptanceCompleteness(item.acceptance_criteria ?? [])
      const itemStatus = ['collected', 'pending-info'].includes(item.status) ? item.status : 'pending-info'
      const forcedReason = !itemAcc.complete ? itemAcc.reason : (itemStatus === 'pending-info' ? 'source-status-pending-info' : null)
      mech = {
        schema_ok: true,
        acceptance_complete: itemAcc.complete,
        acceptance_reason: itemAcc.reason,
        forced_verdict: forcedReason ? 'pending-info' : null,
        forced_verdict_reason: forcedReason,
        risk_keyword_flags: riskKeywords([item.title, item.background, item.expected].join('\n')),
      }
    }
    if (verdict === 'adopt') {
      mech = {
        ...mech,
        acceptance_complete: true,
        acceptance_reason: null,
        forced_verdict: null,
        forced_verdict_reason: null,
        source_acceptance_complete: mech.acceptance_complete,
        source_forced_verdict_reason: mech.forced_verdict_reason,
      }
    }
    const outScores = {}
    for (const key2 of SCORE_KEYS) outScores[key2] = scores[key2]
    outItems.push({
      proposal_id: pid,
      source_role: meta.source_role,
      title: meta.title,
      priority: assignedPriority,
      risk_level: hasRiskOverride ? rawRisk : meta.risk_level,
      risk_level_source: hasRiskOverride ? 'review' : 'l0',
      domain: domainCheck.value,
      proposal_kind: kindCheck.value,
      source_report: meta.source_report,
      dedupe_key: key,
      status: verdict === 'adopt' ? 'collected' : meta.status,
      source_status: meta.status,
      verdict,
      total_score: total,
      scores: outScores,
      acceptance_criteria: acc.complete ? acc.criteria : [],
      acceptance_suggestion: suggestion,
      rationale,
      mechanical: mech,
    })
  }
  outItems.sort((a, b) => cmpCodePoint(a.proposal_id, b.proposal_id) || cmpCodePoint(a.dedupe_key, b.dedupe_key))
  const counts = {
    total: outItems.length,
    adopt: outItems.filter((it) => it.verdict === 'adopt').length,
    'pending-info': outItems.filter((it) => it.verdict === 'pending-info').length,
    reject: outItems.filter((it) => it.verdict === 'reject').length,
    skipped: skippedDetails.length,
  }
  return {
    schema_version: SCHEMA_VERSION,
    date,
    mode: 'observe',
    observe: true,
    reviewer,
    proposalAutoCreate: false,
    killSwitch: false,
    counts,
    items: outItems,
    skipped_details: skippedDetails,
  }
}

function renderTriageMd(t) {
  const out = []
  out.push(`# 提案评审 triage（${t.date}）`, '')
  out.push(`> mode=${t.mode} · reviewer=${t.reviewer} · proposalAutoCreate=false · 只读：不建单/不改单/不写平台台账`, '')
  out.push(`- 共 ${t.counts.total} 条：adopt ${t.counts.adopt}｜pending-info ${t.counts['pending-info']}｜reject ${t.counts.reject}｜跳过 ${t.counts.skipped}`, '')
  out.push('| 提案 | 结论 | 优先级 | 风险 | domain | proposal_kind | ① | ② | ③ | ④ | ⑤ | ⑥ | 合计 | 一句话理由 |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const it of t.items) {
    const s = it.scores
    out.push(`| ${mdCell(it.proposal_id)} ${mdCell(it.title)} | **${it.verdict}** | ${it.priority} | ${it.risk_level} | ${mdCell(it.domain) || '—'} | ${mdCell(it.proposal_kind) || 'unrecognized'} | ${s.mission.score} | ${s.acceptance.score} | ${s.value_cost.score} | ${s.duplication.score} | ${s.dependency.score} | ${s.contract_security.score} | ${it.total_score} | ${mdCell(it.rationale)} |`)
  }
  out.push('', '## 逐条评分理由与验收补全', '')
  for (const it of t.items) {
    out.push(`### ${it.proposal_id} ${it.title}`, '')
    out.push(`- 结论：**${it.verdict}**｜优先级：${it.priority}｜风险：${it.risk_level}${it.risk_level_source === 'review' ? '（评审覆盖）' : ''}｜domain：${it.domain || '—'}｜proposal_kind：${it.proposal_kind || 'unrecognized'}｜来源：${it.source_role} ${it.source_report}｜去重键：\`${it.dedupe_key}\``)
    out.push(`- 机械预检：源验收完整=${it.mechanical.acceptance_complete ? '是' : '否'}；强制结论=${it.mechanical.forced_verdict ?? '—'}${it.mechanical.risk_keyword_flags.length ? `；风险关键词=${it.mechanical.risk_keyword_flags.join('、')}` : ''}`)
    for (const key of SCORE_KEYS) out.push(`- ${SCORE_LABELS[key]}：${it.scores[key].score} — ${it.scores[key].reason}`)
    out.push(`- 理由：${it.rationale}`)
    if (it.acceptance_criteria.length) {
      out.push('- 验收标准（补全后）：')
      for (const c of it.acceptance_criteria) out.push(`  - ${c.id}：${c.check}（证据：${c.evidence}）`)
    }
    if (it.acceptance_suggestion) out.push(`- 验收标准补全建议：${it.acceptance_suggestion}`)
    out.push('')
  }
  if (t.skipped_details.length) {
    out.push('## 跳过留痕', '')
    for (const s of t.skipped_details) out.push(`- ${s.proposal_id ?? `行 ${s.line ?? '?'}`}：${s.reason}${s.dedupe_key ? `（\`${s.dedupe_key}\`）` : ''}`)
    out.push('')
  }
  return `${out.join('\n').replace(/\n+$/u, '')}\n`
}

function parseArgs(argv) {
  const o = { prepare: false, finalize: false, inFile: null, reviewFile: null, outFile: null, outDir: null, format: null, date: null, seenFile: null, killSwitch: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const need = () => { if (i + 1 >= argv.length) throw usageError(`${a} 缺少参数`); return argv[++i] }
    if (a === '--prepare') o.prepare = true
    else if (a === '--finalize') o.finalize = true
    else if (a === '--in') o.inFile = path.resolve(need())
    else if (a === '--review') o.reviewFile = path.resolve(need())
    else if (a === '--out') o.outFile = path.resolve(need())
    else if (a === '--out-dir') o.outDir = path.resolve(need())
    else if (a === '--format') {
      const v = need()
      if (!['json', 'md'].includes(v)) throw usageError('--format must be json|md')
      o.format = v
    } else if (a === '--date') {
      const v = need()
      if (!DATE_RE.test(v)) throw usageError('--date must be YYYY-MM-DD')
      o.date = v
    } else if (a === '--seen') o.seenFile = path.resolve(need())
    else if (a === '--kill-switch') o.killSwitch = true
    else if (a === '--help' || a === '-h') throw Object.assign(new Error('help'), { help: true })
    else throw usageError(`未知参数：${a}`)
  }
  if (o.prepare === o.finalize) throw usageError('必须且只能指定 --prepare 或 --finalize')
  if (o.finalize && !o.reviewFile) throw usageError('--finalize 需要 --review <file>')
  if (o.prepare && o.reviewFile) throw usageError('--prepare 不接受 --review')
  if (o.prepare && o.outDir) throw usageError('--prepare 只支持 --out <file>')
  if (o.finalize && o.outFile) throw usageError('--finalize 用 --out-dir 或 stdout，不接受 --out')
  return o
}

const killPayload = () => ({
  schema_version: 'proposal-review-kill-v1',
  mode: 'killed',
  observe: true,
  proposalAutoCreate: false,
  killSwitch: true,
  counts: { total: 0, adopt: 0, 'pending-info': 0, reject: 0, skipped: 0 },
  items: [],
  skipped_details: [],
})

export function run(argv, io = { stdout: process.stdout, stderr: process.stderr, stdin: 0 }) {
  let opts
  try { opts = parseArgs(argv) } catch (e) {
    if (e.help) { io.stdout.write(`${USAGE}\n`); return EXIT.ok }
    if (!e.usage) throw e
    io.stderr.write(`${e.message}\n${USAGE}\n`)
    return EXIT.usage
  }
  try {
    if (opts.killSwitch || envKillSwitch(io.env ?? process.env)) {
      io.stdout.write(`${JSON.stringify(killPayload())}\n`)
      return EXIT.ok
    }
    if (opts.prepare) {
      const text = opts.inFile ? readFileSync(opts.inFile, 'utf8') : readFileSync(io.stdin ?? 0, 'utf8')
      const ws = buildWorksheet(text)
      const fmt = opts.format ?? 'json'
      const body = fmt === 'md' ? renderWorksheetMd(ws) : `${JSON.stringify(ws, null, 2)}\n`
      if (opts.outFile) writeFileAtomic(opts.outFile, body)
      else io.stdout.write(body)
      return EXIT.ok
    }
    const reviewText = readFileSync(opts.reviewFile, 'utf8')
    const l0Text = opts.inFile ? readFileSync(opts.inFile, 'utf8') : null
    const seenKeys = readSeen(opts.seenFile)
    const triage = buildTriage(reviewText, { l0Text, seenKeys, dateOverride: opts.date })
    const jsonBody = `${JSON.stringify(triage, null, 2)}\n`
    const mdBody = renderTriageMd(triage)
    if (opts.outDir) {
      mkdirSync(opts.outDir, { recursive: true })
      writeFileAtomic(path.join(opts.outDir, `triage-${triage.date}.json`), jsonBody)
      writeFileAtomic(path.join(opts.outDir, `triage-${triage.date}.md`), mdBody)
    } else if ((opts.format ?? 'json') === 'md') io.stdout.write(mdBody)
    else io.stdout.write(jsonBody)
    return EXIT.ok
  } catch (e) {
    io.stderr.write(`proposal-review：${e.message}\n`)
    return e.usage ? EXIT.usage : EXIT.fail
  }
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = run(process.argv.slice(2))
