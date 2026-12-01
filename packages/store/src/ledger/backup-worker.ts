/**
 * ledger/backup-worker —— `VACUUM INTO` 一致性快照的 worker_threads 执行面（task-190；
 * docs/quality/event-loop-stall-bound.md §9.2）
 *
 * 归因（§9.1）：镜像 GC 有残行时在**写者连接上同步** `VACUUM INTO`（实录 505–618MB）＋主线程
 * `integrity_check`，隔离副本 561MiB 内置盘暖缓存即阻塞 ≈9s，外置盘放大到分钟级——期间主循环、
 * 心跳定时器同线程冻结。本件把同一条 `VACUUM INTO` 搬到 worker 线程的**独立只读连接**上：
 *   - 同判据、不同线程：快照含 WAL 已提交内容（§9.6 实测），写者连接零占用；
 *   - 不半写：`<目标>.<pid>.<rand>.tmp` → integrity_check=ok → 字节数>0 → fsync → 目标已存在即拒
 *     → rename 原子落位 → fsync 目录。失败/超时/terminate 只删临时文件，目标路径从未出现；
 *   - 总超时（缺省 5 分钟）：主线程定时器到点 → 删临时文件（`.tmp`＋其 `-journal`）→ `worker.terminate()`
 *     → `STALL/store/backup:timeout`。
 *   - **终止语义如实（返工登记）**：`terminate()` 打断不了线程内正在执行的同步 `VACUUM INTO`——终止只在该
 *     调用自然返回后才生效；期间 worker 的源库**只读事务持续**（WAL 读锁不释放、checkpoint 让位）。因此
 *         ① 临时文件在超时/中止**当时**即删（进程可能随即退出）；worker **真正退出后**再清一次并**此时才回传
 *        拒绝**（调用方据此判定「无僵尸在飞」才可开下一窗）；
 *     ② 读锁释放时刻 = VACUUM 自然完成时刻（内置盘暖缓存实测超时后 ≈1.4s；外置盘/争用放大到分钟级），
 *        **不是**超时时刻。停机（dispose→进程退出）不等 worker 退出：僵尸随进程回收，残留由下次启动
 *        `sweepBackupTempFiles` 清扫（含 `-journal`）。
 *
 * 只读口径：源连接用 `readOnly:true`（引擎级拒写、缺库不建）但**不设 `query_only`**——后者会把
 * `VACUUM INTO` 一并拒掉（实测 `attempt to write a readonly database`）；临时文件的校验连接照常
 * `openSqliteReadonly`。不取 writer lease、不写源库、不迁移。
 *
 * 入口即本文件（`new Worker(new URL('./backup-worker.ts', import.meta.url))`，Node 原生 type-stripping）；`isMainThread`／
 * `workerData.kind` 双守卫——主线程 import 与 vitest 工作线程误入均不执行。
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { configInvalid, type ClassifiedError } from '@studio-next/contract'
import { openSqliteReadonly } from '../driver.ts'
import type { LedgerBackupResult } from '../mirror-gc.ts'

/** worker 入口标识（防误入） */
const WORKER_KIND = 'studio-next/store/ledger-backup/v1'

/** 备份总超时缺省（5 分钟；task-190 时间盒口径） */
export const DEFAULT_BACKUP_TIMEOUT_MS = 300_000

/** 临时文件后缀（不匹配保留清理的「前缀＋.sqlite」⇒ 不会被当备份计数） */
const TEMP_SUFFIX = '.tmp'
/** 临时文件的回滚日志后缀：`VACUUM INTO` 对输出库开写事务 ⇒ 产生 `<tmp>-journal`（事务未完被终止即遗留） */
const JOURNAL_SUFFIX = '-journal'
const TEMP_JOURNAL_SUFFIX = `${TEMP_SUFFIX}${JOURNAL_SUFFIX}`

export interface BackupLedgerInWorkerOptions {
  /** 源库路径（worker 内只读打开；缺库=失败，不建空库） */
  readonly dbPath: string
  /** 目标路径（须不存在；父目录自动创建） */
  readonly outPath: string
  /** 总超时 ms（缺省 DEFAULT_BACKUP_TIMEOUT_MS；须为正整数） */
  readonly timeoutMs?: number
  /** 中止信号（停机/restart：与超时同款——terminate＋清临时文件，拒 store/backup:aborted） */
  readonly signal?: AbortSignal
}

export interface LedgerBackupWorkerResult extends LedgerBackupResult {
  readonly vacuumMs: number
  readonly integrityMs: number
  readonly totalMs: number
}

/** worker 备份失败（含超时）：category/subcause 供调用方判类；原 store/backup:* 分类原样保留 */
export class LedgerBackupWorkerError extends Error implements ClassifiedError {
  readonly category: 'STALL' | 'CONFIG_INVALID'
  readonly subcause: string
  readonly detail?: string
  constructor(category: 'STALL' | 'CONFIG_INVALID', subcause: string, detail?: string) {
    super(`${category}/${subcause}${detail === undefined ? '' : `：${detail}`}`)
    this.name = 'LedgerBackupWorkerError'
    this.category = category
    this.subcause = subcause
    if (detail !== undefined) this.detail = detail
  }
}

interface WorkerInput {
  readonly kind: typeof WORKER_KIND
  readonly dbPath: string
  readonly tmpPath: string
  readonly finalPath: string
}

type WorkerOutcome =
  | { readonly type: 'done'; readonly bytes: number; readonly vacuumMs: number; readonly integrityMs: number }
  | {
      readonly type: 'failed'
      readonly category: 'STALL' | 'CONFIG_INVALID'
      readonly subcause: string
      readonly detail: string
    }

function describe(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300)
}

function fsyncFile(file: string): void {
  const fd = openSync(file, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function fsyncDir(dir: string): void {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * 清理临时文件及其回滚日志（`<tmp>`＋`<tmp>-journal`），单项失败不抛（best-effort；残留由 sweep 兜底）。
 * 主线程与 worker 共用：超时/中止/崩溃时主线程立即清一次（进程可能随即退出），worker 真正退出后再清一次。
 */
function removeTempArtifacts(tmpPath: string): void {
  for (const file of [tmpPath, `${tmpPath}${JOURNAL_SUFFIX}`]) {
    try {
      rmSync(file, { force: true })
    } catch {
      // 清理失败不改变结算结果；残留由下一次启动前 sweepBackupTempFiles 清扫
    }
  }
}

/** 是否备份临时产物（`.tmp` 或 `.tmp-journal`） */
function isTempArtifact(name: string, prefix: string): boolean {
  return name.startsWith(prefix) && (name.endsWith(TEMP_SUFFIX) || name.endsWith(TEMP_JOURNAL_SUFFIX))
}

/** worker 主体：VACUUM INTO 临时文件 → 校验 → fsync → 原子 rename；任何失败只留干净现场 */
function runWorker(input: WorkerInput, post: (outcome: WorkerOutcome) => void): void {
  const fail = (category: 'STALL' | 'CONFIG_INVALID', subcause: string, detail: string): WorkerOutcome => ({
    type: 'failed',
    category,
    subcause,
    detail,
  })
  try {
    if (!existsSync(input.dbPath)) throw fail('STALL', 'store/backup:worker-failed', `源库不存在：${input.dbPath}`)
    // 源库只读连接：readOnly 引擎级拒写；不设 query_only（会拒 VACUUM INTO）
    const src = new DatabaseSync(input.dbPath, { readOnly: true })
    let vacuumMs: number
    try {
      src.exec('PRAGMA busy_timeout = 5000')
      const started = performance.now()
      // VACUUM INTO 的路径是 SQL 字面量（不能参数化）；单引号转义防路径畸形。
      src.exec(`VACUUM INTO '${input.tmpPath.replace(/'/g, "''")}'`)
      vacuumMs = performance.now() - started
    } finally {
      src.close()
    }
    const bytes = existsSync(input.tmpPath) ? statSync(input.tmpPath).size : 0
    if (bytes <= 0) throw fail('CONFIG_INVALID', 'store/backup:empty', `备份文件为空（${String(bytes)} 字节）：${input.tmpPath}`)

    const integrityStarted = performance.now()
    let check: DatabaseSync
    try {
      check = openSqliteReadonly(input.tmpPath)
    } catch (err) {
      throw fail('CONFIG_INVALID', 'store/backup:unreadable', `备份不可只读打开：${input.tmpPath}（${describe(err)}）`)
    }
    try {
      const row = check.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined
      const verdict = row === undefined ? undefined : String(row['integrity_check'])
      if (verdict !== 'ok') throw fail('CONFIG_INVALID', 'store/backup:integrity', `备份完整性校验失败（${String(verdict)}）：${input.tmpPath}`)
    } finally {
      check.close()
    }
    const integrityMs = performance.now() - integrityStarted

    fsyncFile(input.tmpPath)
    if (existsSync(input.finalPath)) throw fail('CONFIG_INVALID', 'store/backup:exists', `备份目标已存在（拒绝覆盖）：${input.finalPath}`)
    renameSync(input.tmpPath, input.finalPath)
    fsyncDir(path.dirname(input.finalPath))
    post({ type: 'done', bytes, vacuumMs: Math.round(vacuumMs), integrityMs: Math.round(integrityMs) })
  } catch (err) {
    removeTempArtifacts(input.tmpPath)
    const outcome: WorkerOutcome =
      err instanceof Object && 'type' in err && (err as WorkerOutcome).type === 'failed'
        ? (err as WorkerOutcome)
        : fail('STALL', 'store/backup:worker-failed', describe(err))
    post(outcome)
  }
}

if (!isMainThread && workerData !== null && typeof workerData === 'object' && workerData.kind === WORKER_KIND) {
  runWorker(workerData as WorkerInput, (outcome) => parentPort?.postMessage(outcome))
}

/** 构造超时错误（导出供调用方/测试判类） */
export function backupTimeoutError(timeoutMs: number, target: string): LedgerBackupWorkerError {
  return new LedgerBackupWorkerError(
    'STALL',
    'store/backup:timeout',
    `备份超过总超时 ${String(timeoutMs)}ms（临时文件已清理，不删；终止已发出但同步 VACUUM 不可打断，worker 读锁在其自然结束后才释放）：${target}`,
  )
}

/**
 * 在 worker 线程做 `VACUUM INTO` 一致性快照（不阻塞主线程事件循环）。
 *
 * 结算时序（如实）：成功=worker 回传即 resolve；失败/超时/中止=立即清临时文件，**worker 真正退出后**才 reject
 * （`terminate()` 打断不了同步 `VACUUM INTO`，拒绝回传即「无僵尸在飞」的凭据——调用方可据此解锁下一窗）。
 *
 * @throws CONFIG_INVALID store/backup:bad-path|bad-timeout|exists|empty|unreadable|integrity
 * @throws STALL store/backup:timeout|aborted|worker-failed（临时文件已清理、目标未出现）
 */
export function backupLedgerInWorker(opts: BackupLedgerInWorkerOptions): Promise<LedgerBackupWorkerResult> {
  if (typeof opts.outPath !== 'string' || opts.outPath.trim() === '') {
    configInvalid('store/backup:bad-path', '备份输出路径须为非空字符串')
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    configInvalid('store/backup:bad-timeout', `timeoutMs 须为正整数（实得 ${String(timeoutMs)}）`)
  }
  const target = path.resolve(opts.outPath)
  if (existsSync(target)) configInvalid('store/backup:exists', `备份目标已存在（拒绝覆盖）：${target}`)
  mkdirSync(path.dirname(target), { recursive: true })
  const tmpPath = `${target}.${String(process.pid)}.${randomBytes(6).toString('hex')}${TEMP_SUFFIX}`
  const started = performance.now()

  return new Promise<LedgerBackupWorkerResult>((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const worker = new Worker(new URL('./backup-worker.ts', import.meta.url), {
      workerData: { kind: WORKER_KIND, dbPath: opts.dbPath, tmpPath, finalPath: target } satisfies WorkerInput,
    })
    worker.unref()
    const onAbort = (): void => settle('aborted')
    const settle = (outcome: WorkerOutcome | 'timeout' | 'aborted' | 'crash', detail?: string): void => {
      if (settled) {
        if (opts.signal !== undefined) opts.signal.removeEventListener('abort', onAbort)
        return
      }
      settled = true
      if (opts.signal !== undefined) opts.signal.removeEventListener('abort', onAbort)
      if (timer !== undefined) clearTimeout(timer)
      // 成功时工作已全部落位（terminate 对已回传的 worker 无副作用）
      if (typeof outcome !== 'string' && outcome.type === 'done') {
        void worker.terminate()
        resolve({
          path: target,
          bytes: outcome.bytes,
          vacuumMs: outcome.vacuumMs,
          integrityMs: outcome.integrityMs,
          totalMs: Math.round(performance.now() - started),
        })
        return
      }
      // 失败/超时/中止/崩溃：立即清临时文件（进程可能随即退出）；`terminate()` 要等同步 VACUUM 自然返回才生效，
      // worker 真正退出（源库读事务结束）后再清一次并此时才回传拒绝
      const failure =
        outcome === 'timeout'
          ? backupTimeoutError(timeoutMs, target)
          : outcome === 'aborted'
            ? new LedgerBackupWorkerError('STALL', 'store/backup:aborted', '备份被中止（临时文件已清理；worker 退出后才回传）：' + target)
            : outcome === 'crash'
              ? new LedgerBackupWorkerError('STALL', 'store/backup:worker-failed', detail ?? 'worker 异常退出')
              : new LedgerBackupWorkerError(outcome.category, outcome.subcause, outcome.detail)
      removeTempArtifacts(tmpPath)
      void worker
        .terminate()
        .then(
          () => removeTempArtifacts(tmpPath),
          () => removeTempArtifacts(tmpPath),
        )
        .then(() => reject(failure))
    }
    timer = setTimeout(() => settle('timeout'), timeoutMs)
    worker.once('message', (outcome: WorkerOutcome) => settle(outcome))
    worker.once('error', (err) => settle('crash', describe(err)))
    worker.once('exit', (code) => settle('crash', `worker 提前退出（code=${String(code)}）`))
    if (opts.signal !== undefined) {
      if (opts.signal.aborted) settle('aborted')
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/**
 * 残留临时产物清扫：只删 `dir` 下「`prefix` 开头且 `.tmp`／`.tmp-journal` 结尾」的文件（崩溃/强杀遗留；
 * 含 `VACUUM INTO` 事务未完被终止时留下的回滚日志）。调用时机=单飞保证此刻无在飞备份；返回删除数；
 * 单项删除失败不抛（下一次再扫）。
 */
export function sweepBackupTempFiles(dir: string, prefix: string): number {
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const name of readdirSync(dir)) {
    if (!isTempArtifact(name, prefix)) continue
    try {
      rmSync(path.join(dir, name), { force: true })
      removed += 1
    } catch {
      // 清扫失败不影响本次备份启动
    }
  }
  return removed
}
