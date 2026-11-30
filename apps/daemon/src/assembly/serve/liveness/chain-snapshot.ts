/**
 * serve/liveness/chain-snapshot —— liveness 探针 events 哈希链摘要读取器（studio-dev-697／785；task-175）
 *
 * 自 serve/run.ts 抽出（task-178：run.ts 守 600 行尺寸阈）。run.ts 只编排生命周期，链摘要状态内聚于本模块。
 *
 * 依据：docs/17-§2（liveness 探针：tick 前进＋events 链摘要；诚实边界）、docs/90-§三（守护核：
 * guardian 探 /healthz，503=不健康；探活超时 5s、连续 3 次失败重启）、
 * docs/quality/writer-fencing.md §8（健康检查全量校验移出事件循环——本单）。
 *
 * 口径：
 *   - 链摘要按 TTL 节流复算（全量校验不随每次探测跑）；过期（CHAIN_MAX_AGE_MS）=不健康，防旧摘要冒充。
 *   - 785：链摘要=checkpoint+delta——检查点有效时只验新增链行（**同步、毫秒级**，成功即写回检查点）。
 *   - task-175：检查点缺失/失效时的全量校验**不在事件循环同步跑**——转后台单飞分批校验
 *     （store `verifyEventsChainAsync`：批间让出，单批停顿 ≈25–100ms）。旧实现把 117 万行全量校验
 *     （实测 40.7s）同步压在 /healthz 处理链上：围栏心跳（周期 TTL/3=40s）同在事件循环、无法续期，
 *     探测本身即可能触发 daemon 失权自杀；guardian 5s 探活超时必判失败。
 *     - 在飞期间探针立即返回「上次摘要＋verifying 标记」：旧摘要新鲜且 ok → 200；否则 503
 *       `chain-verifying`（不宣 ok；启动宽限内 guardian 不计失败）。
 *     - 总预算 `verifyTimeoutMs`（缺省 120s，≈生产实测 3× 余量）：超时=中止、保留旧摘要、记
 *       `timedOutAt`，退避 `retryBackoffMs` 后才重启全量；旧摘要不新鲜 → 503 `chain-verify-timeout`。
 *       超时不判链坏（未得出结论），也不杀进程。超时后晚到的校验结果不采纳（已被超时裁决取代，退避后
 *       重试复核）：非中止类晚到失败只留日志，不锁存、不产生未处理拒绝。
 *     - 完成态：成功 → 主线程串行写回检查点并更新摘要（checkedAt 取校验**开始**时刻，保守）；
 *       失败 → 立即判负且**锁存**（只有重启可解——openLedger 对坏链本就拒开）；锁存后 delta 不能翻绿。
 *     - delta 抛非检查点类错误（新增链行真断/覆盖缺口）→ 立即判负并**锁存**（不等后台全量；append-only
 *       下该结论不可自愈——只有重启可解）。
 *   - 锁存口径：delta/全量的任何非中止类失败都锁存（链判据为主；非链类错误如 SQLite I/O 亦属不可带病
 *     运行，交 guardian 重启）；verify-aborted 是「未完成」，永不锁存。
 *   - 检查点 seq 取报告真实链尾 seq（AUTOINCREMENT 可留空洞；旧写法 `seq=行数` 在空洞库上每个 TTL
 *     都判检查点失效→回退全量）。
 *   - task-177（docs/quality/writer-fencing.md §9.3）：开库若走 `chainVerification='checkpoint-first'` 的 delta
 *     快路径（`ledger.chainVerification.mode==='delta'`——旧前缀未在本进程复核），boot kick 在 delta 通过后起
 *     `boot-reverify` 后台全量；复核收尾前视图恒 `ok=false`（healthz 503 `chain-verifying`，不宣 ok）。任何判负
 *     锁存都**作废检查点**（空串）——下次启动检查点缺失 → 同步全量 → 坏链拒开，杜绝「起得来→判负→重启」循环。
 */
import {
  CHAIN_VERIFY_BATCH_ROWS,
  EVENTS_CHAIN_CHECKPOINT_KV_KEY,
  parseEventsChainCheckpoint,
  serializeEventsChainCheckpoint,
  verifyEventsChainAsync,
  verifyEventsChainDelta,
  type EventsChainCheckpoint,
  type EventsChainReport,
  type FencedLedger,
} from '@studio-next/store'
import { DEFAULT_CHAIN_VERIFY_TIMEOUT_MS } from '../lifecycle/limits.ts'
/** 链摘要复算节流 TTL（ms） */
const CHAIN_CACHE_TTL_MS = 120_000
/** 检查点失效的 subcause（store/events-chain；只有这一类回退全量） */
const CHECKPOINT_INVALID = 'store/events-chain:checkpoint-invalid'
/** 全量校验被中止的 subcause（超时预算/停机——不是链结论） */
const VERIFY_ABORTED = 'store/events-chain:verify-aborted'

/** 链摘要最大新鲜度（ms；healthz：超过即判不健康，防旧摘要冒充） */
export const CHAIN_MAX_AGE_MS = 10 * 60_000

export type ChainSnapshot = {
  readonly ok: boolean
  readonly events?: number
  readonly tipPrefix?: string
  readonly checkedAt: number
  readonly error?: string
  readonly mode?: 'full' | 'delta'
  readonly sinceSeq?: number
  /** task-175：全量校验在飞（后台单飞）——本视图是「上次完成态摘要＋在飞标记」，不是校验结论 */
  readonly verifying?: boolean
  /** task-175：最近一次全量校验超时时刻（退避/观测；null=无） */
  readonly timedOutAt?: number | null
}

/** 全量校验器签名（缺省=store verifyEventsChainAsync；测试可注入可控慢校验） */
export type FullChainVerifier = (db: FencedLedger['db'], signal: AbortSignal) => Promise<EventsChainReport>

export interface ChainSnapshotReaderOptions {
  /** 后台全量校验总预算（ms；缺省=limits.DEFAULT_CHAIN_VERIFY_TIMEOUT_MS 120_000）：超时=中止+退避，不判链坏 */
  readonly verifyTimeoutMs?: number
  /** 全量超时后的重试退避（ms；缺省=verifyTimeoutMs） */
  readonly retryBackoffMs?: number
  /** 时钟注入（缺省 Date.now） */
  readonly now?: () => number
  /** 日志面（缺省 console.log / console.error） */
  readonly log?: (line: string) => void
  readonly errorLine?: (line: string) => void
  /** 全量校验器注入（缺省 store verifyEventsChainAsync） */
  readonly verifyFull?: FullChainVerifier
  /**
   * task-177：开库 delta 后的后台全量复核（`boot-reverify`）每次收尾的回调（启动归因 `[boot-timing] chain-reverify`；
   * elapsedMs 自该次全量起算；超时重试的收尾同样回调）。
   */
  readonly onReverifySettled?: (outcome: ReverifyOutcome, elapsedMs: number) => void
}

/** 后台全量复核的收尾形态：verified=通过；failed=判负锁存；timed-out=预算用尽（未得出结论） */
export type ReverifyOutcome = 'verified' | 'failed' | 'timed-out'

/** 读取器观测面（测试/停机用；探针只调用函数本身） */
export interface ChainSnapshotReaderState {
  readonly inflight: boolean
  readonly timedOutAt: number | undefined
  /** 全量判负锁存的错误行（undefined=未锁存） */
  readonly latchedError: string | undefined
}

export interface ChainSnapshotReader {
  /** 探针入口：同步返回当前视图（毫秒级；永不在此处跑全量校验） */
  (): ChainSnapshot
  /** 停机：中止在飞校验；之后读取只返回当前视图、不再启动校验 */
  readonly dispose: () => void
  /** 等待在飞校验收尾（无在飞=立即 resolve） */
  readonly idle: () => Promise<void>
  readonly state: () => ChainSnapshotReaderState
}

const defaultVerifier: FullChainVerifier = (db, signal) => verifyEventsChainAsync(db, { signal })

function errorLineOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200)
}

function subcauseOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('subcause' in err)) return undefined
  const subcause = (err as { subcause?: unknown }).subcause
  return typeof subcause === 'string' ? subcause : undefined
}

/** 构造链摘要读取器（闭包持有节流缓存与后台校验状态机） */
export function createChainSnapshotReader(ledger: FencedLedger, opts: ChainSnapshotReaderOptions = {}): ChainSnapshotReader {
  const clock = opts.now ?? ((): number => Date.now())
  const log = opts.log ?? ((line: string): void => console.log(line))
  const errorOut = opts.errorLine ?? ((line: string): void => console.error(line))
  const verifyFull = opts.verifyFull ?? defaultVerifier
  const budgetMs = Math.max(1, Math.trunc(opts.verifyTimeoutMs ?? DEFAULT_CHAIN_VERIFY_TIMEOUT_MS))
  const backoffMs = Math.max(0, Math.trunc(opts.retryBackoffMs ?? budgetMs))
  const bootAt = clock()

  /** 最近一次完成态摘要（ok 或判负）；undefined=尚无 */
  let settled: ChainSnapshot | undefined
  /** 全量判负锁存：只有重启可解（openLedger 对坏链拒开），锁存后不再 delta/全量 */
  let latchedError: string | undefined
  let inflight: { startedAt: number; controller: AbortController; done: Promise<void> } | undefined
  let timedOutAt: number | undefined
  let disposed = false
  /**
   * task-177：开库只做了 delta（旧前缀 seq ≤ sinceSeq 未在本进程复核）——boot kick 后须后台全量复核，
   * 且复核成功前视图恒 ok=false（§9.3）。缺省开库/旧调用方/无此字段的替身＝false，行为与 task-175 逐字相同。
   */
  let prefixUnverified = ledger.chainVerification?.mode === 'delta'

  const readChainCheckpoint = (): EventsChainCheckpoint | undefined =>
    parseEventsChainCheckpoint(ledger.kvGet(EVENTS_CHAIN_CHECKPOINT_KV_KEY))
  /** 检查点落盘（主线程串行、fenced 写）：失败只记日志，不阻断探针（下轮仍可 delta 自洽重写） */
  const writeChainCheckpoint = (report: EventsChainReport): void => {
    try {
      ledger.kvSet(EVENTS_CHAIN_CHECKPOINT_KV_KEY, serializeEventsChainCheckpoint(report))
    } catch (err) {
      errorOut(`[serve] 链检查点写入失败（不阻断探针）：${errorLineOf(err)}`)
    }
  }
  /**
   * 判负即作废检查点（§9.3）：否则旧前缀真断的库每次启动都「检查点有效 → delta 通过 → 后台判负 → 503 →
   * guardian 重启」死循环；作废后下次启动检查点缺失 → 同步全量 → 拒开（fail-closed 跨重启）。写失败只记日志
   * （下次启动仍会经 delta/后台全量判负，不会误宣绿）。
   */
  const invalidateCheckpoint = (source: '增量' | '全量'): void => {
    try {
      ledger.kvSet(EVENTS_CHAIN_CHECKPOINT_KV_KEY, '')
    } catch (err) {
      errorOut(`[serve] 链检查点作废失败（${source}判负已锁存；下次启动仍会判负）：${errorLineOf(err)}`)
    }
  }
  const okSnapshot = (report: EventsChainReport, mode: 'full' | 'delta', sinceSeq: number, checkedAt: number): ChainSnapshot => ({
    ok: true,
    events: report.events,
    tipPrefix: report.tip.slice(0, 12),
    checkedAt,
    mode,
    sinceSeq,
  })

  /** 当前视图：完成态摘要（无则合成「在飞起点」）＋ 在飞/超时标记 */
  const view = (): ChainSnapshot => {
    // prefixUnverified：delta 通过只证明「锚点未动＋新增行自洽」——后台全量复核成功前不宣 ok（信息字段保留）
    const base: ChainSnapshot =
      settled === undefined
        ? { ok: false, checkedAt: inflight?.startedAt ?? bootAt }
        : prefixUnverified && settled.ok
          ? { ...settled, ok: false }
          : settled
    return { ...base, verifying: inflight !== undefined, timedOutAt: timedOutAt ?? null }
  }

  /**
   * 后台单飞全量校验（task-175 核心）：调用方保证此刻无在飞。单飞靠结构保证——本收尾（finally 清
   * inflight）之前不会启动下一次，故不需要代次号；超时后晚到的结果在 `timeout` 分支统一处置。
   */
  const startFullVerification = (now: number, reason: string): void => {
    const controller = new AbortController()
    // task-177：开库 delta 后的复核（及其超时重试）每次收尾都回报——启动归因用
    const reverify = reason === 'boot-reverify' || prefixUnverified
    const settleReverify = (outcome: ReverifyOutcome): void => {
      if (reverify) opts.onReverifySettled?.(outcome, clock() - now)
    }
    let finish: () => void = (): void => {}
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    inflight = { startedAt: now, controller, done }
    log(`[serve] 链全量校验转入后台（${reason}；预算=${String(budgetMs)}ms，每批 ${String(CHAIN_VERIFY_BATCH_ROWS)} 行、批间让出事件循环）：在飞期间探针按上次摘要应答`)
    let timer: ReturnType<typeof setTimeout> | undefined
    // 预算定时器 unref：不拖住进程退出；校验器不响应中止信号时也由本 race 判超时
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), budgetMs)
      timer.unref?.()
    })
    // 先出微任务再进校验器：探针处理函数本身零校验开销
    const verifying = Promise.resolve().then(() => verifyFull(ledger.db, controller.signal))
    void (async () => {
      try {
        if ((await Promise.race([verifying.then(() => 'done' as const), timeout])) === 'timeout') {
          // 预算用尽：中止（校验器在下一批边界看到信号）。未得出结论——不判链坏；保留上次摘要，退避后重试复核
          controller.abort()
          timedOutAt = clock()
          settleReverify('timed-out')
          errorOut(`[serve] 链全量校验超时（预算 ${String(budgetMs)}ms）：中止并保留上次摘要，${String(backoffMs)}ms 后重试（task-175）`)
          // 晚到结果不采纳（已被超时裁决取代）：非中止类失败只留日志供排查；挂上处置避免未处理拒绝
          void verifying.then(undefined, (err: unknown) => {
            if (!disposed && subcauseOf(err) !== VERIFY_ABORTED) {
              errorOut(`[serve] 链全量校验晚到失败（已被超时取代，不采纳；退避后重试复核）：${errorLineOf(err)}`)
            }
          })
          return
        }
        const report = await verifying
        if (disposed) return // 停机后晚到成功：不写检查点、不改摘要
        writeChainCheckpoint(report)
        settled = okSnapshot(report, 'full', 0, now)
        timedOutAt = undefined
        prefixUnverified = false
        settleReverify('verified')
        log(`[serve] 链全量校验完成（后台）：events=${String(report.events)} 耗时=${String(clock() - now)}ms；检查点已写回`)
      } catch (err) {
        // 停机中止静默；verify-aborted=未完成，不是链结论（预算路径已在上面裁决）
        if (disposed || subcauseOf(err) === VERIFY_ABORTED) return
        latchedError = errorLineOf(err)
        settled = { ok: false, checkedAt: clock(), error: latchedError }
        invalidateCheckpoint('全量')
        settleReverify('failed')
        errorOut(`[serve] 链全量校验失败（后台；fail-closed 锁存，重启前不再翻绿；检查点已作废——下次启动同步全量、坏链拒开）：${latchedError}`)
      } finally {
        clearTimeout(timer)
        inflight = undefined
        finish()
      }
    })()
  }

  const readChainSnapshot = (): ChainSnapshot => {
    const now = clock()
    if (latchedError !== undefined || inflight !== undefined || disposed) return view()
    if (settled !== undefined && now - settled.checkedAt < CHAIN_CACHE_TTL_MS) return view()
    const checkpoint = readChainCheckpoint()
    if (checkpoint !== undefined) {
      try {
        const report = verifyEventsChainDelta(ledger.db, checkpoint)
        writeChainCheckpoint(report)
        settled = okSnapshot(report, 'delta', checkpoint.seq, now)
        if (prefixUnverified) {
          // task-177：开库 delta 之后旧前缀未复核 → 起后台全量（复用 §8.1 单飞/预算）；视图保持 ok=false。
          // delta 通过不能清 timedOutAt（全量超时的退避期须走完），故不走下面的清零。
          if (timedOutAt === undefined) startFullVerification(now, 'boot-reverify')
          else if (now - timedOutAt >= backoffMs) startFullVerification(now, 'retry-after-timeout')
          return view()
        }
        timedOutAt = undefined
        return view()
      } catch (err) {
        if (subcauseOf(err) !== CHECKPOINT_INVALID) {
          // 新增链行真断/覆盖缺口：立即判负并锁存（fail-closed，不等后台全量；append-only 下不可自愈）
          latchedError = errorLineOf(err)
          settled = { ok: false, checkedAt: now, error: latchedError }
          invalidateCheckpoint('增量')
          errorOut(`[serve] 链增量校验失败（fail-closed 锁存，重启前不再翻绿；检查点已作废）：${latchedError}`)
          return view()
        }
      }
    }
    // 检查点缺失/失效 → 后台全量（单飞）；上次超时未过退避期则不重启
    if (timedOutAt !== undefined && now - timedOutAt < backoffMs) return view()
    const reason =
      timedOutAt !== undefined ? 'retry-after-timeout' : checkpoint === undefined ? 'checkpoint-missing' : 'checkpoint-invalid'
    startFullVerification(now, reason)
    return view()
  }

  return Object.assign(readChainSnapshot, {
    dispose: (): void => {
      disposed = true
      inflight?.controller.abort()
    },
    idle: (): Promise<void> => inflight?.done ?? Promise.resolve(),
    state: (): ChainSnapshotReaderState => ({ inflight: inflight !== undefined, timedOutAt, latchedError }),
  })
}
