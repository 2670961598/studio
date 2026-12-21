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

/** L2 四重开关（默认全关；proposalAutoCreate 必须严格 false，不可绕过） */
export interface ProposalImportSwitches {
  programEnabled: boolean
  l2: boolean
  importEnabled: boolean
  proposalAutoCreate: boolean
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
  appendEvent?(rec: EventRecord): unknown
  listProposalEntries?(): ReadonlyArray<{ key: string; value: string }>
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

export type ProposalImportPlatform = Pick<FlowPlatform, 'issues'>

export interface CreatedTicketPayload {
  title: string
  description: string
  type: 'task'
  initialState: '新单'
  level: 0
}

export type ProposalImportIssue = IssueRecord
