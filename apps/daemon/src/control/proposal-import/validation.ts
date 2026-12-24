/**
 * control/proposal-import/validation —— L2 请求/三输入校验、审批验签、内容 hash、描述渲染（task-223）
 *
 * 规则唯一源 = docs/quality/proposal-import-l2.md §2.1（全部条件均满足才建单；任一失败 fail-closed）。
 * 只做纯计算（文件读取/权限/lstat 归 consumer.ts）；密钥与宿主路径不落错误原文。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { sha256Hex } from '@studio-next/core'
import type { ProposalApprovalKey } from './types.ts'
import {
  ADOPT_PRIORITIES,
  APPROVAL_DOMAIN,
  APPROVAL_SCHEMA_VERSION,
  APPROVAL_SIGNING_VERSION,
  APPROVER_ROLES,
  DEDUPE_KEY_RE,
  ISO_TIME_RE,
  KEY_ID_RE,
  PRIORITY_RE,
  PROP_ID_RE,
  type CreatedTicketPayload,
  type ProposalImportRequest,
} from './types.ts'

export const LIMITS = { title: 300, background: 8000, expected: 8000, short: 128, rationale: 4000, reason: 1000, acc: 2000, key: 64, detail: 120 } as const
const HOST_PATH_RE = /(?:\/(?:Users|home|Volumes|private|var|tmp|opt|etc|root|mnt|srv)\/|[A-Za-z]:[\\/])/i
const RISK_LEVELS = new Set(['low', 'medium', 'high'])

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const bounded = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
export const hasHostPath = (s: unknown): boolean => typeof s === 'string' && HOST_PATH_RE.test(s)
const safeText = (v: unknown, max: number): boolean => bounded(v, max) && !hasHostPath(v)

export function safeDetail(d: string): string {
  if (hasHostPath(d)) return 'host-path-detected'
  return d.length > LIMITS.detail ? `${d.slice(0, LIMITS.detail - 3)}...` : d
}

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}

export function approvedContentHash(content: {
  proposal_id: string
  title: string
  source_report: string
  priority: string
  dedupe_key: string
  acceptance_criteria: unknown
}): string {
  return sha256Hex(canonicalJson({
    proposal_id: content.proposal_id,
    title: content.title,
    source_report: content.source_report,
    priority: content.priority,
    dedupe_key: content.dedupe_key,
    acceptance_criteria: content.acceptance_criteria,
  }))
}

export function approvalSigningString(a: {
  actor: string
  approved_at: string
  approved_content_hash: string
  proposal_id: string
  role: string
}): string {
  return `${APPROVAL_DOMAIN}/v${String(APPROVAL_SIGNING_VERSION)}\n${canonicalJson({
    actor: a.actor.trim(),
    approved_at: a.approved_at,
    approved_content_hash: a.approved_content_hash,
    proposal_id: a.proposal_id,
    role: a.role,
  })}`
}

export function verifyHmac(secret: string, message: string, signatureHex: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(signatureHex)) return false
  const expected = createHmac('sha256', secret).update(message, 'utf8').digest()
  let actual: Buffer
  try {
    actual = Buffer.from(signatureHex, 'hex')
  } catch {
    return false
  }
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/** 相对 POSIX 路径白名单（供请求里的 triage/l0 文件引用；禁止绝对/盘符/反斜杠/.. /控制符） */
export function isSafeRelativePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 512) return false
  if (/[\u0000-\u001f\u007f]/.test(p)) return false
  if (p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('://')) return false
  const segs = p.split('/')
  return !segs.some((s) => s === '' || s === '.' || s === '..')
}

export function isSafeControlFileName(p: unknown): p is string {
  return typeof p === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(p) && p !== '.' && p !== '..' && !p.includes('..')
}

export function parseRequest(raw: unknown): { ok: true; request: ProposalImportRequest } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: 'invalid-request' }
  if (!nonEmptyStr(raw['id']) || raw['id'].length > LIMITS.key || hasHostPath(raw['id'])) return { ok: false, reason: 'invalid-request-id' }
  if (!nonEmptyStr(raw['proposal_id']) || !PROP_ID_RE.test(raw['proposal_id'])) return { ok: false, reason: 'invalid-proposal-id' }
  if (!isSafeRelativePath(raw['triage_file']) || !isSafeRelativePath(raw['l0_file'])) return { ok: false, reason: 'invalid-request-path' }
  const requestedAt = raw['requestedAt']
  if (requestedAt !== undefined && (typeof requestedAt !== 'number' || !Number.isFinite(requestedAt))) {
    return { ok: false, reason: 'invalid-request-time' }
  }
  return {
    ok: true,
    request: {
      id: raw['id'].trim(),
      proposal_id: raw['proposal_id'],
      triage_file: raw['triage_file'],
      l0_file: raw['l0_file'],
      ...(requestedAt !== undefined ? { requestedAt } : {}),
    },
  }
}

export interface TriageItem {
  proposal_id: string
  title: string
  priority: string
  source_report: string
  dedupe_key: string
  verdict: string
  rationale: string
  acceptance_criteria?: unknown
  scores?: unknown
  total_score?: number
  source_role?: string
  risk_level?: string
  date?: string
  status?: string
  mechanical?: unknown
  domain?: string
}

export interface L0Record {
  proposal_id: string
  title: string
  background: string
  expected: string
  acceptance_criteria?: unknown
  priority: string
  risk_level: string
  source_report: string
  dedupe_key: string
  source_role: string
  status: string
}

export interface AcceptanceCriterion {
  id: string
  check: string
  evidence: string
}

function parseL0Record(o: Record<string, unknown>): { ok: true; record: L0Record } | { ok: false; reason: string } {
  if (!nonEmptyStr(o['proposal_id']) || !PROP_ID_RE.test(o['proposal_id'])) return { ok: false, reason: 'invalid-proposal-id' }
  if (!nonEmptyStr(o['title'])) return { ok: false, reason: 'missing-title' }
  if (!nonEmptyStr(o['background'])) return { ok: false, reason: 'missing-background' }
  if (!nonEmptyStr(o['expected'])) return { ok: false, reason: 'missing-expected' }
  if (!Array.isArray(o['acceptance_criteria'])) return { ok: false, reason: 'invalid-acceptance-criteria' }
  if (typeof o['priority'] !== 'string' || !PRIORITY_RE.test(o['priority'])) return { ok: false, reason: 'invalid-priority' }
  if (typeof o['risk_level'] !== 'string' || !RISK_LEVELS.has(o['risk_level'])) return { ok: false, reason: 'invalid-risk-level' }
  if (typeof o['source_report'] !== 'string' || !isSafeRelativePath(o['source_report'])) return { ok: false, reason: 'invalid-source-report' }
  if (typeof o['dedupe_key'] !== 'string' || !DEDUPE_KEY_RE.test(o['dedupe_key'])) return { ok: false, reason: 'invalid-dedupe-key' }
  if (!nonEmptyStr(o['source_role'])) return { ok: false, reason: 'missing-source-role' }
  if (typeof o['status'] !== 'string' || o['status'].trim() === '') return { ok: false, reason: 'missing-status' }
  if (!safeText(o['title'], LIMITS.title)) return { ok: false, reason: hasHostPath(o['title']) ? 'host-path-detected' : 'field-too-long' }
  if (!safeText(o['background'], LIMITS.background)) return { ok: false, reason: hasHostPath(o['background']) ? 'host-path-detected' : 'field-too-long' }
  if (!safeText(o['expected'], LIMITS.expected)) return { ok: false, reason: hasHostPath(o['expected']) ? 'host-path-detected' : 'field-too-long' }
  if (!safeText(o['source_role'], LIMITS.key)) return { ok: false, reason: hasHostPath(o['source_role']) ? 'host-path-detected' : 'field-too-long' }
  if (!safeText(o['status'], LIMITS.key)) return { ok: false, reason: hasHostPath(o['status']) ? 'host-path-detected' : 'field-too-long' }
  return {
    ok: true,
    record: {
      proposal_id: o['proposal_id'],
      title: o['title'],
      background: o['background'],
      expected: o['expected'],
      acceptance_criteria: o['acceptance_criteria'],
      priority: o['priority'],
      risk_level: o['risk_level'],
      source_report: o['source_report'],
      dedupe_key: o['dedupe_key'],
      source_role: o['source_role'],
      status: o['status'],
    },
  }
}

export function mergeAcceptance(l0List: unknown, reviewList: unknown): { problems: string[]; merged: AcceptanceCriterion[] } {
  const problems: string[] = []
  const entries = new Map<string, AcceptanceCriterion>()
  const order: string[] = []
  const add = (list: unknown, source: string): void => {
    if (list === undefined) return
    if (!Array.isArray(list)) { problems.push(`${source}:not-array`); return }
    list.forEach((c, i) => {
      if (!isObj(c)) { problems.push(`${source}:${i}:shape`); return }
      const id = nonEmptyStr(c['id']) ? c['id'].trim() : ''
      const check = nonEmptyStr(c['check']) ? c['check'].trim() : ''
      const evidence = nonEmptyStr(c['evidence']) ? c['evidence'].trim() : ''
      if (!id || !check || !evidence) { problems.push(`${source}:${i}:fields`); return }
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(id)) { problems.push(`${source}:${i}:id`); return }
      if ([id, check, evidence].some((s) => hasHostPath(s))) { problems.push(`${source}:${i}:host-path`); return }
      if (!bounded(check, LIMITS.acc) || !bounded(evidence, LIMITS.acc)) { problems.push(`${source}:${i}:field-too-long`); return }
      if (!entries.has(id)) order.push(id)
      entries.set(id, { id, check, evidence })
    })
  }
  add(l0List, 'l0')
  add(reviewList, 'review')
  return { problems, merged: order.map((id) => entries.get(id) as AcceptanceCriterion) }
}

function parseTriageItem(raw: Record<string, unknown>, proposalId: string): { ok: true; item: TriageItem } | { ok: false; reason: string; detail?: string } {
  if (raw['verdict'] !== 'adopt') {
    const v = raw['verdict']
    return { ok: false, reason: 'not-adopt', detail: safeDetail(nonEmptyStr(v) ? v : 'missing-verdict') }
  }
  if (!nonEmptyStr(raw['rationale'])) return { ok: false, reason: 'missing-review-rationale' }
  if (typeof raw['priority'] !== 'string' || !PRIORITY_RE.test(raw['priority']) || !ADOPT_PRIORITIES.has(raw['priority'])) {
    return { ok: false, reason: 'invalid-priority' }
  }
  if (typeof raw['dedupe_key'] !== 'string' || !DEDUPE_KEY_RE.test(raw['dedupe_key'])) return { ok: false, reason: 'invalid-dedupe-key' }
  if (typeof raw['source_report'] !== 'string' || !isSafeRelativePath(raw['source_report'])) return { ok: false, reason: 'invalid-source-report' }
  if (!safeText(raw['title'], LIMITS.title)) return { ok: false, reason: hasHostPath(raw['title']) ? 'host-path-detected' : 'field-too-long' }
  if (!safeText(raw['rationale'], LIMITS.rationale)) return { ok: false, reason: hasHostPath(raw['rationale']) ? 'host-path-detected' : 'field-too-long' }
  if (raw['source_role'] !== undefined && !safeText(raw['source_role'], LIMITS.key)) {
    return { ok: false, reason: hasHostPath(raw['source_role']) ? 'host-path-detected' : 'field-too-long' }
  }
  if (reportProblems(raw['scores']) !== null) return { ok: false, reason: reportProblems(raw['scores']) as string }
  if (!nonEmptyStr(raw['title'])) return { ok: false, reason: 'missing-title' }
  return {
    ok: true,
    item: {
      proposal_id: proposalId,
      title: raw['title'],
      priority: raw['priority'],
      source_report: raw['source_report'],
      dedupe_key: raw['dedupe_key'],
      verdict: 'adopt',
      rationale: raw['rationale'],
      ...(raw['acceptance_criteria'] !== undefined ? { acceptance_criteria: raw['acceptance_criteria'] } : {}),
      ...(raw['scores'] !== undefined ? { scores: raw['scores'] } : {}),
      ...(typeof raw['total_score'] === 'number' && Number.isFinite(raw['total_score']) ? { total_score: raw['total_score'] } : {}),
      ...(typeof raw['source_role'] === 'string' ? { source_role: raw['source_role'] } : {}),
      ...(typeof raw['risk_level'] === 'string' && RISK_LEVELS.has(raw['risk_level']) ? { risk_level: raw['risk_level'] } : {}),
      ...(typeof raw['date'] === 'string' ? { date: raw['date'] } : {}),
      ...(typeof raw['status'] === 'string' ? { status: raw['status'] } : {}),
      ...(raw['mechanical'] !== undefined ? { mechanical: raw['mechanical'] } : {}),
      ...(typeof raw['domain'] === 'string' ? { domain: raw['domain'] } : {}),
    },
  }
}

function reportProblems(scores: unknown): string | null {
  if (scores === undefined) return null
  if (!isObj(scores)) return 'invalid-scores'
  for (const [k, s] of Object.entries(scores)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(k) || !isObj(s)) return 'invalid-scores'
    if (typeof s['score'] !== 'number' || !Number.isFinite(s['score'])) return 'invalid-scores'
    if (typeof s['reason'] === 'string' && s['reason'].length > LIMITS.reason) return 'field-too-long'
    if (hasHostPath(s['reason'])) return 'host-path-detected'
  }
  return null
}

export interface TriageContext {
  item: TriageItem
  reviewer: string | null
}

export function parseTriage(text: string, proposalId: string): { ok: true; triage: TriageContext } | { ok: false; reason: string; detail?: string } {
  let root: unknown
  try { root = JSON.parse(text) } catch { return { ok: false, reason: 'invalid-triage-json' } }
  if (!isObj(root)) return { ok: false, reason: 'invalid-triage' }
  if (root['proposalAutoCreate'] !== undefined && root['proposalAutoCreate'] !== false) {
    return { ok: false, reason: 'proposal-auto-create-forbidden' }
  }
  if (root['schema_version'] !== 'proposal-review-v1') return { ok: false, reason: 'invalid-triage-schema' }
  if (!Array.isArray(root['items'])) return { ok: false, reason: 'invalid-triage-items' }
  if (root['mode'] === 'killed' || (root['killSwitch'] !== undefined && root['killSwitch'] !== false)) {
    return { ok: false, reason: 'killed' }
  }
  const reviewerRaw = root['reviewer']
  if (reviewerRaw !== undefined && !safeText(reviewerRaw, LIMITS.short)) {
    return { ok: false, reason: hasHostPath(reviewerRaw) ? 'host-path-detected' : 'field-too-long' }
  }
  const matched = root['items'].filter((x): x is Record<string, unknown> => isObj(x) && x['proposal_id'] === proposalId)
  if (matched.length > 1) return { ok: false, reason: 'duplicate-proposal-id' }
  if (matched.length === 0) return { ok: false, reason: 'missing-triage-item' }
  const rawItem = matched[0]
  if (rawItem === undefined) return { ok: false, reason: 'missing-triage-item' }
  const parsed = parseTriageItem(rawItem, proposalId)
  if (!parsed.ok) return parsed
  if (parsed.item.dedupe_key === undefined) return { ok: false, reason: 'invalid-dedupe-key' }
  const reviewer = nonEmptyStr(reviewerRaw) ? reviewerRaw.trim() : null
  return { ok: true, triage: { item: parsed.item, reviewer } }
}

export function parseL0(text: string, proposalId: string): { ok: true; record: L0Record } | { ok: false; reason: string } {
  let found: L0Record | undefined
  let matchedError: string | undefined
  const allKeys: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    let o: unknown
    try { o = JSON.parse(line) } catch { continue }
    if (!isObj(o)) continue
    const pid = o['proposal_id']
    if (typeof pid !== 'string') continue
    if (pid === proposalId) {
      if (found !== undefined) return { ok: false, reason: 'duplicate-l0-record' }
      const parsed = parseL0Record(o)
      if (!parsed.ok) { matchedError = parsed.reason; continue }
      found = parsed.record
    } else if (typeof o['dedupe_key'] === 'string' && DEDUPE_KEY_RE.test(o['dedupe_key'])) {
      allKeys.push(o['dedupe_key'])
    }
  }
  if (matchedError !== undefined) return { ok: false, reason: matchedError }
  if (found === undefined) return { ok: false, reason: 'missing-l0-record' }
  if (allKeys.includes(found.dedupe_key)) return { ok: false, reason: 'duplicate-l0-record' }
  return { ok: true, record: found }
}

interface ParsedApprovals {
  approvals: Record<string, unknown>[]
  signers: Map<string, { role: string; key_id: string }>
}

function parseApprovals(text: string): { ok: true; parsed: ParsedApprovals } | { ok: false; reason: string } {
  let root: unknown
  try { root = JSON.parse(text) } catch { return { ok: false, reason: 'invalid-approvals-json' } }
  if (!isObj(root)) return { ok: false, reason: 'invalid-approvals' }
  if (root['schema_version'] !== APPROVAL_SCHEMA_VERSION) return { ok: false, reason: 'invalid-approvals-schema' }
  if (root['domain'] !== APPROVAL_DOMAIN || root['signing_version'] !== APPROVAL_SIGNING_VERSION) {
    return { ok: false, reason: 'invalid-approvals-domain' }
  }
  if (root['proposalImportEnabled'] !== undefined && root['proposalImportEnabled'] !== false) {
    return { ok: false, reason: 'approvals-must-not-enable' }
  }
  if (!Array.isArray(root['approvals'])) return { ok: false, reason: 'invalid-approvals-list' }
  if (!Array.isArray(root['signers']) || root['signers'].length === 0) return { ok: false, reason: 'invalid-signers' }
  const signers = new Map<string, { role: string; key_id: string }>()
  for (let i = 0; i < root['signers'].length; i += 1) {
    const s = root['signers'][i]
    if (!isObj(s) || !nonEmptyStr(s['actor']) || !safeText(s['actor'], LIMITS.short) || typeof s['role'] !== 'string'
      || !APPROVER_ROLES.has(s['role']) || typeof s['key_id'] !== 'string' || !KEY_ID_RE.test(s['key_id'])) {
      return { ok: false, reason: 'invalid-signers' }
    }
    const actor = s['actor'].trim()
    if (signers.has(actor)) return { ok: false, reason: 'duplicate-signer' }
    signers.set(actor, { role: s['role'], key_id: s['key_id'] })
  }
  return { ok: true, parsed: { approvals: root['approvals'].filter(isObj), signers } }
}

function verifyApproval(
  appr: Record<string, unknown>,
  proposalId: string,
  parsed: ParsedApprovals,
  keys: readonly ProposalApprovalKey[],
  people: ReadonlyArray<{ id: string }>,
  now: number,
): { ok: true; actor: string; role: string; approved_at: string; key_id: string; approved_content_hash: string } | { ok: false; reason: string } {
  if (appr['decision'] !== 'approve') return { ok: false, reason: 'approval-not-approved' }
  if (!nonEmptyStr(appr['actor']) || !nonEmptyStr(appr['role']) || typeof appr['role'] !== 'string' || !APPROVER_ROLES.has(appr['role'])) {
    return { ok: false, reason: 'invalid-approval-actor' }
  }
  if (!safeText(appr['actor'], LIMITS.short)) return { ok: false, reason: hasHostPath(appr['actor']) ? 'host-path-detected' : 'field-too-long' }
  if (typeof appr['key_id'] !== 'string' || !KEY_ID_RE.test(appr['key_id'])) return { ok: false, reason: 'invalid-approval-key' }
  if (appr['signature_alg'] !== 'hmac-sha256') return { ok: false, reason: 'invalid-approval-signature-alg' }
  if (typeof appr['approved_at'] !== 'string' || !ISO_TIME_RE.test(appr['approved_at']) || Number.isNaN(Date.parse(appr['approved_at']))) {
    return { ok: false, reason: 'invalid-approval-time' }
  }
  if (typeof appr['signature'] !== 'string' || !/^[0-9a-fA-F]{64}$/.test(appr['signature'])) {
    return { ok: false, reason: 'missing-approval-signature' }
  }
  if (typeof appr['approved_content_hash'] !== 'string' || !/^[0-9a-f]{64}$/.test(appr['approved_content_hash'])) {
    return { ok: false, reason: 'approval-content-hash-mismatch' }
  }
  const actor = appr['actor'].trim()
  const signer = parsed.signers.get(actor)
  if (signer === undefined || signer.role !== appr['role'] || signer.key_id !== appr['key_id']) {
    return { ok: false, reason: 'approval-role-unbound' }
  }
  if (keys.length === 0) return { ok: false, reason: 'missing-approval-key' }
  const key = keys.find((k) => k.keyId === appr['key_id'])
  if (key === undefined) return { ok: false, reason: 'unknown-approval-key' }
  if (key.expiresAt !== undefined && (!Number.isFinite(key.expiresAt) || now > key.expiresAt)) {
    return { ok: false, reason: 'expired-approval-key' }
  }
  if (typeof key.secret !== 'string' || key.secret === '') return { ok: false, reason: 'invalid-approval-key' }
  if (key.actor.trim() !== actor || key.role !== appr['role']) return { ok: false, reason: 'approval-role-unbound' }
  // Lead/制作人为外部审批人：由受控审批密钥（key.actor/keyId/HMAC）与 signers 名单绑定即可，
  // 不要求存在于公司名册 people[]；仅非 lead/producer 角色（若未来存在）才校验名册。
  if (appr['role'] !== 'lead' && appr['role'] !== 'producer' && !people.some((p) => p.id === actor)) {
    return { ok: false, reason: 'approval-actor-not-in-roster' }
  }
  const signing = approvalSigningString({
    actor,
    approved_at: appr['approved_at'],
    approved_content_hash: appr['approved_content_hash'],
    proposal_id: proposalId,
    role: appr['role'] as string,
  })
  if (!verifyHmac(key.secret, signing, appr['signature'])) return { ok: false, reason: 'invalid-approval-signature' }
  return {
    ok: true,
    actor,
    role: appr['role'],
    approved_at: appr['approved_at'],
    key_id: appr['key_id'],
    approved_content_hash: appr['approved_content_hash'],
  }
}


/** 合法 acceptance 标记块（验收闸 parseAcceptanceCriteria 解析；JSON 内转义 <>&，避免闭合注释/控制符） */
function acceptanceMarker(risk: unknown, merged: AcceptanceCriterion[]): string {
  const riskLevel = typeof risk === 'string' && RISK_LEVELS.has(risk) ? risk : 'medium'
  const json = JSON.stringify({ criteria: merged, risk_level: riskLevel, verification_mode: 'code' })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
  return `<!-- acceptance: ${json} -->`
}

export function buildDescription(input: {
  triage: TriageItem
  l0: L0Record
  merged: AcceptanceCriterion[]
  approval: { actor: string; role: string; approved_at: string; approved_content_hash: string }
  reviewer: string | null
  totalScore: number | null
}): string {
  const { triage, l0, merged, approval, reviewer, totalScore } = input
  const scores = isObj(triage.scores)
    ? Object.keys(triage.scores).sort().map((k) => {
      const s = (triage.scores as Record<string, unknown>)[k]
      return isObj(s) ? `- ${k}: ${String(s['score'])}（${typeof s['reason'] === 'string' ? s['reason'].trim() : ''}）` : null
    }).filter((x): x is string => x !== null)
    : []
  const lines = [
    '## 提案',
    `- proposal_id: ${l0.proposal_id}`,
    `- dedupe_key: ${l0.dedupe_key}`,
    `- source_report: ${l0.source_report}`,
    `- priority: ${triage.priority}`,
    `- risk_level: ${l0.risk_level}`,
    `- triage: adopt${reviewer !== null ? `（reviewer: ${reviewer}）` : ''}${totalScore !== null ? ` total_score=${String(totalScore)}` : ''}`,
    '',
    '## 背景',
    l0.background.trim(),
    '',
    '## 期望',
    l0.expected.trim(),
    '',
    '## 验收标准',
    '```json',
    JSON.stringify(merged, null, 2),
    '```',
    acceptanceMarker(triage.risk_level, merged),
    '',
    '## 评审摘要',
    '- verdict: adopt',
    `- rationale: ${triage.rationale.trim()}`,
    ...(scores.length > 0 ? ['### 评分', ...scores] : []),
    '',
    '## 人工确认',
    `- actor: ${approval.actor.trim()}`,
    `- role: ${approval.role}`,
    `- approved_at: ${approval.approved_at}`,
    `- approved_content_hash: ${approval.approved_content_hash}`,
    '',
    '> 初始态=新单；不自动派工/合并/部署。由 daemon 经既有平台网关建单，走正常流程。',
  ]
  return lines.join('\n')
}

export interface ApprovedCandidate {
  proposal_id: string
  dedupe_key: string
  priority: 'P0' | 'P1' | 'P2'
  source_report: string
  triage_ref: string
  approval: { actor: string; role: string; approved_at: string; approved_content_hash: string; key_id: string }
  ticket: CreatedTicketPayload
}

export function analyzeProposal(input: {
  proposalId: string
  triageText: string
  l0Text: string
  approvalsText: string
  keys: readonly ProposalApprovalKey[]
  people: ReadonlyArray<{ id: string }>
  now: number
}): { ok: true; candidate: ApprovedCandidate } | { ok: false; reason: string } {
  const triage = parseTriage(input.triageText, input.proposalId)
  if (!triage.ok) return triage
  const l0 = parseL0(input.l0Text, input.proposalId)
  if (!l0.ok) return l0
  const item = triage.triage.item
  const rec = l0.record
  if (rec.title !== item.title || rec.source_report !== item.source_report || rec.dedupe_key !== item.dedupe_key) {
    return { ok: false, reason: 'triage-l0-mismatch' }
  }
  const parsedApprovals = parseApprovals(input.approvalsText)
  if (!parsedApprovals.ok) return parsedApprovals
  const matching = parsedApprovals.parsed.approvals.filter((a) => a['proposal_id'] === input.proposalId)
  if (matching.length > 1) return { ok: false, reason: 'duplicate-approval' }
  if (matching.length === 0) return { ok: false, reason: 'unconfirmed' }
  const appr = matching[0]
  if (appr === undefined) return { ok: false, reason: 'unconfirmed' }
  const acc = mergeAcceptance(rec.acceptance_criteria, item.acceptance_criteria)
  if (acc.problems.length > 0) return { ok: false, reason: 'invalid-acceptance-criteria' }
  if (acc.merged.length === 0) return { ok: false, reason: 'missing-acceptance-criteria' }
  const expectedHash = approvedContentHash({
    proposal_id: input.proposalId,
    title: rec.title,
    source_report: rec.source_report,
    priority: item.priority,
    dedupe_key: rec.dedupe_key,
    acceptance_criteria: acc.merged,
  })
  if (typeof appr['approved_content_hash'] !== 'string' || appr['approved_content_hash'] !== expectedHash) {
    return { ok: false, reason: 'approval-content-hash-mismatch' }
  }
  const verified = verifyApproval(appr, input.proposalId, parsedApprovals.parsed, input.keys, input.people, input.now)
  if (!verified.ok) return verified
  const ticket: CreatedTicketPayload = {
    title: `[提案] ${rec.proposal_id} ${rec.title}`,
    description: buildDescription({
      triage: item,
      l0: rec,
      merged: acc.merged,
      approval: verified,
      reviewer: triage.triage.reviewer,
      totalScore: item.total_score ?? null,
    }),
    type: 'task',
    initialState: '新单',
    level: 0,
  }
  return {
    ok: true,
    candidate: {
      proposal_id: rec.proposal_id,
      dedupe_key: rec.dedupe_key,
      priority: item.priority as 'P0' | 'P1' | 'P2',
      source_report: rec.source_report,
      triage_ref: input.proposalId,
      approval: {
        actor: verified.actor,
        role: verified.role,
        approved_at: verified.approved_at,
        approved_content_hash: verified.approved_content_hash,
        key_id: verified.key_id,
      },
      ticket,
    },
  }
}

export const analyzeManual = analyzeProposal
export const buildManualDescription = buildDescription
