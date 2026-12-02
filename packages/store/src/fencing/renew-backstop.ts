/**
 * fencing/renew-backstop —— 写者围栏续期的 worker_threads 兜底（task-184；docs/quality/writer-fencing.md §10）
 *
 * 事故（2026-12-01 06:00，docs/sentinel-logs/事故-稳定版fence自停-2026-12-01.md）：主循环被一段**同步 I/O**
 * （engine.tick 内 node:sqlite／fs 对外置盘）卡住 ≈123–133s；心跳 setInterval 与主循环同线程同事件循环，
 * 定时器随之冻结 → TTL 120s 内无续期 → 解卡后首个围栏校验判 writer-fence-expired → fail-closed 自停。
 * TTL 多大都只是挪门槛：任何 > TTL−周期 的同步段都会复现。
 *
 * 本件：**独立线程兜底续期**——worker 自带事件循环（主线程卡死时定时器照跑）＋独立 SQLite 连接，调用
 * 的就是 `renewWriterFence` 原函数（**判据单源不改**：代次匹配、未释放、未过期才续，旧代次/过期一律拒）。
 *   - 待命优先：主线程心跳健康时（距上次主线程续期**或拍顶进度** < intervalMs）worker 不碰库——零写锁争用
 *     （task-187 修：静默锚点取两者较晚者——只看续期时，worker 巡检落在心跳定时器到期前后几十毫秒的拍内即误报）；
 *   - 主线程静默 ≥ intervalMs 才代续期，且受**宽限上限**约束：主线程连续静默 > graceMs（默认 2×TTL）即
 *     停止代续期，围栏按 TTL 自然过期 → fail-closed 口径不降级。**可容忍卡顿 = 宽限 + TTL**（生产 240s+120s=360s，
 *     非宽限值本身：最后一次代续期落在 ≈grace，围栏再活一个 TTL；§10.5）——仍只是把自停线从 ≈TTL−周期 往后挪，
 *     guardian 连续 5 次探测失败的强杀线（≈200s）在前；
 *   - 裁决类失败（STALL/writer-fence-*：被 takeover／已释放）原样回传主线程 onError（与心跳同一终态路径）；
 *     瞬时类（BUSY：主线程卡在写事务内持写锁）下一周期再试；**主线程 stop() 之后迟到的 failed 一律忽略**（停机路径
 *     不被翻成 error 停机）；
 *   - worker **基础设施**失败（拉起失败／开库失败／异常退出）≠ 围栏裁决：只回传 infra 供日志，主线程心跳
 *     照旧（= 兜底缺席时行为与 task-178 逐字相同），不锁存、不判坏；
 *   - 锁文件镜像与 daemon_kv **同步**：worker 每次代续期后以 leaseId 认主原子刷新 `<db>.writer.lock` 的
 *     expiresAt/fenceToken（`refreshWriterLeaseMirror`）——否则镜像陈旧会被第二启动者按「TTL 过期」清掉活写者的锁；
 *     刷新失败（缺锁/他锁）只回传标记，围栏权威仍是 daemon_kv（claimWriterFence 内校验），主线程句柄对同一 leaseId 的
 *     内容仍认主（refresh/release 照常）。
 *
 * 入口即本文件（`new Worker(import.meta.url)`，同 ledger/events-chain-worker.ts：Node 原生 type-stripping
 * 下 .ts worker 入口可用）；`isMainThread`/workerData.kind 双守卫——主线程 import 无副作用。
 */
import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { openSqlite } from '../driver.ts'
import { refreshWriterLeaseMirror } from '../writer-lease.ts'
import { renewWriterFence } from './fence.ts'
import { isRetryableRenewError } from './heartbeat.ts'
import type { WriterFenceGrant } from './types.ts'

/** worker 入口标识（防误入：仅 workerData.kind 精确匹配才执行续期循环） */
const WORKER_KIND = 'studio-next/store/writer-fence-renew-backstop/v1'

/**
 * 宽限上限默认 = 2×TTL（TTL 120s → 240s）。宽限是 worker 的**停续点**，不是围栏过期点：最后一次代续期落在
 * ≈grace，围栏再活一个 TTL → 实际可容忍卡顿 ≈ 宽限+TTL（生产 360s；§10.5）。
 */
export function defaultFenceBackstopGraceMs(ttlMs: number): number {
  return 2 * ttlMs
}

interface WorkerInput {
  readonly kind: typeof WORKER_KIND
  readonly dbPath: string
  readonly fenceToken: number
  readonly leaseId: string
  readonly ttlMs: number
  readonly intervalMs: number
  readonly graceMs: number
}

type MainToWorker =
  | { readonly type: 'renewed'; readonly at: number }
  | { readonly type: 'progress'; readonly at: number }
  | { readonly type: 'stop' }

type WorkerToMain =
  | { readonly type: 'ready' }
  | {
      readonly type: 'worker-renewed'
      readonly grant: WriterFenceGrant
      readonly mainSilentMs: number
      /** 锁文件镜像是否已同步刷新（false=缺锁/他锁/IO 失败：以 daemon_kv 为准，主线程下次续期再刷） */
      readonly lockMirrorRefreshed: boolean
    }
  | { readonly type: 'grace-exhausted'; readonly mainSilentMs: number; readonly graceMs: number }
  | { readonly type: 'transient'; readonly message: string; readonly mainSilentMs: number }
  | {
      readonly type: 'failed'
      readonly name: string
      readonly category?: string
      readonly message: string
      readonly subcause?: string
      readonly detail?: string
    }
  | { readonly type: 'infra'; readonly message: string }

/** worker 回传的裁决类失败（字段原样重抛；与主线程 renew 抛出的错误形状一致） */
function rehydrate(outcome: Extract<WorkerToMain, { type: 'failed' }>): Error {
  const err = new Error(outcome.message) as Error & { category?: string; subcause?: string; detail?: string }
  err.name = outcome.name
  if (outcome.category !== undefined) err.category = outcome.category
  if (outcome.subcause !== undefined) err.subcause = outcome.subcause
  if (outcome.detail !== undefined) err.detail = outcome.detail
  return err
}

export interface WriterFenceRenewBackstopStats {
  /** worker 已开库进入待命（false=拉起中或兜底缺席） */
  readonly ready: boolean
  readonly workerRenewCount: number
  readonly lastWorkerRenewAt: number | null
  readonly graceExhausted: boolean
}

export interface WriterFenceRenewBackstop {
  /** 主线程心跳续期成功后调用：worker 回待命（零争用） */
  notifyRenewed(at: number): void
  /** 主循环拍边界调用：宽限计时与静默判定均以此为准（主线程还活着、还在推进；task-187） */
  notifyProgress(at: number): void
  /**
   * 幂等停 worker（task-205 加法：返回退出确认）。resolve(true)＝worker 已退出（其独立连接已关）；超过
   * `stopTimeoutMs` 仍未退出 resolve(false)（如卡在 busy 等待）。**从不 reject**；不 await 即原「即发即忘」语义
   * （worker 已 unref，不拖住进程退出）；同进程内随后要重开库（测试回看、CLI）可 `await stop()` 确认连接已关，
   * 不与末连接关闭时的 checkpoint 独占锁相撞。重复调用返回同一 Promise。
   */
  stop(): Promise<boolean>
  stats(): WriterFenceRenewBackstopStats
}

export interface WriterFenceRenewBackstopOptions {
  readonly dbPath: string
  readonly expected: { readonly fenceToken: number; readonly leaseId: string }
  readonly ttlMs: number
  readonly intervalMs: number
  /** 主线程连续静默上限 = worker 停续点（默认 2×TTL；围栏实际过期点 ≈ 宽限+TTL） */
  readonly graceMs?: number
  /** worker 开库完成、进入待命（兜底真正到位的时刻） */
  onReady?: () => void
  /** worker 代续期成功（主线程静默期间）；lockMirrorRefreshed=false 表示锁文件镜像未同步（以 daemon_kv 为准） */
  onWorkerRenewed?: (grant: WriterFenceGrant, mainSilentMs: number, lockMirrorRefreshed: boolean) => void
  /** 主线程静默超过宽限：worker 停止代续期（围栏将在 ≤TTL 内过期） */
  onGraceExhausted?: (mainSilentMs: number, graceMs: number) => void
  /** 瞬时类失败（BUSY）：worker 下一周期再试；只供观测 */
  onTransient?: (message: string, mainSilentMs: number) => void
  /**
   * 裁决类失败：与主线程心跳同一终态路径（调用方 fail-closed 停机）。
   * 主线程 stop() 之后迟到的裁决**不回调**（worker 可能卡在 busy 等待后才见到 released：停机收口本就要释放围栏）。
   */
  onError?: (err: Error) => void
  /** worker 基础设施失败（非围栏裁决）：兜底缺席，主线程心跳照旧 */
  onInfra?: (message: string) => void
  /** stop() 等待 worker 退出的上限（缺省 6000ms：覆盖 worker 一次 busy 等待 5000ms＋关库；到点 resolve(false)，不 reject） */
  readonly stopTimeoutMs?: number
}

/** 主线程侧：拉起兜底 worker 并维护消息面；返回控制器（notifyRenewed／notifyProgress／stop／stats） */
export function startWriterFenceRenewBackstop(opts: WriterFenceRenewBackstopOptions): WriterFenceRenewBackstop {
  const graceMs = opts.graceMs ?? defaultFenceBackstopGraceMs(opts.ttlMs)
  const input: WorkerInput = {
    kind: WORKER_KIND,
    dbPath: opts.dbPath,
    fenceToken: opts.expected.fenceToken,
    leaseId: opts.expected.leaseId,
    ttlMs: opts.ttlMs,
    intervalMs: opts.intervalMs,
    graceMs,
  }
  let worker: Worker
  let stats: WriterFenceRenewBackstopStats = { ready: false, workerRenewCount: 0, lastWorkerRenewAt: null, graceExhausted: false }
  let stoppedByUs = false
  let exited = false
  let stopping: Promise<boolean> | undefined
  try {
    worker = new Worker(new URL('./renew-backstop.ts', import.meta.url), { workerData: input })
  } catch (err) {
    opts.onInfra?.(`围栏兜底 worker 拉起失败：${err instanceof Error ? err.message : String(err)}`)
    return idleController()
  }
  worker.unref()
  const stop = (): Promise<boolean> => {
    if (stopping) return stopping
    stoppedByUs = true
    try {
      worker.postMessage({ type: 'stop' } satisfies MainToWorker)
    } catch {
      // worker 已退出
    }
    worker.unref()
    stopping = new Promise<boolean>((resolve) => {
      if (exited) {
        resolve(true)
        return
      }
      const timer = setTimeout(() => resolve(false), opts.stopTimeoutMs ?? 6_000)
      timer.unref?.() // 不拖住进程退出（与 worker.unref 同口径）
      worker.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    return stopping
  }
  worker.on('message', (msg: WorkerToMain) => {
    switch (msg.type) {
      case 'ready':
        stats = { ...stats, ready: true }
        opts.onReady?.()
        return
      case 'worker-renewed':
        stats = { ...stats, workerRenewCount: stats.workerRenewCount + 1, lastWorkerRenewAt: Date.now() }
        opts.onWorkerRenewed?.(msg.grant, msg.mainSilentMs, msg.lockMirrorRefreshed)
        return
      case 'grace-exhausted':
        stats = { ...stats, graceExhausted: true }
        opts.onGraceExhausted?.(msg.mainSilentMs, msg.graceMs)
        return
      case 'transient':
        opts.onTransient?.(msg.message, msg.mainSilentMs)
        return
      case 'failed':
        // stop() 已发出（启动失败/停机/restart-exit 收口）：worker 卡在 busy 等待后才见到的裁决一律忽略——
        // 此时围栏本就在释放，再回调 onError 会把优雅停机翻成 stopReason='error'（task-184 返工 B）
        if (stoppedByUs) return
        stop()
        opts.onError?.(rehydrate(msg))
        return
      case 'infra':
        stop()
        opts.onInfra?.(msg.message)
        return
    }
  })
  worker.on('messageerror', (err) => {
    opts.onInfra?.(`围栏兜底 worker 消息解码失败：${err instanceof Error ? err.message : String(err)}`)
  })
  worker.on('error', (err) => {
    opts.onInfra?.(`围栏兜底 worker 异常退出：${err instanceof Error ? err.message : String(err)}`)
  })
  worker.on('exit', (code) => {
    exited = true
    if (!stoppedByUs) opts.onInfra?.(`围栏兜底 worker 意外退出（code=${String(code)}）：兜底缺席，主线程心跳照旧`)
  })
  const post = (msg: MainToWorker): void => {
    if (stoppedByUs) return
    try {
      worker.postMessage(msg)
    } catch {
      // worker 已退出：兜底缺席
    }
  }
  return {
    notifyRenewed: (at) => {
      stats = { ...stats, graceExhausted: false }
      post({ type: 'renewed', at })
    },
    notifyProgress: (at) => post({ type: 'progress', at }),
    stop,
    stats: () => stats,
  }
}

function idleController(): WriterFenceRenewBackstop {
  return {
    notifyRenewed: () => {},
    notifyProgress: () => {},
    stop: () => Promise.resolve(true), // 无 worker 可等：视为已退出
    stats: () => ({ ready: false, workerRenewCount: 0, lastWorkerRenewAt: null, graceExhausted: false }),
  }
}

/** worker 线程主体：独立连接 → 周期巡检（待命／代续期／宽限耗尽）→ 主线程 stop 后关库退出 */
function runRenewBackstopWorker(): void {
  const port = parentPort
  const input = workerData as WorkerInput
  if (port === null) return
  const clock = (): number => Date.now()
  let lastMainRenewAt = clock()
  let lastProgressAt = lastMainRenewAt
  let exhausted = false
  let lastTransientAt = Number.NEGATIVE_INFINITY
  let db: DatabaseSync | undefined
  try {
    if (!existsSync(input.dbPath)) throw new Error(`台账文件不存在（拒建空库）：${input.dbPath}`)
    db = openSqlite(input.dbPath)
  } catch (err) {
    port.postMessage({ type: 'infra', message: `围栏兜底 worker 开库失败：${err instanceof Error ? err.message : String(err)}` } satisfies WorkerToMain)
    port.close()
    return
  }
  port.postMessage({ type: 'ready' } satisfies WorkerToMain)
  const close = (): void => {
    clearInterval(timer)
    db?.close()
    db = undefined
    port.close()
  }
  const timer = setInterval(() => {
    if (db === undefined) return
    const sqlite = db
    const now = clock()
    // task-187：静默锚点 = max(主线程最近续期, 主循环最近拍顶进度)。只看续期会把「心跳定时器晚到几十毫秒」
    // 误判成静默 ≥ intervalMs（10:0x 假阳性：主线程实际每 3s 一拍、healthz 全通）；主循环在转 ⇒ 定时器必会触发，
    // 故拍顶进度与续期同为「主线程活着」的证据，真实卡顿两者皆停 → 判据不变。
    const silentMs = now - Math.max(lastMainRenewAt, lastProgressAt)
    if (silentMs < input.intervalMs) return // 主线程心跳健康：待命，不碰库
    if (now - lastProgressAt > input.graceMs) {
      // 主线程连续静默超过宽限：停止代续期，围栏按 TTL 自然过期（fail-closed 不降级）
      if (!exhausted) {
        exhausted = true
        port.postMessage({ type: 'grace-exhausted', mainSilentMs: now - lastProgressAt, graceMs: input.graceMs } satisfies WorkerToMain)
      }
      return
    }
    try {
      const grant = renewWriterFence(sqlite, { fenceToken: input.fenceToken, leaseId: input.leaseId }, input.ttlMs, clock)
      // 锁文件镜像与 daemon_kv 同步（§10.1）：以 leaseId 认主才换写；失败不改代续期结果（围栏权威 = daemon_kv），
      // 也不得混入下方裁决类分支——单独兜住
      let lockMirrorRefreshed = false
      try {
        lockMirrorRefreshed = refreshWriterLeaseMirror(
          input.dbPath,
          { leaseId: input.leaseId, pid: grant.pid },
          { expiresAt: grant.expiresAt, fenceToken: grant.token, ttlMs: input.ttlMs },
        )
      } catch {
        // 镜像刷新失败：只回传标记
      }
      port.postMessage({ type: 'worker-renewed', grant, mainSilentMs: silentMs, lockMirrorRefreshed } satisfies WorkerToMain)
    } catch (err) {
      if (isRetryableRenewError(err)) {
        // 瞬时类（BUSY：主线程卡在写事务内持写锁）：下一周期再试；每周期至多回传一次
        if (now - lastTransientAt >= input.intervalMs) {
          lastTransientAt = now
          port.postMessage({ type: 'transient', message: err instanceof Error ? err.message : String(err), mainSilentMs: silentMs } satisfies WorkerToMain)
        }
        return
      }
      const e = (err ?? {}) as { name?: unknown; category?: unknown; message?: unknown; subcause?: unknown; detail?: unknown }
      const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
      const category = str(e.category)
      const subcause = str(e.subcause)
      const detail = str(e.detail)
      port.postMessage({
        type: 'failed',
        name: str(e.name) ?? 'Error',
        message: str(e.message) ?? String(err),
        ...(category === undefined ? {} : { category }),
        ...(subcause === undefined ? {} : { subcause }),
        ...(detail === undefined ? {} : { detail }),
      } satisfies WorkerToMain)
      close()
    }
  }, Math.max(25, Math.floor(input.intervalMs / 2)))
  timer.unref?.()
  port.on('message', (msg: MainToWorker) => {
    if (msg.type === 'renewed') {
      lastMainRenewAt = msg.at
      lastProgressAt = Math.max(lastProgressAt, msg.at)
      exhausted = false
    } else if (msg.type === 'progress') {
      lastProgressAt = Math.max(lastProgressAt, msg.at)
    } else if (msg.type === 'stop') {
      close()
    }
  })
}

if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === WORKER_KIND) {
  runRenewBackstopWorker()
}
