/**
 * serve/liveness/chain-snapshot —— task-175：liveness 链摘要读取器（检查点缺失/失效 → 后台单飞分批全量）
 *
 * 依据：docs/17-§2（liveness 探针）、docs/90-§三（守护核：探 /healthz，探活超时 5s、连续 3 次失败重启）、
 * docs/quality/writer-fencing.md §8（全量校验移出事件循环：后台单飞分批、总预算、健康三态、锁存）。
 *
 * 覆盖：
 *   1. 无检查点：首读即时返回 verifying 视图（非结论）；后台完成后快照 ok(mode=full)、检查点写真实 seq；
 *   2. delta 同步毫秒级（6000 行库 <200ms；本机实测 ≈3ms）；TTL 内直接复用摘要不重算；
 *   3. 慢校验器不响应中止＋小预算：超时=timedOutAt、不判链坏、旧快照保留；晚到成功/失败都不采纳
 *      （失败只留日志）；退避期内不重启；退避后重启并翻绿；
 *   4. 真链断裂：delta 判负锁存（不启后台全量、TTL 后不翻绿）；无检查点时后台全量判负锁存
 *      （不写检查点、不再启动）；
 *   5. 停机 dispose：中止在飞（verify-aborted 静默、不锁存）；晚到成功不采纳；之后不再启动；无未处理拒绝；
 *   6. 监听壳 /healthz 在飞时即时应答（<2s）且 503 chain-verifying；完成后 200；
 *   7. 围栏心跳在后台分批校验期间照常续期（intervalMs 注入）；无 onError；
 *   8. setInterval 漂移有界：默认分批全量校验期间事件循环最大停顿 < 同步全量耗时的 1/3。
 *
 * 变异口径（逐条转红后复原）：
 *   - readChainSnapshot 改回同步全量 → 用例 1（首读即有结论）/6/7/8 转红（实测 10/10 转红）；
 *   - 去掉预算 race → 用例 3 转红（idle 不收尾）；
 *   - 成功后不更新快照/不写检查点（全量或 delta 路径）→ 用例 1/2/6/7/8 转红；
 *   - delta/全量判负不锁存 → 用例 4 转红；
 *   - 停机不中止在飞 → 用例 5 转红；停机后晚到成功被采纳 → 用例 5b 转红；
 *   - 超时后晚到失败被采纳（锁存）→ 用例 3b 转红。
 *
 * 隔离：临时目录真文件库＋真实写者围栏（openLedgerWriter）；大库经 v16 正规补链路径成形
 * （openLedger→anchorEventsChain），不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ApiApp } from '@studio-next/api'
import {
  openLedger,
  openLedgerWriter,
  startWriterFenceHeartbeat,
  verifyEventsChain,
  verifyEventsChainAsync,
  type EventsChainReport,
  type FencedLedger,
} from '@studio-next/store'
import { buildHealthz } from '../../../../src/assembly/api/healthz.ts'
import { startApiServer } from '../../../../src/assembly/api/live.ts'
import { createChainSnapshotReader, type FullChainVerifier } from '../../../../src/assembly/serve/liveness/chain-snapshot.ts'

const KV_KEY = 'events.chain.checkpoint'
const T0 = 1_700_000_000_000
const BIG_ROWS = 6_000

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const noop = (): void => {}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** 让微任务/宏任务队列排空几轮（晚到结果的续体归位） */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

function tempDir(tag: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `sn-chain-snapshot-${tag}-`))
  dirs.push(dir)
  return dir
}

let k = 0
const eventId = (i: number): string => `01J${String(i).padStart(23, '0')}`
const record = (i: number) => ({ id: eventId(i), ts: T0 + i, company: 'demo', issue: 'T-175', event: 'HEARTBEAT', actor: 'daemon', attempt: 1, level: 1, dept: 'departments/工程部', tokens: { input: 0 } })

/** 小库：受围栏写者直接追加（每行走 appendEvent 链式摘要） */
function openWriter(tag: string, rows: number): { ledger: FencedLedger; ids: string[] } {
  const dir = tempDir(tag)
  const ledger = openLedgerWriter(path.join(dir, 'ledger.sqlite'))
  const ids: string[] = []
  for (let i = 0; i < rows; i += 1) {
    k += 1
    const rec = record(k)
    expect(ledger.appendEvent(rec).appended).toBe(true)
    ids.push(rec.id)
  }
  return { ledger, ids }
}

/** 大库：先建 schema，批量直插 events，再由正规打开路径补链（openLedger→anchorEventsChain）＋取围栏 */
function openBigWriter(tag: string, rows: number): FencedLedger {
  const dir = tempDir(tag)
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
  return openLedgerWriter(dbPath)
}

/** 文件级篡改模拟（打开态同连接）：摘 events 的 append-only 触发器后改一行内容（链哈希不再匹配） */
function tamperEvent(ledger: FencedLedger, id: string): void {
  ledger.db.exec('DROP TRIGGER trg_events_no_update')
  ledger.db.prepare("UPDATE events SET note = 'tampered' WHERE id = ?").run(id)
}

function clearCheckpoint(ledger: FencedLedger): void {
  ledger.db.prepare('DELETE FROM daemon_kv WHERE key = ?').run(KV_KEY)
}

/** 检查点读回：缺键/已作废（空串——task-177 §9.3 判负即作废）=null */
function checkpointOf(ledger: FencedLedger): { seq: number; tip: string; events: number } | null {
  const raw = ledger.kvGet(KV_KEY)
  return raw === null || raw === '' ? null : (JSON.parse(raw) as { seq: number; tip: string; events: number })
}

/** healthz 分类（只看链面：tick 前进；now 取摘要自身时钟——新鲜度归读取器的 TTL 用例管） */
function chainReasons(snapshot: ReturnType<ReturnType<typeof createChainSnapshotReader>>): readonly string[] {
  const at = snapshot.checkedAt
  return buildHealthz({
    pid: process.pid,
    startedAt: at - 10_000,
    now: at,
    tick: { seq: 3, count: 3, lastAt: at, tickMs: 1_000 },
    chain: snapshot,
  }).body.reasons
}

function trackUnhandled(): { list: unknown[]; stop: () => void } {
  const list: unknown[] = []
  const handler = (err: unknown): void => {
    list.push(err)
  }
  process.on('unhandledRejection', handler)
  return { list, stop: () => process.off('unhandledRejection', handler) }
}

describe('链摘要读取器：检查点缺失 → 后台单飞全量（task-175）', () => {
  it('无检查点：首读即时返回 verifying 视图（非结论、未写检查点）；后台完成后快照 ok(mode=full) 且检查点写真实 seq', async () => {
    const { ledger } = openWriter('no-checkpoint', 5)
    const logs: string[] = []
    const reader = createChainSnapshotReader(ledger, { log: (l) => logs.push(l), errorLine: (l) => logs.push(l) })
    try {
      const first = reader()
      expect(first).toMatchObject({ ok: false, verifying: true, timedOutAt: null })
      expect(first.error).toBeUndefined()
      expect(reader.state().inflight).toBe(true)
      expect(checkpointOf(ledger)).toBeNull()
      await reader.idle()
      const full = verifyEventsChain(ledger.db)
      const done = reader()
      expect(done).toMatchObject({ ok: true, mode: 'full', sinceSeq: 0, events: 5, tipPrefix: full.tip.slice(0, 12), verifying: false, timedOutAt: null })
      expect(done.checkedAt).toBeLessThanOrEqual(Date.now())
      expect(checkpointOf(ledger)).toEqual({ seq: full.seq, tip: full.tip, events: full.events })
      expect(logs.some((l) => l.includes('链全量校验转入后台（checkpoint-missing'))).toBe(true)
      expect(logs.some((l) => l.includes('链全量校验完成（后台）'))).toBe(true)
    } finally {
      reader.dispose()
      ledger.close()
    }
  })

  it('慢校验器不响应中止＋小预算：超时=timedOutAt、不判链坏、无快照；晚到成功不采纳；退避内不重启；退避后重启并翻绿', async () => {
    const { ledger } = openWriter('timeout', 3)
    let now = 5_000_000
    let calls = 0
    let release: (() => void) | undefined
    const stuck = new Promise<EventsChainReport>((resolve) => {
      release = (): void => resolve(verifyEventsChain(ledger.db))
    })
    const verifyFull: FullChainVerifier = (db, signal): Promise<EventsChainReport> => {
      calls += 1
      void signal
      return calls === 1 ? stuck : verifyEventsChainAsync(db, { signal })
    }
    const logs: string[] = []
    const errors: string[] = []
    const un = trackUnhandled()
    const reader = createChainSnapshotReader(ledger, { verifyTimeoutMs: 40, retryBackoffMs: 1_000, now: () => now, verifyFull, log: (l) => logs.push(l), errorLine: (l) => errors.push(l) })
    try {
      expect(reader()).toMatchObject({ ok: false, verifying: true, timedOutAt: null })
      await reader.idle()
      const timedOut = reader()
      expect(timedOut).toMatchObject({ ok: false, verifying: false, timedOutAt: 5_000_000 })
      expect(timedOut.error).toBeUndefined() // 未得出结论：不是链判负
      expect(reader.state()).toEqual({ inflight: false, timedOutAt: 5_000_000, latchedError: undefined })
      expect(errors.some((l) => l.includes('链全量校验超时'))).toBe(true)
      expect(chainReasons(timedOut)).toEqual(['chain-verify-timeout'])
      expect(checkpointOf(ledger)).toBeNull()
      // 晚到成功（已被超时裁决取代）：不写检查点、不改摘要
      release?.()
      await settle()
      expect(checkpointOf(ledger)).toBeNull()
      expect(reader()).toEqual(timedOut)
      // 退避期内：不重启
      now = 5_000_999
      expect(reader()).toEqual(timedOut)
      expect(calls).toBe(1)
      // 退避期满：重启（reason=retry-after-timeout）并成功 → 翻绿、清超时标记
      // （读取器把进校验器推迟一个微任务——探针处理函数本身零校验开销；调用计数待收尾后断言）
      now = 5_001_000
      expect(reader()).toMatchObject({ ok: false, verifying: true, timedOutAt: 5_000_000 })
      expect(logs.some((l) => l.includes('链全量校验转入后台（retry-after-timeout'))).toBe(true)
      await reader.idle()
      expect(calls).toBe(2)
      const green = reader()
      expect(green).toMatchObject({ ok: true, mode: 'full', events: 3, timedOutAt: null, verifying: false })
      expect(chainReasons(green)).toEqual([])
      expect(checkpointOf(ledger)).toEqual({ seq: 3, tip: expect.any(String), events: 3 })
      await settle()
      expect(un.list).toEqual([])
    } finally {
      un.stop()
      reader.dispose()
      ledger.close()
    }
  })

  it('超时后校验器晚到失败：不采纳（摘要不变、不锁存、不写检查点）、留一行日志、无未处理拒绝', async () => {
    const { ledger } = openWriter('timeout-late-fail', 3)
    let now = 7_000_000
    let calls = 0
    let rejectLate: ((err: unknown) => void) | undefined
    const stuck = new Promise<EventsChainReport>((_resolve, reject) => {
      rejectLate = reject
    })
    const verifyFull: FullChainVerifier = (db, signal): Promise<EventsChainReport> => {
      calls += 1
      void signal
      return calls === 1 ? stuck : verifyEventsChainAsync(db, { signal })
    }
    const errors: string[] = []
    const un = trackUnhandled()
    const reader = createChainSnapshotReader(ledger, { verifyTimeoutMs: 40, retryBackoffMs: 1_000, now: () => now, verifyFull, log: noop, errorLine: (l) => errors.push(l) })
    try {
      reader()
      await reader.idle()
      const timedOut = reader()
      expect(timedOut).toMatchObject({ ok: false, verifying: false, timedOutAt: 7_000_000 })
      const late = Object.assign(new Error('CONFIG_INVALID/store/events-chain:hash-mismatch：seq=2（晚到）'), {
        subcause: 'store/events-chain:hash-mismatch',
      })
      const errorsBefore = errors.length
      rejectLate?.(late)
      await settle()
      expect(errors.slice(errorsBefore).some((l) => l.includes('链全量校验晚到失败（已被超时取代，不采纳'))).toBe(true)
      expect(reader()).toEqual(timedOut) // 不采纳：摘要不变
      expect(reader.state()).toEqual({ inflight: false, timedOutAt: 7_000_000, latchedError: undefined }) // 不锁存
      expect(checkpointOf(ledger)).toBeNull()
      expect(un.list).toEqual([])
    } finally {
      un.stop()
      reader.dispose()
      ledger.close()
    }
  })

  it('真链断裂（新增行被改）：delta 同步判负并锁存——不启后台全量、TTL 后不翻绿、healthz=chain-invalid', async () => {
    const { ledger, ids } = openWriter('broken-delta', 3)
    let now = 1_000_000
    const logs: string[] = []
    const reader = createChainSnapshotReader(ledger, { now: () => now, log: (l) => logs.push(l), errorLine: (l) => logs.push(l) })
    try {
      reader()
      await reader.idle()
      expect(reader()).toMatchObject({ ok: true, mode: 'full', events: 3 })
      k += 1
      const extra = record(k)
      expect(ledger.appendEvent(extra).appended).toBe(true)
      tamperEvent(ledger, extra.id)
      now += 120_001 // 跨过缓存 TTL → delta
      const logsBefore = logs.length
      const broken = reader()
      expect(broken).toMatchObject({ ok: false, verifying: false, timedOutAt: null })
      expect(broken.error).toContain('store/events-chain:hash-mismatch')
      expect(reader.state()).toMatchObject({ inflight: false, latchedError: broken.error })
      expect(logs.slice(logsBefore).some((l) => l.includes('链增量校验失败（fail-closed 锁存'))).toBe(true)
      expect(logs.slice(logsBefore).some((l) => l.includes('链全量校验转入后台'))).toBe(false) // 判负走锁存，不启后台全量
      expect(chainReasons(broken)).toEqual(['chain-invalid'])
      expect(ids).toHaveLength(3)
      now += 10 * 60_000
      expect(reader()).toEqual(broken) // 锁存：不再评估、不翻绿
      expect(reader.state().inflight).toBe(false)
    } finally {
      reader.dispose()
      ledger.close()
    }
  })

  it('无检查点且链已断：后台全量判负并锁存（检查点作废＝空串——下次启动同步全量拒开；之后不再启动校验）', async () => {
    const { ledger, ids } = openWriter('broken-full', 3)
    let now = 2_000_000
    let fullCalls = 0
    const verifyFull: FullChainVerifier = (db, signal): Promise<EventsChainReport> => {
      fullCalls += 1
      return verifyEventsChainAsync(db, { signal })
    }
    const logs: string[] = []
    const reader = createChainSnapshotReader(ledger, { now: () => now, verifyFull, log: (l) => logs.push(l), errorLine: (l) => logs.push(l) })
    try {
      tamperEvent(ledger, ids[2]!)
      expect(reader()).toMatchObject({ ok: false, verifying: true })
      await reader.idle()
      const broken = reader()
      expect(broken).toMatchObject({ ok: false, verifying: false, timedOutAt: null })
      expect(broken.error).toContain('store/events-chain:hash-mismatch')
      expect(reader.state()).toMatchObject({ inflight: false, latchedError: broken.error })
      expect(fullCalls).toBe(1)
      // task-177 §9.3：判负即作废检查点（空串，非缺键）——下次启动检查点缺失 → 同步全量 → 坏链拒开，
      // 不再「检查点有效 → delta 通过 → 后台判负 → 503 → guardian 重启」循环
      expect(ledger.kvGet(KV_KEY)).toBe('')
      expect(checkpointOf(ledger)).toBeNull()
      expect(logs.some((l) => l.includes('链全量校验失败（后台；fail-closed 锁存'))).toBe(true)
      expect(chainReasons(broken)).toEqual(['chain-invalid'])
      now += 10 * 60_000
      expect(reader()).toEqual(broken)
      expect(fullCalls).toBe(1)
    } finally {
      reader.dispose()
      ledger.close()
    }
  })

  it('停机 dispose：中止在飞（verify-aborted 静默、不锁存、无未处理拒绝）；之后读取不再启动', async () => {
    const { ledger } = openWriter('dispose-abort', 3)
    let calls = 0
    const verifyFull: FullChainVerifier = (db, signal): Promise<EventsChainReport> => {
      calls += 1
      // 响应中止的「慢」校验：首批前让出点等到中止信号才返回 → 批间中止检查走真实路径。
      // 读取器把进校验器推迟一个微任务，停机可能先于校验器启动发生 → 让出点须先看 signal.aborted
      // （真实校验器的义务；本注入模拟之）
      return verifyEventsChainAsync(db, {
        signal,
        yieldControl: (): Promise<void> =>
          signal.aborted
            ? Promise.resolve()
            : new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
      })
    }
    const errors: string[] = []
    const un = trackUnhandled()
    const reader = createChainSnapshotReader(ledger, { verifyTimeoutMs: 60_000, verifyFull, log: noop, errorLine: (l) => errors.push(l) })
    try {
      expect(reader().verifying).toBe(true)
      reader.dispose()
      await reader.idle()
      await settle()
      expect(calls).toBe(1)
      expect(errors).toEqual([]) // 停机中止静默
      expect(reader.state()).toEqual({ inflight: false, timedOutAt: undefined, latchedError: undefined })
      expect(checkpointOf(ledger)).toBeNull()
      expect(reader()).toMatchObject({ ok: false, verifying: false, timedOutAt: null }) // 无结论=不宣 ok
      expect(chainReasons(reader())).toEqual(['chain-unverified'])
      expect(reader().verifying).toBe(false) // dispose 后不再启动
      expect(calls).toBe(1)
      expect(un.list).toEqual([])
    } finally {
      un.stop()
      ledger.close()
    }
  })

  it('停机 dispose：不响应中止的校验器晚到成功 → 不写检查点、不改摘要；无未处理拒绝', async () => {
    const { ledger } = openWriter('dispose-late', 3)
    let release: ((r: EventsChainReport) => void) | undefined
    const stuck = new Promise<EventsChainReport>((resolve) => {
      release = resolve
    })
    const un = trackUnhandled()
    const reader = createChainSnapshotReader(ledger, { verifyTimeoutMs: 60_000, verifyFull: () => stuck, log: noop, errorLine: noop })
    try {
      expect(reader().verifying).toBe(true)
      reader.dispose()
      release?.(verifyEventsChain(ledger.db))
      await reader.idle()
      await settle()
      expect(checkpointOf(ledger)).toBeNull()
      expect(reader()).toMatchObject({ ok: false, verifying: false, timedOutAt: null })
      expect(reader.state()).toEqual({ inflight: false, timedOutAt: undefined, latchedError: undefined })
      expect(un.list).toEqual([])
    } finally {
      un.stop()
      ledger.close()
    }
  })

  it('监听壳 /healthz 在全量校验在飞时即时应答（<2s）且 503 chain-verifying；完成后 200', async () => {
    const { ledger } = openWriter('healthz-latency', 5)
    let release: ((r: EventsChainReport) => void) | undefined
    const stuck = new Promise<EventsChainReport>((resolve) => {
      release = resolve
    })
    const reader = createChainSnapshotReader(ledger, { verifyTimeoutMs: 60_000, verifyFull: () => stuck, log: noop, errorLine: noop })
    const app = {
      fetch: async (_request: Request): Promise<Response> =>
        new Response(JSON.stringify({ error: 'not-found' }), { status: 404, headers: { 'content-type': 'application/json' } }),
    }
    const handle = await startApiServer(app as unknown as ApiApp, {
      port: 0,
      healthz: (): ReturnType<typeof buildHealthz> =>
        buildHealthz({
          pid: process.pid,
          startedAt: Date.now() - 10_000,
          now: Date.now(),
          tick: { seq: 3, count: 3, lastAt: Date.now(), tickMs: 1_000 },
          chain: reader(),
        }),
    })
    try {
      reader()
      const t0 = performance.now()
      const inflight = await fetch(`${handle.url}/healthz`)
      const elapsedMs = performance.now() - t0
      expect(elapsedMs).toBeLessThan(2_000)
      expect(inflight.status).toBe(503)
      const inflightBody = (await inflight.json()) as { ok: boolean; reasons: string[]; chain: Record<string, unknown> }
      expect(inflightBody.ok).toBe(false)
      expect(inflightBody.reasons).toEqual(['chain-verifying'])
      expect(inflightBody.chain).toMatchObject({ ok: false, verifying: true, timedOutAt: null, error: null })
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
})

describe('链摘要读取器：大库（6000 行）delta 毫秒级、心跳续期与事件循环停顿', () => {
  let ledger: FencedLedger
  beforeAll(() => {
    ledger = openBigWriter('big', BIG_ROWS)
  })
  afterAll(() => {
    ledger.close()
  })

  it('检查点在库：TTL 内直接复用摘要；TTL 过期走 delta（同步毫秒级、mode=delta、sinceSeq=检查点 seq）', async () => {
    let now = 3_000_000
    const reader = createChainSnapshotReader(ledger, { now: () => now, log: noop, errorLine: noop })
    try {
      clearCheckpoint(ledger)
      reader()
      await reader.idle()
      const full = verifyEventsChain(ledger.db)
      const first = reader()
      expect(first).toMatchObject({ ok: true, mode: 'full', events: BIG_ROWS })
      now += 1_000
      expect(reader()).toMatchObject({ mode: 'full', checkedAt: first.checkedAt }) // TTL 内不重算
      now += 120_001
      const t0 = performance.now()
      const delta = reader()
      const deltaMs = performance.now() - t0
      expect(delta).toMatchObject({ ok: true, mode: 'delta', events: BIG_ROWS, sinceSeq: full.seq, tipPrefix: full.tip.slice(0, 12) })
      expect(deltaMs).toBeLessThan(200) // 毫秒级（本机实测 ≈3ms；阈值放宽防慢机误报）
      expect(checkpointOf(ledger)).toEqual({ seq: full.seq, tip: full.tip, events: full.events })
    } finally {
      reader.dispose()
    }
  })

  it('围栏心跳在后台分批校验期间照常续期（intervalMs 注入）：无 onError、renewSeq 推进；在飞期间读取即时返回', async () => {
    clearCheckpoint(ledger)
    const errors: unknown[] = []
    const heartbeat = startWriterFenceHeartbeat(ledger.writerFence, { intervalMs: 20, onError: (e) => errors.push(e) })
    const reader = createChainSnapshotReader(ledger, {
      verifyFull: (db, signal): Promise<EventsChainReport> =>
        verifyEventsChainAsync(db, {
          signal,
          batchRows: 100,
          yieldControl: async (): Promise<void> => {
            await sleep(5)
          },
        }),
      log: noop,
      errorLine: noop,
    })
    try {
      const seq0 = heartbeat.lastGrant().renewSeq
      const first = reader()
      expect(first.verifying).toBe(true)
      let reads = 0
      while (reader.state().inflight) {
        const r0 = performance.now()
        const snap = reader()
        expect(performance.now() - r0).toBeLessThan(50) // 在飞期间探针读取不等校验
        expect(snap.verifying).toBe(true)
        reads += 1
        await sleep(10)
      }
      expect(reads).toBeGreaterThan(3) // 校验确实跨多个事件循环轮次
      expect(errors).toEqual([])
      expect(heartbeat.isStopped()).toBe(false)
      expect(heartbeat.lastGrant().renewSeq).toBeGreaterThan(seq0 + 3) // 校验期间多次续期
      expect(heartbeat.lastGrant().expiresAt).toBeGreaterThan(Date.now())
      expect(reader()).toMatchObject({ ok: true, mode: 'full', events: BIG_ROWS, verifying: false })
    } finally {
      heartbeat.stop()
      reader.dispose()
    }
  })

  it('setInterval 漂移有界：默认分批全量校验期间事件循环最大停顿 < 同步全量耗时的 1/3', async () => {
    clearCheckpoint(ledger)
    const tSync = performance.now()
    verifyEventsChain(ledger.db)
    const syncMs = performance.now() - tSync
    const reader = createChainSnapshotReader(ledger, { log: noop, errorLine: noop })
    let last = performance.now()
    let maxGapMs = 0
    const monitor = setInterval(() => {
      const t = performance.now()
      maxGapMs = Math.max(maxGapMs, t - last - 10)
      last = t
    }, 10)
    try {
      expect(reader().verifying).toBe(true)
      await reader.idle()
      expect(reader()).toMatchObject({ ok: true, mode: 'full', events: BIG_ROWS })
      // 再跑一轮（已排定的监视器先于校验启动）
      clearCheckpoint(ledger)
      const reader2 = createChainSnapshotReader(ledger, { log: noop, errorLine: noop })
      try {
        last = performance.now()
        maxGapMs = 0
        reader2()
        await reader2.idle()
      } finally {
        reader2.dispose()
      }
      expect(maxGapMs).toBeLessThan(syncMs / 3)
    } finally {
      clearInterval(monitor)
      reader.dispose()
    }
  })
})
