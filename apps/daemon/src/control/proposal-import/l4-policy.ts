/**
 * control/proposal-import/l4-policy —— 部件 A 纯策略（零 IO/零 LLM）
 *
 * 依据：docs/quality/proposal-import-l4.md v2 §2.2/§2.3/§4.3/§8.1。
 * 覆盖：L3 元数据解析、白名单/硬禁止、验收块可解析、release 请求/记录验签与内容 hash、
 * 派发后实际 diff 路径/变更类型只读检查（新增只读脚本静态规则）；不可判定=不自动。
 */
import { createHash, createHmac } from 'node:crypto'
import { canonicalJson, hasHostPath, verifyHmac } from './validation.ts'
import {
  PROPOSAL_AUTO_DOMAIN_OTHER,
  PROPOSAL_AUTO_HARD_DENIED_DOMAINS,
  PROPOSAL_L4_ALLOWED_DOMAINS,
  PROPOSAL_L4_RELEASE_MAX_TTL_MS,
  PROPOSAL_L4_RELEASE_SIGNING_DOMAIN,
  PROPOSAL_L4_RELEASE_SIGNING_VERSION,
  PROP_ID_RE,
  ISO_TIME_RE,
  DEDUPE_KEY_RE,
  KEY_ID_RE,
  APPROVER_ROLES,
  type ProposalApprovalKey,
} from './types.ts'

export type L4AllowDomain = (typeof PROPOSAL_L4_ALLOWED_DOMAINS)[number]
export type L4HoldReason =
  | 'source-hold-off' | 'l4-off' | 'kill' | 'l4-hold' | 'l3-hold' | 'state-unavailable'
  | 'not-p2' | 'risk-not-low' | 'domain-not-allowed' | 'acceptance-invalid'
  | 'proposal-kind-unrecognized' | 'proposal-kind-feature' | 'metadata-unavailable'
  | 'provenance-ambiguous' | 'unassigned' | 'daily-cap' | 'already-dispatched' | 'already-authorized'
  | 'dispatch-failed' | 'violation-recorded' | 'release-invalid' | 'scope-undecidable'
  | 'path-out-of-scope' | 'script-not-provably-readonly' | 'index-unavailable'

export interface L4Hold { readonly allow: false; readonly reason: string; readonly violation?: boolean }
export interface L4Allow {
  readonly allow: true
  readonly proposalId: string
  readonly domain: string
  readonly mode: 'canary' | 'on'
  readonly assignee: string
  readonly authorizationRef?: string
}
export type L4Eligibility = L4Allow | L4Hold

export interface L4IssueMeta {
  proposalId?: string
  priority?: string
  riskLevel?: string
  domain?: string
  proposalKind?: string
  l3Banner: boolean
  manualBanner: boolean
}

export function parseL4Description(description: string | undefined): L4IssueMeta {
  const desc = typeof description === 'string' ? description : ''
  const out: L4IssueMeta = { l3Banner: false, manualBanner: false }
  for (const raw of desc.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('## 自动建单（L3）')) out.l3Banner = true
    if (line.startsWith('## 人工确认')) out.manualBanner = true
    const m = /^- ([a-z_]+):\s*(.*)$/.exec(line)
    if (m === null) continue
    const key = m[1]
    const val = (m[2] ?? '').trim()
    if (key === 'proposal_id' && PROP_ID_RE.test(val)) out.proposalId = val
    else if (key === 'priority' && /^P[0-3]$/.test(val)) out.priority = val
    else if (key === 'risk_level' && (val === 'low' || val === 'medium' || val === 'high')) out.riskLevel = val
    else if (key === 'domain' && /^[a-z][a-z0-9-]{0,31}$/.test(val)) out.domain = val
    else if (key === 'proposal_kind' && val !== '') out.proposalKind = val
  }
  return out
}

export interface L4IndexMeta {
  proposalId?: string
  priority?: string
  riskLevel?: string
  domain?: string
  proposalKind?: string
  createdBy?: string
}

export function parseL4IndexValue(value: string): L4IndexMeta | undefined {
  let o: unknown
  try { o = JSON.parse(value) } catch { return undefined }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return undefined
  const r = o as Record<string, unknown>
  const str = (k: string): string | undefined => (typeof r[k] === 'string' && r[k].trim() !== '' ? (r[k] as string).trim() : undefined)
  const out: L4IndexMeta = {}
  const pid = str('proposal_id'); if (pid !== undefined) out.proposalId = pid
  const pri = str('priority'); if (pri !== undefined) out.priority = pri
  const risk = str('risk_level'); if (risk !== undefined) out.riskLevel = risk
  const dom = str('domain'); if (dom !== undefined) out.domain = dom
  const kind = str('proposal_kind'); if (kind !== undefined) out.proposalKind = kind
  const by = str('created_by'); if (by !== undefined) out.createdBy = by
  return out
}

/** 验收块可解析且 criteria 非空（与 engine/acceptance/index.ts 同口径的纯检查） */
export function l4AcceptanceValid(description: string | undefined): boolean {
  if (typeof description !== 'string' || description.trim() === '') return false
  const marker = /<!--\s*acceptance\s*:\s*([\s\S]*?)-->/i.exec(description)
  const fenced = /```acceptance\s*\r?\n([\s\S]*?)```/i.exec(description)
  const rawText = marker?.[1] ?? fenced?.[1]
  if (rawText === undefined) return false
  let parsed: unknown
  try { parsed = JSON.parse(rawText.trim()) } catch { return false }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
  const p = parsed as Record<string, unknown>
  if (!Array.isArray(p['criteria']) || p['criteria'].length === 0) return false
  for (const item of p['criteria']) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false
    const c = item as Record<string, unknown>
    if (typeof c['check'] !== 'string' || c['check'].trim() === '') return false
    if (typeof c['evidence'] !== 'string' || c['evidence'].trim() === '') return false
  }
  return true
}

const HARD_DENIED = new Set<string>(PROPOSAL_AUTO_HARD_DENIED_DOMAINS)
const L4_ALLOWED = new Set<string>(PROPOSAL_L4_ALLOWED_DOMAINS)

export function isL4DomainAllowed(domain: string | undefined): boolean {
  if (typeof domain !== 'string' || domain === '' || domain === PROPOSAL_AUTO_DOMAIN_OTHER) return false
  if (HARD_DENIED.has(domain)) return false
  return L4_ALLOWED.has(domain)
}

export interface L4EligibilityInput {
  sourceReason: string
  issue: { id: string; assignee?: string; description?: string }
  index?: L4IndexMeta | undefined
  mode: 'canary' | 'on'
  allowedDomains?: readonly string[]
  release?: { assignee: string; authorizationRef: string } | undefined
}

/** 派发前资格（S 确认 L3 后由 A 判定；不可判定/冲突 fail-closed hold） */
export function evaluateL4Eligibility(input: L4EligibilityInput): L4Eligibility {
  if (input.sourceReason !== 'provenance-l3') return { allow: false, reason: `provenance:${input.sourceReason}` }
  const desc = parseL4Description(input.issue.description)
  const idx = input.index
  if (desc.l3Banner === false && idx?.createdBy !== 'l3-auto') return { allow: false, reason: 'metadata-unavailable' }
  if (idx?.createdBy !== undefined && idx.createdBy !== 'l3-auto' && idx.createdBy !== 'l3') return { allow: false, reason: 'metadata-unavailable' }
  if (idx?.proposalId !== undefined && desc.proposalId !== undefined && idx.proposalId !== desc.proposalId) {
    return { allow: false, reason: 'provenance-ambiguous' }
  }
  const proposalId = idx?.proposalId ?? desc.proposalId
  if (proposalId === undefined || !PROP_ID_RE.test(proposalId)) return { allow: false, reason: 'metadata-unavailable' }
  // 双源不一致 fail-closed（§2.1「相互矛盾→hold」/§11.2「冲突 fail-closed」）：任一双源都存在且不等
  // → provenance-ambiguous；取交集（priority P2、risk low、kind ops 仅两者皆同值或单源无冲突才放行）。
  const conflict = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && a !== b
  if (conflict(desc.priority, idx?.priority) || conflict(desc.riskLevel, idx?.riskLevel) || conflict(desc.proposalKind, idx?.proposalKind)) {
    return { allow: false, reason: 'provenance-ambiguous' }
  }
  const priority = desc.priority ?? idx?.priority
  if (priority !== 'P2') return { allow: false, reason: 'not-p2' }
  const risk = desc.riskLevel ?? idx?.riskLevel
  if (risk !== 'low') return { allow: false, reason: 'risk-not-low' }
  const domain = desc.domain ?? idx?.domain
  if (domain === undefined) return { allow: false, reason: 'domain-not-allowed' }
  if (conflict(desc.domain, idx?.domain)) return { allow: false, reason: 'provenance-ambiguous' }
  const allowed = input.allowedDomains ?? PROPOSAL_L4_ALLOWED_DOMAINS
  if (!isL4DomainAllowed(domain) || !allowed.includes(domain)) return { allow: false, reason: 'domain-not-allowed' }
  const kind = idx?.proposalKind ?? desc.proposalKind
  if (kind === undefined || kind === '') return { allow: false, reason: 'proposal-kind-unrecognized' }
  if (kind === 'feature') return { allow: false, reason: 'proposal-kind-feature' }
  if (kind !== 'ops') return { allow: false, reason: 'proposal-kind-unrecognized' }
  if (!l4AcceptanceValid(input.issue.description)) return { allow: false, reason: 'acceptance-invalid' }
  if (desc.manualBanner || (desc.l3Banner && idx?.createdBy !== undefined && idx.createdBy !== 'l3-auto')) {
    return { allow: false, reason: 'provenance-ambiguous' }
  }
  const ticketAssignee = typeof input.issue.assignee === 'string' ? input.issue.assignee.trim() : ''
  const releaseAssignee = input.release?.assignee.trim() ?? ''
  const assignee = ticketAssignee !== '' ? ticketAssignee : releaseAssignee
  if (assignee === '' || assignee.length > 128 || /[\u0000-\u001f\u007f]/.test(assignee) || hasHostPath(assignee)) {
    return { allow: false, reason: 'unassigned' }
  }
  return {
    allow: true,
    proposalId,
    domain,
    mode: input.mode,
    assignee,
    ...(input.release !== undefined && ticketAssignee === '' ? { authorizationRef: input.release.authorizationRef } : {}),
  }
}

// —— release 请求/记录（一次性 HMAC；唯一人工放行通道） ——

export interface L4ReleasePayload {
  schema_version: typeof import('./types.ts').PROPOSAL_IMPORT_RELEASE_SCHEMA
  ticket: string
  proposal_id: string
  assignee: string
  actor: string
  role: 'lead' | 'producer'
  reason: string
  at: string
  expires_at: string
  nonce: string
  content_hash: string
  key_id: string
}
export interface L4ReleaseRequest extends L4ReleasePayload { signature: string }

const SAFE_TOKEN = /^[^\u0000-\u001f\u007f]{1,256}$/

export function l4ReleaseContentHash(p: Omit<L4ReleasePayload, 'content_hash' | 'key_id'>): string {
  return createHash('sha256').update(canonicalJson({
    ticket: p.ticket, proposal_id: p.proposal_id, assignee: p.assignee, actor: p.actor,
    role: p.role, reason: p.reason, at: p.at, expires_at: p.expires_at, nonce: p.nonce,
  }), 'utf8').digest('hex')
}

export function l4ReleaseSigningString(p: L4ReleasePayload): string {
  return `${PROPOSAL_L4_RELEASE_SIGNING_DOMAIN}/v${String(PROPOSAL_L4_RELEASE_SIGNING_VERSION)}\n${canonicalJson(p)}`
}

export function parseL4ReleaseRequest(raw: unknown): { ok: true; request: L4ReleaseRequest } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'invalid-request' }
  const r = raw as Record<string, unknown>
  if (r['schema_version'] !== 'proposal-import-release-v1') return { ok: false, reason: 'invalid-schema' }
  const str = (k: string): string | undefined => (typeof r[k] === 'string' && r[k].trim() !== '' ? (r[k] as string).trim() : undefined)
  const ticket = str('ticket')
  const proposalId = str('proposal_id')
  const assignee = str('assignee')
  const actor = str('actor')
  const role = str('role')
  const reason = str('reason')
  const at = str('at')
  const expires = str('expires_at')
  const nonce = str('nonce')
  const contentHash = str('content_hash')
  const keyId = str('key_id')
  const signature = typeof r['signature'] === 'string' ? r['signature'] : undefined
  if (!ticket || !proposalId || !PROP_ID_RE.test(proposalId) || !assignee || !actor || !reason || !nonce || !contentHash || !keyId || !at || !expires) {
    return { ok: false, reason: 'missing-field' }
  }
  if (role !== 'lead' && role !== 'producer') return { ok: false, reason: 'unauthorized-role' }
  if (!ISO_TIME_RE.test(at) || !ISO_TIME_RE.test(expires) || Number.isNaN(Date.parse(at)) || Number.isNaN(Date.parse(expires))) {
    return { ok: false, reason: 'invalid-time' }
  }
  if (Date.parse(expires) <= Date.parse(at)) return { ok: false, reason: 'invalid-ttl' }
  if (Date.parse(expires) - Date.parse(at) > PROPOSAL_L4_RELEASE_MAX_TTL_MS) return { ok: false, reason: 'ttl-too-long' }
  if (!KEY_ID_RE.test(keyId)) return { ok: false, reason: 'invalid-key-id' }
  if (!DEDUPE_KEY_RE.test(contentHash)) return { ok: false, reason: 'invalid-content-hash' }
  if (nonce.length < 16 || nonce.length > 256 || !SAFE_TOKEN.test(nonce)) return { ok: false, reason: 'invalid-nonce' }
  if (!SAFE_TOKEN.test(actor) || !SAFE_TOKEN.test(reason) || !SAFE_TOKEN.test(assignee) || !SAFE_TOKEN.test(ticket)) {
    return { ok: false, reason: 'invalid-field' }
  }
  if ([actor, reason, assignee, ticket].some((v) => hasHostPath(v))) return { ok: false, reason: 'host-path-detected' }
  if (!signature || !/^[0-9a-fA-F]{64}$/.test(signature)) return { ok: false, reason: 'missing-signature' }
  const base = {
    schema_version: 'proposal-import-release-v1' as const, ticket, proposal_id: proposalId, assignee,
    actor, role: role as 'lead' | 'producer', reason, at, expires_at: expires, nonce,
  }
  if (l4ReleaseContentHash(base) !== contentHash) return { ok: false, reason: 'content-hash-mismatch' }
  return { ok: true, request: { ...base, content_hash: contentHash, key_id: keyId, signature } }
}

export function verifyL4ReleaseRequest(
  req: L4ReleaseRequest,
  keys: readonly ProposalApprovalKey[],
  now: number,
): { ok: true; key: ProposalApprovalKey; nonceHash: string } | { ok: false; reason: string } {
  if (Date.parse(req.at) > now) return { ok: false, reason: 'not-yet-valid' }
  if (now > Date.parse(req.expires_at)) return { ok: false, reason: 'expired' }
  const key = keys.find((k) => k.keyId === req.key_id)
  if (key === undefined) return { ok: false, reason: 'unknown-key' }
  if (key.expiresAt !== undefined && (!Number.isFinite(key.expiresAt) || now > key.expiresAt)) return { ok: false, reason: 'expired-key' }
  if (key.actor.trim() !== req.actor || key.role !== req.role) return { ok: false, reason: 'actor-role-unbound' }
  if (!APPROVER_ROLES.has(req.role)) return { ok: false, reason: 'unauthorized-role' }
  const { signature, ...payload } = req
  if (!verifyHmac(key.secret, l4ReleaseSigningString(payload), signature)) return { ok: false, reason: 'invalid-signature' }
  const nonceHash = createHash('sha256').update(req.nonce, 'utf8').digest('hex')
  return { ok: true, key, nonceHash }
}

export interface L4ReleaseRecord {
  ticket: string
  proposal_id: string
  assignee: string
  actor: string
  role: 'lead' | 'producer'
  reason: string
  at: string
  expires_at: string
  nonce_hash: string
  authorization_ref: string
  content_hash: string
  key_id: string
  record_signature?: string
}

export function l4ReleaseRecordSigningString(rec: Omit<L4ReleaseRecord, 'record_signature'>): string {
  return `${PROPOSAL_L4_RELEASE_SIGNING_DOMAIN}/v${String(PROPOSAL_L4_RELEASE_SIGNING_VERSION)}/record\n${canonicalJson({
    ticket: rec.ticket, proposal_id: rec.proposal_id, assignee: rec.assignee, actor: rec.actor, role: rec.role,
    reason: rec.reason, at: rec.at, expires_at: rec.expires_at, nonce_hash: rec.nonce_hash,
    authorization_ref: rec.authorization_ref, content_hash: rec.content_hash, key_id: rec.key_id,
  })}`
}

export function signL4ReleaseRecord(rec: Omit<L4ReleaseRecord, 'record_signature'>, key: ProposalApprovalKey): L4ReleaseRecord {
  return { ...rec, record_signature: createHmacSha256Hex(key.secret, l4ReleaseRecordSigningString(rec)) }
}

function createHmacSha256Hex(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex')
}

export function verifyL4ReleaseRecord(
  raw: unknown,
  keys: readonly ProposalApprovalKey[],
  now: number,
  ticket: string,
  proposalId: string,
): { ok: true; assignee: string; authorizationRef: string; nonceHash: string } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'invalid-record' }
  const r = raw as Record<string, unknown>
  const str = (k: string): string | undefined => (typeof r[k] === 'string' && r[k].trim() !== '' ? (r[k] as string).trim() : undefined)
  if (str('ticket') !== ticket || str('proposal_id') !== proposalId) return { ok: false, reason: 'ticket-mismatch' }
  const assignee = str('assignee')
  const actor = str('actor')
  const role = str('role')
  const reason = str('reason')
  const at = str('at')
  const expires = str('expires_at')
  const nonceHash = str('nonce_hash')
  const authRef = str('authorization_ref')
  const contentHash = str('content_hash')
  const keyId = str('key_id')
  const sig = str('record_signature')
  if (!assignee || !actor || !role || !reason || !at || !expires || !nonceHash || !authRef || !contentHash || !keyId || !sig) {
    return { ok: false, reason: 'record-missing-field' }
  }
  if (role !== 'lead' && role !== 'producer') return { ok: false, reason: 'unauthorized-role' }
  if (!ISO_TIME_RE.test(at) || !ISO_TIME_RE.test(expires) || Number.isNaN(Date.parse(at)) || Number.isNaN(Date.parse(expires))) {
    return { ok: false, reason: 'invalid-time' }
  }
  if (now > Date.parse(expires)) return { ok: false, reason: 'expired' }
  const key = keys.find((k) => k.keyId === keyId)
  if (key === undefined) return { ok: false, reason: 'unknown-key' }
  if (key.actor.trim() !== actor || key.role !== role) return { ok: false, reason: 'actor-role-unbound' }
  const unsigned: Omit<L4ReleaseRecord, 'record_signature'> = {
    ticket, proposal_id: proposalId, assignee, actor, role: role as 'lead' | 'producer', reason, at,
    expires_at: expires, nonce_hash: nonceHash, authorization_ref: authRef, content_hash: contentHash, key_id: keyId,
  }
  if (!verifyHmac(key.secret, l4ReleaseRecordSigningString(unsigned), sig)) return { ok: false, reason: 'invalid-record-signature' }
  return { ok: true, assignee, authorizationRef: authRef, nonceHash }
}

// —— 执行后/合并前 diff 路径与变更类型只读检查（表驱动，不可判定=不自动） ——

export interface L4DiffEntry {
  path: string
  status: 'A' | 'M' | 'D' | 'R' | string
  binary?: boolean
  submodule?: boolean
  content?: string
}

export type L4DiffVerdict =
  | { ok: true }
  | { ok: false; kind: 'violation' | 'hold'; reason: string }

const HARD_PATH_RES: RegExp[] = [
  /^AGENTS\.md$/, /^docs\/0[0-7][-_].*/, /^docs\/1[6-9][-_].*/, /^docs\/20[-_].*/,
  /^docs\/quality\/acceptance\.md$/, /^docs\/quality\/proposal-to-implementation-program\.md$/,
  /^docs\/quality\/proposal-import-l[234](-[^/]+)?\.md$/, /^docs\/sentinel-logs\//,
  /^packages\/contract\//, /^packages\/prompt\//,
  /^packages\/store\/.*(?:migration|migrations|schema)/i,
  /^scripts\/guards\//, /^scripts\/verify\//, /^scripts\/ops\/precommit-gate\.mjs$/,
  /^scripts\/ops\/proposal-auto.*\.mjs$/, /^scripts\/ops\/proposal-implement.*\.mjs$/,
  /(^|\/)daemon\.yaml$/, /^\.github\//, /^deploy\//, /^deployment\//,
  /(^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/,
  /(^|\/)(?:secrets?|credentials?|\.env)(?:\/|\.|$)/i,
  /^packages\/store\/src\/schema/, /^packages\/company\/.*(?:org|people|personnel|budget)/i,
]

const TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/
const DOC_ALLOWED_ADD_RE = /^(?:docs\/reports\/|docs\/runbooks\/|docs\/notes\/|docs\/quality\/[^/]+-runbook\.md$)/
const SCRIPT_READONLY_ADD_RE = /^scripts\/ops\/[A-Za-z0-9._-]+\.(?:mjs|js)$/

function pathSafe(p: string): boolean {
  if (p.length === 0 || p.length > 512 || /[\u0000-\u001f\u007f]/.test(p)) return false
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\\') || p.includes('://')) return false
  return !p.split('/').some((s) => s === '' || s === '.' || s === '..')
}

/** 只读脚本静态规则（readonly-ops/observability 新文件必过；不清晰=hold） */
export function checkReadonlyScript(content: string): { ok: true } | { ok: false; reason: string } {
  if (typeof content !== 'string' || content.trim() === '') return { ok: false, reason: 'script-empty-or-undecidable' }
  const forbidden: Array<[RegExp, string]> = [
    [/from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]\s*\)/, 'child-process'],
    [/from\s+['"](?:node:)?(?:net|dgram|vm|v8|module|worker_threads)['"]/, 'dangerous-module'],
    [/\b(?:writeFile|appendFile|rename|unlink|rm|mkdir|rmdir|createWriteStream|copyFile|truncate|chmod|chown)(?:Sync)?\s*\(/, 'fs-write'],
    [/\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(/, 'process-exec'],
    [/\b(?:eval|new\s+Function|Function\s*\()\b/, 'dynamic-code'],
    [/\bimport\s*\(/, 'dynamic-import'],
    [/process\.env\.(?:STUDIO_GATEWAY_SECRET|TAIGA_|MATRIX_|STUDIO_PROPOSAL)/, 'secret-env'],
    [/\b(?:ledger\.|\.kvSet\s*\(|\.appendEvent\s*\(|issues\.create\s*\(|issues\.setField\s*\(|deploy\s*\(|restart\s*\()/, 'write-api'],
    [/\b(?:fetch|https?\.request)\s*\([^)]*(?:method\s*:\s*['"](?:POST|PUT|PATCH|DELETE))/i, 'network-write'],
    [/\.listen\s*\(/, 'socket-listen'],
  ]
  for (const [re, code] of forbidden) if (re.test(content)) return { ok: false, reason: code }
  const fsRead = /from\s+['"](?:node:)?fs['"]/.test(content)
  if (fsRead && /\bopen(?:Sync)?\s*\([^)]*['"](?:w|a|r\+|w\+|a\+)/.test(content)) return { ok: false, reason: 'fs-open-write' }
  return { ok: true }
}

export function evaluateL4Diff(domain: string, entries: readonly L4DiffEntry[]): L4DiffVerdict {
  if (!isL4DomainAllowed(domain)) return { ok: false, kind: 'hold', reason: 'domain-not-allowed' }
  if (!Array.isArray(entries) || entries.length === 0) return { ok: false, kind: 'hold', reason: 'scope-undecidable' }
  if (entries.length > 200) return { ok: false, kind: 'hold', reason: 'scope-undecidable' }
  for (const e of entries) {
    if (!pathSafe(e.path)) return { ok: false, kind: 'violation', reason: 'path-out-of-scope' }
    if (e.binary === true || e.submodule === true) return { ok: false, kind: 'hold', reason: 'scope-undecidable' }
    if (e.status !== 'A' && e.status !== 'M') return { ok: false, kind: 'violation', reason: 'out-of-scope' }
    for (const re of HARD_PATH_RES) if (re.test(e.path)) return { ok: false, kind: 'violation', reason: 'out-of-scope' }
    if (e.path.startsWith('scripts/') && e.status !== 'A') return { ok: false, kind: 'violation', reason: 'out-of-scope' }
    if (domain === 'docs') {
      if (!DOC_ALLOWED_ADD_RE.test(e.path)) return { ok: false, kind: 'hold', reason: 'path-out-of-scope' }
      if (e.status !== 'A') return { ok: false, kind: 'hold', reason: 'path-out-of-scope' }
    } else if (domain === 'tests') {
      if (!TEST_FILE_RE.test(e.path)) return { ok: false, kind: 'hold', reason: 'path-out-of-scope' }
      if (e.status !== 'A') return { ok: false, kind: 'violation', reason: 'out-of-scope' }
    } else if (domain === 'readonly-ops' || domain === 'observability') {
      if (e.path.startsWith('docs/reports/') && e.status === 'A') continue
      if (!SCRIPT_READONLY_ADD_RE.test(e.path)) return { ok: false, kind: 'hold', reason: 'path-out-of-scope' }
      if (e.status !== 'A') return { ok: false, kind: 'violation', reason: 'out-of-scope' }
      if (typeof e.content !== 'string') return { ok: false, kind: 'hold', reason: 'scope-undecidable' }
      const check = checkReadonlyScript(e.content)
      if (!check.ok) return { ok: false, kind: 'hold', reason: 'script-not-provably-readonly' }
    } else {
      return { ok: false, kind: 'hold', reason: 'domain-not-allowed' }
    }
  }
  return { ok: true }
}
