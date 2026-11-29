/**
 * shadow/accept-release-schema —— ARCH-02 S6 改案：draft `immutable-accept-release` 内部形状与校验
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md（制作人裁决 R1=甲 / R2 先 shadow / R7；
 *     Spike S6 改案：R2 shadow 期保持 schema_version=17、不写 records 表、影子记录落 daemon_kv）。
 *   - 边界纪律：本模块驻 `packages/store/src/shadow/` 内部 draft 面，**不改 `packages/contract` 冻结面、
 *     不重冻结契约工件、不改事件词表、不写 records 表、不升 schema_version**。
 *
 * 形状不变量（R1 甲 + I1/I2/I3/R7）：
 *   1. 全链外键：`dispatch → attempt → revision → gateRun → acceptance(/explicitSkip) → release`；
 *   2. 四态严格分离：`EXECUTION_DONE` | `GATE_PASS` | `ACCEPTED` | `RELEASED`，不得由前一态自动推出；
 *   3. 未来转 `records` 投影：`toFutureRecordEnvelopeDraft()` 产出与 spike 75 类 `REC-WORK-ACCEPT-RELEASE`
 *      同源的信封草案，供 GOV-04 窗口后幂等回放写入 `records` 表。
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'

/** 未来第 75 类记录名（draft 常量，待 GOV-04 后正式入 contract 冻结面） */
export const DRAFT_ACCEPT_RELEASE_RECORD_TYPE = 'REC-WORK-ACCEPT-RELEASE' as const
export const DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION = 'draft-1' as const

/** I2 四态严格分离（执行完成 ≠ 闸门通过 ≠ 人工验收 ≠ 不可变发布） */
export const ACCEPT_RELEASE_STAGES = ['EXECUTION_DONE', 'GATE_PASS', 'ACCEPTED', 'RELEASED'] as const
export type AcceptReleaseStage = (typeof ACCEPT_RELEASE_STAGES)[number]

/** 迁移模式（GOV-01 / ARCH-02 R2；默认 shadow） */
export const ACCEPT_RELEASE_MIGRATION_MODES = ['legacy', 'shadow', 'enforce'] as const
export type AcceptReleaseMigrationMode = (typeof ACCEPT_RELEASE_MIGRATION_MODES)[number]

export const SHADOW_ACCEPTANCE_STATUSES = ['pass', 'return', 'need-evidence', 'waived'] as const
export type ShadowAcceptanceStatus = (typeof SHADOW_ACCEPTANCE_STATUSES)[number]

/**
 * 验收通过口径（与 task-39 CLOSE 闸 `PASSING` 同源：`pass|waived`；`return`/`need-evidence` 不算通过）。
 * I2 四态分离：只有通过口径的验收结论才可把链推进到 `ACCEPTED`（R1 甲／R7）。
 */
export const PASSING_ACCEPTANCE_STATUSES: ReadonlySet<ShadowAcceptanceStatus> = new Set(['pass', 'waived'])

export function isPassingAcceptanceStatus(status: ShadowAcceptanceStatus): boolean {
  return PASSING_ACCEPTANCE_STATUSES.has(status)
}

const SHA256_RE = /^sha256:[0-9a-f]{64}$/

const ANONYMOUS_ACTORS: ReadonlySet<string> = new Set([
  'framework',
  'system',
  'platform',
  'process',
  'daemon',
  'monitoring',
  'auto_policy',
  'unknown',
  'anonymous',
  'auto',
  'bot',
  '*',
  '自动策略',
  '监控',
  '框架',
  '系统',
  '平台',
  '流程',
  '',
])

export function isAnonymousShadowActor(actor: string): boolean {
  return ANONYMOUS_ACTORS.has(actor.trim().toLowerCase())
}

export function sha256DigestOf(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

export const ShadowEvidenceRefSchema = z.strictObject({
  evidenceId: z.string().min(1),
  relPath: z.string().min(1),
  sha256: z.string().regex(SHA256_RE, 'evidence sha256 须为 sha256:<64hex>'),
  bytes: z.number().int().min(0).optional(),
})
export type ShadowEvidenceRef = z.infer<typeof ShadowEvidenceRefSchema>

export const ShadowDispatchRefSchema = z.strictObject({
  dispatchId: z.string().min(1),
  dispatchedAt: z.number().int().min(0).optional(),
})
export type ShadowDispatchRef = z.infer<typeof ShadowDispatchRefSchema>

export const ShadowAttemptRefSchema = z.strictObject({
  attemptId: z.string().min(1),
  attemptNumber: z.number().int().min(1),
  deliverer: z.string().min(1),
  workRecordId: z.string().min(1).optional(),
})
export type ShadowAttemptRef = z.infer<typeof ShadowAttemptRefSchema>

export const ShadowRevisionRefSchema = z.strictObject({
  revisionId: z.string().min(1),
  sourceDigest: z.string().regex(SHA256_RE, 'sourceDigest 须为 sha256:<64hex>'),
  commitSha: z.string().min(1).optional(),
  briefDigest: z.string().regex(SHA256_RE, 'briefDigest 须为 sha256:<64hex>'),
})
export type ShadowRevisionRef = z.infer<typeof ShadowRevisionRefSchema>

export const ShadowGateRunRefSchema = z.strictObject({
  gateRunId: z.string().min(1),
  gateConfigDigest: z.string().regex(SHA256_RE, 'gateConfigDigest 须为 sha256:<64hex>'),
  exitCode: z.number().int().min(0),
  reportExists: z.boolean(),
  reportPath: z.string().min(1).optional(),
  summaryPath: z.string().min(1).optional(),
  evidenceIds: z.array(ShadowEvidenceRefSchema),
})
export type ShadowGateRunRef = z.infer<typeof ShadowGateRunRefSchema>

export const ShadowAcceptanceRefSchema = z.strictObject({
  acceptanceId: z.string().min(1),
  status: z.enum(SHADOW_ACCEPTANCE_STATUSES),
  judgedBy: z.string().min(1),
  eventId: z.string().min(1),
  evidenceRefs: z.array(z.string().min(1)),
  decidedAt: z.number().int().min(0),
  boundAttemptId: z.string().min(1).optional(),
  boundGateRunId: z.string().min(1).optional(),
  boundRevisionId: z.string().min(1).optional(),
  boundSourceDigest: z.string().regex(SHA256_RE).optional(),
})
export type ShadowAcceptanceRef = z.infer<typeof ShadowAcceptanceRefSchema>

export const ShadowExplicitSkipRefSchema = z.strictObject({
  skipId: z.string().min(1),
  authorizedBy: z.string().min(1),
  reason: z.string().min(1),
  auditRef: z.string().min(1),
  skippedAt: z.number().int().min(0),
})
export type ShadowExplicitSkipRef = z.infer<typeof ShadowExplicitSkipRefSchema>

export const ShadowReleaseRefSchema = z.strictObject({
  releaseId: z.string().min(1),
  targetBranch: z.string().min(1),
  mergeSha: z.string().min(1).optional(),
  pushOk: z.boolean(),
  pushNote: z.string(),
  releasedAt: z.number().int().min(0),
})
export type ShadowReleaseRef = z.infer<typeof ShadowReleaseRefSchema>

export const DraftAcceptReleaseShadowSchema = z.strictObject({
  draftRecordType: z.literal(DRAFT_ACCEPT_RELEASE_RECORD_TYPE),
  draftSchemaVersion: z.literal(DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION),
  recordId: z.string().min(1),
  company: z.string().min(1),
  ticket: z.string().min(1),
  stage: z.enum(ACCEPT_RELEASE_STAGES),
  migrationMode: z.enum(['shadow', 'enforce']),
  dispatch: ShadowDispatchRefSchema,
  attempt: ShadowAttemptRefSchema,
  revision: ShadowRevisionRefSchema,
  gateRun: ShadowGateRunRefSchema.optional(),
  acceptance: ShadowAcceptanceRefSchema.optional(),
  explicitSkip: ShadowExplicitSkipRefSchema.optional(),
  release: ShadowReleaseRefSchema.optional(),
  chainGaps: z.array(z.string().min(1)),
  recordedAt: z.number().int().min(0),
  producer: z.strictObject({
    decidedBy: z.string().min(1),
    writtenBy: z.string().min(1),
  }),
})
export type DraftAcceptReleaseShadow = z.infer<typeof DraftAcceptReleaseShadowSchema>

export interface ShadowValidationIssue {
  readonly path: string
  readonly message: string
}

export type ShadowValidationOutcome =
  | { readonly ok: true; readonly record: DraftAcceptReleaseShadow; readonly chainGaps: readonly string[] }
  | { readonly ok: false; readonly issues: readonly ShadowValidationIssue[] }

/**
 * 检查单条 shadow 记录的外键链完整性（纯函数，不臆造缺失件；产出结构化缺链码供报告统计）。
 */
export function assessDraftAcceptReleaseChain(record: DraftAcceptReleaseShadow): string[] {
  const gaps: string[] = []
  if (record.gateRun === undefined) {
    if (record.stage !== 'EXECUTION_DONE') gaps.push('missing-gate-run')
  } else {
    if (record.gateRun.exitCode !== 0 || !record.gateRun.reportExists) gaps.push('gate-not-passed')
    if (record.gateRun.evidenceIds.length === 0) gaps.push('gate-evidence-missing')
  }

  if (record.acceptance !== undefined) {
    const acc = record.acceptance
    if (isAnonymousShadowActor(acc.judgedBy)) gaps.push('anonymous-verifier')
    if (acc.judgedBy.trim().toLowerCase() === record.attempt.deliverer.trim().toLowerCase()) {
      gaps.push('verifier-equals-deliverer')
    }
    if (acc.evidenceRefs.length === 0) gaps.push('acceptance-evidence-empty')
    if (!isPassingAcceptanceStatus(acc.status)) gaps.push(`acceptance-not-passing:${acc.status}`)
    if (acc.boundAttemptId !== undefined && acc.boundAttemptId !== record.attempt.attemptId) {
      gaps.push('acceptance-attempt-mismatch')
    }
    if (acc.boundGateRunId !== undefined && record.gateRun !== undefined && acc.boundGateRunId !== record.gateRun.gateRunId) {
      gaps.push('acceptance-gate-mismatch')
    }
    if (acc.boundRevisionId !== undefined && acc.boundRevisionId !== record.revision.revisionId) {
      gaps.push('acceptance-revision-mismatch')
    }
    if (acc.boundSourceDigest !== undefined && acc.boundSourceDigest !== record.revision.sourceDigest) {
      gaps.push('acceptance-digest-mismatch')
    }
  } else if (record.stage === 'ACCEPTED') {
    gaps.push('missing-acceptance')
  }

  if (record.stage === 'RELEASED') {
    if (record.release === undefined || !record.release.pushOk) gaps.push('release-push-not-ok')
    const passingAcceptance = record.acceptance !== undefined && isPassingAcceptanceStatus(record.acceptance.status)
    if (!passingAcceptance && record.explicitSkip === undefined) {
      gaps.push('release-missing-acceptance-or-skip')
    }
    if (record.explicitSkip !== undefined && isAnonymousShadowActor(record.explicitSkip.authorizedBy)) {
      gaps.push('anonymous-explicit-skip')
    }
  }

  return [...new Set([...record.chainGaps, ...gaps])]
}

/**
 * 校验 draft `immutable-accept-release` 形状与四态分离硬不变量（I1/I2/R7）。
 * - 形状字段非法 → 拒；
 * - 四态越界宣称（如 `GATE_PASS` 却 exitCode!=0、`RELEASED` 却 pushOk=false 或无验收/具名跳过、
 *   非 `RELEASED` 态携带 `release.pushOk=true`、匿名 `explicitSkip`）→ 拒。
 */
export function validateDraftAcceptReleaseShadow(input: unknown): ShadowValidationOutcome {
  const parsed = DraftAcceptReleaseShadowSchema.safeParse(input)
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join('.') || '(root)',
        message: i.message,
      })),
    }
  }
  const rec = parsed.data
  const issues: ShadowValidationIssue[] = []

  if (rec.stage !== 'RELEASED' && rec.release?.pushOk === true) {
    // push 成功即 RELEASED：任何前置态宣称 pushOk=true 都是四态越界（pushOk=false 的失败发布尝试可挂在 GATE_PASS 上留痕）
    issues.push({ path: 'stage', message: `I2 四态分离：${rec.stage} 不得携带 pushOk=true 的 release` })
  }
  if (rec.stage === 'GATE_PASS') {
    if (rec.gateRun === undefined) {
      issues.push({ path: 'gateRun', message: 'I2：GATE_PASS 必须携带 gateRun' })
    } else if (rec.gateRun.exitCode !== 0 || !rec.gateRun.reportExists) {
      issues.push({ path: 'gateRun', message: 'I2：GATE_PASS 必须满足 exitCode=0 且 reportExists=true' })
    }
  }
  if (rec.stage === 'ACCEPTED') {
    if (rec.acceptance === undefined) {
      issues.push({ path: 'acceptance', message: 'I2：ACCEPTED 必须携带 acceptance' })
    } else if (isAnonymousShadowActor(rec.acceptance.judgedBy)) {
      issues.push({ path: 'acceptance.judgedBy', message: `I2：验收者不得为匿名主体（${rec.acceptance.judgedBy}）` })
    } else if (!isPassingAcceptanceStatus(rec.acceptance.status)) {
      issues.push({
        path: 'acceptance.status',
        message: `I2 四态分离：ACCEPTED 的验收结论须为通过口径（pass|waived），实得 ${rec.acceptance.status}（return/need-evidence 不得记为已验收）`,
      })
    }
  }
  if (rec.stage === 'RELEASED') {
    if (rec.release === undefined || !rec.release.pushOk) {
      issues.push({ path: 'release.pushOk', message: 'I2/R7：RELEASED 必须携带 pushOk=true 的 release' })
    }
    if (rec.gateRun === undefined || rec.gateRun.exitCode !== 0 || !rec.gateRun.reportExists) {
      issues.push({ path: 'gateRun', message: 'I2：RELEASED 必须绑定通过的 gateRun' })
    }
    const passingAcceptance = rec.acceptance !== undefined && isPassingAcceptanceStatus(rec.acceptance.status)
    if (!passingAcceptance && rec.explicitSkip === undefined) {
      issues.push({ path: 'acceptance', message: 'R7：RELEASED 必须绑定通过口径（pass|waived）的 acceptance 或具名 explicitSkip' })
    }
  }
  if (rec.explicitSkip !== undefined && isAnonymousShadowActor(rec.explicitSkip.authorizedBy)) {
    issues.push({
      path: 'explicitSkip.authorizedBy',
      message: `R7：explicitSkip 授权人不得为匿名主体（${rec.explicitSkip.authorizedBy}）`,
    })
  }

  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, record: rec, chainGaps: assessDraftAcceptReleaseChain(rec) }
}

/** 未来转 `records` 表（74→75 冻结后）的信封草案投影形状（与 spike `work-accept-release.ts` 对齐） */
export interface FutureAcceptReleaseRecordEnvelopeDraft {
  readonly recordId: string
  readonly recordType: typeof DRAFT_ACCEPT_RELEASE_RECORD_TYPE
  readonly schemaRef: { readonly schemaId: 'studio-next.records.work'; readonly schemaVersion: '1.0.0' }
  readonly specVersion: '2.0.0'
  readonly companyRef: string
  readonly producedAt: string
  readonly producer: { readonly decidedBy: string; readonly writtenBy: string }
  readonly basisRefs: readonly []
  readonly effectiveState: 'effective'
  readonly effectiveTime: { readonly from: string }
  readonly payload: {
    readonly ticket: string
    readonly stage: AcceptReleaseStage
    readonly dispatch_ref: { readonly refType: 'REC-WORK-06'; readonly refId: string; readonly refVersion: '1.0.0' }
    readonly attempt_id: string
    readonly revision: {
      readonly revision_id: string
      readonly source_digest: string
      readonly commit_sha?: string
      readonly brief_digest: string
    }
    readonly gate_run?: {
      readonly gate_run_id: string
      readonly gate_config_digest: string
      readonly exit_code: number
      readonly report_exists: boolean
      readonly evidence_refs: readonly { readonly refType: 'REC-EVD-01'; readonly refId: string; readonly refVersion: '1.0.0' }[]
    }
    readonly acceptance_ref?: { readonly refType: 'REC-WORK-09'; readonly refId: string; readonly refVersion: '1.0.0' }
    readonly explicit_skip?: {
      readonly skip_id: string
      readonly reason: string
      readonly authorized_by: string
      readonly audit_ref: string
      readonly skipped_at: string
    }
    readonly release?: {
      readonly release_id: string
      readonly target_branch: string
      readonly push_ok: boolean
      readonly released_at: string
    }
    readonly migration_mode: 'shadow' | 'enforce'
  }
}

/**
 * 将 `daemon_kv` 中的 shadow 记录投影为未来 `REC-WORK-ACCEPT-RELEASE` 信封草案（供 GOV-04 后回放写入 `records`）。
 */
export function toFutureRecordEnvelopeDraft(shadow: DraftAcceptReleaseShadow): FutureAcceptReleaseRecordEnvelopeDraft {
  const isoAt = new Date(shadow.recordedAt).toISOString()
  return {
    recordId: shadow.recordId,
    recordType: DRAFT_ACCEPT_RELEASE_RECORD_TYPE,
    schemaRef: { schemaId: 'studio-next.records.work', schemaVersion: '1.0.0' },
    specVersion: '2.0.0',
    companyRef: shadow.company,
    producedAt: isoAt,
    producer: { decidedBy: shadow.producer.decidedBy, writtenBy: shadow.producer.writtenBy },
    basisRefs: [],
    effectiveState: 'effective',
    effectiveTime: { from: isoAt },
    payload: {
      ticket: shadow.ticket,
      stage: shadow.stage,
      dispatch_ref: { refType: 'REC-WORK-06', refId: shadow.dispatch.dispatchId, refVersion: '1.0.0' },
      attempt_id: shadow.attempt.attemptId,
      revision: {
        revision_id: shadow.revision.revisionId,
        source_digest: shadow.revision.sourceDigest,
        ...(shadow.revision.commitSha !== undefined ? { commit_sha: shadow.revision.commitSha } : {}),
        brief_digest: shadow.revision.briefDigest,
      },
      ...(shadow.gateRun !== undefined
        ? {
            gate_run: {
              gate_run_id: shadow.gateRun.gateRunId,
              gate_config_digest: shadow.gateRun.gateConfigDigest,
              exit_code: shadow.gateRun.exitCode,
              report_exists: shadow.gateRun.reportExists,
              evidence_refs: shadow.gateRun.evidenceIds.map((e) => ({
                refType: 'REC-EVD-01' as const,
                refId: e.evidenceId,
                refVersion: '1.0.0' as const,
              })),
            },
          }
        : {}),
      ...(shadow.acceptance !== undefined
        ? {
            acceptance_ref: {
              refType: 'REC-WORK-09' as const,
              refId: shadow.acceptance.acceptanceId,
              refVersion: '1.0.0' as const,
            },
          }
        : {}),
      ...(shadow.explicitSkip !== undefined
        ? {
            explicit_skip: {
              skip_id: shadow.explicitSkip.skipId,
              reason: shadow.explicitSkip.reason,
              authorized_by: shadow.explicitSkip.authorizedBy,
              audit_ref: shadow.explicitSkip.auditRef,
              skipped_at: new Date(shadow.explicitSkip.skippedAt).toISOString(),
            },
          }
        : {}),
      ...(shadow.release !== undefined
        ? {
            release: {
              release_id: shadow.release.releaseId,
              target_branch: shadow.release.targetBranch,
              push_ok: shadow.release.pushOk,
              released_at: new Date(shadow.release.releasedAt).toISOString(),
            },
          }
        : {}),
      migration_mode: shadow.migrationMode,
    },
  }
}
