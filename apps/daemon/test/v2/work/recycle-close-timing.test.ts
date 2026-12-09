/**
 * recycle-close-timing —— E2 只观测：回收段剩余同步段的计时行（emitEvent appendEvent 慢行＋单 CLOSE 分段耗时行）
 *
 * 依据：docs/quality/recycle-stall-analysis-2026-12-09.md §3（R6–R10 调用点清单）／§4 F4（E 落地后「某一步 ≈ lagMs」）／
 * §6.0 E（只观测，零行为变更）；E 数据修正后 close-report 实测 823–873ms 而 phase.recycle 仍停 10.5s ⇒ 须分开
 * `appendEvent(CLOSE)`（R9）与 closeRoom（R10）。
 *
 * 钉死（变异面：删计时行／删出口设防／改字段名或序／慢线上调或下调／失败路径不出行 必须转红）：
 *   ① runtime/events.ts emitEvent：appendEvent ≥1s ⇒ 恰一行 `[events] append slow event=… issue=… appendMs=…`；<1s 零行；
 *      落账结果／tickEvents／返回值不变；观测出口抛异常不外抛；未注入 deps.log＝零输出；
 *   ② work/transition.ts runRecycleTransitions：单 CLOSE 恰一行 `[recycle] ticket=… attempt=… closeReportMs=… applyMs=… closeRoomMs=… ok=…`；
 *      三步执行序不变；面未装配＝`-`；某步抛出＝该步回填已耗时＋ok=false reason＋既有 errors 明报不变；HOLD 无 CLOSE＝零行；
 *   ③ 真栈接线：deps.log → 行抵达；`[close-report]` 耗时行（CLOSE 前）在前、`[recycle]` 行（单 CLOSE 结束）在后。
 *
 * 计时纪律：可控假钟（同 ticket-report.test.ts E 用例）——用例内替换 performance.now、finally 复原；段耗时＝被测步内的假钟步进，
 * 不睡真时间。emitEvent 用真 SQLite 台账（慢＝写口前步进假钟再委托真写口）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { EventRecord, IssueRecord, TicketId } from '@studio-next/contract'
import { createHistFace, openLedger, type Ledger } from '@studio-next/store'
import { DEMO_SNAPSHOT } from '../../../src/assembly/demo/demo-snapshot.ts'
import { createRecordWire, listCloseReports, type TicketCloseReport } from '../../../src/engine/records/index.ts'
import { emitEvent } from '../../../src/engine/runtime/events.ts'
import type { EngineRuntime } from '../../../src/engine/runtime/types.ts'
import { makeUlid } from '../../../src/engine/tools/id.ts'
import { runRecycleTransitions, type WorkRecycleHost } from '../../../src/engine/work/transition.ts'
import { createTicket, createWorkStack, disposeWorkStacks, eventsNamed, tick } from '../records/fixtures/work-stack.ts'

afterAll(async () => {
  await disposeWorkStacks()
})

const T0 = Date.parse('2026-11-01T00:00:00.000Z')
const COMPANY = DEMO_SNAPSHOT.slug
const ISSUE: IssueRecord = {
  id: 'E2-1', title: 'E2 计时单', state: '已交付', type: 'task', dept: 'departments/工程部', level: 1, assignee: 'AGENT-1',
  updated: new Date(T0).toISOString(),
}
const RECYCLE_QUEUE = [{ type: 'recycle', ticket: ISSUE.id, code: 'LANE_RELEASE' }] as const

/** 可控假钟：用例内替换 performance.now，body 结束（含抛出）后复原 */
async function withFakeClock(body: (clock: { value: number }) => Promise<void>): Promise<void> {
  const realNow = performance.now
  const clock = { value: 0 }
  performance.now = () => clock.value
  try {
    await body(clock)
  } finally {
    performance.now = realNow
  }
}

// ————————————————————————— ① emitEvent：appendEvent 慢行 —————————————————————————

const roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function makeLedger(): Ledger {
  const root = mkdtempSync(path.join(tmpdir(), 'sn-e2-append-'))
  roots.push(root)
  return openLedger(path.join(root, 'ledger.sqlite'))
}

/** 慢台账：写口前步进假钟（＝同步写事务被卡），再委托真写口（真 SQLite 落账） */
function stallingLedger(ledger: Ledger, clock: { value: number }, stallMs: number): Ledger {
  return { ...ledger, appendEvent: (rec: unknown) => { clock.value += stallMs; return ledger.appendEvent(rec) } }
}

/** 最小运行时宿主（emitEvent 只读 ledger／deps.log／config／writeActor／makeId／now；writeMode 缺省＝不拦） */
function emitRt(ledger: Ledger, makeId: () => string, log?: (line: string) => void): EngineRuntime {
  return {
    ledger,
    deps: log === undefined ? {} : { log },
    config: { company: COMPANY, deptFallback: 'departments/工程部' },
    writeActor: 'daemon',
    makeId,
    now: () => T0,
  } as unknown as EngineRuntime
}

describe('E2 观测 · emitEvent appendEvent 计时（只观测）', () => {
  it('≥1s：恰一行 `[events] append slow event=… issue=… appendMs=…`；落账／入拍／返回值不变；<1s 零行', async () => {
    const ledger = makeLedger()
    const lines: string[] = []
    await withFakeClock(async (clock) => {
      // 慢落账（1500ms）：行机器可读；记录真落库、入本拍 tickEvents、返回同一记录
      const tickEvents: EventRecord[] = []
      const rec = emitEvent(emitRt(stallingLedger(ledger, clock, 1_500), () => makeUlid(T0), (l) => lines.push(l)), 'CLOSE', ISSUE, 2, tickEvents)
      expect(lines).toEqual(['[events] append slow event=CLOSE issue=E2-1 appendMs=1500'])
      expect(tickEvents).toEqual([rec])
      expect(rec).toMatchObject({ event: 'CLOSE', issue: ISSUE.id, attempt: 2, company: COMPANY, actor: 'daemon' })
      expect(ledger.queryEvents({ issue: ISSUE.id }).map((e) => e.event)).toEqual(['CLOSE'])

      // 幂等重放（同 id 同内容 → appended=false）：不入拍、库内不重复；慢调用照出 slow 行（卡在幂等读也是主线程被占）
      const replayed: EventRecord[] = []
      const again = emitEvent(emitRt(stallingLedger(ledger, clock, 1_500), () => rec.id, (l) => lines.push(l)), 'CLOSE', ISSUE, 2, replayed)
      expect(replayed).toEqual([])
      expect(again.id).toBe(rec.id)
      expect(ledger.queryEvents({ issue: ISSUE.id })).toHaveLength(1)
      expect(lines).toEqual([
        '[events] append slow event=CLOSE issue=E2-1 appendMs=1500',
        '[events] append slow event=CLOSE issue=E2-1 appendMs=1500',
      ])

      // 快落账（999ms）：低于告警线零行；落账／入拍照常
      const fast: EventRecord[] = []
      emitEvent(emitRt(stallingLedger(ledger, clock, 999), () => makeUlid(T0 + 1), (l) => lines.push(l)), 'DISPATCH', ISSUE, 1, fast)
      expect(lines).toHaveLength(2)
      expect(fast.map((e) => e.event)).toEqual(['DISPATCH'])
      expect(ledger.queryEvents({ issue: ISSUE.id })).toHaveLength(2)
    })
  })

  it('失败路径不抛：观测出口抛异常 → 落账／入拍／返回不变；未注入 deps.log＝零输出；写口拒绝原样上抛（错误码面不变）', async () => {
    const ledger = makeLedger()
    await withFakeClock(async (clock) => {
      const thrown: EventRecord[] = []
      const rec = emitEvent(emitRt(stallingLedger(ledger, clock, 1_500), () => makeUlid(T0), () => { throw new Error('观测出口故障') }), 'CLOSE', ISSUE, 1, thrown)
      expect(thrown).toEqual([rec])
      expect(ledger.queryEvents({ issue: ISSUE.id })).toHaveLength(1)

      const silent: EventRecord[] = []
      emitEvent(emitRt(stallingLedger(ledger, clock, 1_500), () => makeUlid(T0 + 1)), 'DISPATCH', ISSUE, 1, silent)
      expect(silent.map((e) => e.event)).toEqual(['DISPATCH'])

      // 非法记录（事件名不在词表）：写口拒绝＝抛出；无返回、不入拍（计时行不出——不伪造「已落账」）
      const rejected: EventRecord[] = []
      expect(() => emitEvent(emitRt(stallingLedger(ledger, clock, 1_500), () => makeUlid(T0 + 2), () => { throw new Error('不应出行') }), 'NOT_AN_EVENT' as EventRecord['event'], ISSUE, 1, rejected)).toThrow()
      expect(rejected).toEqual([])
      expect(ledger.queryEvents({ issue: ISSUE.id })).toHaveLength(2)
    })
  })
})

// ————————————————————————— ② runRecycleTransitions：单 CLOSE 分段耗时行 —————————————————————————

interface RecycleDoubles {
  readonly clock: { value: number }
  readonly calls: string[]
  readonly log?: (line: string) => void
  /** 未装配的面（缺省三面全装配） */
  readonly unmounted?: readonly ('report' | 'room')[]
  readonly reportOk?: boolean
  readonly roomThrows?: string
  readonly emitThrows?: string
  readonly hold?: boolean
}

/** 回收宿主替身（外部端口面）：三步各步进假钟并记调用序 */
function recycleHost(d: RecycleDoubles): WorkRecycleHost {
  const { clock, calls } = d
  const mounted = (face: 'report' | 'room'): boolean => d.unmounted?.includes(face) !== true
  return {
    platform: { issues: { get: async (ticket: TicketId) => ({ ...ISSUE, id: ticket }) } } as unknown as WorkRecycleHost['platform'],
    syncMirror: () => {},
    emit: (name, issue, attempt) => {
      calls.push(`emit:${name}@${String(attempt)}`)
      if (d.emitThrows !== undefined) { clock.value += 9_000; throw new Error(d.emitThrows) }
      clock.value += 12
      return { id: makeUlid(T0), ts: T0, company: COMPANY, issue: issue.id, event: name, actor: 'daemon', attempt, level: 1, dept: 'departments/工程部', tokens: { input: 0 } }
    },
    attemptOf: () => 2,
    now: () => T0,
    flowOf: () => undefined,
    errors: [],
    actionResults: [],
    onMutation: () => {},
    defaultLane: 'main',
    releaseLane: (_ticket, lane) => { calls.push(`release:${lane}`) },
    revokeCredential: () => true,
    ...(d.log !== undefined ? { log: d.log } : {}),
    ...(d.hold === true ? { acceptanceOf: () => ({ allow: false, kind: 'blocked-missing' as const, note: '缺验收结论' }) } : {}),
    ...(mounted('report')
      ? {
          closeReport: (input: { readonly ticket: TicketId; readonly attempt: number }) => {
            calls.push(`report:${input.ticket}@${String(input.attempt)}`)
            clock.value += 850
            return d.reportOk === false ? { ok: false, reason: 'hist 坏行' } : { ok: true, report: {} as TicketCloseReport }
          },
        }
      : {}),
    ...(mounted('room')
      ? {
          closeRoom: async (ticket: TicketId, _carrier: IssueRecord, attempt: number) => {
            calls.push(`room:${ticket}@${String(attempt)}`)
            clock.value += d.roomThrows === undefined ? 3 : 7
            if (d.roomThrows !== undefined) throw new Error(d.roomThrows)
          },
        }
      : {}),
  }
}

const OK_LINE = '[recycle] ticket=E2-1 attempt=2 closeReportMs=850 applyMs=12 closeRoomMs=3 ok=true'
const OK_ORDER = ['release:main', 'report:E2-1@2', 'emit:CLOSE@2', 'room:E2-1@2']

describe('E2 观测 · runRecycleTransitions 单 CLOSE 分段耗时行（只观测）', () => {
  it('三面全装配：恰一行 `[recycle] ticket=… attempt=… closeReportMs=… applyMs=… closeRoomMs=… ok=true`；三步执行序不变', async () => {
    await withFakeClock(async (clock) => {
      const lines: string[] = []
      const calls: string[] = []
      const host = recycleHost({ clock, calls, log: (l) => lines.push(l) })
      expect(await runRecycleTransitions(host, RECYCLE_QUEUE)).toBe(1)
      expect(lines).toEqual([OK_LINE])
      expect(calls).toEqual(OK_ORDER)
      expect(host.errors).toEqual([])
      expect(host.actionResults).toEqual([{ ticket: ISSUE.id, actionType: 'recycle', ok: true, detail: 'lane=main 释放' }])
    })
  })

  it('面未装配（records／rooms 缺席）：该步记 `-`（不补 0），CLOSE 照常', async () => {
    await withFakeClock(async (clock) => {
      const lines: string[] = []
      const calls: string[] = []
      const host = recycleHost({ clock, calls, log: (l) => lines.push(l), unmounted: ['report', 'room'] })
      expect(await runRecycleTransitions(host, RECYCLE_QUEUE)).toBe(1)
      expect(lines).toEqual(['[recycle] ticket=E2-1 attempt=2 closeReportMs=- applyMs=12 closeRoomMs=- ok=true'])
      expect(calls).toEqual(['release:main', 'emit:CLOSE@2'])
      expect(host.errors).toEqual([])
    })
  })

  it('报告 ok:false（不抛）：只进 errors 明报（既有语义），CLOSE 照常、行 ok=true', async () => {
    await withFakeClock(async (clock) => {
      const lines: string[] = []
      const calls: string[] = []
      const host = recycleHost({ clock, calls, log: (l) => lines.push(l), reportOk: false })
      expect(await runRecycleTransitions(host, RECYCLE_QUEUE)).toBe(1)
      expect(lines).toEqual([OK_LINE])
      expect(calls).toEqual(OK_ORDER)
      expect(host.errors).toEqual([`CLOSE 完备性报告失败 ${ISSUE.id}：hist 坏行`])
    })
  })

  it('closeRoom 抛出（多行 reason）：行仍出、该步回填已耗时、ok=false、reason 单行化；既有错误面不变、不外抛', async () => {
    await withFakeClock(async (clock) => {
      const lines: string[] = []
      const calls: string[] = []
      const host = recycleHost({ clock, calls, log: (l) => lines.push(l), roomThrows: '房间归档\n失败' })
      expect(await runRecycleTransitions(host, RECYCLE_QUEUE)).toBe(0)
      expect(lines).toEqual(['[recycle] ticket=E2-1 attempt=2 closeReportMs=850 applyMs=12 closeRoomMs=7 ok=false reason=房间归档 失败'])
      expect(calls).toEqual(OK_ORDER)
      expect(host.errors).toEqual([`recycle 失败 ${ISSUE.id}：房间归档\n失败`])
      expect(host.actionResults).toEqual([{ ticket: ISSUE.id, actionType: 'recycle', ok: false, detail: '房间归档\n失败' }])
    })
  })

  it('emit CLOSE 抛出（如落账被拒）：applyMs 回填已耗时、closeRoom 未到达＝`-`；不外抛', async () => {
    await withFakeClock(async (clock) => {
      const lines: string[] = []
      const calls: string[] = []
      const host = recycleHost({ clock, calls, log: (l) => lines.push(l), emitThrows: 'sqlite busy' })
      expect(await runRecycleTransitions(host, RECYCLE_QUEUE)).toBe(0)
      expect(lines).toEqual(['[recycle] ticket=E2-1 attempt=2 closeReportMs=850 applyMs=9000 closeRoomMs=- ok=false reason=sqlite busy'])
      expect(calls).toEqual(['release:main', 'report:E2-1@2', 'emit:CLOSE@2'])
      expect(host.errors).toEqual([`recycle 失败 ${ISSUE.id}：sqlite busy`])
    })
  })

  it('出口异常不外抛：log 抛 → CLOSE 照常（recycled=1、零 errors、三步执行序不变）', async () => {
    await withFakeClock(async (clock) => {
      const calls: string[] = []
      const host = recycleHost({ clock, calls, log: () => { throw new Error('观测出口故障') } })
      expect(await runRecycleTransitions(host, RECYCLE_QUEUE)).toBe(1)
      expect(calls).toEqual(OK_ORDER)
      expect(host.errors).toEqual([])
      expect(host.actionResults.map((r) => r.ok)).toEqual([true])
    })
  })

  it('未注入 log＝零输出零行为变；验收闸 HOLD（无 CLOSE）＝零行', async () => {
    await withFakeClock(async (clock) => {
      const calls: string[] = []
      const host = recycleHost({ clock, calls })
      expect(await runRecycleTransitions(host, RECYCLE_QUEUE)).toBe(1)
      expect(calls).toEqual(OK_ORDER)
      expect(host.errors).toEqual([])

      const heldLines: string[] = []
      const heldCalls: string[] = []
      const held = recycleHost({ clock, calls: heldCalls, log: (l) => heldLines.push(l), hold: true })
      expect(await runRecycleTransitions(held, RECYCLE_QUEUE)).toBe(0)
      expect(heldLines).toEqual([])
      expect(heldCalls).toEqual(['emit:ESCALATE@2'])
      expect(held.errors).toEqual([`回收 HOLD ${ISSUE.id}：缺验收结论`])
    })
  })
})

// ————————————————————————— ③ 真栈接线 —————————————————————————

describe('E2 观测 · 真栈接线（deps.log → [recycle] 行抵达日志出口）', () => {
  it('CLOSE 拍恰一行 `[recycle]`（attempt 与落库报告同源；rooms 未装配＝closeRoomMs=-）；`[close-report]` 行在前；快落账零 slow 行', async () => {
    const lines: string[] = []
    const stack = await createWorkStack('e2-recycle-line', {}, {
      recordsOf: ({ ledger }) => createRecordWire({ hist: createHistFace(ledger.db), company: COMPANY }),
      log: (line) => lines.push(line),
    })
    const ticket = await createTicket(stack, 'E2 回收计时单')
    for (let i = 0; i < 12 && eventsNamed(stack.ledger, ticket, 'CLOSE').length === 0; i += 1) await tick(stack)
    const [stored] = listCloseReports(stack.ledger, COMPANY)
    expect(stored).toBeDefined()

    const recycle = lines.filter((l) => l.startsWith('[recycle] '))
    expect(recycle).toEqual([
      expect.stringMatching(new RegExp(`^\\[recycle\\] ticket=${ticket} attempt=${String(stored!.attempt)} closeReportMs=\\d+ applyMs=\\d+ closeRoomMs=- ok=true$`)),
    ])
    const reportAt = lines.findIndex((l) => l.startsWith('[close-report] '))
    expect(reportAt).toBeGreaterThanOrEqual(0)
    expect(lines.indexOf(recycle[0]!)).toBeGreaterThan(reportAt)
    expect(lines.filter((l) => l.startsWith('[events] append slow '))).toEqual([])
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(1)
  })
})
