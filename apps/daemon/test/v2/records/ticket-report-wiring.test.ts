/**
 * ticket-report-wiring —— FIX-05① 返工：tick 报告接线定向测试（独立复审阻断项 3：接线零覆盖）
 * ＋ task-201 P2 跟进：工号来源三形态真栈用例（派发链／拆单／无 assignee）
 *
 * 依据：docs/sentinel-logs/FIX05-差距分析-2026-12-02.md §五-1／§九（tick 报告 `recycle.closeReports`；⑩ 工号来源）；
 * docs/v2/11 §一／§十五。
 *
 * 钉死的接线（变异面：state-diff 不注入挂点／run.ts 不输出 closeReports／闭包不读 work_records 必须转红）：
 *   state-diff 闭包（首派发＝该单首条 DISPATCH 事件 ts／派发计数＝DISPATCH 事件数／
 *   工号＝work_records.person_id（本 attempt 段）> 平台 assignee > null）
 *   → work/transition.ts CLOSE 前挂点 → records/ticket-report.ts 读面 → daemon_kv 环形键
 *   → 拍尾拷入 tick 报告 `recycle.closeReports`。
 *
 * 真栈形态（task-201 P2；差距分析 §九 ⑩）：
 *   ① 派发链·无 assignee：派发主链不写平台 assignee（autoAssign 关）→ person 取 work_records.person_id，
 *      人域族判缺（有拒写码）而非不可判；
 *   ② 派发链·平台指派不在名册：引擎既有回退 assignee→defaultPersonId（assign/auto-assign.ts personOf，语义不改）
 *      → person＝实际执行者、assignee 原值并列——「指派≠执行」可见不静默；
 *   ③ 拆单：子单建单即带 assignee、父单立案定人 leader（split/materialize.ts）→ 派发后 person 与 assignee 同源；
 *   ④ 无 assignee·无派发：无工时记录、无平台指派 → person=null → 分类 undeterminable（不折 gapped/legacy-window）。
 *
 * 用例纪律（V2 新套件）：真 SQLite 台账＋真引擎＋fake 外部端口（fixtures/work-stack.ts）；记录端口为真写面
 * （createRecordWire），仅包一层入参捕获（断言闭包取值）；断言只认 tick 报告与库内事实。
 */
import { afterAll, describe, expect, it } from 'vitest'
import type { EventRecord, PersonRef } from '@studio-next/contract'
import { createHistFace } from '@studio-next/store'
import type { TickReport } from '../../../src/engine/engine.ts'
import {
  closeReportHeadKey,
  createRecordWire,
  listCloseReports,
  type TicketCloseReport,
  type TicketReconcileArgs,
} from '../../../src/engine/records/index.ts'
import { createSplitMaterializer } from '../../../src/engine/split/materialize.ts'
import { DEMO_SNAPSHOT } from '../../../src/assembly/demo/demo-snapshot.ts'
import { createTicket, createWorkStack, disposeWorkStacks, eventsNamed, runTicks, tick, type WorkTestStack } from './fixtures/work-stack.ts'

afterAll(async () => {
  await disposeWorkStacks()
})

const COMPANY = DEMO_SNAPSHOT.slug
/** 拆单子单执行人（在册 L1 工程师；父单 leader 仍＝DEMO 工程部长 AGENT-1） */
const AGENT2: PersonRef = { id: 'AGENT-2', name: '示例工程师二', login: 'agent-2', level: 1, dept: 'departments/工程部', status: 'active' }
const EMPTY_TALLY = { generated: 0, complete: 0, gapped: 0, legacyWindow: 0, undeterminable: 0, badRow: 0, failed: 0 }
const familyOf = (report: TicketCloseReport, type: string) => report.families.find((f) => f.type === type)!
const firstDispatchOf = (stack: WorkTestStack, ticket: string) => eventsNamed(stack.ledger, ticket, 'DISPATCH')[0]!
const workersOf = (stack: WorkTestStack, ticket: string) => stack.ledger.listWorkRecords({ issue: ticket }).map((w) => w.person_id)
const closeTickOf = (reports: TickReport[]) => reports.find((r) => r.phases.recycle.closeReports !== undefined)!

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
  it('真栈 CLOSE·平台指派不在名册：闭包取值入报告，工号＝work_records.person_id（实际执行者），平台指派原值并列可见；报告落 kv，本拍计数', async () => {
    const seen: TicketReconcileArgs[] = []
    const stack = await createWorkStack('fix05-wire-ok', {}, { recordsOf: ({ ledger }) => capturingWire(ledger, seen) })
    const ticket = await createTicket(stack, 'FIX-05① 接线单')
    await stack.platform.issues.setField(ticket, 'assignee', 'AGENT-7') // 平台指派（AGENT-7 不在名册）
    const reports = await runUntilClosed(stack, ticket)
    const closeTick = closeTickOf(reports)

    // ① 拍报告：仅 CLOSE 拍出现 closeReports（零 CLOSE 拍字段缺席——golden 不加字段）
    expect(reports.filter((r) => r.phases.recycle.closeReports !== undefined)).toHaveLength(1)
    expect(closeTick.phases.recycle.recycled).toBeGreaterThan(0)
    expect(closeTick.phases.recycle.closeReports).toEqual({ ...EMPTY_TALLY, generated: 1, gapped: 1 })
    expect(closeTick.errors).toEqual([])
    for (const r of reports.filter((r) => r !== closeTick)) expect(r.phases.recycle).toEqual({ recycled: r.phases.recycle.recycled })

    // ② 闭包取值：首派发＝首条 DISPATCH 事件 ts；派发计数＝DISPATCH 事件数；
    //    工号＝work_records.person_id（AGENT-7 不在名册 → 引擎既有回退 defaultPersonId=AGENT-1，语义不改）
    const dispatches = eventsNamed(stack.ledger, ticket, 'DISPATCH')
    expect(dispatches.length).toBeGreaterThanOrEqual(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ ticket, firstDispatchAt: firstDispatchOf(stack, ticket).ts, dispatchCount: dispatches.length })
    expect(workersOf(stack, ticket)).toEqual(['AGENT-1'])
    expect(seen[0]!.person).toEqual({ id: 'AGENT-1', source: 'work-record' })
    expect(seen[0]!.assignee).toBe('AGENT-7')

    // ③ daemon_kv：恰一份、主体/窗口同源；「指派≠执行」并列可见（回退不静默）；WORK-01 present、工号已知不判 undeterminable
    const stored = listCloseReports(stack.ledger, COMPANY)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      ticket, seq: 0, classification: 'gapped', window: { firstDispatchAt: dispatches[0]!.ts },
      person: { id: 'AGENT-1', source: 'work-record' }, assignee: 'AGENT-7', undeterminable: [],
    })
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

  it('派发链·无 assignee（有回边）：工号取 work_records.person_id——平台无指派、人域族判缺（有拒写码）而非不可判；WORK-10 转必备', async () => {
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
    // 派发主链不写平台 assignee（autoAssign 关）：两段工时记录 person_id=AGENT-1（defaultPersonId）→ 工号取之；assignee=null
    expect((await stack.platform.issues.get(ticket)).assignee).toBeUndefined()
    expect(workersOf(stack, ticket)).toEqual(['AGENT-1', 'AGENT-1'])
    expect(seen[0]!.person).toEqual({ id: 'AGENT-1', source: 'work-record' })
    expect(seen[0]!.assignee).toBeNull()
    expect(dispatches[1]!.ts).toBeGreaterThan(dispatches[0]!.ts)
    const closeTick = closeTickOf(reports)
    expect(closeTick.phases.recycle.closeReports).toEqual({ ...EMPTY_TALLY, generated: 1, gapped: 1 })
    const [stored] = listCloseReports(stack.ledger, COMPANY)
    expect(stored).toMatchObject({ ticket, attempt: seen[0]!.attempt, person: { id: 'AGENT-1', source: 'work-record' }, assignee: null, undeterminable: [] })
    expect(stored!.missing).toEqual(expect.arrayContaining(['REC-WORK-10', 'REC-LIFE-01', 'REC-CAP-02']))
    expect(familyOf(stored!, 'REC-WORK-10')).toMatchObject({ expected: true, status: 'missing', reason: { code: 'no-producer' } })
    // 人域族：工号已知 → 判缺并给拒写码来源（真栈 FIX-05① 前恒 undeterminable 的根因＝工号取平台 assignee）
    expect(familyOf(stored!, 'REC-CAP-02')).toMatchObject({ status: 'missing', reason: { code: 'no-producer' } })
    expect(familyOf(stored!, 'REC-LIFE-01')).toMatchObject({ status: 'missing', reason: { code: 'prereq-pending' } })
  })

  it('拆单路径：子单建单带 assignee、父单立案定人 leader → 派发后工号＝work_records.person_id 与平台指派同源；人域族判缺', async () => {
    const seen: TicketReconcileArgs[] = []
    const people: readonly PersonRef[] = [...DEMO_SNAPSHOT.people, AGENT2]
    const stack = await createWorkStack('fix05-wire-split', {}, { recordsOf: ({ ledger }) => capturingWire(ledger, seen), people })
    const parent = await createTicket(stack, 'FIX-05① 拆单父单')
    // 真拆单物化件直调（state-diff.ts 同款注入面；syncMirror/makeEvent 为镜像/事件副作用，相位 1 全量对账自补）
    const errors: string[] = []
    const consume = createSplitMaterializer({
      platform: stack.platform,
      ledger: stack.ledger,
      syncMirror: () => {},
      makeEvent: () => {},
      tickEvents: [] as EventRecord[],
      config: { company: COMPANY, actor: 'AGENT-1', deptFallback: 'departments/工程部' },
      people,
      departments: DEMO_SNAPSHOT.departments,
      errors,
      onMutation: () => {},
      patrolKeys: new Set<string>(),
      splitSeen: new Set<string>(),
    })
    await consume({ parent, author: 'AGENT-1', body: '批示:拆单\n```split\n{"children":[{"title":"FIX-05① 拆单子单","assignee":"AGENT-2"}]}\n```' })
    const child = (await stack.platform.issues.list({})).find((issue) => issue.parent === parent)!
    expect(child, '子单已物化').toBeDefined()
    // 拆单路径写平台 assignee（实况钉死）：子单＝清单点将；父单＝立案收口定人 leader（AGENT-1）
    expect(child.assignee).toBe('AGENT-2')
    expect((await stack.platform.issues.get(parent)).assignee).toBe('AGENT-1')
    expect(errors.filter((e) => e.includes('物化失败') || e.includes('立案定人失败') || e.includes('立案收口失败'))).toEqual([])

    await runUntilClosed(stack, child.id)
    await runUntilClosed(stack, parent)
    const stored = listCloseReports(stack.ledger, COMPANY)
    const childReport = stored.find((r) => r.ticket === child.id)!
    const parentReport = stored.find((r) => r.ticket === parent)!
    expect(seen.find((s) => s.ticket === child.id)).toMatchObject({ person: { id: 'AGENT-2', source: 'work-record' }, assignee: 'AGENT-2' })
    expect(workersOf(stack, child.id)).toEqual(['AGENT-2'])
    expect(childReport).toMatchObject({ classification: 'gapped', person: { id: 'AGENT-2', source: 'work-record' }, assignee: 'AGENT-2', undeterminable: [] })
    expect(familyOf(childReport!, 'REC-CAP-02')).toMatchObject({ status: 'missing', reason: { code: 'no-producer' } })
    expect(familyOf(childReport!, 'REC-LIFE-01').status).toBe('missing')
    expect(seen.find((s) => s.ticket === parent)).toMatchObject({ person: { id: 'AGENT-1', source: 'work-record' }, assignee: 'AGENT-1' })
    expect(parentReport).toMatchObject({ classification: 'gapped', person: { id: 'AGENT-1', source: 'work-record' }, assignee: 'AGENT-1', undeterminable: [] })
  })

  it('无 assignee·无派发：无工时记录、无平台指派 → person=null → 分类 undeterminable（不折 gapped/legacy-window）；缺族仍逐族列出', async () => {
    const seen: TicketReconcileArgs[] = []
    const stack = await createWorkStack('fix05-wire-undeterminable', {}, { recordsOf: ({ ledger }) => capturingWire(ledger, seen) })
    // 平台直闭单：建单即终态（未经引擎派发——无 DISPATCH、无 work_records、无 assignee）；
    // 相位 1 采集尾仍写 REC-WORK-01（受影响单）→ 在库 1 行 → legacyWindow=false、basis=no-dispatch-event（既有窗口口径，不改）
    const ticket = (await stack.platform.issues.create({ title: 'FIX-05① 平台直闭单', type: 'task', level: 0, initialState: '已交付' })).id
    const reports = await runUntilClosed(stack, ticket)
    expect(eventsNamed(stack.ledger, ticket, 'DISPATCH')).toEqual([])
    expect(workersOf(stack, ticket)).toEqual([])
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ ticket, firstDispatchAt: null, dispatchCount: 0, person: null, assignee: null })

    const closeTick = closeTickOf(reports)
    expect(closeTick.errors).toEqual([])
    expect(closeTick.phases.recycle.closeReports).toEqual({ ...EMPTY_TALLY, generated: 1, undeterminable: 1 })
    const [stored] = listCloseReports(stack.ledger, COMPANY)
    expect(stored).toMatchObject({
      classification: 'undeterminable', legacyWindow: false, window: { basis: 'no-dispatch-event' },
      person: null, assignee: null, undeterminable: ['REC-LIFE-01', 'REC-CAP-02'],
    })
    expect(familyOf(stored!, 'REC-CAP-02')).toMatchObject({ status: 'undeterminable', reason: { code: 'subject-unknown' } })
    expect(familyOf(stored!, 'REC-LIFE-01').status).toBe('undeterminable')
    // 不折缺族：人域族不进 missing；其余 14 族仍逐族列出（欠账事实不丢）；WORK-01（采集尾已写）present、WORK-10 无回边不必备
    expect(stored!.missing).toHaveLength(14)
    expect(familyOf(stored!, 'REC-WORK-01')).toMatchObject({ status: 'present', recordIds: [`rec-work-01:${COMPANY}:${ticket}`] })
    expect(stored!.missing).not.toContain('REC-LIFE-01')
    expect(stored!.missing).not.toContain('REC-CAP-02')
    expect(familyOf(stored!, 'REC-WORK-10')).toMatchObject({ expected: false, status: 'not-expected' })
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
    const closeTick = closeTickOf(reports)
    expect(closeTick.phases.recycle.closeReports).toEqual({ ...EMPTY_TALLY, failed: 1 })
    expect(closeTick.errors).toEqual([`CLOSE 完备性报告失败 ${ticket}：hist 坏行不可解码`])
    expect(listCloseReports(stack.ledger, COMPANY)).toEqual([])
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(1)
  })

  it('E 观测接线：state-diff 把 deps.log 传给 recordCloseReport——成功＝主结果行＋耗时行各 1（主结果行在前）；读面异常＝仅耗时行（ok=false reason=…）；未注入 log＝零输出', async () => {
    const lines: string[] = []
    const stack = await createWorkStack('fix05-wire-log', {}, { recordsOf: ({ ledger }) => capturingWire(ledger, []), log: (line) => lines.push(line) })
    const ticket = await createTicket(stack, 'FIX-05① 观测接线单')
    await runUntilClosed(stack, ticket)
    const [stored] = listCloseReports(stack.ledger, COMPANY)
    const main = lines.filter((l) => l.startsWith('[records] CLOSE 完备性 '))
    const timing = lines.filter((l) => l.startsWith('[close-report] '))
    expect(main).toHaveLength(1)
    expect(main[0]).toMatch(new RegExp(`^\\[records\\] CLOSE 完备性 ${ticket}@${String(stored!.attempt)}：gapped（`))
    expect(timing).toHaveLength(1)
    expect(timing[0]).toMatch(
      new RegExp(`^\\[close-report\\] ticket=${ticket} attempt=${String(stored!.attempt)} totalMs=\\d+ r6Ms=\\d+ r7Ms=\\d+ r8Ms=\\d+ families=18 rows=\\d+ checked=\\d+ ok=true$`),
    )
    expect(lines.indexOf(main[0]!)).toBeLessThan(lines.indexOf(timing[0]!))
    // 计时/日志值不进报告（落盘件无 timings 键）、不改 tick 报告口径
    expect(stored).not.toHaveProperty('timings')

    // 读面异常：主结果行不出（现行语义不变），耗时行仍出且带 reason
    const failedLines: string[] = []
    const failed = await createWorkStack('fix05-wire-log-failed', {}, {
      recordsOf: ({ ledger }) => {
        const wire = createRecordWire({ hist: createHistFace(ledger.db), company: COMPANY })
        return { ...wire, reconcileTicket: (): TicketCloseReport => { throw new Error('hist 坏行不可解码') } }
      },
      log: (line) => failedLines.push(line),
    })
    const failedTicket = await createTicket(failed, 'FIX-05① 观测接线异常单')
    await runUntilClosed(failed, failedTicket)
    expect(failedLines.filter((l) => l.startsWith('[records] CLOSE 完备性 '))).toEqual([])
    expect(failedLines.filter((l) => l.startsWith('[close-report] '))).toEqual([
      expect.stringMatching(
        new RegExp(`^\\[close-report\\] ticket=${failedTicket} attempt=\\d+ totalMs=\\d+ r6Ms=- r7Ms=- r8Ms=- families=18 rows=- checked=- ok=false reason=hist 坏行不可解码$`),
      ),
    ])

    // 未注入 log（既有缺省）：CLOSE 照常、零输出——接线是「可选追加面」，缺省零行为变
    const silent = await createWorkStack('fix05-wire-log-off', {}, { recordsOf: ({ ledger }) => capturingWire(ledger, []) })
    const silentTicket = await createTicket(silent, 'FIX-05① 观测未注入单')
    await runUntilClosed(silent, silentTicket)
    expect(listCloseReports(silent.ledger, COMPANY)).toHaveLength(1)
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

