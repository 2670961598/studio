/**
 * hist/refs —— 记录间引用位（载荷引用完整性最小面＋修正链接；FIX-05②，2026-12-02）
 *
 * 依据：docs/v2/11 §六（REC-EVD-01 字段表首项 segment_ref → REC-LIFE-04）、§十五-2（跨记录不变量：
 * 悬空引用＝不自洽）、§0.4-1（身份一经分配不复用）、§2.1/ENU-70（修正只追加、显式指向被修正记录）。
 *
 * 最小范围（如实登记，不冒充全覆盖）：
 *   - 只登记「首项必引、且已在生产悬空成事实」的引用位：REC-EVD-01.payload.segment_ref
 *     （§0.4-5 特化键 idempotency_key.segment_ref 同源，一并判）；
 *   - 判定＝目标记录**存在且 recordType 相符**；不做生效版本/时间序判断（§十五-2 其余不变量
 *     「必引生效版本」等归各生产闸，本面不越权重判）；
 *   - REC-LIFE-04 自身的 appointment_ref/plan_ref/authorization_result **不在本面校验**：其唯一
 *     生产者 engine/records/wire.workSegment 已逐项在库核验前件（缺一即拒）；风险＝绕过 wire 直写
 *     hist.append 的调用方无此闸（src 内无此类调用方），登记于 FIX-05 差距分析。
 *
 * 两处承载（零回填、零改写历史行）：
 *   - append：悬空＝fail-closed（store/hist:dangling-ref，整条拒写、不落行、不补造目标）；
 *   - reconcile：历史悬空行只读识别（kind=missing，带引用位与目标 id）。
 */
import { configInvalid, type ReconcileDifferenceKind } from '@studio-next/contract'
import type { HistRecord } from './read.ts'

/** 悬空引用 subcause（Err 类 CONFIG_INVALID——写面契约不允许写出悬空引用） */
export const DANGLING_REF_SUBCAUSE = 'store/hist:dangling-ref'

/** 须在库的载荷引用位（path＝信封内路径；refType＝期望目标类型；refId＝声明目标 id） */
export interface PayloadRefCheck {
  readonly path: string
  readonly refType: string
  readonly refId: string
}

/** 引用差异（与 HistReconcileDifference 同形；本面只产 missing） */
export interface RefDifference {
  readonly kind: ReconcileDifferenceKind
  readonly recordId: string
  readonly detail: string
}

/** 记录存在性投影（typeOf(id)＝在库类型；不存在/坏行/被隔离的未来类型＝undefined） */
export type RecordTypeLookup = (recordId: string) => string | undefined

function refCheckAt(ref: unknown, path: string, refType: string): PayloadRefCheck[] {
  if (typeof ref !== 'object' || ref === null) return []
  const refId = (ref as { refId?: unknown }).refId
  return typeof refId === 'string' && refId !== '' ? [{ path, refType, refId }] : []
}

/** 登记位：REC-EVD-01.segment_ref＋idempotency_key.segment_ref（期望目标＝REC-LIFE-04） */
export function requiredPayloadRefsOf(record: HistRecord): readonly PayloadRefCheck[] {
  if (record.recordType !== 'REC-EVD-01' || typeof record.payload !== 'object' || record.payload === null) return []
  const payload = record.payload as { segment_ref?: unknown; idempotency_key?: { segment_ref?: unknown } }
  return [
    ...refCheckAt(payload.segment_ref, 'payload.segment_ref', 'REC-LIFE-04'),
    ...refCheckAt(payload.idempotency_key?.segment_ref, 'payload.idempotency_key.segment_ref', 'REC-LIFE-04'),
  ]
}

/** 引用位在库判定：在库且类型相符＝undefined；悬空/类型不符＝具名差异描述 */
export function danglingRefDetail(check: PayloadRefCheck, actualType: string | undefined): string | undefined {
  if (actualType === check.refType) return undefined
  const where = actualType === undefined ? '不存在' : `在库类型=${actualType}（≠${check.refType}）`
  return `${check.path} → ${check.refId} ${where}：悬空引用（v2/11 §六 首项/§十五-2）`
}

/** 写面闸：任一登记位悬空＝整条拒写（fail-closed；不落行、不补造目标、不静默忽略） */
export function assertPayloadRefsExist(record: HistRecord, typeOf: RecordTypeLookup): void {
  for (const check of requiredPayloadRefsOf(record)) {
    const detail = danglingRefDetail(check, typeOf(check.refId))
    if (detail !== undefined) {
      configInvalid(DANGLING_REF_SUBCAUSE, `${record.recordType} ${record.recordId} ${detail}——拒写（历史悬空行只读识别于 reconcile，修正走 REC-COR-01）`)
    }
  }
}

/** 对账面：登记位悬空＝missing 差异（只读识别历史悬空行；零回填） */
export function danglingRefDifferences(record: HistRecord, typeOf: RecordTypeLookup): readonly RefDifference[] {
  const differences: RefDifference[] = []
  for (const check of requiredPayloadRefsOf(record)) {
    const detail = danglingRefDetail(check, typeOf(check.refId))
    if (detail !== undefined) differences.push({ kind: 'missing', recordId: record.recordId, detail })
  }
  return differences
}

/** REC-COR-01 修正目标链接：payload.corrects 须含目标记录（不覆盖原行的机械前提） */
export function correctsTarget(payload: unknown, targetRecordId: string): boolean {
  if (typeof payload !== 'object' || payload === null) return false
  const corrects = (payload as { corrects?: unknown }).corrects
  return (
    Array.isArray(corrects) &&
    corrects.some((item) => typeof item === 'object' && item !== null && (item as { refId?: unknown }).refId === targetRecordId)
  )
}
