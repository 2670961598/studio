/**
 * harvest-recon 索引快照 + 预热有界中止（12-28/12-30 主线程停顿→fence 过期→滚动重启根因修复）
 *
 * 事故证据：每次重启后 `warmReconIndex` 全量重建（1.9M 行，20s–28min）压住主线程 → fence 心跳停摆
 * → `STALL/writer-fence-expired` → 重启循环。本套件钉：
 *   ① 重启读快照 + 增量追平（不调用 streamEvents，语义与全量逐字段等价；快照不含宿主目录）；
 *   ② 快照损坏/版本不符/游标不一致 → 全量回退并重写快照；
 *   ③ 快照游标旧 + 新增事件 → 增量追平；ts 回填 → 回退全量；
 *   ④ 预热全量超时中止：不写游标/快照、清理临时键表、退避期内对账拍跳过、退避后可重试成功；
 *   ⑤ 全量重建期间 fence 心跳真实续期（事件循环未被占死）；大小上限超限不落快照（清旧值）。
 * 不 skip/only/todo/retry；不改 schema/事件词/契约。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { EventRecord } from '@studio-next/contract'
import { openLedger, openLedgerWriter, startWriterFenceHeartbeat } from '@studio-next/store'
import {
  commitReconIndex,
  HARVEST_RECON_CURSOR_KEY,
  HARVEST_RECON_SNAPSHOT_KEY,
  HARVEST_RECON_SNAPSHOT_MAX_BYTES,
  invalidateReconIndex,
  reconIndexFromEvents,
  reconIndexOf,
  type ReconIndex,
  warmReconIndex,
} from '../../../../src/engine/jobs/harvest-recon-index.ts'
import { runHarvestRecon } from '../../../../src/engine/jobs/harvest-recon.ts'
import { makeUlid } from '../../../../src/engine/tools/id.ts'

const ROOT = mkdtempSync(path.join(tmpdir(), 'sn-recon-snap-'))
const T0 = Date.parse('2026-12-30T00:00:00.000Z')
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

let lead = 0
function evt(issue: string, event: EventRecord['event'], ts: number, note: string, attempt = 1): EventRecord {
  lead += 1
  return { id: makeUlid(ts + lead), ts, company: 'demo', issue, event, actor: 'daemon', attempt, level: 2, dept: 'departments/综合部', tokens: { input: 0 }, note }
}

function seed(ledger: ReturnType<typeof openLedger>, tag: string): void {
  ledger.upsertJob({ job_id: `job-${tag}`, company: 'demo', dept: 'departments/综合部', cron: '0 9 * * *', role: 'AGENT-1', level: 2, model_tier: 'low', budget_cap: 1, payload: { type: 'report', output: 'reports' }, next_run_at: T0, status: 'active' })
  ledger.appendEvent(evt('demo-1', 'PATROL', T0, `job=job-${tag};dedup=job-${tag}@${T0}`))
  ledger.appendEvent(evt('demo-1', 'GATE_PASS', T0 + 1, '四要件齐；report=/tmp/ws/REPORT.md'))
  ledger.appendEvent(evt('demo-2', 'REPORT_MISSING', T0 + 2, `recon-key=rk-${tag}`))
}

function projection(state: ReconIndex): Record<string, unknown> {
  const entry = <V>([k, v]: [string, V]): string => `${k}=${JSON.stringify(v)}`
  return {
    anchorOf: [...state.anchorOf].map(entry).sort(),
    gatePass: [...state.gatePass].map(entry).sort(),
    reported: [...state.reported].sort(),
    cursor: state.cursor,
    lastTs: state.lastTs,
  }
}

async function runRecon(ledger: ReturnType<typeof openLedger>, companyDir: string) {
  return runHarvestRecon({ ledger, companyDir, emit: () => {} })
}

function captureReconLogs(): { lines: string[]; restore(): void } {
  const lines: string[] = []
  const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    if (typeof line === 'string' && line.startsWith('[harvest-recon]')) lines.push(line)
  })
  return { lines, restore: () => spy.mockRestore() }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('等待条件超时')
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

describe('harvest-recon 索引快照（重启免全量重建）', () => {
  it('重启读快照 + 新增增量追平：不调用 streamEvents，语义与全量逐字段等价，快照不含宿主目录', async () => {
    const db = path.join(ROOT, 'restart.sqlite')
    const companyDir = path.join(ROOT, 'restart-company')
    const first = openLedger(db)
    seed(first, 'restart')
    const initial = await runRecon(first, companyDir)
    expect(initial.scanMode).toBe('full')
    const rawSnapshot = first.kvGet(HARVEST_RECON_SNAPSHOT_KEY)
    expect(rawSnapshot).not.toBeNull()
    expect(rawSnapshot ?? '').not.toContain(companyDir)
    expect(rawSnapshot ?? '').not.toContain(ROOT)
    expect(first.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(first.eventsChainTipSeq()))
    first.close()

    const second = openLedger(db)
    // 重启后新增事件：快照游标旧于链尾，走增量追平
    second.appendEvent(evt('demo-3', 'PATROL', T0 + 10, 'job=job-new;dedup=late'))
    second.appendEvent(evt('demo-3', 'REPORT_MISSING', T0 + 11, 'recon-key=rk-late'))
    const streamSpy = vi.spyOn(second, 'streamEvents')
    const resumed = await runRecon(second, companyDir)
    expect(resumed.scanMode).toBe('delta')
    expect(resumed.newEvents).toBe(2)
    expect(streamSpy).not.toHaveBeenCalled()
    const cached = await reconIndexOf(second)
    expect(projection(cached.state)).toEqual(
      projection(reconIndexFromEvents(second.queryEvents(), second.eventsChainTipSeq()).state),
    )
    expect(cached.state.reported.has('rk-late')).toBe(true)
    expect(cached.state.cursor).toBe(second.eventsChainTipSeq())
    expect(second.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(second.eventsChainTipSeq()))
    second.close()
  })

  it('预热优先读快照：后台增量追平，不触发 streamEvents 全量；对账拍取用并提交', async () => {
    const db = path.join(ROOT, 'warm-snap.sqlite')
    const companyDir = path.join(ROOT, 'warm-snap-company')
    const first = openLedger(db)
    seed(first, 'warm-snap')
    await runRecon(first, companyDir)
    first.close()

    const second = openLedger(db)
    second.appendEvent(evt('demo-5', 'REPORT_MISSING', T0 + 30, 'recon-key=rk-warm-snap'))
    const streamSpy = vi.spyOn(second, 'streamEvents')
    const logs = captureReconLogs()
    try {
      warmReconIndex(second)
      await waitFor(() => logs.lines.some((line) => line.includes('索引快照恢复（预热）')))
      expect(streamSpy).not.toHaveBeenCalled()
      const taken = await runRecon(second, companyDir)
      expect(taken.skipped).toBeUndefined()
      expect(taken.scanMode).toBe('delta')
      expect(taken.newEvents).toBe(1)
      expect(streamSpy).not.toHaveBeenCalled()
      expect(second.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(second.eventsChainTipSeq()))
      expect(second.kvGet(HARVEST_RECON_SNAPSHOT_KEY) ?? '').toContain('rk-warm-snap')
    } finally {
      logs.restore()
      streamSpy.mockRestore()
      second.close()
    }
  })

  it('快照损坏/版本不符/游标不一致 → 全量回退并重写快照', async () => {
    const db = path.join(ROOT, 'corrupt.sqlite')
    const companyDir = path.join(ROOT, 'corrupt-company')
    const ledger = openLedger(db)
    seed(ledger, 'corrupt')
    await runRecon(ledger, companyDir)
    const good = ledger.kvGet(HARVEST_RECON_SNAPSHOT_KEY) ?? ''
    const cursor = ledger.kvGet(HARVEST_RECON_CURSOR_KEY) ?? ''
    const tip = ledger.eventsChainTipSeq()
    const corrupts: string[] = [
      'not-json',
      '{}',
      JSON.stringify({ v: 2, cursor: Number(cursor), lastTs: T0 + 2, a: [], g: [], r: [] }),
      JSON.stringify({ v: 1, cursor: Number(cursor), lastTs: 'bad', a: [], g: [], r: [] }),
      JSON.stringify({ v: 1, cursor: Number(cursor) + 1, lastTs: T0 + 2, a: [], g: [], r: [] }),
      JSON.stringify({ v: 1, cursor: Number(cursor), lastTs: T0 + 2, a: [['demo-1', 'job-x', 'demo', 'note'], ['demo-1', 'job-y', 'demo', 'note']], g: [], r: [] }),
    ]
    const streamSpy = vi.spyOn(ledger, 'streamEvents')
    for (const bad of corrupts) {
      invalidateReconIndex(ledger)
      ledger.kvSet(HARVEST_RECON_SNAPSHOT_KEY, bad)
      streamSpy.mockClear()
      const result = await runRecon(ledger, companyDir)
      expect(result.scanMode).toBe('full')
      expect(streamSpy).toHaveBeenCalledTimes(1)
      expect(ledger.kvGet(HARVEST_RECON_SNAPSHOT_KEY)).toBe(good)
      expect(ledger.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(tip))
    }
    // 游标超前链尾：即使快照自身一致也必须回退全量并修复
    invalidateReconIndex(ledger)
    const ahead = tip + 99
    ledger.kvSet(HARVEST_RECON_CURSOR_KEY, String(ahead))
    ledger.kvSet(HARVEST_RECON_SNAPSHOT_KEY, JSON.stringify({ v: 1, cursor: ahead, lastTs: T0 + 2, a: [], g: [], r: [] }))
    streamSpy.mockClear()
    const fixed = await runRecon(ledger, companyDir)
    expect(fixed.scanMode).toBe('full')
    expect(streamSpy).toHaveBeenCalledTimes(1)
    expect(ledger.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(tip))
    ledger.close()
  })

  it('快照游标旧 + 新增事件增量追平；新增 ts 回填 → 回退全量修复', async () => {
    const db = path.join(ROOT, 'old.sqlite')
    const companyDir = path.join(ROOT, 'old-company')
    const first = openLedger(db)
    seed(first, 'old')
    await runRecon(first, companyDir)
    const tipBefore = first.eventsChainTipSeq()
    first.close()

    const second = openLedger(db)
    second.appendEvent(evt('demo-4', 'GATE_PASS', T0 + 20, '四要件齐；report=/tmp/ws4/REPORT.md'))
    const streamSpy = vi.spyOn(second, 'streamEvents')
    const delta = await runRecon(second, companyDir)
    expect(delta.scanMode).toBe('delta')
    expect(delta.newEvents).toBe(1)
    expect(streamSpy).not.toHaveBeenCalled()
    expect(second.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(second.eventsChainTipSeq()))
    expect(second.eventsChainTipSeq()).toBeGreaterThan(tipBefore)

    // 重启后出现 ts 回填（≤ lastTs）：快照增量前提不满足 → 全量重建
    second.close()
    const third = openLedger(db)
    third.appendEvent(evt('demo-4', 'PATROL', T0 - 5, 'job=job-old;dedup=backfill'))
    invalidateReconIndex(third)
    const streamSpy3 = vi.spyOn(third, 'streamEvents')
    const full = await runRecon(third, companyDir)
    expect(full.scanMode).toBe('full')
    expect(streamSpy3).toHaveBeenCalledTimes(1)
    expect(third.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(third.eventsChainTipSeq()))
    third.close()
  })

  it('快照超大小上限：不落快照（清旧值保游标），重启回退全量', async () => {
    const db = path.join(ROOT, 'big.sqlite')
    const ledger = openLedger(db)
    const huge = 'x'.repeat(HARVEST_RECON_SNAPSHOT_MAX_BYTES + 1024)
    const state: ReconIndex = {
      anchorOf: new Map(),
      gatePass: new Map(),
      reported: new Set([huge]),
      cursor: 0,
      lastTs: 0,
    }
    commitReconIndex(ledger, { state, mode: 'delta', newEvents: 1 })
    expect(ledger.kvGet(HARVEST_RECON_SNAPSHOT_KEY)).toBe('')
    expect(ledger.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe('0')
    ledger.close()
  })
})

describe('harvest-recon 预热超时中止与心跳存活', () => {
  it('全量重建超时中止：不写游标/快照、退避期对账拍跳过、退避后可重试成功', async () => {
    const db = path.join(ROOT, 'abort.sqlite')
    const companyDir = path.join(ROOT, 'abort-company')
    const ledger = openLedger(db)
    seed(ledger, 'abort')
    for (let i = 0; i < 60; i++) ledger.appendEvent(evt(`demo-${i % 5}`, 'DISPATCH', T0 + 100 + i, `intent=k${i}`))
    const original = ledger.streamEvents.bind(ledger)
    const slowSpy = vi.spyOn(ledger, 'streamEvents').mockImplementation((filter, visit, opts) => {
      return original(filter, visit, {
        ...opts,
        yieldControl: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 25))
          await (opts?.yieldControl?.() ?? Promise.resolve())
        },
      })
    })
    const logs = captureReconLogs()
    try {
      warmReconIndex(ledger, { timeoutMs: 20, retryDelayMs: 80 })
      await waitFor(() => logs.lines.some((line) => line.includes('索引预热失败/中止')))
      // 中止/失败：不提交 kv（游标、快照都不写）；临时键表清理（失败后 finally）
      await new Promise<void>((resolve) => setTimeout(resolve, 60))
      expect(ledger.kvGet(HARVEST_RECON_CURSOR_KEY)).toBeNull()
      expect(ledger.kvGet(HARVEST_RECON_SNAPSHOT_KEY)).toBeNull()
      const tempTables = ledger.db
        .prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name LIKE 'studio_event_stream_keys_%'")
        .all()
      expect(tempTables).toEqual([])
      // 退避期内对账拍跳过（不在拍内联重撞全量）
      const skipped = await runRecon(ledger, companyDir)
      expect(skipped.skipped).toBe('index-warming')
      expect(skipped.scanned).toBe(0)
      expect(ledger.kvGet(HARVEST_RECON_CURSOR_KEY)).toBeNull()
      // 退避后恢复：重试成功（不再注入慢让出），随后对账拍取用并提交快照
      slowSpy.mockRestore()
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      const okLogIndex = logs.lines.length
      warmReconIndex(ledger, { timeoutMs: 5_000, retryDelayMs: 10 })
      await waitFor(() => logs.lines.slice(okLogIndex).some((line) => line.includes('索引全量重建（预热）')))
      const committed = await runRecon(ledger, companyDir)
      expect(committed.skipped).toBeUndefined()
      expect(committed.scanMode).toBe('full')
      expect(ledger.kvGet(HARVEST_RECON_CURSOR_KEY)).toBe(String(ledger.eventsChainTipSeq()))
      expect(ledger.kvGet(HARVEST_RECON_SNAPSHOT_KEY)).not.toBeNull()
    } finally {
      logs.restore()
      slowSpy.mockRestore()
      ledger.close()
    }
  })

  it('全量重建期间 fence 心跳真实续期（事件循环让出，无停摆/无错误）', async () => {
    const db = path.join(ROOT, 'heartbeat.sqlite')
    const companyDir = path.join(ROOT, 'heartbeat-company')
    const w = openLedgerWriter(db, 'daemon-recon-hb', { ttlMs: 500 })
    seed(w, 'hb')
    const original = w.streamEvents.bind(w)
    let yields = 0
    const slowSpy = vi.spyOn(w, 'streamEvents').mockImplementation((filter, visit, opts) => {
      return original(filter, visit, {
        ...opts,
        yieldControl: async () => {
          yields += 1
          await new Promise<void>((resolve) => setTimeout(resolve, 20))
          await (opts?.yieldControl?.() ?? Promise.resolve())
        },
      })
    })
    const errors: unknown[] = []
    const hb = startWriterFenceHeartbeat(w.writerFence, {
      intervalMs: 5,
      onError: (err) => errors.push(err),
      unref: false,
    })
    const logs = captureReconLogs()
    try {
      const before = hb.renewCount()
      warmReconIndex(w, { timeoutMs: 5_000, retryDelayMs: 1_000 })
      await waitFor(() => logs.lines.some((line) => line.includes('索引全量重建（预热）')), 10_000)
      expect(yields).toBeGreaterThanOrEqual(2)
      expect(errors).toEqual([])
      expect(hb.isStopped()).toBe(false)
      expect(hb.renewCount()).toBeGreaterThan(before + 1)
      expect(w.writerFence.currentGrant().renewSeq).toBeGreaterThan(0)
      const committed = await runRecon(w, companyDir)
      expect(committed.scanMode).toBe('full')
      expect(w.kvGet(HARVEST_RECON_SNAPSHOT_KEY)).not.toBeNull()
    } finally {
      logs.restore()
      hb.stop()
      slowSpy.mockRestore()
      w.close()
    }
  })
})
