/**
 * portal/req-timing —— 请求耗时观测（task-210 P2）：端点／总耗时／缓存命中／分段
 * （platform=单子全树缓存读取、ledger=台账查询、serialize=JSON/HTML 序列化）单行落 stderr。
 *
 * 依据：docs/plan/11-公司门户-2026-11-23.md §十一（运维：已知慢点与缓存语义）。
 *
 * 纪律：只观测不改面——零写台账（不走 daemon_kv）、不动响应体/头/状态（契约零变化）；
 * 落盘闸＝慢请求（≥ PORTAL_SLOW_REQUEST_MS）才记一行，稳态快请求不刷日志。
 * 分段由数据层经 markSegment/addLedgerMs 记入「当前请求」跨度（AsyncLocalStorage）——
 * 请求路径外的调用（后台刷新/启动预热）无跨度即空转。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context, Next } from 'hono'

/** 慢请求落盘阈（ms）：冷首击（2.3–8.5s）/间歇慢请求必留痕；阈取 1s＝健康稳态（修复后几十 ms）与
 *  启动预热（worker 首拉 ~0.5s）都不刷日志——守住「首开零 stderr」横幅契约（portal-cli 冻结验收） */
export const PORTAL_SLOW_REQUEST_MS = 1_000

export interface RequestSpan {
  /** 分段名 → 累计 ms（同段多次相加）＋末次注记（命中态/龄） */
  readonly segments: Map<string, { ms: number; note: string }>
}

const storage = new AsyncLocalStorage<RequestSpan>()

const add = (name: string, ms: number, note: string): void => {
  const span = storage.getStore()
  if (span === undefined) return
  const cur = span.segments.get(name)
  // 注记取「最慢一次调用」的命中态（同段多次：总额相加，冷等/旧值那次才是归因重点）
  span.segments.set(name, cur !== undefined && cur.ms >= ms ? { ms: cur.ms + ms, note: cur.note } : { ms: cur?.ms ?? 0 + ms, note })
}

/** 数据层记一段耗时（请求路径外调用＝空转）：note 记命中态，如 `stale age=5120` */
export function markSegment(name: string, ms: number, note = ''): void {
  add(name, Math.max(0, ms), note)
}

/** 台账读分段累加（一次请求多处查询相加；注记记查询次数） */
export function addLedgerMs(ms: number): void {
  const span = storage.getStore()
  if (span === undefined) return
  const cur = span.segments.get('ledger')
  span.segments.set('ledger', { ms: (cur?.ms ?? 0) + Math.max(0, ms), note: `${Number.parseInt(cur?.note ?? '0', 10) + 1}x` })
}

const elapsed = (t0: number): number => Math.round((performance.now() - t0) * 10) / 10

/** 请求行格式单源（测试断言同一格式） */
export function formatRequestLine(m: { method: string; path: string; status: number; ms: number; span: RequestSpan }): string {
  const seg = [...m.span.segments.entries()].map(([name, s]) => `${name}=${String(s.ms)}${s.note === '' ? '' : `(${s.note})`}`)
  return `[portal] slow-req ${m.method} ${m.path} ${String(m.status)} ${String(m.ms)}ms${seg.length === 0 ? '' : ` ${seg.join(' ')}`}`
}

/**
 * Hono 中间件：包住整条请求链（先于安全防线注册——防线 503/403 同样可归因）。
 * 序列化分段：包 c.json/c.html（同一请求链共享同一 Context——子应用 /api/chat/* 亦覆盖）。
 */
export function portalRequestTiming(log: (line: string) => void = (line) => console.error(line)) {
  return async (c: Context, next: Next): Promise<void> => {
    const span: RequestSpan = { segments: new Map() }
    const t0 = performance.now()
    await storage.run(span, async () => {
      const target = c as unknown as Record<'json' | 'html', (...args: unknown[]) => unknown>
      for (const key of ['json', 'html'] as const) {
        const orig = target[key].bind(c)
        target[key] = (...args: unknown[]) => {
          const ts = performance.now()
          const out = orig(...args)
          markSegment('serialize', performance.now() - ts, key)
          return out
        }
      }
      await next()
    })
    const ms = elapsed(t0)
    // 只记路径不记查询串：查询串可含检索词/人名，不进日志
    if (ms >= PORTAL_SLOW_REQUEST_MS) log(formatRequestLine({ method: c.req.method, path: c.req.path, status: c.res.status, ms, span }))
  }
}
