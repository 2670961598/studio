#!/usr/bin/env node
/**
 * proposal-capture.mjs —— L0 提案机读段只读提取/校验（task-220）
 *
 * 规则唯一源 = docs/quality/proposal-format.md（冲突以文档为准，停手改文档）。
 *   - 只读扫描 <companyDir> 下 .AIWS 的 tickets/<票>/att<N>/deliverables/plan.md（或 --report 指定单文件）；
 *   - 解析「今日提案」段的 PROP-YYYYMMDD-NN 条目；补 source_role/risk_level，priority 保留 P0–P3；
 *   - 缺/坏 acceptance_criteria → status=pending-info（不丢弃）；坏块/坏文件/公司目录外报告 → skipped 留痕；
 *   - 输出冻结字段 JSONL 到 stdout；--json 输出汇总（found/parsed/pending/skipped）；--out 才原子写指定文件；
 *   - 确定性：报告按相对路径排序、条目按文件序、固定键序；不含时间戳/宿主绝对路径；
 *   - 不做：不建单/不改单/不写源/不碰平台台账/schema/事件词。
 *
 * 用法：
 *   node scripts/ops/proposal-capture.mjs [--root <companyDir>] [--report <plan.md>]...
 *        [--since-days N] [--out <file>] [--json]
 * 退出码：0=成功（含跳过坏输入）；1=运行失败；2=用法错误。
 * 自测：node --test scripts/ops/proposal-capture.test.mjs
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const MAX_REPORT_BYTES = 2 * 1024 * 1024
const EXIT = { ok: 0, fail: 1, usage: 2 }
const PROP_ID_RE = /^PROP-\d{8}-\d{2,}$/
const PROP_TOKEN_RE = /\b(PROP-[A-Za-z0-9-]+)\b/
const USAGE = `用法：node scripts/ops/proposal-capture.mjs [--root <companyDir>] [--report <plan.md>]... [--since-days N] [--out <file>] [--json]
  --root <dir>      公司目录（含 .AIWS；也接受 .AIWS 本身）；缺省 $AIWS_DIR 或当前目录
  --report <file>   指定单个 plan.md（可多次；给定时不扫目录）
  --since-days N    可选：仅取 mtime 在最近 N 个自然日内的报告（≥1 的整数）；缺省全部
  --out <file>      可选：原子写 JSONL 到指定文件；缺省只读、不写任何文件
  --json            stdout 输出汇总 JSON（found/parsed/pending/skipped 及明细）而非 JSONL
  --help, -h        显示本说明
退出码：0=成功（坏输入跳过并留痕）；1=运行失败；2=用法错误。`
const utf8 = new TextDecoder('utf-8', { fatal: true })

const squash = (s) => s.replace(/\s+/gu, ' ').trim()
const stripMd = (s) => s.replace(/\*\*|__/g, '')
const pad2 = (n) => String(n).padStart(2, '0')
const fmtDate = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` }
const relPosix = (from, to) => path.relative(from, to).split(path.sep).join('/')
const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
const usageError = (msg) => Object.assign(new Error(msg), { usage: true })
const usageOut = (msg) => Object.assign(new Error(msg), { help: true })

/** 机读键归一：NFKC + 小写 + 去空白/标点/符号（docs §4）。 */
export const normalizeKeyPart = (s) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

/** 冻结去重键：sha256(company | normalized(source_report) | proposal_id | normalized(title))。 */
export function dedupeKey(company, sourceReport, proposalId, title) {
  return createHash('sha256')
    .update([company, normalizeKeyPart(sourceReport), proposalId, normalizeKeyPart(title)].join('|'))
    .digest('hex')
}

// ───────────── 纯函数：机读段解析 ─────────────
function fenceCloseRe(marker, len) { return new RegExp(`^\\s*${marker}{${len},}\\s*$`) }

function bracketDelta(s) {
  let d = 0, str = false, esc = false
  for (const ch of s) {
    if (str) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') str = false; continue }
    if (ch === '"') { str = true; continue }
    if (ch === '{' || ch === '[') d++
    else if (ch === '}' || ch === ']') d--
  }
  return d
}

function matchJsonAt(text, start) {
  let i = start
  while (i < text.length && /\s/.test(text[i])) i++
  const open = text[i]
  if (open !== '{' && open !== '[') return null
  const close = open === '{' ? '}' : ']'
  let depth = 0, str = false, esc = false
  for (let j = i; j < text.length; j++) {
    const ch = text[j]
    if (str) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') str = false; continue }
    if (ch === '"') { str = true; continue }
    if (ch === open) depth++
    else if (ch === close) { depth--; if (depth === 0) return text.slice(i, j + 1) }
  }
  return null
}

/** 拆出候选块：既有「今日提案」段的列表/编号/表格行 + 新段 `### PROP-YYYYMMDD-NN` 标题块。 */
function splitBlocks(text) {
  const lines = text.split(/\r?\n/)
  const blocks = []
  let inSection = false, sectionLevel = 0, baseDate = null, fence = null, cur = null, ncur = null
  const flush = () => { if (cur) { blocks.push(cur); cur = null } }
  const flushNew = () => { if (ncur) { blocks.push(ncur); ncur = null } }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i], t = raw.trim()
    if (fence) {
      if (ncur) ncur.lines.push(raw)
      else if (cur) cur.lines.push(raw)
      if (fenceCloseRe(fence.marker, fence.len).test(raw)) fence = null
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(raw)
    if (h) {
      const lvl = h[1].length
      if (ncur) {
        if (lvl <= 3) flushNew()
        else { ncur.lines.push(raw); continue }
      }
      flush()
      if (/今日提案/.test(h[2])) { inSection = true; sectionLevel = lvl; baseDate = /PROP-(\d{8})/.exec(h[2])?.[1] ?? null }
      else if (inSection && lvl <= sectionLevel) inSection = false
      if (lvl === 3 && /^PROP-\d{8}-\d{2,}(?![A-Za-z0-9-])/.test(h[2])) {
        ncur = { kind: 'new', lines: [raw], startLine: i + 1, heading: h[2], baseDate }
      }
      continue
    }
    const f = /^\s*(```+|~~~+)\s*([^\s`]*)/.exec(raw)
    if (ncur) {
      ncur.lines.push(raw)
      if (f) fence = { marker: f[1][0], len: f[1].length }
      continue
    }
    if (!inSection) continue
    if (f) {
      if (!cur) cur = { kind: 'old', lines: [], startLine: i + 1, baseDate }
      cur.lines.push(raw)
      fence = { marker: f[1][0], len: f[1].length }
      continue
    }
    if (!t) { flush(); continue }
    const list = /^(?:[-*+]|\d+[.)、])\s+(.*)$/.exec(raw)
    const tableRow = t.startsWith('|') && /\bPROP-\d{8}-\d{2,}\b/.test(t)
    if (list || tableRow) { flush(); cur = { kind: 'old', lines: [raw], startLine: i + 1, baseDate }; continue }
    if (cur) cur.lines.push(raw)
  }
  flushNew()
  flush()
  blocks.sort((a, b) => a.startLine - b.startLine)
  return blocks
}

/** 从块首解析提案 ID（全量 PROP-YYYYMMDD-NN 优先；历史段头 PROP-YYYYMMDD + 条目 NN 兼容）。 */
function resolveId(block) {
  const first = block.lines[0]?.trim() ?? ''
  if (first.startsWith('|')) {
    const cells = first.replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim())
    const ci = cells.findIndex((c) => PROP_TOKEN_RE.test(c))
    if (ci < 0) return { missing: true }
    const tok = PROP_TOKEN_RE.exec(cells[ci])[1]
    if (!PROP_ID_RE.test(tok)) return { invalid: tok }
    return { id: tok, tableCells: cells, cellIndex: ci }
  }
  const all = block.lines.join('\n')
  const m = PROP_TOKEN_RE.exec(all)
  if (m) {
    if (!PROP_ID_RE.test(m[1])) return { invalid: m[1] }
    return { id: m[1], usedBase: false }
  }
  if (block.baseDate) {
    const cleaned = first.replace(/^(?:[-*+]|\d+[.)、])\s+/, '').replace(/^[\s*_`]+/, '')
    const nm = /^(\d{1,2})(?!\d)/.exec(cleaned)
    if (nm) {
      if (!/^\d{2}$/.test(nm[1])) return { invalid: `PROP-${block.baseDate}-${nm[1]}` }
      return { id: `PROP-${block.baseDate}-${nm[1]}`, usedBase: true }
    }
  }
  return { missing: true }
}

function acceptanceCandidates(text) {
  const out = []
  const lines = text.split('\n')
  let fence = null, buf = [], info = ''
  for (const l of lines) {
    if (fence) {
      if (fenceCloseRe(fence.marker, fence.len).test(l)) {
        const body = buf.join('\n').trim()
        const inf = info.toLowerCase()
        if (inf === 'acceptance' || inf === 'proposal-acceptance') out.push(body)
        else if (inf === 'json' && /acceptance_criteria|"criteria"/.test(body)) out.push(body)
        fence = null; buf = []; info = ''
      } else buf.push(l)
      continue
    }
    const m = /^\s*(```+|~~~+)\s*([^\s`]*)/.exec(l)
    if (m) { fence = { marker: m[1][0], len: m[1].length }; buf = []; info = m[2] || '' }
  }
  for (const m of text.matchAll(/<!--\s*acceptance\s*:\s*([\s\S]*?)-->/gi)) out.push(m[1].trim())
  for (const m of text.matchAll(/(?:^|\n)\s*(?:[-*+]\s+)?`?acceptance_criteria`?\s*[:：]\s*/gi)) {
    const raw = matchJsonAt(text, m.index + m[0].length)
    if (raw) out.push(raw)
  }
  return out
}

function validateCriteria(raw) {
  let arr
  try {
    const obj = JSON.parse(raw)
    arr = Array.isArray(obj) ? obj : (obj?.criteria ?? obj?.acceptance_criteria ?? null)
  } catch { return { ok: false, reason: 'invalid-acceptance-json' } }
  if (!Array.isArray(arr) || arr.length === 0) return { ok: false, reason: 'missing-acceptance-criteria' }
  const out = []
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: 'invalid-acceptance-item' }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const check = typeof item.check === 'string' ? item.check.trim() : ''
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
    if (!id || !check || !evidence) return { ok: false, reason: 'invalid-acceptance-item' }
    out.push({ id, check, evidence })
  }
  return { ok: true, criteria: out }
}

function evaluateAcceptance(text) {
  const cands = acceptanceCandidates(text)
  if (!cands.length) return { ok: false, reason: 'missing-acceptance-criteria', criteria: [] }
  let last = 'invalid-acceptance-json'
  for (const raw of cands) {
    const r = validateCriteria(raw)
    if (r.ok) return { ok: true, criteria: r.criteria }
    last = r.reason
  }
  return { ok: false, reason: last, criteria: [] }
}

/** 去除正文中的结构化验收段（避免污染 background/expected）。 */
function stripAcceptance(text) {
  const lines = text.split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    const fm = /^\s*(```+|~~~+)\s*([^\s`]*)/.exec(l)
    if (fm) {
      const marker = fm[1][0], len = fm[1].length, info = (fm[2] || '').toLowerCase()
      let j = i + 1
      const closeRe = fenceCloseRe(marker, len)
      while (j < lines.length && !closeRe.test(lines[j])) j++
      const inner = lines.slice(i + 1, j).join('\n')
      const remove = info === 'acceptance' || info === 'proposal-acceptance' || (info === 'json' && /acceptance_criteria|"criteria"/.test(inner))
      if (!remove) out.push(...lines.slice(i, Math.min(j + 1, lines.length)))
      i = j + 1
      continue
    }
    if (/^\s*<!--\s*acceptance\s*:/i.test(l)) {
      let j = i
      while (j < lines.length && !lines[j].includes('-->')) j++
      i = j + 1
      continue
    }
    if (/^\s*(?:[-*+]\s+)?`?acceptance_criteria`?\s*[:：]/i.test(l)) {
      let bal = bracketDelta(l), j = i + 1
      while (bal > 0 && j < lines.length) { bal += bracketDelta(lines[j]); j++ }
      i = j
      continue
    }
    out.push(l); i++
  }
  return out.join('\n')
}

const ROLE_RE = /^(PLN|INT|ENG|ARCH|QA|OPS|PR|RV)(?:[-_]\d+)?$/i

/** 来源角色：按 source_report 路径段首个已知角色目录推导；未知 → unknown（docs §2）。 */
export function sourceRoleOf(sourceReport) {
  for (const seg of String(sourceReport ?? '').split('/')) {
    const m = ROLE_RE.exec(seg.trim())
    if (m) return m[1].toUpperCase()
  }
  return 'unknown'
}

function priorityOf(head, fullText) {
  const label = /(?:优先级|priority)\s*[:：]\s*P([0-3])/i.exec(fullText)
  if (label) return `P${label[1]}`
  const paren = /[（(\[【]\s*P([0-3])\s*[）)\]】]/i.exec(head)
  if (paren) return `P${paren[1]}`
  return 'P2' // 冻结默认；显式 P0–P3 均保留（见 docs §3）
}

const HIGH_RISK_RE = /契约|权限|凭据|凭证|密钥|合同|部署|发布|上线|预算|\bcontract\b|\bpermission\b|\bcredential\b|\bsecret\b|\bdeploy\b|\brelease\b|\bbudget\b/i

/** 风险等级：显式 high/关键词命中→high；否则显式 medium/low；否则 P0/P1→high、P2→medium、P3→low；缺省 medium（docs §3）。 */
function riskLevelOf(fullText, priority) {
  const en = /risk_level\s*[:：]\s*(low|medium|high)/i.exec(fullText)
  const zh = /风险(?:等级)?\s*[:：]\s*(低|中|高)/.exec(fullText)
  const explicit = en ? en[1].toLowerCase() : (zh ? ({ 低: 'low', 中: 'medium', 高: 'high' })[zh[1]] : null)
  if (explicit === 'high' || HIGH_RISK_RE.test(fullText)) return 'high'
  if (explicit) return explicit
  if (priority === 'P0' || priority === 'P1') return 'high'
  if (priority === 'P3') return 'low'
  return 'medium'
}

function cleanTitle(head, usedBase) {
  let s = stripMd(head).trim()
  s = s.replace(/\bPROP-[A-Za-z0-9-]+\b\s*/, '')
  if (usedBase) s = s.replace(/^\d{1,2}\s*/, '')
  s = s.replace(/^[\s：:，,、-]+/, '')
  s = s.replace(/^[（(\[【]\s*P[0-3][^）)\]】]*[）)\]】]\s*/i, '')
  return squash(s).replace(/^[：:，,、-]+/, '').trim()
}

function parseBlock(block) {
  const idInfo = resolveId(block)
  if (idInfo.missing) return { ok: false, reason: 'missing-proposal-id' }
  if (idInfo.invalid) return { ok: false, reason: 'invalid-proposal-id' }
  const fullText = block.lines.join('\n')
  const ev = evaluateAcceptance(fullText)
  let title, bodyRaw, head
  if (idInfo.tableCells) {
    const cells = idInfo.tableCells, ci = idInfo.cellIndex
    const idCellRest = cells[ci].replace(/\bPROP-[A-Za-z0-9-]+\b/, '').trim()
    let ti = ci
    let titleRaw = idCellRest
    if (!titleRaw && cells[ci + 1] !== undefined) { ti = ci + 1; titleRaw = cells[ti] }
    head = titleRaw
    title = cleanTitle(head, false)
    const bodyCells = cells.filter((_, i) => i !== ci && i !== ti)
    bodyRaw = bodyCells.length ? squash(bodyCells.join('；')) : ''
  } else {
    const firstNoMarker = block.lines[0].trim().replace(/^(?:[-*+]|\d+[.)、])\s+/, '')
    const colon = firstNoMarker.search(/[：:]/)
    if (colon >= 0) {
      head = firstNoMarker.slice(0, colon)
      bodyRaw = [firstNoMarker.slice(colon + 1), ...block.lines.slice(1)].join('\n')
    } else {
      head = firstNoMarker
      bodyRaw = block.lines.slice(1).join('\n')
    }
    title = cleanTitle(head, Boolean(idInfo.usedBase))
  }
  if (!title) return { ok: false, reason: 'missing-title' }
  const priority = priorityOf(head, fullText)
  const risk_level = riskLevelOf(fullText, priority)
  const body = squash(stripAcceptance(bodyRaw))
  const idx = body.search(/建议\s*[：:]?/)
  let background, expected
  if (idx >= 0) {
    background = body.slice(0, idx).trim()
    expected = body.slice(idx).replace(/^建议\s*[：:]?\s*/, '').trim()
    if (!expected) expected = body.slice(idx).trim()
  } else {
    background = body // 无「建议」标记时两字段同取正文，不丢信息（docs §3）
    expected = body
  }
  return {
    ok: true,
    entry: {
      line: block.startLine,
      proposal_id: idInfo.id,
      title,
      background,
      expected,
      acceptance_criteria: ev.ok ? ev.criteria : [],
      priority,
      risk_level,
      status: ev.ok ? 'collected' : 'pending-info',
      pendingReason: ev.ok ? null : ev.reason,
    },
  }
}

const NEW_FIELD_RE = /^\s*(?:[-*+]\s+|\d+[.)、]\s+)?(background|背景|问题|现状|expected|期望|一句话|acceptance_criteria|验收标准|acceptance|priority|优先级|risk_level|风险等级)\s*[:：=]\s*(.*)$/iu
const NEW_FIELD_ANY_BULLET_RE = /^\s*(?:[-*+]\s+|\d+[.)、]\s+)[\p{Script=Han}A-Za-z_][\p{Script=Han}A-Za-z0-9_ ]{0,20}\s*[:：=]/u
const NEW_FIELD_ALIAS = {
  background: 'background', 背景: 'background', 问题: 'background', 现状: 'background',
  expected: 'expected', 期望: 'expected', 一句话: 'expected',
  acceptance_criteria: null, 验收标准: null, acceptance: null,
  priority: null, 优先级: null, risk_level: null, 风险等级: null,
}

function extractNewFields(lines) {
  const map = { background: [], expected: [] }
  let cur = null
  for (const line of lines) {
    const m = NEW_FIELD_RE.exec(line)
    if (m) {
      const key = NEW_FIELD_ALIAS[m[1].toLowerCase()] ?? NEW_FIELD_ALIAS[m[1]] ?? null
      cur = key
      if (key) map[key].push(m[2])
      continue
    }
    if (NEW_FIELD_ANY_BULLET_RE.test(line)) { cur = null; continue }
    if (cur) map[cur].push(line)
  }
  const background = squash(map.background.join('\n'))
  const expected = squash(map.expected.join('\n'))
  // 仅给「一句话」无显式背景时，background 同取 expected（与旧格式无「建议」标记时同正文口径一致，不丢信息）
  if (!background && expected) return { background: expected, expected }
  if (!expected && background) return { background, expected: background }
  return { background, expected }
}

function newPriorityOf(heading, fullText) {
  const paren = /[（(\[【]\s*P([0-3])\s*[）)\]】]/i.exec(heading)
  if (paren) return `P${paren[1]}`
  const label = /(?:优先级|priority)\s*[:：=]\s*P([0-3])/i.exec(fullText)
  if (label) return `P${label[1]}`
  return 'P2'
}

/** 新段 risk_level：显式 `risk_level=low|medium|high` / `- risk_level：`（或风险等级）；缺省 medium。 */
function newRiskLevelOf(fullText) {
  const m = /(?:risk_level|风险等级)\s*[:：=]\s*(low|medium|high|低|中|高)/i.exec(fullText)
  if (!m) return 'medium'
  const v = m[1].toLowerCase()
  return ({ 低: 'low', 中: 'medium', 高: 'high' })[v] ?? v
}

/** 解析新段 `### PROP-YYYYMMDD-NN（P1）标题` + `- background：`/`- expected：`/`- acceptance_criteria：`。 */
function parseNewBlock(block) {
  const idMatch = /^(PROP-\d{8}-\d{2,})(?![A-Za-z0-9-])/.exec(block.heading ?? '')
  if (!idMatch) return { ok: false, reason: 'missing-proposal-id' }
  const title = cleanTitle(block.heading, false)
  if (!title) return { ok: false, reason: 'missing-title' }
  const fullText = block.lines.join('\n')
  const ev = evaluateAcceptance(fullText)
  const bodyLines = stripAcceptance(block.lines.slice(1).join('\n')).split('\n')
  const { background, expected } = extractNewFields(bodyLines)
  const priority = newPriorityOf(block.heading, fullText)
  const risk_level = newRiskLevelOf(fullText)
  const pendingReason = ev.ok ? null : (ev.reason === 'missing-acceptance-criteria' ? 'prose-acceptance-criteria' : ev.reason)
  return {
    ok: true,
    entry: {
      line: block.startLine,
      proposal_id: idMatch[1],
      title,
      background,
      expected,
      acceptance_criteria: ev.ok ? ev.criteria : [],
      priority,
      risk_level,
      status: ev.ok ? 'collected' : 'pending-info',
      pendingReason,
    },
  }
}

/** 解析单份 plan.md 文本 → { blocks, entries, skipped }（纯函数；不做跨文件去重）。 */
export function parseReportText(text, sourceReport = '') {
  const blocks = splitBlocks(text)
  const source_role = sourceRoleOf(sourceReport)
  const entries = [], skipped = []
  const parsed = blocks.map((b) => ({ b, kind: b.kind === 'new' ? 'new' : 'old', r: b.kind === 'new' ? parseNewBlock(b) : parseBlock(b) }))
  const oldIds = new Set()
  for (const p of parsed) if (p.kind === 'old' && p.r.ok) oldIds.add(p.r.entry.proposal_id)
  const seenNew = new Set()
  for (const p of parsed) {
    if (!p.r.ok) { skipped.push({ line: p.b.startLine, reason: p.r.reason }); continue }
    if (p.kind === 'new') {
      const id = p.r.entry.proposal_id
      if (oldIds.has(id) || seenNew.has(id)) {
        skipped.push({ line: p.b.startLine, reason: 'duplicate-proposal-id' })
        continue
      }
      seenNew.add(id)
    }
    entries.push({ ...p.r.entry, source_role })
  }
  return { found: blocks.length, entries, skipped }
}

// ───────────── 文件发现与读取 ─────────────
function resolveRoot(rootArg) {
  const abs = path.resolve(rootArg)
  let st
  try { st = statSync(abs) } catch { throw usageError(`--root 不存在：${path.basename(abs)}`) }
  if (!st.isDirectory()) throw usageError(`--root 不是目录：${path.basename(abs)}`)
  if (path.basename(abs) === '.AIWS') return { companyRoot: path.dirname(abs), aiws: abs }
  const aiws = path.join(abs, '.AIWS')
  if (!isDir(aiws)) throw usageError(`--root 下没有 .AIWS：${path.basename(abs)}`)
  return { companyRoot: abs, aiws }
}

function findPlanFiles(aiws) {
  const out = []
  const listDirs = (dir) => {
    try { return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return [] }
  }
  const walk = (dir, depth) => {
    for (const d of listDirs(dir)) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue
      if (d.name === 'tickets') {
        const ticketsDir = path.join(dir, d.name)
        for (const t of listDirs(ticketsDir)) {
          if (!t.isDirectory() || t.name.startsWith('.')) continue
          const ticketDir = path.join(ticketsDir, t.name)
          for (const a of listDirs(ticketDir)) {
            if (!a.isDirectory() || !/^att/.test(a.name)) continue
            const file = path.join(ticketDir, a.name, 'deliverables', 'plan.md')
            try { if (statSync(file).isFile()) out.push(file) } catch { /* 无 plan.md */ }
          }
        }
        continue
      }
      if (depth < 8) walk(path.join(dir, d.name), depth + 1)
    }
  }
  walk(aiws, 1)
  return [...new Set(out)]
}

function deriveRootFromReport(file) {
  let dir = path.dirname(path.resolve(file))
  for (;;) {
    if (path.basename(dir) === '.AIWS') return path.dirname(dir)
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** 原子写：同目录临时文件（独占创建）→ fsync → rename；失败清理临时文件。 */
export function writeFileAtomic(file, content) {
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

function parseArgs(argv) {
  const o = { root: null, rootGiven: false, reports: [], sinceDays: null, out: null, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const need = () => { if (i + 1 >= argv.length) throw usageError(`${a} 缺少参数`); return argv[++i] }
    if (a === '--root') { o.root = path.resolve(need()); o.rootGiven = true }
    else if (a === '--report') o.reports.push(path.resolve(need()))
    else if (a === '--since-days') {
      const v = Number(need())
      if (!Number.isInteger(v) || v < 1) throw usageError('--since-days 须为 ≥1 的整数')
      o.sinceDays = v
    } else if (a === '--out') o.out = path.resolve(need())
    else if (a === '--json') o.json = true
    else if (a === '--help' || a === '-h') throw usageOut('help')
    else throw usageError(`未知参数：${a}`)
  }
  if (!o.rootGiven) {
    if (o.reports.length) o.root = deriveRootFromReport(o.reports[0]) ?? path.resolve(process.env.AIWS_DIR ?? process.cwd())
    else o.root = path.resolve(process.env.AIWS_DIR ?? process.cwd())
  }
  return o
}

const cutoffOf = (sinceDays, now = Date.now()) => {
  const d = new Date(now); d.setHours(0, 0, 0, 0)
  return d.getTime() - (sinceDays - 1) * 86400000
}

// ───────────── 主流程 ─────────────
export function run(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts
  try { opts = parseArgs(argv) } catch (e) {
    if (e.help) { io.stdout.write(`${USAGE}\n`); return EXIT.ok }
    if (!e.usage) throw e
    io.stderr.write(`${e.message}\n${USAGE}\n`)
    return EXIT.usage
  }
  try {
    const { companyRoot, aiws } = resolveRoot(opts.root)
    const company = path.basename(companyRoot)
    const cutoff = opts.sinceDays ? cutoffOf(opts.sinceDays) : null
    const skippedDetails = []
    const reports = []
    const rawFiles = opts.reports.length ? [...new Set(opts.reports)] : findPlanFiles(aiws)
    const candidates = []
    for (const abs of rawFiles) {
      const rel = relPosix(companyRoot, abs)
      if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
        skippedDetails.push({ file: '（公司目录外）', line: 0, reason: '报告不在公司目录内' })
        continue
      }
      candidates.push({ abs, rel })
    }
    candidates.sort((a, b) => a.rel.localeCompare(b.rel))
    for (const c of candidates) {
      let st
      try { st = statSync(c.abs) } catch { skippedDetails.push({ file: c.rel, line: 0, reason: '文件不存在或不可读' }); continue }
      if (!st.isFile()) { skippedDetails.push({ file: c.rel, line: 0, reason: '不是普通文件' }); continue }
      if (cutoff !== null && st.mtimeMs < cutoff) continue
      if (st.size === 0) { skippedDetails.push({ file: c.rel, line: 0, reason: '空文件' }); continue }
      if (st.size > MAX_REPORT_BYTES) { skippedDetails.push({ file: c.rel, line: 0, reason: `超过 ${MAX_REPORT_BYTES} 字节` }); continue }
      try {
        const text = utf8.decode(readFileSync(c.abs))
        reports.push({ rel: c.rel, text })
      } catch (e) {
        skippedDetails.push({ file: c.rel, line: 0, reason: e instanceof TypeError ? '非 UTF-8 文本' : (e?.message ?? '读取失败') })
      }
    }
    const records = [], pendingDetails = [], seenKeys = new Set(), seenIds = new Set()
    let found = 0
    for (const rep of reports) {
      const parsed = parseReportText(rep.text, rep.rel)
      found += parsed.found
      for (const s of parsed.skipped) skippedDetails.push({ file: rep.rel, line: s.line, reason: s.reason })
      for (const ent of parsed.entries) {
        const key = dedupeKey(company, rep.rel, ent.proposal_id, ent.title)
        if (seenKeys.has(key)) { skippedDetails.push({ file: rep.rel, line: ent.line, reason: 'duplicate' }); continue }
        if (seenIds.has(ent.proposal_id)) { skippedDetails.push({ file: rep.rel, line: ent.line, reason: 'duplicate-proposal-id' }); continue }
        seenKeys.add(key); seenIds.add(ent.proposal_id)
        records.push({
          proposal_id: ent.proposal_id,
          source_role: ent.source_role,
          title: ent.title,
          background: ent.background,
          expected: ent.expected,
          acceptance_criteria: ent.acceptance_criteria,
          priority: ent.priority,
          risk_level: ent.risk_level,
          source_report: rep.rel,
          dedupe_key: key,
          status: ent.status,
        })
        if (ent.status === 'pending-info') pendingDetails.push({ file: rep.rel, line: ent.line, proposal_id: ent.proposal_id, reason: ent.pendingReason })
      }
    }
    skippedDetails.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.reason.localeCompare(b.reason))
    const jsonl = records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : ''
    if (opts.out) writeFileAtomic(opts.out, jsonl)
    const summary = {
      found,
      parsed: records.length,
      pending: records.filter((r) => r.status === 'pending-info').length,
      skipped: skippedDetails.length,
      reports: reports.map((r) => r.rel),
      skipped_details: skippedDetails,
      pending_details: pendingDetails,
    }
    if (opts.json) io.stdout.write(`${JSON.stringify(summary)}\n`)
    else {
      io.stdout.write(jsonl)
      for (const s of skippedDetails) io.stderr.write(`跳过：${s.file}${s.line ? `:${s.line}` : ''}（${s.reason}）\n`)
    }
    return EXIT.ok
  } catch (e) {
    io.stderr.write(`proposal-capture：${e.usage ? `${e.message}\n${USAGE}` : `失败：${e.message}`}\n`)
    return e.usage ? EXIT.usage : EXIT.fail
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = run(process.argv.slice(2))
