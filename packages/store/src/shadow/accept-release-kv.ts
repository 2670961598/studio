/**
 * shadow/accept-release-kv —— ARCH-02 S6 改案：daemon_kv 影子读写 / 幂等回放 / 幂等清理
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md §8（Spike S6 改案 + R2 shadow 观察期）
 *   - 机制约束：
 *       1. 影子记录与预检快照一律落既有 `daemon_kv` 表，**零写 `records` 表、零升 `schema_version`（保持 17）**；
 *       2. 所有写/清理均限定于专用命名空间前缀 `arch02.shadow.accept-release.`，绝不触碰 `__writer_fence__`、
 *          `tick.seq`、`activity.cursor`、`runtime.write_mode` 等既有系统键；
 *       3. `put`、`replay`、`cleanup` 全部幂等；清理遵循跨进程写围栏（若句柄经 `openLedgerWriter` 包装）；
 *       4. 批量预检报告（缺失链/四类计数）在 `accept-release-preflight.ts`（纯函数，只读 `mutated: false`）。
 */
import type { DatabaseSync } from 'node:sqlite'
import { configInvalid } from '@studio-next/contract'
import { writerFenceOf } from '../fencing/ledger-guard.ts'
import type { Ledger } from '../ledger.ts'
import type { ShadowBatchPreflightReport } from './accept-release-preflight.ts'
import {
  toFutureRecordEnvelopeDraft,
  validateDraftAcceptReleaseShadow,
  type AcceptReleaseStage,
  type DraftAcceptReleaseShadow,
  type FutureAcceptReleaseRecordEnvelopeDraft,
  type ShadowValidationIssue,
} from './accept-release-schema.ts'

/** 专用 kv 命名空间前缀（清理与列出严格受此边界约束） */
export const SHADOW_ACCEPT_RELEASE_KEY_PREFIX = 'arch02.shadow.accept-release.'
export const SHADOW_ACCEPT_RELEASE_RECORD_PREFIX = `${SHADOW_ACCEPT_RELEASE_KEY_PREFIX}rec.`
export const SHADOW_ACCEPT_RELEASE_REPORT_KEY = `${SHADOW_ACCEPT_RELEASE_KEY_PREFIX}report.last`

/** 键段编码：`encodeURIComponent` 不转义 `.`，此处补转义——保证键内 `.` 只作段分隔符（键可无歧义反解） */
function encodeKeySegment(raw: string): string {
  return encodeURIComponent(raw.trim()).replace(/\./g, '%2E')
}

/** 构造确定性影子记录 kv 键（同公司/单号/阶段/记录 ID 映射唯一键） */
export function shadowAcceptReleaseKey(
  record: Pick<DraftAcceptReleaseShadow, 'company' | 'ticket' | 'stage' | 'recordId'>,
): string {
  return `${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}${encodeKeySegment(record.company)}.${encodeKeySegment(record.ticket)}.${record.stage}.${encodeKeySegment(record.recordId)}`
}

export interface ShadowRecordEntry {
  readonly key: string
  readonly record: DraftAcceptReleaseShadow
  readonly chainGaps: readonly string[]
}

export interface ShadowCorruptEntry {
  readonly key: string
  readonly reason: string
}

export type ShadowPutResult =
  | { readonly ok: true; readonly key: string; readonly recordId: string; readonly written: boolean; readonly idempotent: boolean; readonly chainGaps: readonly string[] }
  | { readonly ok: false; readonly code: 'invalid-shadow-record' | 'idempotency-conflict'; readonly reason: string; readonly issues?: readonly ShadowValidationIssue[] }

export interface ShadowListFilter {
  readonly company?: string
  readonly ticket?: string
  readonly stage?: AcceptReleaseStage
}

export interface ShadowListResult {
  readonly entries: readonly ShadowRecordEntry[]
  readonly corruptEntries: readonly ShadowCorruptEntry[]
}

export interface ShadowReplaySinkResult {
  readonly status: 'appended' | 'deduped' | 'skipped' | 'rejected'
  readonly reason?: string
}

export interface ShadowReplayOptions {
  readonly company?: string
  readonly ticket?: string
  readonly stage?: AcceptReleaseStage
  /** true（默认安全值）= 仅演练转换与计数，不调 sink；false = 真实调用 sink（如后续转 records） */
  readonly dryRun?: boolean
  /** true = 仅回放链无缺口（chainGaps 为空）的记录；默认 false（全部校验通过的影子记录均可回放） */
  readonly onlyCompleteChain?: boolean
  readonly sink?: (envelope: FutureAcceptReleaseRecordEnvelopeDraft, shadow: DraftAcceptReleaseShadow) => ShadowReplaySinkResult
}

export interface ShadowReplayDetail {
  readonly key: string
  readonly recordId: string
  readonly ticket: string
  readonly stage: AcceptReleaseStage
  readonly status: 'dry-run-ready' | 'appended' | 'deduped' | 'skipped' | 'rejected'
  readonly reason?: string
}

export interface ShadowReplayReport {
  readonly dryRun: boolean
  readonly scanned: number
  readonly eligible: number
  readonly appended: number
  readonly deduped: number
  readonly skipped: number
  readonly rejected: number
  readonly corrupt: number
  readonly details: readonly ShadowReplayDetail[]
}

export interface ShadowCleanupOptions {
  readonly company?: string
  readonly ticket?: string
  readonly stage?: AcceptReleaseStage
  readonly recordIds?: readonly string[]
  /** 仅清理 recordedAt < olderThanMs 的影子记录 */
  readonly olderThanMs?: number
  /** 是否连同最近预检报告键一起清理（默认 false） */
  readonly includeReport?: boolean
  /** 是否连同命名空间内无法解析的损坏影子键一起清理（默认 false；损坏键按 company/ticket 键前缀匹配） */
  readonly includeCorrupt?: boolean
  /** 演练模式：只统计不删键 */
  readonly dryRun?: boolean
}

export interface ShadowCleanupReport {
  readonly dryRun: boolean
  readonly matched: number
  readonly deleted: number
  readonly skipped: number
  /** 其中无法解析的损坏影子键数（仅 includeCorrupt=true 时计入 matched） */
  readonly corruptMatched: number
  readonly keys: readonly string[]
}

export type ShadowKvLedgerLike = Pick<Ledger, 'db' | 'kvGet' | 'kvSet'>

export interface AcceptReleaseShadowKvStore {
  put(record: DraftAcceptReleaseShadow): ShadowPutResult
  get(key: string): ShadowRecordEntry | undefined
  list(filter?: ShadowListFilter): ShadowListResult
  writeReport(report: ShadowBatchPreflightReport): void
  readLastReport(): ShadowBatchPreflightReport | undefined
  replay(options?: ShadowReplayOptions): ShadowReplayReport
  cleanup(options?: ShadowCleanupOptions): ShadowCleanupReport
}

function parseShadowEntry(key: string, raw: string): { ok: true; entry: ShadowRecordEntry } | { ok: false; corrupt: ShadowCorruptEntry } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return { ok: false, corrupt: { key, reason: 'json-parse-failed' } }
  }
  const checked = validateDraftAcceptReleaseShadow(parsed)
  if (!checked.ok) {
    const first = checked.issues[0]
    return { ok: false, corrupt: { key, reason: `${first?.path ?? '(root)'}: ${first?.message ?? 'invalid'}` } }
  }
  return { ok: true, entry: { key, record: checked.record, chainGaps: checked.chainGaps } }
}

function matchesFilter(rec: DraftAcceptReleaseShadow, filter?: ShadowListFilter): boolean {
  if (filter === undefined) return true
  if (filter.company !== undefined && rec.company !== filter.company) return false
  if (filter.ticket !== undefined && rec.ticket !== filter.ticket) return false
  if (filter.stage !== undefined && rec.stage !== filter.stage) return false
  return true
}

/**
 * 损坏影子键的过滤匹配：内容不可解析 → 只按键结构 `rec.<company>.<ticket>.<stage>.<recordId>` 的段判定；结构不可判=不纳入（宁漏勿错删）。
 * 切去 `rec.` 前缀后恰 4 段（company / ticket / stage / recordId；recordId 不参与过滤）——段数不符即视为不可判。
 */
function corruptKeyMatchesFilter(key: string, filter?: ShadowListFilter): boolean {
  if (filter === undefined) return true
  const expectCompany = filter.company !== undefined ? encodeKeySegment(filter.company) : undefined
  const expectTicket = filter.ticket !== undefined ? encodeKeySegment(filter.ticket) : undefined
  const expectStage = filter.stage
  if (expectCompany === undefined && expectTicket === undefined && expectStage === undefined) return true
  const parts = key.slice(SHADOW_ACCEPT_RELEASE_RECORD_PREFIX.length).split('.')
  if (parts.length !== 4) return false
  const [company, ticket, stage] = parts
  if (company === undefined || ticket === undefined || stage === undefined) return false
  if (expectCompany !== undefined && company !== expectCompany) return false
  if (expectTicket !== undefined && ticket !== expectTicket) return false
  return !(expectStage !== undefined && stage !== expectStage)
}

function deleteShadowKeysInDb(ledger: ShadowKvLedgerLike, keys: readonly string[]): number {
  if (keys.length === 0) return 0
  for (const key of keys) {
    if (!key.startsWith(SHADOW_ACCEPT_RELEASE_KEY_PREFIX)) {
      configInvalid('store/shadow:key-outside-namespace', `拒绝清理非 shadow 命名空间键：${key}`)
    }
  }
  const execDelete = (db: DatabaseSync): number => {
    const stmt = db.prepare('DELETE FROM daemon_kv WHERE key = ?')
    let deleted = 0
    for (const key of keys) {
      const res = stmt.run(key)
      deleted += Number(res.changes ?? 0)
    }
    return deleted
  }
  const fenced = ledger as Partial<{ runFencedTransaction: <T>(fn: (db: DatabaseSync) => T, op?: string) => T }>
  if (writerFenceOf(ledger as Ledger) !== undefined && typeof fenced.runFencedTransaction === 'function') {
    return fenced.runFencedTransaction((txDb) => execDelete(txDb), 'shadowCleanup')
  }
  const db = ledger.db
  if (db.isTransaction) return execDelete(db)
  db.exec('BEGIN IMMEDIATE')
  try {
    const deleted = execDelete(db)
    db.exec('COMMIT')
    return deleted
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/**
 * 创建 `immutable-accept-release` 影子 KV 工具面（仅读写 `daemon_kv`，零写 `records` 表、零改 schema）。
 */
export function createAcceptReleaseShadowKvStore(ledger: ShadowKvLedgerLike): AcceptReleaseShadowKvStore {
  const put = (record: DraftAcceptReleaseShadow): ShadowPutResult => {
    const checked = validateDraftAcceptReleaseShadow(record)
    if (!checked.ok) {
      return {
        ok: false,
        code: 'invalid-shadow-record',
        reason: checked.issues.map((i) => `${i.path}: ${i.message}`).join('; '),
        issues: checked.issues,
      }
    }
    const key = shadowAcceptReleaseKey(checked.record)
    const serialized = JSON.stringify(checked.record)
    const existing = ledger.kvGet(key)
    if (existing !== null) {
      if (existing === serialized) {
        return { ok: true, key, recordId: checked.record.recordId, written: false, idempotent: true, chainGaps: checked.chainGaps }
      }
      return {
        ok: false,
        code: 'idempotency-conflict',
        reason: `影子记录键 ${key} 已存在且内容不一致（不可变记录禁止静默覆盖）`,
      }
    }
    ledger.kvSet(key, serialized)
    return { ok: true, key, recordId: checked.record.recordId, written: true, idempotent: false, chainGaps: checked.chainGaps }
  }

  const get = (key: string): ShadowRecordEntry | undefined => {
    if (!key.startsWith(SHADOW_ACCEPT_RELEASE_RECORD_PREFIX)) return undefined
    const raw = ledger.kvGet(key)
    if (raw === null) return undefined
    const parsed = parseShadowEntry(key, raw)
    return parsed.ok ? parsed.entry : undefined
  }

  const list = (filter?: ShadowListFilter): ShadowListResult => {
    // GLOB（大小写敏感、`_` 非通配）：命名空间前缀精确匹配，LIKE 的 `_`/大小写不敏感会放大清理面
    const rows = ledger.db
      .prepare('SELECT key, value FROM daemon_kv WHERE key GLOB ? ORDER BY key ASC')
      .all(`${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}*`) as Array<{ key: string; value: string }>
    const entries: ShadowRecordEntry[] = []
    const corruptEntries: ShadowCorruptEntry[] = []
    for (const row of rows) {
      const parsed = parseShadowEntry(row.key, row.value)
      if (!parsed.ok) {
        corruptEntries.push(parsed.corrupt)
        continue
      }
      if (matchesFilter(parsed.entry.record, filter)) entries.push(parsed.entry)
    }
    return { entries, corruptEntries }
  }

  const writeReport = (report: ShadowBatchPreflightReport): void => {
    ledger.kvSet(SHADOW_ACCEPT_RELEASE_REPORT_KEY, JSON.stringify(report))
  }

  const readLastReport = (): ShadowBatchPreflightReport | undefined => {
    const raw = ledger.kvGet(SHADOW_ACCEPT_RELEASE_REPORT_KEY)
    if (raw === null || raw.trim() === '') return undefined
    try {
      return JSON.parse(raw) as ShadowBatchPreflightReport
    } catch {
      return undefined
    }
  }

  const replay = (options: ShadowReplayOptions = {}): ShadowReplayReport => {
    const dryRun = options.dryRun !== false
    const listed = list({
      ...(options.company !== undefined ? { company: options.company } : {}),
      ...(options.ticket !== undefined ? { ticket: options.ticket } : {}),
      ...(options.stage !== undefined ? { stage: options.stage } : {}),
    })
    const details: ShadowReplayDetail[] = []
    let eligible = 0
    let appended = 0
    let deduped = 0
    let skipped = 0
    let rejected = 0

    for (const entry of listed.entries) {
      const rec = entry.record
      if (options.onlyCompleteChain === true && entry.chainGaps.length > 0) {
        skipped += 1
        details.push({
          key: entry.key,
          recordId: rec.recordId,
          ticket: rec.ticket,
          stage: rec.stage,
          status: 'skipped',
          reason: `chain-incomplete:${entry.chainGaps.join(',')}`,
        })
        continue
      }
      eligible += 1
      const envelope = toFutureRecordEnvelopeDraft(rec)
      if (dryRun) {
        details.push({ key: entry.key, recordId: rec.recordId, ticket: rec.ticket, stage: rec.stage, status: 'dry-run-ready' })
        continue
      }
      if (options.sink === undefined) {
        configInvalid('store/shadow:replay-sink-missing', 'replay(dryRun=false) 必须注入 sink（如后续转 records 的 hist.append 适配）')
      }
      const res = options.sink(envelope, rec)
      if (res.status === 'appended') appended += 1
      else if (res.status === 'deduped') deduped += 1
      else if (res.status === 'skipped') skipped += 1
      else rejected += 1
      details.push({
        key: entry.key,
        recordId: rec.recordId,
        ticket: rec.ticket,
        stage: rec.stage,
        status: res.status,
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
      })
    }

    return {
      dryRun,
      scanned: listed.entries.length + listed.corruptEntries.length,
      eligible,
      appended,
      deduped,
      skipped,
      rejected,
      corrupt: listed.corruptEntries.length,
      details,
    }
  }

  const cleanup = (options: ShadowCleanupOptions = {}): ShadowCleanupReport => {
    const dryRun = options.dryRun === true
    const recordIdSet = options.recordIds !== undefined ? new Set(options.recordIds) : undefined
    const filter: ShadowListFilter = {
      ...(options.company !== undefined ? { company: options.company } : {}),
      ...(options.ticket !== undefined ? { ticket: options.ticket } : {}),
      ...(options.stage !== undefined ? { stage: options.stage } : {}),
    }
    const listed = list(filter)
    const keysToDelete: string[] = []
    let skipped = 0
    let corruptMatched = 0

    for (const entry of listed.entries) {
      if (recordIdSet !== undefined && !recordIdSet.has(entry.record.recordId)) {
        skipped += 1
        continue
      }
      if (options.olderThanMs !== undefined && entry.record.recordedAt >= options.olderThanMs) {
        skipped += 1
        continue
      }
      keysToDelete.push(entry.key)
    }

    // 损坏键无 recordedAt/recordId 语义：给定 recordIds/olderThanMs 细筛时不纳入（宁漏勿错删）
    if (options.includeCorrupt === true && recordIdSet === undefined && options.olderThanMs === undefined) {
      for (const corrupt of listed.corruptEntries) {
        if (!corruptKeyMatchesFilter(corrupt.key, filter)) continue
        keysToDelete.push(corrupt.key)
        corruptMatched += 1
      }
    }

    if (options.includeReport === true && ledger.kvGet(SHADOW_ACCEPT_RELEASE_REPORT_KEY) !== null) {
      keysToDelete.push(SHADOW_ACCEPT_RELEASE_REPORT_KEY)
    }

    const deleted = dryRun ? 0 : deleteShadowKeysInDb(ledger, keysToDelete)
    return {
      dryRun,
      matched: keysToDelete.length,
      deleted,
      skipped,
      corruptMatched,
      keys: keysToDelete,
    }
  }

  return { put, get, list, writeReport, readLastReport, replay, cleanup }
}
