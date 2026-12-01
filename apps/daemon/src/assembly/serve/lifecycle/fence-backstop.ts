/**
 * serve/lifecycle/fence-backstop —— 写者围栏续期兜底的装配面（task-184；docs/quality/writer-fencing.md §10）
 *
 * 把 store 的 worker_threads 兜底续期接到 serve 主循环：日志措辞、宽限默认、与心跳同一 onError 终态路径。
 * 机制与安全边界见 packages/store/src/fencing/renew-backstop.ts 头注；本件只做「怎么接、怎么打日志」。
 *   - worker 代续期成功：`[fence-backstop] worker 代续期`（主线程静默期间围栏未过期；解卡后主线程续期照旧）；
 *   - 宽限耗尽：`[fence-backstop] 主线程静默超宽限`（worker 停止代续期，围栏按 TTL 过期 → fail-closed 不降级）；
 *   - 心跳续期滞后 > TTL/2：`[fence-heartbeat] 续期滞后`（解卡后第一手证据，先于续期成败）；
 *   - 基础设施失败：`[fence-backstop] 兜底缺席`（主线程心跳照旧，= task-178 行为）。
 */
import {
  defaultFenceBackstopGraceMs,
  startWriterFenceRenewBackstop,
  type WriterFenceGrant,
  type WriterFenceLateInfo,
  type WriterFenceRenewBackstop,
  type WriterFenceRenewBackstopStats,
} from '@studio-next/store'
import { latestStall } from '../../../engine/tools/activity-point.ts'

export interface FenceBackstopWiring {
  readonly backstop: WriterFenceRenewBackstop
  /** 心跳 onLate 回调（接 startWriterFenceHeartbeat 的 onLate） */
  readonly onLate: (info: WriterFenceLateInfo) => void
  /** healthz 加法字段 fence（task-184：续期计数/最近续期/滞后/宽限；不参与 ok 判定） */
  readonly healthz: (heartbeat: FenceHeartbeatView) => FenceHealthzInput
}

/** 心跳观测面（store WriterFenceHeartbeat 的子集） */
export interface FenceHeartbeatView {
  renewCount(): number
  lastRenewAt(): number
  lastRenewLatenessMs(): number
  lastGrant(): WriterFenceGrant
}

/** healthz body.fence 输入（assembly/api/healthz.ts HealthzInput.fence 同形） */
export interface FenceHealthzInput {
  readonly ttlMs: number
  readonly renewCount: number
  readonly workerRenewCount: number
  /** 兜底 worker 是否已开库进入待命（false=拉起中或兜底缺席；task-184 返工：ready 位） */
  readonly backstopReady: boolean
  readonly lastRenewedAt: number
  readonly lateMs: number
  readonly graceExhausted: boolean
}

export interface AttachFenceBackstopInput {
  readonly dbPath: string
  readonly grant: WriterFenceGrant
  readonly intervalMs: number
  /** 宽限上限（缺省 2×TTL） */
  readonly graceMs?: number
  /** 裁决类失败：与心跳 onError 同一终态路径（fail-closed 停机） */
  readonly onError: (err: Error) => void
  readonly log?: (line: string) => void
  readonly errorLine?: (line: string) => void
}

const iso = (ms: number): string => new Date(ms).toISOString()

/**
 * task-187：主线程最后活动位置后缀（docs/quality/event-loop-stall-bound.md §8.4）。本回调在解卡后才派发到
 * 主线程（静默时长由 worker 侧计，不是卡顿时长）——按触发条件 intervalMs 作最小空档回看位置戳环；
 * 定位不到如实打「未知」，不编位置。
 */
function lastActivitySuffix(intervalMs: number): string {
  const loc = latestStall(intervalMs)
  const where = loc === undefined ? '未知（窗内无位置戳）' : `${loc.point}@${iso(loc.at)}（其后空档≈${String(loc.gapMs)}ms）`
  return ` 主线程最后活动位置=${where}`
}

export function attachFenceRenewBackstop(input: AttachFenceBackstopInput): FenceBackstopWiring {
  const log = input.log ?? ((line: string): void => console.log(line))
  const errorLine = input.errorLine ?? ((line: string): void => console.error(line))
  const graceMs = input.graceMs ?? defaultFenceBackstopGraceMs(input.grant.ttlMs)
  const backstop = startWriterFenceRenewBackstop({
    dbPath: input.dbPath,
    expected: { fenceToken: input.grant.token, leaseId: input.grant.leaseId },
    ttlMs: input.grant.ttlMs,
    intervalMs: input.intervalMs,
    graceMs,
    onReady: () => log(`[fence-backstop] worker 就位（待命：主线程静默 ≥ ${String(input.intervalMs)}ms 时代续期，宽限 ${String(graceMs)}ms）`),
    onWorkerRenewed: (grant, silentMs, lockMirrorRefreshed) => {
      log(
        `[fence-backstop] worker 代续期（主线程静默 ${String(silentMs)}ms；宽限 ${String(graceMs)}ms）：renewSeq=${String(grant.renewSeq)} expiresAt=${iso(grant.expiresAt)}${lastActivitySuffix(input.intervalMs)}`,
      )
      if (!lockMirrorRefreshed) {
        errorLine(
          `[fence-backstop] 锁文件镜像未随代续期刷新（renewSeq=${String(grant.renewSeq)}；锁缺失/他锁/IO 失败）——围栏权威仍是 daemon_kv，互斥判定不变；主线程下次续期再刷`,
        )
      }
    },
    onGraceExhausted: (silentMs, limit) => {
      errorLine(
        `[fence-backstop] 主线程静默超宽限 ${String(silentMs)}ms>${String(limit)}ms：worker 停止代续期，围栏将按 TTL 过期（fail-closed 不降级；guardian 探测失败强杀线在前）${lastActivitySuffix(input.intervalMs)}`,
      )
    },
    onTransient: (message, silentMs) => {
      errorLine(`[fence-backstop] worker 代续期瞬时失败（主线程静默 ${String(silentMs)}ms；下一周期再试）：${message}`)
    },
    onError: input.onError,
    onInfra: (message) => {
      errorLine(`[fence-backstop] 兜底缺席（主线程心跳照旧，task-178 行为）：${message}`)
    },
  })
  const stats = (): WriterFenceRenewBackstopStats => backstop.stats()
  const onLate = (info: WriterFenceLateInfo): void => {
    const s = stats()
    // 「已回传 N 次」= 截至本行**已派发到主线程**的 worker-renewed 消息数：主线程卡顿期间 worker 的回传在 port 里
    // 排队，解卡后本行（同步调用）先于它们派发——N 通常为 0，不代表 worker 没续期；真实次数见紧随的代续期行
    errorLine(
      `[fence-heartbeat] 续期滞后 ${String(info.lateMs)}ms（>TTL/2=${String(info.thresholdMs)}ms；上次续期 ${iso(info.lastRenewAt)}，本次 ${iso(info.now)}）` +
        `——截至本行主线程已派发的 worker 代续期回传 ${String(s.workerRenewCount)} 次（卡顿期回传尚在 port 排队、本行先派发，N 常为 0；实际次数见紧随的 worker 代续期行/healthz fence.workerRenewCount）${s.graceExhausted ? '，宽限已耗尽' : ''}`,
    )
  }
  const healthz = (heartbeat: FenceHeartbeatView): FenceHealthzInput => {
    const s = stats()
    return {
      ttlMs: heartbeat.lastGrant().ttlMs,
      renewCount: heartbeat.renewCount(),
      workerRenewCount: s.workerRenewCount,
      backstopReady: s.ready,
      lastRenewedAt: heartbeat.lastRenewAt(),
      lateMs: heartbeat.lastRenewLatenessMs(),
      graceExhausted: s.graceExhausted,
    }
  }
  return { backstop, onLate, healthz }
}
