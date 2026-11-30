/**
 * events-chain —— v16：events 哈希链（I-17 防篡改「哈希链或等价物」腿；SEC-FC-04 哈希链腿）
 *
 * 依据（实现单必须引文档章节号——AGENTS §五.1）：
 *   - docs/v2/01 §三 I-17：事实与证据材料的记录链可核验——修改必留痕且留痕不可由记录者单独清除；
 *     记录链防篡改（哈希链或等价物）在本刀由「目标（未证）」转为机制（GAP-V2-05 残余收口）；
 *   - docs/v2/15 §一 SEC-FC-04：v15 触发器已落「改/删 events 必被拒」这一腿；本文件补哈希链腿，
 *     与行级触发器**语义衔接不重复**——触发器管「不能改」，链管「改了必被发现且拒读」；
 *   - docs/v2/17 §一 I-17 行／§三 NEG-SEC-03；docs/v2/08 §七.4（防篡改目标）；
 *   - docs/17-§2（主循环七相位）／§6（收割四要件：终态事件＋输出＋REPORT＋闸门）——七相位与
 *     收割落账都锚在 events 账上，本链即该账「顺序＋内容一致性」的机械校验面；
 *   - plan/05 IMPL-04-02（v15 触发器腿）的后续波；GAP-V2-05 哈希链腿。
 *
 * 机制（v16）：
 *   - `events_chain` 每事件恰一行：`seq` 自增序、`event_id` 唯一、`prev_hash` 接前一行 `hash`、
 *     `hash = sha256("studio-next/events-chain/v1\n" + prev_hash + "\n" + canonical(record))`；
 *   - 写面：`ledger.appendEvent` 在 SAVEPOINT 内先插链行（触发器校验 prev=链尾）再插 events 行，
 *     任一步失败整段回滚=拒写（fail-closed）；
 *   - 读面：`openLedger` 迁移后 `anchorEventsChain`（首次锚定 ＋ 全量重算校验），校验失败关闭连接
 *     并告警=拒读；`verifyEventsChain` 供审计/读命令显式复算（错误 detail 带链 seq 与 event id，
 *     定位到行）；`verifyEventsChainAsync`（task-175）供运行期 liveness 探针的全量回退——同判据、
 *     分批让出事件循环，不把全量校验压在 /healthz 处理链上（docs/17-§2、
 *     docs/quality/writer-fencing.md §8）；
 *   - 链表自身：UPDATE/DELETE 由触发器 RAISE(ABORT) 拒（与 events v15 同机制）；插入 prev 不接
 *     链尾的行同样被拒（不得私接分叉链）。
 *
 * 诚实边界（不得据此宣称「不可篡改」，docs/v2/00 §五-4 标注纪律）：
 *   - 链只证「自锚定以来库内顺序与内容一致」；**锚定前**（v15 及更早存量行）在首次打开时按库内
 *     现状补链——锚定前发生的篡改不可判（packages/store/src/records-migrations.ts v15 头注的
 *     「未证」边界自此收窄而非消失）；
 *   - 持有库文件写权限者可对整链重算（哈希链≠签名/外部锚）——外部锚/签名/透明服务归后续波；
 *   - 行级触发器不拦 `DROP TABLE`（v15 既有边界）；重建路径＝events 重放→链再生成（`dumpEvents`
 *     的 JSONL 不含链列，F2-11 字节面不变）。
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { configInvalid, type EventRecord } from '@studio-next/contract'
import { rowToEvent, type SqlRow } from './row-helpers.ts'
import { createKvFace } from './ledger/kv.ts'
import type { Migration } from './migrations.ts'

/** 链首前驱（首条链行的 prev_hash；64 位 hex 常量，与 SQL 触发器内字面量同源） */
export const GENESIS_HASH = '0'.repeat(64)

/** 链摘要域分隔符（口径版本化：改摘要口径=新版本前缀，防历史链误判） */
const HASH_DOMAIN = 'studio-next/events-chain/v1'

/** 校验面返回（通过才返回；失败抛 CONFIG_INVALID，无「部分通过」形态） */
export interface EventsChainReport {
  /** 链覆盖的事件行数（=events 行数） */
  events: number
  /** 链尾 hash（外部锚/对账可比对） */
  tip: string
  /** 链尾 seq（MAX(seq)；空链=0）。检查点以本值为锚——seq 是 AUTOINCREMENT，回滚/补链可留空洞，不以行数代 seq */
  seq: number
}

/** 表行数（表名是封闭字面量联合，无注入面） */
function countRows(db: DatabaseSync, table: 'events' | 'events_chain'): number {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: unknown } | undefined
  return Number(row?.c ?? 0)
}

/**
 * 序言普查：events 行数／events_chain 行数／链尾 seq（空链=0；MAX(seq) 主键尾查询 O(1)）。
 * **必须是一条 SELECT**（task-182 阻断返工）：worker 版跑在独立只读连接上，自动提交模式下每条语句各取
 * 各的 WAL 快照——两条独立 COUNT 之间主线程写者提交一笔追加（事件行＋链行同事务）就会得到
 * events=N／events_chain=N+1 → `uncovered-events` **假判负**（主线程版同连接同线程永不穿插，故只在
 * worker 上现形）。单语句＝单读事务＝单快照，三个值恒自洽；判据本身不变。
 */
interface ChainCensus {
  readonly events: number
  readonly chain: number
  readonly lastSeq: number
}

function chainCensus(db: DatabaseSync): ChainCensus {
  const row = db
    .prepare('SELECT (SELECT COUNT(*) FROM events) AS e, (SELECT COUNT(*) FROM events_chain) AS c, (SELECT MAX(seq) FROM events_chain) AS m')
    .get() as { e?: unknown; c?: unknown; m?: unknown } | undefined
  return { events: Number(row?.e ?? 0), chain: Number(row?.c ?? 0), lastSeq: Number(row?.m ?? 0) }
}

/** 计数核对（全量/增量/分批异步三面共用的判据单源）：events 行数 ≠ 链行数即 uncovered-events */
function assertCensusBalanced(census: ChainCensus): void {
  if (census.events !== census.chain) {
    configInvalid(
      'store/events-chain:uncovered-events',
      `链覆盖缺口：events=${census.events} 行 / events_chain=${census.chain} 行——未链化行不可读（fail-closed）`,
    )
  }
}

/** events 最大 rowid（覆盖反向核对的区间上界；events 为 rowid 表，追加只增） */
function lastEventRowid(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(rowid) AS m FROM events').get() as { m: unknown } | undefined
  return Number(row?.m ?? 0)
}

/**
 * 全量校验分批行数（同步/异步同值）：实测约 23–100µs/行（sha256＋canonical JSON；随机器负载与行宽）→ 单批事件循环
 * 停顿 ≈25–100ms；117 万行 ≈1200 批。批越小停顿越短、批间让出的固定开销越多（可注入覆盖）。
 */
export const CHAIN_VERIFY_BATCH_ROWS = 1_000

/**
 * 覆盖反向核对的扫描步长（=链行批大小×本倍数）：events 顺序扫＋链表唯一索引探针，每行成本约为链行
 * 校验的 1/4 → 缺省每 4000 行 ≈10–15ms，与链行批停顿同量级；随注入批大小缩放（小批量测试即可覆盖多区间分支）。
 */
const UNCOVERED_SCAN_STEP_FACTOR = 4

/** 链行读取列集＋FROM（全量/增量/分批共用；rowToEvent 的输入形状单源） */
const CHAIN_ROW_COLUMNS = [
  "c.seq AS seq, c.event_id AS event_id, c.prev_hash AS chain_prev, c.hash AS chain_hash,",
  'e.id AS id, e.ts AS ts, e.company AS company, e.issue AS issue, e.event AS event,',
  'e.actor AS actor, e.attempt AS attempt, e.level AS level, e.dept AS dept,',
  'e.correlation_id AS correlation_id, e.causation_id AS causation_id, e.tokens AS tokens,',
  'e.cost_usd AS cost_usd, e.duration_ms AS duration_ms, e.size AS size,',
  'e.payload_hash AS payload_hash, e.note AS note',
].join(' ')
const CHAIN_ROW_SOURCE = 'FROM events_chain c LEFT JOIN events e ON e.id = c.event_id'

/** 链行区间读取：seq ∈ (from, to]，按 seq 升序（全量 from=0、to=链尾 seq；空洞不影响区间划分） */
function chainRowsBetween(db: DatabaseSync, from: number, to: number): SqlRow[] {
  return db
    .prepare(`SELECT ${CHAIN_ROW_COLUMNS} ${CHAIN_ROW_SOURCE} WHERE c.seq > ? AND c.seq <= ? ORDER BY c.seq`)
    .all(from, to) as SqlRow[]
}

/**
 * 逐行链校验（全量 verifyEventsChain／增量 verifyEventsChainDelta／分批 verifyEventsChainAsync 共用，
 * 判据单源）：自 prev 起逐行核对——链行悬空（指向不存在事件）／prev_hash 不接链尾／内容摘要不符，
 * 任一命中即 CONFIG_INVALID（detail 带 seq/event id 定位到行）；返回校验后的链尾 hash。
 */
function verifyChainRows(rows: SqlRow[], prev: string): string {
  for (const row of rows) {
    const seq = Number(row['seq'])
    const eventId = String(row['event_id'])
    if (row['id'] === null || row['id'] === undefined) {
      configInvalid(
        'store/events-chain:orphan-chain-row',
        `链行 seq=${seq} 指向不存在的事件 ${eventId}——链条目悬空，拒绝读取（fail-closed）`,
      )
    }
    const chainPrev = String(row['chain_prev'])
    if (chainPrev !== prev) {
      configInvalid(
        'store/events-chain:broken-link',
        `链断裂：seq=${seq} event=${eventId} 的 prev_hash 不接链尾（期望 ${prev}，实际 ${chainPrev}）——拒绝读取（fail-closed）`,
      )
    }
    const expected = computeEventHash(prev, rowToEvent(row))
    if (String(row['chain_hash']) !== expected) {
      configInvalid(
        'store/events-chain:hash-mismatch',
        `链内容不符：seq=${seq} event=${eventId} 的事件内容与链摘要不一致（疑似篡改）——拒绝读取（fail-closed）`,
      )
    }
    prev = expected
  }
  return prev
}

/**
 * 覆盖反向核对：events.rowid ∈ (from, to] 的每个事件都有链行（全量收尾）。
 * 计数相等不等于覆盖（链行可指向同一/不存在事件）——按 rowid 区间分段只为让出事件循环，判据不变。
 */
function assertEventsCovered(db: DatabaseSync, from: number, to: number): void {
  const missing = db
    .prepare(
      'SELECT e.id AS id FROM events e LEFT JOIN events_chain c ON c.event_id = e.id WHERE e.rowid > ? AND e.rowid <= ? AND c.event_id IS NULL LIMIT 3',
    )
    .all(from, to) as SqlRow[]
  if (missing.length > 0) {
    configInvalid(
      'store/events-chain:uncovered-events',
      `未覆盖事件（无链行）：${missing.map((row) => String(row['id'])).join('、')}——链不覆盖全部 events，拒绝读取（fail-closed）`,
    )
  }
}

/**
 * 记录级 canonical JSON（递归键排序、丢 undefined）：同内容恒同字节串——链摘要不随对象键序/
 * 可选字段缺省形态漂移（tokens 四桶无论输入序如何均同摘要）。
 */
function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value)
    case 'number':
      if (!Number.isFinite(value)) {
        configInvalid('store/events-chain:non-finite-number', `链摘要不接受非有限数值：${String(value)}`)
      }
      return JSON.stringify(value)
    case 'undefined':
      return 'null'
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
      const record = value as Record<string, unknown>
      const parts: string[] = []
      for (const key of Object.keys(record).sort()) {
        const v = record[key]
        if (v === undefined) continue
        parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`)
      }
      return `{${parts.join(',')}}`
    }
    default:
      configInvalid('store/events-chain:unserializable', `链摘要不接受 ${typeof value} 类型值`)
  }
}

/** 单条链摘要：sha256(域分隔 + prev_hash + canonical(record))——与存储列无关，重建可复算 */
export function computeEventHash(prevHash: string, record: EventRecord): string {
  const payload = `${HASH_DOMAIN}\n${prevHash}\n${canonicalJson(record)}`
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

/**
 * 全量重算校验（审计/读命令面；`openLedger` 启动即调用）：链断、内容不符、链行指向不存在事件、
 * 未覆盖事件——任一命中即 CONFIG_INVALID（fail-closed，detail 带 seq/event id 定位到行）。
 * 同步面（启动/审计本就阻塞）按 seq 区间分批只为峰值内存有界（不再 `.all()` 物化全表；
 * task-175）：117 万行全量物化曾是数百 MB 级瞬时堆。判据与分批异步版 verifyEventsChainAsync 单源。
 */
export function verifyEventsChain(db: DatabaseSync): EventsChainReport {
  const census = chainCensus(db)
  assertCensusBalanced(census)
  const eventTotal = census.events
  const lastSeq = census.lastSeq
  let prev = GENESIS_HASH
  for (let from = 0; from < lastSeq; from += CHAIN_VERIFY_BATCH_ROWS) {
    prev = verifyChainRows(chainRowsBetween(db, from, Math.min(from + CHAIN_VERIFY_BATCH_ROWS, lastSeq)), prev)
  }
  if (eventTotal > 0) assertEventsCovered(db, 0, lastEventRowid(db))
  return { events: eventTotal, tip: prev, seq: lastSeq }
}

/** 分批异步校验选项（task-175；机制归 store、超时预算归调用方） */
export interface VerifyEventsChainAsyncOptions {
  /** 每批链行数（缺省 CHAIN_VERIFY_BATCH_ROWS；须 ≥1） */
  readonly batchRows?: number
  /** 批间让出点（缺省 setImmediate：I/O 回调先于下一批，HTTP 探针/围栏心跳在批间得到运行） */
  readonly yieldControl?: () => Promise<void>
  /** 中止信号（批间检查）：已中止即抛 CONFIG_INVALID/store/events-chain:verify-aborted——是「未完成」不是链结论 */
  readonly signal?: AbortSignal
}

/** 缺省让出点：一轮 event loop（check 阶段），让排队的 I/O 回调先执行 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    configInvalid('store/events-chain:verify-aborted', '全量链校验被中止（超时预算/停机）——未得出结论')
  }
}

/**
 * 全量重算校验·分批异步版（task-175；docs/17-§2 liveness 探针、docs/quality/writer-fencing.md §8）。
 *
 * 判据与同步 verifyEventsChain 完全同源（计数核对 → 逐行链校验 → 覆盖反向核对），差别只在
 * 「按 seq 区间分批、批间让出事件循环」：单批停顿 ≈25–35ms，健康探针与写者围栏心跳在批间照常运行
 * （旧实现把 117 万行全量校验同步压在 /healthz 处理链上：40.7s 阻塞 → 围栏心跳 TTL/3=40s 无法续期，
 * 探测本身即可能触发 daemon 失权自杀；guardian 5s 探活超时必判失败）。
 *
 * 并发边界：开始时锁定链尾 seq（lastSeq）与行数——校验期间新追加的链行（seq>lastSeq）不在本次范围，
 * 归下一次 delta；链行与事件行 append-only 且不可改（v15/v16 触发器），故分批前缀校验与同步全量等价。
 * 序言普查是一条 SELECT（单快照，见 chainCensus）：独立只读连接上校验期间写者照常提交也不会假判负；
 * 之后各批读的是已提交且不可变的前缀，逐区间反向核对的每条语句自身即自洽快照（事件行与链行同事务落盘，
 * 任何快照里看得见事件行就看得见链行）。
 * 不跨 await 持游标（`DatabaseSync` 游标不是并发安全面）：每批一次 `.all()`，批间无打开的语句。
 */
export async function verifyEventsChainAsync(db: DatabaseSync, opts: VerifyEventsChainAsyncOptions = {}): Promise<EventsChainReport> {
  const batchRows = Math.max(1, Math.trunc(opts.batchRows ?? CHAIN_VERIFY_BATCH_ROWS))
  const yieldControl = opts.yieldControl ?? yieldToEventLoop
  const signal = opts.signal
  const census = chainCensus(db)
  assertCensusBalanced(census)
  const eventTotal = census.events
  const lastSeq = census.lastSeq
  let prev = GENESIS_HASH
  for (let from = 0; from < lastSeq; from += batchRows) {
    await yieldControl()
    assertNotAborted(signal)
    prev = verifyChainRows(chainRowsBetween(db, from, Math.min(from + batchRows, lastSeq)), prev)
  }
  // 覆盖反向核对（区间上界取当前链尾之后的 events rowid：前向循环期间追加的行同样要有链行）
  const lastRowid = lastEventRowid(db)
  const reverseStep = batchRows * UNCOVERED_SCAN_STEP_FACTOR
  for (let from = 0; from < lastRowid; from += reverseStep) {
    await yieldControl()
    assertNotAborted(signal)
    assertEventsCovered(db, from, Math.min(from + reverseStep, lastRowid))
  }
  return { events: eventTotal, tip: prev, seq: lastSeq }
}

/** 链检查点（daemon_kv 持久；healthz delta 校验的旧前缀锚） */
export interface EventsChainCheckpoint {
  /** 锚点链尾 seq（取报告 seq=真实 MAX(seq)，不以行数代） */
  readonly seq: number
  readonly tip: string
  readonly events: number
}

/**
 * 增量链校验（studio-dev-785）：旧前缀由 checkpoint（seq/tip/events）锚定，仅重算 seq>checkpoint.seq
 * 的新链行；仍做 events/events_chain 计数相等 + 检查点行存在/哈希一致 + 新行逐行链校验 +
 * 计数不变量（旧前缀事件数＋新增链行数＝当前 events 行数＝检查点自洽）。
 * **诚实边界**：不宣称每次全量密码学验证（旧前缀假设自上次全量验证后未变；全量 verifyEventsChain 保留
 * 给启动/手动审计，运行期全量走 verifyEventsChainAsync 后台分批）。检查点失效抛 CONFIG_INVALID
 * （subcause=store/events-chain:checkpoint-invalid；调用方回退全量）。
 *
 * task-175：锚点以真实链尾 seq 为准（AUTOINCREMENT 回滚/补链可留 seq 空洞，旧判据「events=seq」
 * 在空洞库上每个 TTL 都判检查点失效→回退全量）；自洽判据改为计数不变量，无空洞库上与旧判据等价。
 */
export function verifyEventsChainDelta(db: DatabaseSync, checkpoint: EventsChainCheckpoint): EventsChainReport {
  const census = chainCensus(db)
  assertCensusBalanced(census)
  const eventTotal = census.events
  const lastSeq = census.lastSeq
  if (checkpoint.seq < 0 || checkpoint.seq > lastSeq) {
    configInvalid('store/events-chain:checkpoint-invalid', `链检查点 seq=${checkpoint.seq} 越界（链尾 seq=${lastSeq}）——回退全量校验`)
  }
  if (checkpoint.seq > 0) {
    const anchorRow = db.prepare('SELECT hash FROM events_chain WHERE seq = ?').get(checkpoint.seq) as { hash?: unknown } | undefined
    if (anchorRow === undefined || String(anchorRow.hash) !== checkpoint.tip) {
      configInvalid('store/events-chain:checkpoint-invalid', `链检查点 tip 与 seq=${checkpoint.seq} 不匹配——回退全量校验`)
    }
  }
  const rows = db
    .prepare(`SELECT ${CHAIN_ROW_COLUMNS} ${CHAIN_ROW_SOURCE} WHERE c.seq > ? ORDER BY c.seq`)
    .all(checkpoint.seq) as SqlRow[]
  const tip = verifyChainRows(rows, checkpoint.seq === 0 ? GENESIS_HASH : checkpoint.tip)
  if (checkpoint.events + rows.length !== eventTotal) {
    configInvalid(
      'store/events-chain:checkpoint-invalid',
      `链检查点不自洽：旧前缀 events=${checkpoint.events}＋新增链行 ${rows.length} ≠ 当前 events=${eventTotal}——回退全量校验`,
    )
  }
  return { events: eventTotal, tip, seq: lastSeq }
}

/**
 * 首次锚定：空链＋存量事件（v15 升级库）→ 按 (ts, id) 升序补链（单事务，任一行失败整体回滚）。
 * 语义边界：补的是「打开时刻库内现状」，锚定前的篡改不可判（见文件头注诚实边界）。
 */
export function backfillEventsChain(db: DatabaseSync): number {
  const rows = db.prepare('SELECT * FROM events ORDER BY ts ASC, id ASC').all() as SqlRow[]
  const insert = db.prepare('INSERT INTO events_chain (event_id, prev_hash, hash, created_at) VALUES (?, ?, ?, ?)')
  const now = Date.now()
  let prev = GENESIS_HASH
  db.exec('SAVEPOINT events_chain_anchor')
  try {
    for (const row of rows) {
      const record = rowToEvent(row)
      const hash = computeEventHash(prev, record)
      insert.run(record.id, prev, hash, now)
      prev = hash
    }
    db.exec('RELEASE events_chain_anchor')
  } catch (err) {
    db.exec('ROLLBACK TO events_chain_anchor')
    db.exec('RELEASE events_chain_anchor')
    throw err
  }
  return rows.length
}

/**
 * 打开时锚定＋校验（`openLedger` 调用）：空链有存量→补链；随后全量校验（含覆盖核对）。
 * 返回报告；失败抛 CONFIG_INVALID（调用方关闭连接并告警=拒读）。
 */
export function anchorEventsChain(db: DatabaseSync): EventsChainReport {
  const events = countRows(db, 'events')
  const chained = countRows(db, 'events_chain')
  if (chained === 0 && events > 0) backfillEventsChain(db)
  return verifyEventsChain(db)
}

// —— 链检查点（daemon_kv）编解码＋开库校验模式（task-177；docs/quality/writer-fencing.md §9.2）——
// 检查点键/形状此前内联于 daemon liveness 读取器（§8）；开库 checkpoint-first 模式与读取器共用，故单源于此。

/** 链检查点 kv 键（daemon_kv；liveness 读取器 §8 与开库 checkpoint-first 模式 §9.2 共用） */
export const EVENTS_CHAIN_CHECKPOINT_KV_KEY = 'events.chain.checkpoint'

/** 持久形状 `{ seq, tip, events }`（785/175 写法同形）；null/空串/JSON 损坏/字段类型不符 = 无检查点 */
export function parseEventsChainCheckpoint(raw: string | null | undefined): EventsChainCheckpoint | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined
  try {
    const parsed = JSON.parse(raw) as { seq?: unknown; tip?: unknown; events?: unknown }
    if (typeof parsed.seq !== 'number' || typeof parsed.tip !== 'string' || typeof parsed.events !== 'number') return undefined
    return { seq: parsed.seq, tip: parsed.tip, events: parsed.events }
  } catch {
    return undefined
  }
}

export function serializeEventsChainCheckpoint(checkpoint: EventsChainCheckpoint): string {
  return JSON.stringify({ seq: checkpoint.seq, tip: checkpoint.tip, events: checkpoint.events })
}

export function readEventsChainCheckpoint(db: DatabaseSync): EventsChainCheckpoint | undefined {
  return parseEventsChainCheckpoint(createKvFace(db).kvGet(EVENTS_CHAIN_CHECKPOINT_KV_KEY))
}

/** 检查点落盘（直写 db；调用方自持写者围栏/租约——openLedger 在 claimWriterFence 之前调用时租约互斥由 pid 保护） */
export function writeEventsChainCheckpoint(db: DatabaseSync, checkpoint: EventsChainCheckpoint): void {
  createKvFace(db).kvSet(EVENTS_CHAIN_CHECKPOINT_KV_KEY, serializeEventsChainCheckpoint(checkpoint))
}

/** 作废检查点（空串＝读取方视为缺失）：判负锁存后调用 → 下次启动检查点缺失 → 同步全量 → 坏链拒开（§9.3） */
export function invalidateEventsChainCheckpoint(db: DatabaseSync): void {
  createKvFace(db).kvSet(EVENTS_CHAIN_CHECKPOINT_KV_KEY, '')
}

/**
 * 开库链校验模式（§9.2）：
 *   - `'full'`（**缺省**）：migrate 后同步全量（坏链 CONFIG_INVALID 拒开）——与 task-175 之前逐字同语义；
 *   - `'checkpoint-first'`（仅常驻 serve 显式传入）：检查点结构合法且 delta 通过 → 只做 delta（毫秒级），
 *     不做同步全量，旧前缀交 liveness 读取器后台全量复核（复核完成前 healthz 不宣 ok）；检查点缺失/损坏、
 *     或 delta 抛错（陈旧检查点与新增行真断在开库时刻无法区分）→ 一律回落同步全量＝权威裁决（坏链拒开），
 *     通过后写回检查点。**任何模式下都不带病返回。**
 */
export type EventsChainVerificationMode = 'full' | 'checkpoint-first'

/** 开库校验结论（随 Ledger 句柄返回；`mode='delta'` ⇒ 旧前缀未在本进程复核，读取器据此起后台全量） */
export interface EventsChainOpenVerification {
  readonly mode: 'full' | 'delta'
  /** delta 起算的检查点 seq（full=0） */
  readonly sinceSeq: number
  readonly events: number
  readonly tip: string
}

export function verifyEventsChainAtOpen(db: DatabaseSync, requested: EventsChainVerificationMode): EventsChainOpenVerification {
  if (requested === 'checkpoint-first') {
    const checkpoint = readEventsChainCheckpoint(db)
    if (checkpoint !== undefined) {
      try {
        const report = verifyEventsChainDelta(db, checkpoint)
        return { mode: 'delta', sinceSeq: checkpoint.seq, events: report.events, tip: report.tip }
      } catch {
        // checkpoint-invalid（陈旧，无害）与 uncovered-events/broken-link（真断，须拒开）都交全量裁决
      }
    }
  }
  const report = anchorEventsChain(db)
  // checkpoint-first 回落到全量：通过即写回检查点，消除 §8「同步全量之后后台再全量一次」的双付
  if (requested === 'checkpoint-first') writeEventsChainCheckpoint(db, report)
  return { mode: 'full', sinceSeq: 0, events: report.events, tip: report.tip }
}

/**
 * v16：events 哈希链表＋链表 append-only/接链触发器（I-17 哈希链腿；SEC-FC-04）
 *
 * 为什么单开表而不是给 events 加列：v1 events 建表体 sha8 已锁（改 DDL 会让存量库 CONFIG_INVALID
 * 拒开，见 records-migrations.ts v15 头注），且链行是「事件之后的派生证据」——单表可重建、可审计、
 * 不动 events 契约列。
 */
export const eventsChainMigration: Migration = {
  version: 16,
  name: 'MIG-04 events 哈希链（I-17；SEC-FC-04 哈希链腿；v16）',
  sql: [
    'CREATE TABLE events_chain (',
    '  seq INTEGER PRIMARY KEY AUTOINCREMENT,',
    '  event_id TEXT NOT NULL UNIQUE,',
    '  prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),',
    '  hash TEXT NOT NULL UNIQUE CHECK (length(hash) = 64),',
    '  created_at INTEGER NOT NULL',
    ');',
    'CREATE INDEX idx_events_chain_created ON events_chain (created_at);',
    'CREATE TRIGGER trg_events_chain_no_update BEFORE UPDATE ON events_chain BEGIN',
    "  SELECT RAISE(ABORT, 'events_chain is append-only');",
    'END;',
    'CREATE TRIGGER trg_events_chain_no_delete BEFORE DELETE ON events_chain BEGIN',
    "  SELECT RAISE(ABORT, 'events_chain is append-only');",
    'END;',
    'CREATE TRIGGER trg_events_chain_link BEFORE INSERT ON events_chain',
    `WHEN NEW.prev_hash <> COALESCE((SELECT hash FROM events_chain ORDER BY seq DESC LIMIT 1), '${GENESIS_HASH}')`,
    'BEGIN',
    "  SELECT RAISE(ABORT, 'events_chain link mismatch');",
    'END;',
    '',
  ].join('\n'),
}
