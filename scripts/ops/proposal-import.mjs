#!/usr/bin/env node
/**
 * proposal-import.mjs —— L2 人工确认建单桥 dry-run（task-222，只读）
 *
 * 规则唯一源 = docs/quality/proposal-import-l2.md（冲突以文档为准，停手改文档）。
 *   - 输入：triage-<date>.json、L0 JSONL、可选 approvals 确认文件/--seen 已建清单；
 *   - 校验：triage=adopt、验收标准完整（review ∪ L0 合并）、人工确认记录（proposal_id/actor/role/
 *     时刻/批准内容 hash/签名格式）、L0 一致性、去重键、source_report 相对路径安全、开关默认关；
 *   - 输出：拟建 ticket payloads（title `[提案] PROP-... 标题`，description 固定结构化块）+
 *     rejected/skipped/inputErrors 留痕；默认 stdout JSON，仅 --out 原子写指定文件；
 *   - 只读：不写平台/台账/daemon_kv/公司目录/输入文件；不联网、不调模型、不读密钥；
 *   - 不实现 daemon 消费/建单；不新增 schema/事件词；signature 仅校验格式，验签交 daemon 消费时。
 *
 * 用法：
 *   node scripts/ops/proposal-import.mjs --triage <triage.json> --l0 <l0.jsonl> [--approvals <file>]
 *        [--seen <file>] [--company <name>] [--out <file>] [--kill-switch]
 *   退出码：0=成功（含拒绝/跳过留痕）；1=输入/运行失败或不安全声明；2=用法错误。
 * 自测：node --test scripts/ops/proposal-import.test.mjs
 */
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { dedupeKey } from './proposal-capture.mjs'

const MAX_BYTES = 4 * 1024 * 1024
const EXIT = { ok: 0, fail: 1, usage: 2 }
const HEX64_RE = /^[0-9a-f]{64}$/
const HEX64_ANY_RE = /^[0-9a-fA-F]{64}$/
const PROP_ID_RE = /^PROP-\d{8}-\d{2,}$/
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/
const PRIORITY_ANY_RE = /^P[0-3]$/
const ADOPT_PRIORITIES = new Set(['P0', 'P1', 'P2'])
const RISK_LEVELS = new Set(['low', 'medium', 'high'])
const APPROVER_ROLES = new Set(['lead', 'producer'])
const HOST_PATH_RE = /(?:^|[\s"'`(])(?:\/(?:Users|home|Volumes|private|var|tmp|opt|etc)\/|[A-Za-z]:\\)/
const USAGE = `用法：node scripts/ops/proposal-import.mjs --triage <triage.json> --l0 <l0.jsonl>
        [--approvals <approvals.json>] [--seen <file>] [--company <name>] [--out <file>] [--kill-switch]
  --triage <file>     L1 triage-<date>.json（schema_version=proposal-review-v1）
  --l0 <file>         L0 JSONL（别名 --in）；逐行校验，坏行跳过并留痕
  --approvals <file>  人工确认文件（缺省=全部未确认，不建单）
  --seen <file>       只读已建清单（proposal_id / 64hex dedupe_key，每行或 JSON 数组/对象）
  --company <name>    可选：重算 dedupe_key 并校验一致性
  --out <file>        可选：原子写 JSON 到指定文件；缺省只读 stdout
  --kill-switch       热停：立即 fail-closed（同 PROPOSAL_KILL=1），不产出候选、不写 --out
  --help, -h          显示本说明
退出码：0=成功（含拒绝/跳过留痕）；1=输入/运行失败或不安全声明；2=用法错误。`

const utf8 = new TextDecoder('utf-8', { fatal: true })
const sha256Hex = (s) => createHash('sha256').update(s).digest('hex')

/** 规范 JSON：键排序、无额外空白（批准内容 hash 的唯一序列化）。 */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}

/** 批准内容 hash：绑定 proposal_id/title/source_report/priority/dedupe_key/acceptance_criteria。 */
export function approvedContentHash(content) {
  return sha256Hex(canonicalJson({
    proposal_id: content.proposal_id,
    title: content.title,
    source_report: content.source_report,
    priority: content.priority,
    dedupe_key: content.dedupe_key,
    acceptance_criteria: content.acceptance_criteria,
  }))
}

/** source_report 安全：相对 POSIX 路径，无盘符/反斜杠/`..`/空段/控制符，长度有界。 */
export function isSafeSourceReport(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 512) return false
  if (/[\u0000-\u001f\u007f]/.test(p)) return false
  if (p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('://')) return false
  const segs = p.split('/')
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return false
  return true
}

const hasHostPath = (s) => typeof s === 'string' && HOST_PATH_RE.test(s)

const nonEmptyStr = (v) => typeof v === 'string' && v.trim() !== ''
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** 验收标准合并：L0 ∪ review（按 id，review 覆盖同 id）；返回合并项或问题列表。 */
export function mergeAcceptance(l0List, reviewList) {
  const problems = []
  const entries = new Map()
  const order = []
  const add = (list, source) => {
    if (list === undefined) return
    if (!Array.isArray(list)) { problems.push(`${source}:not-array`); return }
    list.forEach((c, i) => {
      if (!isObj(c)) { problems.push(`${source}:${i}:shape`); return }
      const id = nonEmptyStr(c.id) ? c.id.trim() : ''
      const check = nonEmptyStr(c.check) ? c.check.trim() : ''
      const evidence = nonEmptyStr(c.evidence) ? c.evidence.trim() : ''
      if (!id || !check || !evidence) { problems.push(`${source}:${i}:fields`); return }
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(id)) { problems.push(`${source}:${i}:id`); return }
      if ([id, check, evidence].some(hasHostPath)) { problems.push(`${source}:${i}:host-path`); return }
      if (!entries.has(id)) order.push(id)
      entries.set(id, { id, check, evidence })
    })
  }
  add(l0List, 'l0')
  add(reviewList, 'review')
  return { problems, merged: order.map((id) => entries.get(id)) }
}

function readTextFile(file, label) {
  try {
    const buf = readFileSync(file)
    if (buf.byteLength > MAX_BYTES) throw new Error(`${label} 超过 ${MAX_BYTES} 字节`)
    return utf8.decode(buf)
  } catch (e) {
    throw new Error(`无法读取 ${label}：${e instanceof Error ? e.message : String(e)}`)
  }
}

function readJsonFile(file, label) {
  const text = readTextFile(file, label)
  try {
    const v = JSON.parse(text)
    if (!isObj(v)) throw new Error('顶层必须是对象')
    return v
  } catch (e) {
    throw new Error(`${label} 不是合法 JSON 对象：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** L0 JSONL：逐行校验；坏行只记行号/原因（不回显原文）；重复 id/key 标记。 */
function parseL0(text) {
  const records = new Map()
  const dupIds = new Set()
  const dupKeys = new Set()
  const inputErrors = []
  const errorsByPid = new Map()
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (line === '') continue
    let o
    try { o = JSON.parse(line) } catch { inputErrors.push({ source: 'l0', line: i + 1, reason: 'invalid-json' }); continue }
    if (!isObj(o)) { inputErrors.push({ source: 'l0', line: i + 1, reason: 'invalid-object' }); continue }
    const problem = validateL0Record(o)
    if (problem !== null) {
      const validPid = typeof o.proposal_id === 'string' && PROP_ID_RE.test(o.proposal_id) ? o.proposal_id : undefined
      inputErrors.push({ source: 'l0', line: i + 1, proposal_id: validPid, reason: problem })
      if (validPid !== undefined && !errorsByPid.has(validPid)) errorsByPid.set(validPid, problem)
      continue
    }
    if (records.has(o.proposal_id)) { dupIds.add(o.proposal_id); continue }
    records.set(o.proposal_id, o)
    for (const r of records.values()) {
      if (r !== o && r.dedupe_key === o.dedupe_key) dupKeys.add(o.dedupe_key)
    }
  }
  return { records, dupIds, dupKeys, inputErrors, errorsByPid }
}

function validateL0Record(o) {
  if (typeof o.proposal_id !== 'string' || !PROP_ID_RE.test(o.proposal_id)) return 'invalid-proposal-id'
  if (!nonEmptyStr(o.title)) return 'missing-title'
  if (!nonEmptyStr(o.background)) return 'missing-background'
  if (!nonEmptyStr(o.expected)) return 'missing-expected'
  if (!Array.isArray(o.acceptance_criteria)) return 'invalid-acceptance-criteria'
  if (typeof o.priority !== 'string' || !PRIORITY_ANY_RE.test(o.priority)) return 'invalid-priority'
  if (typeof o.risk_level !== 'string' || !RISK_LEVELS.has(o.risk_level)) return 'invalid-risk-level'
  if (typeof o.source_report !== 'string' || !isSafeSourceReport(o.source_report)) return 'invalid-source-report'
  if (typeof o.dedupe_key !== 'string' || !HEX64_RE.test(o.dedupe_key)) return 'invalid-dedupe-key'
  if (!nonEmptyStr(o.source_role)) return 'missing-source-role'
  if (typeof o.status !== 'string' || o.status.trim() === '') return 'missing-status'
  if ([o.title, o.background, o.expected, o.source_report].some(hasHostPath)) return 'host-path-detected'
  return null
}

/** 只读 seen：每行/数组/对象收集 64hex 键与 PROP id；工具永不写该文件。 */
function parseSeen(text) {
  const ids = new Set()
  const keys = new Set()
  const add = (s) => {
    if (typeof s !== 'string') return
    const t = s.trim()
    if (HEX64_RE.test(t)) keys.add(t)
    else if (PROP_ID_RE.test(t)) ids.add(t)
    else if (t.startsWith('proposal.seen.')) {
      const k = t.slice('proposal.seen.'.length)
      if (HEX64_RE.test(k)) keys.add(k)
    }
  }
  const walk = (v) => {
    if (typeof v === 'string') add(v)
    else if (Array.isArray(v)) v.forEach(walk)
    else if (isObj(v)) {
      for (const [k, val] of Object.entries(v)) {
        add(k)
        if (val === null || typeof val !== 'object') add(val)
        else if (isObj(val)) { add(val.dedupe_key); add(val.proposal_id) }
      }
    }
  }
  const trimmed = text.trim()
  if (trimmed === '') return { ids, keys }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { walk(JSON.parse(trimmed)); return { ids, keys } } catch { /* 回落按行解析 */ }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim()
    if (t === '') continue
    try { walk(JSON.parse(t)) } catch { add(t) }
  }
  return { ids, keys }
}

function parseApprovals(text) {
  let root
  try { root = JSON.parse(text) } catch { throw new Error('approvals 不是合法 JSON') }
  if (!isObj(root)) throw new Error('approvals 顶层必须是对象')
  if (root.schema_version !== 'proposal-import-approvals-v1') throw new Error('approvals schema_version 必须为 proposal-import-approvals-v1')
  if (root.proposalImportEnabled !== undefined && root.proposalImportEnabled !== false) throw new Error('approvals 不得声明启用（proposalImportEnabled 必须为 false/缺省）')
  if (!Array.isArray(root.approvals)) throw new Error('approvals.approvals 必须是数组')
  return root.approvals
}

const sortedBy = (arr, keys) => [...arr].sort((a, b) => {
  for (const k of keys) {
    const av = a[k] === undefined || a[k] === null ? '' : String(a[k])
    const bv = b[k] === undefined || b[k] === null ? '' : String(b[k])
    if (av !== bv) return av < bv ? -1 : 1
  }
  return 0
})

function buildDescription({ triage, l0, merged, approval, reviewer, totalScore }) {
  const scores = isObj(triage.scores)
    ? Object.keys(triage.scores).sort().map((k) => {
      const s = triage.scores[k]
      return isObj(s) ? `- ${k}: ${String(s.score)}（${typeof s.reason === 'string' ? s.reason : ''}）` : null
    }).filter((x) => x !== null)
    : []
  const lines = [
    '## 提案',
    `- proposal_id: ${l0.proposal_id}`,
    `- dedupe_key: ${l0.dedupe_key}`,
    `- source_report: ${l0.source_report}`,
    `- priority: ${triage.priority}`,
    `- risk_level: ${l0.risk_level}`,
    `- triage: adopt${reviewer !== null ? `（reviewer: ${reviewer}）` : ''}${totalScore !== null ? ` total_score=${String(totalScore)}` : ''}`,
    '',
    '## 背景',
    l0.background.trim(),
    '',
    '## 期望',
    l0.expected.trim(),
    '',
    '## 验收标准',
    '```json',
    JSON.stringify(merged, null, 2),
    '```',
    '',
    '## 评审摘要',
    `- verdict: adopt`,
    `- rationale: ${triage.rationale.trim()}`,
    ...(scores.length > 0 ? ['### 评分', ...scores] : []),
    '',
    '## 人工确认',
    `- actor: ${approval.actor.trim()}`,
    `- role: ${approval.role}`,
    `- approved_at: ${approval.approved_at}`,
    `- approved_content_hash: ${approval.approved_content_hash}`,
    '',
    '> 初始态=新单；不自动派工/合并/部署。由 daemon 经既有平台网关建单，走正常流程。',
  ]
  return lines.join('\n')
}

function parseArgs(argv) {
  const o = { triage: null, l0: null, approvals: null, seen: null, company: null, out: null, kill: false, help: false }
  const need = (i) => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw Object.assign(new Error('缺少参数值'), { usage: true })
    return v
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--triage') { o.triage = path.resolve(need(i)); i += 1 }
    else if (a === '--l0' || a === '--in') { o.l0 = path.resolve(need(i)); i += 1 }
    else if (a === '--approvals') { o.approvals = path.resolve(need(i)); i += 1 }
    else if (a === '--seen') { o.seen = path.resolve(need(i)); i += 1 }
    else if (a === '--company') { o.company = need(i); i += 1 }
    else if (a === '--out') { o.out = path.resolve(need(i)); i += 1 }
    else if (a === '--kill-switch') o.kill = true
    else if (a === '--help' || a === '-h') o.help = true
    else throw Object.assign(new Error(`未知参数：${a}`), { usage: true })
  }
  return o
}

function killedPayload() {
  return {
    schema_version: 'proposal-import-dry-run-v1',
    mode: 'killed',
    dryRun: true,
    killSwitch: true,
    proposalAutoCreate: false,
    proposalImportEnabled: false,
    counts: { triageItems: 0, candidates: 0, rejected: 0, skipped: 0, inputErrors: 0 },
    candidates: [],
    rejected: [],
    skipped: [],
    inputErrors: [],
  }
}

function writeFileAtomic(file, text) {
  const dir = path.dirname(file)
  const tmp = path.join(dir, `.proposal-import.${process.pid}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try { renameSync(tmp, file) } catch (e) { try { unlinkSync(tmp) } catch { /* ignore */ } throw e }
}

/** 纯只读分析：返回输出对象（不写任何东西）。 */
function analyze({ triage, l0Text, approvalsText, seenText, company }) {
  if (triage.proposalAutoCreate !== undefined && triage.proposalAutoCreate !== false) {
    throw new Error('triage.proposalAutoCreate 必须为 false（L2 默认 fail-closed，不启用自动建单）')
  }
  if (triage.schema_version !== 'proposal-review-v1') throw new Error('triage schema_version 必须为 proposal-review-v1')
  if (!Array.isArray(triage.items)) throw new Error('triage.items 必须是数组')
  if (triage.killSwitch === true || triage.mode === 'killed') return killedPayload()

  const l0 = parseL0(l0Text)
  const seen = seenText === null ? { ids: new Set(), keys: new Set() } : parseSeen(seenText)
  const approvalEntries = approvalsText === null ? [] : parseApprovals(approvalsText)

  const rejected = []
  const skipped = []
  const candidates = []

  // approvals 分桶：同 proposal_id 多条=歧义拒绝；未知/坏条目入 rejected 留痕。
  const approvalByPid = new Map()
  const approvalConflicts = new Set()
  for (let i = 0; i < approvalEntries.length; i += 1) {
    const a = approvalEntries[i]
    if (!isObj(a) || typeof a.proposal_id !== 'string' || !PROP_ID_RE.test(a.proposal_id)) {
      rejected.push({ proposal_id: null, reason: 'invalid-approval-entry', detail: `index=${i}` })
      continue
    }
    if (approvalByPid.has(a.proposal_id)) approvalConflicts.add(a.proposal_id)
    else approvalByPid.set(a.proposal_id, a)
  }

  // triage 分组：按 proposal_id；同时检测重复 dedupe_key。
  const byPid = new Map()
  const keyCount = new Map()
  for (const raw of triage.items) {
    if (!isObj(raw)) { rejected.push({ proposal_id: null, reason: 'invalid-triage-item' }); continue }
    const pid = typeof raw.proposal_id === 'string' && PROP_ID_RE.test(raw.proposal_id) ? raw.proposal_id : null
    if (pid === null) { rejected.push({ proposal_id: null, reason: 'invalid-proposal-id' }); continue }
    if (!byPid.has(pid)) byPid.set(pid, [])
    byPid.get(pid).push(raw)
    if (typeof raw.dedupe_key === 'string' && HEX64_RE.test(raw.dedupe_key)) {
      keyCount.set(raw.dedupe_key, (keyCount.get(raw.dedupe_key) ?? 0) + 1)
    }
  }

  const rejectedPidSet = new Set()
  const reject = (entry) => { rejected.push(entry) }
  const pids = [...byPid.keys()].sort()

  for (const pid of pids) {
    const items = byPid.get(pid)
    if (items.length > 1) { reject({ proposal_id: pid, reason: 'duplicate-proposal-id' }); rejectedPidSet.add(pid); continue }
    const item = items[0]
    if (item.verdict !== 'adopt') { reject({ proposal_id: pid, reason: 'not-adopt', detail: typeof item.verdict === 'string' ? item.verdict : 'missing-verdict' }); rejectedPidSet.add(pid); continue }
    if (!nonEmptyStr(item.rationale)) { reject({ proposal_id: pid, reason: 'missing-review-rationale' }); rejectedPidSet.add(pid); continue }
    if (typeof item.priority !== 'string' || !PRIORITY_ANY_RE.test(item.priority) || !ADOPT_PRIORITIES.has(item.priority)) {
      reject({ proposal_id: pid, reason: 'invalid-priority', detail: typeof item.priority === 'string' ? item.priority : 'missing' }); rejectedPidSet.add(pid); continue
    }
    if (typeof item.dedupe_key !== 'string' || !HEX64_RE.test(item.dedupe_key)) {
      reject({ proposal_id: pid, reason: 'invalid-dedupe-key' }); rejectedPidSet.add(pid); continue
    }
    if ((keyCount.get(item.dedupe_key) ?? 0) > 1) {
      reject({ proposal_id: pid, dedupe_key: item.dedupe_key, reason: 'duplicate-dedupe-key' }); rejectedPidSet.add(pid); continue
    }
    if (typeof item.source_report !== 'string' || !isSafeSourceReport(item.source_report)) {
      reject({ proposal_id: pid, reason: 'invalid-source-report' }); rejectedPidSet.add(pid); continue
    }
    if ([item.title, item.source_report, item.rationale].some(hasHostPath)) {
      reject({ proposal_id: pid, reason: 'host-path-detected' }); rejectedPidSet.add(pid); continue
    }
    if (!nonEmptyStr(item.title)) { reject({ proposal_id: pid, reason: 'missing-title' }); rejectedPidSet.add(pid); continue }

    // L0 记录与一致性。
    const rec = l0.records.get(pid)
    if (rec === undefined) {
      const l0Problem = l0.errorsByPid.get(pid)
      reject({ proposal_id: pid, reason: l0Problem ?? 'missing-l0-record' })
      rejectedPidSet.add(pid)
      continue
    }
    if (l0.dupIds.has(pid) || l0.dupKeys.has(rec.dedupe_key)) {
      reject({ proposal_id: pid, dedupe_key: rec.dedupe_key, reason: 'duplicate-l0-record' }); rejectedPidSet.add(pid); continue
    }
    if (rec.title !== item.title || rec.source_report !== item.source_report || rec.dedupe_key !== item.dedupe_key) {
      reject({ proposal_id: pid, reason: 'triage-l0-mismatch' }); rejectedPidSet.add(pid); continue
    }
    if (company !== null) {
      const expect = dedupeKey(company, rec.source_report, rec.proposal_id, rec.title)
      if (expect !== rec.dedupe_key) { reject({ proposal_id: pid, dedupe_key: rec.dedupe_key, reason: 'dedupe-key-mismatch' }); rejectedPidSet.add(pid); continue }
    }

    // 人工确认校验。
    if (approvalConflicts.has(pid)) { reject({ proposal_id: pid, reason: 'duplicate-approval' }); rejectedPidSet.add(pid); continue }
    const appr = approvalByPid.get(pid)
    if (appr === undefined) { reject({ proposal_id: pid, dedupe_key: rec.dedupe_key, reason: 'unconfirmed' }); rejectedPidSet.add(pid); continue }
    if (appr.decision !== 'approve') { reject({ proposal_id: pid, reason: 'approval-not-approved' }); rejectedPidSet.add(pid); continue }
    if (!nonEmptyStr(appr.actor) || !nonEmptyStr(appr.role) || !APPROVER_ROLES.has(appr.role)) {
      reject({ proposal_id: pid, reason: 'invalid-approval-actor' }); rejectedPidSet.add(pid); continue
    }
    if (typeof appr.approved_at !== 'string' || !ISO_TIME_RE.test(appr.approved_at)) {
      reject({ proposal_id: pid, reason: 'invalid-approval-time' }); rejectedPidSet.add(pid); continue
    }
    if (typeof appr.signature !== 'string' || !HEX64_ANY_RE.test(appr.signature)) {
      reject({ proposal_id: pid, reason: 'missing-approval-signature' }); rejectedPidSet.add(pid); continue
    }

    // 验收标准合并：L0 ∪ review（review 同 id 覆盖）。
    const acc = mergeAcceptance(rec.acceptance_criteria, item.acceptance_criteria)
    if (acc.problems.length > 0) {
      reject({ proposal_id: pid, reason: 'invalid-acceptance-criteria', detail: acc.problems.slice(0, 4).join(',') }); rejectedPidSet.add(pid); continue
    }
    if (acc.merged.length === 0) {
      reject({ proposal_id: pid, reason: 'missing-acceptance-criteria' }); rejectedPidSet.add(pid); continue
    }

    const expectedHash = approvedContentHash({
      proposal_id: pid,
      title: rec.title,
      source_report: rec.source_report,
      priority: item.priority,
      dedupe_key: rec.dedupe_key,
      acceptance_criteria: acc.merged,
    })
    if (typeof appr.approved_content_hash !== 'string' || !HEX64_RE.test(appr.approved_content_hash) || appr.approved_content_hash !== expectedHash) {
      reject({ proposal_id: pid, dedupe_key: rec.dedupe_key, reason: 'approval-content-hash-mismatch' }); rejectedPidSet.add(pid); continue
    }

    // 幂等：已建（seen）→ skipped 留痕；不生成 payload。
    if (seen.ids.has(pid) || seen.keys.has(rec.dedupe_key)) {
      skipped.push({ proposal_id: pid, dedupe_key: rec.dedupe_key, reason: 'already-created' })
      continue
    }

    const reviewer = nonEmptyStr(triage.reviewer) ? triage.reviewer.trim() : null
    const totalScore = typeof item.total_score === 'number' && Number.isFinite(item.total_score) ? item.total_score : null
    const ticket = {
      title: `[提案] ${rec.proposal_id} ${rec.title}`,
      description: buildDescription({ triage: item, l0: rec, merged: acc.merged, approval: appr, reviewer, totalScore }),
      type: 'task',
      initialState: '新单',
    }
    candidates.push({
      proposal_id: pid,
      dedupe_key: rec.dedupe_key,
      priority: item.priority,
      risk_level: rec.risk_level,
      source_report: rec.source_report,
      status: 'would-create',
      ticket,
      acceptance_criteria: acc.merged,
      approval: {
        actor: appr.actor.trim(),
        role: appr.role,
        approved_at: appr.approved_at,
        approved_content_hash: appr.approved_content_hash,
        signature_format: 'hmac-sha256-hex',
        signature_verified: false,
        verification: 'deferred-to-daemon',
      },
    })
  }

  // 审批条目不在 triage、或对应 triage 未通过 adopt：留痕（未采用的审批不进入候选）。
  for (const pid of [...approvalByPid.keys()].sort()) {
    if (!byPid.has(pid)) {
      rejected.push({ proposal_id: pid, reason: 'approval-unknown-proposal' })
    } else if (rejectedPidSet.has(pid)) {
      const existing = rejected.find((r) => r.proposal_id === pid && r.reason !== 'approval-unknown-proposal' && r.reason !== 'approval-not-adopt')
      if (existing !== undefined && existing.reason === 'not-adopt') {
        rejected.push({ proposal_id: pid, reason: 'approval-not-adopt' })
      }
    }
  }

  const sortedCandidates = sortedBy(candidates, ['proposal_id'])
  const sortedRejected = sortedBy(rejected, ['proposal_id', 'reason', 'detail'])
  const sortedSkipped = sortedBy(skipped, ['proposal_id', 'reason'])
  const sortedErrors = sortedBy(l0.inputErrors, ['line', 'reason'])
  return {
    schema_version: 'proposal-import-dry-run-v1',
    mode: 'dry-run',
    dryRun: true,
    killSwitch: false,
    proposalAutoCreate: false,
    proposalImportEnabled: false,
    triage: {
      date: typeof triage.date === 'string' ? triage.date : null,
      schema_version: triage.schema_version,
      reviewer: nonEmptyStr(triage.reviewer) ? triage.reviewer.trim() : null,
    },
    counts: {
      triageItems: triage.items.length,
      candidates: sortedCandidates.length,
      rejected: sortedRejected.length,
      skipped: sortedSkipped.length,
      inputErrors: sortedErrors.length,
    },
    candidates: sortedCandidates,
    rejected: sortedRejected,
    skipped: sortedSkipped,
    inputErrors: sortedErrors,
  }
}

function run(argv, env = process.env) {
  let opts
  try { opts = parseArgs(argv) } catch (e) {
    process.stderr.write(`proposal-import: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`)
    return EXIT.usage
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return EXIT.ok }
  const envKill = env.PROPOSAL_KILL === '1' || env.PROPOSAL_KILL === 'true'
  try {
    if (opts.kill || envKill) {
      process.stdout.write(`${JSON.stringify(killedPayload(), null, 2)}\n`)
      return EXIT.ok
    }
    if (opts.triage === null) throw Object.assign(new Error('缺 --triage'), { usage: true })
    if (opts.l0 === null) throw Object.assign(new Error('缺 --l0'), { usage: true })
    const triage = readJsonFile(opts.triage, 'triage')
    const l0Text = readTextFile(opts.l0, 'l0')
    const approvalsText = opts.approvals === null ? null : readTextFile(opts.approvals, 'approvals')
    const seenText = opts.seen === null ? null : readTextFile(opts.seen, 'seen')
    const result = analyze({ triage, l0Text, approvalsText, seenText, company: opts.company })
    const text = `${JSON.stringify(result, null, 2)}\n`
    if (opts.out !== null) {
      if (result.mode === 'killed') { process.stdout.write(text); return EXIT.ok }
      writeFileAtomic(opts.out, text)
    } else {
      process.stdout.write(text)
    }
    return EXIT.ok
  } catch (e) {
    process.stderr.write(`proposal-import: ${e instanceof Error ? e.message : String(e)}\n`)
    return e !== null && typeof e === 'object' && e.usage === true ? EXIT.usage : EXIT.fail
  }
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = run(process.argv.slice(2))
