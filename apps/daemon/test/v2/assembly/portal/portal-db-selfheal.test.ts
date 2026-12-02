/**
 * 门户台账读面自愈测试（task-204 P1；docs/sentinel-logs/事故-portal8800-DB连接失鲜-2026-12-02.md §防复发 1）。
 *
 * 口径：corrupt 类错误（真引擎错误形状：code ERR_SQLITE_ERROR + errcode 主码 + errstr）→ 关旧连接重开、
 * 同一调用重试一次；重开抛错或重试仍失败 → 一次 onFatal + PortalDbUnavailableError（HTTP 503
 * portal-db-corrupt，绝不裸 500）；致命后短路不再触库；非 corrupt 类原样透传。
 * 状态机用假台账（确定性：真库在开着的连接上读页走缓存，无法稳定复现 malformed）；真引擎只用于
 * 证明分类器认得 store 开库路径抛出的真错误；装配层经 servePortal 真端口端到端（ledgerOpener 注入）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openLedger, type EventQuery, type Ledger } from '@studio-next/store'
import {
  createSelfHealingLedgerReader,
  isSqliteCorruptError,
  PORTAL_DB_CORRUPT_CODE,
  PortalDbUnavailableError,
  sqlitePrimaryCode,
} from '../../../../src/assembly/portal/ledger-selfheal.ts'
import { exitPortalOnDbFatal, PORTAL_DB_EXIT_FLUSH_MS, PORTAL_DB_EXIT_GRACE_MS, servePortal } from '../../../../src/assembly/portal/server.ts'
import { dropTree, makeTree, seedEvent, type PortalTree } from './fixtures.ts'

/** 复刻 node:sqlite 真错误形状（code/errcode/errstr 三字段；见仓内 probe：malformed=11、notadb=26） */
function sqliteError(errcode: number, errstr: string): Error {
  return Object.assign(new Error(errstr), { code: 'ERR_SQLITE_ERROR', errcode, errstr })
}
const MALFORMED = (): Error => sqliteError(11, 'database disk image is malformed')

interface FakeLedger extends Ledger {
  readonly closed: () => boolean
}

/** 假台账：按调用序从 failQueue 取「下一次读抛什么」；空队列=正常读 */
function fakeLedger(failQueue: Array<Error | null>): FakeLedger {
  let closed = false
  const base = { closed: () => closed }
  const read = <T>(value: T): T => {
    if (closed) throw new Error('database is not open')
    const next = failQueue.shift()
    if (next !== undefined && next !== null) throw next
    return value
  }
  const fake = {
    ...base,
    queryEvents: (query?: EventQuery) => read([{ seq: 1, event: 'HEARTBEAT', ts: 1, ...(query ?? {}) }]),
    kvGet: (_key: string) => read('mode'),
    close: () => {
      closed = true
    },
  }
  return fake as unknown as FakeLedger
}

describe('isSqliteCorruptError：corrupt 类判定（真引擎形状）', () => {
  const dirs: string[] = []
  const tmp = (): string => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sn-portal-selfheal-'))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('真库页头被毁 → store openLedger 抛 SQLITE_CORRUPT(11)，分类器认得', () => {
    const dbPath = path.join(tmp(), 'ledger.sqlite')
    openLedger(dbPath).close()
    const buf = readFileSync(dbPath)
    buf.fill(0, 100, Math.min(4096, buf.length))
    writeFileSync(dbPath, buf)
    let caught: unknown
    try {
      openLedger(dbPath)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(sqlitePrimaryCode(caught)).toBe(11)
    expect(isSqliteCorruptError(caught)).toBe(true)
  })

  it('非库文件 → SQLITE_NOTADB(26)；主码集 10/14 与文案兜底；BUSY/LOCKED/普通错误不认', () => {
    const notDb = path.join(tmp(), 'notdb.sqlite')
    writeFileSync(notDb, Buffer.alloc(8192, 0x41))
    let caught: unknown
    try {
      openLedger(notDb)
    } catch (err) {
      caught = err
    }
    expect(sqlitePrimaryCode(caught)).toBe(26)
    expect(isSqliteCorruptError(caught)).toBe(true)
    // 扩展码取低 8 位（SQLITE_CORRUPT_INDEX=779 → 11）
    expect(isSqliteCorruptError(sqliteError(779, 'database disk image is malformed'))).toBe(true)
    expect(isSqliteCorruptError(sqliteError(10, 'disk I/O error'))).toBe(true)
    expect(isSqliteCorruptError(sqliteError(522, 'disk I/O error'))).toBe(true)
    expect(isSqliteCorruptError(sqliteError(14, 'unable to open database file'))).toBe(true)
    // 被别层重新包装丢了 errcode：只认引擎固定文案
    expect(isSqliteCorruptError(new Error('query failed: database disk image is malformed'))).toBe(true)
    expect(isSqliteCorruptError(new Error('file is not a database'))).toBe(true)
    // 不认：锁竞争瞬态 / 普通错误 / 非对象
    expect(isSqliteCorruptError(sqliteError(5, 'database is locked'))).toBe(false)
    expect(isSqliteCorruptError(sqliteError(6, 'database table is locked'))).toBe(false)
    expect(isSqliteCorruptError(sqliteError(1, 'no such table: events'))).toBe(false)
    expect(isSqliteCorruptError(new Error('database is locked'))).toBe(false)
    expect(isSqliteCorruptError('database disk image is malformed')).toBe(false)
    expect(isSqliteCorruptError(null)).toBe(false)
  })
})

describe('createSelfHealingLedgerReader：重开重试一次 / 致命只落一次 / 非 corrupt 透传', () => {
  it('malformed 一次 → 关旧连接重开 → 同一调用重试成功（对调用方透明）', () => {
    const first = fakeLedger([MALFORMED()])
    const second = fakeLedger([])
    const opened = [first, second]
    const log = vi.fn()
    const onFatal = vi.fn()
    const reader = createSelfHealingLedgerReader({ open: () => opened.shift() as Ledger, log })
    reader.onFatal(onFatal)
    const events = reader.queryEvents({ since: 1 })
    expect(events).toHaveLength(1)
    expect(first.closed()).toBe(true)
    expect(second.closed()).toBe(false)
    expect(reader.stats()).toEqual({ reopens: 1, fatal: null })
    expect(onFatal).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]?.[0]).toMatch(/corrupt 类错误.*重开/)
  })

  it('重开后仍 malformed → 抛 PortalDbUnavailableError(stage=retry)，onFatal 恰一次；之后读短路不再重开不再告警', () => {
    const opened: FakeLedger[] = []
    const open = vi.fn(() => {
      const ledger = fakeLedger([MALFORMED(), MALFORMED()])
      opened.push(ledger)
      return ledger as Ledger
    })
    const log = vi.fn()
    const onFatal = vi.fn()
    const reader = createSelfHealingLedgerReader({ open, log, now: () => 42 })
    reader.onFatal(onFatal)
    let first: unknown
    try {
      reader.queryEvents()
    } catch (err) {
      first = err
    }
    expect(first).toBeInstanceOf(PortalDbUnavailableError)
    expect((first as PortalDbUnavailableError).stage).toBe('retry')
    expect((first as PortalDbUnavailableError).code).toBe(PORTAL_DB_CORRUPT_CODE)
    expect((first as PortalDbUnavailableError).message).toMatch(/malformed/)
    // 致命态：三次读全部立即抛 exiting，open 仍是 2 次（首开＋1 次重开），onFatal/log 不增长
    for (const _ of [1, 2, 3]) expect(() => reader.kvGet('runtime.write_mode')).toThrow(PortalDbUnavailableError)
    expect(open).toHaveBeenCalledTimes(2)
    expect(opened[0]?.closed()).toBe(true)
    expect(onFatal).toHaveBeenCalledTimes(1)
    expect(onFatal.mock.calls[0]?.[0]).toEqual({ stage: 'retry', message: 'database disk image is malformed', at: 42 })
    expect(log).toHaveBeenCalledTimes(2)
    expect(log.mock.calls[1]?.[0]).toMatch(/自愈失败（stage=retry）/)
    expect(reader.stats().fatal?.stage).toBe('retry')
  })

  it('重开本身抛错（链校验 fail-closed）→ stage=reopen 致命；旧连接已关', () => {
    const first = fakeLedger([MALFORMED()])
    const open = vi.fn().mockReturnValueOnce(first as Ledger).mockImplementationOnce(() => {
      throw new Error('CONFIG_INVALID/events-chain: verify failed')
    })
    const onFatal = vi.fn()
    const reader = createSelfHealingLedgerReader({ open })
    reader.onFatal(onFatal)
    expect(() => reader.queryEvents()).toThrow(PortalDbUnavailableError)
    expect(first.closed()).toBe(true)
    expect(onFatal).toHaveBeenCalledTimes(1)
    expect(onFatal.mock.calls[0]?.[0]).toMatchObject({ stage: 'reopen', message: 'CONFIG_INVALID/events-chain: verify failed' })
    expect(() => reader.queryEvents()).toThrow(PortalDbUnavailableError)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('非 corrupt 类错误原样透传：不重开、不致命；kvGet 路径同样走自愈', () => {
    const opened: FakeLedger[] = []
    const open = vi.fn(() => {
      const ledger = fakeLedger([new Error('CONFIG_INVALID/bad-query')])
      opened.push(ledger)
      return ledger as Ledger
    })
    const onFatal = vi.fn()
    const reader = createSelfHealingLedgerReader({ open })
    reader.onFatal(onFatal)
    expect(() => reader.queryEvents()).toThrow('CONFIG_INVALID/bad-query')
    expect(open).toHaveBeenCalledTimes(1)
    expect(onFatal).not.toHaveBeenCalled()
    // kvGet：第一次 malformed → 重开 → 成功
    const healable = fakeLedger([MALFORMED()])
    const healed = fakeLedger([])
    opened.length = 0
    const open2 = vi.fn(() => {
      const ledger = opened.length === 0 ? healable : healed
      opened.push(ledger)
      return ledger as Ledger
    })
    const reader2 = createSelfHealingLedgerReader({ open: open2 })
    expect(reader2.queryEvents()).toHaveLength(1)
    expect(() => reader2.kvGet('runtime.write_mode')).not.toThrow()
    expect(reader2.kvGet('runtime.write_mode')).toBe('mode')
    expect(open2).toHaveBeenCalledTimes(2)
    expect(reader2.stats().reopens).toBe(1)
  })
})

describe('exitPortalOnDbFatal：flush 窗后关监听 → exit(1) 恰一次；关不动有硬上限兜底', () => {
  it('正常路径：500ms 前不动 → 500ms close → close 完成后 exit(1) 一次；3s 硬上限不重复', async () => {
    vi.useFakeTimers()
    try {
      const exit = vi.fn()
      const close = vi.fn(async () => {})
      exitPortalOnDbFatal({ close }, exit)
      expect(close).not.toHaveBeenCalled()
      expect(exit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(PORTAL_DB_EXIT_FLUSH_MS)
      expect(close).toHaveBeenCalledTimes(1)
      expect(exit).toHaveBeenCalledWith(1)
      await vi.advanceTimersByTimeAsync(PORTAL_DB_EXIT_GRACE_MS)
      expect(exit).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('close 挂死/拒绝 → 3s 硬上限仍 exit(1)（不被长连拖住）', async () => {
    vi.useFakeTimers()
    try {
      const exit = vi.fn()
      const close = vi.fn(() => new Promise<void>(() => {}))
      exitPortalOnDbFatal({ close }, exit)
      await vi.advanceTimersByTimeAsync(PORTAL_DB_EXIT_FLUSH_MS + 10)
      expect(exit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(PORTAL_DB_EXIT_GRACE_MS)
      expect(exit).toHaveBeenCalledTimes(1)
      expect(exit).toHaveBeenCalledWith(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('servePortal 端到端：真端口真 HTTP（ledgerOpener 注入 corrupt 类错误）', () => {
  let tree: PortalTree
  afterEach(() => {
    if (tree !== undefined) dropTree(tree)
  })

  /** 包一层真台账：第 n 次读（1 基）抛 malformed；close 透传 */
  function flakyLedger(failAt: ReadonlySet<number>): { ledger: Ledger; reads: () => number } {
    const real = openLedger(tree.dbPath)
    let reads = 0
    const guard = <T>(value: T): T => {
      reads += 1
      if (failAt.has(reads)) throw MALFORMED()
      return value
    }
    const wrapped = {
      ...real,
      queryEvents: (query?: EventQuery) => guard(real.queryEvents(query)),
      kvGet: (key: string) => guard(real.kvGet(key)),
    } as unknown as Ledger
    return { ledger: wrapped, reads: () => reads }
  }

  async function startPortal(opener: (dbPath: string) => Ledger, onDbFatal: (info: unknown) => void) {
    return servePortal({
      companyDir: tree.companyDir,
      dbPath: tree.dbPath,
      platformRoot: tree.platformRoot,
      chat: { transport: null, defaultActorId: 'panel' },
      port: 0,
      ledgerOpener: opener,
      onDbFatal,
    })
  }

  it('失鲜一次 → 自愈重试：根页与 /api/stats 照常 200，不触发致命处置', async () => {
    tree = makeTree('sn-portal-selfheal-e2e-')
    seedEvent(tree.ledger, { ts: Date.now(), event: 'HEARTBEAT' })
    const opened: ReturnType<typeof flakyLedger>[] = []
    const onDbFatal = vi.fn()
    const handle = await startPortal(() => {
      const entry = flakyLedger(new Set(opened.length === 0 ? [2] : []))
      opened.push(entry)
      return entry.ledger
    }, onDbFatal)
    try {
      const base = `http://127.0.0.1:${String(handle.port)}`
      const root = await fetch(`${base}/`)
      const stats = await fetch(`${base}/api/stats`)
      expect(root.status).toBe(200)
      expect(await root.text()).toContain('<h1>门户测试公司</h1>')
      expect(stats.status).toBe(200)
      expect(((await stats.json()) as { ok: boolean }).ok).toBe(true)
      // 第 2 次读（stats 聚合内）malformed → 重开 → 重试成功：恰好 1 次重开、0 次致命
      expect(opened).toHaveLength(2)
      expect(onDbFatal).not.toHaveBeenCalled()
    } finally {
      await handle.close()
    }
  })

  it('重开后仍 malformed → /api/stats 503 portal-db-corrupt（非裸 500）、根页独立 503 页、onDbFatal 一次', async () => {
    tree = makeTree('sn-portal-selfheal-e2e-')
    seedEvent(tree.ledger, { ts: Date.now(), event: 'HEARTBEAT' })
    let opens = 0
    const onDbFatal = vi.fn()
    const handle = await startPortal(() => {
      opens += 1
      // 首开正常；重开后每次读都 malformed（= 库真坏，重开无益）
      return flakyLedger(opens === 1 ? new Set([1]) : new Set([1, 2, 3, 4, 5, 6, 7, 8])).ledger
    }, onDbFatal)
    try {
      const base = `http://127.0.0.1:${String(handle.port)}`
      const stats = await fetch(`${base}/api/stats`)
      expect(stats.status).toBe(503)
      const body = (await stats.json()) as { ok: boolean; error: { code: string; message: string } }
      expect(body.ok).toBe(false)
      expect(body.error.code).toBe(PORTAL_DB_CORRUPT_CODE)
      expect(body.error.message).toMatch(/malformed/)
      expect(opens).toBe(2)
      expect(onDbFatal).toHaveBeenCalledTimes(1)
      expect(onDbFatal.mock.calls[0]?.[0]).toMatchObject({ stage: 'retry' })
      // 致命态：页面端点独立 503 页（含稳定码；无 listenHono 兜底裸 500 文案）、404 页同样不落裸 500
      const root = await fetch(`${base}/`)
      expect(root.status).toBe(503)
      const html = await root.text()
      expect(html).toContain(PORTAL_DB_CORRUPT_CODE)
      expect(html).not.toContain('portal internal error')
      const missing = await fetch(`${base}/no-such-page`)
      expect(missing.status).toBe(503)
      expect(await missing.text()).toContain(PORTAL_DB_CORRUPT_CODE)
      // API 404 不触库：致命态仍应是结构化 404（not-found），而不是被误伤成 503
      const apiMissing = await fetch(`${base}/api/no-such`)
      expect(apiMissing.status).toBe(404)
      expect(((await apiMissing.json()) as { error: { code: string } }).error.code).toBe('not-found')
      // 仍只有一次致命、两次开库（短路生效）
      expect(onDbFatal).toHaveBeenCalledTimes(1)
      expect(opens).toBe(2)
      expect(handle.port).toBeGreaterThan(0)
    } finally {
      await handle.close()
    }
  })
})
