/**
 * shadow/accept-release-preflight —— ARCH-02 S6 改案：缺失链与批量预检报告（纯函数）
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md §8（S6 改案落地规格／§8.3 报告字段）
 *   - 从 `accept-release-kv.ts` 拆出（尺寸阈 600；`buildShadowPreflightReport` 零 IO 纯函数，报告口径独立成件）
 *
 * 纪律：
 *   1. 只读：`mutated` 恒为 `false`，不提供批量 mutate（I4）；
 *   2. 无「整体成功」字段——只出四类逐单计数＋缺失链分类计数，结论由读者按口径判（I4）；
 *   3. 验收通过口径与既有 CLOSE 闸同源（task-39 `PASSING = pass|waived`；return/need-evidence 不算通过）。
 */
import {
  assessDraftAcceptReleaseChain,
  isAnonymousShadowActor,
  isPassingAcceptanceStatus,
  type AcceptReleaseStage,
  type DraftAcceptReleaseShadow,
} from './accept-release-schema.ts'

export type ShadowPrecheckCategory = 'acceptable' | 'needs-rerun' | 'no-valid-evidence' | 'void'

export interface ShadowPreflightTicketInput {
  readonly ticket: string
  readonly createdAt: number
  readonly state: string
  readonly cancelled?: boolean
}

export interface ShadowPerTicketPrecheck {
  readonly ticket: string
  readonly category: ShadowPrecheckCategory
  readonly canClose: boolean
  readonly legacyUnbound: boolean
  readonly rejectReasons: readonly string[]
  readonly stagesPresent: readonly AcceptReleaseStage[]
  readonly chainGaps: readonly string[]
  readonly binding: {
    readonly dispatchId?: string
    readonly attemptId?: string
    readonly revisionId?: string
    readonly sourceDigest?: string
    readonly gateRunId?: string
    readonly acceptanceId?: string
    readonly releaseId?: string
  }
}

export interface ShadowMissingChainCounts {
  readonly totalTicketsWithGap: number
  readonly zeroMissingChain: boolean
  readonly missingDispatch: number
  readonly missingAttempt: number
  readonly missingRevision: number
  readonly missingGateRun: number
  readonly missingAcceptance: number
  readonly missingRelease: number
  readonly crossMismatch: number
}

export interface ShadowBatchPreflightReport {
  readonly schemaVersion: 'draft-1'
  readonly company: string
  readonly generatedAt: number
  readonly enforceSince: number
  readonly mutated: false
  readonly total: number
  readonly counts: {
    readonly acceptable: number
    readonly needsRerun: number
    readonly noValidEvidence: number
    readonly void: number
  }
  readonly missingChain: ShadowMissingChainCounts
  readonly stageCounts: Readonly<Record<AcceptReleaseStage, number>>
  readonly shadowRecordsScanned: number
  readonly corruptShadowRecords: number
  readonly perTicket: readonly ShadowPerTicketPrecheck[]
}

/**
 * 构建缺失链与批量预检报告（纯函数、只读 `mutated: false`、无「整体成功」字段——对齐 I4/R2）。
 */
export function buildShadowPreflightReport(input: {
  readonly company: string
  readonly tickets: readonly ShadowPreflightTicketInput[]
  readonly records: readonly DraftAcceptReleaseShadow[]
  readonly corruptShadowRecords?: number
  readonly enforceSince: number
  readonly now: number
}): ShadowBatchPreflightReport {
  const byTicket = new Map<string, DraftAcceptReleaseShadow[]>()
  const stageCounts: Record<AcceptReleaseStage, number> = {
    EXECUTION_DONE: 0,
    GATE_PASS: 0,
    ACCEPTED: 0,
    RELEASED: 0,
  }
  for (const rec of input.records) {
    if (rec.company !== input.company) continue
    stageCounts[rec.stage] += 1
    const bucket = byTicket.get(rec.ticket) ?? []
    bucket.push(rec)
    byTicket.set(rec.ticket, bucket)
  }

  let missingDispatch = 0
  let missingAttempt = 0
  let missingRevision = 0
  let missingGateRun = 0
  let missingAcceptance = 0
  let missingRelease = 0
  let crossMismatch = 0
  let totalTicketsWithGap = 0

  const perTicket: ShadowPerTicketPrecheck[] = input.tickets.map((meta) => {
    const legacy = meta.createdAt < input.enforceSince
    if (meta.cancelled === true || meta.state === '已取消' || meta.state === '作废') {
      return {
        ticket: meta.ticket,
        category: 'void',
        canClose: false,
        legacyUnbound: false,
        rejectReasons: ['ticket-voided:单据已作废/取消'],
        stagesPresent: [],
        chainGaps: [],
        binding: {},
      }
    }

    const recs = [...(byTicket.get(meta.ticket) ?? [])].sort((a, b) => a.recordedAt - b.recordedAt)
    const stagesPresent = [...new Set(recs.map((r) => r.stage))]
    if (recs.length === 0) {
      missingDispatch += 1
      missingAttempt += 1
      missingRevision += 1
      missingGateRun += 1
      missingAcceptance += 1
      totalTicketsWithGap += 1
      return {
        ticket: meta.ticket,
        category: 'no-valid-evidence',
        canClose: false,
        legacyUnbound: legacy,
        rejectReasons: [legacy ? 'legacy-unbound:存量单缺少影子链记录' : 'missing-shadow-chain:缺少 dispatch/attempt/revision/gateRun 影子记录'],
        stagesPresent: [],
        chainGaps: ['missing-dispatch', 'missing-attempt', 'missing-revision', 'missing-gate-run', 'missing-acceptance'],
        binding: {},
      }
    }

    const latest = recs.at(-1)!
    const latestPassGate = [...recs].reverse().find(
      (r) => r.gateRun !== undefined && r.gateRun.exitCode === 0 && r.gateRun.reportExists && r.gateRun.evidenceIds.length > 0,
    )
    const latestAccRec = [...recs].reverse().find((r) => r.acceptance !== undefined)
    const latestRelRec = [...recs].reverse().find((r) => r.release?.pushOk === true)

    const ticketGaps = new Set<string>()
    for (const r of recs) {
      for (const g of assessDraftAcceptReleaseChain(r)) ticketGaps.add(g)
    }

    if (latestPassGate === undefined) {
      missingGateRun += 1
      ticketGaps.add('missing-passing-gate-run')
      totalTicketsWithGap += 1
      return {
        ticket: meta.ticket,
        category: 'needs-rerun',
        canClose: false,
        legacyUnbound: legacy,
        rejectReasons: ['gate-not-passed:缺少通过且含证据的 gateRun，需重跑'],
        stagesPresent,
        chainGaps: [...ticketGaps],
        binding: {
          dispatchId: latest.dispatch.dispatchId,
          attemptId: latest.attempt.attemptId,
          revisionId: latest.revision.revisionId,
          sourceDigest: latest.revision.sourceDigest,
        },
      }
    }

    const gate = latestPassGate.gateRun!
    const acc = latestAccRec?.acceptance
    if (acc === undefined) {
      missingAcceptance += 1
      if (latestRelRec === undefined) missingRelease += 1
      ticketGaps.add('missing-human-acceptance')
      totalTicketsWithGap += 1
      return {
        ticket: meta.ticket,
        category: 'no-valid-evidence',
        canClose: false,
        legacyUnbound: legacy,
        rejectReasons: ['missing-human-acceptance:缺少绑定到当前 gateRun+revision 的人工验收记录'],
        stagesPresent,
        chainGaps: [...ticketGaps],
        binding: {
          dispatchId: latestPassGate.dispatch.dispatchId,
          attemptId: latestPassGate.attempt.attemptId,
          revisionId: latestPassGate.revision.revisionId,
          sourceDigest: latestPassGate.revision.sourceDigest,
          gateRunId: gate.gateRunId,
          ...(latestRelRec?.release !== undefined ? { releaseId: latestRelRec.release.releaseId } : {}),
        },
      }
    }

    const bindingMismatch =
      (acc.boundAttemptId !== undefined && acc.boundAttemptId !== latestPassGate.attempt.attemptId) ||
      (acc.boundGateRunId !== undefined && acc.boundGateRunId !== gate.gateRunId) ||
      (acc.boundRevisionId !== undefined && acc.boundRevisionId !== latestPassGate.revision.revisionId) ||
      (acc.boundSourceDigest !== undefined && acc.boundSourceDigest !== latestPassGate.revision.sourceDigest)

    if (bindingMismatch) {
      crossMismatch += 1
      ticketGaps.add('acceptance-binding-mismatch')
      totalTicketsWithGap += 1
      return {
        ticket: meta.ticket,
        category: 'needs-rerun',
        canClose: false,
        legacyUnbound: legacy,
        rejectReasons: ['acceptance-binding-mismatch:验收结论未绑定到当前 attempt/gateRun/revision，需重验'],
        stagesPresent,
        chainGaps: [...ticketGaps],
        binding: {
          dispatchId: latestPassGate.dispatch.dispatchId,
          attemptId: latestPassGate.attempt.attemptId,
          revisionId: latestPassGate.revision.revisionId,
          sourceDigest: latestPassGate.revision.sourceDigest,
          gateRunId: gate.gateRunId,
          acceptanceId: acc.acceptanceId,
        },
      }
    }

    if (isAnonymousShadowActor(acc.judgedBy) || acc.judgedBy.trim().toLowerCase() === latestPassGate.attempt.deliverer.trim().toLowerCase()) {
      crossMismatch += 1
      ticketGaps.add('invalid-verifier-identity')
      totalTicketsWithGap += 1
      return {
        ticket: meta.ticket,
        category: 'no-valid-evidence',
        canClose: false,
        legacyUnbound: legacy,
        rejectReasons: ['invalid-verifier-identity:验者匿名或等于交付者，授权无效'],
        stagesPresent,
        chainGaps: [...ticketGaps],
        binding: {
          dispatchId: latestPassGate.dispatch.dispatchId,
          attemptId: latestPassGate.attempt.attemptId,
          revisionId: latestPassGate.revision.revisionId,
          sourceDigest: latestPassGate.revision.sourceDigest,
          gateRunId: gate.gateRunId,
          acceptanceId: acc.acceptanceId,
        },
      }
    }

    if (!isPassingAcceptanceStatus(acc.status)) {
      totalTicketsWithGap += 1
      return {
        ticket: meta.ticket,
        category: 'needs-rerun',
        canClose: false,
        legacyUnbound: legacy,
        rejectReasons: [`acceptance-status-${acc.status}:验收结论为 ${acc.status}，需重跑或补证`],
        stagesPresent,
        chainGaps: [...ticketGaps],
        binding: {
          dispatchId: latestPassGate.dispatch.dispatchId,
          attemptId: latestPassGate.attempt.attemptId,
          revisionId: latestPassGate.revision.revisionId,
          sourceDigest: latestPassGate.revision.sourceDigest,
          gateRunId: gate.gateRunId,
          acceptanceId: acc.acceptanceId,
        },
      }
    }

    if (latestRelRec === undefined) missingRelease += 1
    if (ticketGaps.size > 0) totalTicketsWithGap += 1

    return {
      ticket: meta.ticket,
      category: 'acceptable',
      canClose: true,
      legacyUnbound: legacy,
      rejectReasons: [],
      stagesPresent,
      chainGaps: [...ticketGaps],
      binding: {
        dispatchId: latestPassGate.dispatch.dispatchId,
        attemptId: latestPassGate.attempt.attemptId,
        revisionId: latestPassGate.revision.revisionId,
        sourceDigest: latestPassGate.revision.sourceDigest,
        gateRunId: gate.gateRunId,
        acceptanceId: acc.acceptanceId,
        ...(latestRelRec?.release !== undefined ? { releaseId: latestRelRec.release.releaseId } : {}),
      },
    }
  })

  return {
    schemaVersion: 'draft-1',
    company: input.company,
    generatedAt: input.now,
    enforceSince: input.enforceSince,
    mutated: false,
    total: perTicket.length,
    counts: {
      acceptable: perTicket.filter((r) => r.category === 'acceptable').length,
      needsRerun: perTicket.filter((r) => r.category === 'needs-rerun').length,
      noValidEvidence: perTicket.filter((r) => r.category === 'no-valid-evidence').length,
      void: perTicket.filter((r) => r.category === 'void').length,
    },
    missingChain: {
      totalTicketsWithGap,
      zeroMissingChain: totalTicketsWithGap === 0,
      missingDispatch,
      missingAttempt,
      missingRevision,
      missingGateRun,
      missingAcceptance,
      missingRelease,
      crossMismatch,
    },
    stageCounts,
    shadowRecordsScanned: input.records.filter((r) => r.company === input.company).length,
    corruptShadowRecords: input.corruptShadowRecords ?? 0,
    perTicket,
  }
}
