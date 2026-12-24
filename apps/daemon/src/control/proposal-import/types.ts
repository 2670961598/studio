/**
 * control/proposal-import/types —— L2 人工确认建单桥类型面（task-223）
 *
 * 依据：docs/quality/proposal-import-l2.md §2（契约）/§3（状态机）/§4（回滚）；默认全关。
 * 边界：纯类型/常量；请求与审批字段是 ops 输入约定（不新增契约/schema/事件词）。
 */
import type { EventRecord, FlowPlatform, IssueRecord } from '@studio-next/contract'

export const PROPOSAL_IMPORT_REQUEST_FILE = 'proposal-import.request.json'
export const PROPOSAL_IMPORT_RESULT_FILE = 'proposal-import.result.json'
export const PROPOSAL_IMPORT_CONSUMED_FILE = `${PROPOSAL_IMPORT_REQUEST_FILE}.consume`
export const PROPOSAL_IMPORT_APPROVALS_FILE = 'proposal-import.approvals.json'

export const PROPOSAL_IMPORT_LAST_SEEN_KV_KEY = 'proposal.import.lastSeenId'
export const PROPOSAL_KILL_KV_KEY = 'proposal.kill'
export const PROPOSAL_SEEN_PREFIX = 'proposal.seen.'
export const PROPOSAL_ID_PREFIX = 'proposal.'

export const APPROVAL_DOMAIN = 'studio-next/proposal-import/approval'
export const APPROVAL_SIGNING_VERSION = 1
export const APPROVAL_SCHEMA_VERSION = 'proposal-import-approvals-v2'
export const DEFAULT_P0_DAILY_CAP = 1
export const DEFAULT_P1_DAILY_CAP = 2

export const PROP_ID_RE = /^PROP-\d{8}-\d{2,}$/
export const DEDUPE_KEY_RE = /^[0-9a-f]{64}$/
export const KEY_ID_RE = /^k-[0-9a-f]{16}$/
export const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/
export const PRIORITY_RE = /^P[0-3]$/
export const ADOPT_PRIORITIES = new Set(['P0', 'P1', 'P2'])
export const APPROVER_ROLES = new Set(['lead', 'producer'])
export const MAX_FILE_BYTES = 4 * 1024 * 1024
export const MAX_SMALL_FILE_BYTES = 64 * 1024

export type ProposalAutoCreateMode = 'false' | 'canary' | 'on'
export type ProposalTriggerMode = 'posts' | 'ready' | 'manual'
export const PROPOSAL_AUTO_MODES = new Set<ProposalAutoCreateMode>(['false', 'canary', 'on'])
export const PROPOSAL_AUTO_TRIGGERS = new Set<ProposalTriggerMode>(['posts', 'ready', 'manual'])
export const AUTO_ACTOR = 'daemon:auto-l3'
export const PROPOSAL_AUTO_HOLD_KV_KEY = 'proposal.auto.hold'
export const PROPOSAL_AUTO_RUN_PREFIX = 'proposal.auto.run.'
export const PROPOSAL_AUTO_PENDING_PREFIX = 'proposal.auto.pending.'
export const PROPOSAL_AUTO_FIRST_SEEN_PREFIX = 'proposal.auto.firstSeen.'
export const PROPOSAL_AUTO_ATTEMPT_PREFIX = 'proposal.auto.attempt.'
export const PROPOSAL_AUTO_RESULT_SCHEMA = 'proposal-auto-result-v1'
export const PROPOSAL_AUTO_DEFAULT_ALLOWLIST = ['docs', 'tests', 'readonly-ops', 'scripts', 'config-ops', 'observability'] as const
export const PROPOSAL_AUTO_HARD_DENIED_DOMAINS = [
  'cross-dept', 'contract', 'permission', 'security', 'production-config', 'budget', 'organization', 'deployment', 'credentials',
] as const
export const PROPOSAL_AUTO_DOMAIN_OTHER = 'other'
export const PROPOSAL_AUTO_DOMAIN_TOKEN_RE = /^[a-z][a-z0-9-]{0,31}$/
export const PROPOSAL_AUTO_DOMAIN_MAX = 32
export const PROPOSAL_AUTO_MAX_ITEMS = 2000
export const PROPOSAL_AUTO_MAX_ATTEMPTS = 3
/** 部件 S（L3 来源 hold 闸）配置/审计常量（docs/quality/proposal-import-l4.md §4.1/§5.1） */
export const PROPOSAL_SOURCE_HOLD_KEY = 'proposalSourceHold'
export const PROPOSAL_L4_HOLD_KV_KEY = 'proposal.l4.hold'
export const PROPOSAL_L4_ACTOR = 'daemon:auto-l4'
export const L3_SOURCE_HOLD_CODE = 'L3_SOURCE_HOLD'
/** 部件 A（L4 自动放行闸）配置/键/审计常量（docs/quality/proposal-import-l4.md §2.3/§4.1-4.3/§5.3） */
export type ProposalAutoImplementMode = 'false' | 'canary' | 'on'
export const PROPOSAL_AUTO_IMPLEMENT_MODES = new Set<ProposalAutoImplementMode>(['false', 'canary', 'on'])
export const PROPOSAL_IMPORT_RELEASE_FILE = 'proposal-import.release.json'
export const PROPOSAL_IMPORT_RELEASE_SCHEMA = 'proposal-import-release-v1'
export const PROPOSAL_L4_DISPATCH_PREFIX = 'proposal.l4.dispatch.'
export const PROPOSAL_L4_RELEASE_PREFIX = 'proposal.l4.release.'
export const PROPOSAL_L4_RELEASE_CONSUMED_PREFIX = 'proposal.l4.releaseConsumed.'
export const PROPOSAL_L4_VIOLATION_PREFIX = 'proposal.l4.violation.'
export const PROPOSAL_L4_ALLOWED_DOMAINS = ['docs', 'tests', 'readonly-ops', 'observability'] as const
export const PROPOSAL_L4_RELEASE_SIGNING_DOMAIN = 'studio-next/proposal-import/release'
export const PROPOSAL_L4_RELEASE_SIGNING_VERSION = 1
export const PROPOSAL_L4_RELEASE_MAX_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_AUTO_IMPLEMENT_DAILY_CAP = 1

/** L3 触发/白名单配置（docs/quality/proposal-import-l3.md §5） */
export interface ProposalL3Config {
  trigger: ProposalTriggerMode
  runAfter: string
  timezone?: string
  settleSeconds: number
  graceMinutes: number
  maxLagDays: number
  domainAllowlist: readonly string[]
}

/** 自动建单依赖/上下文（默认关；仅合法 canary/on 且 L2 交叉闸开时装配） */
export interface ProposalAutoDeps {
  switches: ProposalImportSwitches
  rootDir: string
  companyDir: string
  company: string
  platform: FlowPlatform
  store: ProposalImportStore
  clock: () => number
  makeId: (ts: number) => string
  log: (line: string) => void
  l3: ProposalL3Config
  autoDailyCap?: number
  l2RequestFile?: string
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
}

/** 控制面建单请求（ops 写；路径均相对 companyDir，禁止越界/宿主路径） */
export interface ProposalImportRequest {
  id: string
  proposal_id: string
  triage_file: string
  l0_file: string
  requestedAt?: number
}

/** 控制面建单回执（daemon 写；不含密钥/宿主绝对路径） */
export interface ProposalImportResult {
  id: string
  ok: boolean
  status: 'created' | 'rejected' | 'skipped' | 'failed'
  proposal_id?: string
  issue_id?: string
  reason?: string
}

/** 运行时注入的审批验签密钥（keyId→secret+actor+role；不入 yaml/公司目录/日志） */
export interface ProposalApprovalKey {
  keyId: string
  secret: string
  actor: string
  role: 'lead' | 'producer'
  /** 可选宽限期截止（epoch ms；过期=unknown/expired key fail-closed） */
  expiresAt?: number
}

/** L2/L3 开关（默认全关；proposalAutoCreate 为合法枚举 false|canary|on） */
export interface ProposalImportSwitches {
  programEnabled: boolean
  l2: boolean
  importEnabled: boolean
  proposalAutoCreate: ProposalAutoCreateMode
}

/** buildServeRuntime 注入的 L2 消费依赖（仅开关开时装配） */
export interface ProposalImportDeps {
  switches: ProposalImportSwitches
  rootDir: string
  companyDir: string
  company: string
  platform: FlowPlatform
  store: ProposalImportStore
  clock: () => number
  makeId: (ts: number) => string
  log: (line: string) => void
  approvalKeys: readonly ProposalApprovalKey[]
  people: () => ReadonlyArray<{ id: string }>
  auditActor: string
  auditDeptFallback: string
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
  requestFile?: string
  approvalsFile?: string
  p0DailyCap?: number
  p1DailyCap?: number
}

/** daemon_kv + 事件最小写面（测试可注入内存实现） */
export interface ProposalImportStore {
  kvGet(key: string): string | null
  kvSet(key: string, value: string): void
  kvDelete?(key: string): void
  appendEvent?(rec: EventRecord): unknown
  listProposalEntries?(): ReadonlyArray<{ key: string; value: string }>
  /** A 专用：仅列举 `proposal.l4.dispatch.*` 精确族（不随通用索引列表膨胀读取） */
  listL4DispatchEntries?(): ReadonlyArray<{ key: string; value: string }>
}

export type ProposalImportOutcome =
  | { kind: 'absent' }
  | { kind: 'busy' }
  | { kind: 'disabled' }
  | { kind: 'killed' }
  | { kind: 'duplicate'; id: string }
  | { kind: 'created'; proposalId: string; issueId: string; dedupeKey: string }
  | { kind: 'skipped'; proposalId: string; reason: 'already-created' }
  | { kind: 'rejected'; proposalId?: string; reason: string }
  | { kind: 'failed'; proposalId?: string; reason: string }

/** 建单桥控制面（runServe 拍边界调用 check()） */
export interface ProposalImportFace {
  check(): Promise<ProposalImportOutcome>
}

/** 组合面传给 L3 的同拍 L2 上下文（同提案优先人工路径） */
export interface ProposalAutoCheckContext {
  l2PendingIds?: ReadonlySet<string>
  l2HandledIds?: ReadonlySet<string>
}

export type ProposalAutoOutcome =
  | { kind: 'absent' }
  | { kind: 'busy' }
  | { kind: 'disabled' }
  | { kind: 'killed' }
  | { kind: 'held'; reason?: string }
  | { kind: 'noop'; reason?: string }
  | { kind: 'blocked'; date?: string; reason: string }
  | { kind: 'done'; date: string; created: number; skipped: number }
  | { kind: 'failed'; date?: string; reason: string }

export interface ProposalAutoFace {
  check(ctx?: ProposalAutoCheckContext): Promise<ProposalAutoOutcome>
}

export type ProposalImportPlatform = Pick<FlowPlatform, 'issues'>

export interface CreatedTicketPayload {
  title: string
  description: string
  type: 'task'
  initialState: '新单'
  level: 0
}

export type ProposalImportIssue = IssueRecord
