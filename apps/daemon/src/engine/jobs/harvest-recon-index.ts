/**
 * harvest-recon-index —— 落位对账步的事件派生索引（studio-dev-812 后续单：增量扫描）
 *
 * 背景：`runHarvestRecon` 原先每 `harvestReconEveryTicks`=30 拍做 `ledger.queryEvents()`
 * 全表同步扫描（events≈23.3 万行，单次 1.3–2.3s），是该拍 5s 尖峰主因（watchdog 误判）。
 * 本件把「事件派生索引」（PATROL 首锚 / GATE_PASS / recon-key 去重集）改为**增量**：
 *   - daemon_kv 持久化 chain-seq 游标 `harvest.recon.cursor.chainSeq`；
 *   - 进程内缓存索引（keyed by 底层连接 `ledger.db`，见下「槽键」）；缓存命中且 kv 游标一致 → 只 `queryEventsAfterChainSeq`
 *     扫新增事件；
 *   - 游标缺失/非整数/超前 tip/seq 空洞/ts 乱序（新事件 ts ≤ 上次最大 ts）→ **全量重建**
 *     并修复游标（fail-safe；不得漏事件）；全量仍失败则抛出由调用面 onProblem 明报（不吞）。
 * 语义等价：索引只按 (ts,id) 升序「首条 PATROL / 首条 GATE_PASS」与 recon-key 集合派生；
 * 增量仅在新增事件 ts 严格大于既有最大 ts 时接受——插入顺序与全量扫描等价。
 *
 * 边界：不改 events/schema/链；增量复用 785 的 queryEventsAfterChainSeq/eventsChainTipSeq，全量重建走
 * store `streamEvents` 分批流式面（task-179，批间让出——不再同步物化整表）；kv 存链序游标 + 索引快照
 * （`harvest.recon.index.snapshot`，重启首选：读快照后增量追平，避免每次重启全量重建）；缓存提交只在
 * 对账主体成功完成后发生（失败 invalidate，下轮重扫，不漏事件）。
 *
 * 预热（task-179，docs/quality/event-loop-stall-bound.md §3.3；12-28/12-30 事故根因见
 * docs/quality/harvest-recon-index-snapshot.md）：重启后内存缓存必失。`warmReconIndex`（幂等，每拍）
 * 起一次单飞后台恢复：① 快照与 kv 游标/链尾一致 → 读快照 + `catchUpAfter` 增量追平；② 快照缺失/损坏/
 * 游标不一致 → 走流式全量重建（可中止 + 有界超时 + 批间让出；中止/失败不写 kv，退避后下轮重试）。
 * 对账拍走 `reconIndexForTick`——在飞/退避则本轮跳过，完成则取用并追平其后追加的事件；直接调用面
 * （`reconIndexOf`）同样优先读快照，不存在才全量。
 */
import type { EventRecord, TicketId } from '@studio-next/contract'
import type { Ledger } from '@studio-next/store'

/** 扫描游标 kv 键（daemon_kv；值=已消费的 events_chain.seq） */
export const HARVEST_RECON_CURSOR_KEY = 'harvest.recon.cursor.chainSeq'
/** 索引快照 kv 键（daemon_kv；与游标同源同提交；仅存索引派生字段，不存主机配置/密钥/路径） */
export const HARVEST_RECON_SNAPSHOT_KEY = 'harvest.recon.index.snapshot'
/** 快照序列化上限（UTF-8 字节）：超限不写快照（清旧值保游标），下次启动回退全量重建 */
export const HARVEST_RECON_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024
/** 预热全量重建超时（ms；< 120s fence TTL 余量；超时中止不提交，退避后重试） */
export const HARVEST_RECON_WARM_TIMEOUT_MS = 90_000
/** 预热全量重建失败/中止后的退避（ms；避免每拍立刻重撞全量） */
export const HARVEST_RECON_WARM_RETRY_MS = 60_000

/** PATROL 锚（首条口径与 accountJobOutput 同） */
export interface ReconAnchor {
  jobId: string
  company: string
  note: string | undefined
}

/** GATE_PASS 收割成功事实（首条口径） */
export interface ReconGatePass {
  ts: number
  note: string | undefined
  attempt: number
}

/** 事件派生索引（对账循环的只读输入） */
export interface ReconIndex {
  readonly anchorOf: Map<TicketId, ReconAnchor>
  readonly gatePass: Map<TicketId, ReconGatePass>
  readonly reported: Set<string>
  /** 已消费到的 chain seq */
  readonly cursor: number
  /** 已消费事件的最大 ts（增量乱序闸） */
  readonly lastTs: number
}

export interface ReconIndexOutcome {
  readonly state: ReconIndex
  readonly mode: 'full' | 'delta'
  /** 本次增量扫描的新事件数（full=全量行数） */
  readonly newEvents: number
}

/**
 * 槽键＝底层连接：serve 装配在交给拍之前把台账整体换成写口守卫 Proxy（runtime.ts createStoreWriteGuard），拍入口 runTick 的预热与对账步
 * 同为守卫句柄；预热起在 runServe 的那一版手里是守卫前原件——按 Ledger 对象作键会错身而过。同一连接的任意句柄共享缓存／在飞／预热成果（索引只属于那个库）。
 */
function slotOf(ledger: Ledger): object {
  return ledger.db
}
const indexCache = new WeakMap<object, ReconIndex>()
/** 预热在飞（单飞，keyed by 底层连接） */
const warming = new WeakMap<object, Promise<ReconIndexOutcome | undefined>>()
/** 预热完成、尚未被对账拍取用的成果（取用时追平其后追加的事件；未被消费前不落 kv） */
const prebuilt = new WeakMap<object, ReconIndexOutcome>()
/** 全量预热失败/中止后的重试时刻（ms；退避期内不重复撞全量，对账拍跳过、不改播报语义） */
const warmRetryAt = new WeakMap<object, number>()

/** 预热可选参数（测试注入小超时/退避；生产零参数走缺省） */
export interface WarmReconIndexOptions {
  readonly timeoutMs?: number
  readonly retryDelayMs?: number
}

type ReconWorking = { anchorOf: Map<TicketId, ReconAnchor>; gatePass: Map<TicketId, ReconGatePass>; reported: Set<string> }

function emptyWorking(): ReconWorking {
  return { anchorOf: new Map<TicketId, ReconAnchor>(), gatePass: new Map<TicketId, ReconGatePass>(), reported: new Set<string>() }
}

/** 事件 → 索引（纯；PATROL/GATE_PASS 保持首条，recon-key 派生去重集） */
function applyEvent(state: ReconWorking, e: EventRecord): void {
  if (e.event === 'PATROL') {
    const m = /(?:^|;)job=([^;]+)/.exec(e.note ?? '')
    if (m !== null && !state.anchorOf.has(e.issue)) {
      state.anchorOf.set(e.issue, { jobId: m[1] as string, company: e.company, note: e.note })
    }
    return
  }
  if (e.event === 'GATE_PASS') {
    if (!state.gatePass.has(e.issue)) state.gatePass.set(e.issue, { ts: e.ts, note: e.note, attempt: e.attempt })
    return
  }
  if (e.event === 'REPORT_MISSING' || e.event === 'SENTINEL_MISSING' || e.event === 'HARVEST_INVALID') {
    const key = /(?:^|[;；])recon-key=([^;；]+)/.exec(e.note ?? '')?.[1]
    if (key !== undefined) state.reported.add(key)
  }
}

function cloneState(state: ReconIndex): ReconWorking {
  return { anchorOf: new Map(state.anchorOf), gatePass: new Map(state.gatePass), reported: new Set(state.reported) }
}

/**
 * 增量批（seq 连续 ∧ 批内 ts 全 > base.lastTs）按 (ts,id) 升序套用到 base 的克隆——与 full 的逐事件顺序
 * 一致；cursor=批内最大 chain seq（排序后末条 seq 未必最大）。不满足前提 → undefined（调用面全量）。
 */
function applyDelta(base: ReconIndex, rows: ReadonlyArray<{ seq: number; event: EventRecord }>): ReconIndex | undefined {
  if (rows.length === 0) return undefined // 无增量批（cursor<tip 的空洞情形由调用面走 full）
  let expected = base.cursor + 1
  for (const row of rows) {
    if (row.seq !== expected) return undefined // seq 空洞
    expected += 1
  }
  if (!rows.every((row) => row.event.ts > base.lastTs)) return undefined // ts 回填/乱序
  const sorted = [...rows].sort((a, b) => {
    if (a.event.ts !== b.event.ts) return a.event.ts - b.event.ts
    return a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0
  })
  const working = cloneState(base)
  let lastTs = base.lastTs
  for (const row of sorted) {
    applyEvent(working, row.event)
    if (row.event.ts > lastTs) lastTs = row.event.ts
  }
  let cursor = base.cursor
  for (const row of rows) if (row.seq > cursor) cursor = row.seq
  return { ...working, cursor, lastTs }
}

/**
 * 同步参照（纯）：整段事件（调用方保证 (ts,id) 升序，如 `queryEvents()`）一次套用——与流式全量
 * （`fullRebuild`）逐字段等价；等价性测试的参照面，cursor 取传入链尾。
 */
export function reconIndexFromEvents(events: readonly EventRecord[], tipSeq: number): ReconIndexOutcome {
  const working = emptyWorking()
  let lastTs = 0
  for (const e of events) {
    applyEvent(working, e)
    if (e.ts > lastTs) lastTs = e.ts
  }
  return { state: { ...working, cursor: tipSeq, lastTs }, mode: 'full', newEvents: events.length }
}

// —— 持久化快照（12-28/12-30 事故根因修复）：只存派生索引字段，不新增事件/表/契约 ——

interface ReconSnapshotWire {
  readonly v: 1
  readonly cursor: number
  readonly lastTs: number
  /** [ticket, jobId, company, note|null] */
  readonly a: ReadonlyArray<readonly [string, string, string, string | null]>
  /** [ticket, ts, note|null, attempt] */
  readonly g: ReadonlyArray<readonly [string, number, string | null, number]>
  readonly r: ReadonlyArray<string>
}

function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function serializeReconSnapshot(state: ReconIndex): string {
  const wire: ReconSnapshotWire = {
    v: 1,
    cursor: state.cursor,
    lastTs: state.lastTs,
    a: [...state.anchorOf].map(([ticket, a]) => [ticket, a.jobId, a.company, a.note ?? null] as const),
    g: [...state.gatePass].map(([ticket, g]) => [ticket, g.ts, g.note ?? null, g.attempt] as const),
    r: [...state.reported],
  }
  return JSON.stringify(wire)
}

function parseReconSnapshot(raw: string, kvCursor: number): ReconIndex | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const obj = parsed as Record<string, unknown>
  if (obj.v !== 1 || obj.cursor !== kvCursor || !isSafeNonNegInt(obj.cursor) || !isSafeNonNegInt(obj.lastTs)) return undefined
  if (!Array.isArray(obj.a) || !Array.isArray(obj.g) || !Array.isArray(obj.r)) return undefined
  const anchorOf = new Map<TicketId, ReconAnchor>()
  for (const item of obj.a as unknown[]) {
    if (!Array.isArray(item) || item.length !== 4) return undefined
    const [ticket, jobId, company, note] = item as [unknown, unknown, unknown, unknown]
    if (typeof ticket !== 'string' || ticket === '' || typeof jobId !== 'string' || jobId === '' || typeof company !== 'string') return undefined
    if (note !== null && typeof note !== 'string') return undefined
    if (anchorOf.has(ticket as TicketId)) return undefined
    anchorOf.set(ticket as TicketId, { jobId, company, note: note === null ? undefined : note })
  }
  const gatePass = new Map<TicketId, ReconGatePass>()
  for (const item of obj.g as unknown[]) {
    if (!Array.isArray(item) || item.length !== 4) return undefined
    const [ticket, ts, note, attempt] = item as [unknown, unknown, unknown, unknown]
    if (typeof ticket !== 'string' || ticket === '' || typeof ts !== 'number' || !Number.isSafeInteger(ts)) return undefined
    if (note !== null && typeof note !== 'string') return undefined
    if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt)) return undefined
    if (gatePass.has(ticket as TicketId)) return undefined
    gatePass.set(ticket as TicketId, { ts, note: note === null ? undefined : note, attempt })
  }
  const reported = new Set<string>()
  for (const item of obj.r as unknown[]) {
    if (typeof item !== 'string' || reported.has(item)) return undefined
    reported.add(item)
  }
  return { anchorOf, gatePass, reported, cursor: kvCursor, lastTs: obj.lastTs as number }
}

/**
 * 读快照：要求 kv 游标存在且合法、与快照内 cursor 一致、cursor ≤ 链尾；任一不满足＝无效（回退全量）。
 * 损坏/版本不符/形状不符一律 undefined（fail-safe，不抛）。
 */
function loadReconSnapshot(ledger: Ledger): ReconIndex | undefined {
  const raw = ledger.kvGet(HARVEST_RECON_SNAPSHOT_KEY)
  if (raw === null || raw === '') return undefined
  const rawCursor = ledger.kvGet(HARVEST_RECON_CURSOR_KEY)
  if (rawCursor === null || rawCursor === '') return undefined
  const kvCursor = Number(rawCursor)
  if (!isSafeNonNegInt(kvCursor)) return undefined
  const state = parseReconSnapshot(raw, kvCursor)
  if (state === undefined) return undefined
  if (state.cursor > ledger.eventsChainTipSeq()) return undefined
  return state
}

/** 快照追平：cursor==tip → 零新增；否则链序新增必须连续且 ts 严格前进（applyDelta）；否则 undefined＝回退全量 */
function catchUpFromSnapshot(ledger: Ledger, state: ReconIndex): ReconIndexOutcome | undefined {
  const tip = ledger.eventsChainTipSeq()
  if (state.cursor > tip) return undefined
  if (state.cursor === tip) return { state, mode: 'delta', newEvents: 0 }
  const rows = ledger.queryEventsAfterChainSeq(state.cursor)
  if (rows.length === 0) return undefined
  const applied = applyDelta(state, rows)
  if (applied === undefined || applied.cursor !== tip) return undefined
  return { state: applied, mode: 'delta', newEvents: rows.length }
}

function persistReconSnapshot(ledger: Ledger, state: ReconIndex): void {
  const json = serializeReconSnapshot(state)
  if (Buffer.byteLength(json, 'utf8') > HARVEST_RECON_SNAPSHOT_MAX_BYTES) {
    ledger.kvSet(HARVEST_RECON_SNAPSHOT_KEY, '') // 超上限＝不落快照（旧值失效），下次启动回退全量；游标照常
    return
  }
  ledger.kvSet(HARVEST_RECON_SNAPSHOT_KEY, json)
}

/**
 * 全量重建：`streamEvents({}, …)` 按 (ts,id) 升序分批喂 applyEvent——与 `queryEvents()` 全量同集同序、
 * 逐字段等价（参照 `reconIndexFromEvents`）；cursor=已交付集合的链尾 seq、lastTs=已交付最大 ts、
 * newEvents=已交付行数。批间让出事件循环（task-179：首拍同步全表物化是 boot 期停顿源之二；
 * docs/quality/event-loop-stall-bound.md §3.3）；可选 signal 中止（超时/停机；未完成不提交）。
 */
async function fullRebuild(ledger: Ledger, signal?: AbortSignal): Promise<ReconIndexOutcome> {
  const working = emptyWorking()
  let lastTs = 0
  const opts = signal === undefined ? {} : { signal }
  const r = await ledger.streamEvents({}, (batch) => {
    for (const e of batch) {
      applyEvent(working, e)
      if (e.ts > lastTs) lastTs = e.ts
    }
  }, opts)
  return { state: { ...working, cursor: r.tipSeq, lastTs }, mode: 'full', newEvents: r.count }
}

/** 给全量重建套上超时中止：即使流实现忽略 signal 也不让预热 Promise 无界悬挂（迟到结果丢弃，不写 kv） */
async function fullRebuildGuarded(ledger: Ledger, timeoutMs: number): Promise<ReconIndexOutcome> {
  const controller = new AbortController()
  const timeoutErr = new Error(`索引全量重建超时（>${String(timeoutMs)}ms）已中止`)
  const timer = setTimeout(() => controller.abort(timeoutErr), timeoutMs)
  timer.unref?.()
  const run = fullRebuild(ledger, controller.signal)
  try {
    return await new Promise<ReconIndexOutcome>((resolve, reject) => {
      let settled = false
      const onAbort = (): void => {
        if (settled) return
        settled = true
        reject(controller.signal.reason ?? timeoutErr)
      }
      if (controller.signal.aborted) onAbort()
      else controller.signal.addEventListener('abort', onAbort, { once: true })
      run.then(
        (value) => {
          if (settled) return
          settled = true
          controller.signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (err: unknown) => {
          if (settled) return
          settled = true
          controller.signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 取事件派生索引：缓存+kv 游标一致且新增事件连续/ts 单调 → 增量；否则全量重建（分批让出，await）。
 * 全量后再走一次增量段追平重建期间追加的事件（等价于同步全量的「取用时完整」）；追平批不满足增量
 * 前提则保留全量态，下轮按规则重判（不漏事件：游标=已交付集合的链尾）。
 * 抛错=索引不可用（调用面 onProblem 明报；本件不更新缓存/kv → 下轮重试，不漏事件）。
 */
export async function reconIndexOf(ledger: Ledger): Promise<ReconIndexOutcome> {
  const slot = slotOf(ledger)
  const cached = indexCache.get(slot)
  const rawCursor = ledger.kvGet(HARVEST_RECON_CURSOR_KEY)
  const kvCursor = rawCursor === null || rawCursor === '' ? undefined : Number(rawCursor)
  const validKv = kvCursor !== undefined && Number.isSafeInteger(kvCursor) && kvCursor >= 0 ? kvCursor : undefined
  if (cached !== undefined && validKv !== undefined && validKv === cached.cursor) {
    const tip = ledger.eventsChainTipSeq()
    if (cached.cursor <= tip) {
      const rows = ledger.queryEventsAfterChainSeq(cached.cursor)
      // 零新增事件：直接复用（零扫描 full）；tip 未前进则游标不动（cursor<tip 且无行=seq 空洞 → full）。
      if (rows.length === 0 && cached.cursor === tip) {
        return { state: cached, mode: 'delta', newEvents: 0 }
      }
      // F1 返工（studio-dev-812 后续单）：full 的索引构建顺序是 `(ts,id)` 升序
      // （queryEvents 的 ORDER BY ts,id）；delta 按链序 append 会破坏「首条 PATROL/
      // GATE_PASS」锚（批内 ts 回填乱序 / 同 ts 两条 id 与链序相反）。修法：
      //   ① 批内所有事件 ts 必须 > cached.lastTs（批前缓存已覆盖全部 ts≤lastTs 事件，
      //      否则全量回退，避免旧 ts interleave）；
      //   ② 通过后按**完全相同的 (ts,id)** 升序排序再 apply——与 full 的逐事件顺序一致，
      //      逐字段等价；cursor 取最大 chain seq（排序后末条 seq 未必最大）。
      const applied = applyDelta(cached, rows)
      if (applied !== undefined) return { state: applied, mode: 'delta', newEvents: rows.length }
    }
  }
  const ready = prebuilt.get(slot)
  if (ready !== undefined) {
    // 预热成果取用（task-179）：一次性消费；其后追加的事件同样追平——与拍内重建同口径
    prebuilt.delete(slot)
    return catchUpAfter(ledger, ready)
  }
  // 重启优先读持久化快照（12-28/12-30：避免每次重启全量重建压死主线程/fence）：快照与 kv 游标一致
  // 且链尾追平/增量可套用 → 直接返回 delta；不一致/损坏/ts 回填 → 落到下方全量重建（fail-safe）。
  const snapshot = loadReconSnapshot(ledger)
  if (snapshot !== undefined) {
    const recovered = catchUpFromSnapshot(ledger, snapshot)
    if (recovered !== undefined) return recovered
  }
  return catchUpAfter(ledger, await fullRebuild(ledger))
}

/** 全量成果追平：对重建期间追加的事件再走一次增量段；追平批不满足增量前提则保留全量态（上注） */
function catchUpAfter(ledger: Ledger, full: ReconIndexOutcome): ReconIndexOutcome {
  const after = ledger.queryEventsAfterChainSeq(full.state.cursor)
  if (after.length === 0) return full
  const caughtUp = applyDelta(full.state, after)
  return caughtUp === undefined ? full : { state: caughtUp, mode: 'full', newEvents: full.newEvents + after.length }
}

/**
 * 预热（task-179 + 12-28/12-30 快照修复）：缓存缺失时在后台起一次单飞恢复，成果留进程内等对账拍取用。
 * 顺序：① 快照可用 → 读快照 + 增量追平（不经全量扫描）；② 快照缺失/损坏/不一致 → 流式全量重建，带
 * 有界超时与中止（signal 传入 streamEvents，批间让出使 fence 心跳/探针可续期）；失败/中止不写 kv，
 * 记退避后下轮重试（对账拍在退避期跳过，不内联重撞）。幂等：缓存/预热成果/在飞/退避 ⇒ 零行为。
 */
export function warmReconIndex(ledger: Ledger, opts: WarmReconIndexOptions = {}): void {
  const slot = slotOf(ledger)
  if (indexCache.get(slot) !== undefined || prebuilt.has(slot) || warming.has(slot)) return
  const retryAt = warmRetryAt.get(slot)
  if (retryAt !== undefined && Date.now() < retryAt) return
  const timeoutMs = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : HARVEST_RECON_WARM_TIMEOUT_MS
  const retryDelayMs =
    opts.retryDelayMs !== undefined && Number.isFinite(opts.retryDelayMs) && opts.retryDelayMs >= 0 ? opts.retryDelayMs : HARVEST_RECON_WARM_RETRY_MS
  const startedAt = performance.now()
  // 延到下一轮事件循环再开始，避免在拍入口同步占用当前拍（快照 JSON 解析/查询都不压拍）。
  const flight: Promise<ReconIndexOutcome | undefined> = new Promise<void>((resolve) => setImmediate(resolve))
    .then(async () => {
      const snapshot = loadReconSnapshot(ledger)
      if (snapshot !== undefined) {
        try {
          const recovered = catchUpFromSnapshot(ledger, snapshot)
          if (recovered !== undefined) {
            prebuilt.set(slot, recovered)
            console.log(
              `[harvest-recon] 索引快照恢复（预热） newEvents=${String(recovered.newEvents)} cursor=${String(recovered.state.cursor)} 耗时=${String(Math.round(performance.now() - startedAt))}ms（增量追平）`,
            )
            return recovered
          }
          console.log('[harvest-recon] 索引快照不可增量追平（游标/乱序）→ 回退全量重建')
        } catch (err) {
          console.log(`[harvest-recon] 索引快照追平失败→回退全量重建：${err instanceof Error ? err.message : String(err)}`)
        }
      }
      const full = await fullRebuildGuarded(ledger, timeoutMs)
      prebuilt.set(slot, full)
      warmRetryAt.delete(slot)
      console.log(
        `[harvest-recon] 索引全量重建（预热） newEvents=${String(full.newEvents)} cursor=${String(full.state.cursor)} 耗时=${String(Math.round(performance.now() - startedAt))}ms（分批让出）`,
      )
      return full
    })
    .catch((err: unknown) => {
      // 失败/中止：不写 cursor/快照、不设 prebuilt；退避后下轮重试（对账步仍是唯一明报口，这里只留日志）
      warmRetryAt.set(slot, Date.now() + retryDelayMs)
      console.log(
        `[harvest-recon] 索引预热失败/中止（不提交 kv；${String(retryDelayMs)}ms 后重试）：${err instanceof Error ? err.message : String(err)}`,
      )
      return undefined
    })
  warming.set(slot, flight)
  void flight.finally(() => {
    if (warming.get(slot) === flight) warming.delete(slot)
  })
}

/**
 * 对账拍取用（task-179）：预热在飞或全量预热失败退避中 ⇒ undefined（本轮跳过——拍不等重建，
 * 拍长不越过 healthz 拍龄判据）；否则同 `reconIndexOf`（预热成果已完成则在其中被取用并追平）。
 */
export async function reconIndexForTick(ledger: Ledger): Promise<ReconIndexOutcome | undefined> {
  const slot = slotOf(ledger)
  if (warming.has(slot)) return undefined
  const retryAt = warmRetryAt.get(slot)
  if (retryAt !== undefined && Date.now() < retryAt) return undefined
  return reconIndexOf(ledger)
}

/** 提交索引（对账主体成功完成后调用）：写 kv 快照 + 游标 + 进程内缓存；失败抛出由调用面明报 */
export function commitReconIndex(ledger: Ledger, outcome: ReconIndexOutcome): void {
  const slot = slotOf(ledger)
  if (outcome.mode === 'full' || outcome.newEvents > 0) {
    persistReconSnapshot(ledger, outcome.state)
    ledger.kvSet(HARVEST_RECON_CURSOR_KEY, String(outcome.state.cursor))
    indexCache.set(slot, outcome.state)
    warmRetryAt.delete(slot)
    return
  }
  // 零新增：只确保缓存就位（kv/快照已一致，不重复写）
  indexCache.set(slot, outcome.state)
}

/** 失败回滚：丢弃缓存（kv 未提交→下轮全量重扫）；调用面 catch 用 */
export function invalidateReconIndex(ledger: Ledger): void {
  indexCache.delete(slotOf(ledger))
}
