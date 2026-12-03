/**
 * portal/swr-cache —— stale-while-revalidate ＋ 单飞 TTL 缓存（task-210 P2）。
 *
 * 依据：docs/plan/11-公司门户-2026-11-23.md §十一（缓存语义）。
 *
 * 语义（数据不假：旧值必有界＋可归因）：
 *   - 新鲜窗 ttlMs 内：直接返回（hit=fresh）。
 *   - 过期且龄 < maxStaleMs：**立即返回旧值**（hit=stale，龄随跨度注记落日志），
 *     同时**后台**刷新——刷新体延到 setImmediate（让触发请求先把响应写完），
 *     并发只刷一次（单飞：在飞期间后续请求复用同一 Promise）。
 *   - 无旧值（冷启动）或龄 ≥ maxStaleMs（硬上限）：等待刷新（hit=wait）——绝不拿空清单
 *     冒充「0 张单」。
 *   - 刷新失败：保留上一好值（仍受 maxStaleMs 硬上限），一个 ttlMs 内不重试（失败退避——
 *     坏平台根不被逐请求重扫）；无可用值时把错误抛给调用方（调用方按既有口径降级）。
 */
import { markSegment } from './req-timing.ts'

export type SwrHitKind = 'fresh' | 'stale' | 'wait'

export interface SwrHit<T> {
  readonly value: T
  readonly hit: SwrHitKind
  /** 所返回值的龄（ms；fresh/stale/wait 同口径＝now − 装入时刻） */
  readonly ageMs: number
}

export interface SwrLoadInfo {
  readonly label: string
  /** warmup=启动预热；miss=请求路径冷等；refresh=过期后台刷新 */
  readonly trigger: 'warmup' | 'miss' | 'refresh'
  readonly ok: boolean
  readonly ms: number
  readonly error?: string
}

export interface SwrOptions<T> {
  readonly label: string
  readonly ttlMs: number
  readonly maxStaleMs: number
  readonly load: () => T | Promise<T>
  /** 装载完成回调（观测：慢装载/失败落日志由装配层决定） */
  readonly onLoad?: (info: SwrLoadInfo) => void
  /** 请求跨度分段名（缺省不记） */
  readonly segment?: string
  readonly now?: () => number
}

export interface SwrCache<T> {
  get(): Promise<SwrHit<T>>
  /** 启动预热：有新鲜值＝否；否则发起装载（在飞则合流），不等待结果 */
  warmup(): void
  /** 当前缓存值（只读探视；无＝undefined） */
  peek(): T | undefined
}

export function createSwrCache<T>(opts: SwrOptions<T>): SwrCache<T> {
  const now = opts.now ?? (() => Date.now())
  let value: T | undefined
  let at = 0
  let lastError: unknown = null
  let failedAt = -Infinity
  let inflight: Promise<void> | null = null

  /** 发起装载（单飞：在飞即返回同一 Promise）；装载体延后到 setImmediate——触发请求先把响应写完 */
  const start = (trigger: SwrLoadInfo['trigger']): Promise<void> => {
    if (inflight !== null) return inflight
    const promise = new Promise<void>((resolve) => {
      setImmediate(() => {
        const t0 = performance.now()
        const ms = (): number => Math.round(performance.now() - t0)
        Promise.resolve()
          .then(() => opts.load())
          .then(
            (v) => {
              value = v
              at = now()
              lastError = null
              opts.onLoad?.({ label: opts.label, trigger, ok: true, ms: ms() })
            },
            (err: unknown) => {
              lastError = err
              failedAt = now()
              opts.onLoad?.({ label: opts.label, trigger, ok: false, ms: ms(), error: err instanceof Error ? err.message : String(err) })
            },
          )
          .then(resolve, resolve) // 永不 reject：有无可用旧值由 get() 判定
      })
    })
    inflight = promise
    void promise.then(() => {
      if (inflight === promise) inflight = null
    })
    return promise
  }

  const hitOf = (kind: SwrHitKind): SwrHit<T> => ({ value: value as T, hit: kind, ageMs: Math.max(0, now() - at) })

  const get = async (): Promise<SwrHit<T>> => {
    const t0 = performance.now()
    const age = value === undefined ? Infinity : now() - at
    const finish = (h: SwrHit<T>): SwrHit<T> => {
      if (opts.segment !== undefined) markSegment(opts.segment, performance.now() - t0, `${h.hit} age=${String(Math.round(h.ageMs))}`)
      return h
    }
    if (age < opts.ttlMs) return finish(hitOf('fresh'))
    const staleUsable = value !== undefined && age < opts.maxStaleMs
    // 过期先返回旧值；刷新在后台（单飞）。失败退避：失败后一个 ttlMs 内不重扫
    if (staleUsable && inflight === null && now() - failedAt >= opts.ttlMs) void start('refresh')
    if (staleUsable) return finish(hitOf('stale'))
    await (inflight ?? start('miss')) // 冷启动／龄超硬上限：等刷新——不拿空清单冒充
    if (value === undefined || lastError !== null) throw lastError // 无可用旧值：错误上抛，调用方按既有口径降级
    return finish(hitOf('wait'))
  }

  return {
    get,
    warmup: () => {
      if (value !== undefined && now() - at < opts.ttlMs) return
      void start('warmup')
    },
    peek: () => value,
  }
}
