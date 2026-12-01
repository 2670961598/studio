/**
 * serve/liveness/chain-full-verifier —— task-182：后台全量链校验派发策略（大库走 worker_threads）
 *
 * 依据：docs/quality/writer-fencing.md §9.8（boot-reverify 派发、guardian 计数口径与时限对齐）、
 * docs/quality/event-loop-stall-bound.md §6-1（已登记限制：流式重建与异步链校验同事件循环）。
 *
 * 覆盖：
 *   1. 派发：行数 < 阈 → 主线程分批让出（task-175 原路径，dbPath 无效也不受影响）；行数 ≥ 阈 → worker
 *      （日志带 worker_threads 完成行；报告 === 同步 verifyEventsChain）；
 *   2. worker 基础设施失败 ≠ 链结论：只读开库失败 → 回退主线程（同一判据）——好库照常 verified；坏库照常判负且
 *      subcause 与主线程版逐字相同（不锁存成「worker 错」、不降级）；
 *   3. 慢复核路径稳定性（首跑超时根因的最小复现）：主线程被「首拍式」同步段占满（每轮事件循环阻塞 190ms）期间——
 *      主线程分批版每个批至少要等一轮 → 必然拖过预算（timed-out）；worker 派发版同一预算内 verified；
 *   4. 集成「首跑超时 → 重试成功 → health 期限」：真读取器＋真 healthz 判定（buildHealthz）＋真时钟，guardian
 *      计数模型同 guardian.mjs 口径（宽限内不探测＝不计败；宽限满后每次 503 计 1 连败；连败达 N 即重启）：
 *      reasons 序列 chain-verifying → chain-verify-timeout → 200；退避内不重启；宽限 ≥「预算＋退避＋重试」
 *      整路径 → 计败 0；宽限过短 → 连败达 N（会被重启）——时限必须按整路径对齐。
 *
 * 变异口径（逐条转红后复原）：
 *   - 派发不看行数/总走主线程 → 用例 1（worker 日志）转红、用例 3 转红（worker 版也 timed-out）；
 *   - worker 失败直接抛出/锁存（不回退）→ 用例 2 转红；回退时吞掉判负 → 用例 2 坏库分支转红；
 *   - 读取器去重试（超时后不再起 retry-after-timeout）→ 用例 4 转红（永不 200）；
 *   - 超时不退避（退避内即重试）→ 用例 4 转红（退避内 calls 应恒为 1）；
 *
 * 隔离：临时目录真文件库＋真实写者围栏（openLedgerWriter）；不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  openLedger,
  openLedgerWriter,
  verifyEventsChain,
  verifyEventsChainAsync,
  type EventsChainReport,
  type FencedLedger,
} from '@studio-next/store'
import { buildHealthz } from '../../../../src/assembly/api/healthz.ts'
import {
  CHAIN_VERIFY_WORKER_MIN_ROWS,
  createFullChainVerifier,
} from '../../../../src/assembly/serve/liveness/chain-full-verifier.ts'
import {
  createChainSnapshotReader,
  type ChainSnapshotReader,
  type FullChainVerifier,
} from '../../../../src/assembly/serve/liveness/chain-snapshot.ts'

const T0 = 1_700_000_000_000
const KV_KEY = 'events.chain.checkpoint'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const eventId = (i: number): string => `01J${String(i).padStart(23, '0')}`
const record = (i: number) => ({ id: eventId(i), ts: T0 + i, company: 'demo', issue: 'T-182', event: 'HEARTBEAT', actor: 'daemon', attempt: 1, level: 1, dept: 'departments/工程部', tokens: { input: 0 } })

let k = 0

/** 小库：受围栏写者直接追加 */
function openWriter(tag: string, rows: number): FencedLedger {
  const dir = mkdtempSync(path.join(tmpdir(), `sn-chain-full-${tag}-`))
  dirs.push(dir)
  const ledger = openLedgerWriter(path.join(dir, 'ledger.sqlite'))
  for (let i = 0; i < rows; i += 1) {
    k += 1
    expect(ledger.appendEvent(record(k)).appended).toBe(true)
  }
  return ledger
}

/** 大库：先建 schema，批量直插 events，再由正规打开路径补链（openLedger→anchorEventsChain）＋取围栏 */
function openBigWriter(tag: string, rows: number): { ledger: FencedLedger; dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), `sn-chain-full-${tag}-`))
  dirs.push(dir)
  const dbPath = path.join(dir, 'ledger.sqlite')
  openLedger(dbPath).close()
  const raw = new DatabaseSync(dbPath)
  raw.exec('BEGIN')
  const stmt = raw.prepare('INSERT INTO events (id, ts, company, issue, event, actor, attempt, level, dept, tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  for (let i = 0; i < rows; i += 1) {
    const rec = record(k + i + 1)
    stmt.run(rec.id, rec.ts, rec.company, rec.issue, rec.event, rec.actor, rec.attempt, rec.level, rec.dept, '{}')
  }
  raw.exec('COMMIT')
  raw.close()
  k += rows
  return { ledger: openLedgerWriter(dbPath), dbPath }
}

function tamperEvent(ledger: FencedLedger, id: string): void {
  ledger.db.exec('DROP TRIGGER trg_events_no_update')
  ledger.db.prepare("UPDATE events SET note = 'tampered' WHERE id = ?").run(id)
}

const checkpointOf = (ledger: FencedLedger): string | null => ledger.kvGet(KV_KEY)

/** 主线程「首拍式」占用：每轮事件循环同步阻塞 blockMs 再排下一轮；返回停机句柄与计数 */
function startMainThreadHog(blockMs: number): { ticks: () => number; stop: () => void } {
  let ticks = 0
  let active = true
  const loop = (): void => {
    if (!active) return
    ticks += 1
    const until = performance.now() + blockMs
    while (performance.now() < until) {
      /* 同步段：模拟首拍索引重建/全表物化对事件循环的占用 */
    }
    setImmediate(loop)
  }
  setImmediate(loop)
  return { ticks: () => ticks, stop: () => { active = false } }
}

/** healthz 判定（tick 前进；只看链面）——与 /healthz 处理链同一函数 */
const health = (snapshot: ReturnType<ChainSnapshotReader>): { status: 200 | 503; reasons: readonly string[] } => {
  const report = buildHealthz({
    pid: process.pid,
    startedAt: snapshot.checkedAt - 10_000,
    now: snapshot.checkedAt,
    tick: { seq: 3, count: 3, lastAt: snapshot.checkedAt, tickMs: 1_000 },
    chain: snapshot,
  })
  return { status: report.status, reasons: report.body.reasons }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('全量链校验派发策略（task-182；§9.8）', () => {
  it('派发：行数 < 阈 → 主线程分批让出（dbPath 无效亦不受影响）；行数 ≥ 阈 → worker（完成日志；报告 === verifyEventsChain）', async () => {
    expect(CHAIN_VERIFY_WORKER_MIN_ROWS).toBe(50_000)
    // 小库：阈用缺省（5 万）→ 主线程；dbPath 指向不存在的文件也必须成功（没起 worker）
    const small = openWriter('dispatch-small', 40)
    const logsSmall: string[] = []
    try {
      const smallVerifier = createFullChainVerifier({ dbPath: path.join(tmpdir(), 'sn-chain-full-missing', 'ledger.sqlite'), log: (l) => logsSmall.push(l), errorLine: (l) => logsSmall.push(l) })
      expect(await smallVerifier(small.db, new AbortController().signal)).toEqual(verifyEventsChain(small.db))
      expect(logsSmall.some((l) => l.includes('worker_threads 完成'))).toBe(false)
      expect(logsSmall.some((l) => l.includes('worker 不可用'))).toBe(false)
    } finally {
      small.close()
    }
    // 大库：阈调小 → worker；报告与同步版逐字段一致
    const big = openBigWriter('dispatch-big', 3_000)
    const logs: string[] = []
    try {
      const verifier = createFullChainVerifier({ dbPath: big.dbPath, minRows: 1_000, log: (l) => logs.push(l), errorLine: (l) => logs.push(l) })
      expect(await verifier(big.ledger.db, new AbortController().signal)).toEqual(verifyEventsChain(big.ledger.db))
      expect(logs.filter((l) => l.includes('worker_threads 完成：events_chain=3000 行')).length).toBe(1)
      expect(logs.some((l) => l.includes('worker 不可用'))).toBe(false)
    } finally {
      big.ledger.close()
    }
  })

  it('阈值边界钉死：rows == minRows → worker；rows == minRows−1 → 主线程（变异 < → <= 两向都转红）', async () => {
    const expectDispatch = async (rows: number): Promise<{ worker: boolean; report: EventsChainReport }> => {
      const { ledger, dbPath } = openBigWriter(`boundary-${String(rows)}`, rows)
      const logs: string[] = []
      try {
        const verifier = createFullChainVerifier({ dbPath, minRows: 1_000, log: (l) => logs.push(l), errorLine: (l) => logs.push(l) })
        const report = await verifier(ledger.db, new AbortController().signal)
        expect(report).toEqual(verifyEventsChain(ledger.db))
        expect(logs.some((l) => l.includes('worker 不可用'))).toBe(false)
        return { worker: logs.some((l) => l.includes('worker_threads 完成')), report }
      } finally {
        ledger.close()
      }
    }
    const atThreshold = await expectDispatch(1_000)
    expect(atThreshold.worker).toBe(true) // rows == minRows：恰在阈上 → worker（变异 rows <= minRows 转红）
    expect(atThreshold.report.events).toBe(1_000)
    const belowThreshold = await expectDispatch(999)
    expect(belowThreshold.worker).toBe(false) // rows == minRows−1：阈下 → 主线程（变异阈值再下移一格转红）
    expect(belowThreshold.report.events).toBe(999)
  })

  it('worker 基础设施失败 ≠ 链结论：只读开库失败 → 回退主线程（同一判据）：好库 verified；坏库照常判负且 subcause 与主线程版逐字相同', async () => {
    const badPath = path.join(tmpdir(), 'sn-chain-full-missing', 'ledger.sqlite')
    const good = openBigWriter('fallback-good', 1_500)
    const errors: string[] = []
    try {
      const verifier = createFullChainVerifier({ dbPath: badPath, minRows: 1_000, log: () => undefined, errorLine: (l) => errors.push(l) })
      expect(await verifier(good.ledger.db, new AbortController().signal)).toEqual(verifyEventsChain(good.ledger.db))
      expect(errors.filter((l) => l.includes('回退主线程分批让出')).length).toBe(1)
      expect(errors[0]).toContain('只读开库失败')
    } finally {
      good.ledger.close()
    }
    // 坏库（旧前缀一行被改）：回退后的主线程校验必须照常判负——锁存的是链结论，不是「worker 错」
    const bad = openBigWriter('fallback-bad', 1_500)
    try {
      tamperEvent(bad.ledger, eventId(k - 100))
      let inThread: unknown
      await verifyEventsChainAsync(bad.ledger.db).then(undefined, (err: unknown) => { inThread = err })
      const verifier = createFullChainVerifier({ dbPath: badPath, minRows: 1_000, log: () => undefined, errorLine: () => undefined })
      const viaFallback = await verifier(bad.ledger.db, new AbortController().signal).then(undefined, (err: unknown) => err)
      expect(viaFallback).toBeInstanceOf(Error)
      expect((viaFallback as Error).message).toBe((inThread as Error).message)
      expect((viaFallback as { subcause?: string }).subcause).toBe((inThread as { subcause?: string }).subcause)
      expect((viaFallback as { subcause?: string }).subcause).not.toBe('store/events-chain:verify-aborted')
    } finally {
      bad.ledger.close()
    }
  })

  it('慢复核路径稳定性：主线程被首拍式同步段占满（每轮阻塞 190ms）——主线程分批版必拖过预算（timed-out）；worker 派发版同一预算内 verified', async () => {
    // 45000 行＝45 批＋反向覆盖核对 12 步＝57 次让出：主线程版每次让出至少等一轮 hog（190ms）→ ≥10.8s（负载下只增不减）；
    // 预算 8s → 必超时（≥1.35× 余量）。worker 独立线程不受 hog 牵制（起线程＋校验 ≈1.5s，满载机器 ≤3s）→ 预算内
    // verified（≥2.7× 余量）。task-189：预算原 5s（worker 侧仅 1.7× 余量）在并行宽跑红过 1 次（worker 起线程＋校验被
    // 满载拖过 5s ⇒ timed-out）；主线程下界 ≥10.8s 对 8s 仍成立，覆盖不变。
    const ROWS = 45_000
    const BUDGET_MS = 8_000
    const { ledger, dbPath } = openBigWriter('hog', ROWS)
    const hog = startMainThreadHog(190)
    try {
      // ① 修复前形态：主线程分批让出（读取器缺省校验器）
      const before = createChainSnapshotReader(ledger, { verifyTimeoutMs: BUDGET_MS, log: () => undefined, errorLine: () => undefined })
      expect(before()).toMatchObject({ ok: false, verifying: true })
      await before.idle()
      expect(before()).toMatchObject({ ok: false, verifying: false, timedOutAt: expect.any(Number) })
      expect(before.state().latchedError).toBeUndefined() // 超时不是链结论
      before.dispose()
      // ② 修复后形态：同一预算、同一 hog，全量复核派发 worker（结论只看快照：ok=true/mode=full/timedOutAt=null——
      //    onReverifySettled 只在 boot-reverify 类原因回报，本例原因是 checkpoint-missing，不走该钩子）
      const after = createChainSnapshotReader(ledger, {
        verifyTimeoutMs: BUDGET_MS,
        verifyFull: createFullChainVerifier({ dbPath, minRows: 1_000, log: () => undefined, errorLine: () => undefined }),
        log: () => undefined,
        errorLine: () => undefined,
      })
      expect(hog.ticks()).toBeGreaterThan(10) // hog 确在占主线程
      expect(after()).toMatchObject({ ok: false, verifying: true })
      await after.idle()
      expect(after()).toMatchObject({ ok: true, mode: 'full', events: ROWS, verifying: false, timedOutAt: null })
      expect(after.state().latchedError).toBeUndefined()
      expect(after()).toMatchObject({ tipPrefix: verifyEventsChain(ledger.db).tip.slice(0, 12) })
    } finally {
      hog.stop()
      ledger.close()
    }
  }, 60_000)

  it('集成「首跑超时 → 重试成功 → health 期限」：chain-verifying → chain-verify-timeout → 200；退避内不重启；宽限 ≥ 整路径计败 0、宽限过短连败达 N（会被重启）', async () => {
    const ledger = openWriter('deadline', 3)
    const BUDGET_MS = 150
    const BACKOFF_MS = 150
    let calls = 0
    // 首跑＝「不响应中止」的挂起校验（模拟首拍交织把复核拖过预算）；重试＝真实分批校验
    const verifyFull: FullChainVerifier = (db, signal): Promise<EventsChainReport> => {
      calls += 1
      return calls === 1 ? new Promise<EventsChainReport>(() => undefined) : verifyEventsChainAsync(db, { signal })
    }
    const reader = createChainSnapshotReader(ledger, { verifyTimeoutMs: BUDGET_MS, retryBackoffMs: BACKOFF_MS, verifyFull, log: () => undefined, errorLine: () => undefined })
    try {
      const startedAt = performance.now()
      const probes = [
        { label: '宽限 ≥ 整路径（900ms）', graceMs: 900, intervalMs: 10, failuresBeforeRestart: 3, failures: 0, restartedAt: undefined as number | undefined },
        { label: '宽限过短（60ms，N=5，间隔 10ms → 最早重启 100ms）', graceMs: 60, intervalMs: 10, failuresBeforeRestart: 5, failures: 0, restartedAt: undefined as number | undefined },
      ]
      let nextProbeAt = 0
      const samples: Array<{ at: number; status: 200 | 503; reasons: readonly string[] }> = []
      let okAt: number | undefined
      let callsAtBackoffEnd = -1
      while (okAt === undefined && performance.now() - startedAt < 5_000) {
        const now = performance.now() - startedAt
        const view = reader()
        const h = health(view)
        if (now >= nextProbeAt) {
          nextProbeAt = now + 10
          samples.push({ at: now, status: h.status, reasons: h.reasons })
          for (const p of probes) {
            if (p.restartedAt !== undefined) continue
            if (h.status === 503) {
              if (now >= p.graceMs) p.failures += 1
            } else {
              p.failures = 0
            }
            if (p.failures >= p.failuresBeforeRestart) p.restartedAt = now
          }
        }
        if (view.ok) {
          // 转绿时刻的判定也入样本（探测节拍与转绿可能落在同一 10ms 窗：末样本必须是 200）
          samples.push({ at: now, status: h.status, reasons: h.reasons })
          okAt = now
        }
        // 退避窗口内：不重启校验（超时不退避变异在此转红）
        if (now >= BUDGET_MS && now < BUDGET_MS + BACKOFF_MS - 20) callsAtBackoffEnd = Math.max(callsAtBackoffEnd, calls)
        await sleep(5)
      }
      expect(okAt).toBeDefined()
      const first503Verifying = samples.find((s) => s.status === 503 && s.reasons.includes('chain-verifying'))
      const timeoutSample = samples.find((s) => s.status === 503 && s.reasons.includes('chain-verify-timeout'))
      expect(first503Verifying).toBeDefined()
      expect(timeoutSample).toBeDefined()
      expect(timeoutSample!.at).toBeGreaterThan(BUDGET_MS - 30)
      expect(samples[samples.length - 1]).toMatchObject({ status: 200, reasons: [] })
      expect(callsAtBackoffEnd).toBe(1) // 退避内不重启
      expect(calls).toBe(2)
      const long = probes[0]!
      const short = probes[1]!
      expect(long.restartedAt).toBeUndefined()
      expect(long.failures).toBe(0) // 宽限覆盖整路径：计败 0（chain-verifying/chain-verify-timeout 均在宽限内）
      expect(short.restartedAt).toBeDefined() // 宽限过短：连败达 N——合法慢启动会被 guardian 杀
      expect(short.restartedAt!).toBeLessThan(okAt!)
      expect(okAt!).toBeLessThan(BUDGET_MS + BACKOFF_MS + 400) // 整路径 ≈ 预算＋退避＋重试（毫秒级）
      expect(reader()).toMatchObject({ ok: true, mode: 'full', events: 3, timedOutAt: null })
      expect(checkpointOf(ledger)).not.toBe(null)
    } finally {
      reader.dispose()
      ledger.close()
    }
  }, 30_000)
})
