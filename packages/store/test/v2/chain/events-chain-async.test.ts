/**
 * test/v2/chain/events-chain-async —— task-175：events 哈希链全量校验分批异步版（verifyEventsChainAsync）、
 * 同步版内部分批（峰值内存有界）、检查点 seq 口径（真实链尾 seq；AUTOINCREMENT 空洞容忍）。
 *
 * 依据：docs/17-§2（liveness 探针：全量校验不得压事件循环）、docs/quality/writer-fencing.md §8
 *   （健康检查全量校验移出事件循环）；判据不变面 docs/v2/15 §一 SEC-FC-04、docs/v2/01 §三 I-17
 *   （链断/内容不符/链行悬空/未覆盖事件 fail-closed）——本文件只钉「分批不改判据」与「让出/中止」契约。
 *
 * 覆盖：
 *   1. 异步报告 ≡ 同步报告（默认批量 ≥2 个前向批；空链零让出）；
 *   2. 批间让出：让出次数=前向批数＋反向核对区间数（步长=批×4）；每个让出点排入的外部回调先于下一批执行；
 *   3. 批间中止：signal 中止 → verify-aborted（未完成，不是链结论），余下批次不再执行；
 *   4. 并发边界：校验期间追加的事件不入本次报告，随后的 delta 自洽并追平全量；
 *   5. 覆盖缺口（尾部链行被删）：计数前置判据 uncovered-events，同步/异步同文案，异步零让出即判；
 *   6. seq 空洞：报告 seq=MAX(seq)；以真实 seq 为锚的 delta 自洽；旧式 seq=行数 检查点判失效；
 *   7. 校验期间写入（task-182 阻断返工）：独立只读连接上校验，读连接**每对相邻语句之间**都落一笔写者提交
 *      （事件行＋链行同事务）——不假判负 uncovered-events；报告＝普查快照，作检查点与写后库自洽。
 *
 * 变异口径（逐条转红后复原）：
 *   - verifyEventsChainAsync 改回一次性 `.all()` → 用例 2 转红（让出次数/次序）；
 *   - 去掉批间中止检查 → 用例 3 转红；循环上界改用 COUNT(*) → 用例 6 的空洞行漏验；
 *   - 反向核对去掉逐区间让出（并成一次扫）→ 用例 2 转红（让出次数少 4）；
 *   - delta 改回 `events===seq` 判据 → 用例 6 转红；
 *   - 序言普查拆回两条独立 COUNT（各自快照）→ 用例 7 转红（uncovered-events 假判负）。
 *
 * 诚实边界：逐区间反向核对（计数相等但某事件无链行）在 events_chain 内联 UNIQUE(event_id) 完好时不可达
 *   ——计数相等＋前向链校验通过 ⟹ 链行↔事件一一对应；它只是 schema 篡改兜底，不伪造命中。
 *
 * 隔离：临时目录真文件库；不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openSqliteReadonly } from '../../../src/driver.ts'
import {
  CHAIN_VERIFY_BATCH_ROWS,
  GENESIS_HASH,
  openLedger,
  verifyEventsChain,
  verifyEventsChainAsync,
  verifyEventsChainDelta,
  type Ledger,
} from '../../../src/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempLedger(tag: string): Ledger {
  const dir = mkdtempSync(path.join(tmpdir(), `events-chain-async-${tag}-`))
  dirs.push(dir)
  return openLedger(path.join(dir, 'ledger.sqlite'))
}

let n = 0
function append(ledger: Ledger, event = 'HEARTBEAT'): string {
  n += 1
  const id = `01J${String(n).padStart(23, '0')}`
  const r = ledger.appendEvent({ id, ts: 1_700_000_000_000 + n, company: 'demo', issue: 'T-175', event, actor: 'daemon', attempt: 1, level: 1, dept: 'departments/工程部', tokens: { input: 0 } })
  expect(r.appended).toBe(true)
  return id
}

function caught(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

async function caughtAsync(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => undefined,
    (err: unknown) => err,
  )
}

/** fail-closed 机械形状：CONFIG_INVALID + 链 subcause（+ 可选 detail） */
function expectChainError(err: unknown, subcause: string, detail?: RegExp): void {
  expect(err, `期望抛 ${subcause}`).toBeInstanceOf(Error)
  expect(err).toMatchObject({ category: 'CONFIG_INVALID', subcause })
  if (detail !== undefined) expect(String((err as Error).message)).toMatch(detail)
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * 「写者穿插」代理：包住独立只读连接，每条读语句（get/all）执行完**立刻**经写者连接提交一笔追加——把
 * 「一笔提交落在两条 COUNT 之间」的最坏位置确定性地摆到读连接的每一对相邻语句之间（真实竞态是概率命中，
 * 这里等价于处处命中；写者语句走写者连接，不经代理，无递归）。
 */
function withWriterInterleaved(reader: DatabaseSync, write: () => void): DatabaseSync {
  const wrap = (stmt: StatementSync): StatementSync =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === 'get') return (...args: unknown[]) => { const r = target.get(...(args as [])); write(); return r }
        if (prop === 'all') return (...args: unknown[]) => { const r = target.all(...(args as [])); write(); return r }
        const v = Reflect.get(target, prop) as unknown
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
      },
    })
  return new Proxy(reader, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql))
      const v = Reflect.get(target, prop) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  }) as DatabaseSync
}

describe('verifyEventsChainAsync ≡ verifyEventsChain（判据单源；task-175）', () => {
  const ROWS = CHAIN_VERIFY_BATCH_ROWS + 205 // 默认批量下 ≥2 个前向批
  let ledger: Ledger
  beforeAll(() => {
    ledger = tempLedger('main')
    for (let i = 0; i < ROWS; i += 1) append(ledger, i % 3 === 0 ? 'LLM' : 'HEARTBEAT')
  })
  afterAll(() => {
    ledger.close()
  })

  it(`默认批量（每批 ${String(CHAIN_VERIFY_BATCH_ROWS)} 行）：异步报告与同步报告逐字段相等，seq=链尾 seq`, async () => {
    const syncReport = verifyEventsChain(ledger.db)
    const asyncReport = await verifyEventsChainAsync(ledger.db)
    expect(asyncReport).toEqual(syncReport)
    expect(asyncReport.events).toBe(ROWS)
    expect(asyncReport.seq).toBe(ROWS)
    expect(asyncReport.tip).toMatch(/^[0-9a-f]{64}$/)
  })

  it('空链：报告 {events:0, tip:GENESIS, seq:0}；零让出即 resolve', async () => {
    const empty = tempLedger('empty')
    let yields = 0
    try {
      const report = await verifyEventsChainAsync(empty.db, { yieldControl: async () => { yields += 1 } })
      expect(report).toEqual({ events: 0, tip: GENESIS_HASH, seq: 0 })
      expect(yields).toBe(0)
    } finally {
      empty.close()
    }
  })

  it('小批量注入：让出次数=前向批数＋反向核对步数；每个让出点排入的外部回调先于下一批执行', async () => {
    const order: string[] = []
    const batchRows = 100
    const forwardBatches = Math.ceil(ROWS / batchRows)
    const reverseSteps = Math.ceil(ROWS / (batchRows * 4)) // 反向核对步长=批×4：1205 行 → 4 个区间
    const yieldControl = async (): Promise<void> => {
      setImmediate(() => {
        order.push('external')
      })
      await nextTurn()
      order.push('boundary')
    }
    const report = await verifyEventsChainAsync(ledger.db, { batchRows, yieldControl })
    expect(report).toEqual(verifyEventsChain(ledger.db))
    expect(order.filter((x) => x === 'boundary')).toHaveLength(forwardBatches + reverseSteps)
    expect(order).toHaveLength((forwardBatches + reverseSteps) * 2)
    for (let i = 0; i < order.length; i += 2) expect(order.slice(i, i + 2)).toEqual(['external', 'boundary'])
  })

  it('批间中止：signal 中止 → verify-aborted（未完成，不是链结论），余下批次不再执行', async () => {
    const controller = new AbortController()
    let yields = 0
    const pending = verifyEventsChainAsync(ledger.db, {
      batchRows: 100,
      signal: controller.signal,
      yieldControl: async () => {
        yields += 1
        if (yields === 2) controller.abort()
        await nextTurn()
      },
    })
    expectChainError(await caughtAsync(pending), 'store/events-chain:verify-aborted')
    expect(yields).toBe(2)
    // 开始前已中止：首批让出后即抛，零行校验
    const aborted = new AbortController()
    aborted.abort()
    expectChainError(await caughtAsync(verifyEventsChainAsync(ledger.db, { signal: aborted.signal })), 'store/events-chain:verify-aborted')
    // 中止不是链结论：同一库随后正常校验通过
    expect(await verifyEventsChainAsync(ledger.db, { batchRows: 500 })).toEqual(verifyEventsChain(ledger.db))
  })

  it('batchRows 非法值钳到 1（不除零/不空转）；CHAIN_VERIFY_BATCH_ROWS=1000', async () => {
    expect(CHAIN_VERIFY_BATCH_ROWS).toBe(1000)
    const report = await verifyEventsChainAsync(ledger.db, { batchRows: 0 })
    expect(report).toEqual(verifyEventsChain(ledger.db))
  })

  it('覆盖缺口（尾部链行被删，文件级篡改）：计数前置判据 uncovered-events，同步/异步同文案；异步零让出即判', async () => {
    const tampered = tempLedger('uncovered')
    try {
      for (let i = 0; i < 6; i += 1) append(tampered)
      // 摘 append-only 触发器删掉尾部链行 → events=6 / events_chain=5
      tampered.db.exec('DROP TRIGGER trg_events_chain_no_delete')
      tampered.db.prepare('DELETE FROM events_chain WHERE seq = ?').run(6)
      const syncErr = caught(() => verifyEventsChain(tampered.db))
      expectChainError(syncErr, 'store/events-chain:uncovered-events', /events=6 行 \/ events_chain=5 行/)
      let yields = 0
      const asyncErr = await caughtAsync(
        verifyEventsChainAsync(tampered.db, {
          batchRows: 1,
          yieldControl: async () => {
            yields += 1
          },
        }),
      )
      expectChainError(asyncErr, 'store/events-chain:uncovered-events', /events=6 行 \/ events_chain=5 行/)
      expect(String((asyncErr as Error).message)).toBe(String((syncErr as Error).message))
      expect(yields).toBe(0)
    } finally {
      tampered.close()
    }
  })

  it('并发边界：校验期间追加的事件不入本次报告（events/seq 取开始时快照）；随后 delta 自洽并追平全量', async () => {
    const concurrent = tempLedger('concurrent')
    try {
      for (let i = 0; i < 3; i += 1) append(concurrent)
      const before = verifyEventsChain(concurrent.db)
      let appended = false
      const report = await verifyEventsChainAsync(concurrent.db, {
        batchRows: 1,
        yieldControl: async () => {
          if (!appended) {
            appended = true
            append(concurrent, 'LLM')
          }
          await nextTurn()
        },
      })
      expect(appended).toBe(true)
      expect(report).toEqual(before)
      const delta = verifyEventsChainDelta(concurrent.db, report)
      expect(delta).toEqual(verifyEventsChain(concurrent.db))
      expect(delta).toMatchObject({ events: 4, seq: 4 })
    } finally {
      concurrent.close()
    }
  })

  it('seq 空洞（真实链尾 seq ≠ 行数）：报告 seq=MAX(seq)；真实 seq 为锚的 delta 自洽；旧式 seq=行数 检查点判失效', async () => {
    const holey = tempLedger('seq-hole')
    try {
      for (let i = 0; i < 3; i += 1) append(holey)
      // 模拟修复遗留的 seq 空洞：摘 update 触发器把 seq=3 改成 13（链行内容不变），自增序列同步抬高
      holey.db.exec('DROP TRIGGER trg_events_chain_no_update')
      holey.db.prepare('UPDATE events_chain SET seq = seq + 10 WHERE seq = 3').run()
      holey.db.prepare("UPDATE sqlite_sequence SET seq = 13 WHERE name = 'events_chain'").run()
      const full = verifyEventsChain(holey.db)
      expect(full).toMatchObject({ events: 3, seq: 13 })
      expect(await verifyEventsChainAsync(holey.db)).toEqual(full)
      expect(verifyEventsChainDelta(holey.db, full)).toEqual(full) // 零增量自洽
      append(holey, 'LLM') // seq=14
      const after = verifyEventsChainDelta(holey.db, full)
      expect(after).toEqual(verifyEventsChain(holey.db))
      expect(after).toMatchObject({ events: 4, seq: 14 })
      // 旧式检查点（seq=行数=3）：锚行已不存在 → checkpoint-invalid（回退全量写回真实 seq 即自愈）
      expectChainError(caught(() => verifyEventsChainDelta(holey.db, { seq: 3, tip: full.tip, events: 3 })), 'store/events-chain:checkpoint-invalid')
      // 计数不变量仍是自洽判据：events 虚报 → 失效
      expectChainError(caught(() => verifyEventsChainDelta(holey.db, { seq: 13, tip: full.tip, events: 2 })), 'store/events-chain:checkpoint-invalid')
    } finally {
      holey.close()
    }
  })

  it('校验期间写入（独立只读连接；task-182 阻断返工）：读连接每对相邻语句之间都落一笔写者提交，不假判负 uncovered-events；报告＝普查快照、作检查点与写后库自洽', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'events-chain-async-raced-'))
    dirs.push(dir)
    const dbPath = path.join(dir, 'ledger.sqlite')
    const raced = openLedger(dbPath)
    const reader = openSqliteReadonly(dbPath) // 同 worker：独立只读连接，自动提交模式每条语句各取快照
    try {
      for (let i = 0; i < 5; i += 1) append(raced)
      const before = verifyEventsChain(raced.db)
      let writes = 0
      const report = await verifyEventsChainAsync(withWriterInterleaved(reader, () => { append(raced, 'LLM'); writes += 1 }), { batchRows: 1 })
      // 穿插确已发生：普查 1 条＋前向 5 批＋反向核对 ≥2 区间，每条语句后一笔追加
      expect(writes).toBeGreaterThanOrEqual(8)
      expect(report).toEqual(before) // 校验期间追加不入本次范围（报告＝普查快照）
      expect(verifyEventsChain(raced.db)).toMatchObject({ events: before.events + writes, seq: before.seq + writes })
      // 报告即合法检查点：写后库上 delta 自洽并追平全量（seq>lastSeq 的新行全部归 delta）
      expect(verifyEventsChainDelta(raced.db, report)).toEqual(verifyEventsChain(raced.db))
    } finally {
      reader.close()
      raced.close()
    }
  })
})
