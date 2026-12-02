/**
 * ticket-report-wiring —— FIX-05① 返工：tick 报告接线定向测试（独立复审阻断项 3：接线零覆盖）
 *
 * 依据：docs/sentinel-logs/FIX05-差距分析-2026-12-02.md §五-1／§九（tick 报告 `recycle.closeReports`）；
 * docs/v2/11 §一／§十五。
 *
 * 钉死的接线（变异面：state-diff 不注入挂点／run.ts 不输出 closeReports 必须转红）：
 *   state-diff 闭包（首派发＝该单首条 DISPATCH 事件 ts／派发计数＝DISPATCH 事件数／工号＝平台单 assignee）
 *   → work/transition.ts CLOSE 前挂点 → records/ticket-report.ts 读面 → daemon_kv 环形键
 *   → 拍尾拷入 tick 报告 `recycle.closeReports`。
 *
 * 用例纪律（V2 新套件）：真 SQLite 台账＋真引擎＋fake 外部端口（fixtures/work-stack.ts）；记录端口为真写面
 * （createRecordWire），仅包一层入参捕获（断言闭包取值）；断言只认 tick 报告与库内事实。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { createHistFace } from '@studio-next/store'
import type { TickReport } from '../../../src/engine/engine.ts'
import {
  closeReportHeadKey,
  createRecordWire,
  listCloseReports,
  type TicketCloseReport,
  type TicketReconcileArgs,
} from '../../../src/engine/records/index.ts'
import { DEMO_SNAPSHOT } from '../../../src/assembly/demo/demo-snapshot.ts'
import { createTicket, createWorkStack, disposeWorkStacks, eventsNamed, runTicks, tick, type WorkTestStack } from './fixtures/work-stack.ts'

afterAll(async () => {
  await disposeWorkStacks()
})

const COMPANY = DEMO_SNAPSHOT.slug
const EMPTY_TALLY = { generated: 0, complete: 0, gapped: 0, legacyWindow: 0, badRow: 0, failed: 0 }
const familyOf = (report: TicketCloseReport, type: string) => report.families.find((f) => f.type === type)!
const firstDispatchOf = (stack: WorkTestStack, ticket: string) => eventsNamed(stack.ledger, ticket, 'DISPATCH')[0]!

/** 真记录写面＋入参捕获层（只捕获 `reconcileTicket` 入参——闭包取值的可观测缝；其余面原样委托） */
function capturingWire(ledger: WorkTestStack['ledger'], seen: TicketReconcileArgs[]) {
  const wire = createRecordWire({ hist: createHistFace(ledger.db), company: COMPANY })
  return {
    ...wire,
    reconcileTicket: (args: TicketReconcileArgs): TicketCloseReport => {
      seen.push(args)
      return wire.reconcileTicket(args)
    },
  }
}

/** 推拍到 CLOSE 落账为止（上限内未 CLOSE＝夹具前提破坏，直接红） */
async function runUntilClosed(stack: WorkTestStack, ticket: string): Promise<TickReport[]> {
  const reports: TickReport[] = []
  for (let i = 0; i < 12 && eventsNamed(stack.ledger, ticket, 'CLOSE').length === 0; i += 1) reports.push(await tick(stack))
  expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(1)
  return reports
}

describe('tick 报告接线 · state-diff 闭包 → CLOSE 挂点 → daemon_kv → recycle.closeReports', () => {
  it('真栈 CLOSE：闭包取值（首派发 ts／派发计数／工号＝assignee）入报告，报告落 kv，本拍 recycle.closeReports 计数', async () => {
    const seen: TicketReconcileArgs[] = []
    const stack = await createWorkStack('fix05-wire-ok', {}, { recordsOf: ({ ledger }) => capturingWire(ledger, seen) })
    const ticket = await createTicket(stack, 'FIX-05① 接线单')
    await stack.platform.issues.setField(ticket, 'assignee', 'AGENT-7') // 工号取平台单 assignee（闭包取值面）
    const reports = await runUntilClosed(stack, ticket)
    const closeTick = reports.find((r) => r.phases.recycle.closeReports !== undefined)

    // ① 拍报告：仅 CLOSE 拍出现 closeReports（零 CLOSE 拍字段缺席——golden 不加字段）
    expect(reports.filter((r) => r.phases.recycle.closeReports !== undefined)).toHaveLength(1)
    expect(closeTick).toBeDefined()
    expect(closeTick!.phases.recycle.recycled).toBeGreaterThan(0)
    expect(closeTick!.phases.recycle.closeReports).toEqual({ ...EMPTY_TALLY, generated: 1, gapped: 1 })
    expect(closeTick!.errors).toEqual([])
    for (const r of reports.filter((r) => r !== closeTick)) expect(r.phases.recycle).toEqual({ recycled: r.phases.recycle.recycled })

    // ② 闭包取值：首派发＝首条 DISPATCH 事件 ts；派发计数＝DISPATCH 事件数；工号＝平台单 assignee
    const dispatches = eventsNamed(stack.ledger, ticket, 'DISPATCH')
    expect(dispatches.length).toBeGreaterThanOrEqual(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ ticket, firstDispatchAt: firstDispatchOf(stack, ticket).ts, dispatchCount: dispatches.length })
    expect(seen[0]!.person).toBe('AGENT-7')

    // ③ daemon_kv：恰一份、主体/窗口同源；WORK-01 在库 present、无回边单 WORK-10 不必备、工号已知不判 undeterminable
    const stored = listCloseReports(stack.ledger, COMPANY)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ ticket, seq: 0, classification: 'gapped', window: { firstDispatchAt: dispatches[0]!.ts } })
    expect(stored[0]!.attempt).toBe(seen[0]!.attempt)
    expect(stored[0]!.at).toBe(seen[0]!.at)
    expect(familyOf(stored[0]!, 'REC-WORK-01')).toMatchObject({ status: 'present', recordIds: [`rec-work-01:${COMPANY}:${ticket}`] })
    expect(familyOf(stored[0]!, 'REC-WORK-10')).toMatchObject({ expected: false, status: 'not-expected' })
    expect(familyOf(stored[0]!, 'REC-CAP-02')).toMatchObject({ status: 'missing', reason: { code: 'no-producer' } })
    expect(familyOf(stored[0]!, 'REC-LIFE-01').status).toBe('missing')
    expect(stored[0]!.badRows).toEqual([])
    expect(JSON.parse(stack.ledger.kvGet(closeReportHeadKey(COMPANY))!)).toEqual({ seq: 1 })

    // ④ CLOSE 照常（shadow 不阻断）：恰一次 CLOSE、零 errors
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(1)
  })

  it('有回边单：两次 DISPATCH → 闭包派发计数 2、首派发仍取首条；报告 WORK-10 转必备并点名', async () => {
    const seen: TicketReconcileArgs[] = []
    const stack = await createWorkStack('fix05-wire-rework', { stallAfterMs: 1, stallKillAfterAlarms: 2, breakerThreshold: 2 }, { recordsOf: ({ ledger }) => capturingWire(ledger, seen) })
    stack.mode.value = 'stalled'
    const ticket = await createTicket(stack, 'FIX-05① 回边单')
    await runTicks(stack, 2) // 派发 attempt=1；次拍首告警只叫（阈 2）
    // 工人中途消亡注入（与 engine/closeout-idempotency T2 同形）：收割失败面回退新单 → 重派 attempt=2
    await stack.adapter.kill({ executor: stack.adapter.name, sessionId: `${stack.adapter.name}-1`, pid: 0 }, 0)
    await tick(stack)
    expect((await stack.platform.issues.get(ticket)).state).toBe('新单')
    stack.mode.value = 'ok'
    const reports = await runUntilClosed(stack, ticket)

    const dispatches = eventsNamed(stack.ledger, ticket, 'DISPATCH')
    expect(dispatches).toHaveLength(2)
    expect(seen).toHaveLength(1)
    // attempt 取回收相位体的当次 attempt 号（回边后 ≥2；与 kv 报告同源，不另算）
    expect(seen[0]).toMatchObject({ ticket, firstDispatchAt: dispatches[0]!.ts, dispatchCount: 2 })
    expect(seen[0]!.attempt).toBeGreaterThanOrEqual(2)
    // 平台单无 assignee → 工号不可判：person=null，LIFE-01/CAP-02 标 undeterminable（不判齐不判缺）
    expect(seen[0]!.person).toBeNull()
    expect(familyOf(listCloseReports(stack.ledger, COMPANY)[0]!, 'REC-CAP-02')).toMatchObject({ status: 'undeterminable', reason: { code: 'subject-unknown' } })
    expect(dispatches[1]!.ts).toBeGreaterThan(dispatches[0]!.ts)
    const closeTick = reports.find((r) => r.phases.recycle.closeReports !== undefined)
    expect(closeTick!.phases.recycle.closeReports).toEqual({ ...EMPTY_TALLY, generated: 1, gapped: 1 })
    const [stored] = listCloseReports(stack.ledger, COMPANY)
    expect(stored).toMatchObject({ ticket, attempt: seen[0]!.attempt, missing: expect.arrayContaining(['REC-WORK-10']) })
    expect(familyOf(stored!, 'REC-WORK-10')).toMatchObject({ expected: true, status: 'missing', reason: { code: 'no-producer' } })
  })

  it('读面异常：挂点折 failed（不折成任何分类）→ recycle.closeReports.failed=1、errors 明报，CLOSE 仍落账', async () => {
    const stack = await createWorkStack('fix05-wire-failed', {}, {
      recordsOf: ({ ledger }) => {
        const wire = createRecordWire({ hist: createHistFace(ledger.db), company: COMPANY })
        return { ...wire, reconcileTicket: (): TicketCloseReport => { throw new Error('hist 坏行不可解码') } }
      },
    })
    const ticket = await createTicket(stack, 'FIX-05① 读面异常单')
    const reports = await runUntilClosed(stack, ticket)
    const closeTick = reports.find((r) => r.phases.recycle.closeReports !== undefined)
    expect(closeTick!.phases.recycle.closeReports).toEqual({ ...EMPTY_TALLY, failed: 1 })
    expect(closeTick!.errors).toEqual([`CLOSE 完备性报告失败 ${ticket}：hist 坏行不可解码`])
    expect(listCloseReports(stack.ledger, COMPANY)).toEqual([])
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(1)
  })

  it('records 未装配：挂点缺席——CLOSE 照常、零 closeReports 字段、kv 零报告（既有行为零变）', async () => {
    const stack = await createWorkStack('fix05-wire-off')
    const ticket = await createTicket(stack, 'FIX-05① 未装配单')
    const reports = await runUntilClosed(stack, ticket)
    for (const r of reports) {
      expect(r.phases.recycle.closeReports).toBeUndefined()
      expect(r.phases.recycle).toEqual({ recycled: r.phases.recycle.recycled })
      expect(r.errors).toEqual([])
    }
    expect(listCloseReports(stack.ledger, COMPANY)).toEqual([])
    expect(stack.ledger.kvGet(closeReportHeadKey(COMPANY))).toBeNull()
  })
})
