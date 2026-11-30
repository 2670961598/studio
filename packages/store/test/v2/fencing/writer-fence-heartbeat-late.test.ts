/**
 * writer-fence-heartbeat-late —— 心跳续期滞后观测与续期计数（task-184）
 *
 * 依据：docs/quality/writer-fencing.md §10.3（续期滞后 > TTL/2 即在续期**之前**回调 onLate——解卡后第一手证据，
 * 先于续期成败；事故里 123–133s 卡顿没留任何记录）。
 *
 * 覆盖：
 *   1. 正常周期续期（间隔 = TTL/3 < TTL/2）不触发 onLate，renewCount 递增、lastRenewAt 推进；
 *   2. 时钟跃迁 > TTL/2 后 renewIfDue：先 onLate（lateMs/thresholdMs=TTL/2）再续期，滞后记录保留；
 *   3. 解卡后 renew 判过期（裁决类）：onLate 仍先于 onError 触发（证据不丢）；
 *   4. onLate 回调抛错不破坏续期状态机（续期照常成功）。
 *
 * 变异口径：去掉 attempt() 内滞后判定 → 用例 2/3 转红；把判定挪到续期之后 → 用例 3 转红。
 */
import { describe, expect, it } from 'vitest'
import { startWriterFenceHeartbeat, type WriterFenceGrant, type WriterFenceLateInfo, type WriterFenceVerifier } from '../../../src/index.ts'

const T0 = 1_700_000_000_000
const TTL = 120_000

function grant(renewSeq: number, at: number): WriterFenceGrant {
  return { token: 1, leaseId: 'lease-late', owner: 'daemon:test', pid: 4242, acquiredAt: T0, renewedAt: at, ttlMs: TTL, expiresAt: at + TTL, renewSeq }
}

function scriptedVerifier(expireAtRenew: boolean): { verifier: WriterFenceVerifier; renews: () => number } {
  let seq = 0
  let renews = 0
  let current = grant(0, T0)
  const verifier: WriterFenceVerifier = {
    currentGrant: () => current,
    isReleased: () => false,
    assertCurrent: () => current,
    renew: () => {
      if (expireAtRenew) {
        const err = new Error('STALL/writer-fence-expired：写者租约 TTL 已过期（op=renew）') as Error & { category: string; subcause: string; detail: string }
        err.category = 'STALL'
        err.subcause = 'writer-fence-expired'
        err.detail = 'expired'
        throw err
      }
      renews += 1
      seq += 1
      current = grant(seq, lastClock)
      return current
    },
  }
  return { verifier, renews: () => renews }
}

let lastClock = T0

describe('writer-fence-heartbeat-late（task-184）', () => {
  it('1. 正常周期续期不触发 onLate；renewCount/lastRenewAt 推进', () => {
    lastClock = T0
    const { verifier, renews } = scriptedVerifier(false)
    const late: WriterFenceLateInfo[] = []
    let clock = T0
    const hb = startWriterFenceHeartbeat(verifier, {
      intervalMs: 40_000,
      clock: () => clock,
      onLate: (info) => late.push(info),
      onError: (err) => {
        throw err
      },
      unref: false,
    })
    clock = T0 + 40_000
    expect(hb.renewIfDue(clock)).toBe(true)
    expect(hb.renewCount()).toBe(1)
    expect(hb.lastRenewAt()).toBe(clock)
    expect(hb.lastRenewLatenessMs()).toBe(0)
    expect(late).toEqual([])
    expect(renews()).toBe(1)
    hb.stop()
  })

  it('2. 时钟跃迁 130s（> TTL/2）后续期：先 onLate 再续期，滞后记录保留', () => {
    lastClock = T0
    const { verifier } = scriptedVerifier(false)
    const order: string[] = []
    const late: WriterFenceLateInfo[] = []
    let clock = T0
    const hb = startWriterFenceHeartbeat(verifier, {
      intervalMs: 40_000,
      clock: () => clock,
      onLate: (info) => {
        order.push('onLate')
        late.push(info)
      },
      onRenewed: () => order.push('onRenewed'),
      onError: (err) => {
        throw err
      },
      unref: false,
    })
    clock = T0 + 130_000 // 事故口径：主线程卡 123–133s
    expect(hb.renewIfDue(clock)).toBe(true)
    expect(order).toEqual(['onLate', 'onRenewed'])
    expect(late).toHaveLength(1)
    expect(late[0]?.lateMs).toBe(130_000)
    expect(late[0]?.thresholdMs).toBe(60_000)
    expect(late[0]?.lastRenewAt).toBe(T0)
    expect(late[0]?.now).toBe(clock)
    expect(hb.lastRenewLatenessMs()).toBe(130_000)
    hb.stop()
  })

  it('3. 解卡后 renew 判过期：onLate 仍先于 onError（证据不丢）', () => {
    lastClock = T0
    const { verifier } = scriptedVerifier(true)
    const order: string[] = []
    const late: number[] = []
    const errors: unknown[] = []
    let clock = T0
    const hb = startWriterFenceHeartbeat(verifier, {
      intervalMs: 40_000,
      clock: () => clock,
      onLate: (info) => {
        order.push('onLate')
        late.push(info.lateMs)
      },
      onError: (err) => {
        order.push('onError')
        errors.push(err)
      },
      unref: false,
    })
    clock = T0 + 130_000
    expect(hb.renewIfDue(clock)).toBe(false)
    expect(order).toEqual(['onLate', 'onError'])
    expect(late).toEqual([130_000])
    expect(errors).toHaveLength(1)
    expect(hb.isStopped()).toBe(true)
    expect(hb.lastRenewLatenessMs()).toBe(130_000)
  })

  it('4. onLate 抛错不破坏续期状态机', () => {
    lastClock = T0
    const { verifier, renews } = scriptedVerifier(false)
    let clock = T0
    const errors: unknown[] = []
    const origErr = console.error
    console.error = (): void => {}
    try {
      const hb = startWriterFenceHeartbeat(verifier, {
        intervalMs: 40_000,
        clock: () => clock,
        onLate: () => {
          throw new Error('观测回调炸了')
        },
        onError: (err) => errors.push(err),
        unref: false,
      })
      clock = T0 + 130_000
      expect(hb.renewIfDue(clock)).toBe(true)
      expect(renews()).toBe(1)
      expect(errors).toEqual([])
      expect(hb.isStopped()).toBe(false)
      hb.stop()
    } finally {
      console.error = origErr
    }
  })
})
