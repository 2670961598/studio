/**
 * ARCH-02 R3 门户止损切片 · R7 合并跑 push 前人工验收位测试
 *
 * 覆盖：
 *   1. 无人工验收 → 在 deps.git.push 前拦截（push=0、状态留待验收、零 MERGE、落 R7_PUSH_BLOCKED 审计）；
 *   2. 交付者自验 / 匿名验收人 → 拦截（push=0）；
 *   3. 显式跳过：缺省白名单为空 → 一律拒绝（push=0）；非白名单主体/匿名主体/空理由 → 拒绝（push=0）；
 *   4. 具名白名单显式跳过（配置与 env 双渠道）→ 落 R7_ACCEPTANCE_SKIP_AUDIT 审计事件后放行 push；
 *   5. 独立具名人工验收 pass → 放行 push 并交付（MERGE note 含 r7=accepted）；
 *   6. push 失败（含人工验收通过与白名单跳过两种场景）→ 严禁迁已交付、严禁落 MERGE，落 MERGE_PUSH_FAILED 审计。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import type { CompanySlug, EventRecord, ExecutorAdapter, Handle, IssueRecord, PersonRef, TaskBrief, TicketId } from '@studio-next/contract'
import { DEFAULT_FLOW_TABLE, resolveTicketFlow } from '@studio-next/core'
import { openLedger, type Ledger } from '@studio-next/store'
import { recordAcceptance } from '../../../src/engine/acceptance/index.ts'
import { ENGINE_CONFIG_DEFAULTS } from '../../../src/engine/engine.ts'
import { createFakeAdapter, createFakePlatform, FAKE_SUMMARY_JSON } from '../../../src/engine/fakes.ts'
import { WriteModeController } from '../../../src/engine/fencing/write-mode.ts'
import { createDefaultMergeRunDeps } from '../../../src/engine/merge/default-deps.ts'
import { MERGE_RECEIPT_FILENAME } from '../../../src/engine/merge/merge-brief.ts'
import type { MergeGitPort } from '../../../src/engine/merge/merge-gate.ts'
import { createMergeLeaseRegistry } from '../../../src/engine/merge/merge-lease.ts'
import { closeOutMergeHarvest, runMergeAction, type MergeRunDeps, type MergeRunHost } from '../../../src/engine/merge/merge-run.ts'
import {
  evaluateMergePushGate,
  isSamePersonActor,
  MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV,
  parseMergeSkipWhitelist,
  type MergePushAcceptanceConfig,
} from '../../../src/engine/merge/push-gate.ts'
import { buildEventIndex } from '../../../src/engine/sentinel/events-index.ts'
import { flowsFromWorkflows } from '../../../src/engine/typeflows.ts'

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
  vi.unstubAllEnvs()
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
})

let ulidSeq = 0
function nextId(): string {
  ulidSeq += 1
  return '0'.repeat(10) + String(ulidSeq).padStart(16, '0')
}

function makeMergeAdapter(): ExecutorAdapter & { resumeWithSession: (task: TaskBrief, executorSessionId: string) => Promise<Handle> } {
  const base = createFakeAdapter({ name: 'fake-r7' })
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

async function setupMergeScenario(opts: {
  pushOk?: boolean
  pushThrow?: string
  pushAcceptance?: MergePushAcceptanceConfig
  writeMode?: WriteModeController
} = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'arch02-r7-'))
  const ledger: Ledger = openLedger(path.join(dir, 'r7.sqlite'))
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
    revParseHead: async () => 'rev-r7-0',
    branchTip: async () => 'merge-sha-r7',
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
    ...(opts.pushAcceptance !== undefined ? { pushAcceptance: opts.pushAcceptance } : {}),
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
        fingerprint: 'fp-r7',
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
    ...(opts.writeMode !== undefined ? { writeMode: opts.writeMode } : {}),
    seq: () => (seq += 1),
    now: () => 1_796_200_000_000,
    makeId: () => nextId(),
    makeEvent: (name, issue, attempt, tickEvents, extra) => {
      opts.writeMode?.assertEventAllowed(name)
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
  const issue: IssueRecord = await platform.issues.create({ title: 'R7-单', type: 'devtask', dept: DEPT, level: 1, assignee: 'ENG-1', initialState: '待验收' })
  const ws = path.join(dir, 'ws-r7')
  mkdirSync(path.join(ws, 'repo'), { recursive: true })
  const summaryPath = path.join(ws, 'summary.json')
  writeFileSync(summaryPath, FAKE_SUMMARY_JSON, 'utf8')
  ledger.insertWorkRecord({ id: 'wr-seed', issue: issue.id, person_id: 'ENG-1', executor: 'fake-r7', session_id: 's1', lane: 'core', started_at: 1, attempt: 1, status: 'running' })
  const endSeed = { ended_at: 2, status: 'done', summary_ref: summaryPath, executor_session_id: 'exec-s1' }
  ledger.endWorkRecord('wr-seed', endSeed)
  ledger.appendEvent({ id: nextId(), ts: 1, company: 'studio-dev', issue: issue.id, event: 'DISPATCH', actor: 'PRIME-0', attempt: 1, level: 1, dept: DEPT, tokens: { input: 0 } })
  const dispatched = await runMergeAction(host, { type: 'merge', ticket: issue.id, toState: '已交付' }, buildEventIndex(ledger.queryEvents()), events, { budgetReserved: 0, budgetRefused: 0 }, new Map([[issue.id, '批准']]))
  expect(dispatched.mutated).toBe(true)
  const entry = host.inflight.get(issue.id)!
  entry.foldCompleted = true
  entry.foldNonEmpty = true
  return { host, ledger, platform, adapter, issue, entry, pushes, events }
}

describe('ARCH-02 R7: 合并跑 push 前人工验收位、具名白名单跳过审计、push 失败禁宣告已交付', () => {
  it('无人工验收时在 push 前拦截：push=0、状态留待验收、零 MERGE、落 R7_PUSH_BLOCKED 审计', async () => {
    vi.stubEnv(MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV, '')
    const s = await setupMergeScenario()
    const errs: string[] = []
    const verdict = await closeOutMergeHarvest(s.host, s.adapter, s.entry, [], errs)
    expect(verdict).toBe('failed')
    expect(s.pushes).toHaveLength(0)
    expect((await s.platform.issues.get(s.issue.id)).state).toBe('待验收')
    expect(s.events.some((e) => e.event === 'GATE_PASS')).toBe(true)
    expect(s.events.some((e) => e.event === 'MERGE')).toBe(false)
    expect(s.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('R7_PUSH_BLOCKED;code=r7-human-acceptance-required'))).toBe(true)
    expect(errs.some((m) => m.includes('r7-human-acceptance-required'))).toBe(true)
  })

  it('交付者自验或匿名验收人被拒（push=0）；独立具名验收 pass 放行并交付', async () => {
    // 1) 交付者自验 ENG-1 -> 必拒
    const selfCase = await setupMergeScenario()
    recordAcceptance({ ledger: selfCase.ledger, company: 'studio-dev', ticket: selfCase.issue.id, status: 'pass', by: 'ENG-1', evidence: 'self', signoff: 'eng0', at: 100, makeId: nextId })
    expect(await closeOutMergeHarvest(selfCase.host, selfCase.adapter, selfCase.entry, [], [])).toBe('failed')
    expect(selfCase.pushes).toHaveLength(0)
    expect(selfCase.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('r7-verifier-equals-deliverer'))).toBe(true)

    // 2) 匿名主体 daemon -> 必拒
    const anonCase = await setupMergeScenario()
    recordAcceptance({ ledger: anonCase.ledger, company: 'studio-dev', ticket: anonCase.issue.id, status: 'pass', by: 'daemon', evidence: 'auto', signoff: 'eng0', at: 100, makeId: nextId })
    expect(await closeOutMergeHarvest(anonCase.host, anonCase.adapter, anonCase.entry, [], [])).toBe('failed')
    expect(anonCase.pushes).toHaveLength(0)
    expect(anonCase.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('r7-anonymous-verifier'))).toBe(true)

    // 3) 独立具名验收人 QA-1 -> 放行 push 并迁已交付
    const okCase = await setupMergeScenario()
    recordAcceptance({ ledger: okCase.ledger, company: 'studio-dev', ticket: okCase.issue.id, status: 'pass', by: 'QA-1', evidence: 'verified-report-sha', signoff: 'lead-verifier', at: 100, makeId: nextId })
    const errs: string[] = []
    expect(await closeOutMergeHarvest(okCase.host, okCase.adapter, okCase.entry, [], errs)).toBe('completed')
    expect(errs).toEqual([])
    expect(okCase.pushes).toHaveLength(1)
    expect((await okCase.platform.issues.get(okCase.issue.id)).state).toBe('已交付')
    const mergeEv = okCase.events.find((e) => e.event === 'MERGE')
    expect(mergeEv?.note).toContain('r7=accepted(by=QA-1')
  })

  it('显式跳过：缺省空白名单拒绝、非白名单/空理由/匿名拒绝；具名白名单（配置/env）跳过留审计并放行', async () => {
    expect(parseMergeSkipWhitelist(undefined)).toEqual([])
    expect(parseMergeSkipWhitelist('daemon,system,*, PRODUCER-0 , PRIME-0')).toEqual(['PRODUCER-0', 'PRIME-0'])

    // 1) 缺省空 env 白名单 → 显式跳过必拒
    vi.stubEnv(MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV, '')
    const defaultDeny = await setupMergeScenario({
      pushAcceptance: { explicitSkip: { actor: 'PRODUCER-0', reason: '紧急热修' } },
    })
    expect(await closeOutMergeHarvest(defaultDeny.host, defaultDeny.adapter, defaultDeny.entry, [], [])).toBe('failed')
    expect(defaultDeny.pushes).toHaveLength(0)
    expect(defaultDeny.events.some((e) => (e.note ?? '').includes('r7-skip-actor-not-whitelisted'))).toBe(true)

    // 2) 配置白名单但主体不在内 / 空理由 → 必拒
    const wrongActor = await setupMergeScenario({
      pushAcceptance: { skipWhitelist: ['PRODUCER-0'], explicitSkip: { actor: 'ENG-1', reason: '想跳过' } },
    })
    expect(await closeOutMergeHarvest(wrongActor.host, wrongActor.adapter, wrongActor.entry, [], [])).toBe('failed')
    expect(wrongActor.pushes).toHaveLength(0)

    const emptyReason = await setupMergeScenario({
      pushAcceptance: { skipWhitelist: ['PRODUCER-0'], explicitSkip: { actor: 'PRODUCER-0', reason: '   ' } },
    })
    expect(await closeOutMergeHarvest(emptyReason.host, emptyReason.adapter, emptyReason.entry, [], [])).toBe('failed')
    expect(emptyReason.pushes).toHaveLength(0)
    expect(emptyReason.events.some((e) => (e.note ?? '').includes('r7-skip-reason-required'))).toBe(true)

    // 3) 通过环境变量具名白名单 + 非空理由 → 落 R7_ACCEPTANCE_SKIP_AUDIT 审计并放行 push
    vi.stubEnv(MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV, 'PRODUCER-0,PRIME-0')
    const allowedEnv = await setupMergeScenario({
      pushAcceptance: { explicitSkip: { actor: 'PRODUCER-0', reason: 'P0 紧急止损经制作人批准跳过', auditRef: 'AUDIT-R7-001' } },
    })
    expect(await closeOutMergeHarvest(allowedEnv.host, allowedEnv.adapter, allowedEnv.entry, [], [])).toBe('completed')
    expect(allowedEnv.pushes).toHaveLength(1)
    expect((await allowedEnv.platform.issues.get(allowedEnv.issue.id)).state).toBe('已交付')
    expect(allowedEnv.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('R7_ACCEPTANCE_SKIP_AUDIT') && (e.note ?? '').includes('by=PRODUCER-0') && (e.note ?? '').includes('auditRef=AUDIT-R7-001'))).toBe(true)
    expect(allowedEnv.events.find((e) => e.event === 'MERGE')?.note).toContain('r7=explicit-skip(by=PRODUCER-0;auditRef=AUDIT-R7-001)')
  })

  it('push 失败不得宣告已交付（无论人工验收还是白名单跳过）：零 MERGE、留待验收、落 MERGE_PUSH_FAILED 审计', async () => {
    const s = await setupMergeScenario({
      pushOk: false,
      pushAcceptance: { skipWhitelist: ['PRODUCER-0'], explicitSkip: { actor: 'PRODUCER-0', reason: '热修跳过', auditRef: 'AUDIT-R7-FAIL' } },
    })
    const errs: string[] = []
    const verdict = await closeOutMergeHarvest(s.host, s.adapter, s.entry, [], errs)
    expect(verdict).toBe('failed')
    expect(s.pushes).toHaveLength(1)
    expect((await s.platform.issues.get(s.issue.id)).state).toBe('待验收')
    expect(s.events.some((e) => e.event === 'MERGE')).toBe(false)
    expect(s.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('R7_ACCEPTANCE_SKIP_AUDIT'))).toBe(true)
    expect(s.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('MERGE_PUSH_FAILED'))).toBe(true)
    expect(errs.some((m) => m.includes('未宣告已交付'))).toBe(true)
  })

  it('I6 与 R7 联合：只读态下即使已有人工验收也必须阻断 GATE_PASS 与 push', async () => {
    const wm = new WriteModeController({ owner: 'r7-i6', leaseId: 'l1' })
    const s = await setupMergeScenario({ writeMode: wm })
    recordAcceptance({ ledger: s.ledger, company: 'studio-dev', ticket: s.issue.id, status: 'pass', by: 'QA-1', evidence: 'ok', signoff: 'lead-verifier', at: 100, makeId: nextId })
    wm.markHostUnreachable(200, 'host down before merge push')
    await expect(closeOutMergeHarvest(s.host, s.adapter, s.entry, [], [])).rejects.toThrow(/write-mode-read-only:host_unreachable/)
    expect(s.pushes).toHaveLength(0)
    expect(s.events.filter((e) => e.event === 'GATE_PASS' || e.event === 'MERGE')).toHaveLength(0)
    expect((await s.platform.issues.get(s.issue.id)).state).toBe('待验收')
  })

  it('纯函数 evaluateMergePushGate 覆盖 waived 事件走白名单校验', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'arch02-r7-unit-'))
    const ledger = openLedger(path.join(dir, 'u.db'))
    cleanups.push(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }) })
    recordAcceptance({ ledger, company: 'studio-dev', ticket: 'T-W1' as TicketId, status: 'waived', by: 'PRODUCER-0', evidence: '制作人豁免', signoff: 'producer', at: 100, makeId: nextId })
    expect(evaluateMergePushGate({ ledger, ticket: 'T-W1' as TicketId, deliverer: 'ENG-1', env: {} })).toMatchObject({ allow: false, code: 'r7-skip-actor-not-whitelisted' })
    expect(evaluateMergePushGate({ ledger, ticket: 'T-W1' as TicketId, deliverer: 'ENG-1', env: { [MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV]: 'PRODUCER-0' } })).toMatchObject({ allow: true, kind: 'explicit-skip', by: 'PRODUCER-0' })
  })

  it('R7 防同一人别名自验绕过：交付者用 login/大小写/@前缀/alias 验收一律拒绝（push=0），独立人 login 放行', async () => {
    // 1) 同一交付者 ENG-1 使用 login 别名 eng1 / ENG1 / @eng1 / eng-1 验收 → 一律拦截
    for (const alias of ['eng1', 'ENG1', '@eng1', 'eng-1']) {
      const s = await setupMergeScenario()
      recordAcceptance({ ledger: s.ledger, company: 'studio-dev', ticket: s.issue.id, status: 'pass', by: alias, evidence: 'alias-self-check', signoff: 'eng0', at: 100, makeId: nextId })
      expect(await closeOutMergeHarvest(s.host, s.adapter, s.entry, [], []), alias).toBe('failed')
      expect(s.pushes, alias).toHaveLength(0)
      expect((await s.platform.issues.get(s.issue.id)).state, alias).toBe('待验收')
      expect(s.events.some((e) => e.event === 'MERGE'), alias).toBe(false)
      expect(s.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('r7-verifier-equals-deliverer')), alias).toBe(true)
    }

    // 2) 自定义 aliases 归并 + 独立人 login (qa1) 放行
    expect(isSamePersonActor('eng1-alias', 'ENG-1', [{ id: 'ENG-1', login: 'eng1', aliases: ['eng1-alias'] }])).toBe(true)
    const qaLoginCase = await setupMergeScenario()
    recordAcceptance({ ledger: qaLoginCase.ledger, company: 'studio-dev', ticket: qaLoginCase.issue.id, status: 'pass', by: 'qa1', evidence: 'qa-verified', signoff: 'lead-verifier', at: 100, makeId: nextId })
    expect(await closeOutMergeHarvest(qaLoginCase.host, qaLoginCase.adapter, qaLoginCase.entry, [], [])).toBe('completed')
    expect(qaLoginCase.pushes).toHaveLength(1)
    expect((await qaLoginCase.platform.issues.get(qaLoginCase.issue.id)).state).toBe('已交付')
  })

  it('push throw/reject 收口清理与审计：不泄漏 inflight/mergeLease、工时单落 failed、落 MERGE_PUSH_FAILED 且零 MERGE', async () => {
    const s = await setupMergeScenario({ pushThrow: 'ssh connection reset by peer' })
    recordAcceptance({ ledger: s.ledger, company: 'studio-dev', ticket: s.issue.id, status: 'pass', by: 'QA-1', evidence: 'ok', signoff: 'lead-verifier', at: 100, makeId: nextId })
    const errs: string[] = []
    const leaseKey = s.entry.mergeRun!.leaseKey
    const verdict = await closeOutMergeHarvest(s.host, s.adapter, s.entry, [], errs)
    expect(verdict).toBe('failed')
    expect(s.pushes).toHaveLength(1)
    expect((await s.platform.issues.get(s.issue.id)).state).toBe('待验收')
    expect(s.events.some((e) => e.event === 'MERGE')).toBe(false)
    expect(s.events.some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('MERGE_PUSH_FAILED') && (e.note ?? '').includes('ssh connection reset'))).toBe(true)
    expect(s.host.inflight.has(s.issue.id)).toBe(false)
    expect(s.host.mergeLease.acquire(leaseKey, 'OTHER-TICKET' as TicketId, 1_796_200_001_000)).toBe(true)
    const rec = s.ledger.listWorkRecords({ issue: s.issue.id }).find((r) => r.id === s.entry.workRecordId)
    expect(rec?.status).toBe('failed')
    expect(errs.some((m) => m.includes('未宣告已交付'))).toBe(true)
  })

  it('生产 default-deps 装配：createDefaultMergeRunDeps 透传 pushAcceptance 且缺省经 env 白名单 + waived 生效', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'arch02-r7-default-deps-'))
    const ledger = openLedger(path.join(dir, 'd.db'))
    cleanups.push(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }) })

    // 1) 缺省生产装配（不传 pushAcceptance）：读 env 白名单 + 台账 waived
    const prodDefault = createDefaultMergeRunDeps({ gateCommand: ['true'] })
    expect(prodDefault.pushAcceptance).toBeUndefined()
    recordAcceptance({ ledger, company: 'studio-dev', ticket: 'T-PROD-1' as TicketId, status: 'waived', by: 'PRODUCER-0', evidence: 'P0紧急豁免', signoff: 'producer', at: 100, makeId: nextId })
    expect(evaluateMergePushGate({ ledger, ticket: 'T-PROD-1' as TicketId, deliverer: 'ENG-1', people: ROSTER, config: prodDefault.pushAcceptance, env: {} })).toMatchObject({ allow: false, code: 'r7-skip-actor-not-whitelisted' })
    expect(evaluateMergePushGate({ ledger, ticket: 'T-PROD-1' as TicketId, deliverer: 'ENG-1', people: ROSTER, config: prodDefault.pushAcceptance, env: { [MERGE_ACCEPTANCE_SKIP_WHITELIST_ENV]: 'PRODUCER-0' } })).toMatchObject({ allow: true, kind: 'explicit-skip', by: 'PRODUCER-0' })

    // 2) 显式传入 pushAcceptance（含 explicitSkip）→ createDefaultMergeRunDeps 完整透传
    const prodExplicit = createDefaultMergeRunDeps({
      gateCommand: ['true'],
      pushAcceptance: { skipWhitelist: ['PRODUCER-0'], explicitSkip: { actor: 'PRODUCER-0', reason: '热修直通', auditRef: 'PROD-SKIP-1' } },
    })
    expect(prodExplicit.pushAcceptance?.explicitSkip).toEqual({ actor: 'PRODUCER-0', reason: '热修直通', auditRef: 'PROD-SKIP-1' })
    expect(evaluateMergePushGate({ ledger, ticket: 'T-PROD-2' as TicketId, deliverer: 'ENG-1', people: ROSTER, config: prodExplicit.pushAcceptance, env: {} })).toMatchObject({ allow: true, kind: 'explicit-skip', by: 'PRODUCER-0', auditRef: 'PROD-SKIP-1' })
  })
})
