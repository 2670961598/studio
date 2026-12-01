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
 *   4. 小漂移不打 stall 行；dispose 后不再打日志；
 *   5. task-187：stall 行尾带「主线程最后活动位置=<段>@<ISO>（其后空档≈Nms）」，lastStall()/healthz() 带同源字段；
 *   6. task-187：未注入 locateStall／窗内无戳 → 行内如实打「未知」、healthz().lastStall.point=null；小漂移不写 lastStall。
 *
 * 变异口径：恢复「先翻后记」→ 用例 3 转红；去掉即时告警 → 用例 1 转红；去掉 dispose 守卫 → 用例 4 转红；
 * stall 行去掉位置后缀 → 用例 5 转红；无戳时编造位置 → 用例 6 转红。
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
    expect(s.lastStall()).toBeNull()
    expect(s.healthz()).toEqual({ lagMs: 10, windowMs: expect.any(Number) }) // 无 lastStall 键
  })

  it('5. task-187：stall 行带主线程最后活动位置；lastStall()/healthz() 同源', () => {
    let now = 1_000_000
    const lines: string[] = []
    const s = startLoopLagSampler({
      seq: () => 1195437,
      log: (l) => lines.push(l),
      now: () => now,
      unref: false,
      // from=卡前末次采样 1_000_050，to=发现卡顿 1_130_050；戳落在卡前（1_000_050）
      locateStall: (from, to) => (from <= 1_000_050 && to >= 1_130_000 ? { point: 'collect.mirror-gc', at: 1_000_050, gapMs: 130_000 } : undefined),
    })
    now += 50
    s.sample()
    now += 130_000 // 主线程在 collect.mirror-gc 段被同步卡住
    s.sample()
    expect(lines).toEqual([
      '[loop-lag] stall lagMs=129950 seq=1195437（单次漂移>10000ms：事件循环被同步段阻塞；围栏续期同期停摆，见 fence-backstop）主线程最后活动位置=collect.mirror-gc@1970-01-01T00:16:40.050Z（其后空档≈130000ms）',
    ])
    expect(s.lastStall()).toEqual({ ms: 129_950, at: 1_130_050, seq: 1195437, point: 'collect.mirror-gc', pointAt: 1_000_050, gapMs: 130_000 })
    expect(s.healthz()).toEqual({ lagMs: 129_950, windowMs: expect.any(Number), lastStall: s.lastStall() })
    s.dispose()
  })

  it('6. task-187：定位不到如实打「未知」（point=null）；小漂移不写 lastStall', () => {
    let now = 1_000_000
    const lines: string[] = []
    const s = startLoopLagSampler({ seq: () => 1, log: (l) => lines.push(l), now: () => now, unref: false, locateStall: () => undefined })
    now += 50
    s.sample()
    now += 11_000
    s.sample()
    expect(lines[0]).toMatch(/主线程最后活动位置=未知（窗内无位置戳）$/)
    expect(s.lastStall()).toEqual({ ms: 10_950, at: 1_011_050, seq: 1, point: null, pointAt: null, gapMs: null })
    expect(s.healthz().lastStall).toEqual(s.lastStall())
    s.dispose()
    // 未注入 locateStall：同样「未知」
    const lines2: string[] = []
    const s2 = startLoopLagSampler({ seq: () => 2, log: (l) => lines2.push(l), now: () => now, unref: false })
    now += 50
    s2.sample()
    now += 12_000
    s2.sample()
    expect(lines2[0]).toMatch(/主线程最后活动位置=未知（窗内无位置戳）$/)
    s2.dispose()
  })
})
