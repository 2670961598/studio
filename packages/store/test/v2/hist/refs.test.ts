/**
 * hist/refs —— FIX-05②（P0）：PORT-HIST 写面引用存在性校验（最小面）＋对账面历史悬空只读识别
 *
 * 依据（实现单必须引文档章节号——AGENTS §五.1）：
 *   - docs/v2/11 §六（REC-EVD-01 字段表首项 segment_ref → REC-LIFE-04）、§十五-2（跨记录不变量：
 *     悬空引用＝不自洽）、§0.4-1（身份一经分配不复用——历史行不删不改）；
 *   - docs/v2/14 §1.6（PORT-HIST：append 唯一写口；reconcile 只读、差异不得压成「已对平」）；
 *   - docs/sentinel-logs/FIX05-差距分析-2026-12-02.md §一 G-06／§五 拆单②。
 *
 * 断言纪律：真 SQLite（migrate 到最新）＋真 PORT-HIST；历史悬空行用**原始 SQL 直插**模拟
 * （＝FIX-05② 之前落库的旧行，未经本次闸），不 mock、不 skip、不重试。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HistFace } from '../../../src/hist.ts'
import { envelope, evtPayload, openHistHarness, readContext, type EnvelopeOver, type HistHarness, type IdemKey } from '../hist-fixtures.ts'

let h: HistHarness
let hist: HistFace
beforeAll(async () => {
  h = await openHistHarness()
  hist = h.hist
})
afterAll(async () => {
  await h.close()
})

/** 独立公司（与同库其它 describe 隔离） */
const CO = 'studio-hist-refs'
const rc = readContext(CO)
const LIFE04_ID = `rec-life-04:${CO}:DEMO-1:1`
const LEGACY_ID = `REC-EVD-01.DEMO-9.att1.1000-2000`
const LEGACY_DANGLING = 'DEMO-9@att1'
const AT = '2026-01-01T00:00:00.000Z'
const AT_MS = Date.parse(AT)

let seq = 0

/** 合法 REC-EVD-01 payload（§六 字段表；segment_ref 可指向任意 id——悬空与否由写面闸判） */
function evdPayload(segmentRefId: string): Record<string, unknown> {
  const ref = { refType: 'REC-LIFE-04', refId: segmentRefId, refVersion: '1.0.0' }
  return {
    segment_ref: ref,
    source_cursor: `${segmentRefId}/${AT}`,
    collected_items: [],
    harvest_completeness: 'complete',
    gaps: [],
    execution_terminal: 'completed',
    usage_and_cost: { usage: [], cost: [] },
    idempotency_key: { segment_ref: ref, collection_from: AT, collection_to: AT },
  }
}

function evdIdemKey(segmentRefId: string, n: number): IdemKey {
  return { companyRef: CO, recordType: 'REC-EVD-01', subjectId: segmentRefId, operationClass: 'harvest', requesterSequence: `${n}-${n + 1}` }
}

function evdEnvelope(segmentRefId: string, over: EnvelopeOver = {}): Record<string, unknown> {
  seq += 1
  return envelope('REC-EVD-01', evdPayload(segmentRefId), {
    recordId: `REC-EVD-01.DEMO-1.att1.${seq}-${seq + 1}`,
    companyRef: CO,
    idempotencyKey: evdIdemKey(segmentRefId, seq),
    ...over,
  })
}

/** 在库 REC-LIFE-04（life.ts 产物约定 id；自身引用位为夹具占位——不在本面登记范围） */
function life04Envelope(recordId: string): Record<string, unknown> {
  const ref = (refType: string): { refType: string; refId: string; refVersion: string } => ({ refType, refId: `fixture:${refType}`, refVersion: '1.0.0' })
  return envelope(
    'REC-LIFE-04',
    {
      holder_ref: { refId: 'ENG-1', refVersion: '1.0.0' },
      appointment_ref: ref('REC-LIFE-01'),
      plan_ref: ref('REC-WORK-05'),
      authorization_result: ref('REC-AUTH-02'),
      segment_gate_check: [{ face: '夹具', satisfied: true }],
      inputs_snapshot: ['fixture'],
      decision_basis: '测试夹具',
      action_receipts: [],
      artifacts_and_evidence: [],
      open_items: [],
      known_incapabilities: [],
    },
    { recordId, companyRef: CO },
  )
}

function countOf(recordId: string): number {
  const row = h.db.prepare('SELECT COUNT(*) AS c FROM records WHERE record_id = ?').get(recordId) as { c: number }
  return Number(row.c)
}

function countType(recordType: string): number {
  const row = h.db.prepare('SELECT COUNT(*) AS c FROM records WHERE record_type = ? AND company = ?').get(recordType, CO) as { c: number }
  return Number(row.c)
}

/** 历史悬空行：原始 SQL 直插（＝FIX-05② 前经旧写面落库、未经本次闸的旧行） */
function insertLegacyDanglingRow(): void {
  const payload = evdPayload(LEGACY_DANGLING)
  h.db
    .prepare(
      [
        'INSERT INTO records',
        '  (record_id, record_type, record_area, schema_ref, spec_version, company, produced_at, producer, payload,',
        '   proof_boundary, effective_state, effective_time, revises, idempotency_key, created_at)',
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ].join('\n'),
    )
    .run(
      LEGACY_ID,
      'REC-EVD-01',
      'EVD',
      JSON.stringify({ schemaId: 'rec.test', schemaVersion: '1.0.0' }),
      '2.1.0',
      CO,
      AT_MS,
      JSON.stringify({ decidedBy: 'ENG-1', writtenBy: 'daemon' }),
      JSON.stringify(payload),
      null,
      'effective',
      AT_MS,
      null,
      null,
      AT_MS + 1,
    )
}

// ————————————————————————— 一、写面：悬空引用 fail-closed —————————————————————————

describe('append 引用闸：REC-EVD-01.segment_ref → REC-LIFE-04 须在库（悬空＝拒写、零落行、留具名痕）', () => {
  it('目标不存在 → 抛 store/hist:dangling-ref（引用位＋目标 id 具名），零行落库', () => {
    const bad = evdEnvelope('no-such-life-04')
    expect(() => hist.append(bad)).toThrow(/CONFIG_INVALID\/store\/hist:dangling-ref/)
    expect(() => hist.append(bad)).toThrow(/payload\.segment_ref → no-such-life-04 不存在/)
    expect(countOf(String(bad['recordId']))).toBe(0)
    expect(countType('REC-EVD-01')).toBe(0)
  })

  it('目标 id 在库但类型≠REC-LIFE-04 → 拒写并具名「在库类型」（不拿同名异类行顶位）', () => {
    hist.append(envelope('REC-EVT-01', evtPayload(), { recordId: `evt:${CO}:1`, companyRef: CO }))
    const bad = evdEnvelope(`evt:${CO}:1`)
    expect(() => hist.append(bad)).toThrow(/CONFIG_INVALID\/store\/hist:dangling-ref/)
    expect(() => hist.append(bad)).toThrow(/在库类型=REC-EVT-01/)
    expect(countOf(String(bad['recordId']))).toBe(0)
  })

  it('目标在库（REC-LIFE-04）→ 落库可读回；同内容重放＝幂等去重不抛', () => {
    hist.append(life04Envelope(LIFE04_ID))
    expect(hist.get(LIFE04_ID, rc)?.recordType).toBe('REC-LIFE-04')
    const good = evdEnvelope(LIFE04_ID)
    const first = hist.append(good)
    expect(first).toEqual({ recordId: good['recordId'], appended: true, recordType: 'REC-EVD-01' })
    expect(hist.get(String(good['recordId']), rc)?.recordType).toBe('REC-EVD-01')
    expect(hist.append(good)).toEqual({ recordId: good['recordId'], appended: false, recordType: 'REC-EVD-01' })
    expect(countOf(String(good['recordId']))).toBe(1)
  })

  it('显式事务内悬空：抛出后 abort——整事务零落库（不留半套）', () => {
    const tx = hist.begin()
    expect(() => hist.append(evdEnvelope('tx-dangling'), tx)).toThrow(/store\/hist:dangling-ref/)
    const receipt = hist.abort(tx)
    expect(receipt.committed).toBe(false)
    expect(receipt.recordRefs).toEqual([])
    // 此前唯一一条 EVD-01（上一例正例）仍在；本事务零新增
    expect(countType('REC-EVD-01')).toBe(1)
  })
})

// ————————————————————————— 二、对账面：历史悬空行只读识别 —————————————————————————

describe('reconcile 历史悬空行只读识别（零回填、零改写；新写悬空仍被拒）', () => {
  it('旧行（原始 SQL 直插）→ differences 报 missing 并具名引用位；settled:false；行一字不动', () => {
    insertLegacyDanglingRow()
    const before = h.db.prepare('SELECT * FROM records WHERE record_id = ?').get(LEGACY_ID)
    const batch = hist.reconcile({ company: CO }, rc)
    // 两个登记位（首项＋§0.4-5 特化键）各自具名——差异逐引用位可证，不压成一句
    const missing = batch.differences.filter((difference) => difference.kind === 'missing' && difference.recordId === LEGACY_ID)
    expect(missing.map((difference) => difference.detail.split(' → ')[0]).sort()).toEqual([
      'payload.idempotency_key.segment_ref',
      'payload.segment_ref',
    ])
    for (const difference of missing) {
      expect(difference.detail).toContain(LEGACY_DANGLING)
      expect(difference.detail).toContain('不存在')
      expect(difference.detail).toContain('悬空引用')
    }
    expect(batch.settled).toBe(false)
    expect(batch.differences.filter((difference) => difference.recordId !== LEGACY_ID)).toEqual([])
    // 只读：行内容/行数不变，读面照常可读（不删、不改、不补造目标）
    expect(h.db.prepare('SELECT * FROM records WHERE record_id = ?').get(LEGACY_ID)).toEqual(before)
    expect(countOf(LIFE04_ID.replace('DEMO-1', 'DEMO-9'))).toBe(0)
    expect(hist.get(LEGACY_ID, rc)?.recordId).toBe(LEGACY_ID)
    // 重复对账幂等：差异面稳定，不因对账而「对平」
    expect(hist.reconcile({ company: CO }, rc).differences).toEqual(batch.differences)
  })

  it('历史悬空行逐列同内容重放（无闸本应幂等去重）仍被写面闸拒——闸先于幂等重放；行数不变', () => {
    const before = countType('REC-EVD-01')
    // 与 insertLegacyDanglingRow 逐列同形（同 id/payload/生产者/生效槽；无幂等键、无 proofBoundary）
    const replay = envelope('REC-EVD-01', evdPayload(LEGACY_DANGLING), { recordId: LEGACY_ID, companyRef: CO, producedAt: AT, effectiveTime: { from: AT } })
    expect(() => hist.append(replay)).toThrow(/CONFIG_INVALID\/store\/hist:dangling-ref/)
    expect(countType('REC-EVD-01')).toBe(before)
  })
})
