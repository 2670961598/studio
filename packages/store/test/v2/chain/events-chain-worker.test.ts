/**
 * test/v2/chain/events-chain-worker —— 全量链校验 worker_threads 执行面（task-182）
 *
 * 依据：docs/quality/writer-fencing.md §9.8（boot-reverify 派发 worker：判据单源、判负不降级、
 * 基础设施失败 ≠ 链结论）、docs/quality/event-loop-stall-bound.md §6-1（已登记限制：流式重建与异步链校验同事件循环）。
 *
 * 覆盖：
 *   1. 真 worker 跑同一 `verifyEventsChainAsync`：报告与主线程分批版、同步 `verifyEventsChain` 逐字段一致；
 *      主连接保持打开期间只读连接照常读（WAL 多读）；
 *   2. 判负同源：篡改库在 worker 内被拒，name/category/subcause/message 与主线程版**逐字相同**
 *      （判据不因换线程降级）；
 *   3. 中止：中途 abort → `store/events-chain:verify-aborted`（未完成，不是链结论）；
 *      已中止的 signal 同样走 verify-aborted（同一错误形状，主线程不另造错误）；
 *   4. 基础设施失败 ≠ 链结论：库文件不存在（只读开库不建库）→ EventsChainWorkerError（无 subcause、不伪装判负）。
 *
 * 变异口径（逐条转红后复原）：
 *   - worker 内改跑同步/别的判据（如跳过覆盖反向核对）→ 用例 1/2 转红；
 *   - failed 不回传 subcause（或主线程不重抛）→ 用例 2 转红；
 *   - abort 不转发到 worker（或 worker 不在批间检查信号）→ 用例 3 转红（要么 resolve 要么超时）；
 *   - infra 失败伪装成链判负/吞掉 → 用例 4 转红。
 *
 * 「结算后无遗留 worker 线程」不再从主线程 assert（verifier 指出原断言空转）：`process.getActiveResourcesInfo()`
 * 不列 Worker（恒 0，断言永真）；Worker 句柄不外露，主线程无其它廉价可观测面。该保证由实现结构给出——
 * promise 只在 worker `exit` 事件后结算、worker 任何路径都 finally 关库再退出（events-chain-worker.ts 头注）。
 *
 * 隔离：临时目录真文件库；不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EventsChainWorkerError,
  isEventsChainWorkerError,
  openLedger,
  verifyEventsChain,
  verifyEventsChainAsync,
  verifyEventsChainInWorker,
} from '../../../src/index.ts'
import { eventRecord, T0, ulid } from '../fixtures.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 建 rows 行事件库：先建 schema，批量直插 events，再由正规打开路径补链（openLedger→anchorEventsChain） */
function buildLedger(rows: number): { dbPath: string; ledger: ReturnType<typeof openLedger> } {
  const dir = mkdtempSync(path.join(tmpdir(), 'sn-chain-worker-'))
  dirs.push(dir)
  const dbPath = path.join(dir, 'ledger.sqlite')
  openLedger(dbPath).close()
  const raw = new DatabaseSync(dbPath)
  raw.exec('BEGIN')
  const stmt = raw.prepare('INSERT INTO events (id, ts, company, issue, event, actor, attempt, level, dept, tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  for (let i = 0; i < rows; i += 1) {
    const rec = eventRecord({ id: ulid(T0 + i, i + 1), ts: T0 + i })
    stmt.run(rec.id, rec.ts, rec.company, rec.issue, rec.event, rec.actor, rec.attempt, rec.level, rec.dept, '{}')
  }
  raw.exec('COMMIT')
  raw.close()
  return { dbPath, ledger: openLedger(dbPath) }
}

/** 文件级篡改模拟（打开态同连接）：摘 events 的 append-only 触发器后改一行内容（链哈希不再匹配） */
function tamper(ledger: ReturnType<typeof openLedger>, id: string): void {
  ledger.db.exec('DROP TRIGGER trg_events_no_update')
  ledger.db.prepare("UPDATE events SET note = 'tampered' WHERE id = ?").run(id)
}

const errorShape = (err: unknown): Record<string, unknown> => {
  const e = err as { name?: unknown; category?: unknown; message?: unknown; subcause?: unknown }
  return { name: e.name, category: e.category, message: e.message, subcause: e.subcause }
}

describe('全量链校验 worker_threads 执行面（task-182；writer-fencing §9.8）', () => {
  it('真 worker 跑同一 verifyEventsChainAsync：报告与主线程分批版、同步 verifyEventsChain 逐字段一致；主连接打开期间只读连接照常读', async () => {
    const { dbPath, ledger } = buildLedger(3_000)
    try {
      const sync = verifyEventsChain(ledger.db)
      const inThread = await verifyEventsChainAsync(ledger.db)
      const report = await verifyEventsChainInWorker(dbPath)
      expect(report).toEqual(sync)
      expect(report).toEqual(inThread)
      expect(report.events).toBe(3_000)
      expect(report.seq).toBe(3_000)
    } finally {
      ledger.close()
    }
  })

  it('判负同源：篡改库在 worker 内被拒，name/category/subcause/message 与主线程版逐字相同（判据不因换线程降级）', async () => {
    const { dbPath, ledger } = buildLedger(50)
    tamper(ledger, ulid(T0 + 10, 11))
    try {
      let inThread: unknown
      await verifyEventsChainAsync(ledger.db).then(
        () => undefined,
        (err: unknown) => {
          inThread = err
        },
      )
      expect(inThread).toBeInstanceOf(Error)
      const worker = await verifyEventsChainInWorker(dbPath).then(
        () => undefined,
        (err: unknown) => err,
      )
      expect(worker).toBeInstanceOf(Error)
      // 主线程 errorLineOf/subcauseOf 读的字段齐备：锁存语义与主线程版一致
      expect(errorShape(worker!)).toEqual(errorShape(inThread!))
      expect((worker as { subcause?: unknown }).subcause).toMatch(/^store\/events-chain:/)
      expect((worker as { subcause?: unknown }).subcause).not.toBe('store/events-chain:verify-aborted')
      expect(isEventsChainWorkerError(worker)).toBe(false)
    } finally {
      ledger.close()
    }
  })

  it('中止：中途 abort → verify-aborted（未完成，非链结论）；已中止的 signal 同样走 verify-aborted', async () => {
    const { dbPath, ledger } = buildLedger(3_000)
    try {
      const controller = new AbortController()
      const pending = verifyEventsChainInWorker(dbPath, { signal: controller.signal })
      setTimeout(() => controller.abort(), 5)
      await expect(pending).rejects.toMatchObject({ name: 'Error', subcause: 'store/events-chain:verify-aborted' })

      const aborted = new AbortController()
      aborted.abort()
      await expect(verifyEventsChainInWorker(dbPath, { signal: aborted.signal })).rejects.toMatchObject({ subcause: 'store/events-chain:verify-aborted' })
    } finally {
      ledger.close()
    }
  })

  it('基础设施失败 ≠ 链结论：库文件不存在（只读开库不建库）→ EventsChainWorkerError（无 subcause、不伪装判负）', async () => {
    const err = await verifyEventsChainInWorker(path.join(tmpdir(), 'sn-chain-worker-missing', 'ledger.sqlite')).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(isEventsChainWorkerError(err)).toBe(true)
    expect(err).toBeInstanceOf(EventsChainWorkerError)
    expect((err as { subcause?: unknown }).subcause).toBeUndefined()
    expect((err as Error).message).toContain('只读开库失败')
  })
})
