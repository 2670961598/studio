/**
 * test/v2/engine/arch02-s6-shadow-hooks-stack —— ARCH-02 S6 改案：daemon 侧 shadow 挂点**真栈**集成
 *
 * 依据：docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md（R1=甲 / R2 先 shadow / §8 S6 改案）
 *
 * 口径：V3 真栈——fake 只替代外部端口（fake 平台＋fake 执行体＋fake 闸门/git 端口），内部决策/记录/
 * 事务/状态机真跑；影子挂点经真实 `finalizeHarvest`（createEngine tick）与真实 `closeOutMergeHarvest`
 * 触发，**不直呼挂点函数**（直呼面的用例见同目录 arch02-s6-shadow-hooks.test.ts）。
 *
 * 覆盖：
 *   1. 收割挂点：闸过 → `GATE_PASS` 影子记录绑定真实 DISPATCH 事件、真实工时单、真实 GATE_PASS 事件 id；
 *   2. 收割挂点：执行完成但闸红 → 仅 `EXECUTION_DONE`，绝不 `GATE_PASS`（I2 四态分离）；
 *   3. 开关 `acceptReleaseShadowMode: 'off'` → 零影子写入、主链零变化（GATE_PASS 照落）；
 *   4. 合并交付挂点：push 成功＋独立人工验收 → `RELEASED` 全链外键；R7 阻断 / push 失败绝不 `RELEASED`；
 *   5. 全程零写 `records` 表、schema=17、tick.errors 零 shadow 噪声。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import type { CompanySlug, EventRecord, ExecutorAdapter, Handle, IssueRecord, PersonRef, TaskBrief } from '@studio-next/contract'
import { DEFAULT_FLOW_TABLE, resolveTicketFlow } from '@studio-next/core'
import { createAcceptReleaseShadowKvStore, openLedger, type DraftAcceptReleaseShadow, type Ledger } from '@studio-next/store'
import { recordAcceptance } from '../../../src/engine/acceptance/index.ts'
import { ENGINE_CONFIG_DEFAULTS } from '../../../src/engine/engine.ts'
import { createFakeAdapter, createFakePlatform, FAKE_SUMMARY_JSON } from '../../../src/engine/fakes.ts'
import type { GateRunner } from '../../../src/engine/gate.ts'
import { MERGE_RECEIPT_FILENAME } from '../../../src/engine/merge/merge-brief.ts'
import type { MergeGitPort } from '../../../src/engine/merge/merge-gate.ts'
import { createMergeLeaseRegistry } from '../../../src/engine/merge/merge-lease.ts'
import { closeOutMergeHarvest, runMergeAction, type MergeRunDeps, type MergeRunHost } from '../../../src/engine/merge/merge-run.ts'
import { buildEventIndex } from '../../../src/engine/sentinel/events-index.ts'
import { flowsFromWorkflows } from '../../../src/engine/typeflows.ts'
import { createTicket, createWorkStack, disposeWorkStacks, eventsNamed, runTicks } from '../records/fixtures/work-stack.ts'

const COMPANY = 'demo' // ENGINE_CONFIG_DEFAULTS.company（真栈缺省公司）
const SHADOW_KV_PREFIX = 'arch02.shadow.accept-release.'

/** 该单影子记录（按 kv 键序＝写入序） */
function shadowOf(ledger: Ledger, ticket: string): DraftAcceptReleaseShadow[] {
  return createAcceptReleaseShadowKvStore(ledger).list({ company: COMPANY, ticket }).entries.map((e) => e.record)
}

function shadowKvTotal(ledger: Ledger): number {
  return (ledger.db.prepare('SELECT COUNT(*) AS c FROM daemon_kv WHERE key GLOB ?').get(`${SHADOW_KV_PREFIX}*`) as { c: number }).c
}

function recordsCount(ledger: Ledger): number {
  return (ledger.db.prepare('SELECT COUNT(*) AS c FROM records').get() as { c: number }).c
}

function shadowNoise(errors: readonly string[]): string[] {
  return errors.filter((m) => m.includes('accept-release shadow'))
}

afterAll(async () => {
  await disposeWorkStacks()
})

const PASS_GATE: GateRunner = { run: async () => ({ exitCode: 0, reportExists: true, reportPath: '/tmp/s6-placeholder/REPORT.md', note: '真验收闸门：exit=0' }) }
const RED_GATE: GateRunner = { run: async () => ({ exitCode: 1, reportExists: true, reportPath: '/tmp/s6-placeholder/REPORT.md', note: '验收红：[1] exit=1' }) }

describe('ARCH-02 S6 真栈：收割挂点（createEngine tick → finalizeHarvest → daemon_kv 影子）', () => {
  it('1) 闸过 → GATE_PASS 影子记录绑定真实 DISPATCH / 工时单 / GATE_PASS 事件；零写 records、schema=17、零 shadow 噪声', async () => {
    const stack = await createWorkStack('s6-harvest-ok', {}, { gate: { gateRunner: PASS_GATE } })
    const ticket = await createTicket(stack)
    const reports = await runTicks(stack, 8)

    const gatePass = eventsNamed(stack.ledger, ticket, 'GATE_PASS')
    expect(gatePass).toHaveLength(1)
    expect(eventsNamed(stack.ledger, ticket, 'DISPATCH')).toHaveLength(1)

    const shadows = shadowOf(stack.ledger, ticket)
    expect(shadows.map((r) => r.stage)).toEqual(['GATE_PASS'])
    const rec = shadows[0]!
    expect(rec.ticket).toBe(ticket)
    expect(rec.company).toBe(COMPANY)
    expect(rec.migrationMode).toBe('shadow')
    expect(rec.recordId).toBe(`shd:gate_pass:${ticket}:att1:${gatePass[0]!.id}`)
    // 外键链＝真实台账事实（非占位锚）
    expect(rec.dispatch.dispatchId).toBe(eventsNamed(stack.ledger, ticket, 'DISPATCH')[0]!.id)
    expect(rec.attempt.attemptNumber).toBe(1)
    expect(rec.attempt.attemptId).toBe(`${ticket}:att1`)
    expect(stack.ledger.listWorkRecords({ issue: ticket }).map((w) => w.id)).toContain(rec.attempt.workRecordId)
    expect(rec.gateRun?.gateRunId).toBe(`gate:${gatePass[0]!.id}`)
    expect(rec.gateRun?.exitCode).toBe(0)
    expect(rec.gateRun?.reportExists).toBe(true)
    expect(rec.gateRun?.gateConfigDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(rec.revision.briefDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(rec.acceptance).toBeUndefined()
    expect(rec.release).toBeUndefined()
    // 已知占位：测试闸门路径不在盘上 → 证据摘要回退并如实记入 chainGaps（不得静默）
    expect(rec.chainGaps).toContain('report-file-digest-fallback')
    expect(rec.chainGaps).not.toContain('missing-dispatch-event')

    expect(recordsCount(stack.ledger)).toBe(0)
    expect(stack.ledger.version()).toBe(17)
    expect(reports.flatMap((r) => shadowNoise(r.errors))).toEqual([])
  })

  it('2) 执行完成但闸红 → 仅 EXECUTION_DONE 影子记录，绝不 GATE_PASS（I2 四态分离）', async () => {
    const stack = await createWorkStack('s6-harvest-red', {}, { gate: { gateRunner: RED_GATE } })
    const ticket = await createTicket(stack)
    const reports = await runTicks(stack, 8)

    expect(eventsNamed(stack.ledger, ticket, 'GATE_PASS')).toHaveLength(0)
    const gateFail = eventsNamed(stack.ledger, ticket, 'GATE_FAIL')
    expect(gateFail.length).toBeGreaterThanOrEqual(1)

    const shadows = shadowOf(stack.ledger, ticket)
    expect(shadows.length).toBeGreaterThanOrEqual(1)
    expect(shadows.every((r) => r.stage === 'EXECUTION_DONE')).toBe(true)
    expect(shadows.some((r) => r.stage === 'GATE_PASS')).toBe(false)
    for (const rec of shadows) {
      // 执行终态完成但闸未过：gateRun 不得冒充已过闸（缺闸件如实标注）
      expect(rec.gateRun === undefined || rec.gateRun.exitCode !== 0 || !rec.gateRun.reportExists).toBe(true)
      expect(gateFail.some((e) => e.attempt === rec.attempt.attemptNumber)).toBe(true)
      expect(eventsNamed(stack.ledger, ticket, 'DISPATCH').some((e) => e.id === rec.dispatch.dispatchId)).toBe(true)
    }
    expect(recordsCount(stack.ledger)).toBe(0)
    expect(reports.flatMap((r) => shadowNoise(r.errors))).toEqual([])
  })

  it('3) 开关 off → 零影子写入（命名空间总行数=0），主链零变化（GATE_PASS 照落）', async () => {
    const stack = await createWorkStack('s6-harvest-off', { acceptReleaseShadowMode: 'off' }, { gate: { gateRunner: PASS_GATE } })
    const ticket = await createTicket(stack)
    const reports = await runTicks(stack, 8)

    expect(eventsNamed(stack.ledger, ticket, 'GATE_PASS')).toHaveLength(1)
    expect(shadowKvTotal(stack.ledger)).toBe(0)
    expect(recordsCount(stack.ledger)).toBe(0)
    expect(reports.flatMap((r) => shadowNoise(r.errors))).toEqual([])
  })
})

// ───────── 合并交付挂点：r7 同款真合并跑（fake 仅替换 git/gate 端口与平台/执行体） ─────────

const DEPT = 'departments/工程部'
const ROSTER: readonly PersonRef[] = [
  { id: 'ENG-1', name: 'ENG-1', login: 'eng1', level: 2, dept: DEPT },
  { id: 'QA-1', name: 'QA-1', login: 'qa1', level: 3, dept: DEPT },
  { id: 'PRODUCER-0', name: '制作人', login: 'producer', level: 9, dept: DEPT },
]
const DEV_WF = {
  types: [
    {
      id: 'devtask',
      states: [{ name: '新单' }, { name: '已派发' }, { name: '证据就绪' }, { name: '复验通过' }, { name: '待验收' }, { name: '已交付', final: true }],
      edges: [{ from: '待验收', to: '已派发' }],
      anchors: { inbox: '新单', approval: '待验收', dispatched: '已派发', evidence: '证据就绪', verified: '复验通过', delivered: '已交付' },
    },
  ],
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

let ulidSeq = 0
function nextId(): string {
  ulidSeq += 1
  return '0'.repeat(10) + String(ulidSeq).padStart(16, '0')
}

function makeMergeAdapter(): ExecutorAdapter & { resumeWithSession: (task: TaskBrief, executorSessionId: string) => Promise<Handle> } {
  const base = createFakeAdapter({ name: 'fake-s6-merge' })
  return {
    ...base,
    capabilities: { ...base.capabilities, session_resume: true },
    async resumeWithSession(task: TaskBrief, executorSessionId: string): Promise<Handle> {
      const h = await base.launch(task)
      writeFileSync(path.join(task.workspace, MERGE_RECEIPT_FILENAME), '# merge ok\n', 'utf8')
      return { ...h, executorSessionId }
    },
  }
}

async function setupMergeScenario(opts: { pushOk?: boolean; pushThrow?: string } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'arch02-s6-merge-'))
  const ledger: Ledger = openLedger(path.join(dir, 'merge.sqlite'))
  cleanups.push(() => {
    ledger.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const platform = createFakePlatform({ now: () => '2026-11-29T10:00:00.000Z' })
  const registry = createRegistry()
  const adapter = makeMergeAdapter()
  registry.register(adapter, { default: true })
  const flows = { ...DEFAULT_FLOW_TABLE, ...(flowsFromWorkflows(DEV_WF) ?? {}) }
  const pushes: string[] = []
  const git: MergeGitPort = {
    revParseHead: async () => 'rev-s6-0',
    branchTip: async () => 'merge-sha-s6',
    isAncestor: async () => true,
    tipParentCount: async () => 2,
    push: async (repo, branch) => {
      pushes.push(`${repo}|${branch}`)
      if (opts.pushThrow !== undefined) throw new Error(opts.pushThrow)
      return opts.pushOk === false ? { ok: false, note: 'remote rejected (non-fast-forward)' } : { ok: true, note: 'pushed dev' }
    },
  }
  const mergeRun: MergeRunDeps = {
    targetBranch: 'dev',
    gateCommand: ['bun', 'run', 'test'],
    git,
    gate: { run: async () => ({ code: 0, note: 'gate exit=0' }) },
  }
  const events: EventRecord[] = []
  let seq = 0
  const host: MergeRunHost = {
    platform,
    ledger,
    registry,
    assemble: (input) => ({
      agentsMd: {
        text: 'AGENTS',
        fingerprint: 'fp-s6',
        layerFingerprints: { L0: '0', L1: '1', L2: '2', 'L2.5': '25', L3: '3', L4: '4', L5: '5' },
        sanitized: 0,
        layerBytes: [],
      },
      brief: {
        kind: 'resume',
        text: 'BRIEF\n',
        taskBrief: { ticket: input.issue.id, attempt: input.attempt, briefPath: input.briefPath, workspace: input.workspace, AGENTS_MD: { channel: 'native', target: input.agentsTarget } },
      },
      exitScan: { scanned: [], gaps: [] },
    }),
    config: { ...ENGINE_CONFIG_DEFAULTS, company: 'studio-dev' as CompanySlug, rootDir: dir, aiwsRoot: dir, defaultPersonId: 'ENG-1', deptFallback: DEPT, defaultLane: 'core', actor: 'PRIME-0', flows },
    people: () => ROSTER,
    budgetDeps: { ledger, makeId: () => `b-${nextId()}` },
    costGuard: () => undefined,
    modelTiers: undefined,
    inflight: new Map(),
    mergeRun,
    mergeLease: createMergeLeaseRegistry(30 * 60_000),
    seq: () => (seq += 1),
    now: () => 1_796_200_000_000,
    makeId: () => nextId(),
    makeEvent: (name, issue, attempt, tickEvents, extra) => {
      const evt: EventRecord = {
        id: nextId(),
        ts: 1_796_200_000_000,
        company: 'studio-dev',
        issue: issue.id,
        event: name,
        actor: 'PRIME-0',
        attempt,
        level: 1,
        dept: DEPT,
        tokens: extra?.tokens ?? { input: 0 },
        ...(extra?.note !== undefined ? { note: extra.note } : {}),
        ...(extra?.causation_id !== undefined ? { causation_id: extra.causation_id } : {}),
      }
      ledger.appendEvent(evt)
      events.push(evt)
      if (tickEvents !== events) tickEvents.push(evt)
      return evt
    },
    syncMirror: () => {},
    resolvePerson: (issue) => ROSTER.find((p) => p.id === issue.assignee),
    flowOf: (issue) => resolveTicketFlow(flows, issue.type, issue.level),
  }
  const issue: IssueRecord = await platform.issues.create({ title: 'S6-单', type: 'devtask', dept: DEPT, level: 1, assignee: 'ENG-1', initialState: '待验收' })
  const ws = path.join(dir, 'ws-s6')
  mkdirSync(path.join(ws, 'repo'), { recursive: true })
  const summaryPath = path.join(ws, 'summary.json')
  writeFileSync(summaryPath, FAKE_SUMMARY_JSON, 'utf8')
  ledger.insertWorkRecord({ id: 'wr-seed', issue: issue.id, person_id: 'ENG-1', executor: 'fake-s6-merge', session_id: 's1', lane: 'core', started_at: 1, attempt: 1, status: 'running' })
  const endSeed = { ended_at: 2, status: 'done', summary_ref: summaryPath, executor_session_id: 'exec-s1' }
  ledger.endWorkRecord('wr-seed', endSeed)
  ledger.appendEvent({ id: nextId(), ts: 1, company: 'studio-dev', issue: issue.id, event: 'DISPATCH', actor: 'PRIME-0', attempt: 1, level: 1, dept: DEPT, tokens: { input: 0 } })
  const dispatched = await runMergeAction(host, { type: 'merge', ticket: issue.id, toState: '已交付' }, buildEventIndex(ledger.queryEvents()), events, { budgetReserved: 0, budgetRefused: 0 }, new Map([[issue.id, '批准']]))
  expect(dispatched.mutated).toBe(true)
  const entry = host.inflight.get(issue.id)!
  entry.foldCompleted = true
  entry.foldNonEmpty = true
  // 合并跑＝独立 attempt（DISPATCH 计数续号＋新工时单）：发布链影子绑定的是**合并跑**这条真实链
  const mergeDispatch = events.filter((e) => e.event === 'DISPATCH').at(-1)!
  const shadows = (): DraftAcceptReleaseShadow[] =>
    createAcceptReleaseShadowKvStore(ledger).list({ company: 'studio-dev', ticket: issue.id }).entries.map((e) => e.record)
  return { host, ledger, platform, adapter, issue, entry, pushes, events, mergeDispatch, shadows }
}

describe('ARCH-02 S6 真栈：合并交付挂点（closeOutMergeHarvest → push 前 R7 位 → RELEASED 影子）', () => {
  it('4a) 无人工验收 → R7 阻断：push=0、零 RELEASED；落 GATE_PASS 影子且不携验收', async () => {
    const s = await setupMergeScenario()
    const errs: string[] = []
    expect(await closeOutMergeHarvest(s.host, s.adapter, s.entry, [], errs)).toBe('failed')
    expect(s.pushes).toHaveLength(0)
    expect(s.events.some((e) => e.event === 'MERGE')).toBe(false)

    const shadows = s.shadows()
    expect(shadows.length).toBeGreaterThanOrEqual(1)
    expect(shadows.some((r) => r.stage === 'RELEASED')).toBe(false)
    for (const rec of shadows) {
      expect(rec.stage).toBe('GATE_PASS')
      expect(rec.acceptance).toBeUndefined()
      expect(rec.explicitSkip).toBeUndefined()
      expect(rec.release?.pushOk).not.toBe(true)
    }
    expect(shadowNoise(errs)).toEqual([])
    expect(recordsCount(s.ledger)).toBe(0)
  })

  it('4b) push 失败（已有人工验收）→ 绝不 RELEASED；GATE_PASS 影子携 pushOk=false 的失败发布尝试留痕', async () => {
    const s = await setupMergeScenario({ pushOk: false })
    recordAcceptance({ ledger: s.ledger, company: 'studio-dev', ticket: s.issue.id, status: 'pass', by: 'QA-1', evidence: 'verified-report-sha', signoff: 'lead-verifier', at: 100, makeId: nextId })
    const errs: string[] = []
    expect(await closeOutMergeHarvest(s.host, s.adapter, s.entry, [], errs)).toBe('failed')
    expect(s.pushes).toHaveLength(1)
    expect(s.events.some((e) => e.event === 'MERGE')).toBe(false)
    expect((await s.platform.issues.get(s.issue.id)).state).toBe('待验收')

    const shadows = s.shadows()
    expect(shadows.some((r) => r.stage === 'RELEASED')).toBe(false)
    const failedAttempts = shadows.filter((r) => r.stage === 'GATE_PASS' && r.release?.pushOk === false)
    expect(failedAttempts.length).toBeGreaterThanOrEqual(1)
    for (const rec of failedAttempts) {
      expect(rec.acceptance?.judgedBy).toBe('QA-1')
      expect(rec.acceptance?.boundGateRunId).toBe(rec.gateRun?.gateRunId)
      expect(rec.release?.pushNote).toContain('remote rejected')
      // 外键链＝真实台账事实（合并跑 attempt 的 DISPATCH / 工时单 / 合并 sha）
      expect(rec.dispatch.dispatchId).toBe(s.mergeDispatch.id)
      expect(rec.attempt.attemptNumber).toBe(s.entry.attempt)
      expect(rec.attempt.workRecordId).toBe(s.entry.workRecordId)
      expect(rec.revision.commitSha).toBe('merge-sha-s6')
    }
    expect(shadowNoise(errs)).toEqual([])
    expect(recordsCount(s.ledger)).toBe(0)
    expect(s.ledger.version()).toBe(17)
  })

  it('4c) 独立人工验收 pass＋push 成功 → RELEASED 影子全链外键（dispatch→attempt→revision→gateRun→acceptance→release）', async () => {
    const s = await setupMergeScenario()
    // 验收留痕复用既有事件词 APPROVE（note `ACCEPTANCE;status=pass`）——不新增事件词
    const acceptanceEv = recordAcceptance({ ledger: s.ledger, company: 'studio-dev', ticket: s.issue.id, status: 'pass', by: 'QA-1', evidence: 'verified-report-sha', signoff: 'lead-verifier', at: 100, makeId: nextId })
    const errs: string[] = []
    expect(await closeOutMergeHarvest(s.host, s.adapter, s.entry, [], errs)).toBe('completed')
    expect(errs).toEqual([])
    expect(s.pushes).toHaveLength(1)
    expect((await s.platform.issues.get(s.issue.id)).state).toBe('已交付')

    const mergeEv = s.events.find((e) => e.event === 'MERGE')
    expect(mergeEv).toBeDefined()
    const gatePassEv = s.events.filter((e) => e.event === 'GATE_PASS').at(-1)
    expect(gatePassEv).toBeDefined()
    expect(acceptanceEv.event).toBe('APPROVE')

    const released = s.shadows().filter((r) => r.stage === 'RELEASED')
    expect(released).toHaveLength(1)
    const rel = released[0]!
    expect(s.entry.attempt).toBe(2) // 开发 attempt 1 之后，合并跑续号
    expect(rel.recordId).toBe(`shd:released:${s.issue.id}:att${String(s.entry.attempt)}:${mergeEv!.id}`)
    expect(rel.dispatch.dispatchId).toBe(s.mergeDispatch.id)
    expect(rel.attempt).toEqual({
      attemptId: `${s.issue.id}:att${String(s.entry.attempt)}`,
      attemptNumber: s.entry.attempt,
      deliverer: 'ENG-1',
      workRecordId: s.entry.workRecordId,
    })
    expect(rel.revision.commitSha).toBe('merge-sha-s6')
    expect(rel.revision.briefDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(rel.gateRun).toMatchObject({ gateRunId: `gate:${gatePassEv!.id}`, exitCode: 0, reportExists: true })
    expect(rel.gateRun?.evidenceIds.length).toBeGreaterThanOrEqual(1)
    expect(rel.acceptance).toMatchObject({
      status: 'pass',
      judgedBy: 'QA-1',
      eventId: acceptanceEv!.id,
      boundAttemptId: rel.attempt.attemptId,
      boundGateRunId: rel.gateRun?.gateRunId,
      boundRevisionId: rel.revision.revisionId,
      boundSourceDigest: rel.revision.sourceDigest,
    })
    expect(rel.release).toMatchObject({ releaseId: `rel:${mergeEv!.id}`, targetBranch: 'dev', mergeSha: 'merge-sha-s6', pushOk: true, pushNote: 'pushed dev' })
    expect(rel.explicitSkip).toBeUndefined()
    expect(rel.producer).toEqual({ decidedBy: 'QA-1', writtenBy: 'daemon' })
    expect(rel.chainGaps).toEqual([])
    expect(recordsCount(s.ledger)).toBe(0)
    expect(s.ledger.version()).toBe(17)
  })
})
