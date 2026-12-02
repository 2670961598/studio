/**
 * portal/ledger-selfheal —— 门户台账读面「连接失鲜」自愈（task-204 P1）
 *
 * 事故：docs/sentinel-logs/事故-portal8800-DB连接失鲜-2026-12-02.md——门户常驻 6 天后根页/`/api/stats`/
 * `/api/activity` 500 `database disk image is malformed`（SQLITE_CORRUPT），而新连接 quick_check=ok：
 * 库未损，是进程唯一一条长寿命 SQLite 连接的快照/页缓存失鲜；旧实现把裸 sqlite 文案 500 给用户且永不自愈。
 *
 * 语义（本件只做「读面包装」：不改 store、不改契约、不新增写面）：
 *   1. 读面命中 corrupt 类错误（isSqliteCorruptError）→ 关闭旧连接 → 用装配层注入的 open() 重开
 *      （与进程重启同一条开库路径：migrate 幂等＋链校验 fail-closed）→ 同一调用**重试一次**；
 *   2. 重开抛错，或重试仍 corrupt 类 → 判「不可自愈」：落一条日志、触发**一次** onFatal（装配层关监听并
 *      退出进程，launchd KeepAlive 重启；退避靠 launchd 缺省 10s 节流——已装 portal plist 无 ThrottleInterval 键）、向调用方抛
 *      PortalDbUnavailableError（→ HTTP 503 `portal-db-corrupt`，不是裸 500）；
 *   3. 致命判定只落一次：之后的读不再触库、不再重开、不再重复告警（防刷屏）；
 *   4. 非 corrupt 类错误原样透传（参数错/配置错不是失鲜：不重开、不退出）。
 *
 * 依据：docs/sentinel-logs/事故-portal8800-DB连接失鲜-2026-12-02.md §防复发（task-204 P1 第 1 条）。
 */
import type { EventQuery, Ledger } from '@studio-next/store'

/** 门户「台账不可用」稳定错误码（HTTP 503；watchdog/哨班按此码识别，不认 sqlite 文案） */
export const PORTAL_DB_CORRUPT_CODE = 'portal-db-corrupt'

/**
 * corrupt 类主结果码（node:sqlite `errcode` 低 8 位＝SQLite 主码）：
 *   10 SQLITE_IOERR（磁盘/外置盘 I/O 错——连接手里的 fd 已不可信）
 *   11 SQLITE_CORRUPT（database disk image is malformed；含 CORRUPT_VTAB/SEQUENCE/INDEX 扩展码）
 *   14 SQLITE_CANTOPEN（库/WAL/-shm 路径不可达——盘重挂/文件被换后旧连接的路径视图失鲜）
 *   26 SQLITE_NOTADB（file is not a database——头页读到的是别的文件内容）
 * 不含 5 BUSY/6 LOCKED：那是锁竞争瞬态，重开无益、更不该退出。
 */
const SQLITE_CORRUPT_CLASS_PRIMARY = new Set([10, 11, 14, 26])

/** 文案兜底（错误被别层重新包装丢了 errcode 时）：只认引擎固定文案，不模糊匹配 */
const SQLITE_CORRUPT_MESSAGE_RE = /database disk image is malformed|file is not a database|disk I\/O error|unable to open database file/u

export type PortalDbFailureStage = 'reopen' | 'retry' | 'exiting' | 'unhandled'

export class PortalDbUnavailableError extends Error {
  readonly code: string = PORTAL_DB_CORRUPT_CODE
  readonly stage: PortalDbFailureStage

  constructor(stage: PortalDbFailureStage, sqliteMessage: string) {
    super(`台账读面 corrupt 类错误（stage=${stage}）：${sqliteMessage}`)
    this.name = 'PortalDbUnavailableError'
    this.stage = stage
  }
}

/** node:sqlite 错误的主结果码（非引擎错误/被包装丢码 → null） */
export function sqlitePrimaryCode(err: unknown): number | null {
  const raw = (err as { errcode?: unknown } | null)?.errcode
  return typeof raw === 'number' && Number.isInteger(raw) ? raw & 0xff : null
}

/** corrupt 类判定（任务口径：SQLITE_CORRUPT / malformed / 同类） */
export function isSqliteCorruptError(err: unknown): boolean {
  const primary = sqlitePrimaryCode(err)
  if (primary !== null && SQLITE_CORRUPT_CLASS_PRIMARY.has(primary)) return true
  return err instanceof Error && SQLITE_CORRUPT_MESSAGE_RE.test(err.message)
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 任意错误 → 门户「台账不可用」错误（非 corrupt 类 → null；装配层据此映射 503 而非裸 500） */
export function asPortalDbFailure(err: unknown): PortalDbUnavailableError | null {
  if (err instanceof PortalDbUnavailableError) return err
  return isSqliteCorruptError(err) ? new PortalDbUnavailableError('unhandled', errorText(err)) : null
}

/** 门户读面所需的台账最小面（与 data.ts 注入位同形；完整 Ledger 结构兼容） */
export interface PortalLedgerReader {
  queryEvents(query?: EventQuery): ReturnType<Ledger['queryEvents']>
  kvGet(key: string): string | null
  close(): void
}

export interface PortalDbFatalInfo {
  readonly stage: 'reopen' | 'retry'
  readonly message: string
  readonly at: number
}

export interface SelfHealDiagnostics {
  readonly reopens: number
  readonly fatal: PortalDbFatalInfo | null
}

export interface SelfHealingLedgerReader extends PortalLedgerReader {
  /** 致命处置回调（装配层注册；只会在首次判定不可自愈时被调一次） */
  onFatal(handler: (info: PortalDbFatalInfo) => void): void
  /** 观测面（测试/日志）：重开次数与致命判定 */
  stats(): SelfHealDiagnostics
}

export interface SelfHealOptions {
  /** 开库（首开与重开同一条路径——重开＝不换进程的重启） */
  readonly open: () => Ledger
  readonly log?: (line: string) => void
  readonly now?: () => number
}

export function createSelfHealingLedgerReader(opts: SelfHealOptions): SelfHealingLedgerReader {
  const log = opts.log ?? ((line: string) => console.error(line))
  const now = opts.now ?? (() => Date.now())
  let current: Ledger = opts.open()
  let handler: ((info: PortalDbFatalInfo) => void) | null = null
  let reopens = 0
  let fatal: PortalDbFatalInfo | null = null

  const fail = (stage: 'reopen' | 'retry', err: unknown): never => {
    fatal = { stage, message: errorText(err), at: now() }
    log(`[portal] ledger 自愈失败（stage=${stage}）：${fatal.message}——停止读台账，交装配层退出重启`)
    if (handler !== null) handler(fatal)
    throw new PortalDbUnavailableError(stage, fatal.message)
  }

  const run = <T>(label: string, op: (ledger: Ledger) => T): T => {
    if (fatal !== null) throw new PortalDbUnavailableError('exiting', fatal.message)
    try {
      return op(current)
    } catch (err) {
      if (!isSqliteCorruptError(err)) throw err
      log(`[portal] ledger 读面 ${label} 命中 corrupt 类错误：${errorText(err)}——关闭旧连接并重开，重试一次`)
    }
    const stale = current
    try {
      stale.close()
    } catch {
      // 旧连接可能已失效：关闭失败不覆盖原错误（句柄随进程回收）
    }
    try {
      current = opts.open()
    } catch (err) {
      return fail('reopen', err)
    }
    reopens += 1
    try {
      return op(current)
    } catch (err) {
      if (!isSqliteCorruptError(err)) throw err
      return fail('retry', err)
    }
  }

  return {
    queryEvents: (query?: EventQuery) => run('queryEvents', (ledger) => ledger.queryEvents(query)),
    kvGet: (key: string) => run('kvGet', (ledger) => ledger.kvGet(key)),
    close: () => {
      try {
        current.close()
      } catch {
        // 已关/已失效：幂等
      }
    },
    onFatal: (next) => {
      handler = next
    },
    stats: () => ({ reopens, fatal }),
  }
}
