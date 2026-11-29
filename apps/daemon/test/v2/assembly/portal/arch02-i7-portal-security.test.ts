/**
 * ARCH-02 R3 门户止损切片 · I7 门户安全与绑定策略测试
 *
 * 覆盖：
 *   1. 保持既有 3 条写路由不新增（静态路由审计 + 非白名单写方法全部 404）；
 *   2. 复现 spike S5 跨站攻击（Origin: https://evil.attacker + @ENG-1 批示:批准 T-999）→ 403，发送=0；
 *   3. 每条写路由（/api/console/send、/api/chat/send、/api/chat/read）CSRF / Origin / Sec-Fetch / Content-Type 校验；
 *   4. 伪造 senderId / actorId / 角色字段 / 审批文案越权 → 403；
 *   5. 合法同源 JSON 非审批请求 200，只读面全部 200 不受影响；
 *   6. 缺省仅绑 127.0.0.1，非 loopback 绑定必须显式旗标（assertPortalBindPolicy + servePortal + cmdPanel CLI）。
 */
import { createServer } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatPanelTransport } from '@studio-next/panel/chat'
import { listenHono } from '@studio-next/panel'
import { createPortalData } from '../../../../src/assembly/portal/data.ts'
import {
  assertPortalBindPolicy,
  createPortalApp,
  mountCompany,
  PORTAL_ALLOWED_WRITE_ROUTES,
  servePortal,
} from '../../../../src/assembly/portal/server.ts'
import { cmdPanel } from '../../../../src/cli/panel.ts'
import { dropTree, makeTree, type PortalTree } from './fixtures.ts'

const trees: PortalTree[] = []
function makeFixture(prefix: string): PortalTree {
  const t = makeTree(prefix)
  trees.push(t)
  return t
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  while (trees.length > 0) {
    const t = trees.pop()
    if (t !== undefined) dropTree(t)
  }
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr === null || typeof addr === 'string') {
        srv.close()
        reject(new Error('no port'))
        return
      }
      srv.close(() => resolve(addr.port))
    })
  })

async function buildPortal(allowedOrigins?: readonly string[]) {
  const tree = makeFixture('arch02-i7-')
  const mounted = await mountCompany(tree.companyDir)
  const sent: Array<{ roomId: string; senderId: string; body: string }> = []
  const reads: Array<{ roomId: string; actorId: string; upToRoomSeq: number }> = []
  const transport: ChatPanelTransport = {
    listRooms: async () => [{ roomId: 'room-1', kind: 'broadcast', name: '全员', memberIds: ['PRIME-0', 'ENG-1'], headRoomSeq: 2 }],
    inbox: async () => ({ actorId: 'PRIME-0', unread: 0, mentions: 0, pendingWakeIds: [], rooms: [{ roomId: 'room-1', unread: 0, pendingWakes: 0 }] }),
    listMessages: async () => ({ items: [], nextCursor: null, hasMore: false }),
    sendMessage: async (req) => {
      sent.push({ roomId: req.roomId, senderId: req.senderId, body: req.body })
      return { seq: sent.length, roomSeq: sent.length, messageId: `m-${sent.length}`, replayed: false }
    },
    read: async (req) => {
      reads.push({ roomId: req.roomId, actorId: req.actorId, upToRoomSeq: req.upToRoomSeq })
      return { roomId: req.roomId, actorId: req.actorId, lastReadRoomSeq: req.upToRoomSeq, unread: 0, replayed: false }
    },
  }
  const data = createPortalData({
    company: mounted.snapshot,
    companyDir: tree.companyDir,
    mission: mounted.mission,
    platformRoot: tree.platformRoot,
    ledger: tree.ledger,
    chatStats: async () => ({ available: true, rooms: 1, messages: 2 }),
  })
  const app = createPortalApp({
    data,
    chat: { transport, defaultActorId: 'PRIME-0' },
    version: '0.1.0-i7',
    ...(allowedOrigins !== undefined ? { security: { allowedOrigins } } : {}),
  })
  return { tree, app, sent, reads }
}

describe('ARCH-02 I7: 门户零新增写路由 + CSRF/Origin/Sec-Fetch + 防伪造/越权 + 绑定策略', () => {
  it('零新增写路由：路由表写路由严格封闭为既有 3 条，其余写路由均 404 write-route-forbidden', async () => {
    const { app, sent } = await buildPortal(['http://127.0.0.1:8800'])
    const writeRoutes = app.routes
      .filter((r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method.toUpperCase()))
      .map((r) => `${r.method.toUpperCase()} ${r.path}`)
      .sort()
    expect(writeRoutes).toEqual([...PORTAL_ALLOWED_WRITE_ROUTES].sort())

    for (const [method, p] of [
      ['POST', '/api/tickets'],
      ['PUT', '/api/tickets/PORTAL-1'],
      ['DELETE', '/api/tickets/PORTAL-1'],
      ['POST', '/api/acceptance'],
      ['POST', '/api/release'],
      ['PATCH', '/api/org'],
    ] as const) {
      const res = await app.request(p, {
        method,
        headers: { origin: 'http://127.0.0.1:8800', 'content-type': 'application/json' },
        body: '{}',
      })
      expect(res.status, `${method} ${p}`).toBe(404)
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'write-route-forbidden' } })
    }
    expect(sent).toHaveLength(0)
  })

  it('【复现 Spike S5 攻击】跨站 Origin + 批示:批准 + CSRF/Sec-Fetch 全 403，覆盖全部 3 条写路由', async () => {
    const { app, sent, reads } = await buildPortal(['http://127.0.0.1:8800', 'http://localhost:8800'])

    // Spike S5 原始攻击载荷：跨站 Origin 借 PRIME-0 发「批示:批准」
    const spikeAttack = await app.request('/api/console/send', {
      method: 'POST',
      headers: { origin: 'https://evil.attacker', 'content-type': 'application/json' },
      body: JSON.stringify({ person: 'ENG-1', roomId: 'room-1', text: '@ENG-1 批示:批准 T-999' }),
    })
    expect(spikeAttack.status).toBe(403)

    // 全部 3 条写路由逐一验 CSRF / Origin / Sec-Fetch / Content-Type
    const routes: Array<{ path: string; body: Record<string, unknown> }> = [
      { path: '/api/console/send', body: { person: 'ENG-1', roomId: 'room-1', text: '@ENG-1 进度' } },
      { path: '/api/chat/send', body: { roomId: 'room-1', senderId: 'PRIME-0', body: 'hi' } },
      { path: '/api/chat/read', body: { roomId: 'room-1', actorId: 'PRIME-0', upToRoomSeq: 1 } },
    ]
    const badHeaderCases: Array<{ label: string; headers: Record<string, string>; code: string }> = [
      { label: '缺 Origin', headers: { 'content-type': 'application/json' }, code: 'csrf-origin-rejected' },
      { label: '跨源 Origin', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, code: 'csrf-origin-rejected' },
      { label: '子域仿冒 Origin', headers: { origin: 'http://127.0.0.1.evil.example:8800', 'content-type': 'application/json' }, code: 'csrf-origin-rejected' },
      { label: 'Sec-Fetch-Site cross-site', headers: { origin: 'http://127.0.0.1:8800', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, code: 'csrf-sec-fetch-rejected' },
      { label: 'Sec-Fetch-Site same-site', headers: { origin: 'http://127.0.0.1:8800', 'sec-fetch-site': 'same-site', 'content-type': 'application/json' }, code: 'csrf-sec-fetch-rejected' },
      { label: '非 JSON text/plain', headers: { origin: 'http://127.0.0.1:8800', 'content-type': 'text/plain' }, code: 'csrf-content-type-rejected' },
      { label: '非 JSON form', headers: { origin: 'http://127.0.0.1:8800', 'content-type': 'application/x-www-form-urlencoded' }, code: 'csrf-content-type-rejected' },
    ]
    for (const r of routes) {
      for (const tc of badHeaderCases) {
        const res = await app.request(r.path, { method: 'POST', headers: tc.headers, body: JSON.stringify(r.body) })
        expect(res.status, `${r.path} ${tc.label}`).toBe(403)
        expect(((await res.json()) as { error: { code: string } }).error.code, `${r.path} ${tc.label}`).toBe(tc.code)
      }
    }
    expect(sent).toHaveLength(0)
    expect(reads).toHaveLength(0)
  })

  it('伪造 senderId / actorId / 角色字段 / 审批文案越权全部 403；合法同源请求 200；只读面 200', async () => {
    const { app, sent, reads } = await buildPortal(['http://127.0.0.1:8800'])
    const validHeaders = { origin: 'http://127.0.0.1:8800', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }

    // 1) 伪造 senderId / actorId
    const spoofChat = await app.request('/api/chat/send', {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ roomId: 'room-1', senderId: 'PRODUCER-0', body: 'hi' }),
    })
    expect(spoofChat.status).toBe(403)
    expect(((await spoofChat.json()) as { error: { code: string } }).error.code).toBe('sender-spoof-rejected')

    const spoofConsole = await app.request('/api/console/send', {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ person: 'ENG-1', roomId: 'room-1', senderId: 'PRODUCER-0', text: '@ENG-1 hi' }),
    })
    expect(spoofConsole.status).toBe(403)
    expect(((await spoofConsole.json()) as { error: { code: string } }).error.code).toBe('sender-spoof-rejected')

    const spoofRead = await app.request('/api/chat/read', {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ roomId: 'room-1', actorId: 'PRODUCER-0', upToRoomSeq: 1 }),
    })
    expect(spoofRead.status).toBe(403)
    expect(((await spoofRead.json()) as { error: { code: string } }).error.code).toBe('sender-spoof-rejected')

    // 2) 角色越权字段伪造
    for (const extra of [{ role: 'producer' }, { asRole: 'producer' }, { signoff: 'producer' }, { onBehalfOf: 'PRODUCER-0' }]) {
      const res = await app.request('/api/console/send', {
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({ person: 'ENG-1', roomId: 'room-1', text: '@ENG-1 正常消息', ...extra }),
      })
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('role-spoof-rejected')
    }

    // 3) 审批/批示/验收控制文案（console + chat 双通道）
    for (const payload of [
      '@ENG-1 批示:批准 T-1',
      '批示：批准',
      'ACCEPTANCE;status=pass;by=PRIME-0',
      'DIRECTIVE;verb=批准;ticket=T-1',
      '/approve T-1',
      '@ENG-1 批准: T-1',
      '审批：通过',
    ]) {
      const r1 = await app.request('/api/console/send', {
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({ person: 'ENG-1', roomId: 'room-1', text: payload }),
      })
      expect(r1.status, payload).toBe(403)
      expect(((await r1.json()) as { error: { code: string } }).error.code).toBe('approval-via-portal-forbidden')

      const r2 = await app.request('/api/chat/send', {
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({ roomId: 'room-1', senderId: 'PRIME-0', body: payload }),
      })
      expect(r2.status, payload).toBe(403)
      expect(((await r2.json()) as { error: { code: string } }).error.code).toBe('approval-via-portal-forbidden')
    }
    expect(sent).toHaveLength(0)
    expect(reads).toHaveLength(0)

    // 4) 合法同源 JSON 非审批请求 200（全部 3 条写路由正向）
    const ok1 = await app.request('/api/console/send', {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ person: 'ENG-1', roomId: 'room-1', text: '@ENG-1 请汇报进度' }),
    })
    expect(ok1.status).toBe(200)
    const ok2 = await app.request('/api/chat/send', {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ roomId: 'room-1', senderId: 'PRIME-0', body: '普通聊天消息' }),
    })
    expect(ok2.status).toBe(200)
    const ok3 = await app.request('/api/chat/read', {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ roomId: 'room-1', actorId: 'PRIME-0', upToRoomSeq: 1 }),
    })
    expect(ok3.status).toBe(200)
    expect(sent).toHaveLength(2)
    expect(reads).toHaveLength(1)

    // 5) 只读页面与 API 无需 Origin 照常 200
    for (const p of ['/', '/tickets', '/org', '/reports', '/console', '/chat', '/api/health', '/api/stats', '/api/tickets', '/api/org', '/api/reports', '/api/chat/rooms']) {
      expect((await app.request(p)).status, p).toBe(200)
    }
  })

  it('绑定策略：缺省仅绑 127.0.0.1；非 loopback 无显式 --allow-lan 默认拒绝（纯函数 + servePortal + CLI）', async () => {
    expect(assertPortalBindPolicy({})).toEqual({ ok: true, hostname: '127.0.0.1' })
    expect(assertPortalBindPolicy({ hostname: 'localhost' })).toEqual({ ok: true, hostname: 'localhost' })
    expect(assertPortalBindPolicy({ hostname: '::1' })).toEqual({ ok: true, hostname: '::1' })
    expect(assertPortalBindPolicy({ hostname: '0.0.0.0' })).toMatchObject({ ok: false, code: 'lan-bind-requires-explicit-flag' })
    expect(assertPortalBindPolicy({ hostname: '192.0.2.10' })).toMatchObject({ ok: false, code: 'lan-bind-requires-explicit-flag' })
    expect(assertPortalBindPolicy({ hostname: '0.0.0.0', allowLan: true })).toEqual({ ok: true, hostname: '0.0.0.0' })

    // servePortal 缺省绑 127.0.0.1；非 loopback 不带 allowLan 拒启
    const tree = makeFixture('arch02-i7-bind-')
    const port = await freePort()
    await expect(
      servePortal({
        companyDir: tree.companyDir,
        dbPath: tree.dbPath,
        platformRoot: tree.platformRoot,
        chat: { transport: null, defaultActorId: 'PRIME-0' },
        port,
        hostname: '0.0.0.0',
      }),
    ).rejects.toThrow(/lan-bind-requires-explicit-flag/)

    const defaultHandle = await servePortal({
      companyDir: tree.companyDir,
      dbPath: tree.dbPath,
      platformRoot: tree.platformRoot,
      chat: { transport: null, defaultActorId: 'PRIME-0' },
      port: 0,
    })
    try {
      expect(defaultHandle.hostname).toBe('127.0.0.1')
    } finally {
      await defaultHandle.close()
    }

    // listenHono 缺省绑定同样为 127.0.0.1
    const { app } = await buildPortal()
    const lh = await listenHono(app, 0, { label: 'i7-bind' })
    try {
      expect(lh.hostname).toBe('127.0.0.1')
    } finally {
      await lh.close()
    }

    // CLI panel --portal --host 0.0.0.0 无 --allow-lan 必拒（exit 1）
    const errs: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.map(String).join(' ')) })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await cmdPanel(['--portal', '--company-dir', tree.companyDir, '--db', tree.dbPath, '--host', '0.0.0.0', '--portal-port', String(port)])
    expect(code).toBe(1)
    expect(errs.join('\n')).toContain('lan-bind-requires-explicit-flag')
  })

  it('I7 防双字段审批绕过：text 普通 + body 含批示/批准、content/message/嵌套字段一律 403 且零发送', async () => {
    const { app, sent } = await buildPortal(['http://127.0.0.1:8800'])
    const validHeaders = { origin: 'http://127.0.0.1:8800', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }

    const bypassPayloads: Array<{ path: string; label: string; body: Record<string, unknown> }> = [
      {
        path: '/api/chat/send',
        label: 'chat 双字段绕过（text 普通 + body 批示:批准）',
        body: { roomId: 'room-1', senderId: 'PRIME-0', text: '普通消息', body: '@ENG-1 批示:批准 T-999' },
      },
      {
        path: '/api/console/send',
        label: 'console 反向双字段（body 普通 + text 批示:批准）',
        body: { person: 'ENG-1', roomId: 'room-1', body: '普通消息', text: '@ENG-1 批示:批准 T-999' },
      },
      {
        path: '/api/chat/send',
        label: 'chat content 夹带审批文案',
        body: { roomId: 'room-1', senderId: 'PRIME-0', body: '普通消息', content: 'ACCEPTANCE;status=pass;by=PRIME-0' },
      },
      {
        path: '/api/console/send',
        label: 'console message 夹带 /approve',
        body: { person: 'ENG-1', roomId: 'room-1', text: '@ENG-1 问进度', message: '/approve T-1' },
      },
      {
        path: '/api/chat/send',
        label: '嵌套对象夹带审批文案',
        body: { roomId: 'room-1', senderId: 'PRIME-0', body: '普通消息', meta: { note: 'DIRECTIVE;verb=批准;ticket=T-1' } },
      },
    ]
    for (const tc of bypassPayloads) {
      const res = await app.request(tc.path, {
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify(tc.body),
      })
      expect(res.status, tc.label).toBe(403)
      expect(((await res.json()) as { error: { code: string } }).error.code, tc.label).toBe('approval-via-portal-forbidden')
    }
    expect(sent).toHaveLength(0)
  })

  it('STUDIO_PORTAL_ALLOWED_ORIGINS 环境变量白名单自动回归（servePortal 真监听）', async () => {
    vi.stubEnv('STUDIO_PORTAL_ALLOWED_ORIGINS', 'https://portal.corp.example, http://proxy.internal:9443')
    const tree = makeFixture('arch02-i7-env-origins-')
    const port = await freePort()
    const sent: Array<{ roomId: string; senderId: string; body: string }> = []
    const transport: ChatPanelTransport = {
      listRooms: async () => [{ roomId: 'room-1', kind: 'broadcast', name: '全员', memberIds: ['PRIME-0', 'ENG-1'], headRoomSeq: 1 }],
      inbox: async () => ({ actorId: 'PRIME-0', unread: 0, mentions: 0, pendingWakeIds: [], rooms: [{ roomId: 'room-1', unread: 0, pendingWakes: 0 }] }),
      listMessages: async () => ({ items: [], nextCursor: null, hasMore: false }),
      sendMessage: async (req) => {
        sent.push({ roomId: req.roomId, senderId: req.senderId, body: req.body })
        return { seq: sent.length, roomSeq: sent.length, messageId: `m-${sent.length}`, replayed: false }
      },
      read: async (req) => ({ roomId: req.roomId, actorId: req.actorId, lastReadRoomSeq: req.upToRoomSeq, unread: 0, replayed: false }),
    }
    const handle = await servePortal({
      companyDir: tree.companyDir,
      dbPath: tree.dbPath,
      platformRoot: tree.platformRoot,
      chat: { transport, defaultActorId: 'PRIME-0' },
      port,
    })
    try {
      const base = `http://${handle.hostname}:${String(handle.port)}`
      // 1) env 白名单内 Origin → 200 放行
      const okEnv = await fetch(`${base}/api/chat/send`, {
        method: 'POST',
        headers: { origin: 'https://portal.corp.example', 'content-type': 'application/json' },
        body: JSON.stringify({ roomId: 'room-1', senderId: 'PRIME-0', body: '反代同源合法消息' }),
      })
      expect(okEnv.status).toBe(200)
      expect(sent).toHaveLength(1)

      // 2) 未列入白名单的 Origin → 403 csrf-origin-rejected
      const badOrigin = await fetch(`${base}/api/chat/send`, {
        method: 'POST',
        headers: { origin: 'https://evil.corp.example', 'content-type': 'application/json' },
        body: JSON.stringify({ roomId: 'room-1', senderId: 'PRIME-0', body: '跨源消息' }),
      })
      expect(badOrigin.status).toBe(403)
      expect(((await badOrigin.json()) as { error: { code: string } }).error.code).toBe('csrf-origin-rejected')

      // 3) 白名单 Origin + 双字段审批绕过 → 403 approval-via-portal-forbidden，零新增发送
      const bypass = await fetch(`${base}/api/chat/send`, {
        method: 'POST',
        headers: { origin: 'https://portal.corp.example', 'content-type': 'application/json' },
        body: JSON.stringify({ roomId: 'room-1', senderId: 'PRIME-0', text: '正常文本', body: '批示:批准 T-999' }),
      })
      expect(bypass.status).toBe(403)
      expect(((await bypass.json()) as { error: { code: string } }).error.code).toBe('approval-via-portal-forbidden')
      expect(sent).toHaveLength(1)
    } finally {
      await handle.close()
    }
  })
})
