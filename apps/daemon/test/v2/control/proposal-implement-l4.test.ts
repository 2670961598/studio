/**
 * L4 部件 A：配置默认关/白名单硬禁止/不可判定/release 通道/日帽占帽/审计/引擎联动/停闸/feature。
 * 依据：docs/quality/proposal-import-l4.md v2 §4-§7、AC-L4-01..16。
 */
import { createHmac } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import type { CompanySnapshot, EventRecord, FlowPlatform, IssueRecord, PersonRef } from '@studio-next/contract'
import { openLedger } from '@studio-next/store'
import { parseDaemonConfig } from '../../../src/assembly/serve/config.ts'
import {
  createProposalL4Gate,
  evaluateL4Diff,
  evaluateL4Eligibility,
  l4AcceptanceValid,
  l4ReleaseContentHash,
  l4ReleaseSigningString,
  parseL4ReleaseRequest,
  verifyL4ReleaseRequest,
  wireProposalL4GateFromServe,
  wireProposalSourceHoldFromServe,
  type ProposalApprovalKey,
  type ProposalImportStore,
} from '../../../src/control/proposal-import/index.ts'
import { createEngine, ENGINE_CONFIG_DEFAULTS, type TickReport } from '../../../src/engine/engine.ts'
import { createFakeAdapter, createFakePlatform } from '../../../src/engine/fakes.ts'
import { createDefaultGateRunner } from '../../../src/engine/gate.ts'
import { createDefaultAssembler } from '../../../src/engine/prompt-assembly.ts'

const T0 = Date.parse('2026-12-25T12:00:00.000Z')
const PID = 'PROP-20261225-01'
const KEY: ProposalApprovalKey = { keyId: 'k-0123456789abcdef', secret: 'test-release-secret', actor: 'PROD-0', role: 'producer' }
const ACC = '<!-- acceptance: {"criteria":[{"id":"A1","check":"c","evidence":"e"}]} -->'
const L3_DESC = (kind = 'ops', domain = 'docs', pid = PID): string =>
  `## 提案\n- proposal_id: ${pid}\n- priority: P2\n- risk_level: low\n- domain: ${domain}\n- proposal_kind: ${kind}\n\n## 自动建单（L3）\n- actor: daemon:auto-l3\n\n${ACC}\n`
const L2_DESC = `## 提案\n- proposal_id: PROP-20261225-02\n\n## 人工确认\n- actor: PROD-0\n`
const indexL3 = (ticket: string, over: Record<string, unknown> = {}): string => JSON.stringify({
  state: 'ticket-created', issue_id: ticket, actor: 'daemon:auto-l3', proposal_id: PID, created_by: 'l3-auto',
  priority: 'P2', risk_level: 'low', domain: 'docs', proposal_kind: 'ops', ...over,
})
const indexL2 = (ticket: string): string => JSON.stringify({
  state: 'ticket-created', issue_id: ticket, actor: 'PROD-0', proposal_id: 'PROP-20261225-02',
  approved_at: '2026-12-25T00:00:00.000Z', key_id: KEY.keyId,
})

const TMP: string[] = []
afterAll(() => { for (const d of TMP.splice(0)) rmSync(d, { recursive: true, force: true }) })
function tmp(): string { const d = mkdtempSync(path.join(tmpdir(), 'proposal-l4-')); TMP.push(d); return d }

function memStore(entries: Array<{ key: string; value: string }> = []) {
  const kv = new Map(entries.map((e) => [e.key, e.value]))
  const events: EventRecord[] = []
  let seq = 0
  const store: ProposalImportStore = {
    kvGet: (k) => kv.get(k) ?? null,
    kvSet: (k, v) => { kv.set(k, v) },
    kvDelete: (k) => { kv.delete(k) },
    appendEvent: (e) => { events.push(e) },
    listProposalEntries: () => [...kv.entries()].map(([key, value]) => ({ key, value })),
  }
  return { kv, events, store, makeId: () => `EV-${(seq += 1)}` }
}

function contractIssue(over: Omit<Partial<IssueRecord>, 'assignee'> & { assignee?: string | undefined } = {}): IssueRecord {
  const { assignee, ...rest } = over
  const out: IssueRecord = { id: 'T-1', title: 'L3 白名单单', state: '新单', type: 'task', level: 0, assignee: 'AGENT-1', description: L3_DESC(), updated: '2026-12-25T00:00:00.000Z', ...rest }
  if ('assignee' in over) {
    if (assignee !== undefined && assignee !== '') out.assignee = assignee
    else delete out.assignee
  }
  return out
}

function releaseReq(ticket: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    schema_version: 'proposal-import-release-v1' as const, ticket, proposal_id: PID, assignee: 'AGENT-1',
    actor: KEY.actor, role: KEY.role as 'producer', reason: '人工放行：白名单低风险', at: '2026-12-25T11:55:00.000Z',
    expires_at: '2026-12-25T13:55:00.000Z', nonce: 'n'.repeat(32), key_id: KEY.keyId,
  }
  const { signature: sigOverride, ...restOver } = over
  const merged = { ...base, ...restOver }
  const payload = { ...merged, role: merged.role as 'lead' | 'producer', schema_version: 'proposal-import-release-v1' as const }
  const content_hash = l4ReleaseContentHash(payload)
  const body = { ...payload, content_hash }
  const signature = createHmac('sha256', KEY.secret).update(l4ReleaseSigningString(body), 'utf8').digest('hex')
  return { ...body, signature: sigOverride ?? signature }
}

function writeRelease(rootDir: string, req: Record<string, unknown>): string {
  mkdirSync(path.join(rootDir, 'control'), { recursive: true })
  const file = path.join(rootDir, 'control', 'proposal-import.release.json')
  writeFileSync(file, JSON.stringify(req), { mode: 0o600 })
  return file
}

describe('A 配置：默认关 / bool true 拒启 / 日帽 0..1 / A 开须 S 开', () => {
  it('缺省 false；canary/on/裸 false 可解析；bool true/字符串 true/未知拒绝；cap 默认 1，>1/负/非整数拒绝', () => {
    expect(parseDaemonConfig('company: demo').proposalAutoImplement).toBe('false')
    expect(parseDaemonConfig('company: demo').proposalProgram.autoImplementDailyCap).toBe(1)
    for (const ok of ['false', 'canary', 'on']) {
      const cfg = parseDaemonConfig(`company: demo\nproposalSourceHold: true\nproposalAutoImplement: ${ok}`)
      expect(cfg.proposalAutoImplement).toBe(ok)
    }
    expect(parseDaemonConfig('company: demo\nproposalProgram.autoImplementDailyCap: 0').proposalProgram.autoImplementDailyCap).toBe(0)
    for (const bad of ["proposalAutoImplement: true", "proposalAutoImplement: 'true'", 'proposalAutoImplement: yes', 'proposalAutoImplement: 1']) {
      expect(() => parseDaemonConfig(`company: demo\nproposalSourceHold: true\n${bad}`)).toThrow(/CONFIG_INVALID\/proposalAutoImplement/)
    }
    for (const bad of ['proposalProgram.autoImplementDailyCap: 2', 'proposalProgram.autoImplementDailyCap: -1', "proposalProgram.autoImplementDailyCap: '1'", 'proposalProgram.autoImplementDailyCap: 1.5']) {
      expect(() => parseDaemonConfig(`company: demo\n${bad}`)).toThrow(/CONFIG_INVALID\/proposalProgram\.autoImplementDailyCap/)
    }
    expect(() => parseDaemonConfig('company: demo\nproposalSourceHold: false\nproposalAutoImplement: canary')).toThrow(/CONFIG_INVALID\/proposalAutoImplement/)
  })

  it('默认关零读取/零密钥：交叉闸不满足或 false 时 wire 返回 undefined（不触达 ledger/密钥文件）', () => {
    const cfg = {
      rootDir: '/nonexistent', company: 'demo', proposalSourceHold: true, proposalAutoImplement: 'false' as const,
      proposalProgram: { enabled: true, l2: true, autoImplementDailyCap: 1 },
      proposalImport: { enabled: true }, proposalAutoCreate: 'canary' as const,
    }
    expect(wireProposalL4GateFromServe({ config: cfg, ledger: {} as never, clock: () => T0, makeId: () => 'x', log: () => {} })).toBeUndefined()
    const offS = { ...cfg, proposalSourceHold: false, proposalAutoImplement: 'canary' as const }
    expect(wireProposalL4GateFromServe({ config: offS, ledger: {} as never, clock: () => T0, makeId: () => 'x', log: () => {} })).toBeUndefined()
    expect(createProposalL4Gate({ enabled: false, mode: 'canary', dailyCap: 1, store: memStore().store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: () => 'x', approvalKeys: [] })).toBeUndefined()
  })
})

describe('A 白名单/硬禁止/不可判定（纯策略表驱动）', () => {
  it('docs/tests/readonly-ops/observability 白名单；scripts/config-ops/拒绝域/feature/缺 kind/缺验收/无 assignee 均 hold', () => {
    const base = { sourceReason: 'provenance-l3', mode: 'canary' as const, issue: contractIssue() }
    expect(evaluateL4Eligibility(base)).toMatchObject({ allow: true, proposalId: PID, domain: 'docs' })
    for (const d of ['docs', 'tests', 'readonly-ops', 'observability']) {
      const issue = contractIssue({ description: L3_DESC('ops', d) })
      expect(evaluateL4Eligibility({ ...base, issue, index: { domain: d } })).toMatchObject({ allow: true, domain: d })
    }
    for (const d of ['scripts', 'config-ops', 'budget', 'security', 'other', 'unknown']) {
      const issue = contractIssue({ description: L3_DESC('ops', d) })
      expect(evaluateL4Eligibility({ ...base, issue, index: { domain: d } })).toMatchObject({ allow: false, reason: 'domain-not-allowed' })
    }
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue({ description: L3_DESC('feature') }), index: { proposalKind: 'feature' } })).toMatchObject({ allow: false, reason: 'proposal-kind-feature' })
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue({ description: L3_DESC('') }), index: {} })).toMatchObject({ allow: false, reason: 'proposal-kind-unrecognized' })
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue({ description: L3_DESC().replace(ACC, '') }) })).toMatchObject({ allow: false, reason: 'acceptance-invalid' })
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue({ assignee: undefined }) })).toMatchObject({ allow: false, reason: 'unassigned' })
    const rel = { assignee: 'AGENT-9', authorizationRef: 'a'.repeat(64) }
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue({ assignee: undefined }), release: rel })).toMatchObject({ allow: true, assignee: 'AGENT-9' })
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue({ description: L3_DESC().replace('- priority: P2', '- priority: P1') }) })).toMatchObject({ allow: false, reason: 'not-p2' })
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue({ description: L3_DESC().replace('- risk_level: low', '- risk_level: medium') }) })).toMatchObject({ allow: false, reason: 'risk-not-low' })
    expect(evaluateL4Eligibility({ ...base, sourceReason: 'provenance-suspect' })).toMatchObject({ allow: false })
    expect(l4AcceptanceValid(contractIssue().description)).toBe(true)
  })

  it('双源冲突 fail-closed：priority/risk_level/proposal_kind/domain 任一索引与描述不等→provenance-ambiguous；交集/单源无冲突才放行', () => {
    const base = { sourceReason: 'provenance-l3', mode: 'canary' as const }
    const withIdx = (index: Record<string, unknown>, description = L3_DESC()) =>
      evaluateL4Eligibility({ ...base, issue: contractIssue({ description }), index: { createdBy: 'l3-auto', ...index } })
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' })).toMatchObject({ allow: true })
    // 索引 P1 / 描述 P2；描述 P1 / 索引 P2
    expect(withIdx({ priority: 'P1', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' })).toMatchObject({ allow: false, reason: 'provenance-ambiguous' })
    expect(withIdx({ priority: 'P2', riskLevel: 'medium', proposalKind: 'ops', domain: 'docs' })).toMatchObject({ allow: false, reason: 'provenance-ambiguous' })
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'feature', domain: 'docs' })).toMatchObject({ allow: false, reason: 'provenance-ambiguous' })
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'ops', domain: 'tests' })).toMatchObject({ allow: false, reason: 'provenance-ambiguous' })
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' }, L3_DESC('feature'))).toMatchObject({ allow: false, reason: 'provenance-ambiguous' })
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' }, L3_DESC('ops', 'docs').replace('- priority: P2', '- priority: P1'))).toMatchObject({ allow: false, reason: 'provenance-ambiguous' })
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' }, L3_DESC('ops', 'docs').replace('- risk_level: low', '- risk_level: medium'))).toMatchObject({ allow: false, reason: 'provenance-ambiguous' })
    // 单源：描述缺 priority/risk/kind（索引单源）+ 仍 P2/low/ops 才放行；索引 P1 则 not-p2
    const descNoMeta = `## 提案\n- proposal_id: ${PID}\n- domain: docs\n\n## 自动建单（L3）\n- actor: daemon:auto-l3\n\n${ACC}\n`
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' }, descNoMeta)).toMatchObject({ allow: true })
    expect(withIdx({ priority: 'P2', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' }, descNoMeta.replace('- domain: docs\n', ''))).toMatchObject({ allow: true })
    expect(withIdx({ priority: 'P1', riskLevel: 'low', proposalKind: 'ops', domain: 'docs' }, descNoMeta)).toMatchObject({ allow: false, reason: 'not-p2' })
    // 仅描述源且无冲突
    expect(evaluateL4Eligibility({ ...base, issue: contractIssue() })).toMatchObject({ allow: true })
  })

  it('diff 表驱动：docs/tests 仅新增、既有 scripts 修改/sentinel-logs/契约/AGENTS/测试弱化违反；无 diff/二进制/只读脚本检查失败 hold', () => {
    expect(evaluateL4Diff('docs', [{ path: 'docs/reports/x.md', status: 'A' }])).toEqual({ ok: true })
    expect(evaluateL4Diff('docs', [{ path: 'docs/reports/x.md', status: 'M' }])).toMatchObject({ ok: false, kind: 'hold' })
    expect(evaluateL4Diff('docs', [{ path: 'docs/sentinel-logs/x.md', status: 'M' }])).toMatchObject({ ok: false, kind: 'violation' })
    expect(evaluateL4Diff('docs', [{ path: 'AGENTS.md', status: 'M' }])).toMatchObject({ ok: false, kind: 'violation' })
    expect(evaluateL4Diff('docs', [{ path: 'packages/contract/src/x.ts', status: 'A' }])).toMatchObject({ ok: false, kind: 'violation' })
    expect(evaluateL4Diff('tests', [{ path: 'apps/daemon/test/x.test.ts', status: 'A' }])).toEqual({ ok: true })
    expect(evaluateL4Diff('tests', [{ path: 'apps/daemon/test/x.test.ts', status: 'M' }])).toMatchObject({ ok: false, kind: 'violation' })
    expect(evaluateL4Diff('ops' as never, [{ path: 'scripts/ops/x.mjs', status: 'A' }])).toMatchObject({ ok: false })
    expect(evaluateL4Diff('readonly-ops', [{ path: 'scripts/ops/proposal-auto-monitor.mjs', status: 'M' }])).toMatchObject({ ok: false, kind: 'violation' })
    expect(evaluateL4Diff('readonly-ops', [{ path: 'scripts/ops/new-readonly.mjs', status: 'A', content: "import { readFileSync } from 'node:fs'\nconsole.log(readFileSync('x','utf8'))" }])).toEqual({ ok: true })
    expect(evaluateL4Diff('readonly-ops', [{ path: 'scripts/ops/new-readonly.mjs', status: 'A', content: "import { writeFileSync } from 'node:fs'\nwriteFileSync('x','y')" }])).toMatchObject({ ok: false, kind: 'hold', reason: 'script-not-provably-readonly' })
    expect(evaluateL4Diff('readonly-ops', [{ path: 'scripts/ops/new-readonly.mjs', status: 'A' }])).toMatchObject({ ok: false, kind: 'hold' })
    expect(evaluateL4Diff('docs', [])).toMatchObject({ ok: false, kind: 'hold', reason: 'scope-undecidable' })
    expect(evaluateL4Diff('docs', [{ path: 'docs/reports/x.md', status: 'A', binary: true }])).toMatchObject({ ok: false, kind: 'hold' })
  })
})

describe('A release 通道（一次性 HMAC / TTL / nonce / 防重放 / 停闸优先 / 手写 kv 无效）', () => {
  it('合法请求解析验签；伪造/过期/非授权角色/content hash 改动拒绝', () => {
    const req = releaseReq('T-1')
    const parsed = parseL4ReleaseRequest(req)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(verifyL4ReleaseRequest(parsed.request, [KEY], T0)).toMatchObject({ ok: true })
    expect(verifyL4ReleaseRequest(parsed.request, [KEY], Date.parse('2026-12-25T14:00:00.000Z'))).toMatchObject({ ok: false, reason: 'expired' })
    expect(verifyL4ReleaseRequest({ ...parsed.request, assignee: 'AGENT-2' }, [KEY], T0)).toMatchObject({ ok: false })
    const forged = parseL4ReleaseRequest(releaseReq('T-1', { signature: 'a'.repeat(64) }))
    expect(forged.ok && verifyL4ReleaseRequest(forged.request, [KEY], T0).ok).toBe(false)
    expect(parseL4ReleaseRequest(releaseReq('T-1', { role: 'eng' }))).toMatchObject({ ok: false })
    const tampered = releaseReq('T-1')
    tampered['content_hash'] = 'b'.repeat(64)
    expect(parseL4ReleaseRequest(tampered)).toMatchObject({ ok: false, reason: 'content-hash-mismatch' })
  })

  it('gate 消费合法 release 写 record + consumed + PATROL；重放/停闸/非 L3/伪造拒收 ESCALATE；手写 kv 无效', () => {
    const root = tmp()
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: root, clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    writeRelease(root, releaseReq('T-1'))
    const tick = gate.beginTick()
    expect(f.kv.get('proposal.l4.release.T-1')).toContain('"authorization_ref"')
    expect([...f.kv.keys()].some((k) => k.startsWith('proposal.l4.releaseConsumed.'))).toBe(true)
    expect(f.events.some((e) => e.event === 'PATROL' && e.actor === 'daemon:auto-l4' && e.note?.includes('intent=proposal-l4-release'))).toBe(true)
    const issue = contractIssue({ assignee: undefined })
    expect(tick.evaluate(issue, 'provenance-l3')).toEqual({ allow: true })

    // 重放同 nonce → ESCALATE release-replay；不覆盖 release 记录
    writeRelease(root, releaseReq('T-1'))
    const gate2 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: root, clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    gate2.beginTick()
    expect(f.events.some((e) => e.event === 'ESCALATE' && e.note?.includes('release-replay'))).toBe(true)

    // 停闸置位：合法 release 亦拒收
    for (const key of ['proposal.kill', 'proposal.l4.hold', 'proposal.auto.hold']) {
      const root2 = tmp()
      const g = memStore([{ key: `proposal.${PID}`, value: indexL3('T-2') }, { key, value: '1' }])
      const gg = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: g.store, company: 'demo', rootDir: root2, clock: () => T0, makeId: g.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
      writeRelease(root2, releaseReq('T-2'))
      const t = gg.beginTick()
      expect(g.kv.get('proposal.l4.release.T-2')).toBeUndefined()
      expect(g.events.some((e) => e.event === 'ESCALATE' && e.note?.includes('release-'))).toBe(true)
      expect(t.evaluate(contractIssue({ id: 'T-2' }), 'provenance-l3').allow).toBe(false)
    }

    // 非 L3 / ticket mismatch 拒收
    const root3 = tmp()
    const m = memStore([{ key: `proposal.${PID}`, value: indexL2('T-3') }])
    const gm = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: m.store, company: 'demo', rootDir: root3, clock: () => T0, makeId: m.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    writeRelease(root3, releaseReq('T-3'))
    gm.beginTick()
    expect(m.kv.get('proposal.l4.release.T-3')).toBeUndefined()

    // 手写 kv release 记录无签名不产生放行
    const root4 = tmp()
    const h = memStore([
      { key: `proposal.${PID}`, value: indexL3('T-4') },
      { key: 'proposal.l4.release.T-4', value: JSON.stringify({ ticket: 'T-4', proposal_id: PID, assignee: 'AGENT-1', actor: 'PROD-0', role: 'producer', reason: 'x', at: '2026-12-25T11:00:00.000Z', expires_at: '2026-12-25T13:00:00.000Z', nonce_hash: 'c'.repeat(64), authorization_ref: 'c'.repeat(64), content_hash: 'd'.repeat(64), key_id: KEY.keyId }) },
      { key: `proposal.l4.releaseConsumed.${'c'.repeat(64)}`, value: '{}' },
    ])
    const gh = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: h.store, company: 'demo', rootDir: root4, clock: () => T0, makeId: h.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const th = gh.beginTick()
    expect(th.evaluate(contractIssue({ id: 'T-4', assignee: undefined }), 'provenance-l3')).toMatchObject({ allow: false, reason: 'release-invalid' })
  })
})

describe('A 日帽事务化占帽 / 幂等 / 停闸 / 审计', () => {
  it('evaluate allow 不占帽；reserve 后写 authorized，markDispatched→dispatched；同票/超帽/次日行为；kill/hold 拒', () => {
    const root = tmp()
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }, { key: 'proposal.PROP-20261225-03', value: indexL3('T-2', { proposal_id: 'PROP-20261225-03' }) }])
    let now = T0
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: root, clock: () => now, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const tick = gate.beginTick()
    const issue = contractIssue({ id: 'T-1' })
    expect(tick.evaluate(issue, 'provenance-l3')).toEqual({ allow: true })
    expect(f.kv.has('proposal.l4.dispatch.T-1')).toBe(false)
    expect(tick.reserve(issue)).toEqual({ ok: true })
    const rec = JSON.parse(f.kv.get('proposal.l4.dispatch.T-1') ?? '{}') as Record<string, unknown>
    expect(rec).toMatchObject({ status: 'authorized', created_day: '2026-12-25', actor: 'daemon:auto-l4', proposal_id: PID, domain: 'docs', mode: 'canary' })
    expect(f.events.some((e) => e.event === 'PATROL' && e.actor === 'daemon:auto-l4' && e.note?.includes('intent=proposal-auto-implement'))).toBe(true)
    expect(tick.reserve(issue)).toMatchObject({ ok: false })
    tick.markDispatched('T-1')
    expect(JSON.parse(f.kv.get('proposal.l4.dispatch.T-1') ?? '{}')).toMatchObject({ status: 'dispatched' })
    // 同票终态 hold
    const tick2 = gate.beginTick()
    expect(tick2.evaluate(issue, 'provenance-l3')).toMatchObject({ allow: false, reason: 'already-dispatched' })
    // 同票其他票超帽（仍 authorized→dispatched；第二张低风险单 hold daily-cap）
    const issue2 = contractIssue({ id: 'T-2', description: L3_DESC('ops', 'docs', 'PROP-20261225-03') })
    expect(tick2.evaluate(issue2, 'provenance-l3')).toMatchObject({ allow: false, reason: 'daily-cap' })
    // 次日重新可放行（旧票已有终态仍 hold）
    now = Date.parse('2026-12-26T12:00:00.000Z')
    const tick3 = gate.beginTick()
    expect(tick3.evaluate(issue2, 'provenance-l3')).toEqual({ allow: true })
    // 停闸
    f.kv.set('proposal.l4.hold', '1')
    const tick4 = gate.beginTick()
    expect(tick4.evaluate(issue2, 'provenance-l3')).toMatchObject({ allow: false, reason: 'l4-hold' })
    f.kv.set('proposal.l4.hold', 'false'); f.kv.set('proposal.kill', '1')
    expect(gate.beginTick().evaluate(issue2, 'provenance-l3')).toMatchObject({ allow: false, reason: 'kill' })
    f.kv.set('proposal.kill', 'false'); f.kv.set('proposal.auto.hold', '1')
    expect(gate.beginTick().evaluate(issue2, 'provenance-l3')).toMatchObject({ allow: false, reason: 'l3-hold' })
  })

  it('reserve 写失败/审计写失败 fail-closed 不占帽；dispatch-failed 终态仍计帽且不自动重派', () => {
    const root = tmp()
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    const badStore: ProposalImportStore = { ...f.store, kvSet: () => { throw new Error('kv down') } }
    const g1 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: badStore, company: 'demo', rootDir: root, clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t1 = g1.beginTick()
    expect(t1.evaluate(contractIssue(), 'provenance-l3')).toEqual({ allow: true })
    expect(t1.reserve(contractIssue())).toEqual({ ok: false, reason: 'state-unavailable' })
    expect(f.kv.has('proposal.l4.dispatch.T-1')).toBe(false)

    const failAudit: ProposalImportStore = { ...f.store, appendEvent: () => { throw new Error('audit down') } }
    const g2 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: failAudit, company: 'demo', rootDir: root, clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t2 = g2.beginTick()
    expect(t2.evaluate(contractIssue(), 'provenance-l3')).toEqual({ allow: true })
    expect(t2.reserve(contractIssue())).toEqual({ ok: false, reason: 'audit-write-failed' })
    expect(f.kv.has('proposal.l4.dispatch.T-1')).toBe(false)

    // dispatch-failed 终态仍计帽、次日不自动重派
    const f3 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    let now = T0
    const g3 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f3.store, company: 'demo', rootDir: root, clock: () => now, makeId: f3.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t3 = g3.beginTick(); t3.evaluate(contractIssue(), 'provenance-l3'); t3.reserve(contractIssue()); t3.markFailed('T-1', 'lane-fail')
    expect(JSON.parse(f3.kv.get('proposal.l4.dispatch.T-1') ?? '{}')).toMatchObject({ status: 'dispatch-failed' })
    expect(f3.events.some((e) => e.event === 'ESCALATE' && e.note?.includes('dispatch-failed'))).toBe(true)
    expect(JSON.parse(f3.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'dispatch-failed', actor: 'daemon:auto-l4' })
    now = Date.parse('2026-12-26T12:00:00.000Z')
    expect(g3.beginTick().evaluate(contractIssue(), 'provenance-l3')).toMatchObject({ allow: false, reason: 'l4-hold' })
    expect(f3.kv.get('proposal.l4.hold')).not.toBeNull()
  })
})

const SNAPSHOT: CompanySnapshot = {
  slug: 'l4-corp', name: 'L4 回归公司', level: 2, charter: 'charter.md', platform: { platform: 'localfile' },
  departments: [{ name: '工程部', path: 'departments/工程部', parent: null, leader: 'AGENT-1', level: 2, lanes: ['core'], functions: ['交付'], relations: [] }],
  people: [{ id: 'AGENT-1', name: '示例工程师', login: 'agent-1', level: 2, dept: 'departments/工程部' }],
  jobs: [],
}

function buildEngine(name: string, opts: { implement: 'false' | 'canary' | 'on'; sourceHold?: boolean; cap?: number; launchThrows?: boolean }) {
  const dir = tmp()
  const company = SNAPSHOT.slug
  const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
  const platform = createFakePlatform({ now: () => new Date(T0).toISOString() })
  const registry = createRegistry()
  const adapter = createFakeAdapter({ name: 'fake' })
  if (opts.launchThrows === true) {
    adapter.launch = async () => { throw new Error('launch-failure-injected') }
  }
  registry.register(adapter, { default: true })
  const person = SNAPSHOT.people[0] as PersonRef
  let seq = 0
  const makeId = () => '0'.repeat(10) + String((seq += 1)).padStart(16, '0')
  const config = {
    rootDir: dir, company, proposalSourceHold: opts.sourceHold ?? true,
    proposalAutoImplement: opts.implement,
    proposalProgram: { enabled: true, l2: true, autoImplementDailyCap: opts.cap ?? 1 },
    proposalImport: { enabled: true }, proposalAutoCreate: 'canary' as const, proposalL3: { timezone: 'UTC' },
  }
  const sourceHold = wireProposalSourceHoldFromServe({ config, ledger, clock: () => T0, makeId })
  const gate = wireProposalL4GateFromServe({ config, ledger, clock: () => T0, makeId, log: () => {}, approvalKeys: [KEY] })
  const engine = createEngine({
    platform, ledger, registry,
    assembler: createDefaultAssembler({
      fwkVersion: 'v0.5-test', frameworkPrompts: '你是 demo worker。', snapshot: SNAPSHOT,
      acceptance: ['echo demo-ok'], docRefs: ['docs/17-§2（主循环七相位）'],
    }),
    gateRunner: createDefaultGateRunner(), clock: () => T0,
    config: {
      ...ENGINE_CONFIG_DEFAULTS, company, rootDir: dir, defaultPersonId: person.id,
      deptFallback: SNAPSHOT.departments[0]?.path ?? 'departments/工程部', defaultLane: 'core',
      mirrorRescanEveryTicks: 1, limits: { maxActionsPerTick: 4, maxInflight: 4 },
      personInflightOverrides: { 'AGENT-1': 4 },
    },
    people: SNAPSHOT.people, makeId,
    ...(sourceHold !== undefined ? { proposalSourceHold: sourceHold } : {}),
    ...(gate !== undefined ? { proposalL4Gate: gate } : {}),
  })
  return { dir, ledger, platform, engine, gate, name }
}

function seed(ledger: ReturnType<typeof openLedger>, ticket: string, pid: string, kind: 'l3' | 'l2', over: Record<string, unknown> = {}): void {
  const value = kind === 'l3' ? indexL3(ticket, { proposal_id: pid, ...over }) : indexL2(ticket)
  ledger.kvSet(`proposal.${pid}`, value)
}
function decisionsOf(report: TickReport, ticket: string): string[] {
  return report.phases.stateDiff.decisions.filter((d) => d.ticket === ticket).map((d) => d.code)
}
async function newIssue(platform: FlowPlatform, title: string, description: string): Promise<IssueRecord> {
  return platform.issues.create({ title, description, type: 'task', initialState: '新单', level: 0 })
}

describe('A 性能回归：限定键族 SQL / 每拍单次 entryMap / 排除累积键', () => {
  it('真实台账：索引列表仅三族 + A 自身仅 l4.dispatch 精确族；无 proposal.% / l4.% 宽查；排除键不进映射', () => {
    const dir = tmp()
    const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
    ledger.kvSet(`proposal.${PID}`, indexL3('T-1'))
    ledger.kvSet(`proposal.seen.${'a'.repeat(64)}`, indexL3('T-2'))
    ledger.kvSet('proposal.auto.pending.PROP-20261225-03', JSON.stringify({ issue_id: 'T-3', domain: 'docs' }))
    ledger.kvSet('proposal.l4.dispatch.T-9', JSON.stringify({ status: 'dispatched', created_day: '2026-12-24' }))
    ledger.kvSet('proposal.l4.other.T-L4', indexL3('T-L4'))
    ledger.kvSet('proposal.l4.release.T-REL', '{}')
    ledger.kvSet('proposal.l4.releaseConsumed.' + 'b'.repeat(64), '{}')
    ledger.kvSet('proposal.l4.violation.T-VIO', '{}')
    ledger.kvSet('proposal.auto.run.2026-12-25', indexL3('T-RUN'))
    ledger.kvSet('proposal.auto.attempt.PROP-20261225-04', indexL3('T-ATT'))
    ledger.kvSet('proposal.auto.firstSeen.2026-12-25', indexL3('T-FS'))
    const gate = wireProposalL4GateFromServe({
      config: {
        rootDir: dir, company: 'demo', proposalSourceHold: true, proposalAutoImplement: 'canary',
        proposalProgram: { enabled: true, l2: true, autoImplementDailyCap: 1 },
        proposalImport: { enabled: true }, proposalAutoCreate: 'canary', proposalL3: { timezone: 'UTC' },
      },
      ledger, clock: () => T0, makeId: () => 'EV-PERF-1', log: () => {}, approvalKeys: [KEY],
    })!
    const origPrepare = ledger.db.prepare.bind(ledger.db)
    const sqls: string[] = []
    ledger.db.prepare = ((sql: string) => { sqls.push(sql); return origPrepare(sql) }) as typeof ledger.db.prepare
    gate.beginTick()
    const listSqls = sqls.filter((sql) => sql.includes('proposal.seen.%'))
    expect(listSqls).toHaveLength(1)
    const listSql = listSqls[0] ?? ''
    expect(listSql).toContain("key LIKE 'proposal.seen.%'")
    expect(listSql).toContain("key LIKE 'proposal.PROP-%'")
    expect(listSql).toContain("key LIKE 'proposal.auto.pending.%'")
    expect(listSql).not.toMatch(/LIKE\s+'proposal\.%'/)
    expect(listSql).not.toMatch(/proposal\.l4|proposal\.auto\.run|proposal\.auto\.attempt|proposal\.auto\.firstSeen/)
    const l4Sqls = sqls.filter((sql) => sql.includes('proposal.l4'))
    expect(l4Sqls).toHaveLength(1)
    expect(l4Sqls[0]).toContain("key LIKE 'proposal.l4.dispatch.%'")
    expect(sqls.some((sql) => /LIKE\s+'proposal\.l4\.%'/.test(sql))).toBe(false)
    expect(sqls.some((sql) => /LIKE\s+'proposal\.%'/.test(sql))).toBe(false)
    expect(sqls).toHaveLength(2)
    expect(gate.isL3Source('T-1')).toBe(true)
    expect(gate.isL3Source('T-2')).toBe(true)
    expect(gate.isL3Source('T-3')).toBe(true)
    expect(gate.isL3Source('T-L4')).toBe(false)
    expect(gate.isL3Source('T-RUN')).toBe(false)
    expect(gate.isL3Source('T-ATT')).toBe(false)
    expect(gate.isL3Source('T-FS')).toBe(false)
    expect(gate.isL3Source('T-9')).toBe(false)
    ledger.close()
  })

  it('每拍 entryMap/list ≤1 次：beginTick+evaluate+reserve 同拍复用映射；l4.*/auto.run.* 不进 A 映射', () => {
    const entries = [
      { key: `proposal.${PID}`, value: indexL3('T-1') },
      { key: 'proposal.auto.run.2026-12-25', value: indexL3('T-RUN') },
      { key: 'proposal.l4.dispatch.T-OLD', value: JSON.stringify({ status: 'dispatched', created_day: '2026-12-24' }) },
      { key: 'proposal.l4.other.T-L4', value: indexL3('T-L4') },
    ]
    const kv = new Map(entries.map((e) => [e.key, e.value]))
    let listCalls = 0
    let l4ListCalls = 0
    const events: EventRecord[] = []
    const store: ProposalImportStore = {
      kvGet: (k) => kv.get(k) ?? null,
      kvSet: (k, v) => { kv.set(k, v) },
      kvDelete: (k) => { kv.delete(k) },
      appendEvent: (e) => { events.push(e) },
      listProposalEntries: () => { listCalls += 1; return entries },
      listL4DispatchEntries: () => { l4ListCalls += 1; return entries.filter((e) => e.key.startsWith('proposal.l4.dispatch.')) },
    }
    const gate = createProposalL4Gate({
      mode: 'canary', dailyCap: 1, store, company: 'demo', rootDir: tmp(), clock: () => T0,
      makeId: () => 'EV-PERF-2', approvalKeys: [KEY], timezone: 'UTC',
    })!
    const tick = gate.beginTick()
    expect(listCalls).toBe(1)
    expect(l4ListCalls).toBe(1)
    expect(gate.isL3Source('T-RUN')).toBe(false)
    expect(gate.isL3Source('T-L4')).toBe(false)
    const issue = contractIssue()
    expect(tick.evaluate(issue, 'provenance-l3')).toEqual({ allow: true })
    expect(tick.reserve(issue)).toEqual({ ok: true })
    // 同拍 reserve 不再重读；下一拍每拍仍各 1 次
    expect(listCalls).toBe(1)
    expect(l4ListCalls).toBe(1)
    gate.beginTick()
    expect(listCalls).toBe(2)
    expect(l4ListCalls).toBe(2)
    expect(events.some((e) => e.event === 'PATROL')).toBe(true)
  })
})

describe('A 引擎集成：白名单放行/日帽/L2 不受影响/无 assignee 不自动选人/feature/停闸/release', () => {
  it('A 开：白名单 L3 具名 assignee 放行一次（占帽→dispatched，PATROL actor=auto-l4）；第二张 L3 同拍/同日 hold daily-cap；L2 与普通单正常派发', async () => {
    const s = buildEngine('on', { implement: 'canary', cap: 1 })
    expect(s.gate).toBeDefined()
    const l3a = await newIssue(s.platform, '[提案] L3 A', L3_DESC())
    const l3b = await newIssue(s.platform, '[提案] L3 B', L3_DESC('ops', 'docs', 'PROP-20261225-03'))
    const l2 = await newIssue(s.platform, '[提案] L2', L2_DESC)
    const plain = await newIssue(s.platform, '普通单', '无提案标记')
    await s.platform.issues.setField(l3a.id, 'assignee', 'AGENT-1')
    await s.platform.issues.setField(l3b.id, 'assignee', 'AGENT-1')
    await s.platform.issues.setField(l2.id, 'lane', 'l2lane')
    await s.platform.issues.setField(plain.id, 'lane', 'plainlane')
    seed(s.ledger, l3a.id, PID, 'l3')
    seed(s.ledger, l3b.id, 'PROP-20261225-03', 'l3', { proposal_id: 'PROP-20261225-03' })
    seed(s.ledger, l2.id, 'PROP-20261225-02', 'l2')
    const r = await s.engine.tick()
    const l3aState = (await s.platform.issues.get(l3a.id)).state
    const l3bState = (await s.platform.issues.get(l3b.id)).state
    expect(l3aState).toBe('已派发')
    expect(l3bState).toBe('新单')
    expect(decisionsOf(r, l3b.id)).toContain('L3_SOURCE_HOLD')
    expect((await s.platform.issues.get(l2.id)).state).toBe('已派发')
    expect((await s.platform.issues.get(plain.id)).state).toBe('已派发')
    const recA = JSON.parse(s.ledger.kvGet(`proposal.l4.dispatch.${l3a.id}`) ?? '{}') as Record<string, unknown>
    expect(recA).toMatchObject({ status: 'dispatched', actor: 'daemon:auto-l4', created_day: '2026-12-25', domain: 'docs' })
    expect(s.ledger.kvGet(`proposal.l4.dispatch.${l3b.id}`)).toBeNull()
    const evs = s.ledger.queryEvents({ company: SNAPSHOT.slug, issue: l3a.id })
    expect(evs.some((e) => e.event === 'PATROL' && e.actor === 'daemon:auto-l4' && e.note?.includes('intent=proposal-auto-implement'))).toBe(true)
    expect(evs.some((e) => e.event === 'APPROVE' || e.event === 'DISPATCH' && false)).toBe(false)
  })

  it('A 关（S 开）：L3 仍 hold 不派发（S 联动）；feature/无 assignee/kill/l4.hold/auto.hold hold 且不自动选人/不占帽', async () => {
    const off = buildEngine('off', { implement: 'false', sourceHold: true })
    const l3 = await newIssue(off.platform, '[提案] L3', L3_DESC())
    await off.platform.issues.setField(l3.id, 'assignee', 'AGENT-1')
    seed(off.ledger, l3.id, PID, 'l3')
    const ro = await off.engine.tick()
    expect(decisionsOf(ro, l3.id)).toContain('L3_SOURCE_HOLD')
    expect((await off.platform.issues.get(l3.id)).state).toBe('新单')
    expect(off.ledger.kvGet(`proposal.l4.dispatch.${l3.id}`)).toBeNull()

    const s = buildEngine('on', { implement: 'canary' })
    const noAssign = await newIssue(s.platform, '[提案] 无指派', L3_DESC())
    seed(s.ledger, noAssign.id, PID, 'l3')
    // autoAssign 关闭时仍要求具名 assignee；A 不自动 assign
    const r1 = await s.engine.tick()
    expect(decisionsOf(r1, noAssign.id)).toContain('L3_SOURCE_HOLD')
    expect((await s.platform.issues.get(noAssign.id)).assignee).toBeUndefined()
    expect((await s.platform.issues.get(noAssign.id)).state).toBe('新单')
    expect(s.ledger.kvGet(`proposal.l4.dispatch.${noAssign.id}`)).toBeNull()

    const feat = await newIssue(s.platform, '[提案] feature', L3_DESC('feature', 'docs', 'PROP-20261225-04'))
    await s.platform.issues.setField(feat.id, 'assignee', 'AGENT-1')
    seed(s.ledger, feat.id, 'PROP-20261225-04', 'l3', { proposal_kind: 'feature', proposal_id: 'PROP-20261225-04' })
    const r2 = await s.engine.tick()
    expect(decisionsOf(r2, feat.id)).toContain('L3_SOURCE_HOLD')
    expect((await s.platform.issues.get(feat.id)).state).toBe('新单')
  })

  it('合法签名 release 放行无 assignee 白名单 L3（不写回平台 assignee、不自动选人）；伪造 release 拒收；停闸合法 release 不派发', async () => {
    const s = buildEngine('release', { implement: 'canary' })
    const l3 = await newIssue(s.platform, '[提案] release 放行', L3_DESC())
    seed(s.ledger, l3.id, PID, 'l3')
    writeRelease(s.dir, releaseReq(l3.id))
    const r = await s.engine.tick()
    expect((await s.platform.issues.get(l3.id)).state).toBe('已派发')
    expect((await s.platform.issues.get(l3.id)).assignee).toBeUndefined()
    const rec = JSON.parse(s.ledger.kvGet(`proposal.l4.dispatch.${l3.id}`) ?? '{}') as Record<string, unknown>
    expect(rec).toMatchObject({ status: 'dispatched' })
    expect(typeof rec['authorization_ref']).toBe('string')
    expect(decisionsOf(r, l3.id)).not.toContain('L3_SOURCE_HOLD')

    // 伪造 release + 停闸合法 release 均不派发
    const s2 = buildEngine('forged', { implement: 'canary' })
    const l3b = await newIssue(s2.platform, '[提案] 伪造 release', L3_DESC())
    seed(s2.ledger, l3b.id, PID, 'l3')
    writeRelease(s2.dir, releaseReq(l3b.id, { signature: 'f'.repeat(64) }))
    await s2.engine.tick()
    expect((await s2.platform.issues.get(l3b.id)).state).toBe('新单')
    expect(s2.ledger.kvGet(`proposal.l4.release.${l3b.id}`)).toBeNull()
    expect(s2.ledger.queryEvents({ company: SNAPSHOT.slug, issue: 'proposal-import-release' }).some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4')).toBe(true)

    const s3 = buildEngine('kill-release', { implement: 'canary' })
    const l3c = await newIssue(s3.platform, '[提案] 停闸 release', L3_DESC())
    seed(s3.ledger, l3c.id, PID, 'l3')
    s3.ledger.kvSet('proposal.l4.hold', '{"reason":"drill"}')
    writeRelease(s3.dir, releaseReq(l3c.id, { nonce: 'm'.repeat(32) }))
    await s3.engine.tick()
    expect((await s3.platform.issues.get(l3c.id)).state).toBe('新单')
    expect(s3.ledger.kvGet(`proposal.l4.release.${l3c.id}`)).toBeNull()
  })

  it('故障注入：execute 启动失败→phases 回填 dispatch-failed+ESCALATE(auto-l4)+自动 hold，不派发/不占工位，下拍仍 hold 不重试', async () => {
    const s = buildEngine('launch-fail', { implement: 'canary', launchThrows: true })
    const l3 = await newIssue(s.platform, '[提案] 启动失败', L3_DESC())
    await s.platform.issues.setField(l3.id, 'assignee', 'AGENT-1')
    seed(s.ledger, l3.id, PID, 'l3')
    const r = await s.engine.tick()
    expect((await s.platform.issues.get(l3.id)).state).toBe('新单')
    expect(JSON.parse(s.ledger.kvGet(`proposal.l4.dispatch.${l3.id}`) ?? '{}')).toMatchObject({ status: 'dispatch-failed', reason: 'dispatch-failed' })
    expect(s.ledger.listWorkRecords({ issue: l3.id })).toHaveLength(0)
    const evs = s.ledger.queryEvents({ company: SNAPSHOT.slug, issue: l3.id })
    expect(evs.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('dispatch-failed'))).toBe(true)
    expect(JSON.parse(s.ledger.kvGet('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'dispatch-failed', actor: 'daemon:auto-l4' })
    expect(decisionsOf(r, l3.id)).toContain('DISPATCH')
    const r2 = await s.engine.tick()
    expect((await s.platform.issues.get(l3.id)).state).toBe('新单')
    expect(decisionsOf(r2, l3.id)).toContain('L3_SOURCE_HOLD')
    expect(JSON.parse(s.ledger.kvGet(`proposal.l4.dispatch.${l3.id}`) ?? '{}')).toMatchObject({ status: 'dispatch-failed' })
  })
})
