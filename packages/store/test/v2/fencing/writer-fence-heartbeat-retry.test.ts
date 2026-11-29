/**
 * writer-fence-heartbeat-retry —— 写者围栏心跳续期瞬时失败重试与默认 TTL 120s（task-178）
 *
 * 依据：docs/quality/writer-fencing.md §7.1（默认 TTL 120s／周期 40s）、§7.2（续期重试）、
 * §7.5（变异与测试口径）。
 *
 * 覆盖：
 *   1. 瞬时类（未分类）失败一次后成功：退避 500ms 重试一次即恢复，不触发 onError；
 *   2. 连续失败 fail-closed：重试仍失败 → onError 恰一次、停表、此后不再续期；
 *   3. 裁决类失败（STALL/writer-fence-*、CONFIG_INVALID）不重试，立即 onError、无 onRetry；
 *   4. 退避窗内显式 renewNow/renewIfDue 不抢先重试；stop() 清理未决重试定时器；
 *   5. 健康路径零额外定时器；恢复后下一次后台续期不晚于原周期相位（不多延迟正常周期）；
 *   6. onRetry 回调抛错不破坏重试状态机；
 *   7. retryDelayMs 非法 → CONFIG_INVALID/writer-fence-retry-delay-invalid；
 *   8. 真实 SQLite 写锁争用（另一连接持 BEGIN IMMEDIATE）：BUSY → 重试成功（renewSeq+1）；
 *   9. 默认 TTL：openLedgerWriter 无参 grant.ttlMs=120_000、心跳周期 40_000。
 *
 * 变异口径：去掉重试（失败即 onError）→ 用例 1/4/5/8 转红；去掉分类判定 → 用例 3 转红。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configInvalid } from '@studio-next/contract'
import {
  DEFAULT_FENCE_RETRY_DELAY_MS,
  DEFAULT_WRITER_LEASE_TTL_MS,
  defaultFenceRenewIntervalMs,
  isRetryableRenewError,
  openLedgerWriter,
  startWriterFenceHeartbeat,
  type WriterFenceGrant,
  type WriterFenceRetryEvent,
  type WriterFenceVerifier,
} from '../../../src/index.ts'
import { fenceStall } from '../../../src/fencing/fence.ts'

const T0 = 1_700_000_000_000

type Script = { readonly ok: WriterFenceGrant } | { readonly throw: unknown }

function grant(renewSeq: number): WriterFenceGrant {
  const at = T0 + renewSeq * 1_000
  return {
    token: 1,
    leaseId: 'lease-retry',
    owner: 'daemon:test',
    pid: 4242,
    acquiredAt: T0,
    renewedAt: at,
    ttlMs: 120_000,
    expiresAt: at + 120_000,
    renewSeq,
  }
}

/** 脚本化 verifier：第 i 次 renew() 按脚本第 i 项返回授权或抛出给定值（超出脚本恒返回最新授权） */
function scriptedVerifier(script: readonly Script[]): { verifier: WriterFenceVerifier; calls: () => number } {
  let calls = 0
  let latest = grant(0)
  const verifier: WriterFenceVerifier = {
    currentGrant: () => latest,
    assertCurrent: () => latest,
    isReleased: () => false,
    renew: (): WriterFenceGrant => {
      const step = script[calls]
      calls += 1
      if (step !== undefined && 'throw' in step) throw step.throw
      latest = step !== undefined && 'ok' in step ? step.ok : latest
      return latest
    },
  }
  return { verifier, calls: () => calls }
}

interface Harness {
  readonly v: ReturnType<typeof scriptedVerifier>
  readonly hb: ReturnType<typeof startWriterFenceHeartbeat>
  readonly errors: unknown[]
  readonly retries: WriterFenceRetryEvent[]
  readonly renewed: WriterFenceGrant[]
}

function start(script: readonly Script[], opts: { intervalMs?: number; retryDelayMs?: number; onRetry?: (e: WriterFenceRetryEvent) => void } = {}): Harness {
  const v = scriptedVerifier(script)
  const errors: unknown[] = []
  const retries: WriterFenceRetryEvent[] = []
  const renewed: WriterFenceGrant[] = []
  const hb = startWriterFenceHeartbeat(v.verifier, {
    intervalMs: opts.intervalMs ?? 60_000,
    onError: (err) => errors.push(err),
    onRenewed: (g) => renewed.push(g),
    onRetry: opts.onRetry ?? ((e) => retries.push(e)),
    ...(opts.retryDelayMs !== undefined ? { retryDelayMs: opts.retryDelayMs } : {}),
    unref: false,
  })
  return { v, hb, errors, retries, renewed }
}

/** 瞬时类失败样本：node:sqlite 原样抛出的未分类错误形状（无 category） */
const busy = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })

const roots: string[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('写者围栏心跳：续期瞬时失败重试一次（task-178；docs/quality/writer-fencing.md §7.2）', () => {
  it('瞬时类失败一次后成功：退避 500ms 重试一次即恢复，不触发 onError', () => {
    const h = start([{ throw: busy }, { ok: grant(1) }])
    expect(h.hb.renewNow()).toBe(false)
    expect(h.hb.isStopped()).toBe(false)
    expect(h.hb.isRetryPending()).toBe(true)
    expect(h.hb.lastError()).toBe(busy)
    expect(h.errors).toEqual([])
    expect(h.retries).toEqual([{ kind: 'scheduled', err: busy, retryInMs: DEFAULT_FENCE_RETRY_DELAY_MS }])
    expect(DEFAULT_FENCE_RETRY_DELAY_MS).toBe(500)
    vi.advanceTimersByTime(499)
    expect(h.v.calls()).toBe(1)
    vi.advanceTimersByTime(1)
    expect(h.v.calls()).toBe(2)
    expect(h.hb.isRetryPending()).toBe(false)
    expect(h.hb.isStopped()).toBe(false)
    expect(h.hb.lastError()).toBeUndefined()
    expect(h.errors).toEqual([])
    expect(h.retries[1]).toMatchObject({ kind: 'recovered', err: busy, retryInMs: 500, grant: { renewSeq: 1 } })
    expect(h.renewed).toEqual([grant(1)])
    expect(h.hb.lastGrant()).toEqual(grant(1))
    h.hb.stop()
  })

  it('连续失败 fail-closed：重试仍失败 → onError 恰一次、停表、此后不再续期', () => {
    const second = new Error('disk I/O error')
    const h = start([{ throw: busy }, { throw: second }, { ok: grant(9) }])
    expect(h.hb.renewNow()).toBe(false)
    expect(h.errors).toEqual([])
    vi.advanceTimersByTime(DEFAULT_FENCE_RETRY_DELAY_MS)
    expect(h.v.calls()).toBe(2)
    expect(h.errors).toEqual([second])
    expect(h.hb.isStopped()).toBe(true)
    expect(h.hb.isRetryPending()).toBe(false)
    expect(h.hb.lastError()).toBe(second)
    expect(h.retries.map((r) => r.kind)).toEqual(['scheduled'])
    expect(h.renewed).toEqual([])
    vi.advanceTimersByTime(10 * 60_000)
    expect(h.v.calls()).toBe(2)
    expect(h.errors).toHaveLength(1)
    expect(h.hb.renewNow()).toBe(false)
    expect(h.hb.renewIfDue()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('裁决类失败不重试：STALL/writer-fence-* 与 CONFIG_INVALID 立即 onError、无 onRetry', () => {
    const verdicts: unknown[] = [
      fenceStall('writer-fence-stale', '新写者已接管'),
      fenceStall('writer-fence-expired', 'op=renew 租约已过期'),
      fenceStall('writer-fence-released', '写者租约已关闭/释放'),
    ]
    try {
      configInvalid('writer-lease-ttl-invalid', 'ttlMs 须为正整数')
    } catch (err) {
      verdicts.push(err)
    }
    expect(verdicts).toHaveLength(4)
    for (const verdict of verdicts) {
      const h = start([{ throw: verdict }, { ok: grant(1) }])
      expect(h.hb.renewNow()).toBe(false)
      // 立即（同步）终态 fail-closed——与 task-174 严格口径一致
      expect(h.errors).toEqual([verdict])
      expect(h.hb.isStopped()).toBe(true)
      expect(h.hb.isRetryPending()).toBe(false)
      expect(h.retries).toEqual([])
      vi.advanceTimersByTime(5_000)
      expect(h.v.calls()).toBe(1)
      expect(h.errors).toHaveLength(1)
    }
  })

  it('isRetryableRenewError：未分类/非对象=true；任何带 category 的分类错=false', () => {
    expect(isRetryableRenewError(busy)).toBe(true)
    expect(isRetryableRenewError(new Error('unknown'))).toBe(true)
    expect(isRetryableRenewError('string')).toBe(true)
    expect(isRetryableRenewError(undefined)).toBe(true)
    expect(isRetryableRenewError(null)).toBe(true)
    expect(isRetryableRenewError(fenceStall('writer-fence-stale', 'x'))).toBe(false)
    expect(isRetryableRenewError({ category: 'OTHER' })).toBe(false)
    expect(isRetryableRenewError({ category: undefined })).toBe(true)
  })

  it('抛出值恰为 undefined 的失败同样只重试一次：失败→重试→再失败 终态 onError', () => {
    const h = start([{ throw: undefined }, { throw: undefined }])
    expect(h.hb.renewNow()).toBe(false)
    expect(h.hb.isRetryPending()).toBe(true)
    expect(h.retries).toHaveLength(1)
    vi.advanceTimersByTime(DEFAULT_FENCE_RETRY_DELAY_MS)
    expect(h.v.calls()).toBe(2)
    expect(h.hb.isStopped()).toBe(true)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]).toBeUndefined()
    vi.advanceTimersByTime(10_000)
    expect(h.v.calls()).toBe(2)
  })

  it('退避窗内 renewNow/renewIfDue 不抢先重试（返回 false、不置终态失败），由定时器到点执行唯一重试', () => {
    const h = start([{ throw: busy }, { ok: grant(1) }, { ok: grant(2) }], { intervalMs: 1_000 })
    expect(h.hb.renewNow()).toBe(false)
    vi.advanceTimersByTime(200)
    // 主循环拍前兜底：距上次续期已超 intervalMs 也不得抢先（retryPending 优先）
    expect(h.hb.renewIfDue()).toBe(false)
    expect(h.hb.renewNow()).toBe(false)
    expect(h.v.calls()).toBe(1)
    expect(h.errors).toEqual([])
    expect(h.hb.isStopped()).toBe(false)
    vi.advanceTimersByTime(300)
    expect(h.v.calls()).toBe(2)
    expect(h.hb.isStopped()).toBe(false)
    expect(h.errors).toEqual([])
    // 恢复后显式续期照常
    expect(h.hb.renewNow()).toBe(true)
    expect(h.v.calls()).toBe(3)
    h.hb.stop()
  })

  it('后台周期定时器触发的失败同样走重试：周期续期失败 → 退避重试成功，全程不触发 onError', () => {
    const h = start([{ ok: grant(1) }, { throw: busy }, { ok: grant(2) }], { intervalMs: 1_000 })
    vi.advanceTimersByTime(1_000)
    expect(h.v.calls()).toBe(1)
    expect(h.renewed).toEqual([grant(1)])
    vi.advanceTimersByTime(1_000) // 周期第 2 拍：瞬时失败 → 排定重试
    expect(h.v.calls()).toBe(2)
    expect(h.hb.isRetryPending()).toBe(true)
    expect(h.retries.map((r) => r.kind)).toEqual(['scheduled'])
    expect(vi.getTimerCount()).toBe(2) // 周期定时器 + 退避重试定时器
    vi.advanceTimersByTime(500)
    expect(h.v.calls()).toBe(3)
    expect(h.hb.isRetryPending()).toBe(false)
    expect(h.hb.isStopped()).toBe(false)
    expect(h.errors).toEqual([])
    expect(h.retries.map((r) => r.kind)).toEqual(['scheduled', 'recovered'])
    expect(h.renewed).toEqual([grant(1), grant(2)])
    expect(vi.getTimerCount()).toBe(1)
    h.hb.stop()
  })

  it('健康路径零额外定时器；恢复后下一次后台续期落在原周期相位（不晚于原定时刻，不多延迟）', () => {
    const h = start(
      [{ ok: grant(1) }, { ok: grant(2) }, { throw: busy }, { ok: grant(3) }, { ok: grant(4) }],
      { intervalMs: 1_000 },
    )
    expect(vi.getTimerCount()).toBe(1)
    expect(h.retries).toEqual([])
    vi.advanceTimersByTime(1_000)
    expect(h.v.calls()).toBe(1)
    vi.advanceTimersByTime(999)
    expect(h.v.calls()).toBe(1)
    vi.advanceTimersByTime(1)
    expect(h.v.calls()).toBe(2)
    vi.advanceTimersByTime(1_000) // t=3000：瞬时失败 → 排定重试（t=3500 执行）
    expect(h.v.calls()).toBe(3)
    expect(vi.getTimerCount()).toBe(2)
    vi.advanceTimersByTime(500)
    expect(h.v.calls()).toBe(4)
    expect(h.hb.isStopped()).toBe(false)
    expect(vi.getTimerCount()).toBe(1) // 重试定时器已清
    // 原周期相位 t=4000 即续期（≤ 重试成功时刻 3500 + interval 1000）
    vi.advanceTimersByTime(499)
    expect(h.v.calls()).toBe(4)
    vi.advanceTimersByTime(1)
    expect(h.v.calls()).toBe(5)
    expect(h.errors).toEqual([])
    h.hb.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stop() 清理未决重试定时器：不再重试、不触发 onError、无残留句柄', () => {
    const h = start([{ throw: busy }])
    expect(h.hb.renewNow()).toBe(false)
    expect(vi.getTimerCount()).toBe(2)
    h.hb.stop()
    expect(vi.getTimerCount()).toBe(0)
    expect(h.hb.isRetryPending()).toBe(false)
    expect(h.hb.isStopped()).toBe(true)
    vi.advanceTimersByTime(10_000)
    expect(h.v.calls()).toBe(1)
    expect(h.errors).toEqual([])
    expect(h.retries.map((r) => r.kind)).toEqual(['scheduled'])
  })

  it('onRetry 回调抛错不破坏重试状态机：scheduled 抛错后重试照常执行，recovered 抛错不影响续期成功', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const h = start([{ throw: busy }, { ok: grant(1) }, { ok: grant(2) }], {
        intervalMs: 1_000,
        onRetry: () => {
          throw new Error('audit sink down')
        },
      })
      expect(h.hb.renewNow()).toBe(false)
      expect(h.hb.isRetryPending()).toBe(true)
      expect(vi.getTimerCount()).toBe(2) // 已排定的重试不受回调抛错影响
      vi.advanceTimersByTime(500)
      expect(h.v.calls()).toBe(2)
      expect(h.hb.isStopped()).toBe(false)
      expect(h.hb.isRetryPending()).toBe(false)
      expect(h.hb.lastGrant()).toEqual(grant(1))
      expect(h.errors).toEqual([])
      expect(h.renewed).toEqual([grant(1)])
      expect(h.hb.renewNow()).toBe(true)
      expect(errSpy).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(1)
      h.hb.stop()
    } finally {
      errSpy.mockRestore()
    }
  })

  it('retryDelayMs 非法 → CONFIG_INVALID/writer-fence-retry-delay-invalid（0 合法；非整数/负数/NaN/Infinity 拒启）', () => {
    const { verifier } = scriptedVerifier([])
    const onError = (): void => {}
    expect(() => startWriterFenceHeartbeat(verifier, { onError, retryDelayMs: 0 })).not.toThrow()
    expect(vi.getTimerCount()).toBe(1)
    vi.clearAllTimers()
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => startWriterFenceHeartbeat(verifier, { onError, retryDelayMs: bad })).toThrow(
        /CONFIG_INVALID\/writer-fence-retry-delay-invalid/,
      )
    }
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('真实 SQLite：写锁争用下的续期重试与默认 TTL 120s（§7.1/§7.2）', () => {
  it('另一连接持写锁 → 续期 BUSY（未分类）排定重试；锁释放后重试成功 renewSeq+1，不 fail-closed', async () => {
    vi.useRealTimers()
    const root = await mkdtemp(path.join(tmpdir(), 'sn-fence-retry-'))
    roots.push(root)
    const dbPath = path.join(root, 'ledger.sqlite')
    const writer = openLedgerWriter(dbPath, 'daemon:retry-test')
    // 缩短本连接 busy_timeout（缺省 5000ms）：BUSY 快速返回，验证失败形状与重试路径（不改生产缺省）
    writer.db.exec('PRAGMA busy_timeout = 20')
    const holder = new DatabaseSync(dbPath)
    const errors: unknown[] = []
    const retries: string[] = []
    const hb = startWriterFenceHeartbeat(writer.writerFence, {
      retryDelayMs: 50,
      unref: false,
      onError: (err) => errors.push(err),
      onRetry: (event) => retries.push(event.kind),
    })
    try {
      expect(hb.intervalMs).toBe(defaultFenceRenewIntervalMs(writer.writerFence.currentGrant().ttlMs))
      holder.exec('BEGIN IMMEDIATE')
      expect(hb.renewNow()).toBe(false)
      expect(errors).toEqual([])
      expect(hb.isStopped()).toBe(false)
      expect(hb.isRetryPending()).toBe(true)
      expect(isRetryableRenewError(hb.lastError())).toBe(true)
      expect(String((hb.lastError() as Error).message)).toMatch(/locked|busy/i)
      expect(retries).toEqual(['scheduled'])
      holder.exec('ROLLBACK')
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(retries).toEqual(['scheduled', 'recovered'])
      expect(errors).toEqual([])
      expect(hb.isStopped()).toBe(false)
      expect(hb.lastError()).toBeUndefined()
      expect(writer.writerFence.currentGrant().renewSeq).toBe(1)
    } finally {
      hb.stop()
      holder.close()
      writer.close()
    }
  })

  it('锁持续不释放 → 重试仍 BUSY → 终态 fail-closed（onError 恰一次、停表）', async () => {
    vi.useRealTimers()
    const root = await mkdtemp(path.join(tmpdir(), 'sn-fence-retry-'))
    roots.push(root)
    const dbPath = path.join(root, 'ledger.sqlite')
    const writer = openLedgerWriter(dbPath, 'daemon:retry-test')
    writer.db.exec('PRAGMA busy_timeout = 20')
    const holder = new DatabaseSync(dbPath)
    const errors: unknown[] = []
    const hb = startWriterFenceHeartbeat(writer.writerFence, {
      retryDelayMs: 50,
      unref: false,
      onError: (err) => errors.push(err),
    })
    try {
      holder.exec('BEGIN IMMEDIATE')
      expect(hb.renewNow()).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(hb.isStopped()).toBe(true)
      expect(errors).toHaveLength(1)
      expect(String((errors[0] as Error).message)).toMatch(/locked|busy/i)
      expect(writer.writerFence.currentGrant().renewSeq).toBe(0)
    } finally {
      hb.stop()
      holder.exec('ROLLBACK')
      holder.close()
      writer.close()
    }
  })

  it('默认 TTL 120s：openLedgerWriter 无参 grant.ttlMs=120_000，心跳周期 40_000', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sn-fence-ttl-'))
    roots.push(root)
    const dbPath = path.join(root, 'ledger.sqlite')
    expect(DEFAULT_WRITER_LEASE_TTL_MS).toBe(120_000)
    expect(defaultFenceRenewIntervalMs(DEFAULT_WRITER_LEASE_TTL_MS)).toBe(40_000)
    const writer = openLedgerWriter(dbPath, 'daemon:ttl-default')
    const hb = startWriterFenceHeartbeat(writer.writerFence, { onError: () => {} })
    try {
      const g = writer.writerFence.currentGrant()
      expect(g.ttlMs).toBe(120_000)
      expect(g.expiresAt - g.acquiredAt).toBe(120_000)
      expect(hb.intervalMs).toBe(40_000)
      expect(hb.lastGrant().ttlMs).toBe(120_000)
    } finally {
      hb.stop()
      writer.close()
    }
  })
})
