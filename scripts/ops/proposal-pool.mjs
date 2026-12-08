#!/usr/bin/env node
/**
 * proposal-pool.mjs —— 提案池 v0：从 PLN/INT 报告 plan.md 自动提取候选提案，去重合并到提案池
 *
 * 规则唯一源 = docs/quality/proposal-pool.md（冲突以文档为准，停手改文档）。要点：
 *   - 只读报告：扫描 <root>/.AIWS/…/tickets/<票>/att1/deliverables/plan.md（最近 N 天，按 mtime）；
 *   - 提取：块首带 `P-<n>` 的列表项/段落 = 提案（入池）；仅含「提案/候选」的无编号行 = 线索（只计数）；
 *   - 合并：池文件既有行与手工段落**一字不改**，只在主表末尾追加新行；文末扫描块每次整体重写；
 *   - 原子写：同目录临时文件 + rename；任何失败不留半份文件。
 *
 * 用法：
 *   node scripts/ops/proposal-pool.mjs [--root <dir>]... [--since-days N] [--roles PLN,INT|*]
 *        [--out <file>] [--dry-run] [--json]
 * 退出码：0=成功（含 dry-run）；1=运行失败（池文件不可读/写入失败）；2=用法错误。
 * 自测：node --test scripts/ops/proposal-pool.test.mjs
 */
import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const MAX_DEPTH = 4 // <.AIWS>/*/*/tickets（规范 glob，2 层）… <.AIWS>/*/*/*/*/tickets（实际 departments/<部门>/<岗>，3 层）
const MAX_REPORT_BYTES = 2 * 1024 * 1024
const HEAD_WINDOW = 16 // P-<n> 须出现在块首 16 字符内（排除「见 §6-提案 P-3」类回指）
const TITLE_MAX = 72
const EXCERPT_MAX = 240
const MATCH_OVERLAP = 0.6 // 同角色同编号：标题二元组重叠系数 ≥ 0.6 视为同一提案
const NEW_STATUS = '待分诊'
const POOL_HEADER = ['ID', '标题', '来源', '建议归属', '建议优先级', '状态']
const SCAN_BEGIN = '<!-- proposal-pool:scan begin -->'
const SCAN_END = '<!-- proposal-pool:scan end -->'
const EXIT = { ok: 0, fail: 1, usage: 2 }
const USAGE = `用法：node scripts/ops/proposal-pool.mjs [--root <dir>]... [--since-days N] [--roles PLN,INT|*] [--out <file>] [--dry-run] [--json]
  --root <dir>     报告根（可多次）：.AIWS 本身 / 含 .AIWS 的公司目录 / 含 <slug>/.AIWS 的工作根；缺省 $AIWS_DIR 或当前目录
  --since-days N   报告 mtime 窗口（≥1 的整数，按本地自然日计，N=1 即今天）；缺省 7
  --roles <list>   岗位前缀过滤（岗目录名前缀，如 PLN-1→PLN）；缺省 PLN,INT；* 为全部
  --out <file>     池文件；缺省 docs/sentinel-logs/提案池-<今日>.md
  --dry-run        只计算不写入
  --json           机器可读输出（stdout 仅此一份 JSON）
退出码：0=成功（含 dry-run）；1=运行失败；2=用法错误。`
const FRESH = `# 候选提案池（{date}）

> 自动生成：scripts/ops/proposal-pool.mjs（v0）。表格行一经写入即为**人工状态**——脚本只追加新行，不改已有行与手工段落。
> 来源：PLN/INT 报告 plan.md 提案段（只读）。规则见 docs/quality/proposal-pool.md。

{table}

## 建议本次拍板

（手工填写；脚本不改本节）

## 后续（若拍板）

（手工填写；脚本不改本节）
`
const utf8 = new TextDecoder('utf-8', { fatal: true })

const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
const statSafe = (p) => { try { statSync(p); return true } catch { return false } }
const readdirSafe = (dir, dirents = false) => { try { return readdirSync(dir, dirents ? { withFileTypes: true } : []) } catch { return [] } }
const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l)
const stripBold = (s) => s.replace(/\*\*|__/g, '')
const squash = (s) => s.replace(/\s+/g, ' ').trim()
const esc = (s) => s.replace(/\|/g, '\\|')
const clip = (s, max) => { const t = squash(s); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t }
const pad2 = (n) => String(n).padStart(2, '0')
const fmtDate = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` }
const fmtTime = (ms) => { const d = new Date(ms); return `${fmtDate(ms)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` }
const cellsOf = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim())
const usageError = (msg) => Object.assign(new Error(msg), { usage: true })

// ───────────── 纯函数：提取 ─────────────
const titleOf = (rest) => stripBold(rest)
  .replace(/^\s*(?:(?:提案候选|提案|候选)\s*)?(?:[（(][^）)]*[）)]\s*)?(?:(?:提案候选|提案|候选)\s*)?[：:]?\s*/, '')
  .split(/。|；|;|——|〔/)[0].trim()
const sectionLabel = (stack) => {
  for (let i = stack.length - 1; i >= 0; i--) {
    const m = stack[i] && /^(§\d+|[一二三四五六七八九十]+、|\d+(?:\.\d+)*\.?)/.exec(stack[i])
    if (m) return m[1]
  }
  const top = stack.filter(Boolean).pop()
  return top ? clip(top, 16) : ''
}

/** 单份报告 → { items, clues }。items=块首带 P-<n> 的提案（标题/摘录/所在节）；clues=含「提案/候选」但无编号的线索。 */
export function extractItems(text) {
  const items = [], clues = [], stack = []
  let block = null, inFence = false
  const flush = () => {
    if (!block) return
    const body = squash(block.join(' '))
    const head = stripBold(block[0]).trim()
    const m = /(?<![A-Za-z0-9-])P-(\d+)/.exec(head)
    if (m && m.index < HEAD_WINDOW) {
      items.push({ n: Number(m[1]), title: clip(titleOf(head.slice(m.index + m[0].length)), TITLE_MAX) || clip(body, TITLE_MAX), excerpt: clip(body, EXCERPT_MAX), section: sectionLabel(stack) })
    } else if (/提案|候选/.test(body)) clues.push({ text: clip(body, EXCERPT_MAX), section: sectionLabel(stack) })
    block = null
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; flush(); continue }
    if (inFence) continue
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    const bold = /^\s*\*\*([^*]+)\*\*[：:]?\s*$/.exec(line) // 整行加粗 = 伪标题
    if (h || bold) {
      flush()
      if (h) { stack.length = h[1].length - 1; stack[h[1].length - 1] = h[2].trim() } else stack.push(bold[1].trim())
      continue
    }
    if (!line.trim() || isTableRow(line) || /^\s*([-*_]\s*){3,}$/.test(line)) { flush(); continue }
    const b = /^\s*(?:[-*+]|\d+[.、)])\s+(.*)$/.exec(line)
    if (b) { flush(); block = [b[1]]; continue }
    if (block) block.push(line.trim()); else block = [line.trim()] // 续行并入当前块
  }
  flush()
  return { items, clues }
}

// ───────────── 纯函数：判重 ─────────────
const fold = (s) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
const bigrams = (s) => { const r = new Set(); for (let i = 0; i + 1 < s.length; i++) r.add(s.slice(i, i + 2)); return r }
/** 重叠系数 |A∩B| / min(|A|,|B|)（字符二元组）：允许一方是另一方的扩写——人工标题通常比原文摘录更细。 */
export function overlap(a, b) {
  const A = bigrams(fold(a)), B = bigrams(fold(b))
  if (A.size < 4 || B.size < 4) return fold(a) === fold(b) ? 1 : 0
  let common = 0
  for (const g of A) if (B.has(g)) common++
  return common / Math.min(A.size, B.size)
}

// ───────────── 纯函数：池解析与合并 ─────────────
/** 解析既有池：主表（首个表头首列为 ID 的表）各行 + 扫描块内登记的指纹。其余行一概不解释（原样保留）。 */
export function parsePool(text) {
  const rows = [], fingerprints = new Map()
  let header = null, rowEnd = -1, closed = false, inScan = false
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (l.trim() === SCAN_BEGIN) { inScan = true; continue }
    if (l.trim() === SCAN_END) { inScan = false; continue }
    if (inScan) {
      const m = /^-\s+(\S+)\s+⇐\s+(.+)$/.exec(l)
      if (m) for (const k of m[2].split(/,\s*/)) fingerprints.set(k.trim(), m[1])
    } else if (isTableRow(l) && !closed) {
      const cells = cellsOf(l)
      if (!header) { if (cells[0] === 'ID') { header = cells; rowEnd = i + 2 } }
      else if (!/^[-:| ]+$/.test(l)) { rows.push({ id: stripBold(cells[0]), title: cells[1] ?? '', cells }); rowEnd = i + 1 }
    } else if (header) closed = true
  }
  return { lines, header, rowEnd, rows, fingerprints }
}

const rowCells = (header, it) => {
  const at = (name, dflt) => { const i = header.indexOf(name); return i < 0 ? dflt : i }
  const cells = header.map(() => '—')
  const put = (i, v) => { if (i >= 0 && i < cells.length) cells[i] = v }
  put(0, it.id)
  put(at('标题', 1), esc(it.title))
  put(at('来源', 2), esc(`${[it.section, `P-${it.n}`].filter(Boolean).join(' ')}（${it.ticket}，${it.time}）`))
  put(at('状态', header.length - 1), NEW_STATUS)
  return cells
}

function render(pool, poolText, newItems, keyed, meta) {
  let text = poolText || FRESH.replace('{date}', meta.today)
  const header = pool.header ?? POOL_HEADER
  const table = `| ${header.join(' | ')} |\n|${header.map(() => '---').join('|')}|\n${newItems.map((it) => `| ${rowCells(header, it).join(' | ')} |`).join('\n')}`
  if (pool.header) { // 既有主表：新行插到最后一条表行之后，其余逐字节不动
    if (newItems.length) { const lines = text.split('\n'); lines.splice(pool.rowEnd, 0, ...table.split('\n').slice(2)); text = lines.join('\n') }
  } else if (text.includes('{table}')) text = text.replace('{table}', table)
  else if (newItems.length) text = `${text}${text.endsWith('\n') ? '' : '\n'}\n${table}\n` // 无主表的旧文件：表追加到文末
  const L = [SCAN_BEGIN, '## 扫描明细（自动生成，勿手改；脚本每次整体重写本块）', '',
    `- 窗口：--since-days ${meta.sinceDays}（报告 mtime ≥ ${fmtDate(meta.cutoff)}）；报告 ${meta.found} 份；提案 ${meta.items.length} 条；线索 ${meta.clues} 条（未编号，不下池）；坏文件 ${meta.skipped.length} 份。`]
  for (const s of meta.skipped) L.push(`  - 坏文件已跳过：${s.file}（${s.reason}）`)
  L.push('- 指纹（池 ID ⇐ 报告票#编号；跨报告判重依据，只增不减）')
  for (const e of keyed) L.push(`  - ${e.id} ⇐ ${[...e.keys].sort().join(', ')}`)
  L.push('- 摘录（报告时间升序；时间｜票｜节｜池 ID｜原文）')
  for (const it of meta.items) L.push(`  - ${it.time}｜${it.ticket}｜${it.section}｜${it.id}｜${it.excerpt}`)
  const block = [...L, SCAN_END].join('\n')
  if (text.includes(SCAN_BEGIN)) return text.replace(new RegExp(`${SCAN_BEGIN}[\\s\\S]*?${SCAN_END}`, 'g'), () => block)
  return `${text}${text.endsWith('\n') ? '' : '\n'}\n${block}\n`
}

/**
 * 合并：items（已按报告时间升序）各得 id/isNew；返回新池全文与本次新增 ID 列表。
 * 判重次序：① 指纹（票#编号）命中扫描块登记 → 同一条目；② 同角色同编号且标题重叠 ≥ 阈值 → 同一条目；
 * ③ 否则新条目，ID=角色-P<n>，被占用则加 @票号 后缀。既有行永不被改写或删除。
 */
export function merge(poolText, items, meta) {
  const pool = parsePool(poolText)
  const entries = pool.rows.map((r) => ({ id: r.id, title: r.title, keys: new Set(), fresh: false }))
  const byId = new Map(entries.map((e) => [e.id, e]))
  const byFp = new Map()
  const adopt = (id) => { let e = byId.get(id); if (!e) { e = { id, title: '', keys: new Set(), fresh: false }; byId.set(id, e); entries.push(e) } return e }
  for (const [fp, id] of pool.fingerprints) { const e = adopt(id); e.keys.add(fp); byFp.set(fp, e) }
  for (const it of items) {
    const fp = `${it.ticket}#P-${it.n}`, label = `${it.role}-P${it.n}`
    let e = byFp.get(fp)
    if (!e) {
      let best, score = 0
      for (const c of entries) if (c.id === label || c.id.startsWith(`${label}@`)) { const s = overlap(c.title, it.title); if (s > score) [best, score] = [c, s] }
      if (score >= MATCH_OVERLAP) e = best
    }
    if (!e) {
      let id = label
      for (let k = 0; byId.has(id); k++) id = `${label}@${it.ticket}${k ? `#${k + 1}` : ''}`
      e = { id, title: it.title, keys: new Set(), fresh: true }; byId.set(id, e); entries.push(e)
    }
    e.keys.add(fp); byFp.set(fp, e)
    it.isNew = e.fresh && !e.added; e.added = true
    it.id = e.id
  }
  const newItems = items.filter((it) => it.isNew)
  return { content: render(pool, poolText, newItems, entries.filter((e) => e.keys.size), meta), newIds: newItems.map((it) => it.id) }
}

// ───────────── IO ─────────────
/** --root 三种形态：.AIWS 本身 / 含 .AIWS 的公司目录 / 含 <slug>/.AIWS 的工作根（后两者可同时命中）。 */
function resolveAiwsRoots(roots) {
  const out = []
  for (const r of roots) {
    if (!isDir(r)) throw usageError(`--root 不存在或不是目录：${relPath(r)}`)
    if (path.basename(r) === '.AIWS') out.push(r)
    if (isDir(path.join(r, '.AIWS'))) out.push(path.join(r, '.AIWS'))
    for (const d of readdirSafe(r)) if (isDir(path.join(r, d, '.AIWS'))) out.push(path.join(r, d, '.AIWS'))
  }
  return [...new Set(out.map((p) => path.resolve(p)))].sort()
}

function findTicketsDirs(root) {
  const out = []
  const walk = (dir, depth) => {
    for (const d of readdirSafe(dir, true)) {
      if (!d.isDirectory() || d.name === 'node_modules' || d.name.startsWith('.')) continue
      if (d.name === 'tickets') out.push(path.join(dir, d.name))
      else if (depth < MAX_DEPTH) walk(path.join(dir, d.name), depth + 1)
    }
  }
  walk(root, 1)
  return out.sort()
}

function collectReports(roots, roles, cutoff) {
  const reports = [], skipped = [], seen = new Set()
  for (const root of roots) for (const tickets of findTicketsDirs(root)) {
    const role = /^([A-Za-z]+)-\d+$/.exec(path.basename(path.dirname(tickets)))?.[1].toUpperCase() ?? ''
    if (!roles.includes('*') && !roles.includes(role)) continue
    for (const t of readdirSafe(tickets, true)) {
      if (!t.isDirectory() || t.name.startsWith('.')) continue
      const file = path.join(tickets, t.name, 'att1', 'deliverables', 'plan.md')
      let st; try { st = statSync(file) } catch { continue }
      if (!st.isFile() || st.mtimeMs < cutoff) continue
      const rel = path.relative(root, file)
      if (seen.has(rel)) continue
      seen.add(rel)
      try {
        if (st.size === 0) throw new Error('空文件')
        if (st.size > MAX_REPORT_BYTES) throw new Error(`超过 ${MAX_REPORT_BYTES} 字节`)
        reports.push({ rel, root, ticket: t.name, role, mtimeMs: st.mtimeMs, text: utf8.decode(readFileSync(file)) })
      } catch (e) { skipped.push({ file: rel, reason: e instanceof TypeError ? '非 UTF-8 文本' : e.message }) }
    }
  }
  reports.sort((a, b) => a.mtimeMs - b.mtimeMs || a.rel.localeCompare(b.rel) || a.root.localeCompare(b.root))
  return { reports, skipped }
}

function readPool(file) {
  let st; try { st = statSync(file) } catch { return '' } // 不存在 = 新池
  if (!st.isFile()) throw new Error('输出路径已存在且不是普通文件')
  let text
  try { text = utf8.decode(readFileSync(file)) } catch { throw new Error('既有池文件不是 UTF-8 文本——拒绝写入以保护人工状态') }
  const b = text.indexOf(SCAN_BEGIN), e = text.indexOf(SCAN_END)
  if ((b < 0) !== (e < 0) || b > e) throw new Error('池文件扫描块标记不成对——请手工修复后再跑')
  return text
}

/** 原子写：同目录临时文件（独占创建）→ fsync → rename；任何一步失败即清理临时文件并抛出。 */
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
  const o = { roots: [], sinceDays: 7, roles: ['PLN', 'INT'], out: null, dryRun: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const need = () => { if (i + 1 >= argv.length) throw usageError(`${a} 缺少参数`); return argv[++i] }
    if (a === '--root') o.roots.push(path.resolve(need()))
    else if (a === '--since-days') { const v = Number(need()); if (!Number.isInteger(v) || v < 1) throw usageError('--since-days 须为 ≥1 的整数'); o.sinceDays = v }
    else if (a === '--roles') o.roles = need().split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    else if (a === '--out') o.out = path.resolve(need())
    else if (a === '--dry-run') o.dryRun = true
    else if (a === '--json') o.json = true
    else if (a === '--help' || a === '-h') throw Object.assign(new Error('help'), { help: true })
    else throw usageError(`未知参数：${a}`)
  }
  if (!o.roots.length) o.roots = [path.resolve(process.env.AIWS_DIR ?? process.cwd())]
  o.out ??= path.join(REPO_ROOT, 'docs', 'sentinel-logs', `提案池-${fmtDate(Date.now())}.md`)
  if (!o.roles.length) throw usageError('--roles 不能为空')
  return o
}

const relPath = (p) => { const r = path.relative(process.cwd(), p); return r.startsWith('..') ? p : r }
const cutoffOf = (sinceDays, now = Date.now()) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() - (sinceDays - 1) * 86400000 }
const roleFromTitle = (text) => /\b(pln|int|arch|hf|ops|eng|qa|prime|rel|agent)[a-z]*-/i.exec(text.split('\n')[0] ?? '')?.[1].toUpperCase() ?? 'RPT'

/** 主流程：返回退出码；stdout/stderr 可注入（测试用）。 */
export function run(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts
  try { opts = parseArgs(argv) } catch (e) {
    if (e.help) { io.stdout.write(`${USAGE}\n`); return EXIT.ok }
    if (!e.usage) throw e
    io.stderr.write(`${e.message}\n${USAGE}\n`); return EXIT.usage
  }
  try {
    const roots = resolveAiwsRoots(opts.roots)
    const cutoff = cutoffOf(opts.sinceDays)
    const { reports, skipped } = collectReports(roots, opts.roles, cutoff)
    const poolText = readPool(opts.out), existed = poolText !== ''
    const result = {
      dryRun: opts.dryRun, sinceDays: opts.sinceDays, cutoff: new Date(cutoff).toISOString(), roles: opts.roles, roots: opts.roots.map(relPath),
      reports: { found: reports.length, skipped }, items: [], clues: [],
      pool: { out: relPath(opts.out), existed, rows: parsePool(poolText).rows.length, new: [] },
      write: { changed: false, skipped: reports.length === 0, bytes: 0 }, // 零报告不写：多半是 root/roles/窗口配错，不拿空扫描冲掉摘录
    }
    if (reports.length) {
      const items = [], clues = []
      for (const r of reports) {
        const x = extractItems(r.text), base = { role: r.role || roleFromTitle(r.text), ticket: r.ticket, time: fmtTime(r.mtimeMs), file: r.rel }
        for (const it of x.items) items.push({ ...base, ...it })
        for (const c of x.clues) clues.push({ ...base, ...c })
      }
      const { content, newIds } = merge(poolText, items, { sinceDays: opts.sinceDays, today: fmtDate(Date.now()), cutoff, found: reports.length, clues: clues.length, skipped, items })
      const changed = !existed || content !== poolText
      if (!opts.dryRun && changed) writeFileAtomic(opts.out, content)
      const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]))
      Object.assign(result, {
        items: items.map((it) => pick(it, ['id', 'isNew', 'role', 'n', 'ticket', 'time', 'file', 'section', 'title', 'excerpt'])),
        clues: clues.map((c) => pick(c, ['role', 'ticket', 'time', 'file', 'section', 'text'])),
        pool: { ...result.pool, new: newIds },
        write: { changed, skipped: false, bytes: Buffer.byteLength(content) },
      })
    }
    report(result, opts.json, io)
    return EXIT.ok
  } catch (e) {
    io.stderr.write(`proposal-pool：${e.usage ? `${e.message}\n${USAGE}` : `失败：${e.message}`}\n`)
    return e.usage ? EXIT.usage : EXIT.fail
  }
}

function report(r, json, io) {
  if (json) { io.stdout.write(`${JSON.stringify(r, null, 1)}\n`); return }
  const L = [`提案池 v0：窗口 ${r.sinceDays} 天（mtime ≥ ${fmtDate(Date.parse(r.cutoff))}）；报告 ${r.reports.found} 份；提案 ${r.items.length} 条；线索 ${r.clues.length} 条；坏文件 ${r.reports.skipped.length} 份；新增 ${r.pool.new.length} 条`]
  for (const s of r.reports.skipped) L.push(`  ! 坏文件已跳过：${s.file}（${s.reason}）`)
  for (const it of r.items) L.push(it.isNew ? `  + ${it.id}｜${it.title}` : `  = ${it.id} ⇐ ${it.ticket}#P-${it.n}`)
  const out = r.pool.out
  if (r.write.skipped) L.push(`未发现报告：未写入 ${out}（核对 --root/--roles/--since-days）`)
  else if (r.dryRun) L.push(`[dry-run] 未写入 ${out}（${r.write.changed ? `将新增 ${r.pool.new.length} 行` : '无变化'}）`)
  else L.push(r.write.changed ? `已写入 ${out}（新增 ${r.pool.new.length} 行；既有行与手工段落原样保留）` : `无变化，未写入 ${out}`)
  io.stdout.write(`${L.join('\n')}\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = run(process.argv.slice(2))
