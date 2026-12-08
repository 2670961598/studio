/**
 * engine/records/ticket-report —— 每 CLOSE 完备性报告（FIX-05 拆单①；只读观测面，shadow 不阻断）
 *
 * 依据（实现单必须引文档章节号——AGENTS §五.1）：
 *   - docs/sentinel-logs/FIX05-差距分析-2026-12-02.md §二（shadow 完备性缺口）、§五-1（拆单①范围）、
 *     §六-5（切换水位：窗口前单标 `legacy-window`，不回填）；
 *   - docs/v2/11 §一（族清单唯一登记处）、§十四.1（迁移边前置记录）、§十五（引用必指在库记录）；
 *   - docs/quality/governance/migration-modes.json `v2-records` surface（shadow＝完备性报告可观测、不阻断）。
 *
 * 纪律：
 *   - 只读：零写 records、零写 events、零改契约/事件词；落点只有 daemon_kv（环形键，保留最近 N 条，
 *     单键恒为一份报告——不堆大对象）。
 *   - 不伪造、不吞缺口：缺件逐族点名＋拒写码来源；坏行具名；无法归单的族标 `undeterminable`
 *     （既不判齐也不判缺——与 projection.ts 对账口径同词）。
 *   - 无生产者类（CAP-02/AUTH-02/WORK-10 等）标 `no-producer`——不臆造记录。
 *   - `legacy-window`：首派发早于记录面首写时刻的单，其「应有生产者而在库无行」的缺口归窗口前欠账——
 *     仍逐族列出，不回填。
 *   - 口径备注（复审非阻断项，在此统一）：
 *     - 空库／无 DISPATCH 事件时，零行单按欠账口径不误报 gapped（`window.basis`＝`no-records-window`／
 *       `no-dispatch-event`，`legacyWindow` 位可审）——但若该单工号亦不可判，分类取 `undeterminable`
 *       （task-201 P2：不可判优先于 legacy-window，见下）；
 *     - **工号来源**（task-201 P2，差距分析 §九 ⑩）：`work_records.person_id`（本 attempt 的工时段，缺则最近
 *       一段）> 平台单原始 `assignee`（拆单路径落值；无派发时唯一来源）> 不可判（`person=null`）。解析体
 *       `resolveTicketPerson` 零名册输入——**结构上不可能**落到 defaultPersonId／首人；派发链自身的
 *       `assignee→defaultPersonId→people[0]` 回退不改语义，但经报告 `person`（实际执行者）与 `assignee`
 *       （平台指派）并列而**可见**。不走 `resolvePerson` 链（链含在职/岗位推导，读面不引入判定）；
 *     - **分类五形与优先序**：`bad-row` > `undeterminable` > `legacy-window` > `gapped` > `complete`。
 *       `undeterminable`＝有族不可判（工号缺位的人域族 LIFE-01/CAP-02）——既不判齐也不判缺，**不折进**
 *       gapped/legacy-window；与之并存的缺族仍逐族列在 `missing`（不丢）。 tally 五分类互斥（和＝generated）；
 *     - 分类边界：`bad-row` 只覆盖**可解码行**（对账差异／幂等缺主体／id 离约／重复）；不可解码的真坏行
 *       使 `hist.query` 抛 CONFIG_INVALID → 挂点折 `ok:false` → tick 报告 `failed` 计数（与 bad-row 分列，
 *       不吞、不混）；此类属库级故障而非单级欠账，登记为已知风险（统一口径需改 hist 读面契约——提案，不实施）。
 *   - 观测（E，docs/quality/recycle-stall-analysis-2026-12-09.md §6.0）：挂点经 `log` 出主结果行＋**一行**分段耗时
 *     `[close-report]`（R6 `hist.query`×18／R7 `hist.reconcile`／R8 `appendCloseReport` 各 ms；单段 ≥1s 另出 slow 行；
 *     失败亦出、带 reason）——**只进日志**：计时值不进报告／台账／tick 报告，不改判定、写面、写频与序。
 */
import type { ReadContext } from '@studio-next/contract'
import type { HistFace, HistRecord, WorkRecord } from '@studio-next/store'

export type TicketFamilyStatusKind = 'present' | 'missing' | 'bad-row' | 'not-expected' | 'undeterminable'
/**
 * 报告级分类（五形，优先序）：坏行 > 不可判 > 历史无记录 > 缺族 > 全齐。
 *   - 坏行优先于缺族——坏行是现行违例，缺族是欠账；
 *   - `undeterminable`（task-201 P2）：有 expected 族因归单主体缺位不可判（既不判齐也不判缺）——不折进
 *     gapped/legacy-window；与之并存的缺族仍在 `missing` 逐族列出。
 */
export type TicketReportClassification = 'complete' | 'gapped' | 'legacy-window' | 'undeterminable' | 'bad-row'
/**
 * 缺件码（拒写码来源分类）：
 *   no-producer＝写面/草案不存在；no-caller＝草案在库但生产无调用点；
 *   prereq-pending＝写面已接、前件未落即拒（拒写码 record-prereq-missing）；
 *   not-written＝写面已接且应有调用，但在库无行（查 `[records] 拒写` 日志与 counters.refused/failed）；
 *   legacy-window＝窗口前欠账；subject-unknown＝归单主体不可判。
 */
export type TicketMissingCode = 'no-producer' | 'no-caller' | 'prereq-pending' | 'not-written' | 'legacy-window' | 'subject-unknown'

export interface TicketReconcileArgs {
  readonly ticket: string
  readonly attempt: number
  /** 报告时刻（epoch ms；调用方时钟） */
  readonly at: number
  /** 首次 DISPATCH 事件时刻（epoch ms）；null＝无 DISPATCH 事件／事件面不可读 */
  readonly firstDispatchAt: number | null
  /** DISPATCH 事件计数（REC-WORK-10 回边代理：>1 视为该单有回边——见文档局限） */
  readonly dispatchCount: number
  /** 执行工号（REC-LIFE-01／REC-CAP-02 按人归单）：来源由 `resolveTicketPerson` 定；null＝不可判 */
  readonly person: TicketPerson | null
  /** 平台单原始 assignee（审计面：与 `person` 并列可见「指派≠执行」；不参与归单、不兜底成工号） */
  readonly assignee: string | null
  /** 分段计时槽（E 观测；缺省＝不计时，零行为变）——读面按段回填，只供挂点出日志行，不进报告 */
  readonly timings?: CloseReportTimings
}

/**
 * CLOSE 报告分段计时槽（E 只观测）：由挂点 `recordCloseReport` 建槽随 args 下传，读面回填 R6/R7、挂点回填 R8。
 * 未到达／未完成的段留 undefined（日志行印 `-`——不补 0、不臆测）。
 */
export interface CloseReportTimings {
  /** R6：18 族 `hist.query` 合计 ms */
  queryMs?: number
  /** R7：`hist.reconcile`（公司维全表）ms */
  reconcileMs?: number
  /** R8：`appendCloseReport`（kvGet＋kvSet×2）ms */
  appendMs?: number
  /** R6 各族返回行合计 */
  rows?: number
  /** R7 对账检查行数（公司维） */
  checked?: number
}

/** 工号来源：work-record＝work_records.person_id（实际执行者）；assignee＝平台单原始 assignee（无派发时唯一来源） */
export type TicketPersonSource = 'work-record' | 'assignee'
export interface TicketPerson {
  readonly id: string
  readonly source: TicketPersonSource
}

/**
 * 工号解析（纯函数，零名册输入——结构上不可能落到 defaultPersonId／首人）：
 *   ① 本单工时记录（`work_records`，按 started_at 升序）：优先本 attempt 的段，缺则最近一段的 person_id；
 *   ② 否则平台单原始 assignee（拆单路径 materialize.ts 写入；无派发即无工时记录时的唯一来源）；
 *   ③ 两者皆无 → null（报告标 `undeterminable`，不判齐不判缺）。
 */
export function resolveTicketPerson(sources: {
  readonly workRecords: readonly Pick<WorkRecord, 'person_id' | 'attempt'>[]
  readonly assignee: string | null
  readonly attempt: number
}): TicketPerson | null {
  const records = sources.workRecords
  const ofAttempt = [...records].reverse().find((record) => record.attempt === sources.attempt) ?? records[records.length - 1]
  if (ofAttempt !== undefined) return { id: ofAttempt.person_id, source: 'work-record' }
  if (sources.assignee !== null && sources.assignee !== '') return { id: sources.assignee, source: 'assignee' }
  return null
}

export interface TicketFamilyStatus {
  readonly type: string
  /** 按 spec 该单 CLOSE 时是否必备（条件族：REC-WORK-10 仅有回边单必备） */
  readonly expected: boolean
  readonly status: TicketFamilyStatusKind
  /** present 的证据＝在库记录 id（事实源引用；非事件 id） */
  readonly recordIds: readonly string[]
  /** present 行的生效态去重（如 LIFE-01 恒 pending——「在库但未生效」由此可见） */
  readonly effectiveStates?: readonly string[]
  readonly badRows?: readonly { readonly recordId: string; readonly issue: string }[]
  readonly reason?: {
    readonly code: TicketMissingCode
    /** 拒写码来源：应有生产者／阻断件（静态登记，与 drafts.ts 族表同源） */
    readonly source: string
    readonly refusalCode?: string
    readonly ref: string
  }
}

export interface TicketCloseReport {
  readonly schema: 'records.close-report/1'
  readonly company: string
  readonly ticket: string
  readonly attempt: number
  readonly at: number
  readonly classification: TicketReportClassification
  readonly legacyWindow: boolean
  readonly window: {
    readonly firstDispatchAt: number | null
    readonly recordsWindowStart: number | null
    readonly basis: 'first-dispatch-before-window' | 'first-dispatch-in-window' | 'no-dispatch-event' | 'no-records-window'
  }
  readonly families: readonly TicketFamilyStatus[]
  /** 缺口族（status＝missing 的 expected 族——**确定缺**；不可判族另列 `undeterminable`，不折进本表），按族清单序 */
  readonly missing: readonly string[]
  /** 不可判族（status＝undeterminable 的 expected 族：归单主体缺位——既不判齐也不判缺），按族清单序 */
  readonly undeterminable: readonly string[]
  readonly badRows: readonly string[]
  /** 执行工号及其来源（解析体 resolveTicketPerson）；null＝不可判 */
  readonly person: TicketPerson | null
  /** 平台单原始 assignee（与 person 并列：指派≠执行 时可见——派发链回退不静默） */
  readonly assignee: string | null
  /** 记录写计数器快照（wire.ts 内存计数——进程级累计，非逐单） */
  readonly counters: Readonly<Record<string, number>>
  /** 环形序号（落 kv 时签发；读面未落盘时缺席） */
  readonly seq?: number
}

// ————————————————————————— 族清单（spec 清单；序＝报告序） —————————————————————————

type FamilyScope = 'ticket' | 'person'
/** id 约定匹配器（归单键）：**主体段精确比对**——`PROJ-1` 不得命中 `PROJ-12` 的行、`ENG-1` 不得命中 `ENG-10` */
type IdMatcher = (recordId: string) => boolean
interface FamilySpec {
  readonly type: string
  readonly scope: FamilyScope
  /** id 约定匹配（归单键；主体段带尾定界或全等——返工：WORK-01/CAP-02 无后缀形态原用 startsWith 漏碰撞） */
  readonly idMatch: (company: string, subject: string) => IdMatcher
  /** 每单至多一条（多条＝坏行 duplicate） */
  readonly single?: true
  /** 仅有回边单必备 */
  readonly reworkOnly?: true
  readonly missing: { readonly code: TicketMissingCode; readonly source: string; readonly refusalCode?: string; readonly ref: string }
}

/**
 * 精确形态 `<suffix>:<company>:<subject>`（drafts.ts workIntakeDraft／wire.ts qualificationRecordId 的真实 id
 * **无后缀段**）→ 全等；链形态 `<suffix>:<company>:<subject>:<...>` → 主体段后以 `:` 定界。
 */
const exact = (suffix: string) => (company: string, subject: string): IdMatcher => {
  const id = `${suffix}:${company}:${subject}`
  return (recordId) => recordId === id
}
const chain = (suffix: string) => (company: string, subject: string): IdMatcher => {
  const prefix = `${suffix}:${company}:${subject}:`
  return (recordId) => recordId.startsWith(prefix)
}
const pending = (refusalCode = 'record-prereq-missing') => refusalCode

export const CLOSE_REPORT_FAMILIES: readonly FamilySpec[] = [
  { type: 'REC-WORK-01', scope: 'ticket', single: true, idMatch: exact('rec-work-01'),
    missing: { code: 'not-written', source: 'wire.intake／drafts.workIntakeDraft（相位 1 受影响单）', ref: 'v2/11 §5.1' } },
  { type: 'REC-WORK-02', scope: 'ticket', idMatch: chain('rec-work-02'),
    missing: { code: 'not-written', source: 'work-chain-wire.startChain（RecordPhaseFactsPort 无实现→生产未走链）', refusalCode: pending(), ref: 'v2/11 §5.1' } },
  { type: 'REC-WORK-03', scope: 'ticket', idMatch: chain('rec-work-03'),
    missing: { code: 'not-written', source: 'work-chain-wire.startChain（RecordPhaseFactsPort 无实现→生产未走链）', refusalCode: pending(), ref: 'v2/11 §5.1' } },
  { type: 'REC-WORK-04', scope: 'ticket', idMatch: chain('rec-work-04'),
    missing: { code: 'not-written', source: 'work-chain-wire.startChain（RecordPhaseFactsPort 无实现→生产未走链）', refusalCode: pending(), ref: 'v2/11 §5.2' } },
  { type: 'REC-WORK-05', scope: 'ticket', idMatch: chain('rec-work-05'),
    missing: { code: 'not-written', source: 'work-chain-wire.startChain（前件 REC-CAP-02 无生产者→拒）', refusalCode: pending(), ref: 'v2/11 §5.2' } },
  { type: 'REC-WORK-06', scope: 'ticket', idMatch: chain('rec-work-06'),
    missing: { code: 'not-written', source: 'wire.transition／drafts.transitionDrafts（RecordPhaseFactsPort 无实现→生产 0 行）', refusalCode: pending(), ref: 'v2/11 §14.1' } },
  { type: 'REC-WORK-08', scope: 'ticket', idMatch: chain('rec-work-08'),
    missing: { code: 'not-written', source: 'work-chain-wire.harvestChain', refusalCode: pending(), ref: 'v2/11 §5.2' } },
  { type: 'REC-WORK-09', scope: 'ticket', idMatch: chain('rec-work-09'),
    missing: { code: 'not-written', source: 'work-chain-wire.acceptanceChain', refusalCode: pending(), ref: 'v2/11 §5.2' } },
  { type: 'REC-WORK-10', scope: 'ticket', reworkOnly: true, idMatch: chain('rec-work-10'),
    missing: { code: 'no-producer', source: 'drafts.BLOCKED_RECORD_FAMILIES（写面未实现；回边五写者零 records 调用）', ref: 'v2/11 §5.4' } },
  { type: 'REC-WORK-12', scope: 'ticket', idMatch: chain('rec-work-12'),
    missing: { code: 'no-caller', source: 'close-drafts.settlementDraft（hooks.recordClosingPhase 全仓无调用点）', ref: 'v2/11 §5.2' } },
  { type: 'REC-LIFE-01', scope: 'person', idMatch: chain('rec-life-01'),
    missing: { code: 'prereq-pending', source: 'wire.rosterLoad／life.appointmentDraft（拟任面 pending：CAP-02/LIFE-03/接受回执无生产者）', refusalCode: pending(), ref: 'v2/11 §3.1/§14.2' } },
  { type: 'REC-LIFE-04', scope: 'ticket', idMatch: chain('rec-life-04'),
    missing: { code: 'prereq-pending', source: 'wire.workSegment（前件 LIFE-01 生效面/WORK-05/AUTH-02/CAP-02 缺一即拒）', refusalCode: pending(), ref: 'v2/11 §3.1' } },
  // EVD-01 真实 id `REC-EVD-01.<ticket>.att<attempt>.<from>-<to>`（harvest/records.ts）：ticket 段后以 `.att` 定界
  { type: 'REC-EVD-01', scope: 'ticket', idMatch: (_c, t) => (recordId) => recordId.startsWith(`REC-EVD-01.${t}.att`),
    missing: { code: 'prereq-pending', source: 'engine/harvest/records.ts 封批面（segment_ref→REC-LIFE-04 未落库即整批拒）', refusalCode: pending(), ref: 'v2/11 §六/§十五' } },
  { type: 'REC-EVD-03', scope: 'ticket', idMatch: chain('rec-evd-03'),
    missing: { code: 'not-written', source: 'work-chain-wire.harvestChain', refusalCode: pending(), ref: 'v2/11 §六' } },
  { type: 'REC-EVD-04', scope: 'ticket', idMatch: chain('rec-evd-04'),
    missing: { code: 'no-caller', source: 'governance-drafts.valueEvaluationDraft（hooks.recordClosingPhase 无调用点）', ref: 'v2/11 §六' } },
  { type: 'REC-CAP-02', scope: 'person', single: true, idMatch: exact('rec-cap-02'),
    missing: { code: 'no-producer', source: '无生产者（仅 id 约定 rec-cap-02；独立认定位置待拆单③）', ref: 'v2/11 §九' } },
  { type: 'REC-AUTH-02', scope: 'ticket', idMatch: chain('rec-auth-02'),
    missing: { code: 'no-producer', source: '无生产者（仅 id 约定 rec-auth-02；行使者待拆单③）', ref: 'v2/11 §一 1.1' } },
  { type: 'REC-MEM-03', scope: 'ticket', idMatch: chain('rec-mem-03'),
    missing: { code: 'no-caller', source: 'governance-drafts.memoryDisposalDraft（hooks.recordClosingPhase 无调用点）', ref: 'v2/11 §十三' } },
]

// ————————————————————————— 读面 —————————————————————————

export interface TicketReportReaderDeps {
  readonly hist: HistFace
  readonly company: string
  /** hist 读上下文（程序读；与 wire.ts 同口径） */
  readonly readContext: ReadContext
  /** 记录写计数器快照来源（wire.ts 内存计数） */
  readonly counters: Readonly<Record<string, number>>
}

/** 坏行判定（只读；逐行具名——不改写、不删除）。`matchesId`＝本族 id 约定匹配器（按主体段精确比对） */
function badRowIssuesOf(record: HistRecord, matchesId: IdMatcher, differences: readonly string[]): string[] {
  const issues: string[] = []
  if (record.idempotencyKey?.subjectId === undefined || record.idempotencyKey.subjectId === '') {
    issues.push('idempotency-subject-missing')
  } else if (!matchesId(record.recordId)) {
    issues.push('id-convention')
  }
  issues.push(...differences)
  return issues
}

/**
 * 逐单完备性读面（CLOSE 前调用；只读）。每族一次 `hist.query({company,type})`（族清单 18 类，行集有界），
 * 另跑一次 `hist.reconcile`（公司维）取投影自洽差异，命中本单行的差异即坏行。
 */
export function reconcileTicket(deps: TicketReportReaderDeps, args: TicketReconcileArgs): TicketCloseReport {
  const { hist, company, readContext } = deps
  const timings = args.timings
  const rowsByType = new Map<string, readonly HistRecord[]>()
  const queryStartedAt = performance.now() // E 观测 R6（只计时，不改读序）
  for (const spec of CLOSE_REPORT_FAMILIES) rowsByType.set(spec.type, hist.query({ company, type: spec.type }, readContext))
  if (timings !== undefined) {
    timings.queryMs = performance.now() - queryStartedAt
    timings.rows = [...rowsByType.values()].reduce((sum, rows) => sum + rows.length, 0)
  }
  const differences = new Map<string, string[]>()
  const reconcileStartedAt = performance.now() // E 观测 R7
  const reconciled = hist.reconcile({ company }, readContext)
  for (const diff of reconciled.differences) {
    differences.set(diff.recordId, [...(differences.get(diff.recordId) ?? []), `${diff.kind}: ${diff.detail}`])
  }
  if (timings !== undefined) {
    timings.reconcileMs = performance.now() - reconcileStartedAt
    timings.checked = reconciled.checked
  }
  // 记录面首写时刻＝窗口起点代理（各族查询按 produced_at 升序——族首行取最小）
  let recordsWindowStart: number | null = null
  for (const rows of rowsByType.values()) {
    if (rows.length === 0) continue
    const at = Date.parse(rows[0]!.producedAt)
    if (Number.isFinite(at) && (recordsWindowStart === null || at < recordsWindowStart)) recordsWindowStart = at
  }
  // 归单：id 约定匹配（主体段精确比对——`PROJ-1` 不命中 `PROJ-12`）或幂等键 subjectId（后者命中而前者
  // 未命中＝坏行 id-convention）。人域族主体＝工号 id（不可判＝null → 跳过匹配）。
  const matchedOf = new Map<string, readonly HistRecord[]>()
  let matchedTotal = 0
  for (const spec of CLOSE_REPORT_FAMILIES) {
    const subject = spec.scope === 'person' ? (args.person?.id ?? null) : args.ticket
    if (subject === null) continue
    const matchesId = spec.idMatch(company, subject)
    const matched = (rowsByType.get(spec.type) ?? []).filter(
      (row) => matchesId(row.recordId) || row.idempotencyKey?.subjectId === subject,
    )
    matchedOf.set(spec.type, matched)
    matchedTotal += matched.length
  }
  // ——— legacy-window 判定：首派发 < 记录面首写 ＝ 窗口前单；无 DISPATCH 事件／无窗口时退回「本单零行」 ———
  let basis: TicketCloseReport['window']['basis']
  let legacyWindow: boolean
  if (args.firstDispatchAt === null) {
    basis = 'no-dispatch-event'
    legacyWindow = matchedTotal === 0
  } else if (recordsWindowStart === null) {
    basis = 'no-records-window'
    legacyWindow = matchedTotal === 0
  } else if (args.firstDispatchAt < recordsWindowStart) {
    basis = 'first-dispatch-before-window'
    legacyWindow = true
  } else {
    basis = 'first-dispatch-in-window'
    legacyWindow = false
  }

  const families: TicketFamilyStatus[] = []
  const missing: string[] = []
  const undeterminable: string[] = []
  const badRows: string[] = []
  for (const spec of CLOSE_REPORT_FAMILIES) {
    if (spec.reworkOnly === true && args.dispatchCount <= 1) {
      families.push({ type: spec.type, expected: false, status: 'not-expected', recordIds: [] })
      continue
    }
    const subject = spec.scope === 'person' ? (args.person?.id ?? null) : args.ticket
    if (subject === null) {
      // 归单主体缺位（工号不可判）：既不判齐也不判缺——另列 undeterminable，不进 missing（不折缺族/legacy）
      families.push({
        type: spec.type, expected: true, status: 'undeterminable', recordIds: [],
        reason: { code: 'subject-unknown', source: spec.missing.source, ref: spec.missing.ref },
      })
      undeterminable.push(spec.type)
      continue
    }
    const matchesId = spec.idMatch(company, subject)
    const matched = matchedOf.get(spec.type) ?? []
    const badOf = new Map<string, string[]>()
    for (const row of matched) {
      const issues = badRowIssuesOf(row, matchesId, differences.get(row.recordId) ?? [])
      if (issues.length > 0) badOf.set(row.recordId, issues)
    }
    // 单条族多行＝坏行 duplicate（现实形态＝同主体、id 离约的第二行——真表 record_id 主键不可能同 id）；
    // 离约行同时带 id-convention，两条具名并存不互斥。
    if (spec.single === true && matched.length > 1) {
      const last = matched[matched.length - 1]!.recordId
      badOf.set(last, [...(badOf.get(last) ?? []), `duplicate×${matched.length}`])
    }
    if (matched.length > 0) {
      const good = matched.filter((row) => !badOf.has(row.recordId))
      const badList = [...badOf].map(([recordId, issues]) => ({ recordId, issue: issues.join('；') }))
      badRows.push(...badList.map((b) => b.recordId))
      families.push({
        type: spec.type,
        expected: true,
        status: good.length > 0 ? 'present' : 'bad-row',
        recordIds: (good.length > 0 ? good : matched).map((row) => row.recordId),
        ...(good.length > 0 ? { effectiveStates: [...new Set(good.map((row) => row.effectiveState))] } : {}),
        ...(badList.length > 0 ? { badRows: badList } : {}),
      })
      continue
    }
    // 在库无行：按拒写码来源登记。窗口前单的「应有生产者而未写」归 legacy-window；
    // 无生产者/无调用点/前件未落类不随窗口变（它们的缺口在窗口内同样成立）。
    const code: TicketMissingCode = spec.missing.code === 'not-written' && legacyWindow ? 'legacy-window' : spec.missing.code
    families.push({
      type: spec.type, expected: true, status: 'missing', recordIds: [],
      reason: {
        code, source: spec.missing.source,
        ...(spec.missing.refusalCode !== undefined ? { refusalCode: spec.missing.refusalCode } : {}),
        ref: spec.missing.ref,
      },
    })
    missing.push(spec.type)
  }
  // 分类优先序：坏行 > 不可判 > 历史无记录 > 缺族 > 全齐（不可判不折 gapped/legacy-window；并存缺族仍在 missing）
  const classification: TicketReportClassification =
    badRows.length > 0 ? 'bad-row'
      : undeterminable.length > 0 ? 'undeterminable'
        : missing.length > 0 ? (legacyWindow ? 'legacy-window' : 'gapped')
          : 'complete'
  return {
    schema: 'records.close-report/1',
    company,
    ticket: args.ticket,
    attempt: args.attempt,
    at: args.at,
    classification,
    legacyWindow,
    window: { firstDispatchAt: args.firstDispatchAt, recordsWindowStart, basis },
    person: args.person,
    assignee: args.assignee,
    families,
    missing,
    undeterminable,
    badRows,
    counters: { ...deps.counters },
  }
}

// ————————————————————————— 落点：daemon_kv 环形键（保留最近 N 条） —————————————————————————

/** 环形深度（每公司；单键＝一份报告 ≈2–3 KB，不堆大对象） */
export const CLOSE_REPORT_RING_SIZE = 30

export interface CloseReportKv {
  kvGet(key: string): string | null
  kvSet(key: string, value: string): void
}

/** 头键：`{ seq }`＝已签发报告数（下一份的序号）；槽键＝序号 mod N */
export const closeReportHeadKey = (company: string): string => `records.close-report.${company}.head`
export const closeReportSlotKey = (company: string, slot: number): string => `records.close-report.${company}.${slot}`

function headSeqOf(raw: string | null): number {
  if (raw === null || raw === '') return 0
  try {
    const seq = Number((JSON.parse(raw) as { seq?: unknown }).seq)
    return Number.isInteger(seq) && seq >= 0 ? seq : 0
  } catch {
    return 0
  }
}

/** 落一份报告：写槽（覆盖最旧）＋推进头；返回带 seq 的报告。坏头（缺/损）按 0 起——不静默吞：读面可见槽序号断档 */
export function appendCloseReport(kv: CloseReportKv, report: TicketCloseReport): TicketCloseReport {
  const company = report.company
  const seq = headSeqOf(kv.kvGet(closeReportHeadKey(company)))
  const stored: TicketCloseReport = { ...report, seq }
  kv.kvSet(closeReportSlotKey(company, seq % CLOSE_REPORT_RING_SIZE), JSON.stringify(stored))
  kv.kvSet(closeReportHeadKey(company), JSON.stringify({ seq: seq + 1 }))
  return stored
}

/** 读最近 `limit` 份（新→旧；遇空槽/被覆盖槽/坏行即止——不伪造连续性） */
export function listCloseReports(kv: CloseReportKv, company: string, limit = CLOSE_REPORT_RING_SIZE): TicketCloseReport[] {
  const head = headSeqOf(kv.kvGet(closeReportHeadKey(company)))
  const from = Math.max(0, head - Math.min(Math.max(limit, 0), CLOSE_REPORT_RING_SIZE))
  const out: TicketCloseReport[] = []
  for (let seq = head - 1; seq >= from; seq -= 1) {
    const raw = kv.kvGet(closeReportSlotKey(company, seq % CLOSE_REPORT_RING_SIZE))
    if (raw === null) break
    const parsed = JSON.parse(raw) as TicketCloseReport
    if (parsed.seq !== seq || parsed.schema !== 'records.close-report/1') break
    out.push(parsed)
  }
  return out
}

// ————————————————————————— 挂点（shadow：失败只明报，不阻断） —————————————————————————

export type CloseReportOutcome = { readonly ok: true; readonly report: TicketCloseReport } | { readonly ok: false; readonly reason: string }

/**
 * 每拍 CLOSE 报告计数（tick 报告 `recycle.closeReports` 段）。
 *   - `generated`＝本拍落成的报告数；`complete`/`gapped`/`legacyWindow`/`undeterminable`/`badRow`＝按分类计数
 *     （五分类互斥，和＝generated）；`undeterminable`＝有族不可判的单（工号缺位的人域族）——不折 gapped/legacyWindow；
 *   - `failed`＝报告**未落成**（读面抛异常：不可解码坏行使 `hist.query` 抛 CONFIG_INVALID、库级故障）——
 *     与 `badRow`（可解码行的对账差异／离约／重复）分列，不吞不混。
 */
export interface CloseReportsTickReport {
  readonly generated: number
  readonly complete: number
  readonly gapped: number
  readonly legacyWindow: number
  readonly undeterminable: number
  readonly badRow: number
  readonly failed: number
}
/** 拍内可变累加器（TickCtx 持有；拍尾只读拷入 tick 报告） */
export type CloseReportsTally = { -readonly [K in keyof CloseReportsTickReport]: CloseReportsTickReport[K] }
export const emptyCloseReportsTally = (): CloseReportsTally => ({
  generated: 0, complete: 0, gapped: 0, legacyWindow: 0, undeterminable: 0, badRow: 0, failed: 0,
})
const TALLY_KEY_OF: Record<TicketReportClassification, 'complete' | 'gapped' | 'legacyWindow' | 'undeterminable' | 'badRow'> = {
  complete: 'complete', gapped: 'gapped', 'legacy-window': 'legacyWindow', undeterminable: 'undeterminable', 'bad-row': 'badRow',
}
/** 拍内累加（成功按分类计、失败单列——失败不折成任何分类，不吞） */
export function tallyCloseReport(tally: CloseReportsTally, outcome: CloseReportOutcome): void {
  if (!outcome.ok) {
    tally.failed += 1
    return
  }
  tally.generated += 1
  tally[TALLY_KEY_OF[outcome.report.classification]] += 1
}

/** 段耗时行慢告警线（E 观测；与 account.ts SLOW_SEGMENT_LOG_MS 同线：≥1s 单独一行；只观测不判定） */
const SLOW_SEGMENT_MS = 1_000
const msOf = (ms: number | undefined): string => ms === undefined ? '-' : String(Math.round(ms))
/** 单行化（「恰一行」——reason 带换行会拆散机器可读行） */
const oneLine = (text: string): string => text.replace(/[\r\n]+/g, ' ')

/** 分段耗时行（E 只观测；字段机器可读）：`-`＝该段未到达／未完成（不补 0）；失败行尾带 reason */
function closeReportTimingLine(
  ticket: string, attempt: number, totalMs: number, timings: CloseReportTimings, failure: string | undefined,
): string {
  return `[close-report] ticket=${ticket} attempt=${String(attempt)} totalMs=${msOf(totalMs)}` +
    ` r6Ms=${msOf(timings.queryMs)} r7Ms=${msOf(timings.reconcileMs)} r8Ms=${msOf(timings.appendMs)}` +
    ` families=${String(CLOSE_REPORT_FAMILIES.length)} rows=${msOf(timings.rows)} checked=${msOf(timings.checked)}` +
    ` ok=${failure === undefined ? 'true' : 'false'}${failure === undefined ? '' : ` reason=${oneLine(failure)}`}`
}

/**
 * CLOSE 前完备性报告挂点：读面 → 落 kv → 日志行。任何异常都折成 `ok:false`（调用方推进 errors 明报），
 * 决不抛到回收主链路——shadow 不阻断；缺口由报告/错误面暴露，不静默吞。
 */
export function recordCloseReport(args: {
  readonly records: Pick<{ reconcileTicket(args: TicketReconcileArgs): TicketCloseReport }, 'reconcileTicket'>
  readonly kv: CloseReportKv
  readonly ticket: string
  readonly attempt: number
  readonly at: number
  readonly firstDispatchAt: number | null
  readonly dispatchCount: number
  readonly person: TicketPerson | null
  readonly assignee: string | null
  readonly log?: (line: string) => void
}): CloseReportOutcome {
  const log = args.log
  /**
   * E 观测行出口（耗时行／slow 行）：**只观测**——日志出口自身异常不得改变挂点结果（主结果行仍按现行语义
   * 先出且不设防：其异常折 `ok:false`）。未注入 log＝零输出零行为变。
   */
  const observe = (line: string): void => {
    if (log === undefined) return
    try {
      log(line)
    } catch {
      // 只观测行出口故障：不重试、不进 errors（主结果行已先行输出，挂点结果不变）
    }
  }
  const timings: CloseReportTimings = {}
  const startedAt = performance.now()
  /** 主结果行之后出：一行耗时（ok 与挂点返回值同源）＋每个 ≥1s 段一行 slow */
  const logTimings = (failure: string | undefined): void => {
    observe(closeReportTimingLine(args.ticket, args.attempt, performance.now() - startedAt, timings, failure))
    for (const [segment, ms] of [['r6', timings.queryMs], ['r7', timings.reconcileMs], ['r8', timings.appendMs]] as const) {
      if (ms !== undefined && ms >= SLOW_SEGMENT_MS) {
        observe(`[close-report] slow ticket=${args.ticket} attempt=${String(args.attempt)} segment=${segment} ms=${msOf(ms)}`)
      }
    }
  }
  try {
    const report = args.records.reconcileTicket({
      ticket: args.ticket, attempt: args.attempt, at: args.at,
      firstDispatchAt: args.firstDispatchAt, dispatchCount: args.dispatchCount, person: args.person, assignee: args.assignee,
      timings,
    })
    const appendStartedAt = performance.now() // E 观测 R8
    const stored = appendCloseReport(args.kv, report)
    timings.appendMs = performance.now() - appendStartedAt
    const personOf = (person: TicketPerson | null): string =>
      person === null ? '不可判' : `${person.id}(${person.source})`
    const assigned = report.assignee === null ? '无' : report.assignee === report.person?.id ? '同工号' : report.assignee
    args.log?.(
      `[records] CLOSE 完备性 ${args.ticket}@${args.attempt}：${report.classification}` +
        `（工号=${personOf(report.person)}；平台指派=${assigned}` +
        `；缺 ${report.missing.length} 族${report.missing.length > 0 ? ' ' + report.missing.map(shortTypeOf).join(',') : ''}` +
        `${report.undeterminable.length > 0 ? `；不可判 ${report.undeterminable.length} 族 ${report.undeterminable.map(shortTypeOf).join(',')}` : ''}` +
        `${report.badRows.length > 0 ? `；坏行 ${report.badRows.length}` : ''}；legacy-window=${report.legacyWindow}）`,
    )
    logTimings(undefined)
    return { ok: true, report: stored }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    logTimings(reason)
    return { ok: false, reason }
  }
}

const shortTypeOf = (type: string): string => type.replace(/^REC-/, '')
