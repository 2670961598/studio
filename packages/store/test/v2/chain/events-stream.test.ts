/**
 * test/v2/chain/events-stream —— task-179：events 分批流式读面 `streamEvents`
 * （docs/quality/event-loop-stall-bound.md §3.1／§4）。
 *
 * 依据：docs/17-§2 相位 1（哨兵事件索引全量重建）／相位 4 尾（对账索引全量重建）——两处原先同步
 *   `queryEvents()` 物化整表，是 boot 期事件循环停顿源（15:11 第三次重部署 28.7s）。本面与 queryEvents
 *   升序**同集同序**，只把「一次物化」换成「分批交付＋批间让出」。本文件只钉「不改语义」与「让出/上界」契约。
 *
 * 覆盖：
 *   1. 同集同序：全量／过滤（company/issue/since/until 组合）／同 ts 多 id／ts 回填（链序≠(ts,id) 序）／空库
 *      ——交付序拉平后与 queryEvents(filter) 逐字段深等；
 *   2. 快照前缀：阶段 B 期间追加的事件不入本次交付；tipSeq=阶段 A 末快照链尾 seq；queryEventsAfterChainSeq(tipSeq)
 *      恰得追加事件（增量游标不漏不重）；v15 补链序库（链序≠rowid 序）同样不重不漏；
 *   3. 批界＝扫描行数：单批交付 ≤ 名义批量；键扫描批数与过滤选择性无关（零命中也照常让出；恒定时钟下等式、与时钟无关的下界）；
 *      yields＝注入让出点计数＝键扫描批数＋非空整行批数；每个让出点的外部回调先于下一批交付；**默认让出路径**（不注入）
 *      每个整行批前真实回到事件循环；
 *   4. 中止：已中止 → 零交付即抛 store/events:stream-aborted；批间中止 → 余下批次不再交付；visit 抛错原样上抛；
 *      三种收尾后连接级 TEMP 键表零残留；
 *   5. 批量钳位：clampEventStreamBatchRows；名义超限流式实际批 ≤ MAX；
 *   6. 慢批自适应（时钟注入）：起步名义/4；慢批减半至下限 200；连续 8 快批翻倍回到名义值。
 *
 * 变异口径（逐条转红后复原）：
 *   - 去掉批间 `await yieldControl()` → 用例 3 转红（让出计数/次序；外部回调不再先于下一批）；
 *     默认让出改成只走微任务（`await Promise.resolve()`）→ 用例 3「默认让出路径」转红（哨兵一次不触发）；
 *   - 钳位上限放大／名义批量改 100000 → 用例 3、5 转红（单批 > 名义）；
 *   - 交付改按链序（rowid）而非 (ts,id) → 用例 1「ts 回填／同 ts 多 id」转红；
 *   - tipSeq 改取阶段 B 结束时刻链尾（而非阶段 A 末快照）→ 用例 2 转红（追加事件被判已交付→增量漏）；
 *     tipSeq 改取前沿行的链 seq → 用例 2「v15 补链序」转红（偏小→增量段重复套用）；
 *   - 去掉 finally 键表清理 → 用例 4 转红（TEMP 表残留）；去掉批间中止检查 → 用例 4 转红（余批照常交付）；
 *   - 自适应去掉起步/减半/翻倍任一 → 用例 6 转红（批长序列不符）。
 *
 * 隔离：临时目录真文件库；不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { EventRecord } from '@studio-next/contract'
import {
  backfillEventsChain,
  clampEventStreamBatchRows,
  EVENT_STREAM_ADAPTIVE_FLOOR_ROWS,
  EVENT_STREAM_BATCH_ROWS,
  EVENT_STREAM_KEY_BATCH_ROWS,
  EVENT_STREAM_MAX_BATCH_ROWS,
  EVENT_STREAM_MIN_BATCH_ROWS,
  EVENT_STREAM_START_DIVISOR,
  openLedger,
  type Ledger,
} from '../../../src/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempLedger(tag: string): Ledger {
  const dir = mkdtempSync(path.join(tmpdir(), `events-stream-${tag}-`))
  dirs.push(dir)
  return openLedger(path.join(dir, 'l.sqlite'))
}

const BASE_TS = 1_700_000_000_000

function record(n: number, over: Partial<EventRecord> = {}): EventRecord {
  return {
    id: `01J${String(n).padStart(23, '0')}`,
    ts: BASE_TS + n,
    company: 'demo',
    issue: `T-${n % 500}`,
    event: n % 7 === 0 ? 'GATE_PASS' : 'DISPATCH',
    actor: 'daemon',
    attempt: 1,
    level: 1,
    dept: 'departments/工程部',
    tokens: { input: 0 },
    note: `k=${n}`,
    ...over,
  }
}

/**
 * 快速造链：单事务批量插 events 行 → backfillEventsChain 补链（单事务）。入参序即 rowid 序；
 * ts 单调时链序＝rowid 序（与 appendEvent 逐行入账同构）。
 */
function seedBulk(ledger: Ledger, records: readonly EventRecord[]): void {
  const insert = ledger.db.prepare(
    'INSERT INTO events (id, ts, company, issue, event, actor, attempt, level, dept, tokens, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  ledger.db.exec('BEGIN')
  try {
    for (const rec of records) {
      insert.run(rec.id, rec.ts, rec.company, rec.issue, rec.event, rec.actor, rec.attempt, rec.level, rec.dept, JSON.stringify(rec.tokens), rec.note ?? null)
    }
  } finally {
    ledger.db.exec('COMMIT')
  }
  backfillEventsChain(ledger.db)
}

function tempKeyTables(ledger: Ledger): number {
  const row = ledger.db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_temp_master WHERE type = 'table' AND name LIKE 'studio_event_stream_keys_%'")
    .get() as { n?: number | bigint }
  return Number(row?.n ?? 0)
}

const ids = (events: readonly EventRecord[]): string[] => events.map((e) => e.id)

async function collect(
  ledger: Ledger,
  filter: Parameters<Ledger['streamEvents']>[0],
  opts?: Parameters<Ledger['streamEvents']>[2],
): Promise<{ events: EventRecord[]; sizes: number[]; result: Awaited<ReturnType<Ledger['streamEvents']>> }> {
  const events: EventRecord[] = []
  const sizes: number[] = []
  const result = await ledger.streamEvents(filter, (batch) => {
    sizes.push(batch.length)
    events.push(...batch)
  }, opts)
  return { events, sizes, result }
}

describe('streamEvents：与 queryEvents 同集同序（升序 (ts,id)）', () => {
  it('全量：逐字段深等；交付批均非空且 ≤ 名义批量', async () => {
    const ledger = tempLedger('full')
    seedBulk(ledger, Array.from({ length: 6_000 }, (_, i) => record(i + 1)))
    const { events, sizes, result } = await collect(ledger, {})
    expect(events).toEqual(ledger.queryEvents())
    expect(result.count).toBe(6_000)
    expect(result.tipSeq).toBe(ledger.eventsChainTipSeq())
    expect(result.last).toEqual(events[events.length - 1])
    expect(sizes.length).toBeGreaterThan(1)
    for (const size of sizes) {
      expect(size).toBeGreaterThan(0)
      expect(size).toBeLessThanOrEqual(EVENT_STREAM_BATCH_ROWS)
    }
    expect(tempKeyTables(ledger)).toBe(0)
  })

  it('过滤组合（company/issue/since/until）与 queryEvents 同源', async () => {
    const ledger = tempLedger('filter')
    seedBulk(ledger, Array.from({ length: 3_000 }, (_, i) => record(i + 1, i % 9 === 0 ? { company: 'other' } : {})))
    const filters = [
      { company: 'other' },
      { issue: 'T-3' },
      { since: BASE_TS + 1_000, until: BASE_TS + 1_050 },
      { company: 'demo', since: BASE_TS + 2_900 },
      { company: 'demo', issue: 'T-7', until: BASE_TS + 2_500 },
    ] as const
    for (const filter of filters) {
      const { events, result } = await collect(ledger, filter)
      expect(events).toEqual(ledger.queryEvents(filter))
      expect(result.count).toBe(events.length)
      expect(result.last).toEqual(events[events.length - 1])
    }
  })

  it('同 ts 多 id：按 id 升序交付（非 rowid 序）', async () => {
    const ledger = tempLedger('samets')
    const ts = BASE_TS + 5
    // rowid 序 B, C, A；(ts,id) 升序 A, B, C
    seedBulk(ledger, [record(2, { id: `${'0'.repeat(25)}B`, ts }), record(3, { id: `${'0'.repeat(25)}C`, ts }), record(1, { id: `${'0'.repeat(25)}A`, ts })])
    const { events } = await collect(ledger, {})
    expect(ids(events)).toEqual([`${'0'.repeat(25)}A`, `${'0'.repeat(25)}B`, `${'0'.repeat(25)}C`])
    expect(events).toEqual(ledger.queryEvents())
  })

  it('ts 回填：链序≠(ts,id) 序时交付仍按 (ts,id) 升序（顺序敏感累积器等价的前提）', async () => {
    const ledger = tempLedger('backfill')
    // rowid 序：ts=300, 100, 200, 100（同 ts 两 id）；(ts,id) 序：100/A, 100/D, 200, 300
    const a = record(1, { id: `${'0'.repeat(25)}A`, ts: BASE_TS + 100 })
    const d = record(4, { id: `${'0'.repeat(25)}D`, ts: BASE_TS + 100 })
    const b = record(2, { id: `${'0'.repeat(25)}B`, ts: BASE_TS + 300 })
    const c = record(3, { id: `${'0'.repeat(25)}C`, ts: BASE_TS + 200 })
    seedBulk(ledger, [b, a, c, d])
    const { events } = await collect(ledger, {})
    expect(ids(events)).toEqual([a.id, d.id, c.id, b.id])
    expect(events).toEqual(ledger.queryEvents())
  })

  it('空库：零交付零让出，tipSeq=0（空链）', async () => {
    const ledger = tempLedger('empty')
    const { events, sizes, result } = await collect(ledger, {})
    expect(events).toEqual([])
    expect(sizes).toEqual([])
    expect(result).toEqual({ count: 0, tipSeq: 0, last: undefined, yields: 0 })
    expect(result.tipSeq).toBe(ledger.eventsChainTipSeq())
  })
})

describe('streamEvents：快照前缀与增量游标', () => {
  it('阶段 B 期间追加的事件不入本次交付；tipSeq=前沿链尾；增量读取恰得追加事件（不漏不重）', async () => {
    const ledger = tempLedger('prefix')
    seedBulk(ledger, Array.from({ length: 2_500 }, (_, i) => record(i + 1)))
    const appended = record(9_001, { issue: 'T-late' })
    let visited = false
    let appendedOnce = false
    const events: EventRecord[] = []
    const result = await ledger.streamEvents({}, (batch) => {
      visited = true
      events.push(...batch)
    }, {
      yieldControl: async () => {
        if (visited && !appendedOnce) {
          appendedOnce = true // 首批交付后的让出点：模拟批间并发写入者（daemon 追加）
          ledger.appendEvent(appended)
        }
      },
    })
    expect(appendedOnce).toBe(true)
    expect(events).toHaveLength(2_500)
    expect(ids(events)).not.toContain(appended.id)
    expect(result.count).toBe(2_500)
    expect(result.tipSeq).toBe(2_500)
    const after = ledger.queryEventsAfterChainSeq(result.tipSeq)
    expect(after.map((row) => row.event.id)).toEqual([appended.id])
    expect(after[0]?.seq).toBe(2_501)
    // 再次流式：追加事件已入集，tipSeq 追平链尾
    const again = await collect(ledger, {})
    expect(again.events).toEqual(ledger.queryEvents())
    expect(again.result.count).toBe(2_501)
    expect(again.result.tipSeq).toBe(ledger.eventsChainTipSeq())
  })

  it('v15 补链序库（链序=(ts,id) 序 ≠ rowid 序）：tipSeq=链尾，增量段零重复（不重复套用已交付事件）', async () => {
    const ledger = tempLedger('backfilled-chain')
    // rowid 序 ts=100, 300, 200 → 补链后 seq：100→1, 200→2, 300→3；rowid 前沿行（ts=200）的 seq=2 < 链尾 3
    seedBulk(ledger, [
      record(1, { id: `${'0'.repeat(25)}A`, ts: BASE_TS + 100 }),
      record(2, { id: `${'0'.repeat(25)}B`, ts: BASE_TS + 300 }),
      record(3, { id: `${'0'.repeat(25)}C`, ts: BASE_TS + 200 }),
    ])
    const { events, result } = await collect(ledger, {})
    expect(ids(events)).toEqual([`${'0'.repeat(25)}A`, `${'0'.repeat(25)}C`, `${'0'.repeat(25)}B`])
    expect(result.tipSeq).toBe(3)
    expect(ledger.queryEventsAfterChainSeq(result.tipSeq)).toEqual([])
    expect(ledger.queryEvents({ order: 'desc' })[0]).toEqual(events[events.length - 1])
  })

  it('零命中过滤：count=0、last=undefined，tipSeq 仍为链尾（过滤零匹配≠链覆盖破损）', async () => {
    const ledger = tempLedger('nomatch')
    seedBulk(ledger, Array.from({ length: 1_000 }, (_, i) => record(i + 1)))
    const { events, result } = await collect(ledger, { company: 'nobody' })
    expect(events).toEqual([])
    expect(result.count).toBe(0)
    expect(result.last).toBeUndefined()
    expect(result.tipSeq).toBe(ledger.eventsChainTipSeq())
    expect(result.yields).toBeGreaterThan(0)
  })
})

describe('streamEvents：批界＝扫描行数，批间让出', () => {
  it('yields＝注入让出点计数＝键扫描批数＋非空整行批数；每个让出点的外部回调先于下一批交付', async () => {
    const ledger = tempLedger('yield')
    seedBulk(ledger, Array.from({ length: 6_000 }, (_, i) => record(i + 1)))
    const trace: string[] = []
    const events: EventRecord[] = []
    let yields = 0
    const result = await ledger.streamEvents({}, (batch) => {
      events.push(...batch)
      trace.push('v')
    }, {
      yieldControl: async () => {
        yields += 1
        trace.push('y')
      },
    })
    expect(result.yields).toBe(yields)
    // 键扫描批数下界（名义键批量）＋至少一个整行批
    expect(yields).toBeGreaterThanOrEqual(Math.ceil(6_000 / EVENT_STREAM_KEY_BATCH_ROWS) + 1)
    // 首批交付前必有键扫描让出；其后每个交付之后紧跟让出，再进下一批
    expect(trace[0]).toBe('y')
    for (let i = 1; i < trace.length; i++) expect(`${trace[i - 1]}${trace[i]}`).not.toBe('vv')
    expect(trace[trace.length - 1]).toBe('y')
    expect(events).toHaveLength(6_000)
  })

  it('键扫描批数与过滤选择性无关：零命中让出数＝全量让出数－全量整行批数', async () => {
    const ledger = tempLedger('selectivity')
    seedBulk(ledger, Array.from({ length: 6_000 }, (_, i) => record(i + 1, i % 9 === 0 ? { company: 'other' } : {})))
    // 确定性时钟（task-179 返工）：键扫描批量按墙钟自适应（慢批减半/连快翻倍），三次流式各走真实时钟时键扫描批数会随负载
    // 浮动（负载下抖红 expected 10 to be 12）——等式「批数与选择性无关」只在同一时钟下成立，故注入恒定时钟
    const steady = { now: () => 0 }
    const full = await collect(ledger, {}, steady)
    const nomatch = await collect(ledger, { company: 'nobody' }, steady)
    const few = await collect(ledger, { company: 'other' }, steady)
    expect(nomatch.result.yields).toBe(full.result.yields - full.sizes.length)
    // 性质（与时钟无关）：键扫描批数 ≥ 行数/名义键批量（上限名义批量），零命中也照常让出
    expect(nomatch.result.yields).toBeGreaterThanOrEqual(Math.ceil(6_000 / EVENT_STREAM_KEY_BATCH_ROWS))
    // 低选择率（≈11%）：整行批仍 ≤ 名义批量、交付数正确
    expect(few.result.count).toBe(ledger.queryEvents({ company: 'other' }).length)
    for (const size of few.sizes) expect(size).toBeLessThanOrEqual(EVENT_STREAM_BATCH_ROWS)
    expect(few.events).toEqual(ledger.queryEvents({ company: 'other' }))
  })

  it('默认让出路径：不注入 yieldControl 时每个整行批交付前都真实回到过事件循环（setImmediate），非只走微任务', async () => {
    const ledger = tempLedger('default-yield')
    seedBulk(ledger, Array.from({ length: 6_000 }, (_, i) => record(i + 1)))
    // 哨兵：上一交付点前埋 setImmediate；下一次交付进入时哨兵已触发＝其间循环真的转过一轮（宏任务）。同一段同步工作里哨兵
    // 先于让出的 setImmediate 入队（FIFO），故与负载无关；只走微任务的空让出（await Promise.resolve()）不给哨兵机会 → 0 次
    let sentinelFired = false
    const arm = (): void => {
      sentinelFired = false
      setImmediate(() => {
        sentinelFired = true
      })
    }
    let turnsBeforeDelivery = 0
    let deliveries = 0
    arm() // 首批交付前只有键扫描让出
    const result = await ledger.streamEvents({}, () => {
      if (sentinelFired) turnsBeforeDelivery += 1
      deliveries += 1
      arm()
    })
    expect(deliveries).toBeGreaterThan(1)
    expect(turnsBeforeDelivery).toBe(deliveries)
    // 末批之后那次让出（再查一次空批才收尾）同样回到过事件循环
    expect(sentinelFired).toBe(true)
    expect(result.count).toBe(6_000)
    expect(result.yields).toBeGreaterThan(deliveries)
  })

  it('名义批量超限：钳到 MAX，实际单批 ≤ MAX', async () => {
    const ledger = tempLedger('oversize')
    seedBulk(ledger, Array.from({ length: 12_000 }, (_, i) => record(i + 1)))
    const { sizes, result } = await collect(ledger, {}, { batchRows: 1_000_000 })
    expect(result.count).toBe(12_000)
    for (const size of sizes) expect(size).toBeLessThanOrEqual(EVENT_STREAM_MAX_BATCH_ROWS)
    // 小批量名义：每批恰为名义（整除时末批亦满）
    const small = await collect(ledger, {}, { batchRows: 100 })
    expect(small.sizes).toHaveLength(120)
    expect(small.sizes.every((size) => size === 100)).toBe(true)
  })
})

describe('streamEvents：中止与异常收尾', () => {
  it('已中止信号：零交付即抛 stream-aborted（未完成，不是结论）；键表零残留', async () => {
    const ledger = tempLedger('abort-pre')
    seedBulk(ledger, Array.from({ length: 2_000 }, (_, i) => record(i + 1)))
    const controller = new AbortController()
    controller.abort()
    const visits: number[] = []
    await expect(
      ledger.streamEvents({}, (batch) => visits.push(batch.length), { signal: controller.signal }),
    ).rejects.toMatchObject({ category: 'CONFIG_INVALID', subcause: 'store/events:stream-aborted' })
    expect(visits).toEqual([])
    expect(tempKeyTables(ledger)).toBe(0)
  })

  it('批间中止：余下批次不再交付；reject stream-aborted；键表零残留', async () => {
    const ledger = tempLedger('abort-mid')
    seedBulk(ledger, Array.from({ length: 6_000 }, (_, i) => record(i + 1)))
    const controller = new AbortController()
    const visits: number[] = []
    await expect(
      ledger.streamEvents({}, (batch) => {
        visits.push(batch.length)
        if (visits.length === 2) controller.abort()
      }, { signal: controller.signal }),
    ).rejects.toMatchObject({ category: 'CONFIG_INVALID', subcause: 'store/events:stream-aborted' })
    expect(visits).toHaveLength(2)
    expect(visits.reduce((a, b) => a + b, 0)).toBeLessThan(6_000)
    expect(tempKeyTables(ledger)).toBe(0)
    // 中止不是结论：同一库再流式完整成功
    const again = await collect(ledger, {})
    expect(again.result.count).toBe(6_000)
  })

  it('visit 抛错：原样上抛（不吞、不改判），键表零残留', async () => {
    const ledger = tempLedger('visit-throw')
    seedBulk(ledger, Array.from({ length: 2_000 }, (_, i) => record(i + 1)))
    const boom = new Error('accumulator-down')
    await expect(
      ledger.streamEvents({}, () => {
        throw boom
      }),
    ).rejects.toBe(boom)
    expect(tempKeyTables(ledger)).toBe(0)
  })
})

describe('streamEvents：批量钳位与慢批自适应', () => {
  it('clampEventStreamBatchRows：缺省/非法→名义；夹在 [MIN, MAX]', () => {
    expect(clampEventStreamBatchRows(undefined)).toBe(EVENT_STREAM_BATCH_ROWS)
    expect(clampEventStreamBatchRows(1_000_000)).toBe(EVENT_STREAM_MAX_BATCH_ROWS)
    expect(clampEventStreamBatchRows(Number.NaN)).toBe(EVENT_STREAM_BATCH_ROWS)
    expect(clampEventStreamBatchRows(1.5)).toBe(EVENT_STREAM_BATCH_ROWS)
    expect(clampEventStreamBatchRows(0)).toBe(EVENT_STREAM_MIN_BATCH_ROWS)
    expect(clampEventStreamBatchRows(-5)).toBe(EVENT_STREAM_MIN_BATCH_ROWS)
    expect(clampEventStreamBatchRows(333)).toBe(333)
  })

  it('时钟注入：起步名义/4 → 慢批减半至下限 → 连续 8 快批翻倍回到名义值', async () => {
    const ledger = tempLedger('adaptive')
    expect(EVENT_STREAM_BATCH_ROWS / EVENT_STREAM_START_DIVISOR).toBe(250)
    expect(EVENT_STREAM_ADAPTIVE_FLOOR_ROWS).toBe(200)
    seedBulk(ledger, Array.from({ length: 6_000 }, (_, i) => record(i + 1)))
    let clock = 0
    let step = 0 // 每次 now() 前进的毫秒数：一次批 = startedAt 一次 + observe 一次 → elapsed=step
    const sizes: number[] = []
    const result = await ledger.streamEvents({}, (batch) => {
      sizes.push(batch.length)
      step = sizes.length <= 3 ? 60 : 0 // 前三批慢（>50ms），其后快（<10ms）；键扫描阶段全程快
    }, { now: () => (clock += step) })
    expect(result.count).toBe(6_000)
    expect(sizes).toEqual([
      250, 200, 200, // 起步 250；三连慢 → 125 钳到下限 200
      ...Array<number>(8).fill(200), // 8 连快 → 翻倍 400
      ...Array<number>(8).fill(400), // 8 连快 → 翻倍 800
      550, // 余数
    ])
  })
})
