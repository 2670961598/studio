/**
 * 部件 S 引擎接线集成：默认关零行为；开 S 仅 hold L3 来源单（不派发/不占槽/不写 seen），
 * L2 人工单与普通单正常派发（1999 式回归）；重复拍不刷屏；在途/已派发 L3 不回收。
 * 依据：docs/quality/proposal-import-l4.md v2 §5.1、AC-L4-01a/b/c/03/07。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import type { CompanySnapshot, IssueRecord, PersonRef, FlowPlatform } from '@studio-next/contract'
import { openLedger } from '@studio-next/store'
import { createEngine, ENGINE_CONFIG_DEFAULTS, type TickReport } from '../../../src/engine/engine.ts'
import { createFakeAdapter, createFakePlatform } from '../../../src/engine/fakes.ts'
import { createDefaultGateRunner } from '../../../src/engine/gate.ts'
import { createDefaultAssembler } from '../../../src/engine/prompt-assembly.ts'
import { wireProposalSourceHoldFromServe } from '../../../src/control/proposal-import/index.ts'
import { sourceHoldLinesOf } from '../../../src/assembly/render/tick.ts'

const SNAPSHOT: CompanySnapshot = {
  slug: 'source-hold-corp',
  name: 'S 来源 hold 回归公司',
  level: 2,
  charter: 'charter.md',
  platform: { platform: 'localfile' },
  departments: [
    { name: '工程部', path: 'departments/工程部', parent: null, leader: 'AGENT-1', level: 2, lanes: ['core'], functions: ['交付'], relations: [] },
  ],
  people: [{ id: 'AGENT-1', name: '示例工程师', login: 'agent-1', level: 2, dept: 'departments/工程部' }],
  jobs: [],
}
const T0 = Date.parse('2026-12-22T12:00:00.000Z')
const PID_L3 = 'PROP-20261222-01'
const PID_L2 = 'PROP-20261222-02'
const L3_DESC = `## 提案\n- proposal_id: ${PID_L3}\n- priority: P2\n\n## 自动建单（L3）\n- actor: daemon:auto-l3\n- mode: canary\n`
const L2_DESC = `## 提案\n- proposal_id: ${PID_L2}\n- priority: P0\n\n## 人工确认\n- actor: PRODUCER-0\n`

const TMP: string[] = []
afterAll(() => { for (const d of TMP.splice(0)) rmSync(d, { recursive: true, force: true }) })

function deterministicIds(): (ts: number) => string {
  let n = 0
  return () => '0'.repeat(10) + String((n += 1)).padStart(16, '0')
}

function buildStack(name: string, sourceHold: boolean) {
  const dir = mkdtempSync(path.join(tmpdir(), 'source-hold-'))
  TMP.push(dir)
  const company = SNAPSHOT.slug
  const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
  const platform = createFakePlatform({ now: () => new Date(T0).toISOString() })
  const registry = createRegistry()
  registry.register(createFakeAdapter({ name: 'fake' }), { default: true })
  const person = SNAPSHOT.people[0] as PersonRef
  const makeId = deterministicIds()
  const face = wireProposalSourceHoldFromServe({
    config: { company, proposalSourceHold: sourceHold },
    ledger,
    clock: () => T0,
    makeId,
  })
  const engine = createEngine({
    platform,
    ledger,
    registry,
    assembler: createDefaultAssembler({
      fwkVersion: 'v0.5-test',
      frameworkPrompts: '你是 demo worker：按任务书产出 REPORT 与 summary。',
      snapshot: SNAPSHOT,
      acceptance: ['echo demo-ok'],
      docRefs: ['docs/17-§2（主循环七相位）'],
    }),
    gateRunner: createDefaultGateRunner(),
    clock: () => T0,
    config: {
      ...ENGINE_CONFIG_DEFAULTS,
      company,
      rootDir: dir,
      defaultPersonId: person.id,
      deptFallback: SNAPSHOT.departments[0]?.path ?? 'departments/工程部',
      defaultLane: SNAPSHOT.departments[0]?.lanes[0] ?? 'core',
      mirrorRescanEveryTicks: 1,
      limits: { maxActionsPerTick: 4, maxInflight: 4 },
      personInflightOverrides: { 'AGENT-1': 4 },
    },
    people: SNAPSHOT.people,
    makeId,
    ...(face !== undefined ? { proposalSourceHold: face } : {}),
  })
  return { dir, ledger, platform, engine, face, name }
}

function seedIndex(ledger: ReturnType<typeof openLedger>, ticket: string, pid: string, kind: 'l3' | 'l2'): void {
  const value = kind === 'l3'
    ? JSON.stringify({ state: 'ticket-created', issue_id: ticket, actor: 'daemon:auto-l3', proposal_id: pid, created_by: 'l3-auto' })
    : JSON.stringify({ state: 'ticket-created', issue_id: ticket, actor: 'PRODUCER-0', proposal_id: pid, approved_at: '2026-12-22T00:00:00.000Z', key_id: 'k-0123456789abcdef' })
  ledger.kvSet(`proposal.${pid}`, value)
}

async function createIssue(platform: FlowPlatform, title: string, description: string, initialState = '新单'): Promise<IssueRecord> {
  return platform.issues.create({ title, description, type: 'task', initialState, level: 0 })
}

function findDecision(report: TickReport, ticket: string): string[] {
  return report.phases.stateDiff.decisions.filter((d) => d.ticket === ticket).map((d) => d.code)
}

function eventsOf(ledger: ReturnType<typeof openLedger>, ticket: string) {
  return ledger.queryEvents({ issue: ticket })
}

describe('S 开=true：仅 L3 来源 hold，L2/普通单正常派发（1999 式回归）', () => {
  it('L3 新单 hold：不派发/不占槽/不耗 attempt/不写 decision/不写 proposal.seen；ESCALATE 一次；L2 与普通单派发', async () => {
    const s = buildStack('on', true)
    expect(s.face).toBeDefined()
    const l3 = await createIssue(s.platform, '[提案] L3 单', L3_DESC)
    const l2 = await createIssue(s.platform, '[提案] L2 人工单', L2_DESC)
    const plain = await createIssue(s.platform, '普通单无提案', '直接建单：无提案标记')
    await s.platform.issues.setField(plain.id, 'lane', 'other')
    seedIndex(s.ledger, l3.id, PID_L3, 'l3')
    seedIndex(s.ledger, l2.id, PID_L2, 'l2')

    const first = await s.engine.tick()
    expect(findDecision(first, l3.id)).toContain('L3_SOURCE_HOLD')
    expect(findDecision(first, l2.id)).not.toContain('L3_SOURCE_HOLD')
    expect(findDecision(first, plain.id)).not.toContain('L3_SOURCE_HOLD')
    expect((await s.platform.issues.get(l3.id)).state).toBe('新单')
    expect((await s.platform.issues.get(l2.id)).state).toBe('已派发')
    expect((await s.platform.issues.get(plain.id)).state).toBe('已派发')
    expect(first.phases.dispatch.dispatched).toBe(2)

    const l3Events = eventsOf(s.ledger, l3.id)
    expect(l3Events.filter((e) => e.event === 'DISPATCH')).toHaveLength(0)
    expect(l3Events.filter((e) => e.event === 'ESCALATE')).toHaveLength(1)
    const esc = l3Events.find((e) => e.event === 'ESCALATE')!
    expect(esc.actor).toBe('daemon:auto-l4')
    expect(esc.note).toContain('code=L3_SOURCE_HOLD')
    expect(esc.note).toContain('reason=provenance-l3')
    expect(s.ledger.listWorkRecords({ issue: l3.id })).toHaveLength(0)
    expect(eventsOf(s.ledger, l2.id).filter((e) => e.event === 'DISPATCH')).toHaveLength(1)
    expect(eventsOf(s.ledger, plain.id).filter((e) => e.event === 'DISPATCH')).toHaveLength(1)
    expect([...s.ledger.db.prepare("SELECT key FROM daemon_kv WHERE key LIKE 'proposal.seen.%'").all() as unknown as Array<{ key: string }>]).toHaveLength(0)

    // 观测行签名去重：首拍一行、第二拍同因不刷行；第二拍仍 hold 且 ESCALATE 仍恰一条
    const seen = new Map<string, string>()
    expect(sourceHoldLinesOf(first, seen)).toHaveLength(1)
    expect(sourceHoldLinesOf(first, seen)).toHaveLength(0)
    const second = await s.engine.tick()
    expect(findDecision(second, l3.id)).toContain('L3_SOURCE_HOLD')
    expect(sourceHoldLinesOf(second, seen)).toHaveLength(0)
    expect(eventsOf(s.ledger, l3.id).filter((e) => e.event === 'ESCALATE')).toHaveLength(1)
    expect((await s.platform.issues.get(l3.id)).state).toBe('新单')

    // kill / proposal.auto.hold / proposal.l4.hold 置位时 S 仍 hold（不放行、不自动清）
    s.ledger.kvSet('proposal.kill', '1')
    s.ledger.kvSet('proposal.auto.hold', '1')
    s.ledger.kvSet('proposal.l4.hold', '{"reason":"drill"}')
    const third = await s.engine.tick()
    expect(findDecision(third, l3.id)).toContain('L3_SOURCE_HOLD')
    expect((await s.platform.issues.get(l3.id)).state).toBe('新单')
    expect(s.ledger.kvGet('proposal.kill')).toBe('1')
    expect(s.ledger.kvGet('proposal.auto.hold')).toBe('1')
    expect(s.ledger.kvGet('proposal.l4.hold')).toBe('{"reason":"drill"}')
    s.ledger.close()
  })

  it('已派发/在途 L3 单不被 S 回收或改态', async () => {
    const s = buildStack('inflight', true)
    const l3 = await createIssue(s.platform, '[提案] 已在途 L3 单', L3_DESC, '已派发')
    seedIndex(s.ledger, l3.id, PID_L3, 'l3')
    const report = await s.engine.tick()
    expect(findDecision(report, l3.id)).not.toContain('L3_SOURCE_HOLD')
    expect((await s.platform.issues.get(l3.id)).state).toBe('已派发')
    expect(eventsOf(s.ledger, l3.id).filter((e) => e.event === 'ESCALATE')).toHaveLength(0)
    s.ledger.close()
  })
})

describe('S 性能回归（真实台账）：大量 PATROL 事件下 beginTick 有界且不扫 events', () => {
  it('不执行 events/PATROL 查询；PATROL-only 历史单不 hold；索引 L3 仍 hold；计时 <500ms', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'source-hold-perf-'))
    TMP.push(dir)
    const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
    for (let i = 0; i < 400; i += 1) {
      ledger.appendEvent({
        id: `0`.repeat(10) + String(900000 + i).padStart(16, '0'),
        ts: T0 + i,
        company: SNAPSHOT.slug,
        issue: `OLD-${i}`,
        event: 'PATROL',
        actor: 'daemon:auto-l3',
        attempt: 1,
        level: 1,
        dept: 'HQ',
        tokens: { input: 0 },
        note: 'intent=proposal-auto-create;auto=l3;mode=canary;proposal=PROP-20261222-99',
      })
    }
    for (let i = 0; i < 400; i += 1) {
      ledger.kvSet(`proposal.l4.dispatch.OLD-${i}`, '{"status":"dispatched"}')
      ledger.kvSet(`proposal.auto.run.2026-12-${String((i % 28) + 1).padStart(2, '0')}.${i}`, '{}')
      ledger.kvSet(`proposal.auto.attempt.PROP-20261222-99.${i}`, '{}')
      ledger.kvSet(`proposal.auto.firstSeen.2026-12-${String((i % 28) + 1).padStart(2, '0')}.${i}`, '{}')
    }
    ledger.kvSet(`proposal.${PID_L3}`, JSON.stringify({
      state: 'ticket-created', issue_id: 'T-1', actor: 'daemon:auto-l3', proposal_id: PID_L3, created_by: 'l3-auto',
    }))
    const face = wireProposalSourceHoldFromServe({
      config: { company: SNAPSHOT.slug, proposalSourceHold: true },
      ledger,
      clock: () => T0,
      makeId: deterministicIds(),
    })!
    const origPrepare = ledger.db.prepare.bind(ledger.db)
    const sqls: string[] = []
    ledger.db.prepare = ((sql: string) => {
      sqls.push(sql)
      return origPrepare(sql)
    }) as typeof ledger.db.prepare
    const started = Date.now()
    const tick = face.beginTick()
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(500)
    expect(sqls).toHaveLength(1)
    const listSql = sqls[0] ?? ''
    expect(listSql).toContain("key LIKE 'proposal.seen.%'")
    expect(listSql).toContain("key LIKE 'proposal.PROP-%'")
    expect(listSql).toContain("key LIKE 'proposal.auto.pending.%'")
    expect(listSql).not.toMatch(/LIKE\s+'proposal\.%'/)
    expect(listSql).not.toMatch(/proposal\.l4|proposal\.auto\.run|proposal\.auto\.attempt|proposal\.auto\.firstSeen/)
    expect(sqls.some((sql) => /\bevents\b/i.test(sql) || /PATROL/i.test(sql))).toBe(false)
    expect(tick.inspect(await_issue('OLD-1', '无描述'))).toEqual({ hold: false })
    expect(tick.inspect(await_issue('T-1', L3_DESC))).toMatchObject({ hold: true, reason: 'provenance-l3' })
    ledger.close()
  })
})

function await_issue(id: string, description?: string): IssueRecord {
  return { id, title: id, state: '新单', type: 'task', level: 0, updated: '2026-12-22T00:00:00.000Z', ...(description !== undefined ? { description } : {}) }
}

describe('S 默认关（proposalSourceHold=false）：S 不装配且 L3 行为与现状一致', () => {
  it('wire 返回 undefined；L3 单照常自动派发、无 L3_SOURCE_HOLD/ESCALATE', async () => {
    const s = buildStack('off', false)
    expect(s.face).toBeUndefined()
    const l3 = await createIssue(s.platform, '[提案] L3 单（默认关回归）', L3_DESC)
    seedIndex(s.ledger, l3.id, PID_L3, 'l3')
    const report = await s.engine.tick()
    expect(findDecision(report, l3.id)).not.toContain('L3_SOURCE_HOLD')
    expect((await s.platform.issues.get(l3.id)).state).toBe('已派发')
    expect(eventsOf(s.ledger, l3.id).filter((e) => e.event === 'DISPATCH')).toHaveLength(1)
    expect(eventsOf(s.ledger, l3.id).filter((e) => e.event === 'ESCALATE')).toHaveLength(0)
    s.ledger.close()
  })
})
