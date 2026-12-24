/**
 * control/proposal-import —— L2 人工确认建单桥（task-223）测试
 *
 * 覆盖：配置缺省关/feature off/kill/未确认/非 adopt/缺验收/重复/并发/坏签名/未知 keyId/
 * 审批文件权限/成功建单+索引/失败不写索引/日帽超限/不 assign 不 approve/PATROL 审计。
 * 所有 fixture 路径运行时拼接（tmpdir），不使用宿主绝对路径。
 */
import { createHmac } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { EventRecord, FlowPlatform, IssueCreate, IssueRecord } from '@studio-next/contract'
import { DEFAULT_FLOW_TABLE, resolveTicketFlow } from '@studio-next/core'
import { parseDaemonConfig } from '../../../src/assembly/serve/config.ts'
import { evaluateDispatchAcceptance, parseAcceptanceCriteria } from '../../../src/engine/acceptance/index.ts'
import {
  approvalSigningString,
  approvedContentHash,
  createProposalImportFace,
  isProposalKillEngaged,
  PROPOSAL_IMPORT_APPROVALS_FILE,
  PROPOSAL_IMPORT_LAST_SEEN_KV_KEY,
  PROPOSAL_IMPORT_REQUEST_FILE,
  PROPOSAL_KILL_KV_KEY,
  proposalImportRequestFile,
  writeProposalImportRequest,
  type ProposalApprovalKey,
  type ProposalImportDeps,
  type ProposalImportSwitches,
  type ProposalImportStore,
} from '../../../src/control/proposal-import/index.ts'

const TMP: string[] = []
afterAll(() => {
  for (const d of TMP) rmSync(d, { recursive: true, force: true })
})

const COMPANY = 'demo'
const PID = 'PROP-20261218-02'
const TITLE = 'low 档 sources 化'
const SOURCE_REPORT = 'reports/proposals/plan.md'
const KEY_ID = 'k-0123456789abcdef'
const ACTOR = 'PRODUCER-0'
const SECRET = 's'.repeat(32)
const NOW = Date.parse('2026-12-18T12:30:00Z')
const DEDUPE = 'a'.repeat(64)

interface CaseOver {
  l0Criteria?: unknown[]
  reviewCriteria?: unknown[]
  verdict?: string
  priority?: string
  approvals?: Record<string, unknown>[]
  signers?: Record<string, unknown>[]
  keys?: ProposalApprovalKey[]
  switches?: Partial<ProposalImportSwitches>
  kv?: Record<string, string>
  createThrows?: boolean
  keyId?: string
  signatureOverride?: string
  approvalsMode?: number
  noApprovalsFile?: boolean
  people?: Array<{ id: string }>
  role?: string
  id?: string
  pid?: string
  triageRiskLevel?: string | null
  listIssues?: IssueRecord[]
}

function makeFixture(over: CaseOver = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-daemon-'))
  TMP.push(dir)
  const rootDir = path.join(dir, 'root')
  const companyDir = path.join(dir, 'company')
  mkdirSync(path.join(rootDir, 'control'), { recursive: true })
  mkdirSync(path.join(companyDir, 'control'), { recursive: true })
  mkdirSync(path.join(companyDir, 'reports', 'proposals'), { recursive: true })
  const pid = over.pid ?? PID
  const title = TITLE
  const priority = over.priority ?? 'P0'
  const l0 = {
    proposal_id: pid, source_role: 'PLN', title,
    background: '背景：降低失血面', expected: '期望：healthz routing.sources 出 low',
    acceptance_criteria: over.l0Criteria ?? [], priority, risk_level: 'low',
    source_report: SOURCE_REPORT, dedupe_key: DEDUPE, status: 'pending-info',
  }
  const reviewCriteria = over.reviewCriteria ?? [
    { id: 'A1', check: 'healthz routing.sources 含 low', evidence: '只读 healthz 输出' },
  ]
  const item = {
    proposal_id: pid, source_role: 'PLN', title, priority,
    ...(over.triageRiskLevel === null ? {} : { risk_level: over.triageRiskLevel ?? 'low' }),
    source_report: SOURCE_REPORT, dedupe_key: DEDUPE, status: 'pending-info',
    verdict: over.verdict ?? 'adopt', total_score: 9, rationale: '直击失血面且验收可测',
    acceptance_criteria: reviewCriteria,
  }
  const triage = {
    schema_version: 'proposal-review-v1', date: '2026-12-18', mode: 'observe', reviewer: 'PR-1',
    proposalAutoCreate: false, killSwitch: false, items: [item],
  }
  const merged = [
    ...(over.l0Criteria ?? []).filter((c) => !reviewCriteria.some((r) => (r as { id?: string }).id === (c as { id?: string }).id)),
    ...reviewCriteria,
  ]
  const hash = approvedContentHash({
    proposal_id: pid, title, source_report: SOURCE_REPORT, priority, dedupe_key: DEDUPE,
    acceptance_criteria: merged,
  })
  const keyId = over.keyId ?? KEY_ID
  const actor = ACTOR
  const role = over.role ?? 'producer'
  const approvedAt = '2026-12-18T12:00:00Z'
  const signature = over.signatureOverride ?? (awaitHmac(SECRET, approvalSigningString({
    actor, approved_at: approvedAt, approved_content_hash: hash, proposal_id: pid, role,
  })))
  const approval = {
    proposal_id: pid, decision: 'approve', actor, role, approved_at: approvedAt,
    approved_content_hash: hash, signature_alg: 'hmac-sha256', key_id: keyId, signature,
  }
  const approvalsRoot = {
    schema_version: 'proposal-import-approvals-v2',
    domain: 'studio-next/proposal-import/approval',
    signing_version: 1,
    proposalImportEnabled: false,
    signers: over.signers ?? [{ actor, role, key_id: keyId }],
    approvals: over.approvals ?? [approval],
  }
  writeFileSync(path.join(companyDir, 'reports', 'proposals', 'triage-2026-12-18.json'), JSON.stringify(triage, null, 2))
  writeFileSync(path.join(companyDir, 'reports', 'proposals', 'l0.jsonl'), `${JSON.stringify(l0)}\n`)
  if (over.noApprovalsFile !== true) {
    const approvalsPath = path.join(companyDir, 'control', PROPOSAL_IMPORT_APPROVALS_FILE)
    writeFileSync(approvalsPath, JSON.stringify(approvalsRoot, null, 2), { mode: 0o600 })
    chmodSync(approvalsPath, over.approvalsMode ?? 0o600)
  }
  const id = over.id ?? 'req-001'
  writeProposalImportRequest(rootDir, {
    id, proposal_id: pid,
    triage_file: 'reports/proposals/triage-2026-12-18.json',
    l0_file: 'reports/proposals/l0.jsonl',
  })
  const created: IssueCreate[] = []
  const events: EventRecord[] = []
  let createImpl: (input: IssueCreate) => Promise<IssueRecord> = async (input) => {
    if (over.createThrows === true) throw new Error('gateway rejected')
    created.push(input)
    return {
      id: `T-${created.length}`, title: input.title, state: input.initialState ?? '新单',
      ...(input.description !== undefined ? { description: input.description } : {}),
      type: input.type ?? 'task', updated: new Date(NOW).toISOString(),
    }
  }
  const platform = {
    issues: {
      create: (input: IssueCreate) => createImpl(input),
      list: async () => over.listIssues ?? ([] as IssueRecord[]),
    },
  } as unknown as FlowPlatform
  const kv = new Map<string, string>(Object.entries(over.kv ?? {}))
  const store: ProposalImportStore = {
    kvGet: (key) => kv.get(key) ?? null,
    kvSet: (key, value) => { kv.set(key, value) },
    appendEvent: (rec) => { events.push(rec) },
    listProposalEntries: () => [...kv.entries()].map(([key, value]) => ({ key, value })),
  }
  const keys: readonly ProposalApprovalKey[] = over.keys ?? [{ keyId: KEY_ID, secret: SECRET, actor: ACTOR, role: role === 'lead' ? 'lead' : 'producer' }]
  const switches: ProposalImportSwitches = {
    programEnabled: true, l2: true, importEnabled: true, proposalAutoCreate: 'false',
    ...over.switches,
  }
  const deps: ProposalImportDeps = {
    switches, rootDir, companyDir, company: COMPANY, platform, store,
    clock: () => NOW, makeId: () => '01J00000000000000000000000', log: () => {},
    approvalKeys: keys, people: () => over.people ?? [{ id: ACTOR }],
    auditActor: ACTOR, auditDeptFallback: 'HQ',
  }
  const face = createProposalImportFace(deps)
  return {
    dir, rootDir, companyDir, companyDirPath: companyDir, kv, store, deps, face, created, events,
    requestId: id,
    setCreateImpl: (fn: (input: IssueCreate) => Promise<IssueRecord>) => { createImpl = fn },
    approvalsPath: path.join(companyDir, 'control', PROPOSAL_IMPORT_APPROVALS_FILE),
  }
}

function awaitHmac(secret: string, message: string): string {
  // 测试侧独立生成签名（生产消费侧仅验签；算法同 dry-run 规范串）
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex')
}

describe('L2 配置与开关默认关', () => {
  it('config-types 缺省全关：proposalProgram.enabled/l2=false、proposal.import.enabled=false、proposalAutoCreate=false 枚举', () => {
    const cfg = parseDaemonConfig('company: demo')
    expect(cfg.proposalProgram).toEqual({ enabled: false, l2: false, autoCreateDailyCap: 3, autoImplementDailyCap: 1 })
    expect(cfg.proposalImport.enabled).toBe(false)
    expect(cfg.proposalAutoCreate).toBe('false')
    expect(cfg.proposalImport.p0DailyCap).toBe(1)
    expect(cfg.proposalImport.p1DailyCap).toBe(2)
  })

  it('配置键可解析（点号键）且请求/审批路径可配；坏文件名拒绝', () => {
    const cfg = parseDaemonConfig([
      'company: demo',
      'proposalProgram.enabled: true',
      'proposalProgram.l2: true',
      'proposal.import.enabled: true',
      'proposalAutoCreate: false',
      'proposalImport.p0DailyCap: 1',
      'proposalImport.p1DailyCap: 2',
      'proposalImport.requestFile: proposal-import.request.json',
      'proposalImport.approvalsFile: proposal-import.approvals.json',
    ].join('\n'))
    expect(cfg.proposalProgram).toEqual({ enabled: true, l2: true, autoCreateDailyCap: 3, autoImplementDailyCap: 1 })
    expect(cfg.proposalImport.enabled).toBe(true)
    expect(cfg.proposalAutoCreate).toBe('false')
    expect(() => parseDaemonConfig('company: demo\nproposalImport.requestFile: ../escape.json')).toThrow()
  })

  it('kill 语义 fail-closed：仅缺省/空串/明确 false 未置位，其余未知态一律停机', () => {
    expect(isProposalKillEngaged(null)).toBe(false)
    expect(isProposalKillEngaged('')).toBe(false)
    expect(isProposalKillEngaged('false')).toBe(false)
    expect(isProposalKillEngaged('1')).toBe(true)
    expect(isProposalKillEngaged('true')).toBe(true)
    expect(isProposalKillEngaged('weird')).toBe(true)
  })

  it('feature off：开关任一不满足=零平台调用零索引（bool true 改为配置解析期拒启）', async () => {
    for (const sw of [
      { programEnabled: false },
      { l2: false },
      { importEnabled: false },
    ]) {
      const f = makeFixture({ switches: sw })
      const out = await f.face.check()
      expect(out.kind).toBe('disabled')
      expect(f.created.length).toBe(0)
      expect(f.kv.size).toBe(0)
    }
  })

  it('缺 approvals 文件=unconfirmed（不建单）', async () => {
    const f = makeFixture({ noApprovalsFile: true })
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'rejected', reason: 'unconfirmed' })
    expect(f.created.length).toBe(0)
  })
})

describe('L2 消费前置条件 fail-closed', () => {
  it('kill=1 热停：不读不建不改索引', async () => {
    const f = makeFixture({ kv: { [PROPOSAL_KILL_KV_KEY]: '1' } })
    expect((await f.face.check()).kind).toBe('killed')
    expect(f.created.length).toBe(0)
    expect(f.kv.get(PROPOSAL_IMPORT_LAST_SEEN_KV_KEY)).toBeUndefined()
    expect(existsSync(proposalImportRequestFile(f.rootDir))).toBe(true)
  })

  it('非 adopt（reject/pending-info）=not-adopt 拒绝并消费留痕', async () => {
    for (const verdict of ['reject', 'pending-info']) {
      const f = makeFixture({ verdict })
      const out = await f.face.check()
      expect(out).toMatchObject({ kind: 'rejected', reason: 'not-adopt' })
      expect(f.created.length).toBe(0)
      expect(existsSync(proposalImportRequestFile(f.rootDir))).toBe(false)
      expect(existsSync(proposalImportRequestFile(f.rootDir).replace(PROPOSAL_IMPORT_REQUEST_FILE, `${PROPOSAL_IMPORT_REQUEST_FILE}.consume`))).toBe(true)
    }
  })

  it('缺验收（L0 空 + review 空）=missing-acceptance-criteria', async () => {
    const f = makeFixture({ l0Criteria: [], reviewCriteria: [] })
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'rejected', reason: 'missing-acceptance-criteria' })
    expect(f.created.length).toBe(0)
  })

  it('坏签名 / 未知 keyId / 名单未绑定 / 时刻非法 均 fail-closed', async () => {
    const badSig = makeFixture({ signatureOverride: 'b'.repeat(64) })
    expect(await badSig.face.check()).toMatchObject({ kind: 'rejected', reason: 'invalid-approval-signature' })
    expect(badSig.created.length).toBe(0)

    const unknown = makeFixture({
      keyId: 'k-ffffffffffffffff',
      signers: [{ actor: ACTOR, role: 'producer', key_id: 'k-ffffffffffffffff' }],
      keys: [{ keyId: KEY_ID, secret: SECRET, actor: ACTOR, role: 'producer' }],
    })
    expect(await unknown.face.check()).toMatchObject({ kind: 'rejected', reason: 'unknown-approval-key' })
    expect(unknown.created.length).toBe(0)

    const unbound = makeFixture({
      signers: [{ actor: ACTOR, role: 'lead', key_id: KEY_ID }],
    })
    expect(await unbound.face.check()).toMatchObject({ kind: 'rejected', reason: 'approval-role-unbound' })
    expect(unbound.created.length).toBe(0)

    const badTime = makeFixture({ approvals: [{ ...baseApproval(), approved_at: 'not-a-time' }] })
    expect(await badTime.face.check()).toMatchObject({ kind: 'rejected', reason: 'invalid-approval-time' })
    expect(badTime.created.length).toBe(0)

    const actorKeyMismatch = makeFixture({
      keys: [{ keyId: KEY_ID, secret: SECRET, actor: 'OTHER-1', role: 'producer' }],
    })
    expect(await actorKeyMismatch.face.check()).toMatchObject({ kind: 'rejected', reason: 'approval-role-unbound' })
    expect(actorKeyMismatch.created.length).toBe(0)

    const actorNotInSigners = makeFixture({
      signers: [{ actor: 'OTHER-1', role: 'producer', key_id: KEY_ID }],
    })
    expect(await actorNotInSigners.face.check()).toMatchObject({ kind: 'rejected', reason: 'approval-role-unbound' })
    expect(actorNotInSigners.created.length).toBe(0)

    const actorNotInKeys = makeFixture({
      signers: [{ actor: 'OTHER-1', role: 'producer', key_id: KEY_ID }],
      approvals: [{ ...baseApproval(), actor: 'OTHER-1' }],
    })
    expect(await actorNotInKeys.face.check()).toMatchObject({ kind: 'rejected', reason: 'approval-role-unbound' })
    expect(actorNotInKeys.created.length).toBe(0)
  })

  it('外部 Lead/制作人（不在公司名册）可按受控密钥+signers 通过建单；名册内 actor 仍可通过', async () => {
    for (const role of ['producer', 'lead']) {
      const external = makeFixture({ role, people: [{ id: 'OTHER-1' }] })
      expect(await external.face.check()).toMatchObject({ kind: 'created', proposalId: PID, issueId: 'T-1' })
      expect(external.created.length).toBe(1)
    }
    const inRoster = makeFixture({ people: [{ id: ACTOR }] })
    expect(await inRoster.face.check()).toMatchObject({ kind: 'created', proposalId: PID, issueId: 'T-1' })
    expect(inRoster.created.length).toBe(1)
  })

  it('审批文件权限过宽（组/其他写）=rejected 不建单', async () => {
    const f = makeFixture({ approvalsMode: 0o666 })
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'rejected', reason: 'approvals-permissions-too-wide' })
    expect(f.created.length).toBe(0)
  })

  it('重复审批记录=duplicate-approval', async () => {
    const a = baseApproval()
    const f = makeFixture({ approvals: [a, a] })
    expect(await f.face.check()).toMatchObject({ kind: 'rejected', reason: 'duplicate-approval' })
    expect(f.created.length).toBe(0)
  })

  it('重复请求（同 proposal/dedupe 已建）=already-created 跳过且不再建单', async () => {
    const f = makeFixture()
    expect((await f.face.check()).kind).toBe('created')
    expect(f.created.length).toBe(1)
    writeProposalImportRequest(f.rootDir, {
      id: 'req-002', proposal_id: PID,
      triage_file: 'reports/proposals/triage-2026-12-18.json',
      l0_file: 'reports/proposals/l0.jsonl',
    })
    const second = await f.face.check()
    expect(second).toMatchObject({ kind: 'skipped', proposalId: PID, reason: 'already-created' })
    expect(f.created.length).toBe(1)
  })

  it('平台二次校验按整行精确匹配：已有同 id 行=already-created 且索引指向既有单', async () => {
    const existing: IssueRecord = {
      id: 'T-EXIST', title: 'x', state: '新单', type: 'task', updated: new Date(NOW).toISOString(),
      description: `- proposal_id: ${PID}\n`,
    }
    const f = makeFixture({ listIssues: [existing] })
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'skipped', proposalId: PID, reason: 'already-created' })
    expect(f.created.length).toBe(0)
    expect((JSON.parse(f.kv.get(`proposal.${PID}`) ?? 'null') as Record<string, unknown>)['issue_id']).toBe('T-EXIST')
    expect((JSON.parse(f.kv.get(`proposal.seen.${DEDUPE}`) ?? 'null') as Record<string, unknown>)['issue_id']).toBe('T-EXIST')
  })

  it('平台二次校验无子串误判：已有 ...-210 不命中新 ...-21（建新单且索引指向新单）', async () => {
    const newPid = 'PROP-20261218-21'
    const existing: IssueRecord = {
      id: 'T-EXIST-20', title: 'x', state: '新单', type: 'task', updated: new Date(NOW).toISOString(),
      description: '- proposal_id: PROP-20261218-210\n',
    }
    const f = makeFixture({ pid: newPid, listIssues: [existing] })
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'created', proposalId: newPid, issueId: 'T-1' })
    expect(f.created.length).toBe(1)
    expect((JSON.parse(f.kv.get(`proposal.${newPid}`) ?? 'null') as Record<string, unknown>)['issue_id']).toBe('T-1')
    expect((JSON.parse(f.kv.get(`proposal.seen.${DEDUPE}`) ?? 'null') as Record<string, unknown>)['issue_id']).toBe('T-1')
  })

  it('并发：同一拍并发 check 仅一个执行，第二个 busy 且只建一单', async () => {
    const f = makeFixture()
    let release: (rec: IssueRecord) => void = () => {}
    f.setCreateImpl((input) => {
      f.created.push(input)
      return new Promise<IssueRecord>((resolve) => {
        release = resolve
      })
    })
    const p1 = f.face.check()
    const p2 = await f.face.check()
    expect(p2.kind).toBe('busy')
    await Promise.resolve()
    release({
      id: 'T-1', title: 'x', state: '新单', type: 'task', updated: new Date(NOW).toISOString(),
    })
    const out1 = await p1
    expect(out1.kind).toBe('created')
    expect(f.created.length).toBe(1)
  })

  it('日帽 P0≤1 / P1≤2：超限拒绝且不建单', async () => {
    const existingP0 = JSON.stringify({
      state: 'ticket-created', proposal_id: 'PROP-20261218-99', priority: 'P0',
      decided_at: '2026-12-18T08:00:00.000Z', issue_id: 'T-99', dedupe_key: 'd'.repeat(64),
    })
    const p0 = makeFixture({ priority: 'P0', kv: { 'proposal.PROP-20261218-99': existingP0 } })
    expect(await p0.face.check()).toMatchObject({ kind: 'rejected', reason: 'daily-cap-p0' })
    expect(p0.created.length).toBe(0)

    const existingP1 = (n: number) => JSON.stringify({
      state: 'ticket-created', proposal_id: `PROP-20261218-9${n}`, priority: 'P1',
      decided_at: '2026-12-18T08:00:00.000Z', issue_id: `T-9${n}`, dedupe_key: String(n).repeat(64),
    })
    const p1 = makeFixture({
      priority: 'P1',
      kv: { 'proposal.PROP-20261218-91': existingP1(1), 'proposal.PROP-20261218-92': existingP1(2) },
    })
    expect(await p1.face.check()).toMatchObject({ kind: 'rejected', reason: 'daily-cap-p1' })
    expect(p1.created.length).toBe(0)
  })
})

describe('L2 建单 level=0 保证 task 回退 L0 流', () => {
  it('resolveTicketFlow(task, 0) 命中 L0 流（缺 level 则为 undefined）', () => {
    expect(resolveTicketFlow(DEFAULT_FLOW_TABLE, 'task', 0)?.mainline[0]).toBe('新单')
    expect(resolveTicketFlow(DEFAULT_FLOW_TABLE, 'task', undefined)).toBeUndefined()
  })
})

describe('L2 成功建单/索引/审计/失败不写索引', () => {
  it('成功：经注入 platform.issues.create 建单（type=task/初始态=新单/不 assign 不 approve），写双索引+lastSeenId+消费请求+PATROL note', async () => {
    const f = makeFixture()
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'created', proposalId: PID, issueId: 'T-1', dedupeKey: DEDUPE })
    expect(f.created.length).toBe(1)
    const payload = f.created[0] as unknown as Record<string, unknown>
    expect(payload['type']).toBe('task')
    expect(payload['initialState']).toBe('新单')
    expect(payload['level']).toBe(0)
    expect(payload['title']).toBe(`[提案] ${PID} ${TITLE}`)
    expect(String(payload['description'])).toContain('## 验收标准')
    const description = String(payload['description'])
    expect(description).toMatch(/<!-- acceptance: \{[\s\S]*?\} -->/)
    const parsed = parseAcceptanceCriteria(description)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.criteria.criteria).toEqual([
        { id: 'A1', check: 'healthz routing.sources 含 low', evidence: '只读 healthz 输出' },
      ])
      expect(parsed.criteria.riskLevel).toBe('low')
      expect(parsed.criteria.verificationMode).toBe('code')
      expect(parsed.criteria.signoffLevel).toBe('lead-verifier')
    }
    const gate = evaluateDispatchAcceptance({
      mode: 'enforce', enforceSince: 0, company: COMPANY,
      ledger: { queryEvents: () => [] } as unknown as Parameters<typeof evaluateDispatchAcceptance>[0]['ledger'],
    }, {
      id: 'T-1', title: String(payload['title']), state: '新单', type: 'task',
      updated: new Date(NOW).toISOString(), description,
    })
    expect(gate).toMatchObject({ allow: true, kind: 'ok' })
    expect(Object.prototype.hasOwnProperty.call(payload, 'assignee')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(payload, 'approve')).toBe(false)
    expect(Object.keys(payload).sort()).toEqual(['description', 'initialState', 'level', 'title', 'type'])

    const seen = JSON.parse(f.kv.get(`proposal.seen.${DEDUPE}`) ?? 'null') as Record<string, unknown>
    expect(seen['state']).toBe('ticket-created')
    expect(seen['issue_id']).toBe('T-1')
    expect(seen['triage_ref']).toBe(PID)
    expect(seen['actor']).toBe(ACTOR)
    expect(typeof seen['decided_at']).toBe('string')
    const byId = JSON.parse(f.kv.get(`proposal.${PID}`) ?? 'null') as Record<string, unknown>
    expect(byId['issue_id']).toBe('T-1')
    expect(f.kv.get(PROPOSAL_IMPORT_LAST_SEEN_KV_KEY)).toBe('req-001')
    expect(existsSync(proposalImportRequestFile(f.rootDir))).toBe(false)

    expect(f.events.length).toBe(1)
    const evt = f.events[0]
    expect(evt?.event).toBe('PATROL')
    expect(evt?.issue).toBe('T-1')
    expect(evt?.note).toContain(`proposal=${PID}`)
    expect(evt?.note).toContain(`dedupe=${DEDUPE}`)
    expect(evt?.note).toContain(`actor=${ACTOR}`)
    expect(evt?.note).not.toContain(SECRET)
    expect(evt?.note).not.toContain('job=')
  })

  it('triage 缺 risk_level 时 acceptance 块缺省 medium；L0/评审合并判据原样保留', async () => {
    const f = makeFixture({ triageRiskLevel: null })
    expect((await f.face.check()).kind).toBe('created')
    const parsed = parseAcceptanceCriteria(String((f.created[0] as unknown as Record<string, unknown>)['description']))
    expect(parsed.ok && parsed.criteria.riskLevel).toBe('medium')
    expect(parsed.ok && parsed.criteria.signoffLevel).toBe('eng0')
    expect(parsed.ok && parsed.criteria.criteria.map((c) => c.id)).toEqual(['A1'])
  })

  it('网关建单失败：不写索引、不消费请求、不落 PATROL；下一拍同键重试成功', async () => {
    const f = makeFixture({ createThrows: true })
    const first = await f.face.check()
    expect(first.kind).toBe('failed')
    expect(f.kv.has(`proposal.seen.${DEDUPE}`)).toBe(false)
    expect(f.kv.has(`proposal.${PID}`)).toBe(false)
    expect(f.kv.has(PROPOSAL_IMPORT_LAST_SEEN_KV_KEY)).toBe(false)
    expect(f.events.length).toBe(0)
    expect(existsSync(proposalImportRequestFile(f.rootDir))).toBe(true)

    f.setCreateImpl(async (input) => {
      f.created.push(input)
      return { id: 'T-1', title: input.title, state: '新单', type: 'task', updated: new Date(NOW).toISOString() }
    })
    const second = await f.face.check()
    expect(second.kind).toBe('created')
    expect(f.created.length).toBe(1)
    expect(f.events.length).toBe(1)
  })
})

function baseApproval(): Record<string, unknown> {
  const hash = approvedContentHash({
    proposal_id: PID, title: TITLE, source_report: SOURCE_REPORT, priority: 'P0', dedupe_key: DEDUPE,
    acceptance_criteria: [{ id: 'A1', check: 'healthz routing.sources 含 low', evidence: '只读 healthz 输出' }],
  })
  const approvedAt = '2026-12-18T12:00:00Z'
  const signature = awaitHmac(SECRET, approvalSigningString({
    actor: ACTOR, approved_at: approvedAt, approved_content_hash: hash, proposal_id: PID, role: 'producer',
  }))
  return {
    proposal_id: PID, decision: 'approve', actor: ACTOR, role: 'producer', approved_at: approvedAt,
    approved_content_hash: hash, signature_alg: 'hmac-sha256', key_id: KEY_ID, signature,
  }
}
