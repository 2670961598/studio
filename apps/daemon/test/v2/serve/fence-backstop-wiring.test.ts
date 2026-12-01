/**
 * fence-backstop-wiring —— serve 装配面：worker 兜底续期接入心跳（task-184）
 *
 * 依据：docs/quality/writer-fencing.md §10.2（装配：心跳 onRenewed→worker 待命；裁决类失败同一 onError；
 * 续期滞后 onLate 留痕；healthz 加法字段 fence）。
 *
 * 场景（真实 SQLite＋真实 worker＋真实心跳；主线程 Atomics.wait 真阻塞，模拟 engine.tick 内同步 I/O 卡死）：
 *   主线程阻塞 > TTL（< 宽限）→ 期间 worker 代续期（日志 `[fence-backstop] worker 代续期`）→ 解卡后心跳续期
 *   **成功**（不触发 onError；无兜底时同一阻塞必判过期 → 对照用例证明）→ 留 `[fence-heartbeat] 续期滞后` 行
 *   → healthz fence 快照含 renewCount/workerRenewCount/lateMs/graceExhausted=false/backstopReady=true。
 *
 * 变异口径：去掉装配（不接 backstop）→ 对照用例转绿、主用例转红；去掉 onLate 接线 → 滞后行缺失转红。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { openLedgerWriter, startWriterFenceHeartbeat, type WriterFenceHeartbeat } from '@studio-next/store'
import { attachFenceRenewBackstop, type FenceBackstopWiring } from '../../../src/assembly/serve/lifecycle/fence-backstop.ts'
import { markActivity } from '../../../src/engine/tools/activity-point.ts'

const TTL_MS = 1_000
const INTERVAL_MS = 200

function blockMainThread(durationMs: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, durationMs)
}

let dir: string
let dbPath: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'fence-backstop-wiring-'))
  dbPath = path.join(dir, 'ledger.sqlite')
})
afterAll(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
})

describe('fence-backstop-wiring（task-184）', () => {
  it('主线程阻塞 > TTL（< 宽限）：worker 代续期，解卡后心跳续期成功——不自停；滞后与代续期留痕；healthz 快照', async () => {
    const writer = openLedgerWriter(dbPath, 'daemon:wiring-test', { ttlMs: TTL_MS })
    const out: string[] = []
    const err: string[] = []
    const errors: unknown[] = []
    let wiring: FenceBackstopWiring | undefined
    let hb: WriterFenceHeartbeat | undefined
    hb = startWriterFenceHeartbeat(writer.writerFence, {
      intervalMs: INTERVAL_MS,
      onError: (e) => errors.push(e),
      onRenewed: () => wiring?.backstop.notifyRenewed(Date.now()),
      onLate: (info) => wiring?.onLate(info),
      unref: false,
    })
    wiring = attachFenceRenewBackstop({
      dbPath,
      grant: writer.writerFence.currentGrant(),
      intervalMs: INTERVAL_MS,
      graceMs: 10_000,
      onError: (e) => errors.push(e),
      log: (l) => out.push(l),
      errorLine: (l) => err.push(l),
    })
    // worker 开库进入待命才阻塞（并行跑时 worker 起得慢；就位行本身就是观测点）
    const deadline = Date.now() + 10_000
    while (!out.some((l) => l.startsWith('[fence-backstop] worker 就位'))) {
      if (Date.now() > deadline) throw new Error('worker 未就位')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const before = hb.renewCount()
    markActivity('test.sync-segment') // task-187：卡前最后进入的段（代续期行须回指它）
    blockMainThread(TTL_MS * 2 + 300) // 2.3s > TTL
    // 解卡：主线程同步复核（模拟主循环拍顶 renewIfDue）——围栏由 worker 续着，续期成功、不触发 onError
    expect(hb.renewIfDue(Date.now())).toBe(true)
    expect(errors).toEqual([])
    expect(hb.isStopped()).toBe(false)
    expect(hb.renewCount()).toBe(before + 1)
    expect(() => writer.writerFence.assertCurrent('wiring:after-block')).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 50)) // 解卡瞬间 port 消息尚未派发：等一轮事件循环
    const renewedLines = out.filter((l) => l.startsWith('[fence-backstop] worker 代续期'))
    expect(renewedLines.length).toBeGreaterThanOrEqual(1)
    // task-187：代续期行附「主线程最后活动位置」——回指卡前最后进入的段（解卡后回看位置戳）
    for (const l of renewedLines) expect(l).toMatch(/ 主线程最后活动位置=test\.sync-segment@\d{4}-\d{2}-\d{2}T.*Z（其后空档≈\d+ms）$/)
    expect(err.some((l) => l.startsWith('[fence-heartbeat] 续期滞后') && l.includes(`>TTL/2=${String(TTL_MS / 2)}ms`))).toBe(true)
    const snap = wiring.healthz(hb)
    expect(snap.ttlMs).toBe(TTL_MS)
    expect(snap.workerRenewCount).toBeGreaterThanOrEqual(1)
    expect(snap.renewCount).toBeGreaterThanOrEqual(before + 1) // 解卡后积压的心跳定时器也会补一次续期
    expect(snap.lateMs).toBeGreaterThan(TTL_MS)
    expect(snap.graceExhausted).toBe(false)
    expect(snap.backstopReady).toBe(true) // 兜底就绪位（返工：healthz fence.backstopReady）
    wiring.backstop.stop()
    hb.stop()
    writer.close()
  })

  it('对照：同一阻塞、不接兜底 → 解卡即 writer-fence-expired（事故复现；证明用例 1 的绿来自兜底）', () => {
    const writer = openLedgerWriter(dbPath, 'daemon:wiring-ctrl', { ttlMs: TTL_MS })
    const errors: unknown[] = []
    const hb = startWriterFenceHeartbeat(writer.writerFence, {
      intervalMs: INTERVAL_MS,
      onError: (e) => errors.push(e),
      unref: false,
    })
    blockMainThread(TTL_MS * 2 + 300)
    expect(hb.renewIfDue(Date.now())).toBe(false)
    expect(errors).toHaveLength(1)
    expect((errors[0] as { subcause?: string }).subcause).toBe('writer-fence-expired')
    expect(hb.isStopped()).toBe(true)
    hb.stop()
    writer.close()
  })
})
