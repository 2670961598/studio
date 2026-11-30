/**
 * serve/liveness/chain-full-verifier —— 后台全量链校验的派发策略（task-182）
 *
 * 依据：docs/quality/writer-fencing.md §9.8（boot-reverify 派发）、docs/quality/event-loop-stall-bound.md §6-1。
 *
 * 归因（2026-11-30 重部署 boot-reverify 首跑 120s 超时、重试 24s）：全量复核与首拍 sentinel 索引冷重建
 * 在同一事件循环、同一 SQLite 连接上交织（隔离复现 scripts/ops/measure-boot-reverify.mjs：链校验单独 20.6s、
 * 交织后 39.0s；索引 9.6s→52.8s；生产外置盘＋高负载同比放大到 >120s）。重试时索引已收尾、页缓存已热 → 24s。
 *
 * 策略（择最小有效；判据、预算、单飞、退避、锁存全部不动——只改「在哪里跑」）：
 *   - events_chain 行数 ≥ CHAIN_VERIFY_WORKER_MIN_ROWS（5 万）：派发 worker_threads（store
 *     `verifyEventsChainInWorker`：独立事件循环＋独立只读连接，跑的就是 verifyEventsChainAsync 原函数）；
 *   - 小库：主线程分批让出（task-175 原路径；worker 拉起开销不划算，测试/小公司目录零行为变化）；
 *   - worker 基础设施失败（拉起/只读开库/无结论退出）≠ 链结论：回退主线程分批校验（同一判据），不锁存不判坏。
 */
import {
  isEventsChainWorkerError,
  verifyEventsChainAsync,
  verifyEventsChainInWorker,
  type EventsChainReport,
  type FencedLedger,
} from '@studio-next/store'
import type { FullChainVerifier } from './chain-snapshot.ts'

/** 派发阈：events_chain 行数 ≥ 此值走 worker（≈1 批 1000 行 × 50；生产 117 万行远在阈上） */
export const CHAIN_VERIFY_WORKER_MIN_ROWS = 50_000

export interface FullChainVerifierOptions {
  /** 台账库文件路径（worker 只读连接用；Ledger 不暴露路径） */
  readonly dbPath: string
  /** 派发阈（缺省 CHAIN_VERIFY_WORKER_MIN_ROWS；测试可调小） */
  readonly minRows?: number
  readonly log?: (line: string) => void
  readonly errorLine?: (line: string) => void
}

function countChainRows(db: FencedLedger['db']): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM events_chain').get() as { n?: unknown } | undefined
  return Number(row?.n ?? 0)
}

/**
 * 构造读取器的 verifyFull：按行数派发 worker / 主线程。预算与中止由读取器持有（signal 批间生效于 worker 内）。
 */
export function createFullChainVerifier(opts: FullChainVerifierOptions): FullChainVerifier {
  const minRows = Math.max(1, Math.trunc(opts.minRows ?? CHAIN_VERIFY_WORKER_MIN_ROWS))
  const log = opts.log ?? ((line: string): void => console.log(line))
  const errorOut = opts.errorLine ?? ((line: string): void => console.error(line))
  return async (db, signal): Promise<EventsChainReport> => {
    const rows = countChainRows(db)
    if (rows < minRows) return verifyEventsChainAsync(db, { signal })
    const startedAt = Date.now()
    try {
      const report = await verifyEventsChainInWorker(opts.dbPath, { signal })
      log(`[serve] 链全量校验 worker_threads 完成：events_chain=${String(rows)} 行 耗时=${String(Date.now() - startedAt)}ms（独立事件循环＋只读连接；判据同 verifyEventsChainAsync）`)
      return report
    } catch (err) {
      if (!isEventsChainWorkerError(err)) throw err
      errorOut(`[serve] 链全量校验 worker 不可用，回退主线程分批让出（同一判据；非链结论）：${err.message}`)
      return verifyEventsChainAsync(db, { signal })
    }
  }
}
