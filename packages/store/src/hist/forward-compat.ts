/**
 * hist/forward-compat —— PORT-HIST 读面前向兼容（ARCH-02 S6 改案）
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md（Spike S6 结论与改案）
 *   - 场景：当未来版本（如 records 74→75 `REC-WORK-ACCEPT-RELEASE`）落盘新记录类型后，
 *     若触发回滚或旧 binary 并行读库，读面遇到「结构完好但未在本版 contract 74 类登记的
 *     未来 `REC-*` 类型」不得炸毁整表查询（`corrupt-row`），也不得让 `reconcile` 判为
 *     `settled:false (conflict)`。
 *
 * 纪律边界（诚实不放松）：
 *   - 写面（append/correct → requireRecord）**仍严格拒绝**未登记 recordType（零放松）；
 *   - 已知 74 类记录的坏行（JSON 坏、缺列、schema 校验失败、生效槽不一致、record_area 漂移）
 *     **行为零变更**，一律 fail-closed（get/query 抛 `corrupt-row`，reconcile 收差异）；
 *   - 未来/未知类型必须满足「列级 JSON 解码成功 + `REC-*` 合法命名 + 信封核心槽非空」才视作
 *     前向未知类型并跳过隔离；畸形/空串/坏 JSON 仍按坏行 fail-closed 拦截。
 */
import { str, type SqlRow } from '../row-helpers.ts'
import { ALL_RECORD_SCHEMAS, type RecordValidationIssue } from '../records.ts'
import {
  decodeRow,
  parseRecord,
  type DecodeIssue,
  type HistReadMethod,
  type HistRecord,
} from './read.ts'

/** 合法未来记录类型命名格式（对齐 docs/v2/11 §一 `REC-<AREA>-<TOKEN>` 规范） */
const FUTURE_RECORD_TYPE_RE = /^REC-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/

/** 诊断样本 recordId 保留上限（防止长周期扫描内存无界增长） */
const MAX_SAMPLE_RECORD_IDS = 50

/** 读面跳过隔离的单条未来/未知类型记录诊断项 */
export interface HistUnknownRecordEntry {
  readonly recordId: string
  readonly recordType: string
  readonly recordArea: string
  readonly company: string
  readonly method: HistReadMethod
}

/** 读面前向兼容累计诊断快照（只读计数 + 样本 id，可核验） */
export interface HistUnknownRecordDiagnostics {
  readonly skippedCount: number
  readonly countsByType: Readonly<Record<string, number>>
  readonly sampleRecordIds: readonly string[]
}

/** 行读分类结果：已知合法行 / 未来未知类型行（跳过隔离） / 坏行（fail-closed） */
export type ReadRowClassification =
  | { readonly kind: 'known'; readonly record: HistRecord }
  | {
      readonly kind: 'unknown-future'
      readonly recordId: string
      readonly recordType: string
      readonly recordArea: string
      readonly company: string
    }
  | { readonly kind: 'corrupt'; readonly issues: readonly (DecodeIssue | RecordValidationIssue)[] }

/** 类型是否已在当前版本 contract 登记 */
export function isRegisteredRecordType(recordType: string): boolean {
  return Object.hasOwn(ALL_RECORD_SCHEMAS, recordType)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判定已列级解码的记录是否属于「前向兼容可跳过隔离的未来/未知 recordType」：
 *   1. 未在当前版本 contract `ALL_RECORD_SCHEMAS` 登记；
 *   2. 符合 `REC-<AREA>-<...>` 命名规范（排除空串/乱码坏行）；
 *   3. 信封核心槽（recordId/companyRef/specVersion/effectiveState/schemaRef/producer/payload）
 *      类型完好（坏 JSON/缺字段仍判坏行）。
 */
export function isFutureUnknownRecordType(record: HistRecord): boolean {
  const recordType = record.recordType
  if (typeof recordType !== 'string' || isRegisteredRecordType(recordType)) return false
  if (!FUTURE_RECORD_TYPE_RE.test(recordType)) return false
  if (typeof record.recordId !== 'string' || record.recordId.trim() === '') return false
  if (typeof record.companyRef !== 'string' || record.companyRef.trim() === '') return false
  if (typeof record.specVersion !== 'string' || record.specVersion.trim() === '') return false
  if (typeof record.effectiveState !== 'string' || record.effectiveState.trim() === '') return false
  if (!isPlainObject(record.schemaRef) || !isPlainObject(record.producer) || !isPlainObject(record.payload)) {
    return false
  }
  return true
}

/** 读面行分类器（默认启用前向兼容；forwardCompat=false 用于对照/变异测试） */
export function classifyRowForRead(row: SqlRow, forwardCompat = true): ReadRowClassification {
  const decoded = decodeRow(row)
  if (!decoded.ok) return { kind: 'corrupt', issues: decoded.issues }
  if (forwardCompat && isFutureUnknownRecordType(decoded.record)) {
    return {
      kind: 'unknown-future',
      recordId: decoded.record.recordId,
      recordType: decoded.record.recordType,
      recordArea: str(row, 'record_area'),
      company: decoded.record.companyRef,
    }
  }
  const shape = parseRecord(decoded.record)
  if (!shape.ok) return { kind: 'corrupt', issues: shape.issues }
  return { kind: 'known', record: shape.record }
}

/** 未知记录诊断计数器（单 HistFace 实例维度） */
export interface UnknownRecordTracker {
  record(entry: HistUnknownRecordEntry): void
  snapshot(): HistUnknownRecordDiagnostics
}

export function createUnknownRecordTracker(
  onUnknownRecord?: (entry: HistUnknownRecordEntry) => void,
): UnknownRecordTracker {
  let skippedCount = 0
  const countsByType = new Map<string, number>()
  const sampleIds = new Set<string>()

  return {
    record(entry: HistUnknownRecordEntry): void {
      skippedCount += 1
      countsByType.set(entry.recordType, (countsByType.get(entry.recordType) ?? 0) + 1)
      if (sampleIds.size < MAX_SAMPLE_RECORD_IDS) sampleIds.add(entry.recordId)
      onUnknownRecord?.(entry)
    },
    snapshot(): HistUnknownRecordDiagnostics {
      const counts: Record<string, number> = {}
      for (const [key, value] of countsByType.entries()) counts[key] = value
      return {
        skippedCount,
        countsByType: counts,
        sampleRecordIds: [...sampleIds],
      }
    },
  }
}
