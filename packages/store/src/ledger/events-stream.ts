/**
 * events-stream —— events 分批流式读面 `streamEvents`（task-179；docs/quality/event-loop-stall-bound.md §3.1）
 *
 * 背景：`queryEvents` 同步物化整段结果——118 万行台账上单段 28.7s（生产）／≈95s（冷副本，含 GC），是 boot 期
 * 事件循环停顿的来源（哨兵事件索引冷启动重建、落位对账索引首拍全量重建）。本面与 `queryEvents(filter)` 升序
 * **同集同序**（WHERE 同源、行序 `(ts,id)` 升序），只把「一次物化」换成「分批交付＋批间让出」：顺序敏感的
 * 累积器逐字段等价于同步全量（docs/17-§2 相位 1／相位 4 尾）。
 *
 * 机制（不新增主库索引、不改 schema、不写 WAL）：
 *   阶段 A 键扫描：按 rowid 区间（`NOT INDEXED` 强制 rowid 路径）每批取窄键 `(ts,id)` 写入**连接级 TEMP 键表**
 *     （`WITHOUT ROWID`，主键 `(ts,id)`）——批界＝扫描行数，选择率再低单批也有界；
 *   阶段 B 有序取行：对键表做 `(ts,id) > (?,?)` 行值键集翻页（走主键），JOIN events 取整行，经 rowToEvent 交付；
 *   快照＝链序前缀：阶段 A 末次 hi 查询为空后同步取链尾 tipSeq（此刻表内全部行已入键表）——
 *     「seq ≤ tipSeq 且匹配过滤的事件全部已交付」，增量游标（queryEventsAfterChainSeq）不漏不重；对逐行入账库
 *     （seq≡rowid）与 v15 补链库（链序=(ts,id) 序）同样成立；阶段 B 期间新追加事件 seq 更大，归下次增量。
 *     空表（无任何行）→ count=0、tipSeq=0（空链）、last=undefined、yields=0。
 * 让出：每条语句后 `await yieldControl()`（缺省 setImmediate，同 verifyEventsChainAsync）；中止 → 抛
 * `CONFIG_INVALID/store/events:stream-aborted`（未完成，不是结论）；`finally` 删键表（中止/异常不残留）。
 * 慢批自适应：起步＝名义/4（冷页缓存首批小读）；某批墙钟 >50ms → 批减半（下限 200）；连续 8 批 <10ms →
 * 批翻倍（回到名义值）。时钟可注入。单段上界＝名义批量的单批费用（实测见设计文档 §5）。
 *
 * 边界：面向全量／近全量重建；选择性查询仍用 `queryEvents`（索引路径）。本模块不建连接、不留跨流状态。
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { configInvalid, type EventRecord } from '@studio-next/contract'
import { rowToEvent, type SqlRow } from '../row-helpers.ts'
import type { EventQuery } from './events.ts'

/** 过滤面：与 EventQuery 同源子集（无 order/limit——流式恒升序全段） */
export type EventStreamFilter = Pick<EventQuery, 'company' | 'issue' | 'since' | 'until'>

export interface EventStreamOptions {
  /** 整行批名义大小（行）：缺省 EVENT_STREAM_BATCH_ROWS；钳位 [MIN, MAX] */
  readonly batchRows?: number
  /** 批间让出点（缺省 setImmediate：I/O 回调先于下一批）；测试注入计数/次序断言 */
  readonly yieldControl?: () => Promise<void>
  /** 单调毫秒时钟（缺省 performance.now）：只驱动慢批自适应，不参与语义 */
  readonly now?: () => number
  /** 中止信号（批间检查）：已中止即抛 store/events:stream-aborted */
  readonly signal?: AbortSignal
}

export interface EventStreamResult {
  /** 已交付事件数 */
  readonly count: number
  /** 已交付集合的链尾 seq（seq ≤ tipSeq 且匹配过滤的事件全部已交付；空表为 0） */
  readonly tipSeq: number
  /** `(ts,id)` 序末条事件；空流 undefined */
  readonly last: EventRecord | undefined
  /** 让出次数（＝键扫描批数＋非空整行批数；空流 0） */
  readonly yields: number
}

export type EventStreamVisit = (events: readonly EventRecord[]) => void

export type EventStream = (filter: EventStreamFilter, visit: EventStreamVisit, opts?: EventStreamOptions) => Promise<EventStreamResult>

/** 整行批名义大小（行）——与链校验批同量级 */
export const EVENT_STREAM_BATCH_ROWS = 1_000
export const EVENT_STREAM_MIN_BATCH_ROWS = 100
export const EVENT_STREAM_MAX_BATCH_ROWS = 5_000
/** 键扫描批名义大小（行）：窄键不过 JS，单批 ≈2ms（暖） */
export const EVENT_STREAM_KEY_BATCH_ROWS = 2_000
/** 慢批阈值（ms）：超过 → 批减半 */
export const EVENT_STREAM_SLOW_BATCH_MS = 50
/** 快批阈值（ms）与连续次数：满足 → 批翻倍（至名义值） */
export const EVENT_STREAM_FAST_BATCH_MS = 10
export const EVENT_STREAM_FAST_STREAK = 8
/** 自适应下限（行） */
export const EVENT_STREAM_ADAPTIVE_FLOOR_ROWS = 200
/** 起步批量除数：冷页缓存首批小读（名义/4），连续快批翻倍回到名义值 */
export const EVENT_STREAM_START_DIVISOR = 4

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    configInvalid('store/events:stream-aborted', '事件流式读取被中止（停机/超时预算）——未完成')
  }
}

/** 慢批自适应控制器（纯；时钟注入）：起步 nominal/4（≥floor，冷页缓存首批小读）；慢批减半至 floor；
 *  连续 FAST_STREAK 个快批翻倍至 nominal */
function createBatchSize(nominal: number, floor: number, now: () => number): { rows: number; observe(startedAt: number): void } {
  let current = Math.max(floor, Math.min(nominal, Math.floor(nominal / EVENT_STREAM_START_DIVISOR)))
  let streak = 0
  return {
    get rows(): number {
      return current
    },
    observe(startedAt: number): void {
      const elapsed = now() - startedAt
      if (elapsed > EVENT_STREAM_SLOW_BATCH_MS) {
        current = Math.max(floor, Math.floor(current / 2))
        streak = 0
        return
      }
      if (elapsed < EVENT_STREAM_FAST_BATCH_MS && current < nominal) {
        streak += 1
        if (streak >= EVENT_STREAM_FAST_STREAK) {
          current = Math.min(nominal, current * 2)
          streak = 0
        }
        return
      }
      streak = 0
    },
  }
}

/** 名义批大小钳位：非安全整数 → 缺省；否则夹在 [MIN, MAX] */
export function clampEventStreamBatchRows(rows: number | undefined): number {
  const n = rows ?? EVENT_STREAM_BATCH_ROWS
  if (!Number.isSafeInteger(n)) return EVENT_STREAM_BATCH_ROWS
  return Math.min(EVENT_STREAM_MAX_BATCH_ROWS, Math.max(EVENT_STREAM_MIN_BATCH_ROWS, n))
}

let streamCounter = 0

/**
 * 建 streamEvents 面：db 由 openLedger 唯一持有并注入（与 events face 共享同一句柄）。
 * 每次调用独立键表与语句集（多流并发互不串扰）；语句按键表名/批大小在流内缓存（批大小取值有限）。
 */
export function createEventStream(db: DatabaseSync): EventStream {
  return (filter, visit, opts = {}) => runStream(db, filter, visit, opts)
}

async function runStream(
  db: DatabaseSync,
  filter: EventStreamFilter,
  visit: EventStreamVisit,
  opts: EventStreamOptions,
): Promise<EventStreamResult> {
  const yieldControl = opts.yieldControl ?? yieldToEventLoop
  const signal = opts.signal
  const now = opts.now ?? (() => performance.now())
  const nominal = clampEventStreamBatchRows(opts.batchRows)
  const floor = Math.min(EVENT_STREAM_ADAPTIVE_FLOOR_ROWS, nominal)
  const keyBatch = createBatchSize(EVENT_STREAM_KEY_BATCH_ROWS, floor, now)
  const rowBatch = createBatchSize(nominal, floor, now)
  const where: string[] = []
  const filterParams: SQLInputValue[] = []
  if (filter.company !== undefined) {
    where.push('company = ?')
    filterParams.push(filter.company)
  }
  if (filter.issue !== undefined) {
    where.push('issue = ?')
    filterParams.push(filter.issue)
  }
  if (filter.since !== undefined) {
    where.push('ts >= ?')
    filterParams.push(filter.since)
  }
  if (filter.until !== undefined) {
    where.push('ts <= ?')
    filterParams.push(filter.until)
  }
  const filterSql = where.length > 0 ? ` AND ${where.join(' AND ')}` : ''
  const table = `studio_event_stream_keys_${++streamCounter}`
  const keyHiStmts = new Map<number, StatementSync>()
  const fetchStmts = new Map<number, StatementSync>()
  let yields = 0
  db.exec(`CREATE TEMP TABLE ${table} (ts INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (ts, id)) WITHOUT ROWID`)
  try {
    // —— 阶段 A：rowid 区间键扫描。批界＝扫描行数：hi 取「rowid > 前沿 的下 ≤rows 行」的末 rowid（不过滤），
    //    再按 [前沿, hi] ∧ 过滤写窄键——选择率再低，单批扫描行数仍有界。——
    const insertStmt = db.prepare(
      `INSERT INTO ${table} (ts, id) SELECT ts, id FROM events NOT INDEXED WHERE rowid > ? AND rowid <= ?${filterSql}`,
    )
    let frontier = 0
    for (;;) {
      assertNotAborted(signal)
      let hiStmt = keyHiStmts.get(keyBatch.rows)
      if (hiStmt === undefined) {
        hiStmt = db.prepare(
          `SELECT MAX(rowid) AS hi FROM (SELECT rowid FROM events NOT INDEXED WHERE rowid > ? ORDER BY rowid LIMIT ${keyBatch.rows})`,
        )
        keyHiStmts.set(keyBatch.rows, hiStmt)
      }
      const startedAt = now()
      const hi = (hiStmt.get(frontier) as { hi?: number | bigint | null } | undefined)?.hi
      if (hi === undefined || hi === null) break
      insertStmt.run(frontier, Number(hi), ...filterParams)
      frontier = Number(hi)
      keyBatch.observe(startedAt)
      await yieldControl()
      yields += 1
    }
    // —— 快照 → 链尾 seq：末次 hi 查询返回空（表内已无 rowid > 前沿 的行）与取链尾之间是同步段、无让出——此刻
    //    表内全部行都已入键表（扫描不过滤），故「seq ≤ 此刻链尾的事件（匹配过滤者）全部已交付」对**任何** append-only
    //    库成立：既含逐行入账库（seq≡rowid），也含 v15 补链库（链序=(ts,id) 序 ≠ rowid 序——若改取前沿行的 seq
    //    会偏小，重建后的增量段重复套用）。此后追加的事件 seq 更大，归下次增量。空链 → 0。——
    const tipRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events_chain').get() as
      | { seq?: number | bigint | null }
      | undefined
    const tipSeq = Number(tipRow?.seq ?? Number.NaN)
    if (!Number.isSafeInteger(tipSeq) || tipSeq < 0) {
      configInvalid('store/events:stream-tip-missing', `事件流式读取：链尾 seq 非法（${String(tipRow?.seq)}）——链覆盖破损`)
    }
    // —— 阶段 B：(ts,id) 行值键集翻页取整行，逐批交付（与 queryEvents 升序逐事件同序）——
    let lastTs = Number.MIN_SAFE_INTEGER
    let lastId = ''
    let count = 0
    let last: EventRecord | undefined
    for (;;) {
      assertNotAborted(signal)
      let fetchStmt = fetchStmts.get(rowBatch.rows)
      if (fetchStmt === undefined) {
        fetchStmt = db.prepare(
          `SELECT e.* FROM ${table} k JOIN events e ON e.id = k.id WHERE (k.ts, k.id) > (?, ?) ORDER BY k.ts, k.id LIMIT ${rowBatch.rows}`,
        )
        fetchStmts.set(rowBatch.rows, fetchStmt)
      }
      const startedAt = now()
      const rows = fetchStmt.all(lastTs, lastId) as SqlRow[]
      if (rows.length === 0) break
      const events = rows.map(rowToEvent)
      const tail = events[events.length - 1]
      if (tail === undefined) break
      last = tail
      lastTs = tail.ts
      lastId = tail.id
      count += events.length
      visit(events)
      rowBatch.observe(startedAt)
      await yieldControl()
      yields += 1
    }
    return { count, tipSeq, last, yields }
  } finally {
    if (db.isOpen) db.exec(`DROP TABLE IF EXISTS ${table}`)
  }
}
