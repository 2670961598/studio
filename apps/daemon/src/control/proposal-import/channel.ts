/**
 * control/proposal-import/channel —— L2 控制面文件通道（复用 control/channel 协议）
 *
 * 协议：请求原子写 → 拍边界 daemon 分类读取（lstat owner/mode/常规文件）→ 消费改名 .consume →
 * 回执原子写；请求 id + daemon_kv proposal.import.lastSeenId 去重（同 stop-channel 先例）。
 */
import { defineControlChannel, type ControlRequestRead } from '../channel/protocol.ts'
import { controlFileOf } from '../channel/paths.ts'
import { lstatOutcome, readTextOutcome } from '../channel/file-io.ts'
import {
  MAX_FILE_BYTES,
  PROPOSAL_IMPORT_CONSUMED_FILE,
  PROPOSAL_IMPORT_REQUEST_FILE,
  PROPOSAL_IMPORT_RESULT_FILE,
  type ProposalImportRequest,
  type ProposalImportResult,
} from './types.ts'

function decodeResult(raw: Record<string, unknown>): ProposalImportResult | undefined {
  const id = raw['id']
  if (typeof id !== 'string' || id === '') return undefined
  const status = raw['status']
  return {
    id,
    ok: raw['ok'] === true,
    status: status === 'created' || status === 'rejected' || status === 'skipped' || status === 'failed' ? status : 'failed',
    ...(typeof raw['proposal_id'] === 'string' ? { proposal_id: raw['proposal_id'] } : {}),
    ...(typeof raw['issue_id'] === 'string' ? { issue_id: raw['issue_id'] } : {}),
    ...(typeof raw['reason'] === 'string' ? { reason: raw['reason'] } : {}),
  }
}

const DEFAULT_CHANNEL = defineControlChannel<ProposalImportRequest, ProposalImportResult>({
  files: {
    request: PROPOSAL_IMPORT_REQUEST_FILE,
    result: PROPOSAL_IMPORT_RESULT_FILE,
    consumed: PROPOSAL_IMPORT_CONSUMED_FILE,
  },
  decodeResult,
  requestMode: 0o600,
  resultMode: 0o600,
})

function channelFor(requestFile: string): ReturnType<typeof defineControlChannel<ProposalImportRequest, ProposalImportResult>> {
  if (requestFile === PROPOSAL_IMPORT_REQUEST_FILE) return DEFAULT_CHANNEL
  return defineControlChannel<ProposalImportRequest, ProposalImportResult>({
    files: {
      request: requestFile,
      result: PROPOSAL_IMPORT_RESULT_FILE,
      consumed: `${requestFile}.consume`,
    },
    decodeResult,
    requestMode: 0o600,
    resultMode: 0o600,
  })
}

/** 请求文件绝对路径（`<rootDir>/control/<requestFile>`） */
export function proposalImportRequestFile(rootDir: string, requestFile?: string): string {
  return controlFileOf(rootDir, requestFile ?? PROPOSAL_IMPORT_REQUEST_FILE)
}

/** CLI/ops/test 侧：原子写建单请求 */
export function writeProposalImportRequest(rootDir: string, request: ProposalImportRequest, requestFile?: string): void {
  channelFor(requestFile ?? PROPOSAL_IMPORT_REQUEST_FILE).writeRequest(rootDir, request)
}

/** daemon 侧：分类读请求（不解析） */
export function readProposalImportRequestRaw(rootDir: string, requestFile?: string): ControlRequestRead {
  return channelFor(requestFile ?? PROPOSAL_IMPORT_REQUEST_FILE).readRequest(rootDir)
}

/** daemon 侧：消费请求（原子改名 .consume；失败=false 不抛，去重位由 kv 兜底） */
export function consumeProposalImportRequest(rootDir: string, requestFile?: string): boolean {
  return channelFor(requestFile ?? PROPOSAL_IMPORT_REQUEST_FILE).consumeRequest(rootDir)
}

export function writeProposalImportResult(rootDir: string, result: ProposalImportResult, requestFile?: string): void {
  channelFor(requestFile ?? PROPOSAL_IMPORT_REQUEST_FILE).writeResult(rootDir, result)
}

export function readProposalImportResult(rootDir: string, id?: string, requestFile?: string): ProposalImportResult | undefined {
  return channelFor(requestFile ?? PROPOSAL_IMPORT_REQUEST_FILE).readResult(rootDir, id)
}

export type SecureRead =
  | { ok: true; text: string }
  | { ok: false; kind: 'absent' | 'problem' | 'rejected'; reason: string }

export interface SecureReadOptions {
  maxBytes?: number
  /** true=另外强制禁组/其他写（审批文件 0600/0640 类；request 同） */
  requireNoGroupOtherWrite?: boolean
  label?: string
}

/**
 * lstat 安全读：必须常规文件（非符号链接）、属主=当前运行用户、大小有界；
 * requireNoGroupOtherWrite=true 时 mode 禁组/其他写。错误分类不冒充 absent。
 */
export function readSecureText(file: string, opts: SecureReadOptions = {}): SecureRead {
  const label = opts.label ?? '文件'
  const st = lstatOutcome(file)
  if (st.kind === 'absent') return { ok: false, kind: 'absent', reason: `${label}-absent` }
  if (st.kind === 'problem') return { ok: false, kind: 'problem', reason: `${label}-${st.problem.errorClass}` }
  if (st.stat.isSymbolicLink() || !st.stat.isFile()) return { ok: false, kind: 'rejected', reason: `${label}-not-regular-file` }
  if (typeof process.getuid === 'function' && st.stat.uid !== process.getuid()) {
    return { ok: false, kind: 'rejected', reason: `${label}-owner-mismatch` }
  }
  if (opts.requireNoGroupOtherWrite === true && (st.stat.mode & 0o022) !== 0) {
    return { ok: false, kind: 'rejected', reason: `${label}-permissions-too-wide` }
  }
  if (st.stat.size > (opts.maxBytes ?? MAX_FILE_BYTES)) return { ok: false, kind: 'rejected', reason: `${label}-too-large` }
  const read = readTextOutcome(file)
  if (read.kind === 'ok') return { ok: true, text: read.text }
  if (read.kind === 'absent') return { ok: false, kind: 'absent', reason: `${label}-absent` }
  return { ok: false, kind: 'problem', reason: `${label}-${read.problem.errorClass}` }
}
