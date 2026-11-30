/**
 * serve/liveness/chain-snapshot —— task-177：开库 delta（`chainVerification='checkpoint-first'`）后的
 * 后台全量复核（`boot-reverify`）与健康语义
 *
 * 依据：docs/quality/writer-fencing.md §9.2（开库链校验模式＋安全评估）、§9.3（读取器/health 语义：
 * 复核完成前视图恒 ok=false；任何判负锁存都作废检查点）。
 *
 * 覆盖：
 *   1. 开库 delta：boot kick 即起后台全量恰好一次（boot-reverify）；复核完成前视图 ok=false、
 *      healthz 503 chain-verifying（**不宣 ok**）；完成后 200、快照 mode=full、检查点=全量报告；收尾回报 verified；
 *   2. 监听壳 /healthz 在复核在飞时即时应答（<2s）且 503 chain-verifying；完成后 200；
 *   3. 复核超时：不判坏也不宣 ok（503 chain-verify-timeout）、晚到成功不采纳、回报 timed-out；
 *      delta 通过不清超时标记；TTL＋退避走完后重试成功才翻绿（回报 verified）；
 *   4. 复核判负（检查点**之前**的旧前缀真断——开库 delta 的盲区）：锁存 chain-invalid、检查点作废（空串）、
 *      之后不翻绿、不再启动校验；下次 checkpoint-first 开库同步全量**拒开**（fail-closed 跨重启，不起「判负→重启」循环）；
 *   5. 开库之后 delta 判负（检查点之后新增行真断）：同样锁存＋作废检查点＋下次开库拒开；
 *   6. 开库为 full（缺省模式；无 chainVerification 字段的旧调用方/替身同形）：行为与 task-175 逐字相同——
 *      有检查点只走同步 delta、不起后台全量、即时 ok。
 *
 * 变异口径（逐条转红后复原）：
 *   - 读取器不看 ledger.chainVerification（不起 boot-reverify）→ 用例 1/2/3/4 转红；
 *   - prefixUnverified 不压 ok（delta 通过即宣 ok）→ 用例 1/2 转红（503 变 200）；
 *   - 判负不作废检查点 → 用例 4/5 转红（下次开库仍 delta、不拒开）；
 *   - 超时后 delta 通过清 timedOutAt → 用例 3 转红（退避未满即重启）。
 *
 * 隔离：临时目录真文件库＋真实写者围栏（openLedgerWriter，checkpoint-first 为真开库路径）；不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApiApp } from '@studio-next/api'
import {
  openLedgerWriter,
  verifyEventsChain,
  verifyEventsChainAsync,
  type EventsChainCheckpoint,
  type EventsChainReport,
  type FencedLedger,
} from '@studio-next/store'
import { buildHealthz } from '../../../../src/assembly/api/healthz.ts'
import { startApiServer } from '../../../../src/assembly/api/live.ts'
import {
  CHAIN_MAX_AGE_MS,
  createChainSnapshotReader,
  type FullChainVerifier,
  type ReverifyOutcome,
} from '../../../../src/assembly/serve/liveness/chain-snapshot.ts'

const KV_KEY = 'events.chain.checkpoint'
const T0 = 1_700_000_000_000
const NOW0 = 5_000_000

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const noop = (): void => {}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

let k = 0
const record = () => {
  k += 1
  return { id: `01J${String(k).padStart(23, '0')}`, ts: T0 + k, company: 'demo', issue: 'T-177', event: 'HEARTBEAT', actor: 'daemon', attempt: 1, level: 1, dept: 'departments/工程部', tokens: { input: 0 } }
}

function appendRows(ledger: FencedLedger, count: number): string[] {
  const ids: string[] = []
  for (let i = 0; i < count; i += 1) {
    const rec = record()
    expect(ledger.appendEvent(rec).appended).toBe(true)
    ids.push(rec.id)
  }
  return ids
}

/** 建库（缺省开库）→ 造链 → 写检查点 → 检查点之后再追加 after 行 → 关库；返回路径与检查点 */
function seedWithCheckpoint(tag: string, rows: number, after: number): { dbPath: string; checkpoint: EventsChainReport; ids: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), `sn-chain-boot-${tag}-`))
  dirs.push(dir)
  const dbPath = path.join(dir, 'ledger.sqlite')
  const seed = openLedgerWriter(dbPath)
  try {
    const ids = appendRows(seed, rows)
    const checkpoint = verifyEventsChain(seed.db)
    seed.kvSet(KV_KEY, JSON.stringify(checkpoint))
    ids.push(...appendRows(seed, after))
    return { dbPath, checkpoint, ids }
  } finally {
    seed.close()
  }
}

/** 文件级篡改（库已关闭）：摘 events 的 append-only 触发器后改一行内容（链哈希不再匹配） */
function tamperFileEvent(dbPath: string, id: string): void {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('DROP TRIGGER trg_events_no_update')
    raw.prepare("UPDATE events SET note = 'tampered' WHERE id = ?").run(id)
  } finally {
    raw.close()
  }
}

type Reader = ReturnType<typeof createChainSnapshotReader>
type Snapshot = ReturnType<Reader>

/** healthz 裁决（只看链面：tick 前进）；now 取摘要自身时钟——新鲜度归读取器的 TTL 用例管 */
function healthOf(snapshot: Snapshot): { status: number; ok: boolean; reasons: readonly string[] } {
  const at = snapshot.checkedAt
  const res = buildHealthz({ pid: process.pid, startedAt: at - 10_000, now: at, tick: { seq: 3, count: 3, lastAt: at, tickMs: 1_000 }, chain: snapshot })
  return { status: res.status, ok: res.body.ok, reasons: res.body.reasons }
}

function checkpointOf(ledger: FencedLedger): EventsChainCheckpoint | null {
  const raw = ledger.kvGet(KV_KEY)
  return raw === null || raw === '' ? null : (JSON.parse(raw) as EventsChainCheckpoint)
}

describe('链摘要读取器：开库 delta 后的后台全量复核（task-177；§9.3）', () => {
  it('开库 delta：boot kick 即起后台全量恰好一次；复核完成前 ok=false／503 chain-verifying；完成后 200、mode=full、检查点=全量报告；回报 verified', async () => {
    const { dbPath, checkpoint } = seedWithCheckpoint('delta-open', 5, 2)
    const ledger = openLedgerWriter(dbPath, undefined, { chainVerification: 'checkpoint-first' })
    expect(ledger.chainVerification).toMatchObject({ mode: 'delta', sinceSeq: checkpoint.seq })
    let calls = 0
    let release: ((r: EventsChainReport) => void) | undefined
    const gate = new Promise<EventsChainReport>((resolve) => {
      release = resolve
    })
    const verifyFull: FullChainVerifier = (): Promise<EventsChainReport> => {
      calls += 1
      return gate
    }
    const logs: string[] = []
    const settled: Array<[ReverifyOutcome, number]> = []
    const reader = createChainSnapshotReader(ledger, {
      now: () => NOW0,
      verifyTimeoutMs: 60_000,
      verifyFull,
      log: (l) => logs.push(l),
      errorLine: (l) => logs.push(l),
      onReverifySettled: (outcome, ms) => settled.push([outcome, ms]),
    })
    try {
      const first = reader()
      // delta 只证明「锚点未动＋新增行自洽」：旧前缀未复核——绝不宣 ok（信息字段保留：mode/sinceSeq）
      expect(first).toMatchObject({ ok: false, verifying: true, mode: 'delta', sinceSeq: checkpoint.seq, events: 7, timedOutAt: null })
      expect(first.error).toBeUndefined()
      expect(reader.state().inflight).toBe(true)
      expect(logs.filter((l) => l.includes('链全量校验转入后台（boot-reverify')).length).toBe(1)
      expect(settled).toEqual([])
      const inflight = healthOf(first)
      expect(inflight).toEqual({ status: 503, ok: false, reasons: ['chain-verifying'] })
      // 读取器把进校验器推迟一个微任务（探针处理函数零校验开销）：排空后再数调用
      await settle()
      expect(calls).toBe(1)
      // TTL 内再读：不重复启动
      reader()
      await settle()
      expect(calls).toBe(1)
      release?.(verifyEventsChain(ledger.db))
      await reader.idle()
      const done = reader()
      expect(done).toMatchObject({ ok: true, verifying: false, mode: 'full', sinceSeq: 0, events: 7, timedOutAt: null })
      expect(healthOf(done)).toEqual({ status: 200, ok: true, reasons: [] })
      expect(checkpointOf(ledger)).toEqual(verifyEventsChain(ledger.db))
      expect(calls).toBe(1)
      expect(settled.length).toBe(1)
      expect(settled[0]![0]).toBe('verified')
      expect(settled[0]![1]).toBeGreaterThanOrEqual(0)
      expect(logs.some((l) => l.includes('链全量校验完成（后台）'))).toBe(true)
    } finally {
      reader.dispose()
      ledger.close()
    }
  })

  it('监听壳 /healthz 在复核在飞时即时应答（<2s）且 503 chain-verifying；完成后 200', async () => {
    const { dbPath } = seedWithCheckpoint('healthz-http', 5, 0)
    const ledger = openLedgerWriter(dbPath, undefined, { chainVerification: 'checkpoint-first' })
    let release: ((r: EventsChainReport) => void) | undefined
    const gate = new Promise<EventsChainReport>((resolve) => {
      release = resolve
    })
    const reader = createChainSnapshotReader(ledger, { verifyTimeoutMs: 60_000, verifyFull: () => gate, log: noop, errorLine: noop })
    const app = {
      fetch: async (_request: Request): Promise<Response> => new Response(JSON.stringify({ error: 'not-found' }), { status: 404, headers: { 'content-type': 'application/json' } }),
    }
    const handle = await startApiServer(app as unknown as ApiApp, {
      port: 0,
      healthz: (): ReturnType<typeof buildHealthz> =>
        buildHealthz({ pid: process.pid, startedAt: Date.now() - 10_000, now: Date.now(), tick: { seq: 3, count: 3, lastAt: Date.now(), tickMs: 1_000 }, chain: reader() }),
    })
    try {
      reader()
      const t0 = performance.now()
      const inflight = await fetch(`${handle.url}/healthz`)
      expect(performance.now() - t0).toBeLessThan(2_000)
      expect(inflight.status).toBe(503)
      const inflightBody = (await inflight.json()) as { ok: boolean; reasons: string[]; chain: Record<string, unknown> }
      expect(inflightBody).toMatchObject({ ok: false, reasons: ['chain-verifying'] })
      expect(inflightBody.chain).toMatchObject({ ok: false, verifying: true, timedOutAt: null, error: null, mode: 'delta' })
      release?.(verifyEventsChain(ledger.db))
      await reader.idle()
      const done = await fetch(`${handle.url}/healthz`)
      expect(done.status).toBe(200)
      const doneBody = (await done.json()) as { ok: boolean; reasons: string[]; chain: Record<string, unknown> }
      expect(doneBody).toMatchObject({ ok: true, reasons: [] })
      expect(doneBody.chain).toMatchObject({ ok: true, verifying: false, timedOutAt: null, mode: 'full' })
    } finally {
      await handle.close()
      reader.dispose()
      ledger.close()
    }
  })

  it('复核超时：不判坏也不宣 ok（503 chain-verify-timeout）、回报 timed-out；晚到成功不采纳；delta 通过不清超时标记；TTL＋退避走完后重试成功才翻绿', async () => {
    const { dbPath, checkpoint } = seedWithCheckpoint('timeout', 5, 1)
    const ledger = openLedgerWriter(dbPath, undefined, { chainVerification: 'checkpoint-first' })
    let now = NOW0
    let calls = 0
    let release: ((r: EventsChainReport) => void) | undefined
    const stuck = new Promise<EventsChainReport>((resolve) => {
      release = resolve
    })
    const verifyFull: FullChainVerifier = (db, signal): Promise<EventsChainReport> => {
      calls += 1
      void signal
      return calls === 1 ? stuck : verifyEventsChainAsync(db, { signal })
    }
    const logs: string[] = []
    const settled: ReverifyOutcome[] = []
    // 退避 > TTL：先走到「TTL 到期重算 delta」而退避未满的窗口（缺省 120s/120s 两者同时到，窗口宽 0）
    const reader = createChainSnapshotReader(ledger, {
      now: () => now,
      verifyTimeoutMs: 40,
      retryBackoffMs: CHAIN_MAX_AGE_MS + 1_000,
      verifyFull,
      log: (l) => logs.push(l),
      errorLine: (l) => logs.push(l),
      onReverifySettled: (outcome) => settled.push(outcome),
    })
    try {
      reader()
      await reader.idle()
      const timedOut = reader()
      // 未得出结论：不是链判负，但也绝不是 ok（guardian/deploy 只认 200 ∧ ok）
      expect(timedOut).toMatchObject({ ok: false, verifying: false, timedOutAt: NOW0, mode: 'delta', sinceSeq: checkpoint.seq })
      expect(timedOut.error).toBeUndefined()
      expect(healthOf(timedOut)).toEqual({ status: 503, ok: false, reasons: ['chain-verify-timeout'] })
      expect(settled).toEqual(['timed-out'])
      // 晚到成功（已被超时裁决取代）：不采纳
      release?.(verifyEventsChain(ledger.db))
      await settle()
      expect(reader()).toEqual(timedOut)
      expect(settled).toEqual(['timed-out'])
      // TTL 内再读：直接复用摘要（不重启）
      now = NOW0 + 1_000
      expect(reader()).toEqual(timedOut)
      expect(calls).toBe(1)
      // TTL 到期但退避未满：delta 通过也不清 timedOutAt、不重启（仍 503 chain-verify-timeout）
      now = NOW0 + CHAIN_MAX_AGE_MS + 1
      expect(reader()).toMatchObject({ ok: false, verifying: false, timedOutAt: NOW0, checkedAt: now })
      expect(healthOf(reader())).toEqual({ status: 503, ok: false, reasons: ['chain-verify-timeout'] })
      expect(calls).toBe(1)
      // 下一个 TTL 边界（＋240s；此时距超时 ≥ 退避 121s）：重试成功 → 翻绿、清超时标记、回报 verified。
      // （TTL 内直接复用摘要不重算；每个 TTL 边界重算一次 delta，退避只在边界上判定）
      now = NOW0 + 2 * CHAIN_MAX_AGE_MS + 2_001
      expect(reader()).toMatchObject({ ok: false, verifying: true, timedOutAt: NOW0 })
      expect(logs.filter((l) => l.includes('链全量校验转入后台（retry-after-timeout')).length).toBe(1)
      await reader.idle()
      expect(calls).toBe(2)
      const green = reader()
      expect(green).toMatchObject({ ok: true, verifying: false, mode: 'full', timedOutAt: null, events: 6 })
      expect(healthOf(green)).toEqual({ status: 200, ok: true, reasons: [] })
      expect(settled).toEqual(['timed-out', 'verified'])
    } finally {
      reader.dispose()
      ledger.close()
    }
  })

  it('复核判负（旧前缀真断——开库 delta 的盲区）：锁存 chain-invalid、检查点作废（空串）、不再翻绿/不再启动；下次 checkpoint-first 开库同步全量拒开', async () => {
    const { dbPath, ids } = seedWithCheckpoint('prefix-broken', 5, 2)
    tamperFileEvent(dbPath, ids[1]!)
    // 开库 delta 看不见检查点之前的篡改（§9.2 安全评估：交后台全量裁决）
    const ledger = openLedgerWriter(dbPath, undefined, { chainVerification: 'checkpoint-first' })
    expect(ledger.chainVerification.mode).toBe('delta')
    let now = NOW0
    let calls = 0
    const verifyFull: FullChainVerifier = (db, signal): Promise<EventsChainReport> => {
      calls += 1
      return verifyEventsChainAsync(db, { signal })
    }
    const logs: string[] = []
    const settled: ReverifyOutcome[] = []
    const reader = createChainSnapshotReader(ledger, { now: () => now, verifyFull, log: (l) => logs.push(l), errorLine: (l) => logs.push(l), onReverifySettled: (outcome) => settled.push(outcome) })
    try {
      reader()
      await reader.idle()
      const broken = reader()
      expect(broken).toMatchObject({ ok: false, verifying: false, timedOutAt: null })
      expect(broken.error).toContain('store/events-chain:hash-mismatch')
      expect(healthOf(broken)).toEqual({ status: 503, ok: false, reasons: ['chain-invalid'] })
      expect(reader.state()).toMatchObject({ inflight: false, latchedError: broken.error })
      expect(calls).toBe(1)
      expect(settled).toEqual(['failed'])
      // 判负即作废检查点：空串（非缺键）
      expect(ledger.kvGet(KV_KEY)).toBe('')
      expect(logs.some((l) => l.includes('链全量校验失败（后台；fail-closed 锁存，重启前不再翻绿；检查点已作废'))).toBe(true)
      now += 10 * 60_000
      expect(reader()).toEqual(broken)
      expect(calls).toBe(1)
    } finally {
      reader.dispose()
      ledger.close()
    }
    // fail-closed 跨重启：检查点缺失 → 同步全量 → 坏链拒开（daemon 起不来，不会「起得来→判负→503→重启」循环）
    let refused: unknown
    try {
      openLedgerWriter(dbPath, undefined, { chainVerification: 'checkpoint-first' }).close()
    } catch (err) {
      refused = err
    }
    expect(refused).toBeInstanceOf(Error)
    expect(refused).toMatchObject({ category: 'CONFIG_INVALID', subcause: 'store/events-chain:hash-mismatch' })
  })

  it('开库之后 delta 判负（检查点之后新增行真断）：锁存＋作废检查点（不起后台全量、不回报）；下次开库拒开', () => {
    const { dbPath, ids } = seedWithCheckpoint('delta-broken', 5, 2)
    const ledger = openLedgerWriter(dbPath, undefined, { chainVerification: 'checkpoint-first' })
    const verifyFull: FullChainVerifier = (): Promise<EventsChainReport> => {
      throw new Error('不应启动后台全量')
    }
    const logs: string[] = []
    const settled: ReverifyOutcome[] = []
    const reader = createChainSnapshotReader(ledger, { now: () => NOW0, verifyFull, log: (l) => logs.push(l), errorLine: (l) => logs.push(l), onReverifySettled: (outcome) => settled.push(outcome) })
    try {
      ledger.db.exec('DROP TRIGGER trg_events_no_update')
      ledger.db.prepare("UPDATE events SET note = 'tampered' WHERE id = ?").run(ids[6]!)
      const broken = reader()
      expect(broken).toMatchObject({ ok: false, verifying: false, timedOutAt: null })
      expect(broken.error).toContain('store/events-chain:hash-mismatch')
      expect(healthOf(broken)).toEqual({ status: 503, ok: false, reasons: ['chain-invalid'] })
      expect(logs.some((l) => l.includes('链全量校验转入后台'))).toBe(false)
      expect(logs.some((l) => l.includes('链增量校验失败（fail-closed 锁存，重启前不再翻绿；检查点已作废）'))).toBe(true)
      expect(settled).toEqual([])
      expect(ledger.kvGet(KV_KEY)).toBe('')
    } finally {
      reader.dispose()
      ledger.close()
    }
    expect(() => openLedgerWriter(dbPath, undefined, { chainVerification: 'checkpoint-first' })).toThrow(/store\/events-chain:hash-mismatch/)
  })

  it('开库为 full（缺省模式——无 chainVerification 字段的旧调用方/替身同形）：有检查点只走同步 delta、不起后台全量、即时 ok（task-175 语义逐字不变）', async () => {
    const { dbPath, checkpoint } = seedWithCheckpoint('full-open', 5, 2)
    const ledger = openLedgerWriter(dbPath)
    expect(ledger.chainVerification.mode).toBe('full')
    const verifyFull: FullChainVerifier = (): Promise<EventsChainReport> => {
      throw new Error('不应启动后台全量')
    }
    const logs: string[] = []
    const settled: ReverifyOutcome[] = []
    const reader = createChainSnapshotReader(ledger, { now: () => NOW0, verifyFull, log: (l) => logs.push(l), errorLine: (l) => logs.push(l), onReverifySettled: (outcome) => settled.push(outcome) })
    try {
      const snap = reader()
      expect(snap).toMatchObject({ ok: true, verifying: false, mode: 'delta', sinceSeq: checkpoint.seq, events: 7, timedOutAt: null })
      expect(healthOf(snap)).toEqual({ status: 200, ok: true, reasons: [] })
      expect(reader.state()).toEqual({ inflight: false, timedOutAt: undefined, latchedError: undefined })
      expect(logs.filter((l) => l.includes('链全量校验转入后台'))).toEqual([])
      expect(settled).toEqual([])
      // 无 chainVerification 字段的替身（旧测试夹具写法）同样不被放宽/不被加压
      const bare = createChainSnapshotReader({ ...ledger, chainVerification: undefined } as unknown as FencedLedger, { now: () => NOW0, verifyFull, log: noop, errorLine: noop })
      try {
        // 上面首读已把检查点推进到链尾：裸替身的 delta 自链尾起算
        expect(bare()).toMatchObject({ ok: true, mode: 'delta', sinceSeq: 7 })
        expect(bare.state()).toEqual({ inflight: false, timedOutAt: undefined, latchedError: undefined })
      } finally {
        bare.dispose()
      }
    } finally {
      reader.dispose()
      ledger.close()
    }
  })
})
