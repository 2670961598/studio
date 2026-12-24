/**
 * L4 部件 S：L3 来源 hold 闸——配置/来源识别/默认关零读取/ESCALATE 去重/日志签名去重
 * 依据：docs/quality/proposal-import-l4.md v2 §2.1/§4.1/§5.1、AC-L4-01a/b/02/03/07。
 */
import { describe, expect, it } from 'vitest'
import type { EventRecord, IssueRecord } from '@studio-next/contract'
import { parseDaemonConfig } from '../../../src/assembly/serve/config.ts'
import {
  createProposalSourceHold,
  PROPOSAL_L4_ACTOR,
  type ProposalImportStore,
} from '../../../src/control/proposal-import/index.ts'
import { renderSourceHold, sourceHoldLinesOf } from '../../../src/assembly/render/tick.ts'
import type { TickReport } from '../../../src/engine/tick-report/types.ts'

function issue(id: string, description?: string, extra: Partial<IssueRecord> = {}): IssueRecord {
  return { id, title: id, state: '新单', type: 'task', level: 0, updated: '2026-12-22T00:00:00.000Z', ...(description !== undefined ? { description } : {}), ...extra }
}
const L3_DESC = (pid = 'PROP-20261222-01'): string => `## 提案\n- proposal_id: ${pid}\n\n## 自动建单（L3）\n- actor: daemon:auto-l3\n`
const L2_DESC = (pid = 'PROP-20261222-02'): string => `## 提案\n- proposal_id: ${pid}\n\n## 人工确认\n- actor: PRODUCER-0\n`
const indexL3 = (ticket: string, pid = 'PROP-20261222-01'): string => JSON.stringify({
  state: 'ticket-created', issue_id: ticket, actor: 'daemon:auto-l3', proposal_id: pid, created_by: 'l3-auto',
})
const indexL2 = (ticket: string, pid = 'PROP-20261222-02'): string => JSON.stringify({
  state: 'ticket-created', issue_id: ticket, actor: 'PRODUCER-0', proposal_id: pid, approved_at: '2026-12-22T00:00:00.000Z', key_id: 'k-0123456789abcdef',
})

function makeStore(entries: Array<{ key: string; value: string }> = [], opts: { listThrows?: boolean; appendThrows?: boolean } = {}) {
  const kv = new Map(entries.map((e) => [e.key, e.value]))
  const events: EventRecord[] = []
  let idSeq = 0
  const store: ProposalImportStore = {
    kvGet: (key) => kv.get(key) ?? null,
    kvSet: (key, value) => { kv.set(key, value) },
    kvDelete: (key) => { kv.delete(key) },
    appendEvent: (rec) => {
      if (opts.appendThrows === true) throw new Error('append failed')
      events.push(rec)
    },
    listProposalEntries: () => {
      if (opts.listThrows === true) throw new Error('kv list failed')
      return [...kv.entries()].map(([key, value]) => ({ key, value }))
    },
  }
  return { kv, events, store, makeId: () => `EV-${(idSeq += 1)}` }
}

function faceOf(store: ProposalImportStore, over: {
  makeId?: (ts: number) => string
  hasEscalate?: (ticket: string, reason: string) => boolean
  logs?: string[]
} = {}) {
  return createProposalSourceHold({
    enabled: true,
    store,
    company: 'demo',
    clock: () => 1_767_000_000_000,
    makeId: over.makeId ?? (() => 'EV-1'),
    deptFallback: 'HQ',
    ...(over.logs !== undefined ? { log: (l: string) => over.logs!.push(l) } : {}),
    ...(over.hasEscalate !== undefined ? { hasEscalate: over.hasEscalate } : {}),
  })
}

describe('S 配置：proposalSourceHold 仅裸 bool（缺省 false）', () => {
  it('缺省 false；裸 true/false 生效；字符串/数字/未知值 CONFIG_INVALID 拒启；独立于 proposalProgram/proposalAutoCreate', () => {
    expect(parseDaemonConfig('company: demo').proposalSourceHold).toBe(false)
    expect(parseDaemonConfig('company: demo\nproposalSourceHold: true').proposalSourceHold).toBe(true)
    expect(parseDaemonConfig('company: demo\nproposalSourceHold: false').proposalSourceHold).toBe(false)
    for (const bad of ["proposalSourceHold: 'true'", "proposalSourceHold: 'false'", 'proposalSourceHold: 1', 'proposalSourceHold: yes', 'proposalSourceHold: on']) {
      expect(() => parseDaemonConfig(`company: demo\n${bad}`)).toThrow(/CONFIG_INVALID\/proposalSourceHold/)
    }
    const independent = parseDaemonConfig([
      'company: demo',
      'proposalSourceHold: true',
      'proposalProgram.enabled: false',
      'proposal.import.enabled: false',
      'proposalAutoCreate: false',
    ].join('\n'))
    expect(independent.proposalSourceHold).toBe(true)
  })
})

describe('S 默认关：不装配零读取/零写/零日志', () => {
  it('enabled!=true 返回 undefined 且不调用任何 store 读取', () => {
    let reads = 0
    const store = {
      kvGet: () => { reads += 1; return null },
      kvSet: () => { reads += 1 },
      listProposalEntries: () => { reads += 1; return [] },
      appendEvent: () => { reads += 1 },
    } as ProposalImportStore
    expect(createProposalSourceHold({ enabled: false, store, company: 'demo', clock: () => 0, makeId: () => 'x' })).toBeUndefined()
    expect(createProposalSourceHold({ store, company: 'demo', clock: () => 0, makeId: () => 'x' })).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('开 S 后无 L3 来源：普通单与 L2 人工单均不 hold；零事件零日志', () => {
    const f = makeStore([
      { key: 'proposal.PROP-20261222-02', value: indexL2('T-2') },
    ], { appendThrows: true })
    const logs: string[] = []
    const face = faceOf(f.store, { logs })!
    const tick = face.beginTick()
    expect(tick.check(issue('T-1', '普通单：无提案标记'))).toEqual({ hold: false })
    expect(tick.check(issue('T-2', L2_DESC()))).toEqual({ hold: false })
    expect(tick.check(issue('T-3', '普通单：带历史备注'))).toEqual({ hold: false })
    expect(f.events).toEqual([])
    expect(logs).toEqual([])
  })
})

describe('S 来源识别：索引/pending/描述多信号与 fail-closed（不扫 events/PATROL）', () => {
  it('L3 索引（created_by=l3-auto）→ provenance-l3；ESCALATE 每 ticket+reason 恰一次，actor=daemon:auto-l4', () => {
    const f = makeStore([{ key: 'proposal.PROP-20261222-01', value: indexL3('T-1') }])
    const face = faceOf(f.store, { makeId: f.makeId })!
    const tick = face.beginTick()
    const v1 = tick.check(issue('T-1', L3_DESC()))
    expect(v1).toMatchObject({ hold: true, reason: 'provenance-l3', escalate: true })
    expect(tick.check(issue('T-1', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3', escalate: false })
    // 下一拍同因不重复写
    const tick2 = face.beginTick()
    expect(tick2.check(issue('T-1', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3', escalate: false })
    expect(f.events).toHaveLength(1)
    const ev = f.events[0]!
    expect(ev.event).toBe('ESCALATE')
    expect(ev.actor).toBe(PROPOSAL_L4_ACTOR)
    expect(ev.note).toContain('code=L3_SOURCE_HOLD')
    expect(ev.note).toContain('reason=provenance-l3')
    // 关闭 kill/auto.hold/l4.hold 存在时 S 仍 hold（不读不自动清）
    const f2 = makeStore([
      { key: 'proposal.kill', value: '1' },
      { key: 'proposal.auto.hold', value: '1' },
      { key: 'proposal.l4.hold', value: '{"reason":"x"}' },
      { key: 'proposal.seen.' + 'a'.repeat(64), value: indexL3('T-9') },
    ])
    const t2 = faceOf(f2.store)!.beginTick()
    expect(t2.check(issue('T-9', L3_DESC())).hold).toBe(true)
  })

  it('pending 正向信号按 L3 hold；重启后 hasEscalate 命中不重写', () => {
    const pending = makeStore([
      { key: 'proposal.auto.pending.PROP-20261222-03', value: JSON.stringify({ issue_id: 'T-3', auto_day: '2026-12-22', created_day: '2026-12-22', content_hash: 'b'.repeat(64) }) },
    ])
    const t1 = faceOf(pending.store)!.beginTick()
    expect(t1.check(issue('T-3', '无描述'))).toMatchObject({ hold: true, reason: 'provenance-l3' })
    expect(pending.events).toHaveLength(1)

    const restarted = makeStore([{ key: 'proposal.PROP-20261222-01', value: indexL3('T-1') }])
    let has = 0
    const t3 = faceOf(restarted.store, { hasEscalate: () => { has += 1; return true } })!.beginTick()
    expect(t3.check(issue('T-1', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3', escalate: false })
    expect(has).toBe(1)
    expect(restarted.events).toHaveLength(0)
  })

  it('仅 L3 描述=provenance-suspect；人工+L3/索引矛盾=ambiguous；仅 proposal_id/坏索引=unknown；L2 人工不误 hold', () => {
    const f = makeStore([
      { key: 'proposal.PROP-20261222-01', value: indexL3('T-L3', 'PROP-20261222-01') },
      { key: 'proposal.PROP-20261222-02', value: indexL2('T-L2', 'PROP-20261222-02') },
      { key: 'proposal.PROP-20261222-05', value: '{not-json' },
      { key: 'proposal.PROP-20261222-06', value: indexL3('T-CONTRADICT', 'PROP-20261222-06') },
    ])
    const tick = faceOf(f.store)!.beginTick()
    expect(tick.check(issue('T-SUS', L3_DESC('PROP-20261222-91')))).toMatchObject({ hold: true, reason: 'provenance-suspect' })
    expect(tick.check(issue('T-BOTH', `${L2_DESC('PROP-20261222-92')}\n## 自动建单（L3）`))).toMatchObject({ hold: true, reason: 'provenance-ambiguous' })
    expect(tick.check(issue('T-CONTRADICT', L2_DESC('PROP-20261222-06')))).toMatchObject({ hold: true, reason: 'provenance-ambiguous' })
    expect(tick.check(issue('T-L3', `${L3_DESC('PROP-20261222-01')}\n## 人工确认`))).toMatchObject({ hold: true, reason: 'provenance-ambiguous' })
    expect(tick.check(issue('T-UNK', '- proposal_id: PROP-20261222-93'))).toMatchObject({ hold: true, reason: 'provenance-unknown' })
    expect(tick.check(issue('T-CORRUPT', '- proposal_id: PROP-20261222-05'))).toMatchObject({ hold: true, reason: 'provenance-unknown' })
    expect(tick.check(issue('T-L2', L2_DESC('PROP-20261222-02')))).toEqual({ hold: false })
    expect(tick.check(issue('T-ORD', '普通单'))).toEqual({ hold: false })
  })

  it('索引读取失败：描述 L3 与 proposal_id 未知仍 fail-closed；L2 人工单/普通单不误 hold', () => {
    const broken = makeStore([], { listThrows: true })
    const tick = faceOf(broken.store)!.beginTick()
    expect(tick.check(issue('T-SUS', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-suspect' })
    expect(tick.check(issue('T-UNK', '- proposal_id: PROP-20261222-94'))).toMatchObject({ hold: true, reason: 'provenance-unknown' })
    expect(tick.check(issue('T-L2', L2_DESC()))).toEqual({ hold: false })
    expect(tick.check(issue('T-ORD', '普通单'))).toEqual({ hold: false })
  })

  it('ESCALATE 写失败仍 hold 且不刷屏（同因只尝试一次）', () => {
    const f = makeStore([{ key: 'proposal.PROP-20261222-01', value: indexL3('T-1') }], { appendThrows: true })
    const logs: string[] = []
    const logs2: string[] = []
    const face = faceOf(f.store, { logs })!
    const t = face.beginTick()
    expect(t.check(issue('T-1', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3', escalate: false })
    expect(t.check(issue('T-1', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3', escalate: false })
    expect(logs).toHaveLength(1)
    expect(faceOf(f.store, { logs: logs2 })!.beginTick().check(issue('T-1', L3_DESC())).hold).toBe(true)
  })
})

describe('S 性能回归：不扫全表 PATROL，每拍读取次数有界', () => {
  it('每拍仅 1 次索引列表读取、0 次 kvGet；大量无关键不改变判定/不超时', () => {
    const entries: Array<{ key: string; value: string }> = [
      { key: 'proposal.PROP-20261222-01', value: indexL3('T-1') },
    ]
    for (let i = 0; i < 3000; i += 1) {
      entries.push({ key: `proposal.l4.dispatch.T-${i}`, value: '{"status":"dispatched"}' })
      entries.push({ key: `proposal.auto.run.2026-12-${String((i % 28) + 1).padStart(2, '0')}`, value: '{}' })
    }
    let listCalls = 0
    let kvGetCalls = 0
    const events: EventRecord[] = []
    const store: ProposalImportStore = {
      kvGet: () => { kvGetCalls += 1; return null },
      kvSet: () => {},
      appendEvent: (rec) => { events.push(rec) },
      listProposalEntries: () => { listCalls += 1; return entries },
    }
    const face = faceOf(store)!
    const started = Date.now()
    const tick = face.beginTick()
    expect(tick.check(issue('T-1', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3', escalate: true })
    expect(tick.check(issue('T-ORD', '普通单'))).toEqual({ hold: false })
    expect(Date.now() - started).toBeLessThan(500)
    expect(listCalls).toBe(1)
    expect(kvGetCalls).toBe(0)
    expect(events).toHaveLength(1)
    const tick2 = face.beginTick()
    expect(tick2.check(issue('T-1', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3' })
    expect(listCalls).toBe(2)
    expect(kvGetCalls).toBe(0)
  })
})

describe('S 性能/键族回归：三族限定 SQL 与排除键不进每拍映射', () => {
  it('假 store 返回累积键时，l4.*/auto.run.*/attempt/firstSeen 不进入 S 映射（仅三族生效）', () => {
    const entries = [
      { key: 'proposal.PROP-20261222-01', value: indexL3('T-PROP') },
      { key: `proposal.seen.${'a'.repeat(64)}`, value: indexL3('T-SEEN') },
      { key: 'proposal.auto.pending.PROP-20261222-03', value: JSON.stringify({ issue_id: 'T-PEND' }) },
      { key: 'proposal.l4.dispatch.T-L4', value: indexL3('T-L4') },
      { key: 'proposal.auto.run.2026-12-22', value: indexL3('T-RUN') },
      { key: 'proposal.auto.attempt.PROP-20261222-04', value: indexL3('T-ATT') },
      { key: 'proposal.auto.firstSeen.2026-12-22', value: indexL3('T-FS') },
    ]
    const f = makeStore(entries)
    const face = faceOf(f.store)!.beginTick()
    expect(face.inspect(issue('T-PROP', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3' })
    expect(face.inspect(issue('T-SEEN', L3_DESC()))).toMatchObject({ hold: true, reason: 'provenance-l3' })
    expect(face.inspect(issue('T-PEND'))).toMatchObject({ hold: true, reason: 'provenance-l3' })
    expect(face.inspect(issue('T-L4'))).toEqual({ hold: false })
    expect(face.inspect(issue('T-RUN'))).toEqual({ hold: false })
    expect(face.inspect(issue('T-ATT'))).toEqual({ hold: false })
    expect(face.inspect(issue('T-FS'))).toEqual({ hold: false })
  })
})

describe('S 观测行：固定码与签名去重', () => {
  function report(decisions: Array<{ ticket: string; reason: string }>): TickReport {
    return {
      seq: 7,
      phases: { stateDiff: { decisions: decisions.map((d) => ({ ticket: d.ticket, intentKey: 'k', code: 'L3_SOURCE_HOLD', actionType: 'hold', state: '新单', sourceHoldReason: d.reason })) } },
    } as unknown as TickReport
  }
  it('renderSourceHold 行形含 [serve] hold：<ticket> code=L3_SOURCE_HOLD；同签名不重打', () => {
    const entry = { ticket: 'T-1', intentKey: 'k', code: 'L3_SOURCE_HOLD' as const, actionType: 'hold' as const, state: '新单', sourceHoldReason: 'provenance-l3' }
    expect(renderSourceHold(7, entry)).toBe('[serve] tick#7 hold：T-1 code=L3_SOURCE_HOLD reason=provenance-l3（hold 无台账事件；此行=唯一逐拍观测面，签名去重）')
    const seen = new Map<string, string>()
    expect(sourceHoldLinesOf(report([{ ticket: 'T-1', reason: 'provenance-l3' }]), seen)).toHaveLength(1)
    expect(sourceHoldLinesOf(report([{ ticket: 'T-1', reason: 'provenance-l3' }]), seen)).toHaveLength(0)
    expect(sourceHoldLinesOf(report([{ ticket: 'T-1', reason: 'provenance-suspect' }]), seen)).toHaveLength(1)
    expect(sourceHoldLinesOf(report([]), seen)).toHaveLength(0)
    expect(seen.size).toBe(0)
    expect(sourceHoldLinesOf(report([{ ticket: 'T-1', reason: 'provenance-suspect' }]), seen)).toHaveLength(1)
  })
})
