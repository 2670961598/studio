/**
 * loop-lag-sampler —— 事件循环延迟采样器盲区修复（task-184）
 *
 * 依据：docs/sentinel-logs/事故-稳定版fence自停-2026-12-01.md（123–133s 卡顿没留下任何 [loop-lag] 行：
 * 旧实现「先翻窗后记漂移」，解卡首拍翻掉旧窗并清零，进程随即退出）。
 *
 * 覆盖（时钟注入，无真实等待）：
 *   1. 单次漂移 130s：**立刻**打 `[loop-lag] stall lagMs=…` 行（不等窗口翻转），maxMs 即该漂移；
 *   2. 先记后翻：5.3s 漂移（事故前窗实录）落在窗口末拍之前，翻转行如实含它；
 *   3. 翻转与漂移同拍：漂移先进本窗 max 再翻——翻转行不丢它（旧实现丢）；
 *   4. 小漂移不打 stall 行；dispose 后不再打日志。
 *
 * 变异口径：恢复「先翻后记」→ 用例 3 转红；去掉即时告警 → 用例 1 转红；去掉 dispose 守卫 → 用例 4 转红。
 */
import { describe, expect, it } from 'vitest'
import { startLoopLagSampler } from '../../../src/assembly/serve/lifecycle/loop-lag.ts'

describe('loop-lag-sampler（task-184）', () => {
  it('1. 单次漂移 130s 立刻打 stall 行并自成一窗', () => {
    let now = 1_000_000
    const lines: string[] = []
    const s = startLoopLagSampler({ seq: () => 1195437, log: (l) => lines.push(l), now: () => now, unref: false })
    now += 50
    s.sample()
    now += 130_000 // 主线程被同步段卡住
    const drift = s.sample()
    expect(drift).toBe(129_950)
    expect(lines).toEqual([expect.stringMatching(/^\[loop-lag\] stall lagMs=129950 seq=1195437/)])
    expect(s.maxMs()).toBe(129_950)
    expect(s.lastStallMs()).toBe(129_950)
    s.dispose()
  })

  it('2. 5.3s 漂移落在窗内：翻转行如实含它（口径不变：max>1000 才打）', () => {
    let now = 1_000_000
    const lines: string[] = []
    const s = startLoopLagSampler({ seq: () => 1195415, log: (l) => lines.push(l), now: () => now, unref: false })
    now += 50
    s.sample()
    now += 5_289 + 50
    s.sample() // 漂移 5_289
    for (let i = 0; i < 1_100; i += 1) {
      now += 50
      s.sample()
    }
    expect(lines).toEqual(['[loop-lag] lagMs=5289 seq=1195415'])
    expect(s.maxMs()).toBeLessThanOrEqual(50) // 翻转后清零，从新窗重新累计
    s.dispose()
  })

  it('3. 翻转与漂移同拍：先记后翻——翻转行不丢该拍漂移', () => {
    let now = 1_000_000
    const lines: string[] = []
    const s = startLoopLagSampler({ seq: () => 1195430, log: (l) => lines.push(l), now: () => now, unref: false })
    now += 50
    s.sample()
    for (let i = 0; i < 1_199; i += 1) {
      now += 50
      s.sample()
    }
    // 此刻 now−windowStart = 59_950；下一拍越过 60s 且恰带 2_000ms 漂移（< 10s 不走 stall）
    now += 2_000 + 50
    s.sample()
    expect(lines).toEqual(['[loop-lag] lagMs=2000 seq=1195430'])
    s.dispose()
  })

  it('4. 小漂移不打 stall；dispose 后不再打日志', () => {
    let now = 1_000_000
    const lines: string[] = []
    const s = startLoopLagSampler({ seq: () => 7, log: (l) => lines.push(l), now: () => now, unref: false })
    now += 60
    s.sample()
    expect(lines).toEqual([])
    expect(s.lastStallMs()).toBeNull()
    s.dispose()
    now += 200_000
    s.sample()
    expect(lines).toEqual([])
  })
})
