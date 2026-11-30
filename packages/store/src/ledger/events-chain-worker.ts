/**
 * ledger/events-chain-worker —— 全量链校验的 worker_threads 执行面（task-182；与 events-stream 同属台账读面）
 *
 * 依据：docs/quality/event-loop-stall-bound.md §6-1（启动期两路全表扫描不得同线程交织）、
 * docs/quality/writer-fencing.md §9.8（boot-reverify 派发与 guardian 计数口径）。
 *
 * 归因（2026-11-30 重部署；隔离复现 scripts/ops/measure-boot-reverify.mjs，117 万行副本）：boot-reverify
 * （verifyEventsChainAsync）与首拍 sentinel 索引冷重建（streamEvents）落在**同一事件循环、同一 SQLite 连接**：
 * 隔离复现里链校验单独 20.6s、交织后同步段涨到 39.0s（批 p99 25ms→96ms，页缓存互逐），索引重建则 79% 时间
 * 在等链批（9.6s→52.8s）；生产外置盘＋高负载同比放大 → 链首跑 >120s 预算耗尽、索引 140s。重试时索引已
 * 收尾、页缓存已热 → 24s（≈单独耗时）。结论：不是链判据慢，是**同线程交织**把两路全表扫描串行化并互相拖慢。
 *
 * 本件：**判据单源不改**——worker 线程内跑的就是 `verifyEventsChainAsync` 原函数（分批让出、同一判据），
 * 独立事件循环（不受主线程 GC／首拍重建牵制）＋独立只读连接（独立页缓存，不与主连接互逐）。
 *   - 判负不降级：worker 内抛出的任何错误（含 CONFIG_INVALID/store/events-chain:* 判负）按
 *     name/category/message/subcause/detail 原样回传主线程重抛——调用方 fail-closed 锁存语义不变；
 *   - worker **基础设施**失败（拉起失败／只读开库失败／无结论退出）≠ 链结论：拒绝为 EventsChainWorkerError，
 *     调用方回退主线程分批校验（同一判据），不锁存、不判坏；
 *   - 中止：signal → postMessage abort → worker 批间检查 → verify-aborted（未完成）；promise 在 worker
 *     **退出后**才结算（只读连接已关——不与停机检查点 wal_checkpoint(TRUNCATE) 抢读锁）；
 *   - 不做硬 terminate（线程强杀可能遗留 -shm 读锁槽 → WAL 无法截断）：中止后 worker 在下一批边界自然退出
 *     （≤1 批），并 unref——不拖住进程退出。
 *
 * 入口即本文件（`new Worker(import.meta.url)`）：Node 原生 type-stripping 下 .ts worker 入口可用
 * （24/26 实测）；`isMainThread`/workerData.kind 双守卫——主线程 import 无副作用，vitest 工作线程误入也不执行。
 */
import type { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { openSqliteReadonly } from '../driver.ts'
import { verifyEventsChainAsync, type EventsChainReport } from '../events-chain.ts'

/** worker 入口标识（防误入：仅 workerData.kind 精确匹配才执行校验） */
const WORKER_KIND = 'studio-next/store/events-chain-verify/v1'

interface WorkerInput {
  readonly kind: typeof WORKER_KIND
  readonly dbPath: string
}

type WorkerCommand = { readonly type: 'abort' }

type WorkerOutcome =
  | { readonly type: 'done'; readonly report: EventsChainReport }
  | {
      /** 校验器抛错（判负／中止／SQLite 错误）：字段原样回传，主线程重抛 */
      readonly type: 'failed'
      readonly name: string
      readonly category?: string
      readonly message: string
      readonly subcause?: string
      readonly detail?: string
    }
  | { readonly type: 'infra'; readonly message: string }

/** worker 基础设施失败（不是链结论；调用方回退主线程分批校验） */
export class EventsChainWorkerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EventsChainWorkerError'
  }
}

export function isEventsChainWorkerError(err: unknown): err is EventsChainWorkerError {
  return err instanceof Error && err.name === 'EventsChainWorkerError'
}

export interface VerifyEventsChainInWorkerOptions {
  /** 中止信号（worker 内批间检查；语义同 verifyEventsChainAsync） */
  readonly signal?: AbortSignal
}

function describe(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** 把 worker 回传的失败字段还原成主线程 Error（subcauseOf/errorLineOf 读的字段齐备） */
function rehydrate(outcome: Extract<WorkerOutcome, { type: 'failed' }>): Error {
  const err = new Error(outcome.message) as Error & { category?: string; subcause?: string; detail?: string }
  err.name = outcome.name
  if (outcome.category !== undefined) err.category = outcome.category
  if (outcome.subcause !== undefined) err.subcause = outcome.subcause
  if (outcome.detail !== undefined) err.detail = outcome.detail
  return err
}

/**
 * 全量链校验·worker 线程版：在独立线程＋独立只读连接上跑 `verifyEventsChainAsync`（判据与主线程版逐字同源）。
 * 调用方（daemon liveness 读取器）的预算/单飞/锁存语义不变——本函数只负责「在哪里跑」。
 */
export function verifyEventsChainInWorker(dbPath: string, opts: VerifyEventsChainInWorkerOptions = {}): Promise<EventsChainReport> {
  const { signal } = opts
  return new Promise<EventsChainReport>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./events-chain-worker.ts', import.meta.url), {
        workerData: { kind: WORKER_KIND, dbPath } satisfies WorkerInput,
      })
    } catch (err) {
      reject(new EventsChainWorkerError(`链校验 worker 拉起失败：${describe(err)}`))
      return
    }
    let outcome: WorkerOutcome | undefined
    let settled = false
    const onAbort = (): void => {
      try {
        worker.postMessage({ type: 'abort' } satisfies WorkerCommand)
      } catch {
        // worker 已退出：结论本就无归属（超时/停机已裁决）
      }
      // 结论已无归属：不拖住进程退出；worker 在下一批边界看到信号自然退出（exit 事件照常结算 promise）
      worker.unref()
    }
    const finish = (run: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      run()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.on('message', (msg: WorkerOutcome) => {
      outcome = msg
    })
    worker.on('messageerror', (err) => {
      outcome = { type: 'infra', message: `链校验 worker 消息解码失败：${describe(err)}` }
    })
    worker.on('error', (err) => {
      outcome = { type: 'infra', message: `链校验 worker 异常退出：${describe(err)}` }
    })
    // exit 后才结算：此刻 worker 内只读连接必已关闭（finally 关库先于线程退出）
    worker.on('exit', (code) => {
      finish(() => {
        if (outcome?.type === 'done') {
          resolve(outcome.report)
          return
        }
        if (outcome?.type === 'failed') {
          reject(rehydrate(outcome))
          return
        }
        reject(new EventsChainWorkerError(outcome?.type === 'infra' ? outcome.message : `链校验 worker 无结论退出（code=${String(code)}）`))
      })
    })
    if (signal?.aborted === true) onAbort()
  })
}

/** worker 线程主体：只读开库 → verifyEventsChainAsync（同一判据）→ 回传结论/失败；任何路径都关库再退出 */
async function runChainVerifyWorker(): Promise<void> {
  const port = parentPort
  const input = workerData as WorkerInput
  if (port === null) return
  const controller = new AbortController()
  port.on('message', (msg: WorkerCommand) => {
    if (msg?.type === 'abort') controller.abort()
  })
  let db: DatabaseSync
  try {
    db = openSqliteReadonly(input.dbPath)
  } catch (err) {
    port.postMessage({ type: 'infra', message: `链校验 worker 只读开库失败：${describe(err)}` } satisfies WorkerOutcome)
    port.close()
    return
  }
  try {
    const report = await verifyEventsChainAsync(db, { signal: controller.signal })
    port.postMessage({ type: 'done', report } satisfies WorkerOutcome)
  } catch (err) {
    const e = (err ?? {}) as { name?: unknown; category?: unknown; message?: unknown; subcause?: unknown; detail?: unknown }
    const category = str(e.category)
    const subcause = str(e.subcause)
    const detail = str(e.detail)
    // 缺失字段不回传（exactOptionalPropertyTypes；结构化克隆后字段形状与主线程原错误一致）
    const failed: Extract<WorkerOutcome, { type: 'failed' }> = {
      type: 'failed',
      name: str(e.name) ?? 'Error',
      message: str(e.message) ?? String(err),
      ...(category === undefined ? {} : { category }),
      ...(subcause === undefined ? {} : { subcause }),
      ...(detail === undefined ? {} : { detail }),
    }
    port.postMessage(failed satisfies WorkerOutcome)
  } finally {
    db.close()
    port.close()
  }
}

if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === WORKER_KIND) {
  void runChainVerifyWorker()
}
