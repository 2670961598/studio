/**
 * control/proposal-import/proposal-auto-io —— L3 安全读/原子写/时区日界 helper（仅本地 IO）
 *
 * 依据：docs/quality/proposal-import-l3.md §2.1（固定目录/realpath/lstat/属主/mode/大小）、
 * §2.2（时区/日界/结果文件 0600 原子写）。不读外部路径、不写平台/台账。
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { MAX_FILE_BYTES, MAX_SMALL_FILE_BYTES, type ProposalAutoOutcome } from './types.ts'

export interface AutoFileRead {
  ok: true
  text: string
  mtimeMs: number
  size: number
}
export type AutoFileFailure = { ok: false; kind: 'absent' | 'blocked'; reason: string }

const NAME_RE = /^[A-Za-z0-9._-]{1,128}$/

function checkFileStat(file: string, maxBytes: number): { ok: true; mtimeMs: number; size: number } | AutoFileFailure {
  let st
  try { st = lstatSync(file) } catch {
    return { ok: false, kind: 'absent', reason: 'file-absent' }
  }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, kind: 'blocked', reason: 'file-not-regular' }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { ok: false, kind: 'blocked', reason: 'file-owner-mismatch' }
  if ((st.mode & 0o022) !== 0) return { ok: false, kind: 'blocked', reason: 'file-permissions-too-wide' }
  if (st.size > maxBytes) return { ok: false, kind: 'blocked', reason: 'file-too-large' }
  return { ok: true, mtimeMs: st.mtimeMs, size: st.size }
}

function checkContainment(baseDir: string, segments: string[], maxBytes: number): { ok: true; file: string; mtimeMs: number; size: number } | AutoFileFailure {
  const baseAbs = path.resolve(baseDir)
  let baseReal: string
  try { baseReal = realpathSync(baseAbs) } catch {
    return { ok: false, kind: 'absent', reason: 'dir-absent' }
  }
  let cur = baseReal
  for (const seg of segments.slice(0, -1)) {
    cur = path.join(cur, seg)
    let st
    try { st = lstatSync(cur) } catch {
      return { ok: false, kind: 'absent', reason: 'dir-absent' }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, kind: 'blocked', reason: 'dir-not-safe' }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { ok: false, kind: 'blocked', reason: 'dir-owner-mismatch' }
    if ((st.mode & 0o022) !== 0) return { ok: false, kind: 'blocked', reason: 'dir-permissions-too-wide' }
  }
  const file = path.join(cur, segments[segments.length - 1] as string)
  let real: string
  try { real = realpathSync(file) } catch {
    try { lstatSync(file); return { ok: false, kind: 'blocked', reason: 'file-not-safe' } } catch { return { ok: false, kind: 'absent', reason: 'file-absent' } }
  }
  if (!real.startsWith(`${baseReal}${path.sep}`)) return { ok: false, kind: 'blocked', reason: 'path-escape' }
  const stat = checkFileStat(file, maxBytes)
  if (!stat.ok) return stat
  return { ok: true, file, mtimeMs: stat.mtimeMs, size: stat.size }
}

function safeName(name: string): boolean {
  return NAME_RE.test(name) && !name.includes('..')
}

/** 读 `<companyDir>/reports/proposals/<name>`（固定目录、无符号链接、属主/mode/大小有界） */
export function readProposalReport(companyDir: string, name: string, maxBytes = MAX_FILE_BYTES): AutoFileRead | AutoFileFailure {
  if (!safeName(name)) return { ok: false, kind: 'blocked', reason: 'invalid-file-name' }
  const contained = checkContainment(companyDir, ['reports', 'proposals', name], maxBytes)
  if (!contained.ok) return contained
  try {
    const text = readFileSync(contained.file, 'utf8')
    return { ok: true, text, mtimeMs: contained.mtimeMs, size: contained.size }
  } catch {
    return { ok: false, kind: 'blocked', reason: 'file-read-failed' }
  }
}

/** 读 `<rootDir>/control/<name>`（控制面文件，小且 0600/禁组其他写） */
export function readControlSecure(rootDir: string, name: string, maxBytes = MAX_SMALL_FILE_BYTES): AutoFileRead | AutoFileFailure {
  if (!safeName(name)) return { ok: false, kind: 'blocked', reason: 'invalid-file-name' }
  const contained = checkContainment(rootDir, ['control', name], maxBytes)
  if (!contained.ok) return contained
  try {
    const text = readFileSync(contained.file, 'utf8')
    return { ok: true, text, mtimeMs: contained.mtimeMs, size: contained.size }
  } catch {
    return { ok: false, kind: 'blocked', reason: 'file-read-failed' }
  }
}

/** 列出固定目录中合法文件名日期的 triage（不递归；目录不存在=常态空） */
export function listTriageDates(companyDir: string): { ok: true; dates: string[] } | { ok: false; reason: string } {
  const baseAbs = path.resolve(companyDir)
  let baseReal: string
  try { baseReal = realpathSync(baseAbs) } catch { return { ok: true, dates: [] } }
  let cur = baseReal
  for (const seg of ['reports', 'proposals']) {
    cur = path.join(cur, seg)
    let st
    try { st = lstatSync(cur) } catch { return { ok: true, dates: [] } }
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'proposals-dir-not-safe' }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { ok: false, reason: 'proposals-dir-owner-mismatch' }
    if ((st.mode & 0o022) !== 0) return { ok: false, reason: 'proposals-dir-permissions-too-wide' }
  }
  let names: string[]
  try { names = readdirSync(cur) } catch { return { ok: false, reason: 'proposals-dir-read-failed' } }
  const dates: string[] = []
  for (const name of names) {
    const m = /^triage-(\d{4}-\d{2}-\d{2})\.json$/.exec(name)
    if (m?.[1] !== undefined && isValidDateStr(m[1])) dates.push(m[1])
  }
  return { ok: true, dates: [...new Set(dates)].sort().reverse() }
}

export function isValidDateStr(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const [y, m, d] = v.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function sha256HexText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function localParts(epochMs: number, timezone?: string): { date: string; hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    ...(timezone !== undefined ? { timeZone: timezone } : {}),
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const parts = fmt.formatToParts(new Date(epochMs))
  const get = (t: string): number => {
    const v = parts.find((p) => p.type === t)?.value
    return v === undefined ? 0 : Number.parseInt(v, 10)
  }
  const y = get('year'); const m = get('month'); const d = get('day')
  const date = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  return { date, hour: get('hour'), minute: get('minute') }
}

/** 配置时区本地日历日 YYYY-MM-DD */
export function localDate(epochMs: number, timezone?: string): string {
  return localParts(epochMs, timezone).date
}

/** 配置时区本地 HH:MM 是否已达/超过 runAfter */
export function isAfterRunTime(epochMs: number, runAfter: string, timezone?: string): boolean {
  const m = /^(\d{2}):(\d{2})$/.exec(runAfter)
  const target = m === null ? 9 * 60 : Number.parseInt(m[1] as string, 10) * 60 + Number.parseInt(m[2] as string, 10)
  const p = localParts(epochMs, timezone)
  return p.hour * 60 + p.minute >= target
}

/** 两个 YYYY-MM-DD 的本地日历日差（a - b，非 24 小时差） */
export function dayDiff(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number) as [number, number, number]
  const [by, bm, bd] = b.split('-').map(Number) as [number, number, number]
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 86_400_000)
}

/** 原子写 `<rootDir>/control/proposal-auto-<date>.result.json`（0600；无原文/密钥/宿主路径） */
export function writeProposalAutoResult(rootDir: string, date: string, result: unknown): void {
  if (!isValidDateStr(date)) throw new Error('invalid result date')
  const dir = path.join(path.resolve(rootDir), 'control')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `proposal-auto-${date}.result.json`)
  const tmp = path.join(dir, `.proposal-auto-${date}.result.tmp-${process.pid}-${randomBytes(3).toString('hex')}`)
  const content = `${JSON.stringify(result, null, 2)}\n`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    renameSync(tmp, file)
  } catch (err) {
    try { closeSync(fd) } catch { /* ignore */ }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

export function isAutoFileAbsent(v: AutoFileRead | AutoFileFailure): boolean {
  return !v.ok && v.kind === 'absent'
}

export function autoOutcomeSummary(o: ProposalAutoOutcome): string {
  return o.kind
}
