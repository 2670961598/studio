#!/usr/bin/env node
/**
 * measure-boot-chain —— 台账启动期链校验耗时隔离测量（task-177；docs/quality/writer-fencing.md §9.1）
 *
 * 目的：冷启动归因的第一块已知大头是 openLedger 的同步全量链校验（117 万行实测 40.7s）。本脚本在
 * **隔离副本**上逐项计时，给出基线表；不碰源库（只读连接 + SQLite backup API 复制到临时目录）、不持
 * 写者锁、不起 daemon——生产库可直接作为 --db 传入。
 *
 * 测量项（均在副本上）：
 *   open-full          openLedger 缺省模式：ledger-open / ledger-migrate / chain-verify（同步全量）分段
 *   open-checkpoint    openLedger checkpoint-first（检查点有效）：同分段——chain-verify 应为毫秒级 delta
 *   verify-full        裸连接同步全量 verifyEventsChain：总耗时 + µs/行
 *   verify-delta       verifyEventsChainDelta（检查点在链尾，零新增行）
 *   verify-async       verifyEventsChainAsync（后台分批 1000 行、批间让出）：总耗时 + 50ms 采样窗最大事件循环停顿
 *   src-read           源库文件顺序读吞吐（MB/s；--read-src，只读）——判断磁盘冷读是否才是冷启动主因
 *
 * 用法：
 *   node scripts/ops/measure-boot-chain.mjs --db <ledger.sqlite> [--json] [--read-src] [--keep]
 *
 * 退出码：0=完成；1=参数错误/测量失败；2=检查点路径未走 delta（结论不成立，不得据此宣称去阻塞）。
 */
import { createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import {
  EVENTS_CHAIN_CHECKPOINT_KV_KEY,
  LATEST_VERSION,
  openLedger,
  openSqlite,
  readEventsChainCheckpoint,
  verifyEventsChain,
  verifyEventsChainAsync,
  verifyEventsChainDelta,
} from '../../packages/store/src/index.ts'

const EXIT = { ok: 0, failed: 1, notDelta: 2 }

function parseArgs(argv) {
  const opts = { db: undefined, json: false, readSrc: false, keep: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      process.stdout.write(
        '用法：node scripts/ops/measure-boot-chain.mjs --db <ledger.sqlite> [--json] [--read-src] [--keep]\n' +
          '  在隔离副本上计时 openLedger（缺省/checkpoint-first）、同步全量、delta、后台分批全量。\n',
      )
      process.exit(0)
    } else if (token === '--db') {
      opts.db = argv[i + 1]
      i += 1
    } else if (token === '--json') opts.json = true
    else if (token === '--read-src') opts.readSrc = true
    else if (token === '--keep') opts.keep = true
    else {
      process.stderr.write(`measure-boot-chain: 未知参数 ${token}\n`)
      process.exit(EXIT.failed)
    }
  }
  if (opts.db === undefined) {
    process.stderr.write('measure-boot-chain: 缺 --db <ledger.sqlite>\n')
    process.exit(EXIT.failed)
  }
  return opts
}

const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`)
const now = () => performance.now()

/** 50ms 采样窗最大事件循环停顿（与 daemon loop-lag 同法；drain 之后调用 stop() 取结果） */
function startLagSampler() {
  let maxLagMs = 0
  let last = Date.now()
  const timer = setInterval(() => {
    const at = Date.now()
    const drift = at - last - 50
    last = at
    if (drift > maxLagMs) maxLagMs = drift
  }, 50)
  return () => {
    clearInterval(timer)
    return maxLagMs
  }
}

function timeOpen(dbPath, opts) {
  const phases = {}
  const startedAt = now()
  const ledger = openLedger(dbPath, {
    ...opts,
    onTiming: (phase, ms) => {
      phases[phase] = Math.round(ms * 10) / 10
    },
  })
  const totalMs = now() - startedAt
  const result = { mode: ledger.chainVerification.mode, sinceSeq: ledger.chainVerification.sinceSeq, events: ledger.chainVerification.events, schemaVersion: ledger.version(), phases, totalMs: Math.round(totalMs * 10) / 10 }
  ledger.close()
  return result
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const srcPath = path.resolve(opts.db)
  const srcStat = statSync(srcPath)
  const workDir = mkdtempSync(path.join(tmpdir(), 'studio-measure-boot-chain-'))
  const copyPath = path.join(workDir, 'ledger-copy.sqlite')
  const report = { ok: false, source: { file: path.basename(srcPath), bytes: srcStat.size, mtime: srcStat.mtime.toISOString() }, node: process.version, measuredAt: new Date().toISOString() }

  try {
    // 0. 只读连接源库 → backup API 复制到临时目录（源库零写入；复制期间源库仍可被唯一写者正常追加）
    const copyStartedAt = now()
    const src = new DatabaseSync(srcPath, { readOnly: true })
    try {
      await backup(src, copyPath)
    } finally {
      src.close()
    }
    report.copyMs = Math.round(now() - copyStartedAt)

    if (opts.readSrc) {
      const readStartedAt = now()
      await new Promise((resolve, reject) => {
        createReadStream(srcPath)
          .on('data', () => {})
          .on('end', resolve)
          .on('error', reject)
      })
      const readMs = now() - readStartedAt
      report.srcRead = { ms: Math.round(readMs), mbPerSec: Math.round(srcStat.size / 1024 / 1024 / (readMs / 1000)) }
    }

    // A. 缺省模式（同步全量）
    const openFull = timeOpen(copyPath, {})
    report.openFull = openFull

    // 写检查点（以全量报告为锚）→ B. checkpoint-first
    const raw = openSqlite(copyPath)
    const fullStartedAt = now()
    const fullReport = verifyEventsChain(raw)
    const verifyFullMs = now() - fullStartedAt
    const seqRow = raw.prepare('SELECT MAX(seq) AS seq, COUNT(*) AS rows FROM events_chain').get()
    const eventRow = raw.prepare('SELECT COUNT(*) AS rows FROM events').get()
    raw.prepare('INSERT INTO daemon_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      EVENTS_CHAIN_CHECKPOINT_KV_KEY,
      JSON.stringify({ seq: fullReport.seq, tip: fullReport.tip, events: fullReport.events }),
    )
    const checkpoint = readEventsChainCheckpoint(raw)
    const deltaStartedAt = now()
    verifyEventsChainDelta(raw, checkpoint)
    const verifyDeltaMs = now() - deltaStartedAt
    const lagStop = startLagSampler()
    const asyncStartedAt = now()
    const asyncReport = await verifyEventsChainAsync(raw)
    const verifyAsyncMs = now() - asyncStartedAt
    const asyncMaxLagMs = lagStop()
    raw.close()
    report.rows = { events: Number(eventRow.rows), chainRows: Number(seqRow.rows), chainLastSeq: Number(seqRow.seq) }
    report.verifyFull = { ms: Math.round(verifyFullMs), usPerRow: Math.round((verifyFullMs * 1000) / Number(seqRow.rows)) }
    report.verifyDelta = { ms: Math.round(verifyDeltaMs), note: '检查点在链尾（零新增行）' }
    report.verifyAsync = { ms: Math.round(verifyAsyncMs), maxLagMs: asyncMaxLagMs, tipMatchesSync: asyncReport.tip === fullReport.tip }

    const openCheckpoint = timeOpen(copyPath, { chainVerification: 'checkpoint-first' })
    report.openCheckpoint = openCheckpoint
    report.checkpointFastPath = openCheckpoint.mode === 'delta'
    report.schema = { latest: LATEST_VERSION }
    report.ok = openCheckpoint.mode === 'delta'
  } finally {
    if (opts.keep) report.workDir = workDir
    else rmSync(workDir, { recursive: true, force: true })
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const r = report
    const lines = [
      `[measure] 源库=${r.source.file}（${(r.source.bytes / 1024 / 1024).toFixed(0)}MiB，复制 ${fmtMs(r.copyMs)}；node ${r.node}）`,
      `[measure] 行数：events=${r.rows.events} events_chain=${r.rows.chainRows}（链尾 seq=${r.rows.chainLastSeq}）`,
      `[measure] openLedger 缺省（同步全量）：总 ${fmtMs(r.openFull.totalMs)}＝open ${fmtMs(r.openFull.phases['ledger-open'])} ＋ migrate ${fmtMs(r.openFull.phases['ledger-migrate'])} ＋ chain-verify ${fmtMs(r.openFull.phases['chain-verify'])}（mode=${r.openFull.mode}）`,
      `[measure] openLedger checkpoint-first：总 ${fmtMs(r.openCheckpoint.totalMs)}＝open ${fmtMs(r.openCheckpoint.phases['ledger-open'])} ＋ migrate ${fmtMs(r.openCheckpoint.phases['ledger-migrate'])} ＋ chain-verify ${fmtMs(r.openCheckpoint.phases['chain-verify'])}（mode=${r.openCheckpoint.mode}）`,
      `[measure] verifyEventsChain（裸连接同步全量）：${fmtMs(r.verifyFull.ms)}（${r.verifyFull.usPerRow}µs/行）`,
      `[measure] verifyEventsChainDelta（链尾检查点）：${r.verifyDelta.ms}ms`,
      `[measure] verifyEventsChainAsync（后台分批）：${fmtMs(r.verifyAsync.ms)}，事件循环最大停顿 ${r.verifyAsync.maxLagMs}ms，tip 与同步一致=${r.verifyAsync.tipMatchesSync}`,
    ]
    if (r.srcRead) lines.push(`[measure] 源库顺序读：${fmtMs(r.srcRead.ms)}（${r.srcRead.mbPerSec} MiB/s，页缓存状态未知——非冷读口径）`)
    lines.push(r.ok ? '[measure] OK：检查点有效时开库走 delta（不做同步全量）' : '[measure] FAIL：checkpoint-first 未走 delta')
    process.stdout.write(`${lines.join('\n')}\n`)
  }
  process.exit(report.ok ? EXIT.ok : EXIT.notDelta)
}

main().catch((err) => {
  process.stderr.write(`measure-boot-chain: 失败：${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(EXIT.failed)
})
