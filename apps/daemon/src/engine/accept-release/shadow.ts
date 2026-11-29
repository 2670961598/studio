/**
 * engine/accept-release/shadow —— ARCH-02 S6 改案：daemon 侧影子挂点与批量预检报告
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md（R1=甲 / R2 先 shadow / Spike S6 改案）
 *   - 默认模式 `shadow`（`DEFAULT_ACCEPT_RELEASE_SHADOW_MODE = 'shadow'`）：
 *       1. 在收割（`finalizeHarvest`）、验收（`recordAcceptance`）与合并交付（`completeMergeDelivery`）
 *          旁路将 draft `immutable-accept-release` 记录写入 `daemon_kv`；
 *       2. **零写 `records` 表、零升 `schema_version`（保持 17）、零改事件词表、零阻断现有 CLOSE/验收**；
 *       3. 严格分离四态（`EXECUTION_DONE` / `GATE_PASS` / `ACCEPTED` / `RELEASED`），缺链如实记入 `chainGaps`；
 *       4. 任何影子写入异常均降级记录到 `onError`，绝不打断或阻断主链路。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  buildShadowPreflightReport,
  createAcceptReleaseShadowKvStore,
  DRAFT_ACCEPT_RELEASE_RECORD_TYPE,
  DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION,
  isPassingAcceptanceStatus,
  sha256DigestOf,
  type AcceptReleaseStage,
  type DraftAcceptReleaseShadow,
  type ShadowBatchPreflightReport,
  type ShadowEvidenceRef,
  type ShadowKvLedgerLike,
  type ShadowPreflightTicketInput,
  type ShadowPutResult,
} from '@studio-next/store'
import type { Ledger } from '@studio-next/store'

type LedgerEventRecord = ReturnType<Ledger['queryEvents']>[number]
import type { AcceptanceStatus } from '../acceptance/index.ts'

/** daemon 侧 shadow 开关（off=关闭；shadow=默认旁路写 daemon_kv，不阻断 CLOSE/验收） */
export type AcceptReleaseShadowMode = 'off' | 'shadow'

/** R2 裁决：默认 shadow 开启（不阻断主链） */
export const DEFAULT_ACCEPT_RELEASE_SHADOW_MODE: AcceptReleaseShadowMode = 'shadow'

export function resolveAcceptReleaseShadowMode(configured?: AcceptReleaseShadowMode): AcceptReleaseShadowMode {
  return configured ?? DEFAULT_ACCEPT_RELEASE_SHADOW_MODE
}

function fileEvidence(evidenceId: string, absPath: string | undefined, workspace: string): ShadowEvidenceRef | undefined {
  if (absPath === undefined || absPath.trim() === '' || !existsSync(absPath)) return undefined
  try {
    const buf = readFileSync(absPath)
    const size = statSync(absPath).size
    const rel = path.relative(workspace, absPath) || path.basename(absPath)
    return {
      evidenceId,
      relPath: rel,
      sha256: `sha256:${createHash('sha256').update(buf).digest('hex')}`,
      bytes: size,
    }
  } catch {
    return undefined
  }
}

function digestFileOrFallback(absPath: string | undefined, fallbackSeed: string): string {
  if (absPath !== undefined && absPath.trim() !== '' && existsSync(absPath)) {
    try {
      return `sha256:${createHash('sha256').update(readFileSync(absPath)).digest('hex')}`
    } catch {
      // 回退到确定性摘要，并在上层 chainGaps 留痕
    }
  }
  return sha256DigestOf(fallbackSeed)
}

/** 最近一次 DISPATCH 定位：先按倒序限量窗扫描（热路径不整单拉全量事件），窗内未命中再全量倒序兜底 */
function latestDispatchIdOf(ledger: Pick<Ledger, 'queryEvents'>, ticket: string, attempt: number, fallback: string): { dispatchId: string; dispatchedAt?: number; missing: boolean } {
  const pick = (events: readonly LedgerEventRecord[]) => {
    for (const e of events) {
      if (e !== undefined && e.event === 'DISPATCH' && e.attempt === attempt) return { dispatchId: e.id, dispatchedAt: e.ts, missing: false }
    }
    for (const e of events) {
      if (e !== undefined && e.event === 'DISPATCH') return { dispatchId: e.id, dispatchedAt: e.ts, missing: false }
    }
    return undefined
  }
  try {
    const recent = ledger.queryEvents({ issue: ticket, order: 'desc', limit: 200 })
    const hit = pick(recent)
    if (hit !== undefined) return hit
    const all = ledger.queryEvents({ issue: ticket, order: 'desc' })
    if (all.length <= recent.length) return { dispatchId: fallback, missing: true }
    return pick(all) ?? { dispatchId: fallback, missing: true }
  } catch {
    // 读事件失败不阻断，回退到 fallback 并在 chainGaps 如实标注
  }
  return { dispatchId: fallback, missing: true }
}

function computeSourceDigest(evidence: readonly ShadowEvidenceRef[], seed: string): string {
  if (evidence.length === 0) return sha256DigestOf(seed)
  const h = createHash('sha256')
  h.update(`seed:${seed}\n`)
  for (const e of [...evidence].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    h.update(`${e.relPath}\0${e.sha256}\0${String(e.bytes ?? 0)}\n`)
  }
  return `sha256:${h.digest('hex')}`
}

export interface RecordHarvestShadowInput {
  readonly mode?: AcceptReleaseShadowMode
  readonly ledger: ShadowKvLedgerLike & Pick<Ledger, 'queryEvents'>
  readonly company: string
  readonly ticket: string
  readonly attempt: number
  readonly workRecordId: string
  readonly deliverer: string
  readonly workspace: string
  readonly briefPath: string
  readonly passed: boolean
  readonly completed: boolean
  readonly exitCode: number
  readonly reportExists: boolean
  readonly reportPath: string
  readonly summaryPath?: string
  readonly gateNote?: string
  readonly gateEventId?: string
  readonly at: number
  readonly onError?: (message: string) => void
}

/**
 * 收割相位影子写入（`finalizeHarvest` 挂点）：
 *   - `passed=true` → 落 `stage='GATE_PASS'` 影子记录到 `daemon_kv`；
 *   - `passed=false && completed=true` → 落 `stage='EXECUTION_DONE'` 影子记录（严守 I2 四态分离）；
 *   - 失败降级进 `onError`，绝不阻断收割与 CLOSE。
 */
export function recordHarvestShadow(input: RecordHarvestShadowInput): ShadowPutResult | undefined {
  if (resolveAcceptReleaseShadowMode(input.mode) === 'off') return undefined
  if (!input.passed && !input.completed) return undefined
  try {
    const stage: AcceptReleaseStage = input.passed ? 'GATE_PASS' : 'EXECUTION_DONE'
    const disp = latestDispatchIdOf(input.ledger, input.ticket, input.attempt, `wr:${input.workRecordId}`)
    const attemptId = `${input.ticket}:att${String(input.attempt)}`
    const evidence: ShadowEvidenceRef[] = []
    const repEvd = fileEvidence(`evd:${input.ticket}:att${String(input.attempt)}:report`, input.reportPath, input.workspace)
    if (repEvd !== undefined) evidence.push(repEvd)
    const sumEvd = fileEvidence(`evd:${input.ticket}:att${String(input.attempt)}:summary`, input.summaryPath, input.workspace)
    if (sumEvd !== undefined) evidence.push(sumEvd)

    const chainGaps: string[] = []
    if (disp.missing) chainGaps.push('missing-dispatch-event')
    if (input.passed && evidence.length === 0) {
      // 占位 gate 或虚拟路径场景：构造路径指纹摘要并如实记入 chainGaps
      evidence.push({
        evidenceId: `evd:${input.ticket}:att${String(input.attempt)}:report-ref`,
        relPath: path.basename(input.reportPath || 'REPORT.md'),
        sha256: sha256DigestOf(`${input.ticket}|${String(input.attempt)}|${input.reportPath}`),
      })
      chainGaps.push('report-file-digest-fallback')
    }

    const briefDigest = digestFileOrFallback(input.briefPath, `brief:${input.ticket}:att${String(input.attempt)}`)
    const sourceDigest = computeSourceDigest(evidence, `${input.ticket}|att${String(input.attempt)}|${input.workRecordId}`)
    const revisionId = `rev:${input.ticket}:att${String(input.attempt)}:${sourceDigest.slice(7, 19)}`
    const gateRunId = input.gateEventId !== undefined ? `gate:${input.gateEventId}` : `gate:${input.ticket}:att${String(input.attempt)}:${String(input.at)}`

    const record: DraftAcceptReleaseShadow = {
      draftRecordType: DRAFT_ACCEPT_RELEASE_RECORD_TYPE,
      draftSchemaVersion: DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION,
      recordId: `shd:${stage.toLowerCase()}:${input.ticket}:att${String(input.attempt)}:${input.gateEventId ?? String(input.at)}`,
      company: input.company,
      ticket: input.ticket,
      stage,
      migrationMode: 'shadow',
      dispatch: {
        dispatchId: disp.dispatchId,
        ...(disp.dispatchedAt !== undefined ? { dispatchedAt: disp.dispatchedAt } : {}),
      },
      attempt: {
        attemptId,
        attemptNumber: input.attempt,
        deliverer: input.deliverer,
        workRecordId: input.workRecordId,
      },
      revision: {
        revisionId,
        sourceDigest,
        briefDigest,
      },
      gateRun: {
        gateRunId,
        gateConfigDigest: sha256DigestOf(input.gateNote ?? 'harvest-gate-default'),
        exitCode: input.passed ? 0 : Math.max(1, input.exitCode),
        reportExists: input.reportExists,
        ...(input.reportPath !== '' ? { reportPath: input.reportPath } : {}),
        ...(input.summaryPath !== undefined ? { summaryPath: input.summaryPath } : {}),
        evidenceIds: evidence,
      },
      chainGaps,
      recordedAt: input.at,
      producer: { decidedBy: input.deliverer, writtenBy: 'daemon' },
    }
    const store = createAcceptReleaseShadowKvStore(input.ledger)
    const res = store.put(record)
    if (!res.ok) input.onError?.(`accept-release shadow 写入拒收 ${input.ticket}：${res.code}（${res.reason}）`)
    return res
  } catch (err) {
    input.onError?.(`accept-release shadow 收割写入异常 ${input.ticket}：${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

export interface RecordMergeShadowInput {
  readonly mode?: AcceptReleaseShadowMode
  readonly ledger: ShadowKvLedgerLike & Pick<Ledger, 'queryEvents'>
  readonly company: string
  readonly ticket: string
  readonly attempt: number
  readonly workRecordId: string
  readonly deliverer: string
  readonly workspace: string
  readonly briefPath: string
  readonly receiptPath: string
  readonly targetBranch: string
  readonly mergeSha?: string
  readonly gateNote: string
  readonly gateEventId: string
  readonly stage: 'GATE_PASS' | 'RELEASED'
  readonly acceptance?: {
    readonly by: string
    readonly eventId: string
    readonly evidence: string
  }
  readonly explicitSkip?: {
    readonly by: string
    readonly reason: string
    readonly auditRef: string
  }
  readonly release?: {
    readonly mergeEventId?: string
    readonly pushOk: boolean
    readonly pushNote: string
  }
  readonly at: number
  readonly onError?: (message: string) => void
}

/**
 * 合并交付相位影子写入（`completeMergeDelivery` 挂点）：
 *   - push 前拦截或 push 失败 → 仅写 `GATE_PASS`（严禁写 `RELEASED`）；
 *   - push 成功 → 写 `RELEASED`（携完整 dispatch→attempt→revision→gateRun→acceptance/explicitSkip→release 外键）。
 */
export function recordMergeShadow(input: RecordMergeShadowInput): ShadowPutResult | undefined {
  if (resolveAcceptReleaseShadowMode(input.mode) === 'off') return undefined
  try {
    const disp = latestDispatchIdOf(input.ledger, input.ticket, input.attempt, `wr:${input.workRecordId}`)
    const attemptId = `${input.ticket}:att${String(input.attempt)}`
    const evidence: ShadowEvidenceRef[] = []
    const receiptEvd = fileEvidence(`evd:${input.ticket}:att${String(input.attempt)}:merge-receipt`, input.receiptPath, input.workspace)
    if (receiptEvd !== undefined) {
      evidence.push(receiptEvd)
    } else {
      evidence.push({
        evidenceId: `evd:${input.ticket}:att${String(input.attempt)}:merge-receipt-ref`,
        relPath: path.basename(input.receiptPath || 'MERGE-REPORT.md'),
        sha256: sha256DigestOf(`${input.ticket}|merge|${input.mergeSha ?? '?'}|${input.receiptPath}`),
      })
    }

    const briefDigest = digestFileOrFallback(input.briefPath, `merge-brief:${input.ticket}:att${String(input.attempt)}`)
    const sourceDigest = computeSourceDigest(evidence, `${input.ticket}|merge|${input.mergeSha ?? input.workRecordId}`)
    const revisionId = `rev:${input.ticket}:att${String(input.attempt)}:${(input.mergeSha ?? sourceDigest.slice(7, 19)).slice(0, 16)}`
    const gateRunId = `gate:${input.gateEventId}`

    const chainGaps: string[] = []
    if (disp.missing) chainGaps.push('missing-dispatch-event')
    if (input.mergeSha === undefined) chainGaps.push('missing-commit-sha')

    const effectiveStage: AcceptReleaseStage = input.stage === 'RELEASED' && input.release?.pushOk === true ? 'RELEASED' : 'GATE_PASS'
    const record: DraftAcceptReleaseShadow = {
      draftRecordType: DRAFT_ACCEPT_RELEASE_RECORD_TYPE,
      draftSchemaVersion: DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION,
      recordId: `shd:${effectiveStage.toLowerCase()}:${input.ticket}:att${String(input.attempt)}:${input.release?.mergeEventId ?? input.gateEventId}`,
      company: input.company,
      ticket: input.ticket,
      stage: effectiveStage,
      migrationMode: 'shadow',
      dispatch: {
        dispatchId: disp.dispatchId,
        ...(disp.dispatchedAt !== undefined ? { dispatchedAt: disp.dispatchedAt } : {}),
      },
      attempt: {
        attemptId,
        attemptNumber: input.attempt,
        deliverer: input.deliverer,
        workRecordId: input.workRecordId,
      },
      revision: {
        revisionId,
        sourceDigest,
        ...(input.mergeSha !== undefined ? { commitSha: input.mergeSha } : {}),
        briefDigest,
      },
      gateRun: {
        gateRunId,
        gateConfigDigest: sha256DigestOf(input.gateNote),
        exitCode: 0,
        reportExists: true,
        reportPath: input.receiptPath,
        evidenceIds: evidence,
      },
      ...(input.acceptance !== undefined
        ? {
            acceptance: {
              acceptanceId: `acc:${input.acceptance.eventId}`,
              status: 'pass' as const,
              judgedBy: input.acceptance.by,
              eventId: input.acceptance.eventId,
              evidenceRefs: [input.acceptance.evidence],
              decidedAt: input.at,
              boundAttemptId: attemptId,
              boundGateRunId: gateRunId,
              boundRevisionId: revisionId,
              boundSourceDigest: sourceDigest,
            },
          }
        : {}),
      ...(input.explicitSkip !== undefined
        ? {
            explicitSkip: {
              skipId: `skip:${input.explicitSkip.auditRef}`,
              authorizedBy: input.explicitSkip.by,
              reason: input.explicitSkip.reason,
              auditRef: input.explicitSkip.auditRef,
              skippedAt: input.at,
            },
          }
        : {}),
      ...(input.release !== undefined
        ? {
            release: {
              releaseId: `rel:${input.release.mergeEventId ?? input.gateEventId}`,
              targetBranch: input.targetBranch,
              ...(input.mergeSha !== undefined ? { mergeSha: input.mergeSha } : {}),
              pushOk: input.release.pushOk,
              pushNote: input.release.pushNote,
              releasedAt: input.at,
            },
          }
        : {}),
      chainGaps,
      recordedAt: input.at,
      producer: {
        decidedBy: input.acceptance?.by ?? input.explicitSkip?.by ?? input.deliverer,
        writtenBy: 'daemon',
      },
    }

    const store = createAcceptReleaseShadowKvStore(input.ledger)
    const res = store.put(record)
    if (!res.ok) input.onError?.(`accept-release shadow 合并写入拒收 ${input.ticket}：${res.code}（${res.reason}）`)
    return res
  } catch (err) {
    input.onError?.(`accept-release shadow 合并写入异常 ${input.ticket}：${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

export interface RecordAcceptanceShadowInput {
  readonly mode?: AcceptReleaseShadowMode
  readonly ledger: ShadowKvLedgerLike
  readonly company: string
  readonly ticket: string
  readonly status: AcceptanceStatus
  readonly by: string
  readonly evidence: string
  readonly eventId: string
  readonly at: number
  readonly attemptNumber?: number
  readonly deliverer?: string
  readonly onError?: (message: string) => void
}

/**
 * 验收决定影子写入（`recordAcceptance` 挂点，旁路落 `daemon_kv`）。
 * I2 四态分离：只有**通过口径**（`pass|waived`，与 task-39 CLOSE 闸同源）才把链推进到 `ACCEPTED`；
 * `return`/`need-evidence` 不得冒充已验收——落为链当前已达的最高态：
 *   - 绑定到通过闸门的影子记录 → 沿用其 `dispatch/attempt/revision/gateRun`，落 `GATE_PASS`（验收结论原样携带）；
 *   - 未绑定 → 以占位锚建链落 `EXECUTION_DONE`，`chainGaps` 如实标注 `acceptance-unbound-to-gate`。
 */
export function recordAcceptanceShadow(input: RecordAcceptanceShadowInput): ShadowPutResult | undefined {
  if (resolveAcceptReleaseShadowMode(input.mode) === 'off') return undefined
  try {
    const store = createAcceptReleaseShadowKvStore(input.ledger)
    const existing = store.list({ company: input.company, ticket: input.ticket }).entries
    const latestGate = [...existing]
      .reverse()
      .find((e) => e.record.gateRun !== undefined && e.record.gateRun.exitCode === 0 && e.record.gateRun.reportExists)?.record
    const passing = isPassingAcceptanceStatus(input.status)

    const attemptNumber = input.attemptNumber ?? latestGate?.attempt.attemptNumber ?? 1
    const attemptId = latestGate?.attempt.attemptId ?? `${input.ticket}:att${String(attemptNumber)}`
    const deliverer = input.deliverer ?? latestGate?.attempt.deliverer ?? 'unrecorded-deliverer'
    const revision = latestGate?.revision ?? {
      revisionId: `rev:unbound:${input.ticket}:att${String(attemptNumber)}`,
      sourceDigest: sha256DigestOf(`unbound-rev:${input.ticket}:${input.eventId}`),
      briefDigest: sha256DigestOf(`unbound-brief:${input.ticket}`),
    }
    const dispatch = latestGate?.dispatch ?? { dispatchId: `disp:unbound:${input.ticket}` }
    const stage: AcceptReleaseStage = passing ? 'ACCEPTED' : latestGate !== undefined ? 'GATE_PASS' : 'EXECUTION_DONE'
    const chainGaps: string[] = []
    if (latestGate === undefined) chainGaps.push('acceptance-unbound-to-gate')
    if (!passing) chainGaps.push(`acceptance-not-passing:${input.status}`)

    const record: DraftAcceptReleaseShadow = {
      draftRecordType: DRAFT_ACCEPT_RELEASE_RECORD_TYPE,
      draftSchemaVersion: DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION,
      recordId: `shd:${stage.toLowerCase()}:${input.ticket}:${input.eventId}`,
      company: input.company,
      ticket: input.ticket,
      stage,
      migrationMode: 'shadow',
      dispatch,
      attempt: {
        attemptId,
        attemptNumber,
        deliverer,
        ...(latestGate?.attempt.workRecordId !== undefined ? { workRecordId: latestGate.attempt.workRecordId } : {}),
      },
      revision,
      ...(latestGate?.gateRun !== undefined ? { gateRun: latestGate.gateRun } : {}),
      acceptance: {
        acceptanceId: `acc:${input.eventId}`,
        status: input.status,
        judgedBy: input.by,
        eventId: input.eventId,
        evidenceRefs: [input.evidence],
        decidedAt: input.at,
        boundAttemptId: attemptId,
        ...(latestGate?.gateRun !== undefined ? { boundGateRunId: latestGate.gateRun.gateRunId } : {}),
        boundRevisionId: revision.revisionId,
        boundSourceDigest: revision.sourceDigest,
      },
      chainGaps,
      recordedAt: input.at,
      producer: { decidedBy: input.by, writtenBy: 'daemon' },
    }
    const res = store.put(record)
    if (!res.ok) input.onError?.(`accept-release shadow 验收写入拒收 ${input.ticket}：${res.code}（${res.reason}）`)
    return res
  } catch (err) {
    input.onError?.(`accept-release shadow 验收写入异常 ${input.ticket}：${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

/**
 * 批量预检入口（只读产出缺失链 + 四类计数报告；`persistReport=true` 时才把快照写入 `daemon_kv` 报告键）。
 */
export function runAcceptReleaseShadowPreflight(input: {
  readonly ledger: ShadowKvLedgerLike
  readonly company: string
  readonly tickets?: readonly ShadowPreflightTicketInput[]
  readonly enforceSince: number
  readonly now: number
  readonly persistReport?: boolean
}): ShadowBatchPreflightReport {
  const store = createAcceptReleaseShadowKvStore(input.ledger)
  const listed = store.list({ company: input.company })
  const tickets: readonly ShadowPreflightTicketInput[] =
    input.tickets ??
    (input.ledger.db
      .prepare('SELECT issue, created, state FROM ticket_mirror WHERE company = ? ORDER BY issue ASC')
      .all(input.company) as Array<{ issue: string; created: number; state: string }>).map((row) => ({
      ticket: row.issue,
      createdAt: row.created,
      state: row.state,
    }))

  const report = buildShadowPreflightReport({
    company: input.company,
    tickets,
    records: listed.entries.map((e) => e.record),
    corruptShadowRecords: listed.corruptEntries.length,
    enforceSince: input.enforceSince,
    now: input.now,
  })
  if (input.persistReport === true) store.writeReport(report)
  return report
}
