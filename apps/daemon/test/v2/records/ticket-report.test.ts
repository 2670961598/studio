/**
 * ticket-report —— FIX-05 拆单①「每 CLOSE 完备性报告」定向测试（五分类＋工号解析＋CLOSE 行为不变＋环形落点）
 *
 * 依据（实现单引用文档章节号）：docs/sentinel-logs/FIX05-差距分析-2026-12-02.md §二/§五-1/§六-5；
 * docs/v2/11 §一/§十四.1/§十五；docs/quality/governance/migration-modes.json（v2-records shadow）。
 *
 * 用例纪律：
 *   - 读面分类用例＝只读读面（hist.query/reconcile 两读方法的最小替身；断言只认报告事实）；
 *   - 落点/写面委托/CLOSE 行为用例＝真 SQLite 台账（openLedger，tmp 目录）＋真写面＋真回收相位体；
 *   - 五分类＝全齐／缺族／历史无记录（legacy-window）／不可判（undeterminable，task-201 P2）／坏行；
 *     变异面（缺件报全齐／不落报告／legacy 标记错／不可判折进 gapped·legacy／工号兜底首人）由
 *     「缺族」「legacy 不误标」「落报告」「不可判不折分类」「resolveTicketPerson」各组断言钉死。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHistFace, openLedger, type HistFace, type HistQuery, type HistReconcileDifference, type HistRecord } from '@studio-next/store'
import type { IssueRecord } from '@studio-next/contract'
import {
  CLOSE_REPORT_FAMILIES,
  CLOSE_REPORT_RING_SIZE,
  appendCloseReport,
  closeReportHeadKey,
  closeReportSlotKey,
  createRecordWire,
  emptyCloseReportsTally,
  listCloseReports,
  reconcileTicket,
  recordCloseReport,
  resolveTicketPerson,
  tallyCloseReport,
  type CloseReportKv,
  type TicketCloseReport,
  type TicketReconcileArgs,
} from '../../../src/engine/records/index.ts'
import { runRecycleTransitions, type WorkRecycleHost } from '../../../src/engine/work/transition.ts'

const COMPANY = 'demo'
const PERSON = 'ENG-1'
/** 记录面首写时刻（窗口起点代理）与派发时刻 */
const ISO_WINDOW_START = '2026-12-01T00:00:00.000Z'
const WINDOW_START = Date.parse(ISO_WINDOW_START)
const ISO_AT = '2026-12-10T00:00:00.000Z'
const AT = Date.parse(ISO_AT)
const EXPECTED_TYPES = CLOSE_REPORT_FAMILIES.map((f) => f.type)
const counters = { refused: 3, failed: 1, intake: 7 }

let rowSeq = 0
function row(recordType: string, recordId: string, subjectId: string | undefined, producedAt = ISO_WINDOW_START): HistRecord {
  rowSeq += 1
  return {
    recordId,
    recordType,
    producedAt: producedAt,
    effectiveState: 'effective',
    ...(subjectId !== undefined
      ? { idempotencyKey: { companyRef: COMPANY, recordType, subjectId, operationClass: 'work', requesterSequence: String(rowSeq) } }
      : {}),
    payload: {},
  } as unknown as HistRecord
}

/** 单 T1 全族合规行（WORK-10 除外——条件族） */
function fullRows(ticket = 'T1', person = PERSON): HistRecord[] {
  return [
    row('REC-WORK-01', `rec-work-01:${COMPANY}:${ticket}`, ticket),
    row('REC-WORK-02', `rec-work-02:${COMPANY}:${ticket}:1`, ticket),
    row('REC-WORK-03', `rec-work-03:${COMPANY}:${ticket}:1`, ticket),
    row('REC-WORK-04', `rec-work-04:${COMPANY}:${ticket}:1`, ticket),
    row('REC-WORK-05', `rec-work-05:${COMPANY}:${ticket}:1`, ticket),
    row('REC-WORK-06', `rec-work-06:${COMPANY}:${ticket}:1:M-01`, ticket),
    row('REC-WORK-08', `rec-work-08:${COMPANY}:${ticket}:1`, ticket),
    row('REC-WORK-09', `rec-work-09:${COMPANY}:${ticket}:1`, ticket),
    row('REC-WORK-12', `rec-work-12:${COMPANY}:${ticket}:1`, ticket),
    row('REC-LIFE-01', `rec-life-01:${COMPANY}:${person}:departments/研发部/工程师:1`, person),
    row('REC-LIFE-04', `rec-life-04:${COMPANY}:${ticket}:1`, ticket),
    row('REC-EVD-01', `REC-EVD-01.${ticket}.att1.100-200`, `${ticket}@att1`),
    row('REC-EVD-03', `rec-evd-03:${COMPANY}:${ticket}:1`, ticket),
    row('REC-EVD-04', `rec-evd-04:${COMPANY}:${ticket}:1`, ticket),
    row('REC-CAP-02', `rec-cap-02:${COMPANY}:${person}`, person),
    row('REC-AUTH-02', `rec-auth-02:${COMPANY}:${ticket}:1`, ticket),
    row('REC-MEM-03', `rec-mem-03:${COMPANY}:${ticket}:1`, ticket),
  ]
}

/** 只读读面替身：仅 query/reconcile 两读方法（本读面只用这两面） */
function fakeHist(rows: readonly HistRecord[], differences: readonly HistReconcileDifference[] = []): HistFace {
  return {
    query: (query: HistQuery) => rows.filter((r) => r.recordType === query.type),
    reconcile: () => ({ query: { company: COMPANY }, checked: rows.length, differences, settled: differences.length === 0, completedAt: ISO_AT, skippedUnknownCount: 0, skippedUnknownByType: {} }),
  } as unknown as HistFace
}

/** 报告入参基线（显式按契约类型标注：`firstDispatchAt: null`／`person: null` 为合法覆盖值） */
const ASSIGNED: TicketReconcileArgs['person'] = { id: PERSON, source: 'assignee' }
const inArgs: TicketReconcileArgs = { ticket: 'T1', attempt: 1, at: AT, firstDispatchAt: WINDOW_START + 1, dispatchCount: 1, person: ASSIGNED, assignee: PERSON }
const familyOf = (report: TicketCloseReport, type: string) => report.families.find((f) => f.type === type)!
const reportOf = (rows: readonly HistRecord[], over: Partial<TicketReconcileArgs> = {}, differences: readonly HistReconcileDifference[] = []) =>
  reconcileTicket({ hist: fakeHist(rows, differences), company: COMPANY, readContext: {} as never, counters }, { ...inArgs, ...over })

describe('ticket-report 读面 · 五分类', () => {
  it('全齐：族清单 18 类逐族在册，expected 族全 present、WORK-10 无回边不必备、证据 id＝在库记录 id', () => {
    const report = reportOf(fullRows())
    expect(report.classification).toBe('complete')
    expect(report.missing).toEqual([])
    expect(report.badRows).toEqual([])
    expect(report.legacyWindow).toBe(false)
    expect(report.window).toEqual({ firstDispatchAt: WINDOW_START + 1, recordsWindowStart: WINDOW_START, basis: 'first-dispatch-in-window' })
    expect(report.families.map((f) => f.type)).toEqual(EXPECTED_TYPES)
    for (const spec of CLOSE_REPORT_FAMILIES) {
      const family = familyOf(report, spec.type)
      if (spec.type === 'REC-WORK-10') {
        expect(family).toMatchObject({ expected: false, status: 'not-expected', recordIds: [] })
        continue
      }
      expect(family, spec.type).toMatchObject({ expected: true, status: 'present', effectiveStates: ['effective'] })
      expect(family.recordIds.length, spec.type).toBeGreaterThan(0)
    }
    expect(familyOf(report, 'REC-EVD-01').recordIds).toEqual(['REC-EVD-01.T1.att1.100-200'])
    expect(familyOf(report, 'REC-WORK-12').recordIds).toEqual([`rec-work-12:${COMPANY}:T1:1`])
    expect(familyOf(report, 'REC-CAP-02').recordIds).toEqual([`rec-cap-02:${COMPANY}:${PERSON}`])
  })

  it('缺族：缺件逐族点名＋拒写码来源（无生产者／无调用点／前件未落各归各类），legacy-window=false', () => {
    const rows = fullRows().filter(
      (r) => !['REC-WORK-06', 'REC-WORK-12', 'REC-LIFE-04', 'REC-EVD-01', 'REC-CAP-02', 'REC-AUTH-02'].includes(r.recordType),
    )
    const report = reportOf(rows)
    expect(report.classification).toBe('gapped')
    expect(report.legacyWindow).toBe(false)
    expect(report.missing).toEqual(['REC-WORK-06', 'REC-WORK-12', 'REC-LIFE-04', 'REC-EVD-01', 'REC-CAP-02', 'REC-AUTH-02'])
    expect(familyOf(report, 'REC-WORK-06')).toMatchObject({ status: 'missing', reason: { code: 'not-written', refusalCode: 'record-prereq-missing', ref: 'v2/11 §14.1' } })
    expect(familyOf(report, 'REC-WORK-12').reason?.code).toBe('no-caller')
    expect(familyOf(report, 'REC-LIFE-04').reason).toMatchObject({ code: 'prereq-pending', refusalCode: 'record-prereq-missing' })
    expect(familyOf(report, 'REC-EVD-01').reason?.source).toContain('harvest/records.ts')
    expect(familyOf(report, 'REC-CAP-02').reason).toMatchObject({ code: 'no-producer' })
    expect(familyOf(report, 'REC-CAP-02').reason?.refusalCode).toBeUndefined()
    expect(familyOf(report, 'REC-AUTH-02').reason?.code).toBe('no-producer')
    expect(familyOf(report, 'REC-WORK-01')).toMatchObject({ status: 'present' })
  })

  it('历史无记录：首派发早于记录面首写＝legacy-window；缺口仍逐族列出（应有生产者者归窗口，无生产者类不随窗口变）', () => {
    // 另一单的 WORK-01 定窗口起点；本单零行且首派发在窗口前
    const rows = [row('REC-WORK-01', `rec-work-01:${COMPANY}:T0`, 'T0', ISO_WINDOW_START)]
    const report = reportOf(rows, { ticket: 'T9', firstDispatchAt: WINDOW_START - 86_400_000 })
    expect(report.legacyWindow).toBe(true)
    expect(report.window.basis).toBe('first-dispatch-before-window')
    expect(report.window.recordsWindowStart).toBe(WINDOW_START)
    expect(report.classification).toBe('legacy-window')
    expect(report.missing).toEqual(EXPECTED_TYPES.filter((t) => t !== 'REC-WORK-10'))
    expect(report.families.filter((f) => f.status === 'present')).toEqual([])
    expect(familyOf(report, 'REC-WORK-01').reason?.code).toBe('legacy-window')
    expect(familyOf(report, 'REC-WORK-06').reason?.code).toBe('legacy-window')
    expect(familyOf(report, 'REC-CAP-02').reason?.code).toBe('no-producer')
    expect(familyOf(report, 'REC-LIFE-04').reason?.code).toBe('prereq-pending')
    expect(familyOf(report, 'REC-WORK-12').reason?.code).toBe('no-caller')
  })

  it('legacy 标记不错位：窗口内首派发的零行单＝真缺（gapped），不得标 legacy-window', () => {
    const rows = [row('REC-WORK-01', `rec-work-01:${COMPANY}:T0`, 'T0', ISO_WINDOW_START)]
    const report = reportOf(rows, { ticket: 'T2', firstDispatchAt: WINDOW_START + 5 })
    expect(report.legacyWindow).toBe(false)
    expect(report.classification).toBe('gapped')
    expect(report.missing.length).toBe(17)
    expect(familyOf(report, 'REC-WORK-01').reason?.code).toBe('not-written')
  })

  it('legacy 退路：无 DISPATCH 事件／无窗口时以「本单零行」判；有行即不标', () => {
    const none = reportOf([], { ticket: 'T3', firstDispatchAt: null })
    expect(none.legacyWindow).toBe(true)
    expect(none.window.basis).toBe('no-dispatch-event')
    const noWindow = reportOf([], { ticket: 'T3', firstDispatchAt: AT })
    expect(noWindow.legacyWindow).toBe(true)
    expect(noWindow.window.basis).toBe('no-records-window')
    const withRows = reportOf(fullRows(), { ticket: 'T1', firstDispatchAt: null })
    expect(withRows.legacyWindow).toBe(false)
    expect(withRows.classification).toBe('complete')
  })

  it('坏行：id 离约（幂等键归单）／重复／悬空引用／缺幂等主体 逐行具名；坏行优先于缺族', () => {
    const rows = fullRows()
    const idx = (type: string) => rows.findIndex((r) => r.recordType === type)
    rows[idx('REC-WORK-02')] = row('REC-WORK-02', `rec-work-02:${COMPANY}:T1@1`, 'T1')
    rows.push(row('REC-WORK-01', `rec-work-01:${COMPANY}:T1:v2`, 'T1'))
    const dangling: HistReconcileDifference = { kind: 'missing', recordId: 'REC-EVD-01.T1.att1.100-200', detail: 'segment_ref → REC-LIFE-04 未落库' }
    const report = reportOf(rows, {}, [dangling])
    expect(report.classification).toBe('bad-row')
    expect(familyOf(report, 'REC-WORK-02')).toMatchObject({
      status: 'bad-row',
      recordIds: [`rec-work-02:${COMPANY}:T1@1`],
      badRows: [{ recordId: `rec-work-02:${COMPANY}:T1@1`, issue: 'id-convention' }],
    })
    expect(familyOf(report, 'REC-EVD-01')).toMatchObject({
      status: 'bad-row',
      badRows: [{ recordId: 'REC-EVD-01.T1.att1.100-200', issue: 'missing: segment_ref → REC-LIFE-04 未落库' }],
    })
    const w01 = familyOf(report, 'REC-WORK-01')
    expect(w01.status).toBe('present')
    expect(w01.recordIds).toEqual([`rec-work-01:${COMPANY}:T1`])
    // 第二行＝同主体、id 离约（真表 record_id 主键不可能同 id）：id-convention 与 duplicate 两条具名并存
    expect(w01.badRows).toEqual([{ recordId: `rec-work-01:${COMPANY}:T1:v2`, issue: 'id-convention；duplicate×2' }])
    expect(report.badRows).toEqual([`rec-work-01:${COMPANY}:T1:v2`, `rec-work-02:${COMPANY}:T1@1`, 'REC-EVD-01.T1.att1.100-200'])
    // 缺幂等主体（行可按 id 归单）亦坏行
    const noSubject = reportOf([row('REC-WORK-01', `rec-work-01:${COMPANY}:T1`, undefined)])
    expect(familyOf(noSubject, 'REC-WORK-01').badRows?.[0]?.issue).toBe('idempotency-subject-missing')
    expect(noSubject.classification).toBe('bad-row')
  })

  it('条件族与归单主体：WORK-10 有回边才必备；工号不可判时 LIFE-01/CAP-02 标 undeterminable（不判齐不判缺）', () => {
    const noRework = reportOf(fullRows(), { dispatchCount: 1 })
    expect(familyOf(noRework, 'REC-WORK-10')).toMatchObject({ expected: false, status: 'not-expected' })
    const rework = reportOf(fullRows(), { dispatchCount: 2 })
    expect(familyOf(rework, 'REC-WORK-10')).toMatchObject({ expected: true, status: 'missing', reason: { code: 'no-producer' } })
    expect(rework.missing).toEqual(['REC-WORK-10'])
    expect(rework.classification).toBe('gapped')
    const noPerson = reportOf(fullRows(), { person: null, assignee: null })
    expect(familyOf(noPerson, 'REC-LIFE-01')).toMatchObject({ status: 'undeterminable', reason: { code: 'subject-unknown' } })
    expect(familyOf(noPerson, 'REC-CAP-02').status).toBe('undeterminable')
    expect(noPerson.undeterminable).toEqual(['REC-LIFE-01', 'REC-CAP-02'])
    expect(noPerson.missing).toEqual([])
  })

  it('不可判不折分类（task-201 P2）：人域不可判 → 分类 undeterminable（非 complete／非 gapped／非 legacy-window）；并存缺族仍在 missing；坏行仍最高', () => {
    // 其余全齐、仅人域不可判 → 既不判齐（complete）也不判缺（gapped）
    const onlyPerson = reportOf(fullRows(), { person: null, assignee: null })
    expect(onlyPerson.classification).toBe('undeterminable')
    expect(onlyPerson).toMatchObject({ person: null, assignee: null, undeterminable: ['REC-LIFE-01', 'REC-CAP-02'], missing: [], badRows: [] })
    // 工号缺位＋其余全缺（无派发事件＝窗口退路）：缺族逐族点名（15 族），人域族另列——分类取 undeterminable 不折 legacy-window；
    // legacyWindow 位与 window.basis 仍可审（欠账事实不丢）
    const nothing = reportOf([], { ticket: 'T3', person: null, assignee: null, firstDispatchAt: null })
    expect(nothing.classification).toBe('undeterminable')
    expect(nothing.legacyWindow).toBe(true)
    expect(nothing.window.basis).toBe('no-dispatch-event')
    expect(nothing.missing).toEqual(EXPECTED_TYPES.filter((t) => t !== 'REC-WORK-10' && t !== 'REC-LIFE-01' && t !== 'REC-CAP-02'))
    expect(nothing.undeterminable).toEqual(['REC-LIFE-01', 'REC-CAP-02'])
    expect(familyOf(nothing, 'REC-WORK-01').reason?.code).toBe('legacy-window')
    // 坏行优先于不可判（现行违例最高）
    const rows = fullRows()
    rows.push(row('REC-WORK-01', `rec-work-01:${COMPANY}:T1:v2`, 'T1'))
    const bad = reportOf(rows, { person: null, assignee: null })
    expect(bad.classification).toBe('bad-row')
    expect(bad.undeterminable).toEqual(['REC-LIFE-01', 'REC-CAP-02'])
  })

  it('工号解析 resolveTicketPerson：work_records.person_id（本 attempt 段优先）> 平台 assignee > null；零名册输入不兜底首人', () => {
    const seg = (person_id: string, attempt: number) => ({ person_id, attempt })
    // 有工时记录：实际执行者胜出，即使平台另有指派（指派≠执行——由报告 assignee 字段并列可见）
    expect(resolveTicketPerson({ workRecords: [seg('AGENT-1', 1), seg('AGENT-2', 2), seg('AGENT-3', 3)], assignee: 'AGENT-9', attempt: 2 })).toEqual({ id: 'AGENT-2', source: 'work-record' })
    // 本 attempt 无段（attempt 号越界／回边后编号漂移）：退最近一段，不退 assignee
    expect(resolveTicketPerson({ workRecords: [seg('AGENT-1', 1), seg('AGENT-2', 2)], assignee: 'AGENT-9', attempt: 7 })).toEqual({ id: 'AGENT-2', source: 'work-record' })
    // 无工时记录：平台 assignee（拆单路径落值）是唯一来源
    expect(resolveTicketPerson({ workRecords: [], assignee: 'AGENT-2', attempt: 1 })).toEqual({ id: 'AGENT-2', source: 'assignee' })
    // 两者皆无：不可判——null，不落到任何缺省人
    expect(resolveTicketPerson({ workRecords: [], assignee: null, attempt: 1 })).toBeNull()
    expect(resolveTicketPerson({ workRecords: [], assignee: '', attempt: 1 })).toBeNull()
  })

  it('归单前缀碰撞（返工）：无后缀族 WORK-01／CAP-02 按主体段精确比对——PROJ-1 不命中 PROJ-12、ENG-1 不命中 ENG-10', () => {
    const work01 = (ticket: string) => row('REC-WORK-01', `rec-work-01:${COMPANY}:${ticket}`, ticket)
    const cap02 = (person: string) => row('REC-CAP-02', `rec-cap-02:${COMPANY}:${person}`, person)
    // 他单在库、本单无行 → 必 missing（原 bug：startsWith 命中他单行报 present＋他单 recordId）
    const onlyOther = reportOf([work01('PROJ-12'), cap02('ENG-10')], { ticket: 'PROJ-1', person: ASSIGNED, assignee: PERSON })
    expect(familyOf(onlyOther, 'REC-WORK-01')).toMatchObject({ status: 'missing', recordIds: [], reason: { code: 'not-written' } })
    expect(familyOf(onlyOther, 'REC-CAP-02')).toMatchObject({ status: 'missing', recordIds: [] })
    expect(onlyOther.badRows).toEqual([])
    // 两单共存 → 各归各：本单 present 恰一条、零坏行、不降 bad-row（原 bug：duplicate×2 误判）
    const coexist = reportOf([work01('PROJ-1'), work01('PROJ-12'), cap02('ENG-1'), cap02('ENG-10')], { ticket: 'PROJ-1', person: ASSIGNED, assignee: PERSON })
    expect(familyOf(coexist, 'REC-WORK-01')).toMatchObject({ status: 'present', recordIds: [`rec-work-01:${COMPANY}:PROJ-1`] })
    expect(familyOf(coexist, 'REC-WORK-01').badRows).toBeUndefined()
    expect(familyOf(coexist, 'REC-CAP-02')).toMatchObject({ status: 'present', recordIds: [`rec-cap-02:${COMPANY}:ENG-1`] })
    expect(familyOf(coexist, 'REC-CAP-02').badRows).toBeUndefined()
    expect(coexist.badRows).toEqual([])
    expect(coexist.classification).toBe('gapped')
    // 反向：查 PROJ-12 亦不命中 PROJ-1 的行；链族（尾冒号定界）与 EVD-01（`.att` 定界）同不碰撞
    const reverse = reportOf([work01('PROJ-1'), row('REC-WORK-02', `rec-work-02:${COMPANY}:PROJ-1:1`, 'PROJ-1'), row('REC-EVD-01', 'REC-EVD-01.PROJ-1.att1.1-2', 'PROJ-1@att1')], { ticket: 'PROJ-12' })
    expect(reverse.badRows).toEqual([])
    expect(familyOf(reverse, 'REC-WORK-01').status).toBe('missing')
    expect(familyOf(reverse, 'REC-WORK-02').status).toBe('missing')
    expect(familyOf(reverse, 'REC-EVD-01').status).toBe('missing')
    // 真坏行仍判：幂等键归单而 id 离约 → id-convention（精确比对不放松坏行判定）
    const deviant = reportOf([work01('PROJ-1'), row('REC-WORK-01', `rec-work-01:${COMPANY}:PROJ-1:v2`, 'PROJ-1')], { ticket: 'PROJ-1' })
    expect(deviant.classification).toBe('bad-row')
    expect(familyOf(deviant, 'REC-WORK-01').badRows).toEqual([{ recordId: `rec-work-01:${COMPANY}:PROJ-1:v2`, issue: 'id-convention；duplicate×2' }])
  })

  it('报告元字段与计数器快照：schema/公司/单/attempt/at/序；计数器为拷贝快照', () => {
    const report = reportOf(fullRows())
    expect(report).toMatchObject({ schema: 'records.close-report/1', company: COMPANY, ticket: 'T1', attempt: 1, at: AT, counters })
    expect(report.counters).not.toBe(counters)
    expect(report.seq).toBeUndefined()
  })
})

// ————————————————————————— 真台账：落点（daemon_kv 环形）＋写面委托 —————————————————————————

const root = mkdtempSync(path.join(tmpdir(), 'sn-ticket-report-'))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function reportStub(ticket: string): TicketCloseReport {
  return {
    schema: 'records.close-report/1', company: COMPANY, ticket, attempt: 1, at: AT,
    classification: 'complete', legacyWindow: false,
    window: { firstDispatchAt: AT, recordsWindowStart: AT, basis: 'first-dispatch-in-window' },
    person: ASSIGNED, assignee: PERSON,
    families: [], missing: [], undeterminable: [], badRows: [], counters: {},
  }
}

describe('ticket-report 落点 · daemon_kv 环形键（保留最近 N 条）', () => {
  it('写 N+3 份只留最近 N 份（新→旧、seq 连续）；单键＝单份报告', () => {
    const ledger = openLedger(path.join(root, 'ring.sqlite'))
    for (let i = 0; i < CLOSE_REPORT_RING_SIZE + 3; i += 1) {
      const stored = appendCloseReport(ledger, reportStub(`T${i}`))
      expect(stored.seq).toBe(i)
    }
    const listed = listCloseReports(ledger, COMPANY)
    expect(listed.length).toBe(CLOSE_REPORT_RING_SIZE)
    expect(listed[0]).toMatchObject({ ticket: `T${CLOSE_REPORT_RING_SIZE + 2}`, seq: CLOSE_REPORT_RING_SIZE + 2 })
    expect(listed[listed.length - 1]).toMatchObject({ ticket: 'T3', seq: 3 })
    expect(JSON.parse(ledger.kvGet(closeReportHeadKey(COMPANY))!)).toEqual({ seq: CLOSE_REPORT_RING_SIZE + 3 })
    expect(JSON.parse(ledger.kvGet(closeReportSlotKey(COMPANY, 0))!).ticket).toBe(`T${CLOSE_REPORT_RING_SIZE}`)
    expect(listCloseReports(ledger, COMPANY, 2).map((r) => r.ticket)).toEqual([`T${CLOSE_REPORT_RING_SIZE + 2}`, `T${CLOSE_REPORT_RING_SIZE + 1}`])
  })

  it('无报告＝空表；坏槽/断档即止（不伪造连续性）', () => {
    const ledger = openLedger(path.join(root, 'ring-empty.sqlite'))
    expect(listCloseReports(ledger, COMPANY)).toEqual([])
    appendCloseReport(ledger, reportStub('T1'))
    ledger.kvSet(closeReportHeadKey(COMPANY), JSON.stringify({ seq: 3 }))
    expect(listCloseReports(ledger, COMPANY).map((r) => r.ticket)).toEqual([])
  })

  it('挂点 recordCloseReport：读面异常折 ok:false 不抛；成功落 kv＋日志行；计数器分类累加', () => {
    const ledger = openLedger(path.join(root, 'hook.sqlite'))
    const lines: string[] = []
    const failing = recordCloseReport({
      records: { reconcileTicket: () => { throw new Error('hist 不可读') } },
      kv: ledger, ticket: 'T1', attempt: 1, at: AT, firstDispatchAt: AT, dispatchCount: 1, person: ASSIGNED, assignee: PERSON, log: (l) => lines.push(l),
    })
    expect(failing).toEqual({ ok: false, reason: 'hist 不可读' })
    expect(listCloseReports(ledger, COMPANY)).toEqual([])

    const stub = { ...reportStub('T1'), classification: 'gapped' as const, missing: ['REC-CAP-02', 'REC-AUTH-02'] }
    const ok = recordCloseReport({
      records: { reconcileTicket: () => stub },
      kv: ledger, ticket: 'T1', attempt: 1, at: AT, firstDispatchAt: AT, dispatchCount: 1, person: ASSIGNED, assignee: PERSON, log: (l) => lines.push(l),
    })
    expect(ok.ok).toBe(true)
    expect(listCloseReports(ledger, COMPANY)[0]).toMatchObject({ ticket: 'T1', seq: 0, classification: 'gapped' })
    // 日志行：成功＝主结果行＋耗时行（E 观测）各 1，主结果行在前；失败＝仅耗时行（ok=false，现行无主结果行）
    const mainLines = lines.filter((l) => l.startsWith('[records] CLOSE 完备性 '))
    expect(mainLines).toHaveLength(1)
    expect(mainLines[0]).toContain('[records] CLOSE 完备性 T1@1：gapped（工号=ENG-1(assignee)；平台指派=同工号；缺 2 族 CAP-02,AUTH-02')
    const timingLines = lines.filter((l) => l.startsWith('[close-report] '))
    expect(timingLines).toEqual([
      expect.stringMatching(/^\[close-report\] ticket=T1 attempt=1 totalMs=\d+ r6Ms=- r7Ms=- r8Ms=- families=18 rows=- checked=- ok=false reason=hist 不可读$/),
      expect.stringMatching(/^\[close-report\] ticket=T1 attempt=1 totalMs=\d+ r6Ms=- r7Ms=- r8Ms=\d+ families=18 rows=- checked=- ok=true$/),
    ])
    expect(lines.indexOf(mainLines[0]!)).toBeLessThan(lines.indexOf(timingLines[1]!))

    const tally = emptyCloseReportsTally()
    tallyCloseReport(tally, failing)
    tallyCloseReport(tally, ok)
    tallyCloseReport(tally, { ok: true, report: { ...stub, classification: 'legacy-window' } })
    tallyCloseReport(tally, { ok: true, report: { ...stub, classification: 'undeterminable', undeterminable: ['REC-CAP-02'] } })
    tallyCloseReport(tally, { ok: true, report: { ...stub, classification: 'bad-row' } })
    tallyCloseReport(tally, { ok: true, report: { ...stub, classification: 'complete' } })
    // 五分类互斥（和＝generated）＋失败单列
    expect(tally).toEqual({ generated: 5, complete: 1, gapped: 1, legacyWindow: 1, undeterminable: 1, badRow: 1, failed: 1 })
    expect(tally.complete + tally.gapped + tally.legacyWindow + tally.undeterminable + tally.badRow).toBe(tally.generated)

    // 不可判报告的日志行：工号=不可判，不可判族点名，缺族另列
    const undetermined = recordCloseReport({
      records: {
        reconcileTicket: () => ({ ...stub, classification: 'undeterminable', missing: ['REC-WORK-12'], undeterminable: ['REC-LIFE-01', 'REC-CAP-02'], person: null, assignee: null }),
      },
      kv: ledger, ticket: 'T9', attempt: 1, at: AT, firstDispatchAt: null, dispatchCount: 0, person: null, assignee: null, log: (l) => lines.push(l),
    })
    expect(undetermined.ok).toBe(true)
    expect(lines[lines.length - 2]).toContain('[records] CLOSE 完备性 T9@1：undeterminable（工号=不可判；平台指派=无；缺 1 族 WORK-12；不可判 2 族 LIFE-01,CAP-02')
    expect(lines[lines.length - 1]).toMatch(/^\[close-report\] ticket=T9 attempt=1 totalMs=\d+ .+ ok=true$/)
  })

  it('E 分段耗时行（只观测）：可控假钟——r6/r7/r8/rows/checked/ok 一行机器可读；单段 ≥1s 另出 slow 行；失败行含 reason；计时值不进报告/台账', () => {
    // 可控假钟（不睡真时间）：段耗时＝假钟步进；用例内替换 performance.now，finally 复原
    let clock = 0
    const realNow = performance.now
    performance.now = () => clock
    try {
      const rows = fullRows()
      const hist = {
        query: (query: HistQuery) => {
          clock += 5
          return rows.filter((r) => r.recordType === query.type)
        },
        reconcile: () => {
          clock += 1_200
          return { query: { company: COMPANY }, checked: rows.length, differences: [], settled: true, completedAt: ISO_AT, skippedUnknownCount: 0, skippedUnknownByType: {} }
        },
      } as unknown as HistFace
      const kv: CloseReportKv = { kvGet: () => null, kvSet: () => { clock += 20 } }
      const lines: string[] = []
      const records = { reconcileTicket: (args: TicketReconcileArgs): TicketCloseReport => reconcileTicket({ hist, company: COMPANY, readContext: {} as never, counters }, args) }
      const base = { records, kv, at: AT, firstDispatchAt: AT, dispatchCount: 1, person: ASSIGNED, assignee: PERSON } as const
      const withLog = { ...base, log: (l: string): void => { lines.push(l) } }
      const ok = recordCloseReport({ ...withLog, ticket: 'T1', attempt: 3 })
      if (!ok.ok) throw new Error(`期望成功，实际失败：${ok.reason}`)
      // R6＝18 族×5ms＝90；R7＝1200（≥1s → 另出 slow 行）；R8＝kvSet×2×20＝40；total＝1330
      expect(lines).toHaveLength(3)
      expect(lines[0]).toMatch(/^\[records\] CLOSE 完备性 T1@3：complete（/)
      expect(lines[1]).toBe('[close-report] ticket=T1 attempt=3 totalMs=1330 r6Ms=90 r7Ms=1200 r8Ms=40 families=18 rows=17 checked=17 ok=true')
      expect(lines[2]).toBe('[close-report] slow ticket=T1 attempt=3 segment=r7 ms=1200')
      // 计时值只进日志：报告无 timings 键、报告序列化不含计时字段
      expect(ok.report).not.toHaveProperty('timings')
      expect(JSON.stringify(ok.report)).not.toMatch(/Ms=|timings/)

      // 失败路径：R6 第 3 族抛 → 耗时行仍出（r6 未完成＝-，不补 0）、带单行化 reason；无主结果行、无 slow 行
      clock = 0
      lines.length = 0
      const brokenHist = {
        ...hist,
        query: (query: HistQuery): HistRecord[] => {
          clock += 5
          if (query.type === 'REC-WORK-03') throw new Error('hist 坏行\n不可解码')
          return rows.filter((r) => r.recordType === query.type)
        },
      } as unknown as HistFace
      const failing = recordCloseReport({
        ...withLog,
        records: { reconcileTicket: (args: TicketReconcileArgs): TicketCloseReport => reconcileTicket({ hist: brokenHist, company: COMPANY, readContext: {} as never, counters }, args) },
        ticket: 'T2', attempt: 2,
      })
      expect(failing).toEqual({ ok: false, reason: 'hist 坏行\n不可解码' })
      expect(lines).toEqual(['[close-report] ticket=T2 attempt=2 totalMs=15 r6Ms=- r7Ms=- r8Ms=- families=18 rows=- checked=- ok=false reason=hist 坏行 不可解码'])

      // 未注入 log＝零输出零行为变；观测行出口抛异常不改变挂点结果（主结果行照常、ok 不变）
      expect(recordCloseReport({ ...base, ticket: 'T3', attempt: 1 }).ok).toBe(true)
      const lines2: string[] = []
      const throwing = recordCloseReport({
        ...base, ticket: 'T4', attempt: 1,
        log: (l) => {
          if (l.startsWith('[close-report]')) throw new Error('观测出口故障')
          lines2.push(l)
        },
      })
      expect(throwing.ok).toBe(true)
      expect(lines2).toHaveLength(1)
      expect(lines2[0]).toMatch(/^\[records\] CLOSE 完备性 T4@1：/)
    } finally {
      performance.now = realNow
    }
  })

  it('写面委托（真 hist）：空库＝no-records-window 全缺；另单 WORK-01 定窗口后，窗口内单 gapped、窗口前单 legacy-window', () => {
    const ledger = openLedger(path.join(root, 'wire.sqlite'))
    const hist = createHistFace(ledger.db)
    const wire = createRecordWire({ hist, company: COMPANY })
    const empty = wire.reconcileTicket({ ticket: 'A', attempt: 1, at: AT, firstDispatchAt: AT, dispatchCount: 1, person: ASSIGNED, assignee: PERSON })
    expect(empty).toMatchObject({ classification: 'legacy-window', legacyWindow: true, window: { basis: 'no-records-window' }, counters: wire.counters })
    expect(empty.missing.length).toBe(17)
    expect(familyOf(empty, 'REC-CAP-02').reason?.code).toBe('no-producer')

    const issue = { id: 'T0', title: '窗口锚', state: '已交付', updated: ISO_WINDOW_START, assignee: PERSON } as IssueRecord
    expect(wire.intake({ issue, at: WINDOW_START, actor: PERSON, source: 'test.ticket-report' })).toMatchObject({ ok: true })
    const inWindow = wire.reconcileTicket({ ticket: 'T2', attempt: 1, at: AT, firstDispatchAt: WINDOW_START + 1, dispatchCount: 1, person: ASSIGNED, assignee: PERSON })
    expect(inWindow).toMatchObject({ classification: 'gapped', legacyWindow: false, window: { recordsWindowStart: WINDOW_START, basis: 'first-dispatch-in-window' } })
    expect(familyOf(inWindow, 'REC-WORK-01').reason?.code).toBe('not-written')
    const preWindow = wire.reconcileTicket({ ticket: 'T1', attempt: 1, at: AT, firstDispatchAt: WINDOW_START - 1, dispatchCount: 1, person: ASSIGNED, assignee: PERSON })
    expect(preWindow).toMatchObject({ classification: 'legacy-window', legacyWindow: true, window: { basis: 'first-dispatch-before-window' } })
    expect(familyOf(preWindow, 'REC-WORK-01').reason?.code).toBe('legacy-window')
    // 锚单自身：WORK-01 在库 present（id 精确归单，不误配 T 前缀）
    const anchor = wire.reconcileTicket({ ticket: 'T0', attempt: 1, at: AT, firstDispatchAt: WINDOW_START, dispatchCount: 1, person: ASSIGNED, assignee: PERSON })
    expect(familyOf(anchor, 'REC-WORK-01')).toMatchObject({ status: 'present', recordIds: [`rec-work-01:${COMPANY}:T0`] })
    // 真写面 id 形态（drafts.ts workIntakeDraft：`rec-work-01:<co>:<ticket>` 无后缀）：PROJ-1 与 PROJ-12 共存，
    // 查 PROJ-1 恰归 PROJ-1 一行（返工前 startsWith 命中两行→误判 duplicate×2 降 bad-row）
    const issueOf = (id: string): IssueRecord => ({ id, title: '碰撞', state: '新单', updated: ISO_AT, assignee: PERSON } as IssueRecord)
    expect(wire.intake({ issue: issueOf('PROJ-12'), at: WINDOW_START + 10, actor: PERSON, source: 'test.ticket-report' })).toMatchObject({ ok: true })
    const onlyOther = wire.reconcileTicket({ ticket: 'PROJ-1', attempt: 1, at: AT, firstDispatchAt: WINDOW_START + 1, dispatchCount: 1, person: ASSIGNED, assignee: PERSON })
    expect(familyOf(onlyOther, 'REC-WORK-01')).toMatchObject({ status: 'missing', recordIds: [] })
    expect(wire.intake({ issue: issueOf('PROJ-1'), at: WINDOW_START + 20, actor: PERSON, source: 'test.ticket-report' })).toMatchObject({ ok: true })
    const coexist = wire.reconcileTicket({ ticket: 'PROJ-1', attempt: 1, at: AT, firstDispatchAt: WINDOW_START + 1, dispatchCount: 1, person: ASSIGNED, assignee: PERSON })
    expect(familyOf(coexist, 'REC-WORK-01')).toMatchObject({ status: 'present', recordIds: [`rec-work-01:${COMPANY}:PROJ-1`] })
    expect(familyOf(coexist, 'REC-WORK-01').badRows).toBeUndefined()
    expect(coexist.badRows).toEqual([])
    expect(coexist.classification).toBe('gapped')
  })
})

// ————————————————————————— CLOSE 行为不变（回收相位体） —————————————————————————

const issue = { id: 'T1', title: '回收', state: '已交付', updated: ISO_AT, assignee: PERSON } as IssueRecord

function recycleHost(closeReport: WorkRecycleHost['closeReport']): { host: WorkRecycleHost; calls: string[] } {
  const calls: string[] = []
  const host = {
    platform: { issues: { get: async () => issue } },
    syncMirror: () => {},
    emit: (name: string) => {
      calls.push(`emit:${name}`)
      return { event: name }
    },
    attemptOf: () => 1,
    now: () => AT,
    flowOf: () => undefined,
    errors: [],
    actionResults: [],
    onMutation: () => {},
    defaultLane: 'core',
    releaseLane: () => {},
    revokeCredential: () => false,
    ...(closeReport !== undefined ? { closeReport } : {}),
  } as unknown as WorkRecycleHost
  return { host, calls }
}

describe('runRecycleTransitions · CLOSE 前完备性报告挂点（shadow 不阻断）', () => {
  it('挂点缺席：CLOSE 照常、零错误（既有行为零变）', async () => {
    const { host, calls } = recycleHost(undefined)
    expect(await runRecycleTransitions(host, [{ type: 'recycle', ticket: 'T1' } as never])).toBe(1)
    expect(calls).toEqual(['emit:CLOSE'])
    expect(host.errors).toEqual([])
    expect(host.actionResults).toEqual([{ ticket: 'T1', actionType: 'recycle', ok: true, detail: 'lane=core 释放' }])
  })

  it('报告成功：挂点在 CLOSE 前被调（ticket/attempt/载体同源），CLOSE 照常、零错误', async () => {
    const seen: unknown[] = []
    const { host, calls } = recycleHost((input) => {
      seen.push({ ...input, callsSoFar: [...calls] })
      return { ok: true, report: reportStub('T1') }
    })
    expect(await runRecycleTransitions(host, [{ type: 'recycle', ticket: 'T1' } as never])).toBe(1)
    expect(calls).toEqual(['emit:CLOSE'])
    expect(seen[0]).toMatchObject({ ticket: 'T1', attempt: 1, carrier: issue, callsSoFar: [] })
    expect(host.errors).toEqual([])
  })

  it('报告失败（ok:false／抛异常）：只进 errors 明报，CLOSE 仍落账', async () => {
    const failed = recycleHost(() => ({ ok: false, reason: 'daemon_kv 写失败' }))
    expect(await runRecycleTransitions(failed.host, [{ type: 'recycle', ticket: 'T1' } as never])).toBe(1)
    expect(failed.calls).toEqual(['emit:CLOSE'])
    expect(failed.host.errors).toEqual(['CLOSE 完备性报告失败 T1：daemon_kv 写失败'])
    expect(failed.host.actionResults.map((r) => r.ok)).toEqual([true])

    const thrown = recycleHost(() => {
      throw new Error('boom')
    })
    expect(await runRecycleTransitions(thrown.host, [{ type: 'recycle', ticket: 'T1' } as never])).toBe(1)
    expect(thrown.calls).toEqual(['emit:CLOSE'])
    expect(thrown.host.errors).toEqual(['CLOSE 完备性报告失败 T1：boom'])
  })
})
