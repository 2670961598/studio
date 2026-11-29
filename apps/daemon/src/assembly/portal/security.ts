/**
 * portal/security —— 门户安全防线（ARCH-02 I6 只读 503 + I7 零新增写路由/CSRF/Origin/Sec-Fetch/防伪造/缺省 loopback）
 *
 * 规格依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md §2 I6/I7、§3 C1-C3、制作人裁决 R3
 *   - 写路由封闭清单（与现状严格一致，零新增写路由）：
 *       POST /api/console/send
 *       POST /api/chat/send
 *       POST /api/chat/read
 *   - 缺省绑定 127.0.0.1；非 loopback 绑定必须显式旗标 allowLan=true（默认拒绝）。
 */
import type { Hono } from 'hono'
import type { WriteMode } from '../../engine/fencing/write-mode.ts'

/** 门户写路由封闭清单（与现状严格一致，零新增写路由） */
export const PORTAL_ALLOWED_WRITE_ROUTES: readonly string[] = [
  'POST /api/console/send',
  'POST /api/chat/send',
  'POST /api/chat/read',
] as const

/** 额外允许的同源白名单环境变量（逗号分隔，供反向代理域名显式放行） */
export const PORTAL_ALLOWED_ORIGINS_ENV = 'STUDIO_PORTAL_ALLOWED_ORIGINS'

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** 经门户自由文案禁止承载的审批/批示/验收控制前缀（I7） */
const FORBIDDEN_APPROVAL_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s,，;；]|@\S+\s+)批示\s*[:：]/,
  /(?:^|[\s;；])ACCEPTANCE\s*;/i,
  /(?:^|[\s;；])DIRECTIVE\s*;/i,
  /(?:^|\s)\/approve(?:\s|$)/i,
  /(?:^|[\s,，;；]|@\S+\s+)(?:批准|审批)\s*[:：]/,
]

/** 企图越权伪造角色/审批权重的请求体保留字段 */
const FORBIDDEN_ROLE_FIELDS: readonly string[] = [
  'role',
  'asRole',
  'actorRole',
  'signoff',
  'approvalRole',
  'onBehalfOf',
]

export function containsApprovalPayload(text: string): boolean {
  return FORBIDDEN_APPROVAL_PATTERNS.some((re) => re.test(text))
}

/** 门户写请求中可能被下游发送、渲染或夹带自由文案的字段（I7 防双字段绕过） */
const APPROVAL_TEXT_FIELDS: readonly string[] = [
  'text',
  'body',
  'content',
  'message',
  'msg',
  'note',
  'comment',
  'caption',
  'summary',
  'title',
]

function collectPayloadStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || out.length >= 256) return
  if (typeof value === 'string') {
    if (value !== '') out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPayloadStrings(item, out, depth + 1)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectPayloadStrings(v, out, depth + 1)
    }
  }
}

/** 联合检查请求体中全部可能被下游发送/渲染的字段及嵌套字符串是否含审批/批示文案（I7） */
export function payloadContainsApproval(parsed: Record<string, unknown>): boolean {
  for (const field of APPROVAL_TEXT_FIELDS) {
    const val = parsed[field]
    if (typeof val === 'string' && val !== '' && containsApprovalPayload(val)) return true
  }
  const allStrings: string[] = []
  collectPayloadStrings(parsed, allStrings)
  return allStrings.some((s) => containsApprovalPayload(s))
}

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase()
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return isLoopbackHost(u.hostname)
  } catch {
    return false
  }
}

export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return []
  return raw
    .split(',')
    .map((s) => normalizeOrigin(s))
    .filter((s) => s !== '')
}

/** 构造门户监听端口的默认同源白名单 */
export function defaultPortalOrigins(hostname: string, port: number): string[] {
  const out = new Set<string>()
  const p = String(port)
  out.add(`http://127.0.0.1:${p}`)
  out.add(`http://localhost:${p}`)
  if (hostname === '::1' || hostname === '[::1]') {
    out.add(`http://[::1]:${p}`)
  } else if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '0.0.0.0' && hostname !== '::') {
    out.add(`http://${hostname.toLowerCase()}:${p}`)
  }
  return [...out]
}

/** 门户缺省绑定地址策略：缺省 127.0.0.1；非 loopback 必须显式旗标 allowLan=true（默认拒绝） */
export function assertPortalBindPolicy(opts: {
  readonly hostname?: string | undefined
  readonly allowLan?: boolean | undefined
}):
  | { readonly ok: true; readonly hostname: string }
  | { readonly ok: false; readonly code: 'lan-bind-requires-explicit-flag'; readonly message: string } {
  const host = (opts.hostname ?? '127.0.0.1').trim()
  if (host === '') {
    return {
      ok: false,
      code: 'lan-bind-requires-explicit-flag',
      message: '绑定地址不得为空（缺省强制 loopback 127.0.0.1）',
    }
  }
  if (!isLoopbackHost(host) && opts.allowLan !== true) {
    return {
      ok: false,
      code: 'lan-bind-requires-explicit-flag',
      message: `非本机绑定地址 ${host} 必须显式传入 --allow-lan（缺省强制 loopback 127.0.0.1）`,
    }
  }
  return { ok: true, hostname: host }
}

export interface PortalSecurityOptions {
  /** 允许的同源集合（如 ['http://127.0.0.1:8800', 'http://localhost:8800']）；省略时仅放行与请求同源的 loopback Origin */
  readonly allowedOrigins?: readonly string[]
  /** 写态获取器（I6：只读态全写路由 503） */
  readonly writeMode: () => WriteMode
  /** 门户认证后的操作者身份（默认 PRIME-0；防客户端伪造 senderId / actorId） */
  readonly authenticatedActor: string
  /** 可选：受信任反代注入的操作者身份头（缺省禁用） */
  readonly verifiedActorHeader?: string
}

/**
 * 在门户 Hono app 上安装安全防线（须在所有路由注册之前调用）：
 *   - 仅追加只读 GET /api/health（暴露 writeMode）
 *   - 零新增写路由；封闭清单外的写方法直接 404
 *   - 全部写路由前置：I6 只读态 503 → Sec-Fetch-Site 403 → Origin 同源白名单 403
 *     → Content-Type(application/json) 403 → 伪造角色/senderId 403 → 审批文案 403
 */
export function installPortalSecurityGuard(app: Hono, opts: PortalSecurityOptions): void {
  const explicitOrigins =
    opts.allowedOrigins !== undefined && opts.allowedOrigins.length > 0
      ? new Set(opts.allowedOrigins.map((o) => normalizeOrigin(o)))
      : null
  const allowedWriteSet = new Set(PORTAL_ALLOWED_WRITE_ROUTES)

  // 只读健康面：暴露 writeMode（C1 / I6）
  app.get('/api/health', (c) => {
    const wm = opts.writeMode()
    return c.json({ ok: true, writeMode: wm, readOnly: wm.mode === 'read-only' })
  })

  // 全部写方法前置拦截（零旁路；GET/HEAD/OPTIONS 只读面零影响）
  app.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase()
    if (!WRITE_METHODS.has(method)) {
      await next()
      return
    }
    const routeKey = `${method} ${c.req.path}`
    if (!allowedWriteSet.has(routeKey)) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'write-route-forbidden',
            message: `门户未开放写路由 ${routeKey}（I7 零新增写路由）`,
          },
        },
        404,
      )
    }

    // 1) I6：只读态下全部写路由 fail-closed 503
    const wm = opts.writeMode()
    if (wm.mode === 'read-only') {
      return c.json(
        {
          ok: false,
          error: {
            code: 'read-only',
            reason: wm.reason,
            message: `生产面处于只读态（${wm.reason}）：${wm.detail}`,
          },
        },
        503,
      )
    }

    // 2) Sec-Fetch-Site 校验（跨站/同站异源一律 403）
    const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase()
    if (secFetchSite !== undefined && secFetchSite !== '' && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return c.json(
        {
          ok: false,
          error: {
            code: 'csrf-sec-fetch-rejected',
            message: `拒绝跨源 Sec-Fetch-Site 写请求（sec-fetch-site=${secFetchSite}）`,
          },
        },
        403,
      )
    }

    // 3) Origin 严格同源白名单校验（缺失或不在白名单一律 403）
    const rawOrigin = c.req.header('origin')
    const origin = rawOrigin === undefined ? '' : normalizeOrigin(rawOrigin)
    let originAllowed = false
    if (origin !== '') {
      if (explicitOrigins !== null) {
        originAllowed = explicitOrigins.has(origin)
      } else {
        try {
          const reqOrigin = normalizeOrigin(new URL(c.req.url).origin)
          originAllowed = origin === reqOrigin && isLoopbackOrigin(origin)
        } catch {
          originAllowed = false
        }
      }
    }
    if (!originAllowed) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'csrf-origin-rejected',
            message: `拒绝跨源或缺失 Origin 的写请求（origin=${rawOrigin ?? 'missing'}）`,
          },
        },
        403,
      )
    }

    // 4) Content-Type 须为 application/json（防 HTML form / text/plain simple-request CSRF）
    const contentType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    if (contentType !== 'application/json') {
      return c.json(
        {
          ok: false,
          error: {
            code: 'csrf-content-type-rejected',
            message: `写请求 Content-Type 须为 application/json（实得 ${contentType || 'missing'}）`,
          },
        },
        403,
      )
    }

    // 5) 请求体安全检查（clone 读取，不破坏下游 handler 解析）
    const rawBody = await c.req.raw.clone().text()
    let parsed: Record<string, unknown> | null = null
    try {
      const v: unknown = JSON.parse(rawBody)
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) parsed = v as Record<string, unknown>
    } catch {
      parsed = null
    }
    if (parsed !== null) {
      // 5a) 角色/审批权重伪造字段拦截
      for (const field of FORBIDDEN_ROLE_FIELDS) {
        const val = parsed[field]
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          return c.json(
            {
              ok: false,
              error: {
                code: 'role-spoof-rejected',
                message: `写请求禁止客户端自报角色或权限字段 ${field}（I7 防越权）`,
              },
            },
            403,
          )
        }
      }

      // 5b) 发送者/操作者身份防伪造（覆盖全部 3 条写路由）
      const verifiedActor =
        opts.verifiedActorHeader !== undefined
          ? c.req.header(opts.verifiedActorHeader)?.trim() || opts.authenticatedActor
          : opts.authenticatedActor
      const claimedSender = typeof parsed['senderId'] === 'string' ? parsed['senderId'].trim() : ''
      const claimedActor = typeof parsed['actorId'] === 'string' ? parsed['actorId'].trim() : ''
      if (claimedSender !== '' && claimedSender !== verifiedActor) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'sender-spoof-rejected',
              message: `发送者身份不匹配：声称 ${claimedSender}，认证主体为 ${verifiedActor}`,
            },
          },
          403,
        )
      }
      if (claimedActor !== '' && claimedActor !== verifiedActor) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'sender-spoof-rejected',
              message: `操作者身份不匹配：声称 ${claimedActor}，认证主体为 ${verifiedActor}`,
            },
          },
          403,
        )
      }

      // 5c) 审批/批示/验收控制文案拦截（console 与 chat 全字段联合检查，防 text/body 双字段绕过）
      if (payloadContainsApproval(parsed)) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'approval-via-portal-forbidden',
              message: '审批/批示/验收控制文案不得经门户自由文案通道直达（I7）',
            },
          },
          403,
        )
      }
    }

    await next()
  })
}
