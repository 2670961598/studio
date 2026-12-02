/**
 * merge/push-gate —— R7 合并跑 push 前人工验收位（ARCH-02 制作人裁决 R7）
 *
 * 规格依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md 制作人裁决 R7 / §2 I2,I3
 *   - 合并跑在 git push 之前必须经过人工验收位：
 *       1. 存在具名独立验收人（≠交付者、非匿名/系统）的 `APPROVE`（`ACCEPTANCE;status=pass`）+ 非空证据 → 放行；
 *       2. 显式跳过（`explicitSkip` 或 `ACCEPTANCE;status=waived`）仅允许位于**可配置具名白名单**
 *          （`pushAcceptance.skipWhitelist` 或 env `STUDIO_MERGE_ACCEPTANCE_SKIP_WHITELIST`，**缺省空=拒绝**）
 *          且须携带非空理由 → 写 `ESCALATE` 审计事件（`R7_ACCEPTANCE_SKIP_AUDIT;...`）后放行；
 *       3. 否则在 `deps.git.push` 前拦截（push=0、不迁已交付、不落 MERGE，落 `R7_PUSH_BLOCKED` 审计）；
 *       4. `deps.git.push` 失败时严禁迁已交付、严禁落 MERGE（落 `MERGE_PUSH_FAILED` 审计）。
 *
 * 纪律：不新增事件词（审计复用既有 ESCALATE）；不改契约包。
 * 身份判定（匿名/系统主体词表、同一人归并）不在本件——`acceptance/identity.ts` 唯一实现，
 * CLOSE 验收闸（task-202 D0）与本闸共用；本闸语义不变。
 */
import path from 'node:path'
import type { EventRecord, IssueRecord, ResultStats, TicketId } from '@studio-next/contract'
import { flowAnchors } from '@studio-next/core'
import type { Ledger } from '@studio-next/store'
import { acceptanceDecisionOf } from '../acceptance/index.ts'
import {
  isNamedHumanActor,
  isSamePersonActor,
  judgeVerifierIndependence,
  type PersonIdentityRef,
} from '../acceptance/identity.ts'
import { recordMergeShadow } from '../accept-release/shadow.ts'
import { writeThroughHarvestUsage } from '../cost-guard/harvest.ts'
import { removeInstructions } from '../instructions-store.ts'
import type { Inflight } from '../tick/types.ts'
import { MERGE_RECEIPT_FILENAME } from './merge-brief.ts'
import { noteSafe } from './merge-fallback.ts'
import type { MergeRunHost } from './merge-run.ts'

/** R7 显式跳过白名单环境变量（逗号/分号分隔具名主体；缺省空=一律拒绝） */
export const MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV = 'STUDIO_MERGE_ACCEPTANCE_SKIP_WHITELIST'

// 身份归一/同一人/匿名判定原在 R7 内联——task-202 D0 抽至 acceptance/identity.ts（语义逐字不变），
// CLOSE 验收闸共用同一判定；本件保留原导出面（既有引用零改）。
export { isSamePersonActor, type PersonIdentityRef }

export interface MergeExplicitSkipRequest {
  readonly actor: string
  readonly reason: string
  readonly auditRef?: string
}

export interface MergePushAcceptanceConfig {
  /** 可配置具名跳过白名单（省略则读 env STUDIO_MERGE_ACCEPTANCE_SKIP_WHITELIST；缺省空=拒绝） */
  readonly skipWhitelist?: readonly string[]
  /** 显式跳过请求（须 actor ∈ skipWhitelist 且 reason 非空，跳过留审计） */
  readonly explicitSkip?: MergeExplicitSkipRequest
}

export type MergePushGateVerdict =
  | { readonly allow: true; readonly kind: 'human-accepted'; readonly by: string; readonly eventId: string; readonly evidence: string }
  | { readonly allow: true; readonly kind: 'explicit-skip'; readonly by: string; readonly reason: string; readonly auditRef: string }
  | {
      readonly allow: false
      readonly code:
        | 'r7-human-acceptance-required'
        | 'r7-verifier-equals-deliverer'
        | 'r7-anonymous-verifier'
        | 'r7-skip-actor-not-whitelisted'
        | 'r7-skip-reason-required'
      readonly detail: string
    }

/** 解析具名白名单（剔除空白与匿名/系统占位；缺省空=拒绝全部跳过） */
export function parseMergeSkipWhitelist(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return []
  const out = new Set<string>()
  for (const part of raw.split(/[,;]/)) {
    const trimmed = part.trim()
    if (isNamedHumanActor(trimmed)) out.add(trimmed)
  }
  return [...out]
}

export function effectiveSkipWhitelist(
  config?: MergePushAcceptanceConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  if (config?.skipWhitelist !== undefined) {
    return [...new Set(config.skipWhitelist.map((s) => s.trim()).filter((s) => isNamedHumanActor(s)))]
  }
  return parseMergeSkipWhitelist(env[MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV])
}

/**
 * R7 push 前人工验收位判定（纯读取，不产生副作用）：
 *   1. 台账已有具名独立验收人的 `pass` + 证据 → 放行；
 *   2. 否则若存在显式跳过（`config.explicitSkip` 或台账 `waived`）→ 严格校具名白名单（缺省空=拒）+ 非空理由；
 *   3. 否则拦截（`r7-human-acceptance-required`）。
 */
export function evaluateMergePushGate(input: {
  readonly ledger: Pick<Ledger, 'queryEvents'>
  readonly ticket: TicketId
  readonly deliverer: string
  readonly people?: readonly PersonIdentityRef[] | undefined
  readonly config?: MergePushAcceptanceConfig | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}): MergePushGateVerdict {
  const events = input.ledger.queryEvents({ issue: input.ticket })
  const decision = acceptanceDecisionOf(events)

  if (decision?.status === 'pass') {
    // 验收人独立性（匿名→同一人）＝acceptance/identity.ts 唯一实现，CLOSE 闸同一函数（D0）
    const independence = judgeVerifierIndependence({ by: decision.by, deliverers: [input.deliverer], people: input.people })
    if (!independence.ok && independence.code === 'anonymous-verifier') {
      return { allow: false, code: 'r7-anonymous-verifier', detail: `验收人 ${independence.by || 'empty'} 为匿名或系统主体，拒绝放行 push（R7）` }
    }
    if (!independence.ok) {
      return {
        allow: false,
        code: 'r7-verifier-equals-deliverer',
        detail: `验收人 ${independence.by} 与交付者 ${independence.deliverer} 为同一人（含 login/别名归并），验者不得等于交付者（R7）`,
      }
    }
    const by = independence.by
    if (decision.evidence.trim() === '') {
      return { allow: false, code: 'r7-human-acceptance-required', detail: '人工验收缺少非空证据，拒绝放行 push（R7）' }
    }
    return { allow: true, kind: 'human-accepted', by, eventId: decision.eventId, evidence: decision.evidence }
  }

  const hasExplicitSkip = input.config?.explicitSkip !== undefined || decision?.status === 'waived'
  if (hasExplicitSkip) {
    const actor = (input.config?.explicitSkip?.actor ?? decision?.by ?? '').trim()
    const reason = (input.config?.explicitSkip?.reason ?? decision?.evidence ?? '').trim()
    const auditRef = (input.config?.explicitSkip?.auditRef ?? decision?.eventId ?? `skip-${input.ticket}`).trim()
    const whitelist = effectiveSkipWhitelist(input.config, input.env)
    if (!isNamedHumanActor(actor) || !whitelist.includes(actor)) {
      return {
        allow: false,
        code: 'r7-skip-actor-not-whitelisted',
        detail: `主体 ${actor || 'empty'} 不在 R7 显式跳过具名白名单（当前白名单=[${whitelist.join(',')}]，缺省空=拒绝）`,
      }
    }
    if (reason === '') {
      return { allow: false, code: 'r7-skip-reason-required', detail: `主体 ${actor} 显式跳过人工验收必须填写非空理由（R7）` }
    }
    return { allow: true, kind: 'explicit-skip', by: actor, reason, auditRef }
  }

  const currentStatus = decision === undefined ? 'missing' : decision.status
  return {
    allow: false,
    code: 'r7-human-acceptance-required',
    detail: `合并跑 push 前缺少有效人工验收（当前状态=${currentStatus}；须由独立具名验收人落 ACCEPTANCE;status=pass 或经具名白名单显式跳过）`,
  }
}

export interface MergeDeliveryInput {
  readonly host: MergeRunHost
  readonly entry: Inflight
  readonly fresh: IssueRecord
  readonly gate: { readonly mergeSha?: string | undefined; readonly note: string }
  readonly stats: ResultStats
  readonly harvestCost: { readonly usd: number; readonly noteSuffix: string }
  readonly budgetNote: string
  readonly endedAt: number
  readonly execSid: string | undefined
  readonly mergeRunAnchor: string
  readonly tickEvents: EventRecord[]
  readonly errors: string[]
}

/**
 * 合并跑四要件全绿后的收口执行体（整合 I6 只读阻断 + R7 push 前人工验收位 + push 失败不宣告已交付）：
 *   1. I6 只读闸（写态不可写 → 零 GATE_PASS / 零 push / 零迁移 / 零 MERGE，保留在途供对账恢复）；
 *   2. 落 GATE_PASS；
 *   3. R7 push 前人工验收位（未通过 → 落 R7_PUSH_BLOCKED 审计，零 push / 零迁移 / 零 MERGE）；
 *   4. 具名白名单显式跳过 → 先落 R7_ACCEPTANCE_SKIP_AUDIT 审计事件；
 *   5. I6 push 前二次闸 → 执行 git push；
 *   6. push 失败 → 落 MERGE_PUSH_FAILED 审计，严禁迁已交付与落 MERGE；
 *   7. push 成功 → 迁已交付 + syncMirror + usage + done + MERGE。
 */
export async function completeMergeDelivery(input: MergeDeliveryInput): Promise<'completed' | 'failed'> {
  const { host, entry, fresh, gate, stats, harvestCost, budgetNote, endedAt, execSid, mergeRunAnchor, tickEvents, errors } = input
  const ticket = entry.ticket
  const ctx = entry.mergeRun!
  const deps = ctx.deps

  // 1) I6：只读态阻断一切「已发生」写入（零 GATE_PASS / 零 push / 零迁移 / 零 MERGE）
  host.writeMode?.assertWritable('merge:closeout-pass')

  // 2) 四要件齐：先落 GATE_PASS（与 ACCEPTED/RELEASED 严格分离）
  const gatePassEvent = host.makeEvent('GATE_PASS', fresh, entry.attempt, tickEvents, {
    tokens: stats.tokens,
    cost_usd: harvestCost.usd,
    ...(stats.duration !== undefined ? { duration_ms: stats.duration } : {}),
    note: `合并跑四要件齐（终态/非空/回执${MERGE_RECEIPT_FILENAME}/闸门exit0）；${mergeRunAnchor};gate=${noteSafe(gate.note)};receipt=${ctx.receiptPath}${budgetNote}${harvestCost.noteSuffix}`,
  })

  // 3) R7：push 前人工验收位拦截（显式跳过仅允许具名白名单且必留审计；同一人判定含 personId/login/别名）
  const verdict = evaluateMergePushGate({
    ledger: host.ledger,
    ticket,
    deliverer: entry.personId,
    people: host.people(),
    config: deps.pushAcceptance,
  })
  if (!verdict.allow) {
    recordMergeShadow({
      ...(host.config.acceptReleaseShadowMode !== undefined ? { mode: host.config.acceptReleaseShadowMode } : {}),
      ledger: host.ledger,
      company: host.config.company,
      ticket,
      attempt: entry.attempt,
      workRecordId: entry.workRecordId,
      deliverer: entry.personId,
      workspace: entry.workspace,
      briefPath: entry.briefPath,
      receiptPath: ctx.receiptPath,
      targetBranch: ctx.targetBranch,
      ...(gate.mergeSha !== undefined ? { mergeSha: gate.mergeSha } : {}),
      gateNote: gate.note,
      gateEventId: gatePassEvent.id,
      stage: 'GATE_PASS',
      at: endedAt,
      onError: (message) => errors.push(message),
    })
    host.ledger.endWorkRecord(entry.workRecordId, {
      ended_at: endedAt,
      status: 'failed',
      cost_usd: harvestCost.usd,
      tokens: stats.tokens,
      ...(stats.model !== undefined ? { model: stats.model } : {}),
      report_ref: ctx.receiptPath,
      ...(execSid !== undefined ? { executor_session_id: execSid } : {}),
    })
    host.makeEvent('ESCALATE', fresh, entry.attempt, tickEvents, {
      note: `R7_PUSH_BLOCKED;code=${verdict.code};ticket=${ticket};sha=${gate.mergeSha ?? '?'};${mergeRunAnchor};detail=${noteSafe(verdict.detail)}`,
    })
    errors.push(`合并跑 push 被 R7 人工验收位拦截 ${ticket}：${verdict.code}（${verdict.detail}）`)
    host.inflight.delete(ticket)
    host.mergeLease.release(ctx.leaseKey, ticket, ctx.leaseEpoch)
    if (entry.instructionsPath !== undefined) removeInstructions(entry.instructionsPath)
    return 'failed'
  }

  let r7Note: string
  if (verdict.kind === 'explicit-skip') {
    host.makeEvent('ESCALATE', fresh, entry.attempt, tickEvents, {
      note: `R7_ACCEPTANCE_SKIP_AUDIT;ticket=${ticket};by=${noteSafe(verdict.by)};reason=${noteSafe(verdict.reason)};sha=${gate.mergeSha ?? '?'};auditRef=${noteSafe(verdict.auditRef)};${mergeRunAnchor}`,
    })
    r7Note = `;r7=explicit-skip(by=${noteSafe(verdict.by)};auditRef=${noteSafe(verdict.auditRef)})`
  } else {
    r7Note = `;r7=accepted(by=${noteSafe(verdict.by)};event=${verdict.eventId})`
  }

  // 4) I6 二次守卫 git push（防只读切换窗口产生未对账 push；throw/reject 同样收口清理并落 MERGE_PUSH_FAILED）
  host.writeMode?.assertWritable('merge:git-push')
  let push: { readonly ok: boolean; readonly note: string }
  try {
    push = await deps.git.push(path.join(entry.workspace, deps.repoRelPath ?? 'repo'), ctx.targetBranch)
  } catch (err) {
    push = { ok: false, note: `git push 抛出异常：${err instanceof Error ? err.message : String(err)}` }
  }

  // 5) R7：push 失败不得宣告已交付（零平台迁移、零 MERGE）
  if (!push.ok) {
    recordMergeShadow({
      ...(host.config.acceptReleaseShadowMode !== undefined ? { mode: host.config.acceptReleaseShadowMode } : {}),
      ledger: host.ledger,
      company: host.config.company,
      ticket,
      attempt: entry.attempt,
      workRecordId: entry.workRecordId,
      deliverer: entry.personId,
      workspace: entry.workspace,
      briefPath: entry.briefPath,
      receiptPath: ctx.receiptPath,
      targetBranch: ctx.targetBranch,
      ...(gate.mergeSha !== undefined ? { mergeSha: gate.mergeSha } : {}),
      gateNote: gate.note,
      gateEventId: gatePassEvent.id,
      stage: 'GATE_PASS',
      ...(verdict.kind === 'human-accepted' ? { acceptance: { by: verdict.by, eventId: verdict.eventId, evidence: verdict.evidence } } : {}),
      ...(verdict.kind === 'explicit-skip' ? { explicitSkip: { by: verdict.by, reason: verdict.reason, auditRef: verdict.auditRef } } : {}),
      release: { pushOk: false, pushNote: push.note },
      at: endedAt,
      onError: (message) => errors.push(message),
    })
    host.ledger.endWorkRecord(entry.workRecordId, {
      ended_at: endedAt,
      status: 'failed',
      cost_usd: harvestCost.usd,
      tokens: stats.tokens,
      ...(stats.model !== undefined ? { model: stats.model } : {}),
      report_ref: ctx.receiptPath,
      ...(execSid !== undefined ? { executor_session_id: execSid } : {}),
    })
    host.makeEvent('ESCALATE', fresh, entry.attempt, tickEvents, {
      note: `MERGE_PUSH_FAILED;ticket=${ticket};branch=${ctx.targetBranch};sha=${gate.mergeSha ?? '?'};${mergeRunAnchor}${r7Note};detail=${noteSafe(push.note)}——push 失败不得宣告已交付（R7）`,
    })
    errors.push(`合并跑 push 失败（未宣告已交付）${ticket}：${push.note}`)
    host.inflight.delete(ticket)
    host.mergeLease.release(ctx.leaseKey, ticket, ctx.leaseEpoch)
    if (entry.instructionsPath !== undefined) removeInstructions(entry.instructionsPath)
    return 'failed'
  }

  // 6) push 成功 → 迁已交付 + 落 MERGE
  const flow = host.flowOf(fresh)
  const toState = flow !== undefined ? flowAnchors(flow).delivered : '已交付'
  const transitioned = await host.platform.issues.transition(ticket, toState)
  host.syncMirror(transitioned)
  const usageNote = writeThroughHarvestUsage({
    ledger: host.ledger,
    company: host.config.company,
    personId: entry.personId,
    workRecordId: entry.workRecordId,
    model: stats.model,
    tokens: stats.tokens,
    endedAt,
    makeId: host.makeId,
    onError: (message) => errors.push(message),
  })
  host.ledger.endWorkRecord(entry.workRecordId, {
    ended_at: endedAt,
    status: 'done',
    cost_usd: harvestCost.usd,
    tokens: stats.tokens,
    ...(stats.model !== undefined ? { model: stats.model } : {}),
    report_ref: ctx.receiptPath,
    ...(execSid !== undefined ? { executor_session_id: execSid } : {}),
  })
  const mergeEvent = host.makeEvent('MERGE', transitioned, entry.attempt, tickEvents, {
    tokens: stats.tokens,
    cost_usd: harvestCost.usd,
    ...(stats.duration !== undefined ? { duration_ms: stats.duration } : {}),
    note: `→${toState}（v0.5 真单刀：sha=${gate.mergeSha ?? '?'};gate=exit0【${noteSafe(gate.note)}】;resume=${ctx.executorSessionId}@${entry.executor}（唤起原会话自合并，causation=${ctx.causationId}）;push=ok（${noteSafe(push.note)}）${r7Note}${usageNote}）`,
  })
  // ARCH-02 S6 改案：push 成功 → 落 RELEASED 影子记录至 daemon_kv（全链外键齐，零写 records 表）
  recordMergeShadow({
    ...(host.config.acceptReleaseShadowMode !== undefined ? { mode: host.config.acceptReleaseShadowMode } : {}),
    ledger: host.ledger,
    company: host.config.company,
    ticket,
    attempt: entry.attempt,
    workRecordId: entry.workRecordId,
    deliverer: entry.personId,
    workspace: entry.workspace,
    briefPath: entry.briefPath,
    receiptPath: ctx.receiptPath,
    targetBranch: ctx.targetBranch,
    ...(gate.mergeSha !== undefined ? { mergeSha: gate.mergeSha } : {}),
    gateNote: gate.note,
    gateEventId: gatePassEvent.id,
    stage: 'RELEASED',
    ...(verdict.kind === 'human-accepted' ? { acceptance: { by: verdict.by, eventId: verdict.eventId, evidence: verdict.evidence } } : {}),
    ...(verdict.kind === 'explicit-skip' ? { explicitSkip: { by: verdict.by, reason: verdict.reason, auditRef: verdict.auditRef } } : {}),
    release: { mergeEventId: mergeEvent.id, pushOk: true, pushNote: push.note },
    at: endedAt,
    onError: (message) => errors.push(message),
  })
  host.inflight.delete(ticket)
  host.mergeLease.release(ctx.leaseKey, ticket, ctx.leaseEpoch)
  if (entry.instructionsPath !== undefined) removeInstructions(entry.instructionsPath)
  return 'completed'
}
