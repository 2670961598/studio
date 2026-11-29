/**
 * fencing/heartbeat —— 跨进程写者围栏周期续期心跳（task-174 P0；ARCH-01 启动/运行期 TTL 竞态修复）
 *
 * 背景（2026-11-29 23:45 部署事故）：
 *   daemon 启动在长初始化之前即取得 30s TTL 围栏，且仅在主循环 tick 边界续期；
 *   启动初始化或单次异步等待 > TTL 时续期循环尚未运行 → `op=renew` 命中 `STALL/writer-fence-expired`
 *   fail-closed 自杀退出。
 *
 * 机制：
 *   - 取得 `FencedLedger` 后立即启动 `setInterval` 心跳（默认周期 `max(25, floor(ttlMs / 3))`，
 *     30s TTL 下每 10s 续期一次；每个 TTL 窗口内至少 2 次续期机会）；
 *   - 只要事件循环在异步 `await`（如 `api.start` / `engine.tick` / `hotReload.check`）间让出控制权，
 *     心跳即推进 `expiresAt` 与锁文件；
 *   - 续期一旦失败（旧代次接管 `writer-fence-stale`、事件循环真正卡死超时 `writer-fence-expired`、
 *     已释放或 IO 异常）：立即停表、记录错误并回调 `onError(err)`——保持严格 fail-closed，
 *     绝不吞错、绝不无 fence 继续写入。
 */
import { configInvalid } from '@studio-next/contract'
import type { WriterFenceGrant, WriterFenceVerifier } from './types.ts'

/** 续期间隔下限（ms；生产 30s TTL 下 floor(ttlMs/3)=10_000ms，小 TTL 测试下允许到 25ms） */
export const DEFAULT_FENCE_RENEW_MIN_INTERVAL_MS = 25

export interface WriterFenceHeartbeatOptions {
  /** 续期间隔（ms；缺省 `max(25, floor(ttlMs / 3))`，须为正整数） */
  readonly intervalMs?: number
  /** 时钟注入（缺省 Date.now；用于确定性 renewIfDue 判定） */
  readonly clock?: () => number
  /** 续期失败回调（fail-closed：调用方须立即停写退出）；触发前心跳自动停表 */
  readonly onError: (err: unknown) => void
  /** 可选成功续期回调（观测/测试断言） */
  readonly onRenewed?: (grant: WriterFenceGrant) => void
  /** 定时器是否 unref（缺省 true：不阻止异常退出进程收口） */
  readonly unref?: boolean
}

export interface WriterFenceHeartbeat {
  readonly intervalMs: number
  /** 最近一次已确认的授权快照 */
  lastGrant(): WriterFenceGrant
  /** 最近一次续期失败错误（undefined = 健康） */
  lastError(): unknown
  /** 立即执行一次续期（已停表返回 false；失败触发 onError 并停表、返回 false） */
  renewNow(): boolean
  /** 距上次续期已达 intervalMs 时触发一次同步续期（同步阻塞后进入关键写前兜底） */
  renewIfDue(now?: number): boolean
  /** 停止后台续期定时器（幂等） */
  stop(): void
  /** 心跳是否已停止 */
  isStopped(): boolean
}

/** 计算默认续期间隔：`max(25, floor(ttlMs / 3))` */
export function defaultFenceRenewIntervalMs(ttlMs: number): number {
  return Math.max(DEFAULT_FENCE_RENEW_MIN_INTERVAL_MS, Math.floor(ttlMs / 3))
}

/**
 * 启动写者围栏后台续期心跳：
 *   - 取得 `openLedgerWriter` 后即刻调用，覆盖启动期异步等待与运行期长拍；
 *   - 任一续期失败即停表并触发 `onError`（fail-closed）；
 *   - 退出/停机前必须在 `finally` 调用 `stop()` 清理定时器句柄。
 */
export function startWriterFenceHeartbeat(
  verifier: WriterFenceVerifier,
  opts: WriterFenceHeartbeatOptions,
): WriterFenceHeartbeat {
  const initial = verifier.currentGrant()
  const intervalMs = opts.intervalMs ?? defaultFenceRenewIntervalMs(initial.ttlMs)
  if (typeof intervalMs !== 'number' || !Number.isInteger(intervalMs) || intervalMs <= 0) {
    configInvalid('writer-fence-renew-interval-invalid', `intervalMs 须为正整数毫秒，实得 ${String(intervalMs)}`)
  }
  const clock = opts.clock ?? ((): number => Date.now())
  let latest: WriterFenceGrant = initial
  let lastRenewAt = clock()
  let failure: unknown = undefined
  let stopped = false

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }

  const renewNow = (): boolean => {
    if (stopped) return false
    if (verifier.isReleased()) {
      stop()
      return false
    }
    try {
      const renewed = verifier.renew()
      latest = renewed
      lastRenewAt = clock()
      opts.onRenewed?.(renewed)
      return true
    } catch (err) {
      failure = err
      stop()
      opts.onError(err)
      return false
    }
  }

  const timer = setInterval(() => {
    renewNow()
  }, intervalMs)
  if (opts.unref !== false) timer.unref?.()

  return {
    intervalMs,
    lastGrant: () => latest,
    lastError: () => failure,
    renewNow,
    renewIfDue: (now?: number): boolean => {
      if (stopped) return false
      const at = now ?? clock()
      if (at - lastRenewAt < intervalMs) return true
      return renewNow()
    },
    stop,
    isStopped: () => stopped,
  }
}
