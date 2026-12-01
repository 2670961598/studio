/**
 * mirror-gc/backup-queue —— GC 前备份的单飞队列（task-190；docs/quality/event-loop-stall-bound.md §9.3）
 *
 * 职责：把「启动一次 worker 备份」与「取走结算结果」拆成两拍，tick 永不等待备份；
 *   - 单飞：在飞期间再 start 抛 CONFIG_INVALID（调用方 step 先查 inFlight）；同一进程同一 rootDir
 *     只有一个队列（挂 rt.mirrorGcBackups）⇒ 不会同时写两份 500MB；
 *   - 结算即记日志（完成/失败一行，带分段耗时与**备份期间主线程漂移**）——停顿实测的生产证据；
 *   - 结果保留到 takeOutcome（下一个 GC 窗口合并），丢弃不合并也由 step 决定；
 *   - dispose：AbortSignal 中止在飞备份（terminate＋清临时文件），不阻塞停机。
 *   - **僵尸闸（task-190 返工）**：`terminate()` 打断不了 worker 内的同步 `VACUUM INTO`——超时/中止只**定格结果**
 *     （本窗可如实报 `backup-failed`），worker 真正退出（源库读事务结束）前队列**仍在飞**：下一窗 `backup-in-flight`，
 *     不开新备份（避免慢盘下新一窗与僵尸 VACUUM 并发争同盘）。退出以执行面链结算为准（store 执行面的拒绝
 *     在 worker 退出后才回传）；停机不等退出（队列随之弃用）。
 *
 * 边界：不做删除、不碰台账行、不改 tick report 判据；备份执行面可注入（测试用可控 Promise）。
 */
import {
  LedgerBackupWorkerError,
  backupLedgerInWorker,
  backupTimeoutError,
  sweepBackupTempFiles,
  MIRROR_GC_BACKUP_PREFIX,
  type LedgerBackupWorkerResult,
} from '@studio-next/store'

/** 漂移采样间隔（ms；与 worker-host／loop-lag 用例同口径的 50ms 采样器） */
const SAMPLE_MS = 50

export interface MirrorGcBackupJob {
  readonly company: string
  readonly dbPath: string
  readonly outPath: string
  readonly timeoutMs: number
  /** 备份目录（启动前清扫残留 .tmp） */
  readonly backupDir: string
}

export interface MirrorGcBackupDone extends LedgerBackupWorkerResult {
  readonly ok: true
  readonly company: string
  /** 备份期间主线程 50ms 采样器最大漂移 ms */
  readonly loopLagMs: number
}

export interface MirrorGcBackupFailed {
  readonly ok: false
  readonly company: string
  readonly path: string
  readonly totalMs: number
  readonly error: string
  readonly subcause: string
  readonly loopLagMs: number
}

export type MirrorGcBackupOutcome = MirrorGcBackupDone | MirrorGcBackupFailed

export interface MirrorGcBackupQueue {
  /** 在飞（worker 未结算，**或**超时/中止已定格但 worker 尚未真正退出——僵尸闸） */
  inFlight(): boolean
  /** 启动一次备份（在飞时抛 CONFIG_INVALID mirror-gc/backup-in-flight） */
  start(job: MirrorGcBackupJob): void
  /** 取走已结算结果（无=undefined） */
  takeOutcome(): MirrorGcBackupOutcome | undefined
  /** 队列空闲：结果已定格**且**执行面已结算（worker 已退出）后 resolve（测试/停机等待） */
  idle(): Promise<void>
  /** 停机：中止在飞备份 */
  dispose(): void
}

export interface MirrorGcBackupQueueDeps {
  readonly log: (line: string) => void
  /** 备份执行面（缺省=store worker；测试注入可控函数） */
  readonly backup?: (
    opts: { readonly dbPath: string; readonly outPath: string; readonly timeoutMs: number; readonly signal: AbortSignal },
  ) => Promise<LedgerWorkerLike>
  readonly sampleMs?: number
}

/** 执行面返回形状（与 store LedgerBackupWorkerResult 同构；只读队列关心的字段） */
export interface LedgerWorkerLike {
  readonly path: string
  readonly bytes: number
  readonly vacuumMs: number
  readonly integrityMs: number
  readonly totalMs: number
}

interface InFlight {
  readonly job: MirrorGcBackupJob
  readonly startedAt: number
  readonly controller: AbortController
  outcome: MirrorGcBackupOutcome | undefined
  settled: Promise<void>
  /** 结算器（幂等；start 内闭包，dispose 复用） */
  finish: (outcome: MirrorGcBackupOutcome) => void
}

function subcauseOf(err: unknown): string {
  return err instanceof LedgerBackupWorkerError ? err.subcause : 'store/backup:worker-failed'
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createMirrorGcBackupQueue(deps: MirrorGcBackupQueueDeps): MirrorGcBackupQueue {
  const backup =
    deps.backup ??
    ((opts: { dbPath: string; outPath: string; timeoutMs: number; signal: AbortSignal }) =>
      backupLedgerInWorker(opts) as Promise<LedgerWorkerLike>)
  const sampleMs = deps.sampleMs ?? SAMPLE_MS
  let current: InFlight | undefined
  /** 僵尸闸：执行面链结算（worker 真正退出）才 resolve；start() 须等它（单飞=不与僵尸 VACUUM 并发） */
  let drained: Promise<void> = Promise.resolve()
  let draining = false

  /** 备份期间主线程漂移采样（unref；结算即停） */
  function startSampler(): { stop: () => number } {
    let max = 0
    let prev = performance.now()
    const timer = setInterval(() => {
      const now = performance.now()
      max = Math.max(max, now - prev - sampleMs)
      prev = now
    }, sampleMs)
    timer.unref()
    return { stop: () => (clearInterval(timer), Math.round(max)) }
  }

  return {
    inFlight: () => draining || (current !== undefined && current.outcome === undefined),
    start(job: MirrorGcBackupJob) {
      if (draining || (current !== undefined && current.outcome === undefined)) {
        const err = new Error(
          draining && (current === undefined || current.outcome !== undefined)
            ? 'CONFIG_INVALID/mirror-gc/backup-in-flight：上一窗 worker 未退出（僵尸读锁未释放），拒绝并发启动'
            : 'CONFIG_INVALID/mirror-gc/backup-in-flight：备份在飞，拒绝重复启动',
        ) as Error & {
          category: string
          subcause: string
        }
        err.category = 'CONFIG_INVALID'
        err.subcause = 'mirror-gc/backup-in-flight'
        throw err
      }
      const swept = sweepBackupTempFiles(job.backupDir, MIRROR_GC_BACKUP_PREFIX)
      if (swept > 0) deps.log(`[mirror-gc] 清扫残留临时备份文件 ${String(swept)} 个（dir=${job.backupDir}）`)
      const controller = new AbortController()
      const sampler = startSampler()
      const startedAt = performance.now()
      let resolveSettled: () => void = () => undefined
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve
      })
      const entry: InFlight = { job, startedAt, controller, outcome: undefined, settled, finish: () => undefined }
      let timer: NodeJS.Timeout | undefined

      /** 结算（幂等：先到者胜——超时定时器先于 worker 的 aborted 回传）；返回本次是否真的定格 */
      const record = (outcome: MirrorGcBackupOutcome): boolean => {
        if (entry.outcome !== undefined) return false
        const loopLagMs = sampler.stop()
        if (timer !== undefined) clearTimeout(timer)
        const totalMs = Math.round(performance.now() - startedAt)
        entry.outcome = { ...outcome, loopLagMs, totalMs }
        deps.log(
          outcome.ok
            ? `[mirror-gc] 备份完成（worker）company=${job.company} path=${outcome.path} bytes=${String(outcome.bytes)} ` +
                `vacuumMs=${String(outcome.vacuumMs)} integrityMs=${String(outcome.integrityMs)} totalMs=${String(totalMs)} ` +
                `主线程漂移=${String(loopLagMs)}ms`
            : `[mirror-gc] 备份失败（不删，临时文件已清理）company=${job.company} path=${job.outPath} ` +
                `totalMs=${String(totalMs)} 主线程漂移=${String(loopLagMs)}ms error=${outcome.error}`,
        )
        resolveSettled()
        return true
      }
      entry.finish = record

      // 总超时由队列持有（执行面自身超时是第二道防线）：到点 → 中止信号 → 定格 timeout 结果
      timer = setTimeout(() => {
        controller.abort()
        record({
          ok: false,
          company: job.company,
          path: job.outPath,
          totalMs: 0,
          error: backupTimeoutError(job.timeoutMs, job.outPath).message,
          subcause: 'store/backup:timeout',
          loopLagMs: 0,
        })
      }, job.timeoutMs)
      // 执行面链只负责回传；idle()/dispose 等的是 record() 放行的 settled（上面那个 deferred），不是这条链。
      // 链结算=执行面已退出（store 执行面的拒绝在 worker 真正退出后才回传）⇒ 放开僵尸闸；
      // 链结算晚于定格（超时/中止：僵尸读锁持续到 VACUUM 自然完成）⇒ 如实记一行
      draining = true
      let recordedByChain = false
      const launchedAt = performance.now()
      try {
        drained = backup({ dbPath: job.dbPath, outPath: job.outPath, timeoutMs: job.timeoutMs, signal: controller.signal })
          .then(
            (result) => {
              // path 回传统一用请求路径（worker 的 path.resolve 在 macOS 会解 /private 符号链接；与 tick report/日志自洽）
              recordedByChain = record({ ok: true, company: job.company, ...result, path: job.outPath, loopLagMs: 0 })
            },
            (err: unknown) => {
              recordedByChain = record({
                ok: false,
                company: job.company,
                path: job.outPath,
                totalMs: 0,
                error: errorText(err),
                subcause: subcauseOf(err),
                loopLagMs: 0,
              })
            },
          )
          .then(() => {
            draining = false
            // 定格（超时/停机中止）在先、worker 退出在后 ⇒ 僵尸读锁的实际持续时长如实落日志
            if (!recordedByChain && entry.outcome !== undefined && !entry.outcome.ok) {
              deps.log(
                `[mirror-gc] 备份 worker 已退出（源库读锁释放）company=${job.company} path=${job.outPath} ` +
                  `距启动=${String(Math.round(performance.now() - launchedAt))}ms subcause=${entry.outcome.subcause}`,
              )
            }
          })
      } catch (err) {
        // 执行面同步抛出（CONFIG_INVALID：目标已存在/路径非法）＝worker 未启动、无僵尸：不留闸、原样上抛
        draining = false
        drained = Promise.resolve()
        if (timer !== undefined) clearTimeout(timer)
        sampler.stop()
        throw err
      }
      // 注意：不可覆盖 entry.settled——idle()/dispose 等的是 record() 放行的 settled，不是执行面链
      current = entry
    },
    takeOutcome() {
      if (current === undefined || current.outcome === undefined) return undefined
      const outcome = current.outcome
      current = undefined
      return outcome
    },
    idle() {
      return Promise.all([current === undefined ? undefined : current.settled, drained]).then(() => undefined)
    },
    dispose() {
      // 僵尸随进程退出回收（不等）；残留临时产物由下次启动 sweep 清扫（含 -journal）
      // 前提（task-192 登记，不改语义）：dispose 是终态——本进程此后不再 start()。立即清僵尸闸（draining=false／
      // drained=已决）只是让 idle() 放行停机尾；若僵尸 worker 此刻仍在 VACUUM，闸已拦不住并发启动。成立的依据是
      // dispose ⇒ 进程退出链：runServe 主循环 → await stop() → runtime.stop() → engine.dispose() →
      // disposeEngine（lifecycle.ts 调本 dispose）→ ledger.close() → runServe 返回、index.ts 置 exitCode 自然退出；
      // 重启编排器同走 stop() 后退出。执行面 worker 已 unref（backup-worker.ts），僵尸不拖住进程。
      draining = false
      drained = Promise.resolve()
      if (current !== undefined && current.outcome === undefined) {
        deps.log(`[mirror-gc] 停机：中止在飞备份 path=${current.job.outPath}`)
        current.controller.abort()
        // 立即定格 aborted（执行面可能永不再回传）：idle() 放行、队列不在飞
        const job = current.job
        current.finish({
          ok: false,
          company: job.company,
          path: job.outPath,
          totalMs: 0,
          error: new LedgerBackupWorkerError('STALL', 'store/backup:aborted', '停机中止在飞备份：' + job.outPath).message,
          subcause: 'store/backup:aborted',
          loopLagMs: 0,
        })
      }
    },
  }
}
