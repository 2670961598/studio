/**
 * control/proposal-import/approval-keys —— L2 审批密钥受控文件装载（MF-2 接线）
 *
 * 依据：docs/quality/proposal-import-l2.md §8.2/§8.4；review §3-2。
 * 纪律：密钥本体不入仓/不入日志/不入错误消息；默认关零副作用（不读文件）；
 *   开启时缺密钥/文件缺失/格式坏/权限过宽/属主不符/符号链接一律 CONFIG_INVALID 拒启（fail-closed）。
 *   文件权限/属主校验与审批文件同级（常规文件、属主=daemon 运行用户、禁组/其他写）。
 */
import path from 'node:path'
import { readSecureText } from './channel.ts'
import { APPROVER_ROLES, KEY_ID_RE, type ProposalApprovalKey } from './types.ts'

/** 受控密钥文件 env 引用名（值=文件路径；覆盖 daemon.yaml 配置键） */
export const PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV = 'STUDIO_PROPOSAL_IMPORT_APPROVAL_KEYS_FILE'
export const APPROVAL_KEYS_SCHEMA_VERSION = 'proposal-import-approval-keys-v1'
export const APPROVAL_KEYS_MAX_BYTES = 64 * 1024

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeKeyList(input: unknown): { ok: true; keys: ProposalApprovalKey[] } | { ok: false; reason: string } {
  if (!Array.isArray(input) || input.length === 0) return { ok: false, reason: 'empty-or-not-list' }
  const keys: ProposalApprovalKey[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (!isObj(item)) return { ok: false, reason: 'invalid-key-entry' }
    const keyId = item['keyId']
    const secret = item['secret']
    const actorRaw = item['actor']
    const role = item['role']
    const expiresAt = item['expiresAt']
    if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) return { ok: false, reason: 'invalid-key-id' }
    if (seen.has(keyId)) return { ok: false, reason: 'duplicate-key-id' }
    if (typeof secret !== 'string' || secret.length === 0 || secret.length > 4096) return { ok: false, reason: 'invalid-secret' }
    if (typeof actorRaw !== 'string' || actorRaw.trim() === '' || actorRaw.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(actorRaw)) {
      return { ok: false, reason: 'invalid-actor' }
    }
    if (typeof role !== 'string' || !APPROVER_ROLES.has(role)) return { ok: false, reason: 'invalid-role' }
    if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) {
      return { ok: false, reason: 'invalid-expires-at' }
    }
    seen.add(keyId)
    keys.push({
      keyId,
      secret,
      actor: actorRaw.trim(),
      role: role as 'lead' | 'producer',
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    })
  }
  return { ok: true, keys }
}

/** 解析受控密钥文件内容（纯函数；只返回校验后的密钥表，错误不含密钥实体） */
export function parseProposalApprovalKeysDocument(
  text: string,
): { ok: true; keys: ProposalApprovalKey[] } | { ok: false; reason: string } {
  let root: unknown
  try { root = JSON.parse(text) } catch { return { ok: false, reason: 'invalid-json' } }
  if (!isObj(root)) return { ok: false, reason: 'invalid-document' }
  if (root['schema_version'] !== APPROVAL_KEYS_SCHEMA_VERSION) return { ok: false, reason: 'invalid-schema' }
  return normalizeKeyList(root['keys'])
}

/**
 * 组合根密钥解析：默认关=undefined（零文件读取/零日志）；开启时按「编程注入 > env 文件 > 配置键文件」
 * 取密钥，并校验非空/格式/权限；任一失败抛 CONFIG_INVALID 拒启（错误只含分类原因，不含密钥/宿主路径）。
 */
export function resolveProposalImportApprovalKeys(input: {
  enabled: boolean
  injected?: readonly ProposalApprovalKey[] | undefined
  configuredFile?: string | undefined
  rootDir: string
  env?: Record<string, string | undefined>
  log?: (line: string) => void
}): readonly ProposalApprovalKey[] | undefined {
  if (!input.enabled) return undefined
  if (input.injected !== undefined) {
    const checked = normalizeKeyList(input.injected)
    if (!checked.ok) {
      throw new Error(`CONFIG_INVALID/proposal-import-approval-keys-${checked.reason}：审批密钥注入非法（fail-closed 拒启）`)
    }
    return checked.keys
  }
  const env = input.env ?? process.env
  const envFile = env[PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV]
  const source = envFile !== undefined && envFile !== '' ? envFile : input.configuredFile
  if (source === undefined || source.trim() === '') {
    throw new Error(
      'CONFIG_INVALID/proposal-import-approval-keys-missing：L2 提案建单桥已启用但未注入审批密钥' +
        `（需 env ${PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV} 或 daemon.yaml proposalImport.approvalKeysFile 指向受控密钥文件）` +
        '——fail-closed 拒启',
    )
  }
  if (source.length > 1024 || /[\u0000-\u001f\u007f]/.test(source)) {
    throw new Error('CONFIG_INVALID/proposal-import-approval-keys-path-invalid：审批密钥文件路径非法（fail-closed 拒启）')
  }
  const file = path.isAbsolute(source) ? source : path.resolve(input.rootDir, source)
  const read = readSecureText(file, {
    requireNoGroupOtherWrite: true,
    maxBytes: APPROVAL_KEYS_MAX_BYTES,
    label: 'proposal-import-approval-keys',
  })
  if (!read.ok) {
    throw new Error(
      `CONFIG_INVALID/${read.reason}：审批密钥文件不可用` +
        '（需常规文件/非符号链接/属主=daemon 运行用户/权限禁组其他写；fail-closed 拒启）',
    )
  }
  const parsed = parseProposalApprovalKeysDocument(read.text)
  if (!parsed.ok) {
    throw new Error(`CONFIG_INVALID/proposal-import-approval-keys-${parsed.reason}：审批密钥文件格式非法（fail-closed 拒启）`)
  }
  input.log?.(`[proposal-import] 审批密钥已装载：${String(parsed.keys.length)} 把（密钥仅驻内存；不入日志/台账）`)
  return parsed.keys
}
