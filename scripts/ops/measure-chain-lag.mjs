#!/usr/bin/env node
/**
 * measure-chain-lag —— boot 期全表事件工作的单段事件循环停顿隔离测量
 * （task-179；docs/quality/event-loop-stall-bound.md §4/§5；docs/quality/writer-fencing.md §8.1）
 *
 * 目的：2026-11-30 15:11 重部署 soak 失败时 `[loop-lag] lagMs=28701` 出现在 `chain-reverify=77068ms` 期间。
 * 定位结论（event-loop-stall-bound.md §1）：停顿源是两处**同步全表 queryEvents 物化**（哨兵事件索引冷重建、首拍
 * 落位对账全量重建），异步链校验是受害者。本脚本在**隔离副本**上分别测：
 *   ① verifyEventsChainAsync（后台链校验）——逐批同步段、loop-lag、GC、检查点写回；
 *   ② ledger.streamEvents 全量流式读（修复面；对账无过滤＋哨兵 company 过滤）——键扫描段/整行段分布、批长自适应轨迹。
 * 不碰源库（只读连接 + SQLite backup API）、不起 daemon、不持源库写者锁（副本上 openLedger 读句柄）。
 *
 * 测量面（全部在副本上；源库零写入）：
 *   - 每批同步段耗时：注入 yieldControl，相邻两次让出之间＝一批「查询＋哈希」的同步时长（不改 store）
 *   - 事件循环停顿：50ms setInterval 漂移最大值（与 daemon `[loop-lag]` 同法）＋ monitorEventLoopDelay 直方图
 *   - GC 暂停：PerformanceObserver 'gc' 条目（duration 最大值/总和）
 *   - 可选 --profile：inspector CPU profile，按函数自耗时归因最长批（落在 sqlite step / canonicalJson / GC / 其他）
 *   - 检查点写回：单次 kvSet 事务耗时（daemon 复核收尾在主线程同步写回）
 *
 * 用法：
 *   node scripts/ops/measure-chain-lag.mjs --db <ledger.sqlite> [--workdir <dir>] [--json] [--profile] [--keep] [--batch-rows N] [--company <name>]
 *     --workdir  副本目录（缺省 os.tmpdir()；指向外置盘目录即可复现「外置盘」条件——与生产同设备）
 *     --company  哨兵索引流的公司过滤值（缺省取副本首行事件的 company）
 *
 * 退出码：0=完成；1=参数错误/测量失败。
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import inspector from 'node:inspector'
import { PerformanceObserver, monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { DatabaseSync, backup } from 'node:sqlite'
import {
  EVENTS_CHAIN_CHECKPOINT_KV_KEY,
  openLedger,
  openSqlite,
  serializeEventsChainCheckpoint,
  verifyEventsChainAsync,
} from '../../packages/store/src/index.ts'

function parseArgs(argv) {
  const opts = { db: undefined, workdir: undefined, json: false, profile: false, keep: false, batchRows: undefined, company: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      process.stdout.write(
        '用法：node scripts/ops/measure-chain-lag.mjs --db <ledger.sqlite> [--workdir <dir>] [--json] [--profile] [--keep] [--batch-rows N] [--company <name>]\n' +
          '  在隔离副本上逐批计时 verifyEventsChainAsync 与 streamEvents 全量流式读，归因事件循环停顿（查询/哈希/GC）。\n',
      )
      process.exit(0)
    } else if (token === '--db' || token === '--workdir' || token === '--batch-rows' || token === '--company') {
      opts[token.slice(2)] = argv[i + 1]
      i += 1
    } else if (token === '--json') opts.json = true
    else if (token === '--profile') opts.profile = true
    else if (token === '--keep') opts.keep = true
    else {
      process.stderr.write(`measure-chain-lag: 未知参数 ${token}\n`)
      process.exit(1)
    }
  }
  if (opts.db === undefined) {
    process.stderr.write('measure-chain-lag: 缺 --db <ledger.sqlite>\n')
    process.exit(1)
  }
  if (opts.batchRows !== undefined && (!/^\d+$/.test(opts.batchRows) || Number(opts.batchRows) < 1)) {
    process.stderr.write('measure-chain-lag: --batch-rows 须是正整数\n')
    process.exit(1)
  }
  return opts
}

/** 50ms 采样窗最大事件循环停顿（与 daemon loop-lag 同法）；reset 归零（分段测量） */
function startLagSampler() {
  let maxLagMs = 0
  let last = performance.now()
  const timer = setInterval(() => {
    const at = performance.now()
    const drift = at - last - 50
    last = at
    if (drift > maxLagMs) maxLagMs = drift
  }, 50)
  return {
    reset: () => {
      maxLagMs = 0
      last = performance.now()
    },
    read: () => Math.round(maxLagMs),
    stop: () => {
      clearInterval(timer)
      return Math.round(maxLagMs)
    },
  }
}

function at(values, q) {
  if (values.length === 0) return 0
  return [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))]
}

/**
 * streamEvents 全量流式读一段：注入 yieldControl，相邻让出之间＝一个同步段；首个 visit 之前的段＝阶段 A 键扫描，
 * 之后＝阶段 B 整行批。记录每次 visit 的行数（批长自适应轨迹）。
 */
async function measureStream(ledger, label, filter, lag, gcPauses) {
  const segments = []
  const visitRows = []
  let visited = false
  let lastYieldAt = performance.now()
  const yieldControl = () =>
    new Promise((resolve) => {
      setImmediate(() => {
        const at = performance.now()
        segments.push({ ms: at - lastYieldAt, phase: visited ? 'rows' : 'keys', delivered: visitRows.length })
        lastYieldAt = at
        resolve()
      })
    })
  let applied = 0
  lag.reset()
  const gcFrom = performance.now()
  const startedAt = performance.now()
  const r = await ledger.streamEvents(filter, (batch) => {
    visited = true
    visitRows.push(batch.length)
    applied += batch.length
  }, { yieldControl })
  const totalMs = performance.now() - startedAt
  const gcInWindow = gcPauses.filter((g) => g.at >= gcFrom).map((g) => g.ms)
  const keySeg = segments.filter((x) => x.phase === 'keys').map((x) => x.ms)
  const rowSeg = segments.filter((x) => x.phase === 'rows').map((x) => x.ms)
  return {
    filter: JSON.stringify(filter),
    totalMs: Math.round(totalMs),
    count: r.count,
    applied,
    tipSeq: r.tipSeq,
    yields: r.yields,
    keyScan: stats(keySeg),
    rowBatches: stats(rowSeg),
    segmentsOver: { over100ms: segments.filter((x) => x.ms > 100).length, over500ms: segments.filter((x) => x.ms > 500).length, over1000ms: segments.filter((x) => x.ms > 1000).length },
    visitRows: { p50: at(visitRows, 0.5), max: visitRows.length > 0 ? Math.max(...visitRows) : 0, first12: visitRows.slice(0, 12), last4: visitRows.slice(-4) },
    maxLagMs: lag.read(),
    gcMaxMs: gcInWindow.length > 0 ? Math.round(Math.max(...gcInWindow) * 10) / 10 : 0,
    slowest: segments.map((x, i) => ({ i, phase: x.phase, ms: Math.round(x) })).sort((a, b) => b.ms - a.ms).slice(0, 5),
  }
}

function stats(values) {
  if (values.length === 0) return { n: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return {
    n: sorted.length,
    min: Math.round(sorted[0] * 10) / 10,
    p50: Math.round(at(0.5) * 10) / 10,
    p99: Math.round(at(0.99) * 10) / 10,
    max: Math.round(sorted[sorted.length - 1] * 10) / 10,
    sum: Math.round(sorted.reduce((a, b) => a + b, 0)),
  }
}

/** CPU profile：按函数自耗时聚合（µs），返回 top N */
function summarizeProfile(profile, top = 12) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]))
  const self = new Map()
  const { samples, timeDeltas } = profile
  for (let i = 0; i < samples.length; i += 1) {
    const node = byId.get(samples[i])
    if (node === undefined) continue
    const key = `${node.callFrame.functionName || '(anonymous)'} ${path.basename(node.callFrame.url || '')}:${String(node.callFrame.lineNumber + 1)}`
    self.set(key, (self.get(key) ?? 0) + (timeDeltas[i] ?? 0))
  }
  return [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([frame, us]) => ({ frame, ms: Math.round(us / 1000) }))
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const srcPath = path.resolve(opts.db)
  const srcStat = statSync(srcPath)
  const baseDir = opts.workdir !== undefined ? path.resolve(opts.workdir) : tmpdir()
  const workDir = mkdtempSync(path.join(baseDir, 'studio-measure-chain-lag-'))
  const copyPath = path.join(workDir, 'ledger-copy.sqlite')
  const report = {
    source: { file: path.basename(srcPath), bytes: srcStat.size },
    copyDir: baseDir,
    node: process.version,
    measuredAt: new Date().toISOString(),
    batchRows: opts.batchRows !== undefined ? Number(opts.batchRows) : undefined,
  }

  try {
    // 0. 只读连接源库 → backup API 复制（源库零写入）
    const copyStartedAt = performance.now()
    const src = new DatabaseSync(srcPath, { readOnly: true })
    try {
      await backup(src, copyPath)
    } finally {
      src.close()
    }
    report.copyMs = Math.round(performance.now() - copyStartedAt)

    // 1. 与生产同一开库面（同一套 PRAGMA：页缓存/WAL/忙碌超时一致）
    const db = openSqlite(copyPath)
    const rows = db.prepare('SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM events_chain) AS chain, (SELECT MAX(seq) FROM events_chain) AS lastSeq').get()
    report.rows = { events: Number(rows.events), chain: Number(rows.chain), lastSeq: Number(rows.lastSeq) }

    // 2. 观测面：loop-lag 采样／ELD 直方图／GC 暂停
    const lagSampler = startLagSampler()
    const eld = monitorEventLoopDelay({ resolution: 20 })
    eld.enable()
    const gcPauses = []
    const gcObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) gcPauses.push({ kind: entry.detail?.kind ?? entry.kind, ms: entry.duration, at: entry.startTime })
    })
    gcObserver.observe({ entryTypes: ['gc'] })

    // 3. 每批同步段：注入 yieldControl——相邻两次让出之间的墙钟＝一批（查询＋哈希）同步时长
    const batchMs = []
    let lastYieldAt = performance.now()
    const yieldControl = () =>
      new Promise((resolve) => {
        setImmediate(() => {
          const at = performance.now()
          batchMs.push(at - lastYieldAt)
          lastYieldAt = at
          resolve()
        })
      })

    // 4. 可选 CPU profile（归因最长批）
    let session
    let profile
    if (opts.profile) {
      session = new inspector.Session()
      session.connect()
      const post = (method, params) => new Promise((resolve, reject) => session.post(method, params, (err, result) => (err ? reject(err) : resolve(result))))
      await post('Profiler.enable')
      await post('Profiler.setSamplingInterval', { interval: 1000 })
      await post('Profiler.start')
      profile = { post }
    }

    // monitorEventLoopDelay 首样本含 enable 以来的空闲间隔（备份等异步等待）——开始测量前清零
    eld.reset()
    lagSampler.reset()
    const startedAt = performance.now()
    const result = await verifyEventsChainAsync(db, { ...(opts.batchRows !== undefined ? { batchRows: Number(opts.batchRows) } : {}), yieldControl })
    const totalMs = performance.now() - startedAt

    if (session !== undefined) {
      const cpuProfile = (await profile.post("Profiler.stop")).profile
      report.profile = { topSelfTime: summarizeProfile(cpuProfile) }
      session.disconnect()
    }

    // 5. 检查点写回（daemon 复核收尾的主线程同步写）
    const cpStartedAt = performance.now()
    const before = batchMs.length
    db.prepare('INSERT INTO daemon_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      EVENTS_CHAIN_CHECKPOINT_KV_KEY,
      serializeEventsChainCheckpoint({ seq: result.seq, tip: result.tip, events: result.events }),
    )
    const checkpointWriteMs = performance.now() - cpStartedAt
    const lagAfterCheckpoint = lagSampler.read()
    eld.disable()
    gcObserver.disconnect()
    db.close()

    // 首个「批」含 yield 前的计数查询；检查点写回前后不经过 yieldControl，单列
    const first = batchMs.shift() ?? 0
    report.verifyAsync = {
      totalMs: Math.round(totalMs),
      batches: Math.max(0, before - 1),
      batchSyncMs: stats(batchMs),
      countQueriesMs: Math.round(first * 10) / 10,
      checkpointWriteMs: Math.round(checkpointWriteMs * 10) / 10,
      maxLagMs: lagAfterCheckpoint,
      loopDelay: { p50: Math.round(eld.percentile(50) / 1000), p99: Math.round(eld.percentile(99) / 1000), max: Math.round(eld.max / 1000) },
      gc: { ...stats(gcPauses.map((g) => g.ms)), maxKind: gcPauses.length > 0 ? [...gcPauses].sort((a, b) => b.ms - a.ms)[0].kind : null },
      tipPrefix: result.tip.slice(0, 12),
      seq: result.seq,
      events: result.events,
    }
    report.batchesOver = { over100ms: batchMs.filter((ms) => ms > 100).length, over500ms: batchMs.filter((ms) => ms > 500).length, over1000ms: batchMs.filter((ms) => ms > 1000).length }
    report.slowestBatches = batchMs.map((ms, i) => ({ i, ms: Math.round(ms) })).sort((a, b) => b.ms - a.ms).slice(0, 5)

    // 6. 修复面：streamEvents 全量流式读（对账索引无过滤＋哨兵索引 company 过滤）——与 daemon 冷重建同一读取面
    if (report.rows.events > 0) {
      const ledger = openLedger(copyPath)
      try {
        const company = opts.company ?? String(ledger.db.prepare('SELECT company FROM events ORDER BY rowid LIMIT 1').get().company)
        report.company = company
        report.stream = {
          reconNoFilter: await measureStream(ledger, 'recon-no-filter', {}, lagSampler, gcPauses),
          sentinelCompany: await measureStream(ledger, 'sentinel-company', { company }, lagSampler, gcPauses),
        }
      } finally {
        ledger.close()
      }
    }
    lagSampler.stop()
  } finally {
    if (opts.keep) report.workDir = workDir
    else rmSync(workDir, { recursive: true, force: true })
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const v = report.verifyAsync
    const lines = [
      `[measure] 源库=${report.source.file}（${(report.source.bytes / 1024 / 1024).toFixed(0)}MiB；复制到 ${report.copyDir} 用时 ${String(report.copyMs)}ms；node ${report.node}）`,
      `[measure] 行数：events=${String(report.rows.events)} events_chain=${String(report.rows.chain)}（链尾 seq=${String(report.rows.lastSeq)}）`,
      `[measure] verifyEventsChainAsync 总耗时 ${String(v.totalMs)}ms；批数 ${String(v.batches)}；计数查询 ${String(v.countQueriesMs)}ms；检查点写回 ${String(v.checkpointWriteMs)}ms`,
      `[measure] 单批同步段：p50 ${String(v.batchSyncMs.p50)}ms / p99 ${String(v.batchSyncMs.p99)}ms / max ${String(v.batchSyncMs.max)}ms；>100ms ${String(report.batchesOver.over100ms)} 批、>500ms ${String(report.batchesOver.over500ms)} 批、>1s ${String(report.batchesOver.over1000ms)} 批`,
      `[measure] 事件循环停顿：loop-lag max ${String(v.maxLagMs)}ms；monitorEventLoopDelay p50 ${String(v.loopDelay.p50)}ms / p99 ${String(v.loopDelay.p99)}ms / max ${String(v.loopDelay.max)}ms`,
      `[measure] GC：n=${String(v.gc.n)} p50 ${String(v.gc.p50 ?? 0)}ms / max ${String(v.gc.max ?? 0)}ms（${String(v.gc.maxKind ?? '-')}）/ 总 ${String(v.gc.sum ?? 0)}ms`,
      `[measure] 最慢 5 批：${report.slowestBatches.map((b) => `#${String(b.i)}=${String(b.ms)}ms`).join(' ')}`,
    ]
    if (report.profile !== undefined) {
      lines.push(`[measure] CPU profile 自耗时 top：${report.profile.topSelfTime.map((t) => `${t.frame}=${String(t.ms)}ms`).join('｜')}`)
    }
    for (const [name, st] of Object.entries(report.stream ?? {})) {
      lines.push(
        `[measure] streamEvents ${name} ${st.filter}：${String(st.count)} 行 tipSeq=${String(st.tipSeq)} 总 ${String(st.totalMs)}ms 让出 ${String(st.yields)} 次；` +
          `键扫描段 n=${String(st.keyScan.n)} p50 ${String(st.keyScan.p50)}ms / max ${String(st.keyScan.max)}ms；整行段 n=${String(st.rowBatches.n)} p50 ${String(st.rowBatches.p50)}ms / p99 ${String(st.rowBatches.p99)}ms / max ${String(st.rowBatches.max)}ms；` +
          `>100ms ${String(st.segmentsOver.over100ms)} 段、>500ms ${String(st.segmentsOver.over500ms)} 段；批长 p50 ${String(st.visitRows.p50)}/max ${String(st.visitRows.max)} 首 ${st.visitRows.first12.join(',')}；loop-lag max ${String(st.maxLagMs)}ms；GC max ${String(st.gcMaxMs)}ms`,
      )
    }
    process.stdout.write(`${lines.join('\n')}\n`)
  }
}

main().catch((err) => {
  process.stderr.write(`measure-chain-lag: 失败：${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
