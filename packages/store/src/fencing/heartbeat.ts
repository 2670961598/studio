/**
 * fencing/heartbeat —— 跨进程写者围栏周期续期心跳（task-174 P0；ARCH-01 启动/运行期 TTL 竞态修复；
 * task-178 续期瞬时失败重试）
 *
 * 背景（2026-11-29 23:45 部署事故）：
 *   daemon 启动在长初始化之前即取得 TTL 围栏，且仅在主循环 tick 边界续期；
 *   启动初始化或单次异步等待 > TTL 时续期循环尚未运行 → `op=renew` 命中 `STALL/writer-fence-expired`
 *   fail-closed 自杀退出。
 * 运行期证据（task-178，docs/quality/writer-fencing.md §7）：事件循环被同步阻塞（外部盘 I/O/阻塞作业）
 *   59.7s/20.4s/14.2s → 心跳停摆 → 30s TTL 下 `op=renew` 过期自杀 19 次。处置：默认 TTL 120s（周期 40s，
 *   容忍约 80s 停顿）+ 续期**瞬时类**失败短退避重试 1 次（本文件）+ 停机超时强退（assembly/serve/lifecycle）。
 *
 * 机制：
 *   - 取得 `FencedLedger` 后立即启动 `setInterval` 心跳（默认周期 `max(25, floor(ttlMs / 3))`，
 *     120s TTL 下每 40s 续期一次；每个 TTL 窗口内至少 2 次续期机会）；
 *   - 只要事件循环在异步 `await`（如 `api.start` / `engine.tick` / `hotReload.check`）间让出控制权，
 *     心跳即推进 `expiresAt` 与锁文件；
 *   - 续期失败分类（docs/quality/writer-fencing.md §7.2）：
 *       · 裁决类——带 `category` 的分类错（`STALL/writer-fence-*`、`CONFIG_INVALID/*`）：对持久围栏状态的
 *         确定性判定，重试不可能改变结果 → 立即停表并回调 `onError`（严格 fail-closed，与 task-174 相同）；
 *       · 瞬时类——未分类异常（`BEGIN IMMEDIATE` BUSY、SQLite IO、外部盘瞬时不可用、未知异常）：先回调
 *         `onRetry(scheduled)` 并 `setTimeout(retryDelayMs)` 后重试**一次**（不阻塞事件循环）；成功 → 回调
 *         `onRetry(recovered)` 继续正常周期；再失败 → 停表并回调 `onError`（终态 fail-closed）。
 *   - 退避窗内的显式 `renewNow()` / `renewIfDue()` 不抢先重试（返回 false、不置终态失败），由定时器到点
 *     执行唯一重试；窗内写口仍由 `runFencedTransaction` 事务内围栏校验保护——绝不吞错、绝不无 fence 写入。
 */
import { configInvalid } from '@studio-next/contract'
import type { WriterFenceGrant, WriterFenceVerifier } from './types.ts'

/** 续期间隔下限（ms；生产 120s TTL 下 floor(ttlMs/3)=40_000ms，小 TTL 测试下允许到 25ms） */
export const DEFAULT_FENCE_RENEW_MIN_INTERVAL_MS = 25

/** 续期瞬时类失败后的退避重试延时缺省（ms；仅重试一次，task-178） */
export const DEFAULT_FENCE_RETRY_DELAY_MS = 500

/** 续期失败是否属于可重试的瞬时类：未分类异常（无 `category`）才重试；分类错是对持久状态的确定性裁决 */
export function isRetryableRenewError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return true
  return (err as { category?: unknown }).category === undefined
}

/** 续期重试观测事件（`scheduled`：已排定一次退避重试；`recovered`：该次重试成功、已恢复正常周期） */
export type WriterFenceRetryEvent =
  | { readonly kind: 'scheduled'; readonly err: unknown; readonly retryInMs: number }
  | {
      readonly kind: 'recovered'
      readonly err: unknown
      readonly retryInMs: number
      readonly grant: WriterFenceGrant
    }

export interface WriterFenceHeartbeatOptions {
  /** 续期间隔（ms；缺省 `max(25, floor(ttlMs / 3))`，须为正整数） */
  readonly intervalMs?: number
  /** 时钟注入（缺省 Date.now；用于确定性 renewIfDue 判定） */
  readonly clock?: () => number
  /**
   * 续期终态失败回调（fail-closed：调用方须立即停写退出）；触发前心跳自动停表。
   * 裁决类失败立即触发；瞬时类失败在唯一一次退避重试仍失败后触发——整个失败事件至多一次。
   */
  readonly onError: (err: unknown) => void
  /** 可选成功续期回调（观测/测试断言） */
  readonly onRenewed?: (grant: WriterFenceGrant) => void
  /**
   * 可选重试观测回调（日志/审计；task-178）。排定重试先于回调执行；观测回调恒不破坏续期状态机：
   * 回调抛错只留一行日志（不影响已排定的重试，也不改写续期结果）。
   * 瞬时类失败排定重试时触发 `scheduled`；该次重试成功时触发 `recovered`（随后另有 `onRenewed`）。
   */
  readonly onRetry?: (event: WriterFenceRetryEvent) => void
  /** 瞬时类失败后的退避重试延时（ms；缺省 500；须为非负整数——测试可注入小值） */
  readonly retryDelayMs?: number
  /** 定时器是否 unref（缺省 true：不阻止异常退出进程收口） */
  readonly unref?: boolean
  /**
   * 续期滞后告警（task-184，§10.3）：续期时刻距上次续期 > TTL/2 即在续期**之前**回调——主线程被同步段
   * 卡住解卡后，无论本次续期成败都先留一行滞后证据（事故里 123–133s 卡顿没留任何 lag 记录）。
   * 回调抛错只留日志，不影响续期状态机。
   */
  readonly onLate?: (info: WriterFenceLateInfo) => void
}

/** 续期滞后观测（lateMs = 本次续期时刻 − 上次续期时刻；thresholdMs = floor(ttlMs/2)） */
export interface WriterFenceLateInfo {
  readonly lateMs: number
  readonly thresholdMs: number
  readonly lastRenewAt: number
  readonly now: number
}

export interface WriterFenceHeartbeat {
  readonly intervalMs: number
  /** 最近一次已确认的授权快照 */
  lastGrant(): WriterFenceGrant
  /** 最近一次续期失败错误（undefined = 无未决失败；退避等待中为首次失败，重试成功即清；终态失败后保留） */
  lastError(): unknown
  /**
   * 立即执行一次续期：`true` = 本次确认续期成功；`false` = 未续期成功（已停表 / 退避等待中 / 本次失败）。
   * 只有终态失败才触发 `onError` 并停表。
   */
  renewNow(): boolean
  /** 距上次续期已达 intervalMs 时触发一次同步续期（同步阻塞后进入关键写前兜底）；语义同 renewNow */
  renewIfDue(now?: number): boolean
  /** 停止后台续期定时器与未决重试定时器（幂等） */
  stop(): void
  /** 心跳是否已停止 */
  isStopped(): boolean
  /** 是否处于瞬时类失败后的退避等待（已排定、尚未执行的重试） */
  isRetryPending(): boolean
  /** 成功续期累计次数（task-184 观测：healthz fence.renewCount） */
  renewCount(): number
  /** 最近一次成功续期时刻（clock 域；初始 = 心跳启动时刻） */
  lastRenewAt(): number
  /** 最近一次续期滞后（ms；仅最近一次续期距上次 > TTL/2 时记录，否则保留上一次记录；初值 0） */
  lastRenewLatenessMs(): number
}

/** 计算默认续期间隔：`max(25, floor(ttlMs / 3))` */
export function defaultFenceRenewIntervalMs(ttlMs: number): number {
  return Math.max(DEFAULT_FENCE_RENEW_MIN_INTERVAL_MS, Math.floor(ttlMs / 3))
}

/**
 * 启动写者围栏后台续期心跳：
 *   - 取得 `openLedgerWriter` 后即刻调用，覆盖启动期异步等待与运行期长拍；
 *   - 裁决类失败立即停表并触发 `onError`；瞬时类失败退避重试一次，仍失败才停表并触发 `onError`（fail-closed）；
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
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_FENCE_RETRY_DELAY_MS
  if (!Number.isInteger(retryDelayMs) || retryDelayMs < 0) {
    configInvalid('writer-fence-retry-delay-invalid', `retryDelayMs 须为非负整数毫秒，实得 ${String(retryDelayMs)}`)
  }
  const clock = opts.clock ?? ((): number => Date.now())
  let latest: WriterFenceGrant = initial
  let lastRenewAt = clock()
  let renewCount = 0
  let lastRenewLatenessMs = 0
  let failure: unknown = undefined
  let stopped = false
  /** 是否已排定退避重试（首次瞬时类失败后为 true，直到重试执行） */
  let retryPending = false
  /** 触发待重试的首次失败错误（仅 retryPending 期间有意义；独立于 undefined 判定——抛出值可能恰为 undefined） */
  let pendingRetryErr: unknown = undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const clearRetryTimer = (): void => {
    if (retryTimer === undefined) return
    clearTimeout(retryTimer)
    retryTimer = undefined
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    clearRetryTimer()
    retryPending = false
    pendingRetryErr = undefined
  }

  /** 观测回调隔离：onRetry 抛错只留日志——不改续期结果、不让后台定时器回调成为未捕获异常 */
  const notifyRetry = (event: WriterFenceRetryEvent): void => {
    if (opts.onRetry === undefined) return
    try {
      opts.onRetry(event)
    } catch (cbErr) {
      console.error(`[fence-heartbeat] 续期重试观测回调异常（不影响续期状态机）：${cbErr instanceof Error ? cbErr.message : String(cbErr)}`)
    }
  }

  const onRenewFailed = (err: unknown): boolean => {
    failure = err
    if (retryPending || !isRetryableRenewError(err)) {
      // 连续第二次失败，或裁决类失败（确定性判定）：终态 fail-closed
      stop()
      opts.onError(err)
      return false
    }
    retryPending = true
    pendingRetryErr = err
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (stopped) return
      if (verifier.isReleased()) {
        stop()
        return
      }
      attempt()
    }, retryDelayMs)
    if (opts.unref !== false) retryTimer.unref?.()
    notifyRetry({ kind: 'scheduled', err, retryInMs: retryDelayMs })
    return false
  }

  const attempt = (): boolean => {
    // task-184：续期前先记滞后（> TTL/2 即告警）——卡顿解卡后的第一手证据，先于成败判定
    const before = clock()
    const lateMs = before - lastRenewAt
    const thresholdMs = Math.floor(latest.ttlMs / 2)
    if (lateMs > thresholdMs) {
      lastRenewLatenessMs = lateMs
      if (opts.onLate !== undefined) {
        try {
          opts.onLate({ lateMs, thresholdMs, lastRenewAt, now: before })
        } catch (cbErr) {
          console.error(`[fence-heartbeat] 续期滞后观测回调异常（不影响续期状态机）：${cbErr instanceof Error ? cbErr.message : String(cbErr)}`)
        }
      }
    }
    let renewed: WriterFenceGrant
    try {
      renewed = verifier.renew()
    } catch (err) {
      return onRenewFailed(err)
    }
    const firstErr = pendingRetryErr
    const recovered = retryPending
    retryPending = false
    pendingRetryErr = undefined
    latest = renewed
    lastRenewAt = clock()
    renewCount += 1
    opts.onRenewed?.(renewed)
    if (recovered) {
      failure = undefined
      notifyRetry({ kind: 'recovered', err: firstErr, retryInMs: retryDelayMs, grant: renewed })
    }
    return true
  }

  const renewNow = (): boolean => {
    if (stopped || retryPending) return false
    if (verifier.isReleased()) {
      stop()
      return false
    }
    return attempt()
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
      if (stopped || retryPending) return false
      const at = now ?? clock()
      if (at - lastRenewAt < intervalMs) return true
      return renewNow()
    },
    stop,
    isStopped: () => stopped,
    isRetryPending: () => retryPending,
    renewCount: () => renewCount,
    lastRenewAt: () => lastRenewAt,
    lastRenewLatenessMs: () => lastRenewLatenessMs,
  }
}
