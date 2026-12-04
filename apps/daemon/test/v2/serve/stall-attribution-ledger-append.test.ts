/**
 * stall-attribution-ledger-append.test.ts —— 34.6s stall 归因 A/B（task-212；docs/quality/event-loop-stall-bound.md §11）
 *
 * 生产现场（2026-12-04 23:02:25，daemon 77720）：`[loop-lag] stall lagMs=34663 seq=1291249`，
 * 卡前戳=`account.heartbeat`（其后空档≈34603ms）；该拍 actions=0、[heartbeat]（idle 心跳拍）；下一拍
 * `rescan=+57` 是 state-diff 的**镜像候选补位**（work/intent.ts `collectWorkIntents`，内存面）而非平台全量扫描——平台
 * `issues.list` 自 task-187 起在 worker 线程、且位于 collect 相位（卡前戳之前）。
 *
 * 同一采样器、同一真栈上的 A/B（真时钟、真线程、真 SQLite；不 skip；只此两例）：
 *   A. 台账写延迟（`appendEvent` 前同步阻塞 11s，模拟外置盘单写停顿）⇒ 空闲心跳拍复现生产签名：
 *      stall 行 `point=account.heartbeat`、gap ≥10s、该拍只有一条 HEARTBEAT 且零动作；
 *   B. 平台扫描延迟（localfile worker 宿主 `ioDelayMs`，调用本身 ≥5.4s）⇒ 同一采样器**无** stall：
 *      等待在 worker，不构成主线程停顿——34.6s 不落在平台扫描段。
 * 对照不单列用例，并入 A 末尾：解除注入后下一拍无 stall 行、慢落账告警零新增。
 * 变异口径（与 §11.3 一致）：去掉 `markActivity('account.heartbeat')` ⇒ A 红；两处告警线抬到 1e6 ⇒ A／B 观测断言红。
 * 修法登记如实（§11.3）：台账热路径迁内置盘＝HEAD 既有登记（§8.6①／§9.6④）；搬 worker／改 synchronous／checkpoint／
 * 心跳语义四项均属另议、未登记为已决——本件只做归因与观测，不含任何修法。
 * 门禁如实：首轮门禁因 bun 缺失 exit 127（命令未找到，零用例执行，非测试红）；第二轮等价命令通过。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLocalPlatformWorker, type LocalPlatformWorker } from '@studio-next/localplatform'
import type { Ledger } from '@studio-next/store'
import { startLoopLagSampler } from '../../../src/assembly/serve/lifecycle/loop-lag.ts'
import { locateStall, resetActivityPoints } from '../../../src/engine/tools/activity-point.ts'
import { createWorkStack, disposeWorkStacks, restartWorkStack } from '../records/fixtures/work-stack.ts'

/** 模拟盘级单写停顿：appendEvent 之前在主线程同步阻塞（真盘停顿同形——同步 SQLite 写期间事件循环不转） */
function slowLedger(ledger: Ledger, delayMs: () => number): Ledger {
  return new Proxy(ledger, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop === 'appendEvent' && typeof value === 'function') {
        return (record: unknown): unknown => {
          const ms = delayMs()
          if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
          return Reflect.apply(value, target, [record])
        }
      }
      return value
    },
  })
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('34.6s stall 归因 A/B：台账写延迟 vs 平台扫描延迟（task-212）', () => {
  afterEach(async () => {
    resetActivityPoints()
    await disposeWorkStacks()
  })

  it('A. appendEvent 同步阻塞 11s ⇒ idle 心跳拍 stall 行 point=account.heartbeat、gap≥10s（复现生产签名）', async () => {
    const stack = await createWorkStack('stall-A', { mirrorRescanEveryTicks: 2 })
    let armed = true
    const { engine } = restartWorkStack({ ...stack, ledger: slowLedger(stack.ledger, () => (armed ? 11_000 : 0)) }, {}, {})
    let lastSeq = 0
    const lines: string[] = []
    const sampler = startLoopLagSampler({ seq: () => lastSeq, log: (line) => lines.push(line), locateStall, unref: false })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const slowHeartbeat = (): string[] => errSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[account] HEARTBEAT 落账同步段慢'))
    try {
      const t0 = performance.now()
      const report = await engine.tick()
      lastSeq = report.seq
      await sleep(150) // 让采样回调跑（漂移在解卡后的首个采样点被记）
      expect(performance.now() - t0).toBeGreaterThanOrEqual(10_500)
      // 生产签名：该拍零动作、只落一条 HEARTBEAT（idle 心跳拍），非 rescan 拍
      expect(report.seq).toBe(1)
      expect(report.actions).toEqual([])
      expect(report.events.map((e) => e.event)).toEqual(['HEARTBEAT'])
      expect(report.phases.account.heartbeat).toBe(true)
      expect(report.phases.stateDiff.rescanned).toBe(0)
      const stall = sampler.lastStall()
      expect(stall?.point).toBe('account.heartbeat')
      expect(stall?.gapMs).toBeGreaterThanOrEqual(10_000)
      expect(lines.filter((l) => l.includes('] stall '))).toEqual([
        expect.stringMatching(/^\[loop-lag\] stall lagMs=\d+ seq=1（.+主线程最后活动位置=account\.heartbeat@\d{4}-\d{2}-\d{2}T.+（其后空档≈\d+ms）$/),
      ])
      // 观测面（task-212）：慢落账即时留痕一行，数值=注入延迟量级；可对上同拍的 stall 行
      expect(slowHeartbeat()).toEqual([expect.stringMatching(/^\[account\] HEARTBEAT 落账同步段慢：appendMs=1[01]\d{3} seq=1（主线程同步 SQLite 写/)])
      armed = false
      lines.length = 0
      lastSeq = (await engine.tick()).seq
      await sleep(150)
      expect(lines.filter((l) => l.includes('] stall '))).toEqual([])
      expect(slowHeartbeat()).toHaveLength(1) // 不慢不打（对照：阈值下零行）
    } finally {
      sampler.dispose()
      errSpy.mockRestore()
    }
  }, 30_000) // 注入延迟 11s＋两拍（设计即慢；非 retry）

  it('B. 平台扫描延迟 ≥5.4s（worker 宿主）⇒ 同一采样器无 stall：等待在 worker，不卡主线程', async () => {
    const stack = await createWorkStack('stall-B', { mirrorRescanEveryTicks: 2 })
    const platformDir = join(stack.root, 'platform')
    mkdirSync(platformDir, { recursive: true })
    const worker = createLocalPlatformWorker(platformDir, { ioDelayMs: 5_500 })
    const { engine } = restartWorkStack({ ...stack, platform: worker satisfies LocalPlatformWorker }, {}, {})
    let lastSeq = 0
    const lines: string[] = []
    const sampler = startLoopLagSampler({ seq: () => lastSeq, log: (line) => lines.push(line), locateStall, unref: false })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const t0 = performance.now()
      const report = await engine.tick() // collect 相位 await issues.list／activity.since（各 ≥5.5s，在 worker 内）
      lastSeq = report.seq
      await sleep(150)
      expect(performance.now() - t0).toBeGreaterThanOrEqual(5_400)
      expect(report.phases.account.heartbeat).toBe(true)
      expect(sampler.lastStall()).toBeNull()
      expect(lines.filter((l) => l.includes('stall'))).toEqual([])
      // 观测面（task-212）：平台慢调用在 worker 外的主线程侧落一行（扫描起止/耗时可回看），但不构成 stall
      const slowCalls = errSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[localplatform] 慢端口调用'))
      expect(slowCalls.length).toBeGreaterThanOrEqual(2)
      expect(slowCalls.some((l) => /^\[localplatform\] 慢端口调用 op=issues\.list elapsedMs=[5-9]\d{3}（/.test(l))).toBe(true)
    } finally {
      sampler.dispose()
      errSpy.mockRestore()
      await worker.dispose()
    }
  }, 30_000)
})
