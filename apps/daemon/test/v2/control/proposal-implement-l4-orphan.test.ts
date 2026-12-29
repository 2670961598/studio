/**
 * L4 部件 A：boot-orphan 受控重派（dispatched 记录 + 平台回退新单 + 完整授权字段）。
 * 依据：docs/quality/proposal-import-l4.md v2 §4.2/§5.2（孤儿重派边界/授权复用/审计）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import type { CompanySnapshot, EventRecord, FlowPlatform, IssueRecord, PersonRef } from '@studio-next/contract'
import { openLedger } from '@studio-next/store'
import {
  createProposalL4Gate,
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
const AUTH = 'a'.repeat(64)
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
function tmp(): string { const d = mkdtempSync(path.join(tmpdir(), 'proposal-l4-orphan-')); TMP.push(d); return d }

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

function contractIssue(over: Partial<IssueRecord> = {}): IssueRecord {
  return { id: 'T-1', title: 'L3 白名单单', state: '新单', type: 'task', level: 0, assignee: 'AGENT-1', description: L3_DESC(), updated: '2026-12-25T00:00:00.000Z', ...over }
}

const orphanRecord = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  proposal_id: PID, domain: 'docs', mode: 'canary', created_day: '2026-12-25', actor: 'daemon:auto-l4',
  at: '2026-12-25T11:39:29.000Z', assignee: 'AGENT-1', authorization_ref: AUTH,
  reason: 'dispatched', status: 'dispatched', ...over,
})

const SNAPSHOT: CompanySnapshot = {
  slug: 'l4-corp', name: 'L4 回归公司', level: 2, charter: 'charter.md', platform: { platform: 'localfile' },
  departments: [{ name: '工程部', path: 'departments/工程部', parent: null, leader: 'AGENT-1', level: 2, lanes: ['core'], functions: ['交付'], relations: [] }],
  people: [{ id: 'AGENT-1', name: '示例工程师', login: 'agent-1', level: 2, dept: 'departments/工程部' }],
  jobs: [],
}

function buildEngine(name: string, opts: { implement: 'false' | 'canary' | 'on'; sourceHold?: boolean; cap?: number }) {
  const dir = tmp()
  const company = SNAPSHOT.slug
  const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
  const platform = createFakePlatform({ now: () => new Date(T0).toISOString() })
  const registry = createRegistry()
  registry.register(createFakeAdapter({ name: 'fake' }), { default: true })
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
function seed(ledger: ReturnType<typeof openLedger>, ticket: string, pid: string): void {
  ledger.kvSet(`proposal.${pid}`, indexL3(ticket, { proposal_id: pid }))
}
function decisionsOf(report: TickReport, ticket: string): string[] {
  return report.phases.stateDiff.decisions.filter((d) => d.ticket === ticket).map((d) => d.code)
}
async function newIssue(platform: FlowPlatform, title: string, description: string): Promise<IssueRecord> {
  return platform.issues.create({ title, description, type: 'task', initialState: '新单', level: 0 })
}

describe('A boot-orphan 受控重派（dispatched + 平台回退新单 + 完整授权字段）', () => {
  it('dispatched+新单+完整字段→allow/reserve 覆写 authorized 并保留授权；markDispatched 后再 hold；同票不新增日帽计数', () => {
    const f = memStore([
      { key: `proposal.${PID}`, value: indexL3('T-1') },
      { key: 'proposal.PROP-20261225-03', value: indexL3('T-2', { proposal_id: 'PROP-20261225-03' }) },
      { key: 'proposal.l4.dispatch.T-1', value: JSON.stringify(orphanRecord()) },
    ])
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t = gate.beginTick()
    const issue = contractIssue({ id: 'T-1', state: '新单' })
    expect(t.evaluate(issue, 'provenance-l3')).toEqual({ allow: true })
    expect(gate.assigneeFor('T-1')).toBe('AGENT-1')
    expect(t.reserve(issue)).toEqual({ ok: true })
    expect(JSON.parse(f.kv.get('proposal.l4.dispatch.T-1') ?? '{}')).toMatchObject({
      status: 'authorized', proposal_id: PID, domain: 'docs', mode: 'canary',
      assignee: 'AGENT-1', authorization_ref: AUTH, redispatch: 'orphan-redispatch',
    })
    expect(f.events.some((e) => e.event === 'PATROL' && e.actor === 'daemon:auto-l4'
      && e.note?.includes('reason=authorized') && e.note?.includes('redispatch=orphan-redispatch')
      && e.note?.includes(`authorization_ref=${AUTH}`))).toBe(true)
    t.markDispatched('T-1')
    const after = JSON.parse(f.kv.get('proposal.l4.dispatch.T-1') ?? '{}')
    expect(after).toMatchObject({ status: 'dispatched', assignee: 'AGENT-1', authorization_ref: AUTH, redispatch: 'orphan-redispatch' })
    // 同票重派不额外占帽：另一张同日新单仍被帽拦
    const t2 = gate.beginTick()
    expect(t2.evaluate(contractIssue({ id: 'T-2', description: L3_DESC('ops', 'docs', 'PROP-20261225-03') }), 'provenance-l3')).toMatchObject({ allow: false, reason: 'daily-cap' })
    // markDispatched 后回到已派发态：再判定 hold already-dispatched
    expect(gate.beginTick().evaluate(contractIssue({ id: 'T-1', state: '已派发' }), 'provenance-l3')).toMatchObject({ allow: false, reason: 'already-dispatched' })
    expect(gate.beginTick().evaluate(issue, 'provenance-l3')).toMatchObject({ allow: true })
  })

  it('防误重派：已派发/新单缺 assignee 或 auth_ref/非法字段保持原 hold；authorized/dispatch-failed 语义不变', () => {
    const cases: Array<{ over: Record<string, unknown>; state?: string; reason: string }> = [
      { over: {}, state: '已派发', reason: 'already-dispatched' },
      { over: {}, state: 'return', reason: 'already-dispatched' },
      { over: { assignee: '' }, reason: 'already-dispatched' },
      { over: { authorization_ref: '' }, reason: 'already-dispatched' },
      { over: { proposal_id: 'BAD' }, reason: 'already-dispatched' },
      { over: { domain: 'scripts' }, reason: 'already-dispatched' },
      { over: { mode: 'bogus' }, reason: 'already-dispatched' },
      { over: { status: 'dispatch-failed' }, reason: 'dispatch-failed' },
    ]
    for (const c of cases) {
      const f = memStore([
        { key: `proposal.${PID}`, value: indexL3('T-1') },
        { key: 'proposal.l4.dispatch.T-1', value: JSON.stringify(orphanRecord(c.over)) },
      ])
      const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
      const t = gate.beginTick()
      expect(t.evaluate(contractIssue({ id: 'T-1', state: c.state ?? '新单' }), 'provenance-l3')).toMatchObject({ allow: false, reason: c.reason })
    }
    // authorized 保持原 hold（拍首对账前已有 authorized 记录；不触发对账改写）
    const fa = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    const ga = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: fa.store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: fa.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const ta = ga.beginTick()
    fa.kv.set('proposal.l4.dispatch.T-1', JSON.stringify(orphanRecord({ status: 'authorized' })))
    expect(ta.evaluate(contractIssue({ id: 'T-1' }), 'provenance-l3')).toMatchObject({ allow: false, reason: 'already-authorized' })
    // 缺 assignee 字段（非空串）也 hold
    const miss = orphanRecord()
    delete miss['assignee']
    const fm = memStore([
      { key: `proposal.${PID}`, value: indexL3('T-1') },
      { key: 'proposal.l4.dispatch.T-1', value: JSON.stringify(miss) },
    ])
    const gm = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: fm.store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: fm.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    expect(gm.beginTick().evaluate(contractIssue({ id: 'T-1' }), 'provenance-l3')).toMatchObject({ allow: false, reason: 'already-dispatched' })
  })

  it('reserve 正常重复派发仍 block duplicate-dispatch+auto-hold（无 auth_ref 的 dispatched 记录）', () => {
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    let now = T0
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: tmp(), clock: () => now, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t = gate.beginTick()
    expect(t.evaluate(contractIssue({ id: 'T-1' }), 'provenance-l3')).toEqual({ allow: true })
    f.kv.set('proposal.l4.dispatch.T-1', JSON.stringify(orphanRecord({ authorization_ref: undefined, created_day: '2026-12-25' })))
    now = Date.parse('2026-12-26T12:00:00.000Z')
    expect(t.reserve(contractIssue({ id: 'T-1' }))).toEqual({ ok: false, reason: 'already-dispatched' })
    expect(JSON.parse(f.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'duplicate-dispatch', actor: 'daemon:auto-l4' })
  })

  it('集成：boot 孤儿回退（已派发记录+新单+授权字段）→ S hold 被 A allow 放行、state-diff 重派且保留授权/不写平台 assignee', async () => {
    const s = buildEngine('orphan', { implement: 'canary', cap: 1 })
    const l3 = await newIssue(s.platform, '[提案] 孤儿重派', L3_DESC())
    seed(s.ledger, l3.id, PID)
    s.ledger.kvSet(`proposal.l4.dispatch.${l3.id}`, JSON.stringify(orphanRecord()))
    const r = await s.engine.tick()
    expect((await s.platform.issues.get(l3.id)).state).toBe('已派发')
    expect((await s.platform.issues.get(l3.id)).assignee).toBeUndefined()
    expect(decisionsOf(r, l3.id)).not.toContain('L3_SOURCE_HOLD')
    expect(JSON.parse(s.ledger.kvGet(`proposal.l4.dispatch.${l3.id}`) ?? '{}')).toMatchObject({
      status: 'dispatched', assignee: 'AGENT-1', authorization_ref: AUTH, redispatch: 'orphan-redispatch',
    })
    const evs = s.ledger.queryEvents({ company: SNAPSHOT.slug, issue: l3.id })
    expect(evs.some((e) => e.event === 'PATROL' && e.actor === 'daemon:auto-l4' && e.note?.includes('redispatch=orphan-redispatch'))).toBe(true)
    expect(evs.some((e) => e.event === 'PATROL' && e.note?.includes('reason=dispatched'))).toBe(true)
  })

  it('孤儿重派 + PATROL 审计写失败：恢复原 dispatched 记录（assignee/auth_ref 保留）、hold audit-write-failed、不派发', () => {
    const raw = JSON.stringify(orphanRecord())
    const f = memStore([
      { key: `proposal.${PID}`, value: indexL3('T-1') },
      { key: 'proposal.l4.dispatch.T-1', value: raw },
    ])
    f.store.appendEvent = () => { throw new Error('audit down') }
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t = gate.beginTick()
    const issue = contractIssue({ id: 'T-1', state: '新单' })
    expect(t.evaluate(issue, 'provenance-l3')).toEqual({ allow: true })
    expect(t.reserve(issue)).toEqual({ ok: false, reason: 'audit-write-failed' })
    expect(f.kv.has('proposal.l4.dispatch.T-1')).toBe(true)
    expect(f.kv.get('proposal.l4.dispatch.T-1')).toBe(raw)
    expect(JSON.parse(f.kv.get('proposal.l4.dispatch.T-1') ?? '{}')).toMatchObject({ status: 'dispatched', assignee: 'AGENT-1', authorization_ref: AUTH })
    expect(JSON.parse(f.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'audit-write-failed', actor: 'daemon:auto-l4' })
  })

  it('孤儿重派审计失败且原记录恢复写失败：不删键、仍 hold audit-write-failed', () => {
    const raw = JSON.stringify(orphanRecord())
    const f = memStore([
      { key: `proposal.${PID}`, value: indexL3('T-1') },
      { key: 'proposal.l4.dispatch.T-1', value: raw },
    ])
    f.store.appendEvent = () => { throw new Error('audit down') }
    const set = f.store.kvSet
    f.store.kvSet = (k, v) => {
      if (k === 'proposal.l4.dispatch.T-1' && v === raw) throw new Error('restore fail')
      set(k, v)
    }
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t = gate.beginTick()
    const issue = contractIssue({ id: 'T-1', state: '新单' })
    expect(t.evaluate(issue, 'provenance-l3')).toEqual({ allow: true })
    expect(t.reserve(issue)).toEqual({ ok: false, reason: 'audit-write-failed' })
    expect(f.kv.has('proposal.l4.dispatch.T-1')).toBe(true)
    expect(JSON.parse(f.kv.get('proposal.l4.dispatch.T-1') ?? '{}')).toMatchObject({ assignee: 'AGENT-1', authorization_ref: AUTH })
    expect(JSON.parse(f.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'audit-write-failed' })
  })

  it('正常首次派发 + PATROL 审计写失败：仍删除新占帽键、不派发、hold audit-write-failed', () => {
    const f = memStore([{ key: `proposal.${PID}`, value: indexL3('T-1') }])
    f.store.appendEvent = () => { throw new Error('audit down') }
    const gate = createProposalL4Gate({ mode: 'canary', dailyCap: 1, store: f.store, company: 'demo', rootDir: tmp(), clock: () => T0, makeId: f.makeId, approvalKeys: [KEY], timezone: 'UTC' })!
    const t = gate.beginTick()
    const issue = contractIssue({ id: 'T-1' })
    expect(t.evaluate(issue, 'provenance-l3')).toEqual({ allow: true })
    expect(t.reserve(issue)).toEqual({ ok: false, reason: 'audit-write-failed' })
    expect(f.kv.has('proposal.l4.dispatch.T-1')).toBe(false)
    expect(JSON.parse(f.kv.get('proposal.l4.hold') ?? '{}')).toMatchObject({ reason: 'audit-write-failed', actor: 'daemon:auto-l4' })
  })

  it('集成 default off：A 不装配零动作，孤儿记录不被改写，S 仍 hold 在 新单', async () => {
    const s = buildEngine('orphan-off', { implement: 'false', sourceHold: true })
    expect(s.gate).toBeUndefined()
    const l3 = await newIssue(s.platform, '[提案] 孤儿 off', L3_DESC())
    seed(s.ledger, l3.id, PID)
    const raw = JSON.stringify(orphanRecord())
    s.ledger.kvSet(`proposal.l4.dispatch.${l3.id}`, raw)
    const r = await s.engine.tick()
    expect((await s.platform.issues.get(l3.id)).state).toBe('新单')
    expect(decisionsOf(r, l3.id)).toContain('L3_SOURCE_HOLD')
    expect(s.ledger.kvGet(`proposal.l4.dispatch.${l3.id}`)).toBe(raw)
  })
})
