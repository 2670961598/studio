/**
 * writer-fence-renew-backstop —— 写者围栏续期 worker_threads 兜底（task-184）
 *
 * 依据：docs/quality/writer-fencing.md §10（主线程同步卡死 → 独立线程代续期；宽限上限 2×TTL；判据单源不改）、
 * docs/sentinel-logs/事故-稳定版fence自停-2026-12-01.md（主线程卡 ≈123–133s > TTL 120s → fence-expired 自停）。
 *
 * 覆盖（真实 SQLite＋真实 worker；主线程用 Atomics.wait 真阻塞——只卡调用线程，worker 照跑）：
 *   0. 宽限默认 = 2×TTL（worker 停续点；围栏实际过期点 = 最后一次代续期（≈宽限）+TTL，§10.5）；
 *   1. 主线程阻塞 > TTL（< 宽限）：worker 代续期 ≥1 次，解卡后主线程 assertCurrent 不抛（**不自停**）；
 *   2. 主线程阻塞 > 宽限＋TTL：worker 停止代续期（onGraceExhausted），围栏按 TTL 过期 → assertCurrent 抛
 *      writer-fence-expired（**fail-closed 不降级**）；
 *   3. 待命：主线程心跳健康（notifyRenewed 持续）时 worker 零续期（零写锁争用）；
 *   4. 裁决类失败（围栏已被 release）：worker 回传 failed → onError（STALL/writer-fence-released），与心跳同一终态路径；
 *   5. 基础设施失败（库文件不存在）：onInfra，不抛、不建空库；
 *   6. stop() 后迟到的裁决类 failed **忽略**（不 onError）：worker 卡在 busy 等待、停机释放围栏后才见到 released——
 *      优雅停机不得被翻成 error（返工 B）；
 *   7. 卡顿期锁文件镜像随代续期同步刷新：第二启动者被 writer-lease-held 拒、活写者锁文件不被删；解卡后主线程续期/关库
 *      仍认自己的锁（返工 D）。
 *
 * 确定性（返工 C）：阻塞前先主线程 renew()＋notifyRenewed（= 生产里心跳续期后通知 worker）——围栏 TTL 与宽限时钟都从
 * 阻塞起点重新计时，worker 就位时延（全量并行下 ≈1s）不再吃掉 TTL；worker 进入代续期的时刻恒 = intervalMs。
 *
 * 变异口径：worker 不代续期（去掉 renewWriterFence 调用）→ 用例 1 转红；去掉宽限判定 → 用例 2 转红；
 * 待命阈值失效（主线程健康也续期）→ 用例 3 转红；裁决类失败按瞬时类吞掉 → 用例 4 转红；
 * 去掉 stop 后的迟到守卫（failed 分支无 stoppedByUs 判定）→ 用例 6 转红；去掉 worker 侧锁文件镜像刷新 → 用例 7 转红。
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  defaultFenceBackstopGraceMs,
  openLedgerWriter,
  startWriterFenceRenewBackstop,
  type FencedLedger,
  type WriterFenceGrant,
  type WriterFenceRenewBackstop,
} from '../../../src/index.ts'
import { releaseWriterFence } from '../../../src/fencing/fence.ts'
import { WRITER_FENCE_KV_KEY } from '../../../src/fencing/types.ts'

const TTL_MS = 1_000
const INTERVAL_MS = 200

/** 真阻塞调用线程（主线程）durationMs：Atomics.wait 只卡本线程，worker 线程照跑 */
function blockMainThread(durationMs: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, durationMs)
}

/** 等 worker 就位（≤10s）：worker 开库完成才进入待命，阻塞前必须等到（并行跑时起得慢）；等待期间每 50ms 续期一次 */
async function awaitReady(writer: FencedLedger, backstop: WriterFenceRenewBackstop): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!backstop.stats().ready) {
    freshFence(writer, backstop) // 等待期间持续续期：TTL 短的用例不被就位时延吃掉（返工 C）
    if (Date.now() > deadline) throw new Error('围栏兜底 worker 10s 内未就位')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  freshFence(writer, backstop)
}

/**
 * 阻塞前刷新围栏并通知 worker（= 生产心跳 onRenewed→notifyRenewed）：TTL 与宽限时钟从阻塞起点计时，
 * 与 worker 就位时延解耦（返工 C：TTL 1s 的用例在全量并行下曾因就位 ≈1s 而红）
 */
function freshFence(writer: FencedLedger, backstop: WriterFenceRenewBackstop): void {
  writer.writerFence.renew()
  backstop.notifyRenewed(Date.now())
}

/** 捕获分类错的 subcause（未抛 → undefined） */
function subcauseOf(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (err) {
    return (err as { subcause?: string }).subcause
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let dir: string
let dbPath: string
let cleanups: Array<() => void> = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'fence-backstop-'))
  dbPath = path.join(dir, 'ledger.sqlite')
  cleanups = []
})
afterEach(() => {
  // 逆序：先关持锁连接，再停 worker，再关写者
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})
afterAll(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
})

function track(b: WriterFenceRenewBackstop): WriterFenceRenewBackstop {
  cleanups.push(() => b.stop())
  return b
}

describe('writer-fence-renew-backstop', () => {
  it('0. 宽限默认 = 2×TTL（TTL 120s → 240s；这是停续点，围栏实际过期点 ≈ 宽限+TTL）', () => {
    expect(defaultFenceBackstopGraceMs(120_000)).toBe(240_000)
  })

  it('1. 主线程阻塞 > TTL（< 宽限）：worker 代续期，解卡后围栏仍有效（不自停）', async () => {
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs: TTL_MS })
    cleanups.push(() => writer.close())
    const grant: WriterFenceGrant = writer.writerFence.currentGrant()
    const renewed: WriterFenceGrant[] = []
    const backstop = track(
      startWriterFenceRenewBackstop({
        dbPath,
        expected: { fenceToken: grant.token, leaseId: grant.leaseId },
        ttlMs: TTL_MS,
        intervalMs: INTERVAL_MS,
        graceMs: 5_000,
        onWorkerRenewed: (g) => renewed.push(g),
      }),
    )
    await awaitReady(writer, backstop)
    freshFence(writer, backstop)
    expect(() => writer.writerFence.assertCurrent('before-block')).not.toThrow()
    blockMainThread(TTL_MS * 2 + 200) // 2.2s：> TTL，远 < 宽限（宽限时钟自 freshFence 起算）
    // 解卡后：围栏由 worker 续着，主线程写口校验不得判过期
    expect(() => writer.writerFence.assertCurrent('after-block')).not.toThrow()
    await waitFor(() => renewed.length >= 1, 1_000)
    expect(backstop.stats().workerRenewCount).toBeGreaterThanOrEqual(1)
    expect(renewed[0]?.token).toBe(grant.token)
    expect(renewed[0]?.renewSeq).toBeGreaterThan(grant.renewSeq)
    expect(backstop.stats().graceExhausted).toBe(false)
  })

  it('2. 主线程阻塞 > 宽限＋TTL：worker 停止代续期，围栏按 TTL 过期（fail-closed 不降级）', async () => {
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs: TTL_MS })
    cleanups.push(() => writer.close())
    const grant = writer.writerFence.currentGrant()
    const renewed: WriterFenceGrant[] = []
    const exhausted: number[] = []
    const backstop2 = track(
      startWriterFenceRenewBackstop({
        dbPath,
        expected: { fenceToken: grant.token, leaseId: grant.leaseId },
        ttlMs: TTL_MS,
        intervalMs: INTERVAL_MS,
        graceMs: 800,
        onWorkerRenewed: (g) => renewed.push(g),
        onGraceExhausted: (silentMs) => exhausted.push(silentMs),
      }),
    )
    await awaitReady(writer, backstop2)
    freshFence(writer, backstop2)
    blockMainThread(2_400) // 自阻塞起：宽限 800ms 内代续期数次 → >800 停；最后一次续期（≤0.9s）+TTL 1.0s → ≈1.9s 过期 < 解卡 2.4s
    expect(() => writer.writerFence.assertCurrent('after-grace')).toThrow(/writer-fence-expired/)
    await waitFor(() => exhausted.length >= 1, 1_000)
    expect(renewed.length).toBeGreaterThanOrEqual(1) // 宽限内确实续过（不是没启动）
    expect(renewed.length).toBeLessThanOrEqual(8) // 宽限 800/巡检 100ms → 至多 ~6 次（容差）
  })

  it('3. 待命：主线程心跳健康时 worker 零续期（零写锁争用）', async () => {
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs: 60_000 })
    cleanups.push(() => writer.close())
    const grant = writer.writerFence.currentGrant()
    const renewed: WriterFenceGrant[] = []
    const backstop = track(
      startWriterFenceRenewBackstop({
        dbPath,
        expected: { fenceToken: grant.token, leaseId: grant.leaseId },
        ttlMs: 60_000,
        intervalMs: INTERVAL_MS,
        graceMs: 5_000,
        onWorkerRenewed: (g) => renewed.push(g),
      }),
    )
    await awaitReady(writer, backstop)
    expect(backstop.stats().ready).toBe(true)
    for (let i = 0; i < 14; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      backstop.notifyRenewed(Date.now()) // 模拟主线程心跳续期（每 50ms 一次，远小于 intervalMs）
    }
    expect(renewed).toEqual([])
    expect(backstop.stats().workerRenewCount).toBe(0)
  })

  it('3b. task-187 假阳性复现：主循环拍顶进度持续（每 50ms）而心跳续期迟滞 > intervalMs → worker 不代续期（主线程没卡，不该碰库）', async () => {
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs: 60_000 })
    cleanups.push(() => writer.close())
    const grant = writer.writerFence.currentGrant()
    const renewed: WriterFenceGrant[] = []
    const backstop = track(
      startWriterFenceRenewBackstop({
        dbPath,
        expected: { fenceToken: grant.token, leaseId: grant.leaseId },
        ttlMs: 60_000,
        intervalMs: INTERVAL_MS,
        graceMs: 5_000,
        onWorkerRenewed: (g) => renewed.push(g),
      }),
    )
    await awaitReady(writer, backstop)
    // 只发拍顶进度、不发续期（= 生产：心跳定时器在本拍晚到；主循环照常每拍 notifyProgress）
    for (let i = 0; i < 14; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      backstop.notifyProgress(Date.now())
    }
    // 累计 ≈700ms ≫ intervalMs(200ms)：旧判据（只看续期）此时已代续期 ≥1 次（10:0x 事故形态）
    expect(renewed).toEqual([])
    expect(backstop.stats().workerRenewCount).toBe(0)
  })

  it('4. 裁决类失败（围栏已 release）：worker 回传 failed → onError（category=STALL），与心跳同一终态路径', async () => {
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs: TTL_MS })
    cleanups.push(() => writer.close())
    const grant = writer.writerFence.currentGrant()
    const errors: Error[] = []
    const backstop = track(
      startWriterFenceRenewBackstop({
        dbPath,
        expected: { fenceToken: grant.token, leaseId: grant.leaseId },
        ttlMs: TTL_MS,
        intervalMs: INTERVAL_MS,
        graceMs: 5_000,
        onError: (err) => errors.push(err),
      }),
    )
    await awaitReady(writer, backstop)
    freshFence(writer, backstop)
    // 另一连接释放围栏（模拟 takeover/释放）：worker 代续期必判负（released 判定先于 expired）
    const other = new DatabaseSync(dbPath)
    expect(releaseWriterFence(other, { fenceToken: grant.token, leaseId: grant.leaseId })).toBe(true)
    other.close()
    blockMainThread(INTERVAL_MS * 2) // 主线程卡住 → worker 到期待命阈值后代续期 → 判负回传
    await waitFor(() => errors.length >= 1, 1_000)
    expect(errors).toHaveLength(1)
    // 形状与主线程 renew 抛出的分类错一致（fenceStall：category/subcause/detail/message）
    const e = errors[0] as Error & { category?: string; subcause?: string; detail?: string }
    expect(e.category).toBe('STALL')
    expect(e.subcause).toBe('writer-fence-released')
    expect(e.message).toMatch(/^STALL\/writer-fence-/)
    expect(typeof e.detail).toBe('string')
    expect(backstop.stats().workerRenewCount).toBe(0)
  })

  it('5. 基础设施失败（库文件不存在）：onInfra，不建空库、不抛', async () => {
    const infra: string[] = []
    const missing = path.join(dir, 'missing.sqlite')
    const backstop = track(
      startWriterFenceRenewBackstop({
        dbPath: missing,
        expected: { fenceToken: 1, leaseId: 'lease-x' },
        ttlMs: TTL_MS,
        intervalMs: INTERVAL_MS,
        onInfra: (message) => infra.push(message),
      }),
    )
    // 预算 10s（= awaitReady 同级）：本例不经 awaitReady（库不存在、无围栏可刷），等的是 worker 拉起→开库失败→回传 onInfra；
    // 全量并行下 worker 就位时延 ≈1s+，3s 预算曾红。只放等待预算（task-184 合并前 verifier 有条件通过项），断言不变。
    await waitFor(() => infra.length >= 1, 10_000)
    expect(infra[0]).toMatch(/开库失败/)
    expect(existsSync(missing)).toBe(false) // 拒建空库
    expect(backstop.stats().workerRenewCount).toBe(0)
  })

  it('6. stop() 后迟到的裁决类 failed 忽略（不 onError）——优雅停机不被翻成 error', async () => {
    const ttlMs = 10_000 // TTL 大：与就位时延解耦，只考停机竞态
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs })
    cleanups.push(() => writer.close())
    const grant = writer.writerFence.currentGrant()
    const errors: Error[] = []
    const backstop = track(
      startWriterFenceRenewBackstop({
        dbPath,
        expected: { fenceToken: grant.token, leaseId: grant.leaseId },
        ttlMs,
        intervalMs: INTERVAL_MS,
        graceMs: 60_000,
        onError: (err) => errors.push(err),
      }),
    )
    await awaitReady(writer, backstop)
    freshFence(writer, backstop)
    // 主线程侧另一连接持写锁：worker 在 ≥intervalMs 的巡检进入代续期 → 卡在 BEGIN IMMEDIATE 的 busy 等待（5s）
    const holder = new DatabaseSync(dbPath)
    cleanups.push(() => holder.close())
    holder.exec('BEGIN IMMEDIATE')
    blockMainThread(INTERVAL_MS * 4) // 800ms：主线程卡住，worker 已进入代续期并卡在 busy 等待
    // 停机收口：先停兜底，再在库内释放围栏（= ledger.close() 的 releaseWriterFence）→ worker 拿到写锁后才见到 released
    backstop.stop()
    const row = holder.prepare('SELECT value FROM daemon_kv WHERE key = ?').get(WRITER_FENCE_KV_KEY) as { value: string }
    holder
      .prepare('UPDATE daemon_kv SET value = ? WHERE key = ?')
      .run(JSON.stringify({ ...JSON.parse(row.value), released: true }), WRITER_FENCE_KV_KEY)
    holder.exec('COMMIT')
    await sleep(600) // worker 的 busy 等待在 COMMIT 后即刻结束 → 回传 failed（迟到）
    expect(errors).toEqual([]) // 迟到的裁决被忽略：stop() 之后不再翻 error
  })

  it('7. 卡顿期锁文件镜像随代续期同步刷新：第二启动者被拒、活写者锁不丢；解卡后主线程续期/关库仍认自己的锁', async () => {
    const ttlMs = 2_000
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs })
    const grant = writer.writerFence.currentGrant()
    const lockPath = `${dbPath}.writer.lock`
    const mirror = (): { pid: number; leaseId: string; expiresAt: number; fenceToken?: number } => JSON.parse(readFileSync(lockPath, 'utf8'))
    const renewed: WriterFenceGrant[] = []
    const mirrorOk: boolean[] = []
    const backstop = track(
      startWriterFenceRenewBackstop({
        dbPath,
        expected: { fenceToken: grant.token, leaseId: grant.leaseId },
        ttlMs,
        intervalMs: INTERVAL_MS,
        graceMs: 60_000,
        onWorkerRenewed: (g, _silentMs, ok) => {
          renewed.push(g)
          mirrorOk.push(ok)
        },
      }),
    )
    await awaitReady(writer, backstop)
    freshFence(writer, backstop)
    const before = mirror().expiresAt
    blockMainThread(ttlMs * 1.5) // 3s > TTL：若镜像不随代续期刷新，此刻锁文件必然陈旧（expiresAt < now）
    await waitFor(() => renewed.length >= 1, 1_000)
    expect(mirrorOk.every((ok) => ok)).toBe(true)
    expect(mirror().expiresAt).toBeGreaterThan(before)
    expect(mirror().expiresAt).toBeGreaterThan(Date.now()) // 镜像未陈旧
    // 第二启动者：锁未过期且持有者活 → writer-lease-held（不进 openLedger、不清理活锁）
    expect(subcauseOf(() => openLedgerWriter(dbPath, 'daemon:backstop-second', { ttlMs }))).toBe('writer-lease-held')
    expect(existsSync(lockPath)).toBe(true)
    expect(mirror().leaseId).toBe(grant.leaseId)
    // 解卡后：主线程句柄对 worker 改写过的锁仍认主——续期刷新镜像、关库删锁
    backstop.stop()
    await sleep(150) // 让 worker 先处理 stop，不再并发改写镜像
    const r = writer.writerFence.renew()
    expect(mirror().expiresAt).toBe(r.expiresAt)
    expect(mirror().fenceToken).toBe(r.token)
    writer.close()
    expect(existsSync(lockPath)).toBe(false)
  })
  it('8. stop() 返回退出确认（task-205）：resolve(true) 时 worker 已退出、其独立连接已关（末连接关闭 → checkpoint 清 -wal/-shm）；幂等同一 Promise', async () => {
    const writer = openLedgerWriter(dbPath, 'daemon:backstop-test', { ttlMs: TTL_MS })
    cleanups.push(() => writer.close())
    const grant = writer.writerFence.currentGrant()
    const backstop = startWriterFenceRenewBackstop({
      dbPath,
      expected: { fenceToken: grant.token, leaseId: grant.leaseId },
      ttlMs: TTL_MS,
      intervalMs: INTERVAL_MS,
      graceMs: 5_000,
    })
    cleanups.push(() => void backstop.stop())
    await awaitReady(writer, backstop)
    freshFence(writer, backstop)
    // 主线程先关库（= 停机收口 ledger.close()）：此刻 worker 是唯一连接 → 它关库时会 checkpoint 并删 WAL/SHM
    writer.close()
    expect(existsSync(`${dbPath}-wal`)).toBe(true) // worker 仍连着：WAL 未清
    const first = backstop.stop()
    expect(backstop.stop()).toBe(first) // 幂等：重复调用同一 Promise
    const startedAt = Date.now()
    await expect(first).resolves.toBe(true) // 从不 reject
    expect(Date.now() - startedAt).toBeLessThan(3_000) // 待命中 worker 收 stop 即关库退出（缺省上限 6000ms 之内）
    // 退出确认的机械证据：worker 的读写连接作为末连接关闭 → checkpoint 完成、WAL/SHM 已删（只读连接关库不删，见 readonly-open）
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
  })
})
