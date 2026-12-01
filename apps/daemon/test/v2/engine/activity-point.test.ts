/**
 * activity-point.test.ts —— 主线程活动位置追踪器（task-187；docs/quality/event-loop-stall-bound.md §4.4）
 *
 * 覆盖：
 *   1. 最大空档定位：戳序 …collect.issues-list → （卡 123s）→ phase.dispatch → …：locateStall 给出卡前戳
 *      （point=卡住段、gapMs≈空档、nextPoint=解卡后首戳）；
 *   2. 窗内只有卡前戳（采样回调先于解卡后落戳）：末戳即卡点，gapMs=到观测时刻，nextPoint=null；
 *   3. 窗内无戳（未落戳的段/窗外）＝undefined——调用方打「未知」，不编位置；
 *   4. 小空档（<1s）不算卡顿：窗内末戳为卡点（空档来自观测时刻而非戳间）；
 *   5. 环形 256 条：落 300 戳只留最近 256；currentActivityPoint=最新戳；
 *   6. latestStall（兜底接线用，无时间窗）：最近一次 ≥ 触发条件的相邻空档前戳=卡点；
 *   7. latestStall：解卡后尚未落下一戳 → 末戳距今 ≥ 条件即卡点（nextPoint=null）；
 *   8. latestStall：所有空档与末戳距今都 < 条件（正常拍边界 ~3s < interval）→ undefined；
 *   9. locateStall（task-189）：卡在未落戳段且解卡首戳先于采样回调——卡前戳在窗外、窗内只剩解卡后戳 ⇒ undefined
 *      （末戳距 to < 1s 不是卡点，变异回退此条件转红）；卡前戳在窗内 ⇒ 相邻空档照常定位。
 *
 * 变异口径：locateStall 取最小空档 → 用例 1 转红；窗内无戳返回编造位置 → 用例 3 转红；环形不覆盖 → 用例 5 转红；
 * latestStall 不要求 ≥ 条件 → 用例 8 转红；locateStall 末戳路径去掉「距 to ≥ 1s」条件 → 用例 9 转红。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  currentActivityPoint,
  latestStall,
  locateStall,
  recentActivityMarks,
  resetActivityPoints,
  markActivity,
} from '../../../src/engine/tools/activity-point.ts'

const T0 = Date.parse('2026-12-01T06:00:00.000Z')

beforeEach(() => {
  resetActivityPoints()
})

describe('activity-point（task-187：主线程卡点定位）', () => {
  it('1. 最大空档定位：卡前戳=卡住段，nextPoint=解卡后首戳', () => {
    markActivity('tick.seq-kv', T0)
    markActivity('collect.activity+issues-list', T0 + 1_000)
    markActivity('phase.dispatch', T0 + 1_000 + 123_456) // 解卡后首戳
    markActivity('account', T0 + 124_600)
    const loc = locateStall(T0 + 500, T0 + 124_700)
    expect(loc).toEqual({ point: 'collect.activity+issues-list', at: T0 + 1_000, gapMs: 123_456, nextPoint: 'phase.dispatch' })
  })

  it('2. 窗内只有卡前戳：末戳即卡点（gapMs=到观测时刻，nextPoint=null）', () => {
    markActivity('tick.seq-kv', T0)
    markActivity('collect.mirror-gc', T0 + 20)
    const loc = locateStall(T0 - 40, T0 + 20 + 130_000)
    expect(loc).toEqual({ point: 'collect.mirror-gc', at: T0 + 20, gapMs: 130_000, nextPoint: null })
  })

  it('3. 窗内无戳＝undefined（调用方如实打「未知」）', () => {
    markActivity('account', T0)
    expect(locateStall(T0 + 60_000, T0 + 200_000)).toBeUndefined()
    resetActivityPoints()
    expect(currentActivityPoint()).toBe('-')
    expect(locateStall(0, 1)).toBeUndefined()
  })

  it('4. 戳间空档 <1s 不算卡顿空档：卡点=窗内末戳', () => {
    markActivity('tick.seq-kv', T0)
    markActivity('collect', T0 + 600)
    markActivity('phases', T0 + 1_100)
    const loc = locateStall(T0 - 10, T0 + 1_100 + 60_000)
    expect(loc?.point).toBe('phases')
    expect(loc?.gapMs).toBe(60_000)
    expect(loc?.nextPoint).toBeNull()
  })

  it('5. 环形 256 条：只留最近 256；currentActivityPoint=最新戳', () => {
    for (let i = 0; i < 300; i += 1) markActivity(`seg-${String(i)}`, T0 + i)
    const marks = recentActivityMarks()
    expect(marks.length).toBe(256)
    expect(marks[0]?.point).toBe('seg-44')
    expect(currentActivityPoint()).toBe('seg-299')
  })

  it('6. latestStall：最近一次 ≥ 条件的相邻空档前戳=卡点', () => {
    markActivity('tick.seq-kv', T0)
    markActivity('collect', T0 + 3_000)
    markActivity('collect.mirror-gc', T0 + 3_010)
    markActivity('phase.dispatch', T0 + 3_010 + 40_095) // 卡 40s（兜底代续期条件的量级）
    markActivity('account', T0 + 43_120)
    expect(latestStall(40_000, T0 + 43_130)).toEqual({
      point: 'collect.mirror-gc',
      at: T0 + 3_010,
      gapMs: 40_095,
      nextPoint: 'phase.dispatch',
    })
  })

  it('7. latestStall：解卡后尚未落下一戳 → 末戳距今 ≥ 条件即卡点', () => {
    markActivity('test.sync-segment', T0)
    expect(latestStall(200, T0 + 2_300)).toEqual({ point: 'test.sync-segment', at: T0, gapMs: 2_300, nextPoint: null })
  })

  it('8. latestStall：空档都 < 条件（拍边界 ~3s < interval 40s）→ undefined', () => {
    for (let i = 0; i < 20; i += 1) markActivity(`tick.${String(i)}`, T0 + i * 3_000)
    expect(latestStall(40_000, T0 + 60_000)).toBeUndefined()
    expect(latestStall(40_000, T0 + 80_000)).toBeUndefined() // 末戳距今 20s < 40s：不是卡顿
  })

  it('9. 卡在未落戳段、解卡首戳先于采样回调：卡前戳在窗外、窗内只剩解卡后戳 ⇒ undefined（不把解卡后戳当卡点）', () => {
    // 时序：account.foo 落戳 → 采样一次（from=T0+40）→ 进入未落戳段卡 40s → 解卡后 tick 续体先落 phase.dispatch/
    // account.bar → 采样回调才跑（to）。窗内只有解卡后的戳：末戳距 to 仅几毫秒——它不是卡点，卡前戳又在窗外 ⇒ 如实「未知」
    markActivity('account.foo', T0)
    markActivity('phase.dispatch', T0 + 40_040)
    markActivity('account.bar', T0 + 40_045)
    expect(locateStall(T0 + 40, T0 + 40_050)).toBeUndefined()
    // 单戳变体（复现：原返回 phase.dispatch gapMs=5）
    resetActivityPoints()
    markActivity('account.foo', T0)
    markActivity('phase.dispatch', T0 + 40_040)
    expect(locateStall(T0 + 40, T0 + 40_045)).toBeUndefined()
    // 对照：卡前戳在窗内（from 早于它）⇒ 相邻空档 40s 定位到它，不受上面条件影响
    resetActivityPoints()
    markActivity('account.foo', T0)
    markActivity('phase.dispatch', T0 + 40_040)
    expect(locateStall(T0 - 40, T0 + 40_050)).toEqual({ point: 'account.foo', at: T0, gapMs: 40_040, nextPoint: 'phase.dispatch' })
    // 对照：真卡前戳的末戳路径——末戳距 to < STALL_GAP_MIN_MS 也不是卡点（解卡后刚落的戳）
    resetActivityPoints()
    markActivity('collect.mirror-gc', T0)
    expect(locateStall(T0 - 40, T0 + 900)).toBeUndefined()
  })
})
