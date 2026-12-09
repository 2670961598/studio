/**
 * work/transition —— 工作状态迁移编排挂点（REC-WORK-06 的 daemon 侧执行缝）
 *
 * 规格依据（实现单引用——AGENTS §五.1）：
 *   - docs/plan/05 IMPL-06-02（engine 拆分·工作与判定域；领土 `engine/work/`）；
 *   - docs/v2/14 §1.4（PORT-WORK `transition`：REC-WORK-06「trigger_ref 必填且为前置记录」）
 *     ＋§1.3（PORT-HR `transitionLifecycle` 同族形状——两域共用「迁移＝决定、执行＝框架」）；
 *   - docs/v2/11 §5.2 REC-WORK-06（一条迁移一个身份；只能由 §14.1 表指定生产者与前置驱动；
 *     **执行体/宿主事件不是迁移的生产者**；事件是迁移的留痕不是驱动——v2/07 §三总规则）；
 *     §14.1 M-01..M-29（状态集与边语义主表；本件不重述状态字面量）；
 *   - 既有实现锚（语义逐字保持，20-§十五「先拆再增」）：docs/17-§2 七相位（呈批/复验/
 *     回收三相位边）、docs/17-§7（关单即吊销）、docs/43-§五（工位原位归档）、
 *     DEV-46（GATE_FAIL 回滚首批位）、DEV-44（STALL 咬合回滚）。
 *
 * 分工（纯编排，零判定复制）：
 *   - **迁移合法性/边表在 core flows/decide**（本件不判定 from→to；只把 decide 已产出的
 *     Action.toState / 流锚点落到平台，并按既有顺序落触发记录）；
 *   - 触发记录（GATE_FAIL/QA_PASS/STALL/CLOSE）的事件名、attempt、note 由调用方（引擎
 *     相位缝）给足——本件只保证「迁移 → 镜像同步 → 触发记录」的**顺序不漂移**；
 *   - 判据源不在这里：五门/验收/收割四要件分别为 core work-readiness、core 判定与
 *     engine 收割域（06-03）——本件不碰。
 *
 * 顺序不变量（与拆前 engine.ts 内联体逐字一致）：
 *   ① 有迁移面：`platform.issues.transition` → `syncMirror`（镜像拍末真态）→ 触发记录；
 *   ② 无迁移面（等级未登记流等）：不触平台、只落触发记录（载体=拍首镜像）；
 *   ③ 事件落账失败不吞、不重排（异常上抛给相位 catch——既有错误码面不变）。
 * 纪律：零 IO 判断、零时钟（attempt/时点由调用方传）、不持引擎状态（闭包注入）。
 * ＋E2 只观测（docs/quality/recycle-stall-analysis-2026-12-09.md §3 R6–R10）：回收段三步各计时，单 CLOSE 结束
 *   经宿主 log 出一行 `[recycle]`——计时只读单调钟（performance.now），不进任何判定／记录／时点入参。
 */
import type { EventRecord, FlowPlatform, IssueRecord, TicketId } from '@studio-next/contract'
import { flowAnchors, type Action, type StateFlow } from '@studio-next/core'
import type { TickActionResult } from '../tick-report/types.ts'
import type { CloseReportOutcome, RecordPhaseFactsPort, RecordWirePort } from '../records/index.ts'
import type { AcceptanceGateResult } from '../acceptance/index.ts'

// ————————————————————————— 事件面 —————————————————————————

/**
 * 触发记录附加列（EventRecord 既有可选列的子集；本件只透传不造值）。
 * tokens/cost_usd/duration_ms/size/payload_hash 属收割/派发面，note 是迁移理由主承载。
 */
export interface WorkEventExtra {
  readonly tokens?: EventRecord['tokens']
  readonly cost_usd?: number
  readonly duration_ms?: number
  readonly size?: number
  readonly payload_hash?: string
  readonly note?: string
  readonly causation_id?: string
}

/** 触发记录写入闭包（engine 侧＝makeEvent + 本拍 tickEvents；返回落账后的事件记录） */
export type WorkEventEmitter = (
  name: EventRecord['event'],
  issue: IssueRecord,
  attempt: number,
  extra?: WorkEventExtra,
) => EventRecord

// ————————————————————————— 迁移执行缝 —————————————————————————

/** 迁移执行宿主（engine 每拍构造一次；全部为闭包读/写，不持状态副本） */
export interface WorkTransitionHost {
  readonly platform: Pick<FlowPlatform, 'issues'>
  readonly syncMirror: (issue: IssueRecord) => void
  readonly emit: WorkEventEmitter
}

/**
 * 一条迁移单（两种合法形态）：
 *   - 迁移面：`toState` 给定（decide 产出的目标态或流锚点），触发记录可选；
 *   - 无迁移面：`toState` 缺省且必带 `carrier`＋`event`（如等级未登记流的 GATE_FAIL
 *     留痕、CLOSE 终态回收——平台态不变，只落触发记录）。
 */
export type WorkTransitionOrder =
  | {
      readonly ticket: TicketId
      readonly attempt: number
      readonly toState: string
      readonly carrier?: IssueRecord
      readonly event?: { readonly name: EventRecord['event']; readonly extra?: WorkEventExtra }
    }
  | {
      readonly ticket: TicketId
      readonly attempt: number
      readonly toState?: undefined
      readonly carrier: IssueRecord
      readonly event: { readonly name: EventRecord['event']; readonly extra?: WorkEventExtra }
    }

/** 迁移执行结果（issue=迁移后镜像或事件载体；event=本次触发记录） */
export interface WorkTransitionResult {
  readonly issue: IssueRecord
  readonly transitioned: boolean
  readonly event?: EventRecord
}

/**
 * 状态迁移编排（单一出口）：迁移 → 镜像 → 触发记录。
 * `toState` 缺省＝无迁移面（只落触发记录）；平台迁移异常原样上抛（调用方相位 catch）。
 */
export async function applyWorkTransition(
  host: WorkTransitionHost,
  order: WorkTransitionOrder,
): Promise<WorkTransitionResult> {
  const issue = order.toState === undefined ? order.carrier : await host.platform.issues.transition(order.ticket, order.toState)
  if (order.toState !== undefined) host.syncMirror(issue)
  if (order.event === undefined) return { issue, transitioned: order.toState !== undefined }
  const event = host.emit(order.event.name, issue, order.attempt, order.event.extra)
  return { issue, transitioned: order.toState !== undefined, event }
}

// ————————————————————————— 相位执行（呈批/复验/回收） —————————————————————————

/** 相位宿主（在迁移宿主之上补拍内读面与明报面；engine 每拍构造一次） */
export interface WorkPhaseHost extends WorkTransitionHost {
  /** 该单在册誓号（事件 attempt 列；RESUME/QA/CLOSE 同源） */
  readonly attemptOf: (ticket: TicketId) => number
  /** 拍时钟（验收链记录时点；与引擎 now 同源） */
  readonly now: () => number
  /** 验收决定点署名（具名工号；记录 producer.decidedBy 不得为框架/系统） */
  readonly recordActor?: string
  /** 记录写面（studio-dev-560 刀C；缺省＝验收链不写，行为零变） */
  readonly records?: RecordWirePort
  /** 记录事实口（缺省＝WORK-09 fail-closed） */
  readonly recordPhaseFacts?: RecordPhaseFactsPort | undefined
  /** 流解析（T:<type> 优先→L<level> 回退；flow 缺＝等级未登记流） */
  readonly flowOf: (issue: IssueRecord) => StateFlow | undefined
  /** 拍错误面（明报不吞） */
  readonly errors: string[]
  /** 动作结果面（tick 返回结构化 actions 的伴生结果） */
  readonly actionResults: TickActionResult[]
  /** 有账面动作的拍不落心跳（mutations 计数） */
  readonly onMutation: () => void
  /** ARCH-02 I6：只读态写前总闸（宿主不可达/对账期抛 STALL/write-mode-read-only，零副作用） */
  readonly assertWritable?: (op: string) => void
}

/** 派发前置呈批动作（core decide 产出；v0 直迁平台、事件名待批示） */
export type ApprovalAction = Extract<Action, { type: 'submit_approval' }>
/** 证据就绪→复验通过动作（收割相位 QA 面） */
export type CollectAction = Extract<Action, { type: 'collect' }>
/** 已交付→关单回收动作（终态无平台迁移） */
export type RecycleAction = Extract<Action, { type: 'recycle' }>

/**
 * 相位 3 呈批迁移（原 engine 内联体逐字保持）：transition → 镜像 → 计账/结果。
 * v0 直迁平台不落事件（呈批事件名待批示；真路径＝网关动作词 GW_*，v0 无网关不伪造）。
 */
export async function runApprovalTransitions(
  host: WorkPhaseHost,
  queue: readonly ApprovalAction[],
): Promise<number> {
  let approvals = 0
  for (const action of queue) {
    try {
      host.assertWritable?.('work:submit-approval')
      await applyWorkTransition(host, {
        ticket: action.ticket,
        attempt: host.attemptOf(action.ticket),
        toState: action.toState,
      })
      approvals += 1
      host.onMutation()
      host.actionResults.push({
        ticket: action.ticket,
        actionType: action.type,
        ok: true,
        detail: `呈批→${action.toState}（v0 直迁，事件名待批示）`,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      host.errors.push(`呈批迁移失败 ${action.ticket}：${msg}`)
      host.actionResults.push({ ticket: action.ticket, actionType: action.type, ok: false, detail: msg })
    }
  }
  return approvals
}

/**
 * 相位 4 收尾·复验通过面（collect 动作）：取拍末真态定流 → 迁复验锚点 → QA_PASS 留痕。
 * 等级未登记流＝明报跳过（不猜终态；既有错误码面不变）。
 */
export async function runCollectTransitions(
  host: WorkPhaseHost,
  queue: readonly CollectAction[],
): Promise<number> {
  let collected = 0
  for (const action of queue) {
    try {
      host.assertWritable?.('work:collect')
      const fresh = await host.platform.issues.get(action.ticket)
      const flow = host.flowOf(fresh)
      if (flow === undefined) {
        host.errors.push(`collect：单 ${action.ticket} 等级未登记流`)
        host.actionResults.push({ ticket: action.ticket, actionType: action.type, ok: false, detail: '等级未登记流' })
        continue
      }
      const anchors = flowAnchors(flow)
      const attempt = host.attemptOf(action.ticket)
      const recordActor = host.recordActor ?? 'unknown'
      if (host.records !== undefined) {
        host.records.acceptanceChain({
          ticket: action.ticket,
          attempt,
          at: host.now(),
          actor: recordActor,
          ...(host.recordPhaseFacts !== undefined
            ? { facts: host.recordPhaseFacts.acceptance({ ticket: action.ticket, attempt, at: host.now(), actor: recordActor }) }
            : {}),
        })
      }
      await applyWorkTransition(host, {
        ticket: action.ticket,
        attempt,
        toState: anchors.verified,
        event: { name: 'QA_PASS', extra: { note: '证据就绪→复验通过（收割相位 QA 面）' } },
      })
      collected += 1
      host.onMutation()
      host.actionResults.push({ ticket: action.ticket, actionType: action.type, ok: true, detail: `→${anchors.verified}` })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      host.errors.push(`collect 失败 ${action.ticket}：${msg}`)
      host.actionResults.push({ ticket: action.ticket, actionType: action.type, ok: false, detail: msg })
    }
  }
  return collected
}

/** 回收相位宿主（泳道/凭据/房间三副面——按域闭包注入，本件不 import 引擎状态） */
export interface WorkRecycleHost extends WorkPhaseHost {
  readonly defaultLane: string
  /** 泳道释放（engine 包装：lanes.release(lane, ticket)） */
  readonly releaseLane: (ticket: TicketId, lane: string) => void
  /** 关单凭据吊销（17-§7「关单即吊销」；false=未签发过凭据——note 证据面） */
  readonly revokeCredential: (ticket: TicketId) => boolean
  /** 验收口径门（task-39）：功能类 CLOSE 前检查；缺省=面关 */
  readonly acceptanceOf?: (issue: IssueRecord) => AcceptanceGateResult
  /** 验收告警去重集（与派发闸共用 rt.acceptance.warned；HOLD 键＝`<ticket>|acceptance-close-hold|<kind>`，每单每类一次） */
  readonly acceptanceWarned?: Set<string> | undefined
  /** 单据房间归档（失败 ESCALATE 不阻回收；缺省＝面未开） */
  readonly closeRoom?: (ticket: TicketId, carrier: IssueRecord, attempt: number) => Promise<void>
  /**
   * FIX-05①：CLOSE 前完备性报告挂点（shadow 只读观测——逐族点名落 daemon_kv；缺省＝面未装配，
   * 行为零变；失败由本件推进 errors 明报，**不阻断 CLOSE**）。
   */
  readonly closeReport?: (input: {
    readonly ticket: TicketId
    readonly carrier: IssueRecord
    readonly attempt: number
  }) => CloseReportOutcome
  /**
   * E2 观测日志出口（只观测）：单 CLOSE 分段耗时行 `[recycle]`（closeReport／apply（含 emit CLOSE 同步落账）／
   * closeRoom）经此输出；缺省＝零输出零行为变，出口异常不外抛。
   */
  readonly log?: (line: string) => void
}

// ————————————————————————— E2 只观测：单 CLOSE 分段耗时 —————————————————————————

/** 单 CLOSE 三步耗时（ms；缺键＝该步未执行：面未装配或未到达——不补 0） */
interface RecycleCloseTiming {
  closeReportMs?: number
  applyMs?: number
  closeRoomMs?: number
}
const msOf = (ms: number | undefined): string => (ms === undefined ? '-' : String(Math.round(ms)))
/** 单行化（「恰一行」——reason 带换行会拆散机器可读行） */
const oneLine = (text: string): string => text.replace(/[\r\n]+/g, ' ')
/** 分段耗时行（E2 只观测；字段机器可读）：`-`＝该步未执行；失败行尾带 reason（ok 与回收结果同源） */
function recycleTimingLine(ticket: TicketId, attempt: number, timing: RecycleCloseTiming, failure: string | undefined): string {
  return `[recycle] ticket=${ticket} attempt=${String(attempt)} closeReportMs=${msOf(timing.closeReportMs)}` +
    ` applyMs=${msOf(timing.applyMs)} closeRoomMs=${msOf(timing.closeRoomMs)}` +
    ` ok=${failure === undefined ? 'true' : 'false'}${failure === undefined ? '' : ` reason=${oneLine(failure)}`}`
}

/**
 * 观测行出口（只观测）：日志出口自身异常不得改变回收行为（吞掉不上抛、不进 errors）；未注入 log＝零输出。
 */
function observeRecycle(host: Pick<WorkRecycleHost, 'log'>, line: string): void {
  if (host.log === undefined) return
  try {
    host.log(line)
  } catch {
    // 只观测出口故障：回收结果／errors／actionResults 不受影响
  }
}

/**
 * 相位 6 回收（原 engine 内联体逐字保持）：已交付为终态、无平台迁移——释放泳道
 * ＋关单吊销凭证（17-§7）＋CLOSE 留痕＋房间归档（幂等，失败不阻回收）。
 * 工位＝**原位**归档（DEV-28/docs/43-§五）：tickets/<单号>/att<N> 证据不动（台账
 * report_ref/summary_ref 引用不断链）、员工家永不删。
 */
export async function runRecycleTransitions(
  host: WorkRecycleHost,
  queue: readonly RecycleAction[],
): Promise<number> {
  let recycled = 0
  for (const action of queue) {
    try {
      // ARCH-02 I6：只读态在释放泳道/吊销 wkey/落 CLOSE 前即拦截（零副作用）
      host.assertWritable?.('work:recycle-close')
      const fresh = await host.platform.issues.get(action.ticket)
      const attemptNo = host.attemptOf(action.ticket)
      // —— 验收口径门（task-39；提案 task-38）：功能类 CLOSE 前需 pass/waived+证据 ——
      //   enforce 缺结论=HOLD（不释放/不吊销/不 CLOSE；下一拍继续评估），observe/legacy 告警放行。
      const acceptanceGate = host.acceptanceOf?.(fresh)
      if (acceptanceGate !== undefined && !acceptanceGate.allow) {
        const detail = acceptanceGate.note ?? 'ACCEPTANCE_HOLD（功能类缺验收结论，task-39）'
        host.errors.push(`回收 HOLD ${action.ticket}：${detail}`)
        host.actionResults.push({ ticket: action.ticket, actionType: action.type, ok: false, detail })
        // task-203：去重键＝单＋闸类别（kind）。同类跨拍只发一次（不刷屏）；类别变化（缺结论→独立性等）
        // 再发一次——HOLD 原因在台账可审计（note 即闸 note，`independence=` 落账）。旧键只按单去重，
        // 「缺结论 HOLD 已发→录入自批」序列下独立性 HOLD 无痕（docs/quality/acceptance.md §8 差距 6）。
        const holdKey = `${action.ticket}|acceptance-close-hold|${acceptanceGate.kind}`
        if (!host.acceptanceWarned?.has(holdKey)) {
          host.acceptanceWarned?.add(holdKey)
          host.emit('ESCALATE', fresh, attemptNo, { note: detail })
        }
        continue
      }
      if (acceptanceGate?.note !== undefined) host.emit('ESCALATE', fresh, attemptNo, { note: acceptanceGate.note })
      const lane = fresh.lane ?? host.defaultLane
      host.releaseLane(action.ticket, lane)
      const wkeyRevoked = host.revokeCredential(action.ticket)
      const attempt = attemptNo
      // E2 只观测（只计时不改三步执行序）：closeReport（R4–R8）→ applyWorkTransition（含 emit CLOSE 同步落账＝R9）
      //   → closeRoom（R10）；单 CLOSE 结束（成败皆然）恰出一行 `[recycle]`——某步抛出仍回填该步已耗时，`-`＝该步未执行。
      const timing: RecycleCloseTiming = {}
      let failure: string | undefined
      try {
        // FIX-05①：CLOSE 前完备性报告（shadow 只读观测；缺件逐族点名，不伪造不吞——失败只明报，不阻断）
        if (host.closeReport !== undefined) {
          const reportStartedAt = performance.now()
          try {
            const outcome = host.closeReport({ ticket: action.ticket, carrier: fresh, attempt })
            if (!outcome.ok) host.errors.push(`CLOSE 完备性报告失败 ${action.ticket}：${outcome.reason}`)
          } catch (err) {
            host.errors.push(`CLOSE 完备性报告失败 ${action.ticket}：${err instanceof Error ? err.message : String(err)}`)
          } finally {
            timing.closeReportMs = performance.now() - reportStartedAt
          }
        }
        const applyStartedAt = performance.now()
        try {
          await applyWorkTransition(host, {
            ticket: action.ticket,
            attempt,
            carrier: fresh,
            event: {
              name: 'CLOSE',
              extra: {
                note: `交付回收：泳道释放、工位原位归档=.AIWS 家保留（docs/43-§五；会话归档归后续刀）${wkeyRevoked ? '；wkey=关单吊销（17-§7）' : ''}`,
              },
            },
          })
        } finally {
          timing.applyMs = performance.now() - applyStartedAt
        }
        if (host.closeRoom !== undefined) {
          const roomStartedAt = performance.now()
          try {
            await host.closeRoom(action.ticket, fresh, attempt)
          } finally {
            timing.closeRoomMs = performance.now() - roomStartedAt
          }
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err)
        throw err // 既有错误面不变：外层 catch 明报「recycle 失败 …」
      } finally {
        observeRecycle(host, recycleTimingLine(action.ticket, attempt, timing, failure))
      }
      recycled += 1
      host.onMutation()
      host.actionResults.push({ ticket: action.ticket, actionType: action.type, ok: true, detail: `lane=${lane} 释放` })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      host.errors.push(`recycle 失败 ${action.ticket}：${msg}`)
      host.actionResults.push({ ticket: action.ticket, actionType: action.type, ok: false, detail: msg })
    }
  }
  return recycled
}
