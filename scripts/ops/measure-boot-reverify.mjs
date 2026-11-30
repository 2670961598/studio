#!/usr/bin/env node
/**
 * measure-boot-reverify —— boot 场景「后台全量链复核 ∥ 哨兵事件索引冷重建」隔离复现与归因（task-182）
 *
 * 现场（2026-11-30 20:12 第四次重部署，stable c7de611e）：boot 3.6s 后首拍哨兵索引流式重建 140.1s，同窗后台全量
 * 复核首跑撞 120s 预算（timed-out）→ 退避 120s → 重试 24.0s verified → health 288s（guardian 240s 宽限后累计 4 次 503）。
 * 本脚本在**隔离副本**上以生产同一组件（chain-snapshot 读取器＋verifyEventsChainAsync＋streamEvents＋事件索引累积器）
 * 复现该场景并逐批归因（docs/quality/writer-fencing.md §9.8；docs/quality/event-loop-stall-bound.md）。
 *
 * 不碰源库（只读连接＋SQLite backup API）、不起 daemon、不持源库写者锁；副本上 openLedger checkpoint-first（与 serve 同）。
 *
 * 场景（--order）：
 *   interleaved（缺省＝生产）：boot kick 复核的同时首拍索引重建（同一事件循环、同一连接交错）
 *   chain-first：复核独占到收尾，再起索引重建（对照：独占耗时）
 *   index-first：索引重建独占到收尾，再 boot kick 复核（对照：页热/堆稳后的复核耗时）
 *   worker：修复面实测——生产同一派发策略 createFullChainVerifier（≥5 万行走 store verifyEventsChainInWorker：
 *          worker_threads 只读连接上跑同一 verifyEventsChainAsync），索引重建在主线程——真并行；批内计量不适用
 *
 * 观测：每批同步段（注入 yieldControl：相邻两次让出之间＝一批查询＋哈希/累积的同步时长）与批间等待（别处占用的
 * 事件循环份额）；GC 条目（kind/时长/时刻）；loop-lag（50ms 采样漂移）；1s 时间线（批进度/堆）。
 * healthz 建模：ok ＝ 链摘要 ok ∧ 首拍完成（索引重建收尾）——healthOkAt=max(两者)。
 *
 * 用法：node scripts/ops/measure-boot-reverify.mjs --db <ledger.sqlite> [--copy-dir <dir>] [--order interleaved|chain-first|index-first|worker]
 *       [--budget-ms 120000] [--backoff-ms 5000] [--json] [--keep]
 *   --copy-dir  已有副本目录（复用省去 backup；缺省新建 os.tmpdir()/studio-boot-reverify-*；--keep 保留）
 * 退出码：0=完成；1=参数错误/测量失败；2=未走 delta（开库检查点路径不成立，结论不成立）。
 */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PerformanceObserver, performance } from 'node:perf_hooks'
import { DatabaseSync, backup } from 'node:sqlite'
import { openLedger, verifyEventsChainAsync } from '../../packages/store/src/index.ts'
import { createChainSnapshotReader } from '../../apps/daemon/src/assembly/serve/liveness/chain-snapshot.ts'
import { createFullChainVerifier } from '../../apps/daemon/src/assembly/serve/liveness/chain-full-verifier.ts'
import { createEventIndexAccumulator } from '../../apps/daemon/src/engine/sentinel/events-index.ts'

const ORDERS = ['interleaved', 'chain-first', 'index-first', 'worker']

function parseArgs(argv) {
  const opts = { db: undefined, copyDir: undefined, order: 'interleaved', budgetMs: 120_000, backoffMs: 5_000, json: false, keep: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--json') opts.json = true
    else if (token === '--keep') opts.keep = true
    else if (['--db', '--copy-dir', '--order', '--budget-ms', '--backoff-ms'].includes(token)) {
      const value = argv[i + 1]
      if (value === undefined) fail(`${token} 缺值`)
      if (token === '--db') opts.db = value
      else if (token === '--copy-dir') opts.copyDir = value
      else if (token === '--order') opts.order = value
      else if (token === '--budget-ms') opts.budgetMs = Number(value)
      else opts.backoffMs = Number(value)
      i += 1
    } else fail(`未知参数 ${token}`)
  }
  if (opts.db === undefined) fail('缺 --db <ledger.sqlite>')
  if (!ORDERS.includes(opts.order)) fail(`--order 须为 ${ORDERS.join('|')}`)
  if (!Number.isInteger(opts.budgetMs) || opts.budgetMs < 1000) fail('--budget-ms 须是 ≥1000 的整数')
  if (!Number.isInteger(opts.backoffMs) || opts.backoffMs < 0) fail('--backoff-ms 须是 ≥0 的整数')
  return opts
}

function fail(message) {
  process.stderr.write(`measure-boot-reverify: ${message}\n`)
  process.exit(1)
}

function stats(values) {
  if (values.length === 0) return { n: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return {
    n: sorted.length,
    p50: Math.round(at(0.5) * 10) / 10,
    p99: Math.round(at(0.99) * 10) / 10,
    max: Math.round(sorted[sorted.length - 1] * 10) / 10,
    sum: Math.round(sorted.reduce((a, b) => a + b, 0)),
    over100: sorted.filter((v) => v > 100).length,
    over500: sorted.filter((v) => v > 500).length,
  }
}

/** 任务级计量：sync=该任务一批同步段时长；wait=批间让出到恢复的等待（别处＋GC 占用的循环份额） */
function createTaskMeter(label) {
  const m = { label, batches: 0, syncMs: [], waitMs: [], lastResume: performance.now() }
  m.yieldControl = () =>
    new Promise((resolve) => {
      const now = performance.now()
      m.syncMs.push(now - m.lastResume)
      m.batches += 1
      setImmediate(() => {
        const at = performance.now()
        m.waitMs.push(at - now)
        m.lastResume = at
        resolve()
      })
    })
  m.resume = () => {
    m.lastResume = performance.now()
  }
  return m
}

const round = (v) => Math.round(v)

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const srcPath = path.resolve(opts.db)
  const copyStartedAt = performance.now()
  let workDir = opts.copyDir !== undefined ? path.resolve(opts.copyDir) : mkdtempSync(path.join(tmpdir(), 'studio-boot-reverify-'))
  if (opts.copyDir === undefined) {
    await backup(new DatabaseSync(srcPath, { readOnly: true }), path.join(workDir, 'ledger.sqlite')).finally(() => undefined)
  }
  const copyPath = path.join(workDir, 'ledger.sqlite')
  if (!existsSync(copyPath)) fail(`副本缺失：${copyPath}`)
  const copyMs = round(performance.now() - copyStartedAt)

  const ledger = openLedger(copyPath, { chainVerification: 'checkpoint-first' })
  if (ledger.chainVerification.mode !== 'delta') {
    process.stderr.write('measure-boot-reverify: 开库未走 delta（检查点路径不成立，结论不成立）\n')
    ledger.close()
    process.exit(2)
  }
  const company = String(ledger.db.prepare('SELECT company FROM events ORDER BY rowid LIMIT 1').get().company)

  // —— 观测面 ——
  const t0 = performance.now()
  const since = () => round(performance.now() - t0)
  const gcEntries = []
  const gcObserver = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) gcEntries.push({ kind: e.detail?.kind ?? e.kind, ms: e.duration, at: round(e.startTime - t0) })
  })
  gcObserver.observe({ entryTypes: ['gc'] })
  let maxLagMs = 0
  let lastTick = performance.now()
  const lagTimer = setInterval(() => {
    const now = performance.now()
    maxLagMs = Math.max(maxLagMs, now - lastTick - 50)
    lastTick = now
  }, 50)
  const timeline = []
  const chain = createTaskMeter('chain')
  const index = createTaskMeter('index')
  const applyMs = []
  let indexDoneAt = null
  let chainOkAt = null
  const sampler = setInterval(() => {
    timeline.push({ t: since(), chainBatches: chain.batches, chainSync: round(chain.syncMs.reduce((a, b) => a + b, 0)), chainWait: round(chain.waitMs.reduce((a, b) => a + b, 0)), indexBatches: index.batches, indexSync: round(index.syncMs.reduce((a, b) => a + b, 0)), applySum: round(applyMs.reduce((a, b) => a + b, 0)), gc: round(gcEntries.reduce((a, g) => a + g.ms, 0)), heapMB: round(process.memoryUsage().heapUsed / 2 ** 20) })
  }, 1_000)

  // —— 组件：生产同一读取器（预算/中止/退避/重试）＋同一索引重建体 ——
  const reverify = []
  const runChain = (db, signal) => {
    chain.resume()
    const startedAt = performance.now()
    const metered = chain
    // worker 场景＝修复面本体（生产同一派发策略；小库回退主线程）；其余场景＝修复前主线程分批让出（计量）
    const p = opts.order === 'worker' ? fullVerifier(db, signal) : verifyEventsChainAsync(db, { signal, yieldControl: metered.yieldControl })
    return p.then(
      (r) => {
        reverify.push({ outcome: 'verified', wallMs: round(performance.now() - startedAt) })
        return r
      },
      (err) => {
        reverify.push({ outcome: String(err?.subcause ?? err?.message ?? err), wallMs: round(performance.now() - startedAt) })
        throw err
      },
    )
  }
  const fullVerifier = createFullChainVerifier({ dbPath: copyPath, log: (l) => process.stderr.write(`[measure] ${l}\n`), errorLine: (l) => process.stderr.write(`[measure] ${l}\n`) })
  const reader = createChainSnapshotReader(ledger, {
    verifyTimeoutMs: opts.budgetMs,
    retryBackoffMs: opts.backoffMs,
    log: () => undefined,
    errorLine: () => undefined,
    verifyFull: runChain,
  })
  const rebuildIndex = async () => {
    index.resume()
    const startedAt = performance.now()
    const acc = createEventIndexAccumulator()
    const r = await ledger.streamEvents({ company }, (batch) => {
      const a = performance.now()
      acc.applyEvents(batch)
      applyMs.push(performance.now() - a)
    }, { yieldControl: index.yieldControl })
    indexDoneAt = { at: since(), wallMs: round(performance.now() - startedAt), rows: r.count, yields: r.yields, heapMB: round(process.memoryUsage().heapUsed / 2 ** 20) }
    return acc
  }
  let probeOkAt = null
  const probe = () => {
    reader()
    if (probeOkAt === null && reader().ok) probeOkAt = since()
  }

  // —— 场景编排 ——
  let indexPromise
  if (opts.order === 'index-first') {
    indexPromise = rebuildIndex()
    await indexPromise
    probe()
  } else {
    probe() // boot kick（与 run.ts chain-kick 同位：首拍之前）
    if (opts.order !== 'chain-first') indexPromise = rebuildIndex() // 首拍 collectPhase → eventIndexOf 冷重建
  }
  if (opts.order === 'chain-first') {
    while (reader().ok !== true) {
      await sleep(200)
      probe()
    }
    indexPromise = rebuildIndex()
  }
  const probeTimer = setInterval(probe, 1_000)
  await (indexPromise ?? Promise.resolve())
  const deadline = performance.now() + opts.budgetMs * 3 + 30_000
  while (reader().ok !== true && performance.now() < deadline) await sleep(200)
  clearInterval(probeTimer)
  clearInterval(sampler)
  clearInterval(lagTimer)
  if (probeOkAt === null && reader().ok) probeOkAt = since()

  const gcByKind = {}
  for (const g of gcEntries) gcByKind[String(g.kind)] = round((gcByKind[String(g.kind)] ?? 0) + g.ms)
  const report = {
    order: opts.order,
    budgetMs: opts.budgetMs,
    node: process.version,
    source: { file: path.basename(srcPath), bytes: statSync(srcPath).size },
    copyMs,
    open: { mode: ledger.chainVerification.mode, sinceSeq: ledger.chainVerification.sinceSeq },
    chain: { batches: chain.batches, sync: stats(chain.syncMs), wait: stats(chain.waitMs) },
    index: indexDoneAt === null ? null : { ...indexDoneAt, batches: index.batches, sync: stats(index.syncMs), wait: stats(index.waitMs), apply: stats(applyMs) },
    reverify,
    healthModel: { chainOkAt: probeOkAt, indexDoneAt: indexDoneAt?.at ?? null, healthOkAt: probeOkAt === null ? null : Math.max(probeOkAt, indexDoneAt?.at ?? 0) },
    gc: { entries: gcEntries.length, totalMs: round(gcEntries.reduce((a, g) => a + g.ms, 0)), maxMs: round(Math.max(0, ...gcEntries.map((g) => g.ms))), byKindMs: gcByKind, timeline10s: bucket(gcEntries, 10_000) },
    loopLagMaxMs: round(maxLagMs),
    timeline10s: timeline.filter((_, i) => i % 10 === 0),
  }
  ledger.close()
  if (!opts.keep && opts.copyDir === undefined) rmSync(workDir, { recursive: true, force: true })
  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else process.stdout.write(render(report, workDir))
}

function bucket(entries, widthMs) {
  const out = {}
  for (const g of entries) {
    const k = `${String(Math.floor(g.at / widthMs) * 10)}s`
    out[k] = round((out[k] ?? 0) + g.ms)
  }
  return out
}

function render(r, workDir) {
  const c = r.chain
  const i = r.index
  const lines = [
    `[measure] order=${r.order} node=${r.node} 开库 mode=${r.open.mode} sinceSeq=${String(r.open.sinceSeq)} copy=${String(r.copyMs)}ms${workDir}`,
    (c.batches === 0 ? '[measure] 复核批次：worker 场景批内计量不适用（校验在 worker 线程；收尾见下行）' : `[measure] 复核批次 n=${String(c.batches)} 同步段 p50 ${String(c.sync.p50)}ms / p99 ${String(c.sync.p99)}ms / max ${String(c.sync.max)}ms（合计 ${String(c.sync.sum)}ms；>100ms ${String(c.sync.over100 ?? 0)} 段）；批间等待合计 ${String(c.wait.sum)}ms（max ${String(c.wait.max)}ms）`),
    `[measure] 复核收尾：${r.reverify.map((x) => `${x.outcome}@${String(x.wallMs)}ms`).join(' → ')}`,
    i === null
      ? '[measure] 索引重建：未完成'
      : `[measure] 索引重建：${String(i.rows)} 行 yields=${String(i.yields)} 耗时 ${String(i.wallMs)}ms（收尾于 +${String(i.at)}ms；堆 ${String(i.heapMB)}MB）；同步段 n=${String(i.batches)} p50 ${String(i.sync.p50)}ms / max ${String(i.sync.max)}ms（合计 ${String(i.sync.sum)}ms）；applyEvents 合计 ${String(i.apply.sum)}ms / max ${String(i.apply.max)}ms；等待合计 ${String(i.wait.sum)}ms`,
    `[measure] GC：${String(r.gc.entries)} 次 合计 ${String(r.gc.totalMs)}ms（max ${String(r.gc.maxMs)}ms）按类 ${JSON.stringify(r.gc.byKindMs)}；loop-lag max ${String(r.loopLagMaxMs)}ms`,
    `[measure] GC 按 10s 桶（ms）：${JSON.stringify(r.gc.timeline10s)}`,
    `[measure] healthz 建模：链 ok @${String(r.healthModel.chainOkAt)}ms，首拍完成 @${String(r.healthModel.indexDoneAt)}ms → health ok @${String(r.healthModel.healthOkAt)}ms`,
    `[measure] 时间线（每 10s；t / chain批 / chain同步ms / chain等待ms / index批 / index同步ms / apply合计ms / GC累计ms / 堆MB）：`,
    ...r.timeline10s.map((s) => `  ${String(s.t).padStart(5)} ${String(s.chainBatches).padStart(5)} ${String(s.chainSync).padStart(6)} ${String(s.chainWait).padStart(6)} ${String(s.indexBatches).padStart(5)} ${String(s.indexSync).padStart(6)} ${String(s.applySum).padStart(6)} ${String(s.gc).padStart(6)} ${String(s.heapMB).padStart(5)}`),
  ]
  return `${lines.join('\n')}\n`
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

main().catch((err) => {
  process.stderr.write(`measure-boot-reverify: 失败：${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
