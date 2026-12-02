/**
 * CLOSE 验收闸 · 验收人独立性（task-202 D0；评审 F1(a) 直接修复）
 *
 * 依据：docs/sentinel-logs/task202-身份凭据与独立复算shadow-2026-12-02.md（r2）§1.2 F1(a)／§4.1 D0
 * 单／§2.5（observe＝告警放行＝影子观测）；docs/quality/acceptance.md §3（独立性）／§7（验证清单）／§8（施工记录）。
 *
 * 钉死的面（变异面——逐一必须转红）：
 *   - 五形态：自批／别名自批（login、大小写、`@` 前缀、空白、aliases、唯一 name）／匿名词／空／他人具名；
 *   - 模式语义不变：enforce HOLD（不静默通过）、observe 告警放行一次、legacy 只告警、off 零行为；
 *   - 其他判据不变：waived 同受检；return/need-evidence/缺失仍 blocked-return/no-decision；最新结论生效；
 *     报告类豁免；
 *   - 交付者候选＝该单全部工时单 person_id ∪ assignee；
 *   - R7／CLOSE 同向（D0 与 R7 无独立影子挂点、同一 pure 函数——r2 §4.1：两闸判定须逐元一致）；
 *   - 真栈 CLOSE：自批（经名册 login 别名＝runtime `people` 接线）→ 不 CLOSE、ESCALATE 留 independence=；
 *     他人具名后 CLOSE；他人具名在先则零 HOLD 直接 CLOSE（既有 CLOSE 行为不回归）；
 *   - HOLD 台账痕（task-203；acceptance.md §8 差距 6 收口）：回收口去重键＝单＋闸类别——「缺结论 HOLD
 *     已发→录入自批」序列下独立性 HOLD **另落** ESCALATE；同类跨拍只一条（不刷屏、既有去重不回归）；
 *     类别变化（缺结论→return→独立性）各落一条。
 *
 * 纪律：真 SQLite 台账＋真引擎（fixtures/work-stack.ts）；无 LLM/网络件；断言只认闸返回值与库内事实。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { EventRecord, IssueRecord, PersonRef, TicketId } from '@studio-next/contract'
import { openLedger, type Ledger } from '@studio-next/store'
import { makeUlid } from '../../../src/engine/tools/id.ts'
import {
  evaluateCloseAcceptance,
  recordAcceptance,
  type AcceptanceGateConfig,
  type AcceptanceStatus,
} from '../../../src/engine/acceptance/index.ts'
import type { PersonIdentityRef } from '../../../src/engine/acceptance/identity.ts'
import { evaluateMergePushGate } from '../../../src/engine/merge/push-gate.ts'
import { DEMO_SNAPSHOT } from '../../../src/assembly/demo/demo-snapshot.ts'
import {
  T0,
  createWorkStack,
  disposeWorkStacks,
  eventsNamed,
  runTicks,
  tick,
  type WorkTestStack,
} from '../records/fixtures/work-stack.ts'

const ROOT = mkdtempSync(path.join(tmpdir(), 'sn-close-indep-'))
const ledgers: Ledger[] = []
afterAll(async () => {
  for (const ledger of ledgers) ledger.close()
  rmSync(ROOT, { recursive: true, force: true })
  await disposeWorkStacks()
})

const COMPANY = 'demo-d0'
const MARKER = '<!-- acceptance: {"criteria":[{"id":"A1","check":"REPORT 含结论","evidence":"REPORT.md#L1"}],"risk_level":"low"} -->'
const DEPT = 'departments/工程部'

/** 名册：交付者 ENG-1（login／name／aliases 多别名）＋ 独立验收人 QA-1 */
const ENG: PersonIdentityRef = { id: 'ENG-1', login: 'eng1', name: '张工', aliases: ['zhang.gong', 'ENG1'] }
const QA: PersonIdentityRef = { id: 'QA-1', login: 'qa1', name: '李验', aliases: ['li.yan'] }
const ROSTER: readonly PersonIdentityRef[] = [ENG, QA]

function issue(id: string, over: Partial<IssueRecord> = {}): IssueRecord {
  return { id, title: id, state: '已交付', type: 'devtask', updated: new Date(1_000_000).toISOString(), ...over }
}

function open(name: string): Ledger {
  const ledger = openLedger(path.join(ROOT, `${name}.sqlite`))
  ledgers.push(ledger)
  return ledger
}

/** 建单镜像（新单 created=2000 ≥ enforceSince=1000；legacy=500） */
function mirror(ledger: Ledger, ticket: string, legacy = false): void {
  const created = legacy ? 500 : 2_000
  ledger.upsertTicketMirror({ issue: ticket, company: COMPANY, created, updated: created, state: '已交付', type: 'devtask', dept: DEPT, level: 2, dispatcher: 'PRIME-0' })
}

/** 工时单（交付者候选来源；status=done 的已结束记录） */
function seedWork(ledger: Ledger, ticket: string, person: string, attempt: number): void {
  ledger.insertWorkRecord({ id: `wr-${ticket}-${String(attempt)}`, issue: ticket, person_id: person, executor: 'fake', session_id: `s-${ticket}-${String(attempt)}`, lane: 'core', started_at: 100 + attempt, ended_at: 200 + attempt, attempt, status: 'done' })
}

let clockSeq = 10_000
function nextAt(): number {
  clockSeq += 1_000
  return clockSeq
}

/** 经正式写面记录结论（CLI 同路径：空 by／空证据在此被拒——空串形态用 rawApprove 直写事件） */
function record(ledger: Ledger, ticket: string, status: AcceptanceStatus, by: string): void {
  recordAcceptance({ ledger, company: COMPANY, ticket, status, by, evidence: 'REPORT.md;verify exit0', signoff: 'lead-verifier', at: nextAt(), makeId: (ts) => makeUlid(ts) })
}

/** 直写 APPROVE 事件（绕过写面校验——闸必须不信任 note 形态） */
function rawApprove(ledger: Ledger, ticket: string, note: string): void {
  const ts = nextAt()
  const event: EventRecord = { id: makeUlid(ts), ts, company: COMPANY, issue: ticket, event: 'APPROVE', actor: 'cli', attempt: 1, level: 1, dept: DEPT, tokens: { input: 0 }, note }
  ledger.appendEvent(event)
}

function cfgOf(ledger: Ledger, mode: AcceptanceGateConfig['mode'] = 'enforce', roster?: readonly PersonIdentityRef[]): AcceptanceGateConfig {
  return { mode, enforceSince: 1_000, ledger, company: COMPANY, warned: new Set<string>(), ...(roster !== undefined ? { people: () => roster } : {}) }
}

/** 交付者＝ENG-1（工时单）的新单台账 */
function rig(name: string): { ledger: Ledger; ticket: string } {
  const ledger = open(name)
  mirror(ledger, 'T-SELF')
  seedWork(ledger, 'T-SELF', 'ENG-1', 1)
  return { ledger, ticket: 'T-SELF' }
}

describe('CLOSE 闸 · 验收人独立性五形态（enforce；交付者 ENG-1；名册归并）', () => {
  it('① 自批：by＝交付者工号 → blocked-independence（HOLD，note 留 independence=self-approved）', () => {
    const { ledger, ticket } = rig('self')
    record(ledger, ticket, 'pass', 'ENG-1')
    const result = evaluateCloseAcceptance(cfgOf(ledger, 'enforce', ROSTER), issue(ticket))
    expect(result).toEqual({
      allow: false,
      kind: 'blocked-independence',
      note: 'ACCEPTANCE_HOLD;ticket=T-SELF;status=pass;mode=close;independence=self-approved;by=ENG-1;deliverer=ENG-1;（task-39：功能类 CLOSE 前需 pass/waived+证据；验收人须具名且非交付者（D0/task-202 F1a））',
    })
  })

  it('② 别名自批：login／大小写／@ 前缀／空白／aliases／唯一 name 经名册归并 → 皆拒', () => {
    const { ledger, ticket } = rig('alias')
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    /** [台账里的 by 原串, HOLD note 中回显的 by（仅 trim，不归一）] */
    const forms: ReadonlyArray<readonly [string, string]> = [
      ['eng1', 'eng1'],
      ['ENG1', 'ENG1'],
      ['@eng1', '@eng1'],
      [' @Eng1 ', '@Eng1'],
      ['zhang.gong', 'zhang.gong'],
      ['张工', '张工'],
      [' @ENG-1 ', '@ENG-1'],
    ]
    for (const [by, shown] of forms) {
      record(ledger, ticket, 'pass', by)
      expect(evaluateCloseAcceptance(cfg, issue(ticket)), `by=${by}`).toMatchObject({ allow: false, kind: 'blocked-independence' })
      expect(evaluateCloseAcceptance(cfg, issue(ticket)).note).toContain(`independence=self-approved;by=${shown};deliverer=ENG-1;`)
    }
  })

  it('②b 无名册直调：只比归一化串——大小写／@ 前缀／空白仍归并拒自批；login 别名不可判（如实，同 R7 语义）', () => {
    const { ledger, ticket } = rig('alias-noroster')
    const cfg = cfgOf(ledger, 'enforce')
    record(ledger, ticket, 'pass', ' @eNg-1 ')
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).kind).toBe('blocked-independence')
    record(ledger, ticket, 'pass', 'eng1')
    expect(evaluateCloseAcceptance(cfg, issue(ticket))).toMatchObject({ allow: true, kind: 'ok' })
  })

  it('③ 匿名词：词表全量（大小写不敏感）→ independence=anonymous-verifier', () => {
    const { ledger, ticket } = rig('anon')
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    for (const by of ['daemon', 'System', 'UNKNOWN', 'anonymous', 'auto', 'bot', '*']) {
      record(ledger, ticket, 'pass', by)
      expect(evaluateCloseAcceptance(cfg, issue(ticket)), `by=${by}`).toMatchObject({ allow: false, kind: 'blocked-independence' })
      expect(evaluateCloseAcceptance(cfg, issue(ticket)).note).toContain(`independence=anonymous-verifier;by=${by};`)
    }
    record(ledger, ticket, 'pass', ' Daemon ')
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).note).toContain('independence=anonymous-verifier;by=Daemon;')
  })

  it('④ 空：note 缺 by（unknown）／by 空白／by= 空 → anonymous-verifier（by=empty）', () => {
    const ledger = open('empty')
    mirror(ledger, 'T-EMPTY')
    seedWork(ledger, 'T-EMPTY', 'ENG-1', 1)
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    rawApprove(ledger, 'T-EMPTY', `ACCEPTANCE;status=pass;at=${new Date(nextAt()).toISOString()};evidence=REPORT.md`)
    expect(evaluateCloseAcceptance(cfg, issue('T-EMPTY'))).toMatchObject({ allow: false, kind: 'blocked-independence' })
    expect(evaluateCloseAcceptance(cfg, issue('T-EMPTY')).note).toContain('independence=anonymous-verifier;by=unknown;')
    rawApprove(ledger, 'T-EMPTY', `ACCEPTANCE;status=pass;by= ;at=x;evidence=REPORT.md`)
    expect(evaluateCloseAcceptance(cfg, issue('T-EMPTY')).note).toContain('independence=anonymous-verifier;by=empty;')
    rawApprove(ledger, 'T-EMPTY', `ACCEPTANCE;status=pass;by=;at=x;evidence=REPORT.md`)
    expect(evaluateCloseAcceptance(cfg, issue('T-EMPTY'))).toMatchObject({ allow: false, kind: 'blocked-independence' })
  })

  it('⑤ 正常：他人具名（工号／login／别名／唯一 name）→ ok 放行、零告警', () => {
    const { ledger, ticket } = rig('other')
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    for (const by of ['QA-1', 'qa1', '@QA-1', 'li.yan', '李验', 'PM-9']) {
      record(ledger, ticket, 'pass', by)
      expect(evaluateCloseAcceptance(cfg, issue(ticket)), `by=${by}`).toEqual({ allow: true, kind: 'ok' })
    }
  })
})

describe('模式语义不变（D0 只加判据，不改模式）', () => {
  it('observe：自批／匿名告警放行，kind=observe-independence，同单只告警一次', () => {
    const { ledger, ticket } = rig('observe')
    const cfg = cfgOf(ledger, 'observe', ROSTER)
    record(ledger, ticket, 'pass', 'eng1')
    const first = evaluateCloseAcceptance(cfg, issue(ticket))
    expect(first).toMatchObject({ allow: true, kind: 'observe-independence' })
    expect(first.note).toContain('independence=self-approved;by=eng1;')
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).note).toBeUndefined()
    record(ledger, ticket, 'pass', 'daemon')
    const again = evaluateCloseAcceptance(cfg, issue(ticket))
    expect(again).toMatchObject({ allow: true, kind: 'observe-independence' })
    expect(again.note).toBeUndefined()
  })

  it('legacy：存量单自批也只告警放行（kind=legacy）', () => {
    const ledger = open('legacy')
    mirror(ledger, 'T-LEGACY', true)
    seedWork(ledger, 'T-LEGACY', 'ENG-1', 1)
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    record(ledger, 'T-LEGACY', 'pass', 'ENG-1')
    const result = evaluateCloseAcceptance(cfg, issue('T-LEGACY'))
    expect(result).toMatchObject({ allow: true, kind: 'legacy' })
    expect(result.note).toContain('legacy=true;')
    expect(result.note).toContain('independence=self-approved;')
  })

  it('off：零行为（自批亦 ok，不读名册）', () => {
    const { ledger, ticket } = rig('off')
    record(ledger, ticket, 'pass', 'ENG-1')
    expect(evaluateCloseAcceptance(cfgOf(ledger, 'off', ROSTER), issue(ticket))).toEqual({ allow: true, kind: 'ok' })
  })
})

describe('其他判据不变', () => {
  it('waived 同受检：自批／匿名豁免拒；他人具名豁免放行', () => {
    const { ledger, ticket } = rig('waived')
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    record(ledger, ticket, 'waived', '张工')
    expect(evaluateCloseAcceptance(cfg, issue(ticket))).toMatchObject({ allow: false, kind: 'blocked-independence' })
    record(ledger, ticket, 'waived', 'system')
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).note).toContain('status=waived;mode=close;independence=anonymous-verifier;')
    record(ledger, ticket, 'waived', 'QA-1')
    expect(evaluateCloseAcceptance(cfg, issue(ticket))).toEqual({ allow: true, kind: 'ok' })
  })

  it('return／need-evidence／缺失：不论 by 是谁都仍 blocked-return／blocked-no-decision', () => {
    const { ledger, ticket } = rig('return')
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).kind).toBe('blocked-no-decision')
    record(ledger, ticket, 'return', 'ENG-1')
    expect(evaluateCloseAcceptance(cfg, issue(ticket))).toMatchObject({ allow: false, kind: 'blocked-return' })
    record(ledger, ticket, 'need-evidence', 'daemon')
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).kind).toBe('blocked-return')
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).note).not.toContain('independence=')
  })

  it('最新结论生效：自批 pass → 他人 pass 放行；他人 pass → 自批 pass 拒', () => {
    const { ledger, ticket } = rig('latest')
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    record(ledger, ticket, 'pass', 'ENG-1')
    record(ledger, ticket, 'pass', 'QA-1')
    expect(evaluateCloseAcceptance(cfg, issue(ticket))).toEqual({ allow: true, kind: 'ok' })
    record(ledger, ticket, 'pass', 'ENG-1')
    expect(evaluateCloseAcceptance(cfg, issue(ticket)).kind).toBe('blocked-independence')
  })

  it('报告类豁免不变：自批 pass 的报告类单仍放行', () => {
    const ledger = open('report')
    mirror(ledger, 'T-REPORT')
    seedWork(ledger, 'T-REPORT', 'ENG-1', 1)
    record(ledger, 'T-REPORT', 'pass', 'ENG-1')
    expect(evaluateCloseAcceptance(cfgOf(ledger, 'enforce', ROSTER), issue('T-REPORT', { type: 'report' }))).toEqual({ allow: true, kind: 'ok' })
  })
})

describe('交付者候选＝该单全部工时单 person_id ∪ assignee', () => {
  it('两次 attempt 不同施工者：任一施工者验收皆拒，第三人放行', () => {
    const ledger = open('attempts')
    mirror(ledger, 'T-2')
    seedWork(ledger, 'T-2', 'ENG-1', 1)
    seedWork(ledger, 'T-2', 'QA-1', 2)
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    record(ledger, 'T-2', 'pass', 'ENG-1')
    expect(evaluateCloseAcceptance(cfg, issue('T-2')).note).toContain('independence=self-approved;by=ENG-1;deliverer=ENG-1;')
    record(ledger, 'T-2', 'pass', 'qa1')
    expect(evaluateCloseAcceptance(cfg, issue('T-2')).note).toContain('independence=self-approved;by=qa1;deliverer=QA-1;')
    record(ledger, 'T-2', 'pass', 'PM-9')
    expect(evaluateCloseAcceptance(cfg, issue('T-2'))).toEqual({ allow: true, kind: 'ok' })
  })

  it('仅平台 assignee（无工时单）：assignee 自批拒；无 assignee 且无工时单＝交付者不可判：他人放行、匿名仍拒', () => {
    const ledger = open('assignee')
    mirror(ledger, 'T-A')
    mirror(ledger, 'T-NONE')
    const cfg = cfgOf(ledger, 'enforce', ROSTER)
    record(ledger, 'T-A', 'pass', 'eng1')
    expect(evaluateCloseAcceptance(cfg, issue('T-A', { assignee: 'ENG-1' })).kind).toBe('blocked-independence')
    record(ledger, 'T-A', 'pass', 'QA-1')
    expect(evaluateCloseAcceptance(cfg, issue('T-A', { assignee: 'ENG-1' }))).toEqual({ allow: true, kind: 'ok' })
    record(ledger, 'T-NONE', 'pass', 'PM-9')
    expect(evaluateCloseAcceptance(cfg, issue('T-NONE'))).toEqual({ allow: true, kind: 'ok' })
    record(ledger, 'T-NONE', 'pass', 'daemon')
    expect(evaluateCloseAcceptance(cfg, issue('T-NONE')).kind).toBe('blocked-independence')
  })
})

describe('R7／CLOSE 同向（D0 与 R7 同一 pure 函数、无独立影子挂点——r2 §4.1）', () => {
  /**
   * `@`＋匿名词（`@daemon`／`@unknown`）两闸**同判具名**——R7 既有同源缺口（查词表用 trim 后原串、`@` 只在
   * 同名归一时剥离；docs/quality/acceptance.md §8 差距 2）：此处只钉「同向」不钉对错——它若只在一闸被修，
   * 本用例即红，逼两闸同修（判定逻辑唯一实现的机械保证）。
   */
  it('同一 (by, 交付者, 名册) 三元组：CLOSE 放行 ⇔ R7 push 闸放行（84 组）', () => {
    const ledger = open('parity')
    const tickets: ReadonlyArray<readonly [string, string]> = [['T-D-ENG', 'ENG-1'], ['T-D-QA', 'QA-1'], ['T-D-NONE', '']]
    for (const [ticket, person] of tickets) {
      mirror(ledger, ticket)
      if (person !== '') seedWork(ledger, ticket, person, 1)
    }
    const actors = ['ENG-1', 'eng1', '@ENG-1', '张工', 'zhang.gong', 'QA-1', 'qa1', 'daemon', 'SYSTEM', '@daemon', '@unknown', 'someone', '', '  ']
    let compared = 0
    for (const by of actors) {
      for (const [ticket, deliverer] of tickets) {
        for (const withRoster of [true, false]) {
          rawApprove(ledger, ticket, `ACCEPTANCE;status=pass;by=${by};at=x;evidence=REPORT.md`)
          const roster = withRoster ? ROSTER : undefined
          const close = evaluateCloseAcceptance(cfgOf(ledger, 'enforce', roster), issue(ticket)).allow
          const r7 = evaluateMergePushGate({ ledger, ticket, deliverer, people: roster }).allow
          expect(close, `by=${JSON.stringify(by)} deliverer=${JSON.stringify(deliverer)} roster=${String(withRoster)}：CLOSE=${String(close)} R7=${String(r7)}`).toBe(r7)
          compared += 1
        }
      }
    }
    expect(compared).toBe(84)
  })
})

/** 真栈名册：交付者 ENG-1（login 与工号字面不同——名册归并只有经 runtime `people` 接线才成立）＋验收人 QA-1 */
const STACK_ROSTER: readonly PersonRef[] = [
  { id: 'ENG-1', name: '示例工程师', login: 'zhang.san', level: 2, dept: DEPT, status: 'active' },
  { id: 'QA-1', name: '验收员', login: 'qa1', level: 2, dept: DEPT, status: 'active' },
]
const STACK_CFG = { acceptanceEnforce: 'enforce', acceptanceEnforceSince: T0 - 1, defaultPersonId: 'ENG-1' } as const

async function deliveredTicket(stack: WorkTestStack, title: string): Promise<TicketId> {
  return (await stack.platform.issues.create({ title, description: MARKER, type: 'task', level: 0 })).id
}

function stackRecord(stack: WorkTestStack, ticket: TicketId, by: string, status: AcceptanceStatus = 'pass'): void {
  recordAcceptance({ ledger: stack.ledger, company: DEMO_SNAPSHOT.slug, ticket, status, by, evidence: 'REPORT.md', signoff: 'lead-verifier', at: stack.clock.now(), makeId: (ts) => makeUlid(ts) })
}

/** 该单全部 ACCEPTANCE_HOLD 类 ESCALATE——HOLD 的台账痕（note 即闸 note） */
const acceptanceHoldEscalates = (stack: WorkTestStack, ticket: TicketId): EventRecord[] =>
  eventsNamed(stack.ledger, ticket, 'ESCALATE').filter((e) => e.note?.includes('ACCEPTANCE_HOLD') === true)

const holdsOf = (stack: WorkTestStack, ticket: TicketId, code: string): EventRecord[] =>
  acceptanceHoldEscalates(stack, ticket).filter((e) => e.note?.includes(`independence=${code}`) === true)

/** 推拍到 CLOSE 为止（上限内未 CLOSE＝夹具前提破坏，直接红） */
async function runUntilClosed(stack: WorkTestStack, ticket: TicketId): Promise<void> {
  for (let i = 0; i < 12 && eventsNamed(stack.ledger, ticket, 'CLOSE').length === 0; i += 1) await tick(stack)
  expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(1)
}

/** 推拍到该单出现指定 independence 码的 ACCEPTANCE_HOLD 为止（上限内未出现＝夹具前提破坏，直接红） */
async function runUntilHold(stack: WorkTestStack, ticket: TicketId, code: string): Promise<void> {
  for (let i = 0; i < 24 && holdsOf(stack, ticket, code).length === 0; i += 1) await tick(stack)
  expect(holdsOf(stack, ticket, code).length, '24 拍内未出现独立性 HOLD——夹具前提破坏').toBeGreaterThan(0)
}

/** 推拍到该单出现 note 含指定串的 ACCEPTANCE_HOLD 为止（上限内未出现＝夹具前提破坏，直接红） */
async function runUntilHoldNote(stack: WorkTestStack, ticket: TicketId, needle: string): Promise<void> {
  const matching = (): EventRecord[] => acceptanceHoldEscalates(stack, ticket).filter((e) => e.note?.includes(needle) === true)
  for (let i = 0; i < 24 && matching().length === 0; i += 1) await tick(stack)
  expect(matching().length, `24 拍内未出现 HOLD note 含「${needle}」——夹具前提破坏`).toBeGreaterThan(0)
}

describe('真栈 CLOSE：独立性 HOLD → ESCALATE → 他人具名后 CLOSE（runtime 名册接线）', () => {
  it('交付者经 login 别名自批 → 不 CLOSE、ESCALATE 留 independence=self-approved（一次）；QA 具名后下一拍起 CLOSE', async () => {
    const stack = await createWorkStack('d0-self', { ...STACK_CFG }, { people: STACK_ROSTER })
    const ticket = await deliveredTicket(stack, 'D0 自批单')
    stackRecord(stack, ticket, 'zhang.san')
    await runUntilHold(stack, ticket, 'self-approved')
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(0)
    expect(holdsOf(stack, ticket, 'self-approved')).toHaveLength(1)
    expect(holdsOf(stack, ticket, 'self-approved')[0]!.note).toContain('independence=self-approved;by=zhang.san;deliverer=ENG-1;')
    expect(stack.ledger.listWorkRecords({ issue: ticket }).map((r) => r.person_id)).toContain('ENG-1')

    stackRecord(stack, ticket, 'QA-1')
    await runUntilClosed(stack, ticket)
    expect(holdsOf(stack, ticket, 'self-approved')).toHaveLength(1)
  })

  it('匿名（daemon）pass → 不 CLOSE、ESCALATE 留 independence=anonymous-verifier；QA 具名后 CLOSE', async () => {
    const stack = await createWorkStack('d0-anon', { ...STACK_CFG }, { people: STACK_ROSTER })
    const ticket = await deliveredTicket(stack, 'D0 匿名单')
    stackRecord(stack, ticket, 'daemon')
    await runUntilHold(stack, ticket, 'anonymous-verifier')
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(0)
    expect(holdsOf(stack, ticket, 'anonymous-verifier')).toHaveLength(1)

    stackRecord(stack, ticket, 'QA-1')
    await runUntilClosed(stack, ticket)
  })

  it('他人具名在先：零 HOLD 直接 CLOSE（既有 CLOSE 行为不回归）', async () => {
    const stack = await createWorkStack('d0-ok', { ...STACK_CFG }, { people: STACK_ROSTER })
    const ticket = await deliveredTicket(stack, 'D0 独立验收单')
    stackRecord(stack, ticket, 'QA-1')
    await runUntilClosed(stack, ticket)
    expect(acceptanceHoldEscalates(stack, ticket)).toHaveLength(0)
  })
})

describe('真栈 CLOSE HOLD 台账痕（task-203：回收口去重键＝单＋闸类别；acceptance.md §8 差距 6 收口）', () => {
  it('缺结论 HOLD 已发 → 录入自批：独立性 HOLD 另落 ESCALATE（independence= 可从台账审计）；同类跨拍只一条；QA 具名后 CLOSE', async () => {
    const stack = await createWorkStack('t203-missing-then-self', { ...STACK_CFG }, { people: STACK_ROSTER })
    const ticket = await deliveredTicket(stack, 'T203 缺结论→自批单')
    // ① 缺结论 HOLD：ESCALATE 一条（status=missing）——旧键已占
    await runUntilHoldNote(stack, ticket, 'status=missing')
    expect(acceptanceHoldEscalates(stack, ticket)).toHaveLength(1)
    // ② 录入自批（login 别名）→ 独立性 HOLD：类别变化，须再落一条（变异面：去类别键→此处 0 条）
    stackRecord(stack, ticket, 'zhang.san')
    await runUntilHoldNote(stack, ticket, 'independence=self-approved')
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(0)
    expect(holdsOf(stack, ticket, 'self-approved')[0]!.note).toContain('independence=self-approved;by=zhang.san;deliverer=ENG-1;')
    // ③ 同类重复：再推 6 拍，两类各仍只 1 条（不逐拍刷屏）
    await runTicks(stack, 6)
    expect(acceptanceHoldEscalates(stack, ticket).filter((e) => e.note?.includes('status=missing') === true)).toHaveLength(1)
    expect(holdsOf(stack, ticket, 'self-approved')).toHaveLength(1)
    expect(acceptanceHoldEscalates(stack, ticket)).toHaveLength(2)
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(0)
    // ④ QA 具名 → CLOSE；HOLD 痕定格为 2 条
    stackRecord(stack, ticket, 'QA-1')
    await runUntilClosed(stack, ticket)
    expect(acceptanceHoldEscalates(stack, ticket)).toHaveLength(2)
  })

  it('不回归：缺结论 HOLD 跨拍只一条（既有每单一次去重在同类内不变）；补他人 pass 后 CLOSE、痕不增', async () => {
    const stack = await createWorkStack('t203-missing-only', { ...STACK_CFG }, { people: STACK_ROSTER })
    const ticket = await deliveredTicket(stack, 'T203 缺结论单')
    await runUntilHoldNote(stack, ticket, 'status=missing')
    await runTicks(stack, 6)
    expect(acceptanceHoldEscalates(stack, ticket)).toHaveLength(1)
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(0)
    stackRecord(stack, ticket, 'QA-1')
    await runUntilClosed(stack, ticket)
    expect(acceptanceHoldEscalates(stack, ticket)).toHaveLength(1)
  })

  it('原因变化再落：缺结论 → return → 独立性 三类别各一条（每单按类别计、不逐拍）；QA 具名后 CLOSE', async () => {
    const stack = await createWorkStack('t203-three-kinds', { ...STACK_CFG }, { people: STACK_ROSTER })
    const ticket = await deliveredTicket(stack, 'T203 三类别单')
    await runUntilHoldNote(stack, ticket, 'status=missing')
    stackRecord(stack, ticket, 'QA-1', 'return')
    await runUntilHoldNote(stack, ticket, 'status=return')
    expect(acceptanceHoldEscalates(stack, ticket).filter((e) => e.note?.includes('independence='))).toHaveLength(0)
    stackRecord(stack, ticket, 'zhang.san')
    await runUntilHoldNote(stack, ticket, 'independence=self-approved')
    await runTicks(stack, 6)
    expect(acceptanceHoldEscalates(stack, ticket).map((e) => /(?:^|;)status=([^;]+)/.exec(e.note ?? '')?.[1])).toEqual(['missing', 'return', 'pass'])
    expect(eventsNamed(stack.ledger, ticket, 'CLOSE')).toHaveLength(0)
    stackRecord(stack, ticket, 'QA-1')
    await runUntilClosed(stack, ticket)
  })
})
