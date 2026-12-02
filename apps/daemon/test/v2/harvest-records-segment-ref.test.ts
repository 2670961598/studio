/**
 * harvest-records-segment-ref —— FIX-05②（P0）：REC-EVD-01 `segment_ref` 止血＋双生产者收敛
 *
 * 依据（实现单必须引文档章节号——AGENTS §五.1）：
 *   - docs/v2/11 §六（REC-EVD-01 字段表首项 segment_ref → REC-LIFE-04）、§十五-2（跨记录不变量：
 *     悬空引用＝不自洽）、§0.4-5（幂等键五元组·特化键＝出工段×采集区间）；
 *   - docs/17-§2（主循环七相位：第 4 位＝收割；记录族映射表「收割尾 REC-EVD-01」）；
 *   - docs/sentinel-logs/FIX05-差距分析-2026-12-02.md §一 G-06／§五 拆单②。
 *
 * 裁决：封批面（engine/harvest/records.ts）＝REC-EVD-01 **唯一权威生产者**；观察面 EVD-01 写面退役。
 * `segment_ref.refId`＝records/life.ts `workSegmentRecordId` 产物约定（不得写 `<单号>@att<n>` 悬空形）。
 *
 * 断言纪律：真 SQLite（openLedger）＋真 PORT-HIST（createHistFace）＋真引擎栈；不 mock LLM、不重试、
 * 不 skip。负例断言**拒绝面**（整批零落库＋具名缺口＋验收输入闸拒），正例断言**可读回**。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { ReadContext } from '@studio-next/contract'
import { createHistFace, openLedger, type HistFace, type Ledger } from '@studio-next/store'
import { createHarvestBatchLedger, harvestRequirementsOf, type HarvestRequirements, type HarvestSegment } from '../../src/engine/harvest/batch.ts'
import { createHarvestRecordingLedger, harvestBatchRecordId, harvestSegmentRef, type HarvestRecordSink } from '../../src/engine/harvest/records.ts'
import { acceptanceInputOf } from '../../src/engine/harvest/stages.ts'
import { workSegmentRecordId } from '../../src/engine/records/life.ts'
import { createRecordWire, type RecordWire } from '../../src/engine/records/index.ts'
import { assembleHarvestRecords } from '../../src/assembly/harvest/records.ts'
import { createTicket, createWorkStack, disposeWorkStacks, eventsNamed, runTicks } from './records/fixtures/work-stack.ts'
import { seedWorkSegment } from './records/fixtures/seed-life04.ts'

const COMPANY = 'demo'
const READ_CTX: ReadContext = {
  readScope: { company: { companyId: COMPANY, slug: COMPANY }, fields: ['record.payload'], purpose: 'harvest-records-segment-ref 测试读回' },
  caller: { callerId: 'AGENT-1', kind: 'employment', personId: 'AGENT-1' },
}
const SEGMENT: HarvestSegment = { ticket: 'T-1' as HarvestSegment['ticket'], attempt: 1 }
const DANGLING_ID = `${SEGMENT.ticket}@att${SEGMENT.attempt}`
const REAL_ID = workSegmentRecordId(COMPANY, SEGMENT.ticket, SEGMENT.attempt)

const roots: string[] = []

afterAll(async () => {
  await disposeWorkStacks()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.length = 0
})

async function openStores(label: string): Promise<{ ledger: Ledger; hist: HistFace }> {
  const root = await mkdtemp(path.join(tmpdir(), `sn-evd-ref-${label}-`))
  roots.push(root)
  const ledger = openLedger(path.join(root, 'ledger.sqlite'))
  return { ledger, hist: createHistFace(ledger.db) }
}

function completeRequirements(): HarvestRequirements {
  return harvestRequirementsOf({
    completed: true,
    nonEmptyOutput: true,
    reportExists: true,
    exit0: true,
    terminalObserved: true,
    terminalError: undefined,
  })
}

/** begin→record→seal 全链（封批面：真台账落口＋问题日志收集） */
function runBatch(
  sink: HarvestRecordSink,
  requirements = completeRequirements(),
): { batches: ReturnType<typeof createHarvestRecordingLedger>; problems: string[]; from: number; to: number } {
  const from = 1000
  const to = 1500
  const problems: string[] = []
  const batches = createHarvestRecordingLedger(createHarvestBatchLedger(), {
    sink,
    company: COMPANY,
    now: () => 2000,
    onProblem: (line) => problems.push(line),
  })
  batches.begin({ ...SEGMENT, deliverer: 'AGENT-1', at: from })
  batches.record({ ...SEGMENT, deliverer: 'AGENT-1' }, requirements)
  batches.seal(SEGMENT, 'completed', to)
  return { batches, problems, from, to }
}

function rowsOf(hist: HistFace, type: string): readonly { recordId: string; payload: unknown }[] {
  return hist.query({ company: COMPANY, type }, READ_CTX)
}

/** 库内 EVD 行数（原始 SQL：不经读面闸——坏行在场时「零落库」仍可机械判） */
function evdRowCount(db: { db: { prepare(sql: string): { get(): unknown } } }): number {
  const row = db.db.prepare("SELECT COUNT(*) AS c FROM records WHERE record_type IN ('REC-EVD-01', 'REC-EVD-02')").get() as { c: number }
  return Number(row.c)
}

/** 把在库 LIFE-04 行改坏（原始 SQL 直改＝绕过写面闸的坏行，与 store/hist/refs 同口径；读面遇之抛 corrupt-row） */
function corruptSegmentRow(db: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }, payload: string): void {
  db.db.prepare('UPDATE records SET payload = ? WHERE record_id = ?').run(payload, REAL_ID)
}

/** D1 共用断言面：封批不抛、整批拒写、具名缺口（点名坏行与底层 subcause，不吞）、验收输入闸拒 */
function expectRefusedForCorruptRow(db: Ledger, run: ReturnType<typeof runBatch>): void {
  const { batches, problems } = run
  expect(evdRowCount(db)).toBe(0)
  const recording = batches.recordingOf(SEGMENT)
  expect(recording?.state).toBe('refused')
  expect(recording?.reasons).toHaveLength(1)
  const reason = recording?.reasons[0] ?? ''
  expect(reason).toContain('corrupt-life04-row')
  expect(reason).toContain(REAL_ID)
  expect(reason).toContain('store/hist:corrupt-row')
  expect(recording?.batchRecordId).toBeUndefined()
  expect(recording?.itemRecordIds).toEqual([])
  expect(problems).toHaveLength(1)
  expect(problems[0]).toContain('REC-EVD-01 拒绝落库')
  expect(problems[0]).toContain('corrupt-life04-row')
  // 四要件判断面不受影响：批次照常 sealed，只是证据面不可落、不可作验收输入
  const batch = batches.get(SEGMENT)
  if (batch === undefined) throw new Error('批次缺位（内存视图应在）')
  expect(batch.status).toBe('sealed')
  const input = acceptanceInputOf(batch, recording)
  expect(input.usable).toBe(false)
  expect(input.reasons.join('')).toContain('corrupt-life04-row')
  expect(input.acceptance).toBe('not_judged')
}

// ————————————————————————— 一、止血：悬空 segment_ref 整批拒写、留缺口、零落库 —————————————————————————

describe('止血：segment_ref 指向的 REC-LIFE-04 不在库 → 整批拒写（REC-EVD-02×N＋REC-EVD-01 零落库）', () => {
  it('出工段未落库：状态 refused＋具名缺口（点名 LIFE-04 id）、零行、问题日志留痕、验收输入闸拒', async () => {
    const { ledger: db, hist } = await openStores('dangling')
    const assembly = assembleHarvestRecords({ ledger: db, company: COMPANY })
    const { batches, problems } = runBatch(assembly.sink)

    // 不写悬空引用：批次＋证据项整批零行（不落半套、不写 `<单号>@att<n>` 悬空形）
    expect(rowsOf(hist, 'REC-EVD-01')).toHaveLength(0)
    expect(rowsOf(hist, 'REC-EVD-02')).toHaveLength(0)

    // 留缺口：具名理由点名引用位、期望类型与 life.ts 约定 id（不静默忽略、不压成「未落库」一句）
    const recording = batches.recordingOf(SEGMENT)
    expect(recording?.state).toBe('refused')
    const reasons = recording?.reasons.join('') ?? ''
    expect(reasons).toContain('segment_ref')
    expect(reasons).toContain('REC-LIFE-04')
    expect(reasons).toContain(REAL_ID)
    expect(reasons).toContain('未落库')
    expect(reasons).not.toContain(DANGLING_ID)
    expect(recording?.batchRecordId).toBeUndefined()
    expect(recording?.itemRecordIds).toEqual([])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('REC-EVD-01 拒绝落库')
    expect(problems[0]).toContain(REAL_ID)

    // 验收输入闸：拒绝理由随批次可读（未落库批次不得作验收输入；判断面本身不被改写）
    const batch = batches.get(SEGMENT)
    if (batch === undefined) throw new Error('批次缺位（内存视图应在）')
    expect(batch.status).toBe('sealed')
    expect(batch.completeness).toBe('complete')
    const input = acceptanceInputOf(batch, recording)
    expect(input.usable).toBe(false)
    expect(input.reasons.join('')).toContain('segment_ref')
    expect(input.acceptance).toBe('not_judged')
    db.close()
  })

  it('id 位在库但类型不符（非 REC-LIFE-04）：同样拒写并具名「在库类型」', async () => {
    const { ledger: db, hist } = await openStores('wrong-type')
    const wrongTypeSink: HarvestRecordSink = {
      ...assembleHarvestRecords({ ledger: db, company: COMPANY }).sink,
      recordTypeOf: () => 'REC-WORK-05',
    }
    const { batches } = runBatch(wrongTypeSink)
    const recording = batches.recordingOf(SEGMENT)
    expect(recording?.state).toBe('refused')
    expect(recording?.reasons.join('')).toContain('在库类型=REC-WORK-05')
    expect(rowsOf(hist, 'REC-EVD-01')).toHaveLength(0)
    expect(rowsOf(hist, 'REC-EVD-02')).toHaveLength(0)
    db.close()
  })

  it('止血不留永久缺口：LIFE-04 到货后同区间重封 → 落库（重放由 PORT-HIST 幂等，零第二副作用）', async () => {
    const { ledger: db, hist } = await openStores('retry')
    const assembly = assembleHarvestRecords({ ledger: db, company: COMPANY })
    const { batches, to } = runBatch(assembly.sink)
    expect(batches.recordingOf(SEGMENT)?.state).toBe('refused')

    seedWorkSegment(hist, COMPANY, SEGMENT.ticket, SEGMENT.attempt)
    const again = batches.seal(SEGMENT, 'completed', to)
    expect(again.status).toBe('duplicate')
    expect(batches.recordingOf(SEGMENT)?.state).toBe('persisted')
    expect(rowsOf(hist, 'REC-EVD-01')).toHaveLength(1)
    expect(rowsOf(hist, 'REC-EVD-02')).toHaveLength(4)
    expect(batches.seal(SEGMENT, 'completed', to).status).toBe('duplicate')
    expect(rowsOf(hist, 'REC-EVD-01')).toHaveLength(1)
    db.close()
  })
})

// ————————————————————————— 一·D1、坏行不抛主循环：LIFE-04 行在库但不可读 → 拒写具名 —————————————————————————

describe('D1：segment_ref 目标行在库但坏（PORT-HIST 读面 corrupt-row）→ 不抛到主循环，拒写并具名', () => {
  it('payload 非 JSON：seal 不抛、state=refused（corrupt-life04-row）、EVD 零落库、问题日志留痕', async () => {
    const { ledger: db, hist } = await openStores('corrupt-nonjson')
    seedWorkSegment(hist, COMPANY, SEGMENT.ticket, SEGMENT.attempt)
    corruptSegmentRow(db, '{not-json')
    expectRefusedForCorruptRow(db, runBatch(assembleHarvestRecords({ ledger: db, company: COMPANY }).sink))
    db.close()
  })

  it('payload={}（信封合法但形状不合契约）：同样 refuse 具名，不冒充「未落库」也不落半套', async () => {
    const { ledger: db, hist } = await openStores('corrupt-shape')
    seedWorkSegment(hist, COMPANY, SEGMENT.ticket, SEGMENT.attempt)
    corruptSegmentRow(db, '{}')
    expectRefusedForCorruptRow(db, runBatch(assembleHarvestRecords({ ledger: db, company: COMPANY }).sink))
    db.close()
  })

  it('真机：坏行在场时录制不停在 pending——refused 具名可读、拍内零「收割异常」、收割计数照记、EVD 零落库', async () => {
    const stack = await createWorkStack('evd-corrupt-row', {}, {
      harvestRecordsOf: (ledger) => assembleHarvestRecords({ ledger, company: COMPANY }).sink,
    })
    try {
      const ticket = await createTicket(stack, 'V2 坏出工段行单')
      const hist = createHistFace(stack.ledger.db)
      seedWorkSegment(hist, COMPANY, ticket, 1)
      stack.ledger.db.prepare('UPDATE records SET payload = ? WHERE record_id = ?').run('{}', workSegmentRecordId(COMPANY, ticket, 1))
      const reports = await runTicks(stack, 2)
      expect(eventsNamed(stack.ledger, ticket, 'GATE_PASS')).toHaveLength(1)
      // 修前：recordTypeOf 抛 corrupt-row → 被 tick/phases 收割 try 兜成「收割异常 …corrupt-row」，
      // completed 不计、完成钩不报、录制停在 pending（无理由）；闸门判断面本身已过（GATE_PASS 已发）
      expect(reports.flatMap((report) => report.errors).filter((line) => line.startsWith('收割异常'))).toEqual([])
      expect(reports.map((report) => report.phases.harvest.completed)).toEqual([0, 1])
      const recordings = stack.engine.harvestRecordings
      expect(recordings).toHaveLength(1)
      expect(recordings[0]?.state).toBe('refused')
      expect(recordings[0]?.reasons.join('')).toContain('corrupt-life04-row')
      expect(evdRowCount(stack.ledger)).toBe(0)
    } finally {
      stack.ledger.close()
    }
  })
})

// ————————————————————————— 二、正常链路：segment_ref 指向真实 LIFE-04 行 —————————————————————————

describe('正常链路：出工段在库 → 批次落库，segment_ref＝life.ts 约定的真 LIFE-04 记录 id', () => {
  it('persisted；payload.segment_ref／idempotency_key.segment_ref 同指在库行；幂等键 subjectId 同源', async () => {
    const { ledger: db, hist } = await openStores('normal')
    seedWorkSegment(hist, COMPANY, SEGMENT.ticket, SEGMENT.attempt)
    const assembly = assembleHarvestRecords({ ledger: db, company: COMPANY })
    const { batches, problems } = runBatch(assembly.sink)

    const recording = batches.recordingOf(SEGMENT)
    expect(recording?.state).toBe('persisted')
    expect(recording?.reasons).toEqual([])
    expect(problems).toEqual([])
    const rows = rowsOf(hist, 'REC-EVD-01')
    expect(rows).toHaveLength(1)
    const payload = rows[0]?.payload as {
      segment_ref: { refType: string; refId: string; refVersion: string }
      idempotency_key: { segment_ref: { refId: string } }
    }
    expect(payload.segment_ref).toEqual({ refType: 'REC-LIFE-04', refId: REAL_ID, refVersion: '1.0.0' })
    expect(payload.idempotency_key.segment_ref.refId).toBe(REAL_ID)
    expect(payload.segment_ref.refId).not.toBe(DANGLING_ID)
    // 引用可解析：目标行真实在库且类型相符（跨记录不变量 §十五-2 机械可证）
    expect(hist.get(payload.segment_ref.refId, READ_CTX)?.recordType).toBe('REC-LIFE-04')
    const batchRow = rows[0]
    if (batchRow === undefined) throw new Error('REC-EVD-01 未落库')
    const row = db.db.prepare('SELECT idempotency_key FROM records WHERE record_id = ?').get(batchRow.recordId) as { idempotency_key: string }
    expect(JSON.parse(row.idempotency_key)[2]).toBe(REAL_ID)
    db.close()
  })

  it('形状钉死（单元·字面值，不从被测函数导出）：批次 id `REC-EVD-01.<单>.att<n>.<from>-<to>`；segment_ref.refId `rec-life-04:<公司>:<单>:<attempt>`', () => {
    expect(harvestBatchRecordId(SEGMENT, { from: 1000, to: 1500 })).toBe('REC-EVD-01.T-1.att1.1000-1500')
    // attempt 与区间两位各就其位（非拼接旧形 `rec-evd-01:<公司>:<单>:<attempt>`——无区间位）
    expect(harvestBatchRecordId({ ticket: 'T-1' as HarvestSegment['ticket'], attempt: 7 }, { from: 1, to: 2 })).toBe('REC-EVD-01.T-1.att7.1-2')
    expect(harvestSegmentRef(SEGMENT, COMPANY)).toEqual({ refType: 'REC-LIFE-04', refId: 'rec-life-04:demo:T-1:1', refVersion: '1.0.0' })
    expect(harvestSegmentRef(SEGMENT, COMPANY).refId).not.toBe(DANGLING_ID)
  })
})

// ————————————————————————— 三、双生产者收敛：真机栈只落一条区间键 EVD-01 —————————————————————————

describe('真机收敛：观察面（wire）＋封批面同栈 → 恰一条 EVD-01（区间键形），观察面无 EVD-01 写面', () => {
  it('成功收割：1 条 REC-EVD-01.<单>.att<n>.<from>-<to>，零 `rec-evd-01:` 观察面行；wire 无 harvest 方法', async () => {
    let wire: RecordWire | undefined
    let company: string | undefined
    const stack = await createWorkStack(
      'evd-converge',
      {},
      {
        recordsOf: (args) => {
          company = args.company
          wire = createRecordWire({ hist: createHistFace(args.ledger.db), company: args.company })
          return wire
        },
        harvestRecordsOf: (ledger) => assembleHarvestRecords({ ledger, company: COMPANY }).sink,
      },
    )
    try {
      if (wire === undefined || company === undefined) throw new Error('recordsOf 未被夹具调用（夹具契约破坏）')
      const ticket = await createTicket(stack, 'V2 双生产者收敛单')
      const hist = createHistFace(stack.ledger.db)
      seedWorkSegment(hist, COMPANY, ticket, 1)
      await runTicks(stack, 2)
      expect(eventsNamed(stack.ledger, ticket, 'GATE_PASS')).toHaveLength(1)

      // 唯一权威生产者＝封批面：恰一条，recordId 按「出工段×采集区间」导出（§0.4-5）
      const rows = hist.query({ company: COMPANY, type: 'REC-EVD-01' }, READ_CTX)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.recordId).toMatch(new RegExp(`^REC-EVD-01\\.${ticket}\\.att1\\.\\d+-\\d+$`))
      // 形状钉死（收尾加厚；旧形必红）：前缀字面＝出工段位（单号＋attempt），尾段＝采集区间两段数值，
      // 且与 payload.idempotency_key 的采集区间同源（ms→ISO 逐位相符）；观察面旧形 `rec-evd-01:` 不得出现
      const recordId = rows[0]?.recordId ?? ''
      const prefix = `REC-EVD-01.${ticket}.att1.`
      expect(recordId.startsWith(prefix)).toBe(true)
      expect(recordId.startsWith('rec-evd-01:')).toBe(false)
      const [fromText, toText, ...extra] = recordId.slice(prefix.length).split('-')
      expect(extra).toEqual([])
      expect(fromText).toMatch(/^\d+$/)
      expect(toText).toMatch(/^\d+$/)
      const payload = rows[0]?.payload as {
        segment_ref: { refId: string }
        idempotency_key: { collection_from: string; collection_to: string }
        collected_items: unknown[]
      }
      expect(payload.idempotency_key.collection_from).toBe(new Date(Number(fromText)).toISOString())
      expect(payload.idempotency_key.collection_to).toBe(new Date(Number(toText)).toISOString())
      // segment_ref 字面形＝life.ts 产物约定 `rec-life-04:<公司>:<单>:<attempt>`（非 `<单>@att<n>` 悬空形）
      expect(payload.segment_ref.refId).toBe(`rec-life-04:${COMPANY}:${ticket}:1`)
      expect(payload.segment_ref.refId).not.toBe(`${ticket}@att1`)
      expect(payload.collected_items).toHaveLength(4)
      const legacy = stack.ledger.db.prepare("SELECT COUNT(*) AS c FROM records WHERE record_id LIKE 'rec-evd-01:%'").get() as { c: number }
      expect(Number(legacy.c)).toBe(0)

      // 观察面已无 EVD-01 写面（不再有第二写者；LIFE-04 写面仍在）
      expect('harvest' in wire).toBe(false)
      expect(typeof wire.workSegment).toBe('function')
    } finally {
      stack.ledger.close()
    }
  })

  it('出工段未落（当前生产常态）：真机整批拒写零行，四要件判断面不受影响', async () => {
    const stack = await createWorkStack('evd-converge-neg', {}, {
      harvestRecordsOf: (ledger) => assembleHarvestRecords({ ledger, company: COMPANY }).sink,
    })
    try {
      const ticket = await createTicket(stack, 'V2 悬空止血单')
      await runTicks(stack, 2)
      expect(eventsNamed(stack.ledger, ticket, 'GATE_PASS')).toHaveLength(1)
      const hist = createHistFace(stack.ledger.db)
      expect(hist.query({ company: COMPANY, type: 'REC-EVD-01' }, READ_CTX)).toHaveLength(0)
      expect(hist.query({ company: COMPANY, type: 'REC-EVD-02' }, READ_CTX)).toHaveLength(0)
      // 库内零悬空：没有任何 EVD-01 行携带 `<单号>@att<n>` 形引用
      const dangling = stack.ledger.db
        .prepare("SELECT COUNT(*) AS c FROM records WHERE record_type = 'REC-EVD-01' AND payload LIKE ?")
        .get(`%${ticket}@att1%`) as { c: number }
      expect(Number(dangling.c)).toBe(0)
    } finally {
      stack.ledger.close()
    }
  })
})
