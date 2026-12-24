/**
 * L4 部件 A 必改项复验测试：崩溃对账 / 自动降级 hold / diff 清单越权接线（含真实 git 枚举）。
 * 依据：docs/quality/proposal-import-l4.a-impl-review.md 必改 3/5/6、proposal-import-l4.md §2.3/§4.2/§7.3。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { EventRecord, IssueRecord } from '@studio-next/contract'
import {
  createProposalL4Gate,
  type ProposalApprovalKey,
  type ProposalImportStore,
} from '../../../src/control/proposal-import/index.ts'
import { createSpawnMergeGitPort } from '../../../src/engine/merge/default-deps.ts'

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
})

