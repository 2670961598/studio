/**
 * portal-cache-swr.test —— task-210 P2：门户 :8800 冷首击/间歇慢请求优化的行为冻结。
 *
 * 依据：docs/plan/11-公司门户-2026-11-23.md §十一（缓存语义：5s 新鲜／过期回旧值＋后台刷新／单飞／
 * 30s 旧值硬上限／失败退避；台账读按本司 slug 走索引；冷首击 ≤2s 目标）。
 *
 * 全部隔离：进程内 createPortalApp(...).request() 直打＋临时夹具树（fixtures.makeTree）＋
 * servePortal 真监听走 port 0（系统分配隔离端口）；台账为临时库，不碰生产 :8800。
 * 扫描器经 PortalDataOptions.ticketScan 注入「可控时序替身」——过期/并发/失败语义确定性断言，
 * 不靠 sleep 猜时序；worker 真扫描另以临时平台根端到端验证。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Hono, type Context } from 'hono'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { listIssues } from '@studio-next/localplatform'
import type { IssueRecord } from '@studio-next/contract'
import { createPortalApp, mountCompany, servePortal } from '../../../../src/assembly/portal/server.ts'
import { createPortalData, type PortalDataOptions } from '../../../../src/assembly/portal/data.ts'
import { PORTAL_SLOW_REQUEST_MS, formatRequestLine, portalRequestTiming } from '../../../../src/assembly/portal/req-timing.ts'
import { createSwrCache } from '../../../../src/assembly/portal/swr-cache.ts'
import { createTicketScanner } from '../../../../src/assembly/portal/ticket-scanner.ts'
import { COMPANY, dropTree, makeTree, seedEvent, type PortalTree } from './fixtures.ts'

const VERSION = 'test'

/** 让 setImmediate 排空的微任务栅栏（装载体延后到 setImmediate——发请求后先过栅栏再数调用） */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** 显式 resolve/reject 的挂起 Promise（装载替身的时序把手） */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (v: T) => void; readonly reject: (err: unknown) => void } {
  let resolve!: (v: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface PendingScan {
  readonly resolve: (list: IssueRecord[]) => void
  readonly reject: (err: unknown) => void
}

/** 可控时序扫描替身：每次调用挂起，由用例显式 resolve/reject */
function deferredScanner() {
  const calls: PendingScan[] = []
  return {
    calls,
    scan: (): Promise<IssueRecord[]> => new Promise<IssueRecord[]>((resolve, reject) => calls.push({ resolve, reject })),
  }
}

/** 竞速护栏：请求若错误地等待后台刷新，这里以 'timeout' 暴露而非挂死用例 */
async function settle(p: Response | Promise<Response>, ms = 2_000): Promise<Response | 'timeout'> {
  return Promise.race([p, new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms))])
}

async function json(res: Response): Promise<{ ok: boolean; total: number; items: IssueRecord[] }> {
  return (await res.json()) as { ok: boolean; total: number; items: IssueRecord[] }
}

let tree: PortalTree

beforeAll(() => {
  tree = makeTree('sn-portal-swr-')
})
afterAll(() => dropTree(tree))

const cleanups: Array<() => Promise<void> | void> = []

async function build(over: Partial<PortalDataOptions> = {}, chat: { transport: null } = { transport: null }) {
  const mounted = await mountCompany(tree.companyDir)
  const data = createPortalData({
    company: mounted.snapshot,
    companyDir: tree.companyDir,
    mission: mounted.mission,
    platformRoot: tree.platformRoot,
    ledger: tree.ledger,
    chatStats: async () => ({ available: false, rooms: 0, messages: 0 }),
    ...over,
  })
  return { data, app: createPortalApp({ data, chat: { transport: chat.transport, defaultActorId: 'PRIME-0' }, version: VERSION }) }
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.restoreAllMocks()
})

describe('swr-cache：stale-while-revalidate ＋ 单飞（假时钟＋挂起装载）', () => {
  it('冷启动：并发首击合流为一次装载，全部等同一值（hit=wait）', async () => {
    let clock = 1_000
    const pending: Array<ReturnType<typeof deferred<number>>> = []
    const load = vi.fn(() => {
      const d = deferred<number>()
      pending.push(d)
      return d.promise
    })
    const cache = createSwrCache<number>({ label: 'x', ttlMs: 5_000, maxStaleMs: 30_000, load, now: () => clock })
    const gets = [cache.get(), cache.get(), cache.get(), cache.get()]
    await tick()
    expect(load).toHaveBeenCalledTimes(1) // 单飞
    expect(await Promise.race([gets[0], tick().then(() => 'pending')])).toBe('pending') // 无旧值不冒充
    pending[0]?.resolve(42)
    const hits = await Promise.all(gets)
    expect(hits.map((h) => h.hit)).toEqual(['wait', 'wait', 'wait', 'wait'])
    expect(hits.every((h) => h.value === 42)).toBe(true)
  })

  it('新鲜窗内不重装载；过期立即回旧值（hit=stale）且并发只后台刷一次', async () => {
    let clock = 1_000
    const pending: Array<ReturnType<typeof deferred<number>>> = []
    const load = vi.fn(() => {
      const d = deferred<number>()
      pending.push(d)
      return d.promise
    })
    const cache = createSwrCache<number>({ label: 'x', ttlMs: 5_000, maxStaleMs: 30_000, load, now: () => clock })
    const g0 = cache.get()
    await tick()
    expect(load).toHaveBeenCalledTimes(1)
    pending[0]?.resolve(1)
    expect((await g0).value).toBe(1)
    clock += 1_000
    expect(await cache.get()).toMatchObject({ hit: 'fresh', value: 1, ageMs: 1_000 })
    expect(load).toHaveBeenCalledTimes(1) // 新鲜窗内零装载
    clock += 5_000 // 龄 6s：过期
    const stale = [cache.get(), cache.get(), cache.get()]
    expect(await Promise.race([stale[0], tick().then(() => 'pending')])).toMatchObject({ hit: 'stale', value: 1 }) // 不等刷新
    expect((await Promise.all(stale)).map((h) => h.hit)).toEqual(['stale', 'stale', 'stale'])
    expect(load).toHaveBeenCalledTimes(1) // 三个请求都已返回，刷新尚未起跑＝不在请求路径上
    await tick()
    expect(load).toHaveBeenCalledTimes(2) // 并发只刷一次
    pending[1]?.resolve(2)
    await tick()
    expect(await cache.get()).toMatchObject({ hit: 'fresh', value: 2, ageMs: 0 })
  })

  it('龄超硬上限（≥ maxStaleMs）不再回旧值：等刷新完成', async () => {
    let clock = 1_000
    const pending: Array<ReturnType<typeof deferred<number>>> = []
    const load = vi.fn(() => {
      const d = deferred<number>()
      pending.push(d)
      return d.promise
    })
    const cache = createSwrCache<number>({ label: 'x', ttlMs: 5_000, maxStaleMs: 30_000, load, now: () => clock })
    const g0 = cache.get()
    await tick()
    pending[0]?.resolve(1)
    expect((await g0).value).toBe(1)
    clock += 30_001
    const g = cache.get()
    expect(await Promise.race([g, tick().then(() => 'pending')])).toBe('pending') // 旧值太老：等
    pending[1]?.resolve(9)
    expect(await g).toMatchObject({ hit: 'wait', value: 9 })
  })

  it('刷新失败：留上一好值（stale）＋一个 TTL 内不重试（退避）；过退避窗再试；无旧值时错误上抛', async () => {
    let clock = 1_000
    const pending: Array<ReturnType<typeof deferred<number>>> = []
    const load = vi.fn(() => {
      const d = deferred<number>()
      pending.push(d)
      return d.promise
    })
    const cache = createSwrCache<number>({ label: 'x', ttlMs: 5_000, maxStaleMs: 30_000, load, now: () => clock })
    const g0 = cache.get()
    await tick()
    pending[0]?.resolve(1)
    await g0
    clock += 6_000 // 过期
    void cache.get() // 触发后台刷新
    await tick()
    expect(load).toHaveBeenCalledTimes(2)
    pending[1]?.reject(new Error('disk gone')) // 刷新失败
    await tick()
    expect(await cache.get()).toMatchObject({ hit: 'stale', value: 1, ageMs: 6_000 }) // 旧值仍在
    expect(load).toHaveBeenCalledTimes(2) // 退避：失败后一个 TTL 内不重扫
    clock += 5_000
    void cache.get()
    await tick()
    expect(load).toHaveBeenCalledTimes(3) // 过退避窗重试
    pending[2]?.resolve(2)
    await tick()
    expect((await cache.get()).value).toBe(2)
    // 无旧值＋装载失败：错误上抛（调用方降级）
    const cold = createSwrCache<number>({ label: 'c', ttlMs: 5_000, maxStaleMs: 30_000, load: () => Promise.reject(new Error('boom')), now: () => clock })
    await expect(cold.get()).rejects.toThrow('boom')
  })
})

describe('ticket-scanner：worker 线程全树扫描', () => {
  it('结果与同步 listIssues 同集同序；坏事件流按错误上抛', async () => {
    const bad = path.join(tree.root, 'bad-platform')
    mkdirSync(path.join(bad, 'issues'), { recursive: true })
    writeFileSync(path.join(bad, 'issues', 'LOCAL-1.jsonl'), 'not-json\n')
    expect(await createTicketScanner(tree.platformRoot)()).toEqual(listIssues(tree.platformRoot, {}))
    await expect(createTicketScanner(bad)()).rejects.toThrow()
  })
})

describe('门户数据层：冷首击／过期回旧值／并发合流／硬上限／失败留好值', () => {
  it('冷启动首击等首扫；新鲜窗内不重扫', async () => {
    const s = deferredScanner()
    const list = listIssues(tree.platformRoot, {})
    const { app } = await build({ ticketScan: s.scan })
    const first = app.request('/api/tickets')
    await tick()
    expect(s.calls).toHaveLength(1)
    expect(await Promise.race([first, tick().then(() => 'pending')])).toBe('pending') // 不拿空清单冒充 0 张
    s.calls[0]?.resolve(list)
    expect((await json(await first)).total).toBe(list.length)
    expect((await json(await app.request('/api/tickets'))).total).toBe(list.length)
    expect(s.calls).toHaveLength(1)
  })

  it('TTL 过期：立即回旧值（200、同一批单）＋并发只后台刷一次；刷新完成后换新值', async () => {
    let clock = 1_000
    const s = deferredScanner()
    const list = listIssues(tree.platformRoot, {})
    const { app } = await build({ ticketScan: s.scan, now: () => clock })
    const first = app.request('/api/tickets')
    await tick()
    s.calls[0]?.resolve(list)
    await first
    clock += 6_000
    const round = [app.request('/api/tickets'), app.request('/api/tickets'), app.request('/tickets'), app.request('/')]
    const res = await Promise.all(round.map((r) => settle(r)))
    expect(res.every((r) => r !== 'timeout' && r.status === 200)).toBe(true) // 旧值即时返回
    await tick()
    expect(s.calls).toHaveLength(2) // 三个请求合流为一次刷新
    const shrunk = list.slice(1)
    s.calls[1]?.resolve(shrunk)
    await tick()
    expect((await json(await app.request('/api/tickets'))).total).toBe(shrunk.length)
  })

  it('龄超硬上限：不再回旧值，等刷新完成（数据不假）', async () => {
    let clock = 1_000
    const s = deferredScanner()
    const list = listIssues(tree.platformRoot, {})
    const { app } = await build({ ticketScan: s.scan, now: () => clock })
    const first = app.request('/api/tickets')
    await tick()
    s.calls[0]?.resolve(list)
    await first
    clock += 31_000
    const r = app.request('/api/tickets')
    expect(await settle(r, 300)).toBe('timeout') // 硬上限外：等
    await tick()
    s.calls[1]?.resolve(list)
    const body = await json(await r)
    expect(body.total).toBe(list.length)
  })
})

describe('门户数据层：台账读走本司索引', () => {
  it('/ 与 /api/stats 的 queryEvents 一律带 company=<slug>', async () => {
    seedEvent(tree.ledger, { ts: Date.now(), event: 'HEARTBEAT' })
    const { app } = await build()
    const spy = vi.spyOn(tree.ledger, 'queryEvents')
    expect((await app.request('/')).status).toBe(200)
    expect((await app.request('/api/stats')).status).toBe(200)
    expect(spy.mock.calls.length).toBeGreaterThan(0)
    for (const call of spy.mock.calls) expect(call[0]).toMatchObject({ company: COMPANY })
  })
})

describe('请求耗时观测：慢请求单行落 stderr', () => {
  it('格式单源：端点/状态/总耗时/分段；低于阈值不记', async () => {
    const lines: string[] = []
    const span = { segments: new Map([['platform', { ms: 8_390, note: 'wait age=0' }]]) }
    const line = formatRequestLine({ method: 'GET', path: '/', status: 200, ms: 8_412, span })
    expect(line).toBe('[portal] slow-req GET / 200 8412ms platform=8390(wait age=0)')
    const app = new Hono()
    app.use('*', portalRequestTiming((l) => lines.push(l)))
    app.get('/slow', async (c) => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return c.json({ ok: true })
    })
    app.get('/fast', (c) => c.json({ ok: true }))
    await app.request('/slow')
    await app.request('/fast')
    expect(lines).toHaveLength(0) // 40ms < 阈：不刷日志
    expect(PORTAL_SLOW_REQUEST_MS).toBeGreaterThan(40)
  })

  it('真慢请求（≥阈）落一行：含端点、状态、serialize 分段', async () => {
    const lines: string[] = []
    const app = new Hono()
    app.use('*', portalRequestTiming((l) => lines.push(l)))
    app.get('/slow', async (c: Context) => {
      await new Promise((resolve) => setTimeout(resolve, PORTAL_SLOW_REQUEST_MS + 50))
      return c.json({ ok: true })
    })
    await app.request('/slow')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\[portal\] slow-req GET \/slow 200 \d+(\.\d+)?ms serialize=\d+(\.\d+)?\(json\)$/)
  })
})

describe('servePortal 真监听（隔离端口＋临时台账/平台）：冷首击耗时', () => {
  it('首击 GET / 与 /api/stats 均 200 且 ≤2s；worker 扫描不阻塞监听', async () => {
    const big = makeTree('sn-portal-cold-')
    cleanups.push(() => dropTree(big))
    // 400 张单（远小于生产 2399；冷态成本主要是 worker 首拉＋文件读）
    const base = JSON.stringify({ type: 'created', ts: '2026-11-20T10:00:00.000Z', state: '新单', input: { title: '冷首击夹具' } })
    for (let i = 0; i < 400; i += 1) writeFileSync(path.join(big.platformRoot, 'issues', `LOCAL-${String(i + 10)}.jsonl`), `${base}\n`)
    seedEvent(big.ledger, { ts: Date.now(), event: 'HEARTBEAT' })
    const handle = await servePortal({ companyDir: big.companyDir, dbPath: big.dbPath, platformRoot: big.platformRoot, chat: { transport: null, defaultActorId: 'PRIME-0' }, port: 0 })
    cleanups.push(() => handle.close())
    const url = `http://127.0.0.1:${String(handle.port)}`
    const t0 = performance.now()
    const [root, stats] = await Promise.all([fetch(url + '/'), fetch(url + '/api/stats')])
    const firstHitMs = performance.now() - t0
    expect(root.status).toBe(200)
    expect(stats.status).toBe(200)
    expect(((await stats.json()) as { ok: boolean }).ok).toBe(true)
    expect(firstHitMs).toBeLessThanOrEqual(2_000) // 冷首击目标 ≤2s
    const t1 = performance.now()
    expect((await fetch(url + '/api/stats')).status).toBe(200)
    expect(performance.now() - t1).toBeLessThan(500) // 稳态低延迟不受影响
  })
})
