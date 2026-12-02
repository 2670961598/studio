/**
 * seed-life04 —— 测试夹具：按 life.ts 产物约定种一条**在库** REC-LIFE-04（FIX-05②，2026-12-02）
 *
 * 用途：REC-EVD-01 `segment_ref` 只认真实存在的出工段行（docs/v2/11 §六 首项/§十五-2）。生产写面
 * `wire.workSegment` 在 v0 任职链未落时恒拒，故收割封批面正例用例需本夹具直接经 PORT-HIST 种行。
 *
 * 纪律：只走真 PORT-HIST `append`（contract 形状闸真判），不直写 SQL、不 mock；id＝`workSegmentRecordId`
 * 唯一源；前件引用位为夹具占位（LIFE-04 自身引用位不在 store/hist/refs.ts 登记范围——见其头注）。
 * 本文件不是测试文件（不受 .test.ts 收集）。
 */
import type { HistFace } from '@studio-next/store'
import { workSegmentRecordId } from '../../../../src/engine/records/life.ts'

const TYPE_VERSION = '1.0.0'

/** 种一条在库 REC-LIFE-04，返回其记录 id（＝`workSegmentRecordId(company, ticket, attempt)`） */
export function seedWorkSegment(hist: HistFace, company: string, ticket: string, attempt = 1): string {
  const recordId = workSegmentRecordId(company, ticket, attempt)
  const at = '2026-01-01T00:00:00.000Z'
  const ref = (refType: string, refId: string): { refType: string; refId: string; refVersion: string } => ({
    refType,
    refId,
    refVersion: TYPE_VERSION,
  })
  hist.append({
    recordId,
    recordType: 'REC-LIFE-04',
    schemaRef: { schemaId: 'rec.life', schemaVersion: TYPE_VERSION },
    specVersion: '2.0.0',
    companyRef: company,
    producedAt: at,
    producer: { decidedBy: 'AGENT-1', writtenBy: 'test:seed-life04' },
    basisRefs: [],
    payload: {
      holder_ref: { refId: 'AGENT-1', refVersion: TYPE_VERSION },
      appointment_ref: ref('REC-LIFE-01', `fixture:life-01:${company}:AGENT-1`),
      plan_ref: ref('REC-WORK-05', `fixture:work-05:${company}:${ticket}:${attempt}`),
      authorization_result: ref('REC-AUTH-02', `fixture:auth-02:${company}:${ticket}:${attempt}`),
      segment_gate_check: [{ face: '测试夹具（非生产写面核验）', satisfied: true }],
      inputs_snapshot: [`ticket=${ticket}#attempt-${attempt}`, 'fixture=seed-life04'],
      decision_basis: '测试夹具种行（证明库内存在该出工段行；不证明任何任职事实）',
      action_receipts: [],
      artifacts_and_evidence: [],
      open_items: [],
      known_incapabilities: [],
    },
    effectiveState: 'effective',
    effectiveTime: { from: at },
    idempotencyKey: { companyRef: company, recordType: 'REC-LIFE-04', subjectId: ticket, operationClass: 'work-segment', requesterSequence: `${attempt}` },
    proofBoundary: '测试夹具：本记录只证明库内存在该出工段行；不证明任职/授权事实。',
  })
  return recordId
}
