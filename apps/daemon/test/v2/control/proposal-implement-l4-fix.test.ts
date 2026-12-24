/**
 * L4 部件 A 必改项复验测试：崩溃对账 / 自动降级 hold / diff 清单越权接线（含真实 git 枚举）。
 * 依据：docs/quality/proposal-import-l4.a-impl-review.md 必改 3/5/6、proposal-import-l4.md §2.3/§4.2/§7.3。
 */
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import { DEFAULT_FLOW_TABLE, resolveTicketFlow } from '@studio-next/core'
import type { EventRecord, IssueRecord, PersonRef, TaskBrief } from '@studio-next/contract'
import { openLedger } from '@studio-next/store'
import {
  createProposalL4Gate,
  l4ReleaseContentHash,
  l4ReleaseSigningString,
  type ProposalApprovalKey,
  type ProposalImportStore,
} from '../../../src/control/proposal-import/index.ts'
import { createSpawnMergeGitPort } from '../../../src/engine/merge/default-deps.ts'
import { buildEventIndex } from '../../../src/engine/sentinel/events-index.ts'
import { createFakeAdapter, createFakePlatform, FAKE_SUMMARY_JSON } from '../../../src/engine/fakes.ts'
import { ENGINE_CONFIG_DEFAULTS } from '../../../src/engine/engine.ts'
import { flowsFromWorkflows } from '../../../src/engine/typeflows.ts'
import { closeOutMergeHarvest, runMergeAction, type MergeRunHost } from '../../../src/engine/merge/merge-run.ts'
import { createMergeLeaseRegistry } from '../../../src/engine/merge/merge-lease.ts'
import { recordAcceptance } from '../../../src/engine/acceptance/index.ts'

const T0 = Date.parse('2026-12-25T12:00:00.000Z')
const PID = 'PROP-20261225-01'
const KEY: ProposalApprovalKey = { keyId: 'k-0123456789abcdef', secret: 'test-release-secret', actor: 'PROD-0', role: 'producer' }
const ACC = '<!-- acceptance: {"criteria":[{"id":"A1","check":"c","evidence":"e"}]} -->'
const L3_DESC = (kind = 'ops', domain = 'docs', pid = PID): string =>
  `## 提案\n- proposal_id: ${pid}\n- priority: P2\n- risk_level: low\n- domain: ${domain}\n- proposal_kind: ${kind}\n\n## 自动建单（L3）\n- actor: daemon:auto-l3\n\n${ACC}\n`
const indexL3 = (ticket: string, over: Record<string, unknown> = {}): string => JSON.stringify({
  state: 'ticket-created', issue_id: ticket, actor: 'daemon:auto-l3', proposal_id: PID, created_by: 'l3-auto',
  priority: 'P2', risk_level: 'low', domain: 'docs', proposal_kind: 'ops', ...over,
})

function releaseReq(ticket: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    schema_version: 'proposal-import-release-v1' as const, ticket, proposal_id: PID, assignee: 'AGENT-1',
    actor: KEY.actor, role: KEY.role as 'producer', reason: '人工放行：白名单低风险', at: '2026-12-25T11:55:00.000Z',
    expires_at: '2026-12-25T13:55:00.000Z', nonce: 'n'.repeat(32), key_id: KEY.keyId,
  }
  const merged = { ...base, ...over }
  const payload = { ...merged, role: merged.role as 'lead' | 'producer', schema_version: 'proposal-import-release-v1' as const }
  const body = { ...payload, content_hash: l4ReleaseContentHash(payload) }
  const signature = createHmac('sha256', KEY.secret).update(l4ReleaseSigningString(body), 'utf8').digest('hex')
  return { ...body, signature }
}
function writeRelease(rootDir: string, req: Record<string, unknown>): string {
  mkdirSync(path.join(rootDir, 'control'), { recursive: true })
  const file = path.join(rootDir, 'control', 'proposal-import.release.json')
  writeFileSync(file, JSON.stringify(req), { mode: 0o600 })
  return file
}

const TMP: string[] = []
afterAll(() => { for (const d of TMP.splice(0)) rmSync(d, { recursive: true, force: true }) })
function tmp(): string { const d = mkdtempSync(path.join(tmpdir(), 'proposal-l4-fix-')); TMP.push(d); return d }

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


const DEPT = 'departments/工程部'
const ROSTER: readonly PersonRef[] = [{ id: 'ENG-1', name: 'ENG-1', login: 'eng-1', level: 1, dept: DEPT }]
const DEV_FLOW = flowsFromWorkflows({
  types: [{
    id: 'devtask',
    states: [{ name: '新单' }, { name: '已派发' }, { name: '证据就绪' }, { name: '复验通过' }, { name: '待验收' }, { name: '已交付', final: true }],
    edges: [{ from: '待验收', to: '已派发' }],
    anchors: { inbox: '新单', approval: '待验收', dispatched: '已派发', evidence: '证据就绪', verified: '复验通过', delivered: '已交付' },
  }],
})
const FLOWS = DEV_FLOW === undefined ? DEFAULT_FLOW_TABLE : { ...DEFAULT_FLOW_TABLE, ...DEV_FLOW }
const ulid = (n: number): string => '0'.repeat(10) + String(n).padStart(16, '0')
const gitEnv = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
const gitCmd = (repo: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...gitEnv } }).trim()

function realGit() {
  const pushes: string[] = []
  const real = createSpawnMergeGitPort()
  return {
    pushes,
    revParseHead: (r: string) => real.revParseHead(r),
    branchTip: (r: string, b: string) => real.branchTip(r, b),
    isAncestor: (r: string, a: string, d: string) => real.isAncestor(r, a, d),
    tipParentCount: (r: string, b: string) => real.tipParentCount(r, b),
    firstParent: (r: string, ref: string) => real.firstParent!(r, ref),
    diffEntries: (r: string, b: string, br: string) => real.diffEntries!(r, b, br),
    push: async (r: string, b: string) => { pushes.push(`${r}|${b}`); return { ok: true, note: 'stub push ok' } },
  }
}

async function l4MergeStack() {
  const dir = tmp()
  const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
  const platform = createFakePlatform({ now: () => '2026-10-24T00:00:00.000Z' })
  const registry = createRegistry()
  const base = createFakeAdapter({ name: 'fake-mg' })
  const adapter = {
    ...base,
    capabilities: { ...base.capabilities, session_resume: true },
    async launch(task: TaskBrief) { const h = await base.launch(task); return { ...h, executorSessionId: `${h.sessionId}-exec` } },
    async resumeWithSession(task: TaskBrief, executorSessionId: string) {
      const h = await base.launch(task)
      writeFileSync(path.join(task.workspace, 'merge-REPORT.md'), '# 合并回执\nmerge ok\n')
      return { ...h, executorSessionId }
    },
  }
  registry.register(adapter, { default: true })
  const events: EventRecord[] = []
  let seqN = 0
  let idN = 0
  const git = realGit()
  const host: MergeRunHost = {
    platform, ledger, registry,
    assemble: (input) => ({
      agentsMd: { text: `AGENTS ${input.attempt}`, fingerprint: 'fp-l4' },
      brief: { text: `brief ${input.attempt}\n`, taskBrief: { ticket: input.issue.id, attempt: input.attempt, briefPath: input.briefPath, workspace: input.workspace, AGENTS_MD: { channel: 'native', target: input.agentsTarget } } },
    } as never),
    config: { ...ENGINE_CONFIG_DEFAULTS, company: 'demo' as never, rootDir: dir, aiwsRoot: dir, defaultPersonId: 'ENG-1', deptFallback: DEPT, defaultLane: 'core', actor: 'PLN-9', flows: FLOWS },
    people: () => ROSTER,
    budgetDeps: { ledger, makeId: (ts: number) => `b-${ts}-${(idN += 1)}` },
    costGuard: () => undefined,
    modelTiers: undefined,
    inflight: new Map(),
    mergeRun: { targetBranch: 'dev', gateCommand: ['bun', 'run', 'test'], git, gate: { run: async () => ({ code: 0, note: 'ok' }) } },
    mergeLease: createMergeLeaseRegistry(30 * 60_000),
    seq: () => (seqN += 1),
    now: () => 1_000,
    makeId: () => ulid((idN += 1)),
    makeEvent: (name, issue, attempt, tickEvents, extra) => {
      const evt = { id: ulid((idN += 1)), ts: 1_000, company: 'demo', issue: issue.id, event: name, actor: 'PLN-9', attempt, level: 1, dept: DEPT, tokens: extra?.tokens ?? { input: 0 }, ...(extra?.note !== undefined ? { note: extra.note } : {}) } as EventRecord
      ledger.appendEvent(evt)
      events.push(evt)
      if (tickEvents !== events) tickEvents.push(evt)
      return evt
    },
    syncMirror: () => undefined,
    resolvePerson: () => ROSTER[0],
    flowOf: (issue: { type?: string; level?: number }) => resolveTicketFlow(FLOWS, issue.type, issue.level),
  }
  const ticket = await platform.issues.create({ title: 'L4 合并单', type: 'devtask', dept: DEPT, level: 1, assignee: 'ENG-1', initialState: '待验收' })
  ledger.kvSet(`proposal.l4.dispatch.${ticket.id}`, JSON.stringify({ proposal_id: PID, domain: 'docs', mode: 'canary', created_day: '2026-10-24', actor: 'daemon:auto-l4', at: '2026-10-24T00:00:00.000Z', assignee: 'ENG-1', reason: 'authorized', status: 'dispatched' }))
  const gateEvents: EventRecord[] = []
  let gseq = 0
  const store: ProposalImportStore = {
    kvGet: (k) => ledger.kvGet(k),
    kvSet: (k, v) => { ledger.kvSet(k, v) },
    kvDelete: (k) => { ledger.db.prepare('DELETE FROM daemon_kv WHERE key = ?').run(k) },
    appendEvent: (e) => { gateEvents.push(e); ledger.appendEvent(e) },
    listProposalEntries: () => {
      const rows = ledger.db.prepare("SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.%'").all() as unknown as Array<Record<string, unknown>>
      return rows.flatMap((r) => typeof r['key'] === 'string' && typeof r['value'] === 'string' ? [{ key: r['key'], value: r['value'] }] : [])
    },
  }
  host.proposalL4Gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store, company: 'demo', rootDir: dir, clock: () => 1_000, makeId: () => ulid(9900 + (gseq += 1)), approvalKeys: [], timezone: 'UTC', log: () => {} })!
  const ws = path.join(dir, 'ws')
  mkdirSync(path.join(ws, 'repo'), { recursive: true })
  const summaryPath = path.join(ws, 'summary.json')
  writeFileSync(summaryPath, FAKE_SUMMARY_JSON, 'utf8')
  ledger.insertWorkRecord({ id: 'wr-1', issue: ticket.id, person_id: 'ENG-1', executor: 'fake-mg', session_id: 'fake-mg-1', lane: 'core', started_at: 1, attempt: 1, status: 'running' })
  ledger.endWorkRecord('wr-1', { ended_at: 2, status: 'done', summary_ref: summaryPath, ...({ executor_session_id: 'fake-mg-1-exec' }) })
  ledger.appendEvent({ id: ulid(900 + (gseq += 1)), ts: 1, company: 'demo', issue: ticket.id, event: 'DISPATCH', actor: 'PLN-9', attempt: 1, level: 1, dept: DEPT, tokens: { input: 0 } } as EventRecord)
  const repo = path.join(ws, 'repo')
  gitCmd(repo, 'init', '-q', '-b', 'dev')
  writeFileSync(path.join(repo, 'AGENTS.md'), 'base\n')
  gitCmd(repo, 'add', '.')
  gitCmd(repo, 'commit', '-qm', 'base')
  gitCmd(repo, 'checkout', '-qb', 'feat')
  mkdirSync(path.join(repo, 'docs', 'reports'), { recursive: true })
  writeFileSync(path.join(repo, 'docs', 'reports', 'l4.md'), 'report\n')
  gitCmd(repo, 'add', '.')
  gitCmd(repo, 'commit', '-qm', 'l4 docs report')
  const reviewTip = gitCmd(repo, 'rev-parse', 'HEAD')
  return { host, ledger, events, repo, reviewTip, gateEvents, ticketId: ticket.id }
}

describe('A 崩溃对账 / 自动降级 / diff 越权接线', () => {
  it('authorized 崩溃对账：lookupFact=true→dispatched（不重复占帽）；false/不可判定→dispatch-failed+ESCALATE+hold（仍计帽、不自动重派）', () => {
    const root = tmp()
    const mkAuth = () => JSON.stringify({
      proposal_id: PID, domain: 'docs', mode: 'canary', created_day: '2026-12-25', actor: 'daemon:auto-l4',
      at: '2026-12-25T12:00:00.000Z', assignee: 'AGENT-1', reason: 'authorized', status: 'authorized',
    })
    // 已派发事实 -> 对账补 dispatched
    const f1 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }, { key: 'proposal.l4.dispatch.T-1', value: mkAuth() }])
    const g1 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f1.store, company: 'demo', rootDir: root, clock: () => T0, makeId: f1.makeId, approvalKeys: [KEY], timezone: 'UTC', lookupDispatchFact: () => true })!
    const t1 = g1.beginTick()
    expect(JSON.parse(f1.kv.get('proposal.l4.dispatch.T-1') ?? '{}')).toMatchObject({ status: 'dispatched', reason: 'reconciled-dispatched' })
    expect(t1.evaluate(contractIssue({ id: 'T-1' }), 'provenance-l3')).toMatchObject({ allow: false, reason: 'already-dispatched' })
    expect(f1.kv.get('proposal.l4.hold')).toBeUndefined()

    // 未派发事实 -> 对账 dispatch-failed + ESCALATE + 自动 hold；仍计帽
    const f2 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-2') }, { key: 'proposal.l4.dispatch.T-2', value: mkAuth() }])
    const g2 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f2.store, company: 'demo', rootDir: root, clock: () => T0, makeId: f2.makeId, approvalKeys: [KEY], timezone: 'UTC', lookupDispatchFact: () => false })!
    g2.beginTick()
    expect(JSON.parse(f2.kv.get('proposal.l4.dispatch.T-2') ?? '{}')).toMatchObject({ status: 'dispatch-failed', reason: 'authorized-unreconciled' })
    expect(f2.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('authorized-unreconciled'))).toBe(true)
    expect(JSON.parse(f2.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'authorized-unreconciled', actor: 'daemon:auto-l4' })
    expect(g2.beginTick().evaluate(contractIssue({ id: 'T-2' }), 'provenance-l3')).toMatchObject({ allow: false })

    // 不可判定（无 lookup）-> fail-closed dispatch-failed
    const f3 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-3') }, { key: 'proposal.l4.dispatch.T-3', value: mkAuth() }])
    const g3 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f3.store, company: 'demo', rootDir: root, clock: () => T0, makeId: f3.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    g3.beginTick()
    expect(JSON.parse(f3.kv.get('proposal.l4.dispatch.T-3') ?? '{}')).toMatchObject({ status: 'dispatch-failed', reason: 'reconcile-unavailable' })
  })

  it('自动降级 hold：审计写失败/重复占帽/越权 diff 写 proposal.l4.hold（含原因/时刻/actor，不自动清）+ ESCALATE + ALERT', () => {
    const root = tmp()
    const logs: string[] = []
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    const failAudit: ProposalImportStore = { ...f.store, appendEvent: () => { throw new Error('audit down') } }
    const g = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: failAudit, company: 'demo', rootDir: root, clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC', log: (l) => logs.push(l) })!
    const t = g.beginTick(); t.evaluate(contractIssue(), 'provenance-l3'); expect(t.reserve(contractIssue())).toMatchObject({ ok: false, reason: 'audit-write-failed' })
    const hold = JSON.parse(f.kv.get('proposal.l4.hold') ?? '{}') as Record<string, unknown>
    expect(hold).toMatchObject({ reason: 'audit-write-failed', actor: 'daemon:auto-l4' })
    expect(typeof hold['at']).toBe('string')
    expect(logs.some((l) => l.includes('[ALERT]') && l.includes('audit-write-failed'))).toBe(true)
    // 已有 hold 不覆盖/不自动清
    const before = f.kv.get('proposal.l4.hold')
    g.markFailed('T-1', 'x')
    expect(f.kv.get('proposal.l4.hold')).toBe(before)
  })

  it('合并前 diff 枚举接线：真实 git base...branch 完整清单（A/M/R/二进制）交 evaluateL4Diff，违规阻断', async () => {
    const repo = tmp()
    const gitRun = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
    gitRun('init', '-q', '-b', 'dev')
    gitRun('config', 'user.email', 'test@example.invalid')
    gitRun('config', 'user.name', 'test')
    writeFileSync(path.join(repo, 'AGENTS.md'), 'base\n')
    writeFileSync(path.join(repo, 'old.txt'), 'old\n')
    gitRun('add', '.')
    gitRun('commit', '-qm', 'base')
    gitRun('checkout', '-qb', 'feat')
    mkdirSync(path.join(repo, 'docs', 'reports'), { recursive: true })
    writeFileSync(path.join(repo, 'docs', 'reports', 'x.md'), 'report\n')
    writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
    gitRun('mv', 'old.txt', 'new.txt')
    gitRun('add', '.')
    gitRun('commit', '-qm', 'feat')
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
    const git = createSpawnMergeGitPort()
    const entries = await git.diffEntries!(repo, 'dev', sha)
    expect(entries).toBeDefined()
    const byPath = new Map((entries ?? []).map((e) => [e.path, e]))
    expect(byPath.get('docs/reports/x.md')).toMatchObject({ status: 'A' })
    expect(byPath.get('bin.dat')).toMatchObject({ status: 'A', binary: true })
    expect(byPath.get('new.txt')).toMatchObject({ status: 'R' })
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-9') }])
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: repo, clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t = gate.beginTick(); t.evaluate(contractIssue({ id: 'T-9' }), 'provenance-l3'); t.reserve(contractIssue({ id: 'T-9' }))
    const verdict = gate.checkMergeDiff('T-9', entries)
    expect(verdict).toMatchObject({ checked: true, allow: false })
    expect(f.kv.get('proposal.l4.violation.T-9')).not.toBeNull()
    expect(f.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4')).toBe(true)
    // 只含白名单新增的 diff 通过
    const f2 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-10') }])
    const g2 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f2.store, company: 'demo', rootDir: repo, clock: () => T0, makeId: f2.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t2 = g2.beginTick(); t2.evaluate(contractIssue({ id: 'T-10' }), 'provenance-l3'); t2.reserve(contractIssue({ id: 'T-10' }))
    expect(g2.checkMergeDiff('T-10', [{ path: 'docs/reports/x.md', status: 'A' }])).toEqual({ checked: true, allow: true })
  })

  it('diff 越权：A 放行记录存在时 checkMergeDiff 违规/不可判定→proposal.l4.violation.<ticket>+ESCALATE(auto-l4)+hold；非 L4 单不检查', () => {
    const root = tmp()
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: root, clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    // 非 L4（无 dispatch 记录）不阻断
    expect(gate.checkMergeDiff('T-1', undefined)).toEqual({ checked: false, allow: true })
    const tick = gate.beginTick()
    expect(tick.evaluate(contractIssue(), 'provenance-l3')).toEqual({ allow: true })
    expect(tick.reserve(contractIssue())).toEqual({ ok: true })
    // 允许：docs 新增
    expect(gate.checkMergeDiff('T-1', [{ path: 'docs/reports/x.md', status: 'A' }])).toEqual({ checked: true, allow: true })
    // 违规：AGENTS.md 修改
    expect(gate.checkMergeDiff('T-1', [{ path: 'AGENTS.md', status: 'M' }])).toMatchObject({ checked: true, allow: false, reason: 'out-of-scope' })
    expect(JSON.parse(f.kv.get('proposal.l4.violation.T-1') ?? '{}')).toMatchObject({ ticket: 'T-1', kind: 'violation', reason: 'out-of-scope', actor: 'daemon:auto-l4' })
    expect(f.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('violation:out-of-scope'))).toBe(true)
    expect(JSON.parse(f.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ actor: 'daemon:auto-l4' })
    // 不可判定（entries=undefined/空/二进制/只读脚本写）→ hold/violation 记录并拒；已记录 violation 不再放行
    f.kv.delete('proposal.l4.hold')
    const f2 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-2') }])
    const g2 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f2.store, company: 'demo', rootDir: root, clock: () => T0, makeId: f2.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t2 = g2.beginTick(); t2.evaluate(contractIssue({ id: 'T-2' }), 'provenance-l3'); t2.reserve(contractIssue({ id: 'T-2' }))
    expect(g2.checkMergeDiff('T-2', undefined)).toMatchObject({ checked: true, allow: false, reason: 'scope-undecidable' })
    expect(JSON.parse(f2.kv.get('proposal.l4.violation.T-2') ?? '{}')).toMatchObject({ kind: 'hold', reason: 'scope-undecidable' })
    expect(g2.checkMergeDiff('T-2', [{ path: 'docs/reports/x.md', status: 'A' }])).toMatchObject({ checked: true, allow: false, reason: 'violation-recorded' })
  })

  it('M3 故障注入：release 审计写失败/状态读异常→hold+ALERT+ESCALATE（不自动清）', () => {
    // release-audit-failed：PATROL 写失败→删回执键+自动 hold+ESCALATE+ALERT
    const root1 = tmp()
    const logs1: string[] = []
    const f1 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    const patrolFail: ProposalImportStore = { ...f1.store, appendEvent: (e) => { if (e.event === 'PATROL') throw new Error('patrol down'); f1.store.appendEvent!(e) } }
    const g1 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: patrolFail, company: 'demo', rootDir: root1, clock: () => T0, makeId: f1.makeId, approvalKeys: [KEY], timezone: 'UTC', log: (l) => logs1.push(l) })!
    writeRelease(root1, releaseReq('T-1'))
    g1.beginTick()
    expect(f1.kv.get('proposal.l4.release.T-1')).toBeUndefined()
    expect(JSON.parse(f1.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'release-audit-failed', actor: 'daemon:auto-l4' })
    expect(logs1.some((l) => l.includes('[ALERT]') && l.includes('release-audit-failed'))).toBe(true)
    expect(f1.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('release-audit-failed'))).toBe(true)

    // release 状态读异常（readGateState 抛）→ hold state-unavailable + ESCALATE + ALERT
    const root2 = tmp()
    const logs2: string[] = []
    const f2 = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    const killReadFail: ProposalImportStore = { ...f2.store, kvGet: (k) => { if (k === 'proposal.kill') throw new Error('kv read down'); return f2.store.kvGet(k) } }
    const g2 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: killReadFail, company: 'demo', rootDir: root2, clock: () => T0, makeId: f2.makeId, approvalKeys: [KEY], timezone: 'UTC', log: (l) => logs2.push(l) })!
    writeRelease(root2, releaseReq('T-1'))
    g2.beginTick()
    expect(JSON.parse(f2.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'state-unavailable', actor: 'daemon:auto-l4' })
    expect(logs2.some((l) => l.includes('[ALERT]') && l.includes('state-unavailable'))).toBe(true)
    expect(f2.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('release-state-unavailable'))).toBe(true)
  })

  it('M3 故障注入：markDispatched PATROL/状态写失败、reconcile 写失败→hold+ALERT+ESCALATE', () => {
    const auth = (ticket: string) => JSON.stringify({
      proposal_id: PID, domain: 'docs', mode: 'canary', created_day: '2026-12-25', actor: 'daemon:auto-l4',
      at: '2026-12-25T12:00:00.000Z', assignee: 'AGENT-1', reason: 'authorized', status: 'authorized', ticket,
    })
    // markDispatched：PATROL 失败→已写 dispatched 但自动 hold（audit-write-failed）
    const root1 = tmp()
    const logs1: string[] = []
    const f1 = memStore([{ key: 'proposal.l4.dispatch.T-1', value: auth('T-1') }])
    const patrolFail: ProposalImportStore = { ...f1.store, appendEvent: (e) => { if (e.event === 'PATROL') throw new Error('patrol down'); f1.store.appendEvent!(e) } }
    const g1 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: patrolFail, company: 'demo', rootDir: root1, clock: () => T0, makeId: f1.makeId, approvalKeys: [KEY], timezone: 'UTC', log: (l) => logs1.push(l) })!
    g1.markDispatched('T-1')
    expect(JSON.parse(f1.kv.get('proposal.l4.dispatch.T-1') ?? '{}')).toMatchObject({ status: 'dispatched' })
    expect(JSON.parse(f1.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'audit-write-failed', actor: 'daemon:auto-l4' })
    expect(logs1.some((l) => l.includes('[ALERT]') && l.includes('audit-write-failed'))).toBe(true)
    expect(f1.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('audit-write-failed'))).toBe(true)

    // markDispatched：状态写失败→保持 authorized + hold（dispatched-state-write-failed）
    const root2 = tmp()
    const logs2: string[] = []
    const f2 = memStore([{ key: 'proposal.l4.dispatch.T-2', value: auth('T-2') }])
    const dispatchWriteFail: ProposalImportStore = { ...f2.store, kvSet: (k, v) => { if (k === 'proposal.l4.dispatch.T-2') throw new Error('kv write down'); f2.store.kvSet(k, v) } }
    const g2 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: dispatchWriteFail, company: 'demo', rootDir: root2, clock: () => T0, makeId: f2.makeId, approvalKeys: [KEY], timezone: 'UTC', log: (l) => logs2.push(l) })!
    g2.markDispatched('T-2')
    expect(JSON.parse(f2.kv.get('proposal.l4.dispatch.T-2') ?? '{}')).toMatchObject({ status: 'authorized' })
    expect(JSON.parse(f2.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'dispatched-state-write-failed', actor: 'daemon:auto-l4' })
    expect(logs2.some((l) => l.includes('[ALERT]') && l.includes('dispatched-state-write-failed'))).toBe(true)
    expect(f2.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4')).toBe(true)

    // reconcile（fact=true）状态写失败→保持 authorized + hold（reconcile-write-failed）
    const root3 = tmp()
    const logs3: string[] = []
    const f3 = memStore([{ key: 'proposal.l4.dispatch.T-3', value: auth('T-3') }])
    const recWriteFail: ProposalImportStore = { ...f3.store, kvSet: (k, v) => { if (k === 'proposal.l4.dispatch.T-3') throw new Error('kv write down'); f3.store.kvSet(k, v) } }
    const g3 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: recWriteFail, company: 'demo', rootDir: root3, clock: () => T0, makeId: f3.makeId, approvalKeys: [KEY], timezone: 'UTC', lookupDispatchFact: () => true, log: (l) => logs3.push(l) })!
    g3.beginTick()
    expect(JSON.parse(f3.kv.get('proposal.l4.dispatch.T-3') ?? '{}')).toMatchObject({ status: 'authorized' })
    expect(JSON.parse(f3.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'reconcile-write-failed', actor: 'daemon:auto-l4' })
    expect(logs3.some((l) => l.includes('[ALERT]') && l.includes('reconcile-write-failed'))).toBe(true)
    expect(f3.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('reconcile-write-failed'))).toBe(true)

    // reconcile（fact=true）PATROL 失败→dispatched 已写 + hold（audit-write-failed）
    const root4 = tmp()
    const logs4: string[] = []
    const f4 = memStore([{ key: 'proposal.l4.dispatch.T-4', value: auth('T-4') }])
    const recPatrolFail: ProposalImportStore = { ...f4.store, appendEvent: (e) => { if (e.event === 'PATROL') throw new Error('patrol down'); f4.store.appendEvent!(e) } }
    const g4 = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: recPatrolFail, company: 'demo', rootDir: root4, clock: () => T0, makeId: f4.makeId, approvalKeys: [KEY], timezone: 'UTC', lookupDispatchFact: () => true, log: (l) => logs4.push(l) })!
    g4.beginTick()
    expect(JSON.parse(f4.kv.get('proposal.l4.dispatch.T-4') ?? '{}')).toMatchObject({ status: 'dispatched' })
    expect(JSON.parse(f4.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'audit-write-failed', actor: 'daemon:auto-l4' })
    expect(logs4.some((l) => l.includes('[ALERT]') && l.includes('audit-write-failed'))).toBe(true)
    expect(f4.events.some((e) => e.event === 'ESCALATE' && e.actor === 'daemon:auto-l4' && e.note?.includes('audit-write-failed'))).toBe(true)
  })

  it('M1 收口 diff 基线：真实合并后 dev...reviewTip 为空，改按 mergeTip^1..mergeTip 放行白名单', async () => {
    const st = await l4MergeStack()
    const r = await runMergeAction(st.host, { type: 'merge', ticket: st.ticketId, toState: '已交付' }, buildEventIndex(st.ledger.queryEvents()), st.events, { budgetReserved: 0, budgetRefused: 0 }, new Map([[st.ticketId, '批准' as const]]))
    expect(r.mutated).toBe(true)
    const entry = st.host.inflight.get(st.ticketId)
    expect(entry?.mergeRun?.reviewTip).toBe(st.reviewTip)
    if (entry === undefined) throw new Error('inflight 缺位')
    gitCmd(st.repo, 'checkout', '-q', 'dev')
    gitCmd(st.repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge l4 docs report')
    expect(gitCmd(st.repo, 'diff', '--name-only', `dev...${st.reviewTip}`)).toBe('')
    recordAcceptance({ ledger: st.ledger, company: 'demo', ticket: st.ticketId, status: 'pass', by: 'QA-1', evidence: 'l4-merge-pass', signoff: 'lead-verifier', at: 999, makeId: () => ulid(9800) })
    entry.foldCompleted = true
    entry.foldNonEmpty = true
    const errs: string[] = []
    const verdict = await closeOutMergeHarvest(st.host, st.host.registry.resolve('fake-mg'), entry, st.events, errs)
    expect(verdict).toBe('completed')
    expect(errs).toEqual([])
    expect(st.ledger.kvGet(`proposal.l4.violation.${st.ticketId}`)).toBeNull()
    expect(st.ledger.kvGet('proposal.l4.hold')).toBeNull()
    expect(st.events.some((e) => e.event === 'MERGE')).toBe(true)
    st.ledger.close()
  })

  it('M1 越权：合并前白名单通过、合并夹带 AGENTS.md 修改→收口 violation+hold 阻断；合并前越权不派发', async () => {
    const st = await l4MergeStack()
    await runMergeAction(st.host, { type: 'merge', ticket: st.ticketId, toState: '已交付' }, buildEventIndex(st.ledger.queryEvents()), st.events, { budgetReserved: 0, budgetRefused: 0 }, new Map([[st.ticketId, '批准' as const]]))
    const entry = st.host.inflight.get(st.ticketId)
    if (entry === undefined) throw new Error('inflight 缺位')
    gitCmd(st.repo, 'checkout', '-q', 'feat')
    writeFileSync(path.join(st.repo, 'AGENTS.md'), 'tampered\n')
    gitCmd(st.repo, 'add', '.')
    gitCmd(st.repo, 'commit', '-qm', 'out-of-scope change')
    gitCmd(st.repo, 'checkout', '-q', 'dev')
    gitCmd(st.repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge out-of-scope')
    const verdict = await closeOutMergeHarvest(st.host, st.host.registry.resolve('fake-mg'), entry, st.events, [])
    expect(verdict).toBe('failed')
    expect(JSON.parse(st.ledger.kvGet(`proposal.l4.violation.${st.ticketId}`) ?? '{}')).toMatchObject({ ticket: st.ticketId, kind: 'violation', reason: 'out-of-scope', actor: 'daemon:auto-l4' })
    expect(JSON.parse(st.ledger.kvGet('proposal.l4.hold') ?? '{}')).toMatchObject({ actor: 'daemon:auto-l4' })
    expect(st.events.some((e) => e.event === 'GATE_FAIL')).toBe(true)
    expect(st.events.some((e) => e.event === 'MERGE')).toBe(false)
    st.ledger.close()

    const st2 = await l4MergeStack()
    writeFileSync(path.join(st2.repo, 'AGENTS.md'), 'tampered\n')
    gitCmd(st2.repo, 'add', '.')
    gitCmd(st2.repo, 'commit', '-qm', 'out-of-scope before dispatch')
    const r2 = await runMergeAction(st2.host, { type: 'merge', ticket: st2.ticketId, toState: '已交付' }, buildEventIndex(st2.ledger.queryEvents()), st2.events, { budgetReserved: 0, budgetRefused: 0 }, new Map([[st2.ticketId, '批准' as const]]))
    expect(r2.counted).toBe(false)
    expect(r2.result.ok).toBe(true)
    expect(st2.host.inflight.has(st2.ticketId)).toBe(false)
    expect(JSON.parse(st2.ledger.kvGet(`proposal.l4.violation.${st2.ticketId}`) ?? '{}')).toMatchObject({ kind: 'violation', reason: 'out-of-scope' })
    expect(st2.events.some((e) => e.event === 'DISPATCH')).toBe(false)
    st2.ledger.close()
  })
})

