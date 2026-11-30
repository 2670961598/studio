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
 * store `streamEvents` 分批流式面（task-179，批间让出——不再同步物化整表）；kv 只存游标；缓存提交只在
 * 对账主体成功完成后发生（失败 invalidate，下轮重扫，不漏事件）。
 *
 * 预热（task-179，docs/quality/event-loop-stall-bound.md §3.3）：重启后缓存必失，首个对账拍若自己重建，
 * 拍长 30–45s（118 万行）会越过 healthz 拍龄判据（`tick-stalled`）。故拍入口 `runTick` 在首拍 collect 之后
 * 调 `warmReconIndex`（幂等，每拍）起一次单飞后台全量重建，成果只存进程内（只建不提交）；对账拍走
 * `reconIndexForTick`——在飞则本轮跳过，
 * 完成则取用并追平其后追加的事件。直接调用面（`reconIndexOf`）语义不变。
 */
import type { EventRecord, TicketId } from '@studio-next/contract'
import type { Ledger } from '@studio-next/store'

/** 扫描游标 kv 键（daemon_kv；值=已消费的 events_chain.seq） */
export const HARVEST_RECON_CURSOR_KEY = 'harvest.recon.cursor.chainSeq'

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

/**
 * 全量重建：`streamEvents({}, …)` 按 (ts,id) 升序分批喂 applyEvent——与 `queryEvents()` 全量同集同序、
 * 逐字段等价（参照 `reconIndexFromEvents`）；cursor=已交付集合的链尾 seq、lastTs=已交付最大 ts、
 * newEvents=已交付行数。批间让出事件循环（task-179：首拍同步全表物化是 boot 期停顿源之二；
 * docs/quality/event-loop-stall-bound.md §3.3）。
 */
async function fullRebuild(ledger: Ledger): Promise<ReconIndexOutcome> {
  const working = emptyWorking()
  let lastTs = 0
  const r = await ledger.streamEvents({}, (batch) => {
    for (const e of batch) {
      applyEvent(working, e)
      if (e.ts > lastTs) lastTs = e.ts
    }
  })
  return { state: { ...working, cursor: r.tipSeq, lastTs }, mode: 'full', newEvents: r.count }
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
 * 预热（task-179）：缓存缺失时在后台起一次全量重建（分批让出），成果留进程内等对账拍取用。
 * 幂等（拍入口每拍调用）：已有缓存、预热成果已在（等取用）或在飞 ⇒ 零行为。失败只记一行日志并让位——不更新缓存/kv，下一对账拍按原路径
 * 自行重建并经 onProblem 明报（对账步仍是唯一明报口，这里不吞也不代报）。
 */
export function warmReconIndex(ledger: Ledger): void {
  const slot = slotOf(ledger)
  if (indexCache.get(slot) !== undefined || prebuilt.has(slot) || warming.has(slot)) return
  const startedAt = performance.now()
  const flight: Promise<ReconIndexOutcome | undefined> = fullRebuild(ledger).then(
    (full) => {
      prebuilt.set(slot, full)
      console.log(
        `[harvest-recon] 索引全量重建（预热） newEvents=${String(full.newEvents)} cursor=${String(full.state.cursor)} 耗时=${String(Math.round(performance.now() - startedAt))}ms（分批让出）`,
      )
      return full
    },
    (err: unknown) => {
      console.log(`[harvest-recon] 索引预热失败（对账拍将自行重建并明报）：${err instanceof Error ? err.message : String(err)}`)
      return undefined
    },
  )
  warming.set(slot, flight)
  void flight.finally(() => {
    warming.delete(slot)
  })
}

/**
 * 对账拍取用（task-179）：预热在飞 ⇒ undefined（本轮跳过——拍不等重建，拍长不越过 healthz 拍龄判据）；
 * 否则同 `reconIndexOf`（预热成果已完成则在其中被取用并追平）。
 */
export async function reconIndexForTick(ledger: Ledger): Promise<ReconIndexOutcome | undefined> {
  if (warming.has(slotOf(ledger))) return undefined
  return reconIndexOf(ledger)
}

/** 提交索引（对账主体成功完成后调用）：写 kv 游标 + 进程内缓存；失败抛出由调用面明报 */
export function commitReconIndex(ledger: Ledger, outcome: ReconIndexOutcome): void {
  if (outcome.mode === 'full' || outcome.newEvents > 0) {
    ledger.kvSet(HARVEST_RECON_CURSOR_KEY, String(outcome.state.cursor))
    indexCache.set(slotOf(ledger), outcome.state)
    return
  }
  // 零新增：只确保缓存就位（kv 已一致，不重复写）
  indexCache.set(slotOf(ledger), outcome.state)
}

/** 失败回滚：丢弃缓存（kv 未提交→下轮全量重扫）；调用面 catch 用 */
export function invalidateReconIndex(ledger: Ledger): void {
  indexCache.delete(slotOf(ledger))
}
