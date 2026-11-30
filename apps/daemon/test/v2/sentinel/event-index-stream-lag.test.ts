/**
 * test/v2/sentinel/event-index-stream-lag —— task-179：大链异步校验期间最大 loop-lag 上界
 * （docs/quality/event-loop-stall-bound.md §2 判据、§4 测试口径）。
 *
 * 背景：15:11 第三次重部署 boot 期 28.7s 事件循环停顿的阻塞源不是异步链校验（task-175 分批版内部最大同步段
 *   实测 40ms），而是两处**同步全表物化** `queryEvents()`：相位 1 `rebuildEventIndex`（boot）与相位 4 尾
 *   `harvest-recon-index fullRebuild`（首拍）；异步链校验只是被饿死的受害者（boot-reverify=timed-out）。
 *   修复＝两处冷重建改走 store `streamEvents`（(ts,id) 升序分批交付、批间让出）。本文件钉两件事：
 *     1. 上界：链异步校验＋两处冷重建并发期间，最大同步段 ≤ 100ms 目标（注入计时模型），
 *        且真实时钟最大 loop 间隙 < 同步全表参照的 1/3、< 500ms 硬线；
 *     2. 不改语义：流式重建 ≡ 同步参照（buildEventIndex(queryEvents) / reconIndexFromEvents(queryEvents)）
 *        逐字段；游标只在重建完成后落盘；重建期间追加的事件在 await 返回前追平。
 *
 * 合成链：约 2.9 万行、5 千单，含 company 过滤行、同 ts 多 id、ts 回填（链序≠rowid 序≠(ts,id) 序三者并存）、
 *   PATROL/GATE_PASS/recon-key/DISPATCH/STALL/ESCALATE/APPROVE/CLOSE 全形态；单事务批量插入后
 *   backfillEventsChain 补链（appendEvent 逐行 0.39ms/行，2.9 万行要 11s——批量造链不改链式）。
 *
 * 变异口径（逐条转红后复原）：
 *   ① 去掉 streamEvents 批间让出 → 用例 1 转红（注入计时段＝全表；真实间隙≈同步全表）；
 *   ② 名义批量放大／钳位上限放大 → 用例 1 转红（单批 > 名义；注入计时段超 100ms）；
 *   ③ 冷重建改回同步 queryEvents 物化 → 用例 1 转红（真实间隙 ≥ 同步参照，≥ 1/3）；
 *   ④ 游标不写／提前写 → 用例 1 转红（本路重建中的让出点读到游标；重建完成后游标缺失）／用例 3 转红
 *      （对账游标提交前落盘／提交后缺失）；
 *   ⑤ 扫描段默认让出改成只走微任务（`await Promise.resolve()`）→ 扫描段用例红（不注入 yieldControl 的默认路径：片界回环 0 次）。
 *
 * 隔离：临时目录真文件库；不碰真实台账。真实时钟旁证取相对口径（< 同步参照 1/3），与机器负载无关；500ms 绝对线是设计文档硬线（不放宽）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { EventRecord } from '@studio-next/contract'
import {
  backfillEventsChain,
  EVENT_STREAM_BATCH_ROWS,
  EVENT_STREAM_KEY_BATCH_ROWS,
  openLedger,
  verifyEventsChainAsync,
  type Ledger,
} from '@studio-next/store'
import { buildEventIndex } from '../../../src/engine/sentinel/events-index.ts'
import { eventIndexOf } from '../../../src/engine/tick/collect.ts'
import {
  commitReconIndex,
  HARVEST_RECON_CURSOR_KEY,
  invalidateReconIndex,
  reconIndexFromEvents,
  reconIndexOf,
  type ReconIndex,
  warmReconIndex,
} from '../../../src/engine/jobs/harvest-recon-index.ts'
import { type HarvestReconResult, runHarvestRecon } from '../../../src/engine/jobs/harvest-recon.ts'

const COMPANY = 'demo'
const BASE_TS = 1_700_000_000_000
const TICKETS = 5_000
const SENTINEL_CURSOR_KEY = 'sentinel.eventIndex.cursor'
/** 判据（设计文档 §2）：目标 100ms；硬线 500ms */
const TARGET_MS = 100
const HARD_MS = 500
/** 注入计时模型单行费用上界：整行批（rowToEvent＋累积器）实测 ≈5–10µs/行，键扫描批 ≈1µs/行——各取 ≥5× 余量 */
const ROW_COST_MS = 0.05
const KEY_COST_MS = 0.005

interface Row {
  id: string
  ts: number
  company: string
  issue: string
  event: EventRecord['event']
  note: string | undefined
}

function synthRows(): Row[] {
  const rows: Row[] = []
  let n = 0
  const push = (issue: string, event: EventRecord['event'], note: string | undefined, company: string): void => {
    n += 1
    // 每 13 条一条 ts 回填（＝5 行前的 ts → 同 ts 多 id）：链序（补链按 (ts,id)）≠ rowid 序 ≠ (ts,id) 序
    rows.push({ id: `01J${String(n).padStart(23, '0')}`, ts: BASE_TS + n - (n % 13 === 0 ? 5 : 0), company, issue, event, note })
  }
  for (let i = 0; i < TICKETS; i++) {
    const issue = `T-${i}`
    const company = i % 10 === 9 ? 'other' : COMPANY
    push(issue, 'DISPATCH', `intent=k${i}a`, company)
    push(issue, 'STALL', '看门狗告警第 1/2 次', company)
    push(issue, 'PATROL', `job=job-${i};intent=p${i}`, company)
    push(issue, 'DISPATCH', `intent=k${i}b`, company)
    if (i % 3 === 0) push(issue, 'ESCALATE', `UNKNOWN_STATE;state=weird${i % 2}`, company)
    if (i % 5 === 0) push(issue, 'APPROVE', `DIRECTIVE;directive=d${i};verb=approve`, company)
    if (i % 7 === 0) push(issue, 'REPORT_MISSING', `recon-key=rk-${i}`, company)
    push(issue, 'GATE_PASS', 'ok', company)
    if (i % 11 === 0) push(issue, 'CLOSE', 'done', company)
  }
  return rows
}

let root = ''
let dbPath = ''
let total = 0
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// 造链（批量插入＋补链）是长准备段：显式 hook 上限 60s（与用例上限同；是准备段不是被测断言，无重试）
beforeAll(() => {
  const startedAt = performance.now()
  root = mkdtempSync(path.join(tmpdir(), 'event-index-stream-lag-'))
  dbPath = path.join(root, 'l.sqlite')
  const ledger = openLedger(dbPath)
  try {
    const rows = synthRows()
    total = rows.length
    const insert = ledger.db.prepare(
      'INSERT INTO events (id, ts, company, issue, event, actor, attempt, level, dept, tokens, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    ledger.db.exec('BEGIN')
    try {
      for (const row of rows) {
        insert.run(row.id, row.ts, row.company, row.issue, row.event, 'daemon', 1, 1, 'departments/工程部', '{"input":0}', row.note ?? null)
      }
    } finally {
      ledger.db.exec('COMMIT')
    }
    backfillEventsChain(ledger.db)
  } finally {
    ledger.close()
  }
  console.log(`[lag-bound] 合成链 rows=${total} 造链耗时=${(performance.now() - startedAt).toFixed(0)}ms`)
}, 60_000)

afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true })
})

/** 真实时钟 loop 监视：setImmediate 自循环，相邻回调间隔的最大值 ≈ 最长同步段 */
function startLoopMonitor(): { stop(): { maxGapMs: number; samples: number } } {
  let last = performance.now()
  let maxGapMs = 0
  let samples = 0
  let running = true
  const tick = (): void => {
    if (!running) return
    const now = performance.now()
    const gap = now - last
    last = now
    samples += 1
    if (samples > 1 && gap > maxGapMs) maxGapMs = gap
    setImmediate(tick)
  }
  setImmediate(tick)
  return {
    stop: () => {
      running = false
      return { maxGapMs, samples }
    },
  }
}

interface ChargedModel {
  maxSegmentMs: number
  maxRowBatch: number
  streams: number
  rowBatches: number
  /** 重建完成前读到「本路」游标的让出点数（游标提前写＝重启丢事件的锚点） */
  earlyCursorReads: number
  /** 让出点总数（键扫描批＋非空整行批） */
  yields: number
}

/**
 * 注入计时模型：把「每个让出点之间的同步段」计费＝段内处理的行数×单行费用上界（键扫描批按名义键批量计）。
 * 模型断言的是结构上界（段内行数有界），不依赖机器快慢。
 */
function chargeModel(ledger: Ledger): ChargedModel {
  const model: ChargedModel = { maxSegmentMs: 0, maxRowBatch: 0, streams: 0, rowBatches: 0, earlyCursorReads: 0, yields: 0 }
  let charged = 0
  const original = ledger.streamEvents.bind(ledger)
  vi.spyOn(ledger, 'streamEvents').mockImplementation((filter, visit, opts) => {
    let visited = false
    model.streams += 1
    // 本路游标：哨兵索引流（带 company 过滤）↔ sentinel.eventIndex.cursor；对账索引流（无过滤）↔ 对账游标
    const ownCursorKey = 'company' in filter ? SENTINEL_CURSOR_KEY : HARVEST_RECON_CURSOR_KEY
    return original(
      filter,
      (batch) => {
        visited = true
        model.rowBatches += 1
        model.maxRowBatch = Math.max(model.maxRowBatch, batch.length)
        charged += batch.length * ROW_COST_MS
        visit(batch)
      },
      {
        ...opts,
        yieldControl: async () => {
          await (opts?.yieldControl ?? (() => new Promise<void>((resolve) => setImmediate(resolve))))()
          model.yields += 1
          if (!visited) charged += EVENT_STREAM_KEY_BATCH_ROWS * KEY_COST_MS // 键扫描让出：≤ 名义键批量
          model.maxSegmentMs = Math.max(model.maxSegmentMs, charged)
          charged = 0
          if (ledger.kvGet(ownCursorKey) !== null) model.earlyCursorReads += 1
        },
      },
    )
  })
  return model
}

/** kv 游标读取（空值＝无锚，与 reconIndexOf/eventIndexOf 同判） */
function readCursor(ledger: Ledger, key: string): string | undefined {
  const raw = ledger.kvGet(key)
  return raw === null || raw === '' ? undefined : raw
}

function sentinelProjection(index: ReturnType<typeof buildEventIndex>): Record<string, unknown> {
  const sample = Array.from({ length: 40 }, (_, i) => `T-${i * 37}`).concat(['T-0', `T-${TICKETS - 1}`, 'T-none'])
  return {
    attempts: sample.map((t) => index.attemptOf(t)),
    seenKeys: [...index.seenKeys].sort(),
    closed: [...index.closed].sort(),
    stall: sample.map((t) => index.stallStrikesOf(t)),
    seenKey: sample.map((t) => index.seenKeyOf(t)),
    patrol: [...index.patrolKeys].sort(),
    unknown: [...index.unknownStateAlarmed].sort(),
    directives: [...index.directiveKeys].sort(),
    standing: sample.map((t) => index.directiveStandingOf(t)),
    job: sample.map((t) => index.jobAnchorOf(t)),
  }
}

/** 对账步可观测结果（计数面；skipped/scanMode/newEvents 另断言） */
function reconCounts(result: HarvestReconResult): Record<string, number> {
  const { skipped: _skipped, scanMode: _scanMode, newEvents: _newEvents, ...counts } = result
  return counts
}

function reconProjection(state: ReconIndex): Record<string, unknown> {
  const entry = <V>([k, v]: [string, V]): string => `${k}=${JSON.stringify(v)}`
  return {
    anchorOf: [...state.anchorOf].map(entry).sort(),
    gatePass: [...state.gatePass].map(entry).sort(),
    reported: [...state.reported].sort(),
    cursor: state.cursor,
    lastTs: state.lastTs,
  }
}

describe('大链异步校验期间最大 loop-lag 上界（task-179）', () => {
  it('链异步校验＋哨兵/对账索引冷重建并发：最大同步段 ≤ 100ms 目标（注入计时）；真实间隙 < 同步全表参照 1/3 且 < 500ms', async () => {
    expect(total).toBeGreaterThan(20_000)
    const ledger = openLedger(dbPath)
    try {
      // 本用例首个运行：两把游标都未落盘——重建完成前读到任一游标即「提前写」（变异 ④）
      expect(ledger.kvGet(SENTINEL_CURSOR_KEY)).toBeNull()
      expect(ledger.kvGet(HARVEST_RECON_CURSOR_KEY)).toBeNull()
      const model = chargeModel(ledger)
      const monitor = startLoopMonitor()
      const holder: { gaps?: { maxGapMs: number; samples: number } } = {}
      let results: [Awaited<ReturnType<typeof verifyEventsChainAsync>>, unknown, Awaited<ReturnType<typeof reconIndexOf>>]
      try {
        results = await Promise.all([verifyEventsChainAsync(ledger.db), eventIndexOf(ledger, COMPANY), reconIndexOf(ledger)])
      } finally {
        holder.gaps = monitor.stop()
      }
      const [verify, , recon] = results
      const gaps = holder.gaps ?? { maxGapMs: Number.NaN, samples: 0 }
      expect(verify.events).toBe(total) // 异步链校验完成（不是 timed-out 受害者）：全链通过、行数齐
      expect(recon.mode).toBe('full')
      // 两处冷重建都走了流式面（变异 ③：改回同步物化 → streams=0）
      expect(model.streams).toBe(2)
      expect(model.rowBatches).toBeGreaterThan(20)
      // —— 结构上界（注入计时）：每个整行批之后都有让出（变异 ①：去让出 → 让出点数 < 整行批数）；单批 ≤ 名义批量；
      //    段计费 >0（模型确实在计费）且 ≤ 目标 ——
      expect(model.yields).toBeGreaterThanOrEqual(model.rowBatches + Math.ceil(total / EVENT_STREAM_KEY_BATCH_ROWS) - model.streams)
      expect(model.maxRowBatch).toBeLessThanOrEqual(EVENT_STREAM_BATCH_ROWS)
      expect(model.maxSegmentMs).toBeGreaterThan(0)
      expect(model.maxSegmentMs).toBeLessThanOrEqual(TARGET_MS)
      // —— 真实时钟旁证：相对口径 ——
      const t0 = performance.now()
      buildEventIndex(ledger.queryEvents({ company: COMPANY }))
      reconIndexFromEvents(ledger.queryEvents(), ledger.eventsChainTipSeq())
      const syncRefMs = performance.now() - t0
      console.log(
        `[lag-bound] rows=${total} 同步全表参照=${syncRefMs.toFixed(1)}ms 流式最大间隙=${gaps.maxGapMs.toFixed(1)}ms（${gaps.samples} 采样）` +
          ` 注入计时段上界=${model.maxSegmentMs.toFixed(1)}ms 单批最大=${model.maxRowBatch}`,
      )
      expect(syncRefMs).toBeGreaterThan(50) // 参照本身确实是一次长同步段（否则相对口径无意义）
      expect(gaps.maxGapMs).toBeLessThan(syncRefMs / 3)
      expect(gaps.maxGapMs).toBeLessThan(HARD_MS)
      // —— 游标只在各自重建完成后落盘（重建中的让出点读不到本路游标）——
      expect(model.earlyCursorReads).toBe(0)
      expect(ledger.kvGet(SENTINEL_CURSOR_KEY)).not.toBeNull()
    } finally {
      ledger.close()
    }
  })

  it('流式重建 ≡ 同步参照：哨兵索引逐字段、对账索引逐字段；链尾游标追平', async () => {
    const ledger = openLedger(dbPath)
    try {
      const streamed = await eventIndexOf(ledger, COMPANY)
      expect(sentinelProjection(streamed)).toEqual(sentinelProjection(buildEventIndex(ledger.queryEvents({ company: COMPANY }))))
      const recon = await reconIndexOf(ledger)
      expect(recon.mode).toBe('full')
      expect(recon.newEvents).toBe(total)
      expect(reconProjection(recon.state)).toEqual(
        reconProjection(reconIndexFromEvents(ledger.queryEvents(), ledger.eventsChainTipSeq()).state),
      )
      expect(recon.state.cursor).toBe(ledger.eventsChainTipSeq())
      // 对账游标只在提交后落盘（对账主体成功后由调用面 commit）；提交后再取＝增量（零新增），不再全量
      expect(readCursor(ledger, HARVEST_RECON_CURSOR_KEY)).toBeUndefined()
      commitReconIndex(ledger, recon)
      const again = await reconIndexOf(ledger)
      expect(again.mode).toBe('delta')
      expect(again.newEvents).toBe(0)
      expect(again.state).toBe(recon.state)
    } finally {
      ledger.close()
    }
  })

  it('重建期间追加的事件在 await 返回前追平（取用时完整）；对账游标提交后落盘', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'event-index-stream-lag-append-'))
    dirs.push(dir)
    const copyPath = path.join(dir, 'c.sqlite')
    const source = openLedger(dbPath)
    try {
      source.db.exec(`VACUUM INTO '${copyPath.replace(/'/g, "''")}'`)
    } finally {
      source.close()
    }
    const ledger = openLedger(copyPath)
    try {
      // 副本带着上一用例提交的对账游标：清空＝全新进程首拍（无锚 → 全量）
      ledger.kvSet(HARVEST_RECON_CURSOR_KEY, '')
      const late: EventRecord = {
        id: '01J00000000000000000090001',
        ts: BASE_TS + 10_000_000,
        company: COMPANY,
        issue: 'T-late',
        event: 'REPORT_MISSING',
        actor: 'daemon',
        attempt: 1,
        level: 1,
        dept: 'departments/工程部',
        tokens: { input: 0 },
        note: 'recon-key=rk-late',
      }
      const original = ledger.streamEvents.bind(ledger)
      let appended = false
      vi.spyOn(ledger, 'streamEvents').mockImplementation((filter, visit, opts) => {
        let visited = false
        return original(
          filter,
          (batch) => {
            visited = true
            visit(batch)
          },
          {
            ...opts,
            yieldControl: async () => {
              await (opts?.yieldControl ?? (() => new Promise<void>((resolve) => setImmediate(resolve))))()
              if (visited && !appended) {
                appended = true // 首个整行批之后的让出点：模拟重建期间的并发追加
                ledger.appendEvent(late)
              }
            },
          },
        )
      })
      const recon = await reconIndexOf(ledger)
      expect(appended).toBe(true)
      expect(recon.newEvents).toBe(total + 1)
      expect(recon.state.cursor).toBe(ledger.eventsChainTipSeq())
      expect([...recon.state.reported].sort()).toEqual(
        [...reconIndexFromEvents(ledger.queryEvents(), ledger.eventsChainTipSeq()).state.reported].sort(),
      )
      expect(recon.state.reported.has('rk-late')).toBe(true)
      // 对账游标只在 commitReconIndex 落盘（变异 ④：不提交/延迟提交 → 缺失，下轮无锚）
      expect(readCursor(ledger, HARVEST_RECON_CURSOR_KEY)).toBeUndefined()
      commitReconIndex(ledger, recon)
      expect(readCursor(ledger, HARVEST_RECON_CURSOR_KEY)).toBe(String(ledger.eventsChainTipSeq()))
      // 哨兵索引：冷重建（含重建前追加的 T-late REPORT_MISSING）→ 再追加 DISPATCH → 增量可见
      const before = await eventIndexOf(ledger, COMPANY)
      expect(before.attemptOf('T-late')).toBe(1) // 无 DISPATCH：attempt=计数+1=1
      ledger.appendEvent({ ...late, id: '01J00000000000000000090002', event: 'DISPATCH', note: 'intent=k-late', ts: late.ts + 1 })
      const after = await eventIndexOf(ledger, COMPANY)
      expect(after.attemptOf('T-late')).toBe(2)
      expect(after.seenKeys).toContain('k-late')
    } finally {
      ledger.close()
    }
  })
  it('对账扫描段按时间片让出（生产默认让出路径）：片内锚点有界、片界真实回到事件循环、真实最大间隙 ≪ 同步参照且 <500ms，判定与事件逐条不变', async () => {
    const companyDir = mkdtempSync(path.join(tmpdir(), 'event-index-stream-lag-company-'))
    dirs.push(companyDir)
    const ledger = openLedger(dbPath)
    // 让单锚点费用可见：实测 getJob＋读盘（ENOENT）≈20µs，取 10×——同步参照 ≈5000×0.2ms，与机器快慢无关
    const ANCHOR_COST_MS = 0.2
    const getJobOriginal = ledger.getJob.bind(ledger)
    let calls = 0
    /** 片界哨兵（不依赖注入，默认路径同样可观测）：每次 getJob 埋 setImmediate；下一锚点进入时哨兵已触发＝两锚点之间循环真的转过
     *  一轮。片内锚点间全同步（只有片界 await），故「转过一轮」恰发生在片界；只走微任务的空让出不给哨兵机会 → 0 次 */
    let sentinelFired = false
    let slice = { turns: 0, maxAnchors: 0 }
    const spy = vi.spyOn(ledger, 'getJob').mockImplementation((jobId: string) => {
      if (sentinelFired) {
        slice.turns += 1
        slice.maxAnchors = Math.max(slice.maxAnchors, calls)
        calls = 0
      }
      sentinelFired = false
      setImmediate(() => {
        sentinelFired = true
      })
      const end = performance.now() + ANCHOR_COST_MS
      while (performance.now() < end) {
        /* 计费（忙等） */
      }
      calls += 1
      return getJobOriginal(jobId)
    })
    try {
      for (let i = 0; i < TICKETS; i++) {
        ledger.upsertJob({
          job_id: `job-${i}`, company: COMPANY, dept: 'departments/工程部', cron: '0 9 * * *', role: 'AGENT-1', level: 2,
          model_tier: 'low', budget_cap: 1, payload: { type: 'report', output: 'reports' }, next_run_at: BASE_TS, status: 'active',
        })
      }
      interface ScanRun {
        result: HarvestReconResult
        maxGapMs: number
        maxAnchorsInSlice: number
        /** 片界真实回到事件循环的次数（哨兵观测） */
        loopTurns: number
        emits: Array<[string, string, string]>
      }
      const runScan = async (yieldControl: (() => Promise<void>) | undefined): Promise<ScanRun> => {
        invalidateReconIndex(ledger)
        ledger.kvSet(HARVEST_RECON_CURSOR_KEY, '') // 全新进程首拍：无缓存无游标 → 全量重建
        const events: Array<[string, string, string]> = []
        calls = 0
        sentinelFired = false
        slice = { turns: 0, maxAnchors: 0 }
        const monitor = startLoopMonitor()
        const result = await runHarvestRecon({
          ledger,
          companyDir,
          emit: (name, ticket, _attempt, note) => {
            events.push([name, ticket, note])
          },
          // undefined＝不注入：走生产默认让出（setImmediate）
          ...(yieldControl === undefined ? {} : { yieldControl }),
        })
        // 扫描段是末尾整块：先回一轮事件循环让挂起的监视采样落下来，再停（否则整块不被计入）
        await new Promise<void>((resolve) => setImmediate(resolve))
        const gap = monitor.stop()
        return { result, maxGapMs: gap.maxGapMs, maxAnchorsInSlice: Math.max(slice.maxAnchors, calls), loopTurns: slice.turns, emits: events }
      }
      // 同步参照：显式注入空让出（只走微任务，不回事件循环）＝修复前的扫描段
      const sync = await runScan(async () => {})
      // 生产默认路径：不注入 yieldControl —— 缺省 setImmediate 让出必须在每个片界真实回到事件循环
      const streamed = await runScan(undefined)
      // 结构上界（设计文档 §3.3：时间片 25ms 或 400 锚点任一到界即让出）：片内锚点 ≤400 → 计费 ≤80ms ≤ 目标 100ms
      console.log(
        `[lag-bound] 对账扫描段（默认让出） 同步参照=${sync.maxGapMs.toFixed(1)}ms 流式最大间隙=${streamed.maxGapMs.toFixed(1)}ms 片界回环=${String(streamed.loopTurns)}（同步参照=${String(sync.loopTurns)}）片内最大锚点=${String(streamed.maxAnchorsInSlice)}`,
      )
      // 同步参照自证：空让出只走微任务——回事件循环 0 次、扫描段整段是一个同步块（否则参照不成立）
      expect(sync.loopTurns).toBe(0)
      expect(sync.maxGapMs).toBeGreaterThan(500)
      // 默认让出路径：每次让出（片界）都真实回到事件循环。下界＝锚点数上限给出的最少片数−1（与负载无关：忙等计费下时间片
      // 只会让片数更多）；默认让出改成只走微任务 → 0 次、片内锚点＝全量
      expect(streamed.loopTurns).toBeGreaterThanOrEqual(Math.ceil(TICKETS / 400) - 1)
      expect(streamed.maxAnchorsInSlice).toBeLessThanOrEqual(400)
      expect(streamed.maxAnchorsInSlice * ANCHOR_COST_MS).toBeLessThanOrEqual(TARGET_MS)
      // 真实时钟旁证：最大间隙 < 同步参照的 1/3 且 <500ms 硬线
      expect(streamed.maxGapMs).toBeLessThan(sync.maxGapMs / 3)
      expect(streamed.maxGapMs).toBeLessThan(HARD_MS)
      // 判定与事件逐条不变（同一锚点集、同一去重态）
      expect(sync.result.scanned).toBe(TICKETS)
      expect(reconCounts(streamed.result)).toEqual(reconCounts(sync.result))
      expect(streamed.emits).toEqual(sync.emits)
      expect(streamed.emits.length).toBe(TICKETS)
    } finally {
      spy.mockRestore()
      ledger.close()
    }
  })

  it('对账索引预热：在飞时该拍跳过（零事件、游标不动）；完成后取用与拍内重建逐字段等价并追平其后追加的事件', async () => {
    const companyDir = mkdtempSync(path.join(tmpdir(), 'event-index-stream-lag-warm-'))
    dirs.push(companyDir)
    const ledger = openLedger(dbPath)
    const original = ledger.streamEvents.bind(ledger)
    /** 无 company 过滤的流＝对账索引全量重建次数（单飞＋在飞不重建的观测面） */
    let fullRebuilds = 0
    const spy = vi.spyOn(ledger, 'streamEvents').mockImplementation((filter, visit, opts) => {
      if ('company' in filter) return original(filter, visit, opts)
      fullRebuilds += 1
      let visited = false
      let appended = false
      return original(
        filter,
        (batch) => {
          visited = true
          visit(batch)
        },
        {
          ...opts,
          yieldControl: async () => {
            await (opts?.yieldControl ?? (() => new Promise<void>((resolve) => setImmediate(resolve))))()
            // 首个整行批之后（键扫描已过）的让出点：该事件不在本次键表内——只能靠取用时追平才可见
            if (visited && !appended) {
              appended = true // 首个整行批后的让出点：模拟预热期间的并发追加
              ledger.appendEvent({
                id: '01J00000000000000000090001',
                ts: BASE_TS + 10_000_001,
                company: COMPANY,
                issue: 'T-warm',
                event: 'REPORT_MISSING',
                actor: 'daemon',
                attempt: 1,
                level: 1,
                dept: 'departments/工程部',
                tokens: { input: 0 },
                note: 'recon-key=rk-warm',
              })
            }
          },
        },
      )
    })
    const events: Array<[string, string]> = []
    const tick = async (): Promise<HarvestReconResult> =>
      runHarvestRecon({
        ledger,
        companyDir,
        emit: (name, ticket) => {
          events.push([name, ticket])
        },
      })
    try {
      ledger.kvSet(HARVEST_RECON_CURSOR_KEY, '') // 全新进程首拍
      // 镜像 serve 装配的两种句柄：拍入口拿到的是写口守卫 Proxy（runtime.ts createStoreWriteGuard），直接调用面是原件——
      // 槽按底层连接作键，跨句柄取得到、单飞也跨句柄
      const guarded: typeof ledger = new Proxy(ledger, {})
      warmReconIndex(guarded)
      warmReconIndex(ledger) // 单飞：另一句柄也不重复起
      const deadline = performance.now() + 30_000
      while (fullRebuilds === 0) {
        if (performance.now() > deadline) throw new Error('预热未起跑（30s）')
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      // 在飞：拍不等重建——本轮跳过、零事件、游标不落、不另起重建
      const skipped = await tick()
      expect(skipped.skipped).toBe('index-warming')
      expect(skipped.scanned).toBe(0)
      expect(events).toEqual([])
      expect(readCursor(ledger, HARVEST_RECON_CURSOR_KEY)).toBeUndefined()
      expect(fullRebuilds).toBe(1)
      // 等预热完成：预热日志行为完成信号（只建不提交——游标此刻仍不落盘）
      const logged: string[] = []
      const logSpy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
        if (typeof line === 'string' && line.startsWith('[harvest-recon]')) logged.push(line)
      })
      try {
        while (!logged.some((line) => line.includes('索引全量重建（预热）'))) {
          if (performance.now() > deadline) throw new Error('预热未在 30s 内完成')
          await new Promise<void>((resolve) => setTimeout(resolve, 5))
        }
      } finally {
        logSpy.mockRestore()
      }
      expect(readCursor(ledger, HARVEST_RECON_CURSOR_KEY)).toBeUndefined()
      // 拍入口每拍幂等调用：成果已在（等取用）→ 不重起（streamEvents 被调即同步计数）
      warmReconIndex(ledger)
      expect(fullRebuilds).toBe(1)
      // 完成：下一对账拍取用——与拍内重建同口径（full、含预热期间追加的事件、游标＝链尾）
      const taken = await tick()
      expect(taken.skipped).toBeUndefined()
      expect(taken.scanMode).toBe('full')
      expect(taken.newEvents).toBe(total + 1)
      expect(fullRebuilds).toBe(1) // 取用预热成果，拍内不再重建
      const committed = await reconIndexOf(ledger) // 缓存命中（零新增）→ 读回已提交的索引
      expect(committed.newEvents).toBe(0)
      expect(committed.state.cursor).toBe(ledger.eventsChainTipSeq())
      expect(reconProjection(committed.state)).toEqual(
        reconProjection(reconIndexFromEvents(ledger.queryEvents(), ledger.eventsChainTipSeq()).state),
      )
      expect(committed.state.reported.has('rk-warm')).toBe(true)
      expect(readCursor(ledger, HARVEST_RECON_CURSOR_KEY)).toBe(String(ledger.eventsChainTipSeq()))
      warmReconIndex(ledger) // 提交后每拍调用：缓存已在 → 零行为
      expect(fullRebuilds).toBe(1)
    } finally {
      spy.mockRestore()
      ledger.close()
    }
  })
})
