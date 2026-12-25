/**
 * control/proposal-import/l3-auto —— L3 严格解析/资格/自动上下文/自动描述（纯函数，零 IO）
 *
 * 规则唯一源 = docs/quality/proposal-import-l3.md §2.1（严格解析）、§3（资格白名单/验收）、
 * §4.1（自动决定≠人工审批；buildAutoDescription）。L2 原语复用 validation.ts；不读 approvals/不验签。
 */
import {
  DEDUPE_KEY_RE,
  PRIORITY_RE,
  PROP_ID_RE,
  PROPOSAL_AUTO_DOMAIN_MAX,
  PROPOSAL_AUTO_DOMAIN_OTHER,
  PROPOSAL_AUTO_DOMAIN_TOKEN_RE,
  PROPOSAL_AUTO_HARD_DENIED_DOMAINS,
  PROPOSAL_AUTO_MAX_ITEMS,
  type ProposalL3Config,
} from './types.ts'
import {
  LIMITS,
  approvedContentHash,
  canonicalJson,
  hasHostPath,
  isSafeRelativePath,
  mergeAcceptance,
  type AcceptanceCriterion,
  type L0Record,
  type TriageItem,
} from './validation.ts'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const safeText = (v: unknown, max: number): boolean => typeof v === 'string' && v.length <= max && !hasHostPath(v)
const RISK_LEVELS = new Set(['low', 'medium', 'high'])
const VERDICTS = new Set(['adopt', 'pending-info', 'reject'])

export function isValidCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const [y, m, d] = v.split('-').map(Number) as [number, number, number]
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export interface StrictMechanical {
  schema_ok?: unknown
  acceptance_complete?: unknown
  forced_verdict?: unknown
  risk_keyword_flags?: unknown
}

export interface StrictTriageItem extends TriageItem {
  status: string
  date: string
  mechanical?: StrictMechanical
  domain?: string
  proposal_kind?: string
  duplicateInBatch?: boolean
}

export interface StrictTriage {
  root: Record<string, unknown>
  date: string
  mode: string
  reviewer: string | null
  items: StrictTriageItem[]
}

export interface StrictL0Record extends L0Record {
  raw: Record<string, unknown>
}

export interface StrictL0 {
  records: StrictL0Record[]
  byId: Map<string, StrictL0Record>
}

type Fail = { ok: false; reason: string }

function parseTriageItemStrict(raw: unknown, date: string, index: number): { ok: true; item: StrictTriageItem } | Fail {
  if (!isObj(raw)) return { ok: false, reason: `triage-item-${index}-not-object` }
  const pid = raw['proposal_id']
  if (typeof pid !== 'string' || !PROP_ID_RE.test(pid)) return { ok: false, reason: `triage-item-${index}-invalid-proposal-id` }
  if (!nonEmptyStr(raw['title']) || !safeText(raw['title'], LIMITS.title)) return { ok: false, reason: `triage-item-${index}-invalid-title` }
  if (typeof raw['priority'] !== 'string' || !PRIORITY_RE.test(raw['priority'])) return { ok: false, reason: `triage-item-${index}-invalid-priority` }
  if (typeof raw['risk_level'] !== 'string' || !RISK_LEVELS.has(raw['risk_level'])) return { ok: false, reason: `triage-item-${index}-invalid-risk-level` }
  if (typeof raw['source_report'] !== 'string' || !isSafeRelativePath(raw['source_report'])) return { ok: false, reason: `triage-item-${index}-invalid-source-report` }
  if (typeof raw['dedupe_key'] !== 'string' || !DEDUPE_KEY_RE.test(raw['dedupe_key'])) return { ok: false, reason: `triage-item-${index}-invalid-dedupe-key` }
  if (typeof raw['verdict'] !== 'string' || !VERDICTS.has(raw['verdict'])) return { ok: false, reason: `triage-item-${index}-invalid-verdict` }
  if (!nonEmptyStr(raw['status']) || !safeText(raw['status'], LIMITS.key)) return { ok: false, reason: `triage-item-${index}-invalid-status` }
  if (raw['rationale'] !== undefined && !safeText(raw['rationale'], LIMITS.rationale)) return { ok: false, reason: `triage-item-${index}-invalid-rationale` }
  if (raw['source_role'] !== undefined && !safeText(raw['source_role'], LIMITS.key)) return { ok: false, reason: `triage-item-${index}-invalid-source-role` }
  if (raw['scores'] !== undefined && !scoresOk(raw['scores'])) return { ok: false, reason: `triage-item-${index}-invalid-scores` }
  if (raw['total_score'] !== undefined && (typeof raw['total_score'] !== 'number' || !Number.isFinite(raw['total_score']))) {
    return { ok: false, reason: `triage-item-${index}-invalid-total-score` }
  }
  if (raw['date'] !== undefined && raw['date'] !== date) return { ok: false, reason: `triage-item-${index}-date-mismatch` }
  const verdict = raw['verdict'] as string
  let domain: string | undefined
  if (raw['domain'] !== undefined && raw['domain'] !== null && raw['domain'] !== '') {
    const d = raw['domain']
    if (typeof d !== 'string' || d.length > PROPOSAL_AUTO_DOMAIN_MAX || hasHostPath(d) || /[\r\n\t\0]/.test(d)) {
      return { ok: false, reason: `triage-item-${index}-invalid-domain` }
    }
    if (verdict === 'adopt' && !PROPOSAL_AUTO_DOMAIN_TOKEN_RE.test(d)) {
      return { ok: false, reason: `triage-item-${index}-invalid-domain` }
    }
    if (verdict !== 'adopt' && !PROPOSAL_AUTO_DOMAIN_TOKEN_RE.test(d)) {
      return { ok: false, reason: `triage-item-${index}-invalid-domain` }
    }
    domain = d
  }
  let proposalKind: string | undefined
  if (raw['proposal_kind'] !== undefined && raw['proposal_kind'] !== null && raw['proposal_kind'] !== '') {
    const k = raw['proposal_kind']
    if (typeof k === 'string') {
      const trimmed = k.trim()
      if (trimmed !== '' && trimmed.length <= 64 && !hasHostPath(trimmed) && !/[\r\n\t\0]/.test(trimmed)) proposalKind = trimmed
    }
  }
  let mechanical: StrictMechanical | undefined
  if (raw['mechanical'] !== undefined) {
    if (!isObj(raw['mechanical'])) return { ok: false, reason: `triage-item-${index}-invalid-mechanical` }
    const m = raw['mechanical']
    if (m['forced_verdict'] !== undefined && m['forced_verdict'] !== null && typeof m['forced_verdict'] !== 'string') {
      return { ok: false, reason: `triage-item-${index}-invalid-mechanical` }
    }
    if (m['risk_keyword_flags'] !== undefined && (!Array.isArray(m['risk_keyword_flags']) || m['risk_keyword_flags'].some((x) => typeof x !== 'string'))) {
      return { ok: false, reason: `triage-item-${index}-invalid-mechanical` }
    }
    mechanical = m as StrictMechanical
  }
  if (raw['acceptance_criteria'] !== undefined && raw['acceptance_criteria'] !== null && !Array.isArray(raw['acceptance_criteria'])) {
    return { ok: false, reason: `triage-item-${index}-invalid-acceptance-criteria` }
  }
  const item: StrictTriageItem = {
    proposal_id: pid,
    title: raw['title'],
    priority: raw['priority'],
    source_report: raw['source_report'],
    dedupe_key: raw['dedupe_key'],
    verdict,
    rationale: typeof raw['rationale'] === 'string' ? raw['rationale'] : '',
    status: raw['status'],
    date,
    ...(raw['acceptance_criteria'] !== undefined ? { acceptance_criteria: raw['acceptance_criteria'] } : {}),
    ...(raw['scores'] !== undefined ? { scores: raw['scores'] } : {}),
    ...(typeof raw['total_score'] === 'number' ? { total_score: raw['total_score'] } : {}),
    ...(typeof raw['source_role'] === 'string' ? { source_role: raw['source_role'] } : {}),
    ...(typeof raw['risk_level'] === 'string' ? { risk_level: raw['risk_level'] } : {}),
    ...(mechanical !== undefined ? { mechanical } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(proposalKind !== undefined ? { proposal_kind: proposalKind } : {}),
  }
  return { ok: true, item }
}

function scoresOk(scores: unknown): boolean {
  if (!isObj(scores)) return false
  for (const [k, s] of Object.entries(scores)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(k) || !isObj(s)) return false
    if (typeof s['score'] !== 'number' || !Number.isFinite(s['score'])) return false
    if (typeof s['reason'] === 'string' && (s['reason'].length > LIMITS.reason || hasHostPath(s['reason']))) return false
  }
  return true
}

/** 严格解析 triage（整日 fail-closed；坏 JSON/字段/非对象项→blocked；批内重复冲突→blocked） */
export function parseStrictTriageForAuto(text: string, expectedDate: string): { ok: true; triage: StrictTriage } | Fail {
  if (!isValidCalendarDate(expectedDate)) return { ok: false, reason: 'invalid-expected-date' }
  let root: unknown
  try { root = JSON.parse(text) } catch { return { ok: false, reason: 'invalid-triage-json' } }
  if (!isObj(root)) return { ok: false, reason: 'invalid-triage-root' }
  if (root['schema_version'] !== 'proposal-review-v1') return { ok: false, reason: 'invalid-triage-schema' }
  if (root['proposalAutoCreate'] !== undefined && root['proposalAutoCreate'] !== false) return { ok: false, reason: 'proposal-auto-create-forbidden' }
  if (root['mode'] !== undefined && root['mode'] !== 'observe' && root['mode'] !== 'killed') return { ok: false, reason: 'invalid-triage-mode' }
  if (root['mode'] === 'killed' || (root['killSwitch'] !== undefined && root['killSwitch'] !== false)) return { ok: false, reason: 'killed' }
  if (root['date'] !== expectedDate) return { ok: false, reason: 'triage-date-mismatch' }
  if (!Array.isArray(root['items'])) return { ok: false, reason: 'invalid-triage-items' }
  if (root['items'].length > PROPOSAL_AUTO_MAX_ITEMS) return { ok: false, reason: 'triage-too-many-items' }
  if (root['reviewer'] !== undefined && !safeText(root['reviewer'], LIMITS.short)) return { ok: false, reason: 'invalid-triage-reviewer' }
  const items: StrictTriageItem[] = []
  const byPid = new Map<string, { canonical: string; index: number }>()
  const byDedupe = new Map<string, { canonical: string; index: number }>()
  for (let i = 0; i < root['items'].length; i += 1) {
    const parsed = parseTriageItemStrict(root['items'][i], expectedDate, i)
    if (!parsed.ok) return parsed
    const item = parsed.item
    const canonical = canonicalJson(item)
    let dup = false
    const prevPid = byPid.get(item.proposal_id)
    if (prevPid !== undefined) {
      if (prevPid.canonical !== canonical) return { ok: false, reason: 'triage-duplicate-conflict' }
      dup = true
    }
    const prevDedupe = byDedupe.get(item.dedupe_key)
    if (prevDedupe !== undefined) {
      if (prevDedupe.canonical !== canonical) return { ok: false, reason: 'triage-duplicate-conflict' }
      dup = true
    }
    if (dup) {
      items.push({ ...item, duplicateInBatch: true })
    } else {
      byPid.set(item.proposal_id, { canonical, index: i })
      byDedupe.set(item.dedupe_key, { canonical, index: i })
      items.push(item)
    }
  }
  const reviewer = nonEmptyStr(root['reviewer']) ? root['reviewer'].trim() : null
  const mode = typeof root['mode'] === 'string' ? root['mode'] : 'observe'
  return { ok: true, triage: { root, date: expectedDate, mode, reviewer, items } }
}

function validateL0RecordStrict(o: Record<string, unknown>, index: number): { ok: true; record: StrictL0Record } | Fail {
  const tag = `l0-line-${index + 1}`
  if (!nonEmptyStr(o['proposal_id']) || !PROP_ID_RE.test(o['proposal_id'])) return { ok: false, reason: `${tag}-invalid-proposal-id` }
  if (!nonEmptyStr(o['title']) || !safeText(o['title'], LIMITS.title)) return { ok: false, reason: `${tag}-invalid-title` }
  if (!nonEmptyStr(o['background']) || !safeText(o['background'], LIMITS.background)) return { ok: false, reason: `${tag}-invalid-background` }
  if (!nonEmptyStr(o['expected']) || !safeText(o['expected'], LIMITS.expected)) return { ok: false, reason: `${tag}-invalid-expected` }
  if (!Array.isArray(o['acceptance_criteria'])) return { ok: false, reason: `${tag}-invalid-acceptance-criteria` }
  if (typeof o['priority'] !== 'string' || !PRIORITY_RE.test(o['priority'])) return { ok: false, reason: `${tag}-invalid-priority` }
  if (typeof o['risk_level'] !== 'string' || !RISK_LEVELS.has(o['risk_level'])) return { ok: false, reason: `${tag}-invalid-risk-level` }
  if (typeof o['source_report'] !== 'string' || !isSafeRelativePath(o['source_report'])) return { ok: false, reason: `${tag}-invalid-source-report` }
  if (typeof o['dedupe_key'] !== 'string' || !DEDUPE_KEY_RE.test(o['dedupe_key'])) return { ok: false, reason: `${tag}-invalid-dedupe-key` }
  if (!nonEmptyStr(o['source_role']) || !safeText(o['source_role'], LIMITS.key)) return { ok: false, reason: `${tag}-invalid-source-role` }
  if (typeof o['status'] !== 'string' || o['status'].trim() === '' || !safeText(o['status'], LIMITS.key)) return { ok: false, reason: `${tag}-invalid-status` }
  const record: StrictL0Record = {
    proposal_id: o['proposal_id'],
    title: o['title'],
    background: o['background'],
    expected: o['expected'],
    acceptance_criteria: o['acceptance_criteria'],
    priority: o['priority'],
    risk_level: o['risk_level'],
    source_report: o['source_report'],
    dedupe_key: o['dedupe_key'],
    source_role: o['source_role'],
    status: o['status'],
    raw: o,
  }
  return { ok: true, record }
}

/** 严格解析 L0 JSONL：每个非空行必须合法对象/记录；坏行不静默跳过；任何重复键→blocked */
export function parseStrictL0ForAuto(text: string, expectedDate: string): { ok: true; l0: StrictL0 } | Fail {
  if (!isValidCalendarDate(expectedDate)) return { ok: false, reason: 'invalid-expected-date' }
  const lines = text.split(/\r?\n/)
  const records: StrictL0Record[] = []
  const byId = new Map<string, StrictL0Record>()
  const seenDedupe = new Set<string>()
  let count = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim()
    if (line === '') continue
    count += 1
    if (count > PROPOSAL_AUTO_MAX_ITEMS) return { ok: false, reason: 'l0-too-many-records' }
    let o: unknown
    try { o = JSON.parse(line) } catch { return { ok: false, reason: `l0-line-${i + 1}-invalid-json` } }
    if (!isObj(o)) return { ok: false, reason: `l0-line-${i + 1}-not-object` }
    const parsed = validateL0RecordStrict(o, i)
    if (!parsed.ok) return parsed
    const rec = parsed.record
    if (byId.has(rec.proposal_id)) return { ok: false, reason: 'l0-duplicate-proposal-id' }
    if (seenDedupe.has(rec.dedupe_key)) return { ok: false, reason: 'l0-duplicate-dedupe-key' }
    byId.set(rec.proposal_id, rec)
    seenDedupe.add(rec.dedupe_key)
    records.push(rec)
  }
  return { ok: true, l0: { records, byId } }
}

export interface AutoEligibility {
  eligible: true
  merged: AcceptanceCriterion[]
  content_hash: string
  domain: string
}
export interface AutoSkip {
  eligible: false
  reason: string
}

/** 硬门槛/白名单/mechanical/验收/L0 一致（不读 approvals/不验签；不合格一律 skip+原因） */
export function evaluateAutoEligibility(input: {
  item: StrictTriageItem
  l0: StrictL0Record | undefined
  config: Pick<ProposalL3Config, 'domainAllowlist'>
}): AutoEligibility | AutoSkip {
  const { item, l0, config } = input
  if (item.verdict !== 'adopt') return { eligible: false, reason: 'not-adopt' }
  // 历史无 domain 的 adopt triage 一律留痕 white-list-domain-missing（不猜/不回填）
  if (item.domain === undefined || item.domain === '') return { eligible: false, reason: 'white-list-domain-missing' }
  if (typeof item.domain !== 'string' || !PROPOSAL_AUTO_DOMAIN_TOKEN_RE.test(item.domain)) return { eligible: false, reason: 'white-list-domain-invalid' }
  if (item.domain === PROPOSAL_AUTO_DOMAIN_OTHER || (PROPOSAL_AUTO_HARD_DENIED_DOMAINS as readonly string[]).includes(item.domain)) {
    return { eligible: false, reason: 'white-list-domain-denied' }
  }
  if (!config.domainAllowlist.includes(item.domain)) return { eligible: false, reason: 'white-list-domain-denied' }
  // L1 显式 proposal_kind：仅 ops 可自动；feature 拒；缺失/未知/非法=unrecognized（不猜、不回填）
  if (item.proposal_kind === undefined || item.proposal_kind === '') return { eligible: false, reason: 'proposal-kind-unrecognized' }
  if (item.proposal_kind === 'feature') return { eligible: false, reason: 'proposal-kind-feature' }
  if (item.proposal_kind !== 'ops') return { eligible: false, reason: 'proposal-kind-unrecognized' }
  if (item.status !== 'collected') return { eligible: false, reason: 'not-collected' }
  if (item.priority !== 'P2') return { eligible: false, reason: item.priority === undefined ? 'invalid-priority' : 'not-p2' }
  // 风险权威=L1 评审后的 triage item.risk_level；L0 源为 low/medium 时可被评审下调为 low；
  // 但 L0 high 永不自动下调。medium→low 覆盖须有 rationale 或 scores 佐证。
  if (item.risk_level === undefined) return { eligible: false, reason: 'risk-missing' }
  if (item.risk_level !== 'low') return { eligible: false, reason: 'risk-not-low' }
  const mech = item.mechanical
  if (mech === undefined) return { eligible: false, reason: 'mechanical-missing' }
  if (mech.schema_ok !== true) return { eligible: false, reason: 'mechanical-schema-not-ok' }
  if (mech.acceptance_complete !== true) return { eligible: false, reason: 'mechanical-acceptance-incomplete' }
  if (mech.forced_verdict !== null || mech.forced_verdict === undefined) return { eligible: false, reason: 'mechanical-forced-verdict' }
  if (!Array.isArray(mech.risk_keyword_flags) || mech.risk_keyword_flags.length > 0) return { eligible: false, reason: 'mechanical-risk-keyword' }
  const rawAcc = item.acceptance_criteria
  if (rawAcc === undefined || rawAcc === null) return { eligible: false, reason: 'missing-acceptance-criteria' }
  if (!Array.isArray(rawAcc)) return { eligible: false, reason: 'invalid-acceptance-criteria' }
  if (rawAcc.length === 0) return { eligible: false, reason: 'missing-acceptance-criteria' }
  const own = mergeAcceptance(undefined, rawAcc)
  if (own.problems.length > 0) return { eligible: false, reason: 'invalid-acceptance-criteria' }
  if (l0 === undefined) return { eligible: false, reason: 'l0-missing-record' }
  if (l0.priority !== 'P2') return { eligible: false, reason: 'l0-not-p2' }
  if (l0.risk_level === 'high') return { eligible: false, reason: 'risk-source-high' }
  if (l0.risk_level !== 'low' && l0.risk_level !== 'medium') return { eligible: false, reason: 'risk-not-low' }
  if (l0.risk_level === 'medium') {
    const hasRationale = typeof item.rationale === 'string' && item.rationale.trim() !== ''
    const hasScores = isObj(item.scores) && Object.keys(item.scores).length > 0
    if (!hasRationale && !hasScores) return { eligible: false, reason: 'risk-override-unsubstantiated' }
  }
  if (l0.title !== item.title || l0.source_report !== item.source_report || l0.dedupe_key !== item.dedupe_key) {
    return { eligible: false, reason: 'triage-l0-mismatch' }
  }
  const merged = mergeAcceptance(l0.acceptance_criteria, rawAcc)
  if (merged.problems.length > 0 || merged.merged.length === 0) return { eligible: false, reason: 'acceptance-incomplete' }
  const content_hash = approvedContentHash({
    proposal_id: item.proposal_id,
    title: item.title,
    source_report: item.source_report,
    priority: item.priority,
    dedupe_key: item.dedupe_key,
    acceptance_criteria: merged.merged,
  })
  return { eligible: true, merged: merged.merged, content_hash, domain: item.domain }
}

export interface AutoCandidate {
  proposal_id: string
  dedupe_key: string
  priority: 'P2'
  risk_level: 'low'
  domain: string
  proposal_kind: 'ops'
  triage_ref: string
  l0_ref: string
  auto_day: string
  created_day: string
  mode: 'canary' | 'on'
  content_hash: string
  decided_at: string
  title: string
  merged: AcceptanceCriterion[]
  item: StrictTriageItem
  l0: StrictL0Record
  reviewer: string | null
}

/** 嵌入的不可信文本不得伪造验收/人工块：转义 HTML/反引号并切断人工块标题 */
function neutralizeEmbedded(value: string): string {
  return value
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '&#96;')
    .replace(/人工确认/g, '人工\u200b确认')
}

function acceptanceMarker(merged: AcceptanceCriterion[]): string {
  const json = JSON.stringify({ criteria: merged, risk_level: 'low', verification_mode: 'code' })
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return `<!-- acceptance: ${json} -->`
}

/** 自动描述：仅 `## 自动建单（L3）`；无人工审批块/字段；验收块可被派发闸解析 */
export function buildAutoDescription(input: {
  triage: StrictTriageItem
  l0: StrictL0Record
  merged: AcceptanceCriterion[]
  candidate: Pick<AutoCandidate, 'domain' | 'auto_day' | 'mode' | 'content_hash' | 'decided_at'>
  reviewer: string | null
  totalScore: number | null
}): string {
  const { triage, l0, merged, candidate, reviewer, totalScore } = input
  const scores = isObj(triage.scores)
    ? Object.keys(triage.scores).sort().map((k) => {
      const s = (triage.scores as Record<string, unknown>)[k]
      return isObj(s) ? `- ${k}: ${String(s['score'])}（${typeof s['reason'] === 'string' ? neutralizeEmbedded(s['reason'].trim()) : ''}）` : null
    }).filter((x): x is string => x !== null)
    : []
  const reviewerText = reviewer === null ? '' : neutralizeEmbedded(reviewer)
  return [
    '## 提案',
    `- proposal_id: ${l0.proposal_id}`,
    `- dedupe_key: ${l0.dedupe_key}`,
    `- source_report: ${l0.source_report}`,
    `- priority: ${triage.priority}`,
    '- risk_level: low',
    `- domain: ${candidate.domain}`,
    '- proposal_kind: ops',
    `- triage: adopt${reviewer !== null ? `（reviewer: ${reviewerText}）` : ''}${totalScore !== null ? ` total_score=${String(totalScore)}` : ''}`,
    '',
    '## 背景',
    neutralizeEmbedded(l0.background.trim()),
    '',
    '## 期望',
    neutralizeEmbedded(l0.expected.trim()),
    '',
    '## 验收标准',
    '```json',
    JSON.stringify(merged, null, 2).replace(/</g, '\\u003c').replace(/>/g, '\\u003e'),
    '```',
    acceptanceMarker(merged),
    '',
    '## 评审摘要',
    '- verdict: adopt',
    `- rationale: ${neutralizeEmbedded(triage.rationale.trim())}`,
    ...(scores.length > 0 ? ['### 评分', ...scores] : []),
    '',
    '## 自动建单（L3）',
    `- mode: ${candidate.mode}`,
    `- auto_day: ${candidate.auto_day}`,
    '- actor: daemon:auto-l3',
    `- decided_at: ${candidate.decided_at}`,
    `- content_hash: ${candidate.content_hash}`,
    '',
    '> 自动决定非人工审批；初始态=新单；不自动派工/合并/部署。由 daemon 经既有平台网关建单，走正常流程。',
  ].join('\n')
}

/** 自动分析：只做字段/白名单/验收/L0 一致 + 自动描述（不读 approvals/不验签） */
export function analyzeAuto(input: {
  triage: StrictTriage
  item: StrictTriageItem
  l0: StrictL0
  config: Pick<ProposalL3Config, 'domainAllowlist'>
  mode: 'canary' | 'on'
  triageRef: string
  l0Ref: string
  autoDay: string
  createdDay: string
  now: number
}): { ok: true; candidate: AutoCandidate } | { ok: false; reason: string } {
  const { triage, item, l0, config } = input
  const record = l0.byId.get(item.proposal_id)
  const elig = evaluateAutoEligibility({ item, l0: record, config })
  if (!elig.eligible) return { ok: false, reason: elig.reason }
  if (record === undefined) return { ok: false, reason: 'l0-missing-record' }
  const decided_at = new Date(input.now).toISOString()
  const candidate: AutoCandidate = {
    proposal_id: item.proposal_id,
    dedupe_key: item.dedupe_key,
    priority: 'P2',
    risk_level: 'low',
    domain: elig.domain,
    proposal_kind: 'ops',
    triage_ref: input.triageRef,
    l0_ref: input.l0Ref,
    auto_day: input.autoDay,
    created_day: input.createdDay,
    mode: input.mode,
    content_hash: elig.content_hash,
    decided_at,
    title: `[提案] ${item.proposal_id} ${item.title}`,
    merged: elig.merged,
    item,
    l0: record,
    reviewer: triage.reviewer,
  }
  return { ok: true, candidate }
}

/** 由候选生成与 L2 同形状的建单 payload（仅经共享网关创建；不 assign/approve） */
export function autoTicketPayload(candidate: AutoCandidate): {
  title: string
  description: string
  type: 'task'
  initialState: '新单'
  level: 0
} {
  return {
    title: candidate.title,
    description: buildAutoDescription({
      triage: candidate.item,
      l0: candidate.l0,
      merged: candidate.merged,
      candidate,
      reviewer: candidate.reviewer,
      totalScore: candidate.item.total_score ?? null,
    }),
    type: 'task',
    initialState: '新单',
    level: 0,
  }
}

/** domain 配置 token/禁止集校验（供 config helper 复用） */
export function isAllowedDomainToken(token: string): boolean {
  if (!PROPOSAL_AUTO_DOMAIN_TOKEN_RE.test(token) || token.length > PROPOSAL_AUTO_DOMAIN_MAX) return false
  if (token === PROPOSAL_AUTO_DOMAIN_OTHER) return false
  if ((PROPOSAL_AUTO_HARD_DENIED_DOMAINS as readonly string[]).includes(token)) return false
  return true
}
