/**
 * task-168（P0）：1308/1310 在活动/收割重派/半开/定时岗路径的供给级配额门控回归。
 *
 * 依据：docs/sentinel-logs/GLM5h耗尽-2026-11-28-1900.md（LOCAL-581 19:00 三连 GATE_FAIL→熔断）、
 * docs/quality/supply-quota-gating.md §2/§3/§5。
 *
 * 生产配置同构栈：agent.yaml 登记档位执行器 dsh-mid(default)/dsh-high/dsh-low；
 * models.yaml high=多源(glm-54/glm-main)、mid/low=单源(glm)、roles.main_worker=mid。
 * 场景：
 *  ① 581 全程重放（dsh-mid 单源 mid 遇 1308 → 收割写池 → 回滚 activity/relay 立即重派被 HOLD_QUOTA_WAIT 拦截、
 *     跨档 high/low 共享、过 reset 单探针成功开池）；
 *  ② 池已空（1308 预阻塞）→ scheduled dispatch（含同拍 PATROL job= 档锚）与 activity 入口：
 *     HOLD 1 条、0 GATE_FAIL、0 自动 bug 单、attempt 不增、不占泳道；
 *  ③ 断路半开（breakerProbe=true）在 reset 前同样被 HOLD_QUOTA_WAIT 拦截；过 reset 半开+配额探针合一复位；
 *  ④ 无 modelRouting 的纯单源 catalog 引擎、流异常直落 fault 面、非路由 launch 429 均入池；
 *     execute 级兜底 guardTierSupplyQuota（blocked/probe-other fail-closed、probe-claimable 派发即认领、非 dsh 不误拦）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createModelCatalog,
  emptySupplyQuotaState,
  modelSourcesOf,
  parseModelsYaml,
  recordQuotaBlock,
  serializeSupplyQuotaState,
} from '@studio-next/core'
import { createRegistry } from '@studio-next/adapters'
import type { EventRecord, ExecutorAdapter, Handle, StreamEvent, TaskBrief } from '@studio-next/contract'
import { openLedger } from '@studio-next/store'
import { createEngine, ENGINE_CONFIG_DEFAULTS, type TickReport } from '../../../src/engine/engine.ts'
import type { EngineConfig } from '../../../src/engine/tick/types.ts'
import { createFakeAdapter, createFakePlatform, type FakeAdapterMode } from '../../../src/engine/fakes.ts'
import { createDefaultGateRunner } from '../../../src/engine/gate.ts'
import { createRelaySource } from '../../../src/engine/intents/relay-resume-sources.ts'
import { createDefaultAssembler } from '../../../src/engine/prompt-assembly.ts'
import { executeDispatch } from '../../../src/engine/dispatch/execute.ts'
import { guardTierSupplyQuota, quotaGateVerdict, SUPPLY_QUOTA_KV_KEY } from '../../../src/engine/routing/quota-gate.ts'
import { createRuntime } from '../../../src/engine/runtime/create-runtime.ts'
import type { EngineRuntime, EngineSeams } from '../../../src/engine/runtime/types.ts'
import { buildEventIndex } from '../../../src/engine/sentinel/events-index.ts'
import { resolveWorkerDispatchSeatbelt, seatbeltNote } from '../../../src/engine/work/dispatch-seatbelt.ts'
import { DEMO_SNAPSHOT } from '../../../src/assembly/demo/demo-snapshot.ts'

const roots: string[] = []
afterEach(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); roots.length = 0 })

/** 2026-11-28 19:00:00 北京时间（UTC 11:00:00） */
const T1900 = Date.parse('2026-11-28T11:00:00.000Z')
/** GLM 5h 重置：2026-11-28 20:49:36 北京时间（UTC 12:49:36） */
const RESET_2049 = Date.parse('2026-11-28T12:49:36.000Z')
const RESET_2049_ISO = '2026-11-28T12:49:36.000Z'
/** 生产 581 原文（GLM 5h 池耗尽 code 1308） */
const GLM_1308_ERROR = '429 code 1308 "已达到5小时使用上限，限额将在 2026-11-28 20:49:36 重置"'

/** 生产同构 models.yaml：high=2 源(glm-54/glm-main)；mid/low=单源(glm)；main_worker=mid */
const PROD_MODELS_YAML = `tiers:
  high:
    sources:
      - id: glm-54
        provider: glm
        model: GLM-5.4
        priority: 10
        price: {inputPerM: 1, outputPerM: 2}
      - id: glm-main
        provider: glm
        model: GLM-5.3
        priority: 20
        price: {inputPerM: 1, outputPerM: 2}
  mid: {provider: glm, model: GLM-5.3, price: {inputPerM: 1, outputPerM: 2}}
  low: {provider: glm, model: GLM-5.3-Flash, price: {inputPerM: 0.1, outputPerM: 0.4}}
roles: {main_worker: mid, verifier: high}
`

/** 纯单源 models.yaml（无任何 sources[]，engine 无 modelRouting 仅 catalog） */
const SINGLE_ONLY_YAML = `tiers:
  high: {provider: glm, model: GLM-5.4, price: {inputPerM: 1, outputPerM: 2}}
  mid: {provider: glm, model: GLM-5.3, price: {inputPerM: 1, outputPerM: 2}}
  low: {provider: glm, model: GLM-5.3-Flash, price: {inputPerM: 0.1, outputPerM: 0.4}}
roles: {main_worker: mid, verifier: high}
`

type RunBehavior =
  | { readonly kind: 'mode'; readonly mode: FakeAdapterMode }
  | { readonly kind: 'turn_error'; readonly error: string }
  | { readonly kind: 'stream_throw'; readonly error: Error }
  | { readonly kind: 'launch_throw'; readonly error: Error }

interface ProdHarness {
  readonly engine: ReturnType<typeof createEngine>
  readonly platform: ReturnType<typeof createFakePlatform>
  readonly ledgerPath: string
  readonly launches: Array<{ executor: string; ticket: string }>
  readonly clock: { now: number }
}

function makeTierAdapter(
  name: string,
  launches: Array<{ executor: string; ticket: string }>,
  behaviorFor: (index: number, executor: string) => RunBehavior,
): ExecutorAdapter {
  let currentMode: FakeAdapterMode = 'ok'
  const base = createFakeAdapter({ name, mode: () => currentMode })
  const bySession = new Map<string, RunBehavior>()
  return {
    ...base,
    async launch(task: TaskBrief): Promise<Handle> {
      const idx = launches.length
      launches.push({ executor: name, ticket: task.ticket })
      const behavior = behaviorFor(idx, name)
      if (behavior.kind === 'launch_throw') throw behavior.error
      currentMode = behavior.kind === 'mode' ? behavior.mode : 'ok'
      const handle = await base.launch(task)
      bySession.set(handle.sessionId, behavior)
      return handle
    },
    async *stream(handle: Handle): AsyncIterable<StreamEvent> {
      const behavior = bySession.get(handle.sessionId)
      if (behavior?.kind === 'stream_throw') throw behavior.error
      for await (const ev of base.stream(handle)) {
        if (behavior?.kind === 'turn_error' && ev.type === 'turn_end') {
          yield { type: 'turn_end', completed: false, error: behavior.error }
          continue
        }
        yield ev
      }
    },
  }
}

function createProdHarness(
  root: string,
  behaviorFor: (index: number, executor: string) => RunBehavior,
  opts: {
    yaml?: string
    withModelRouting?: boolean
    withRelay?: boolean
    seedQuota?: ReturnType<typeof recordQuotaBlock>
    configOverrides?: Partial<EngineConfig>
  } = {},
): ProdHarness {
  const clock = { now: T1900 }
  const platform = createFakePlatform({ now: () => new Date(clock.now).toISOString() })
  const ledgerPath = path.join(root, 'ledger.sqlite')
  const ledger = openLedger(ledgerPath)
  if (opts.seedQuota !== undefined) ledger.kvSet(SUPPLY_QUOTA_KV_KEY, serializeSupplyQuotaState(opts.seedQuota))
  const models = parseModelsYaml(opts.yaml ?? PROD_MODELS_YAML)
  const launches: Array<{ executor: string; ticket: string }> = []
  const registry = createRegistry()
  registry.register(makeTierAdapter('dsh-mid', launches, behaviorFor), { default: true })
  registry.register(makeTierAdapter('dsh-high', launches, behaviorFor))
  registry.register(makeTierAdapter('dsh-low', launches, behaviorFor))
  let relayPublish: ((s: { ticket: string; attempt: number; outcome: 'completed' | 'failed'; personId: string }) => boolean) | undefined
  const modelRouting =
    opts.withModelRouting === false || models.sources === undefined
      ? undefined
      : { sources: { high: modelSourcesOf(models, 'high') }, rootDir: root }
  const engine = createEngine({
    platform,
    ledger,
    registry,
    assembler: createDefaultAssembler({
      fwkVersion: 'v0.5-test',
      frameworkPrompts: '你是 demo worker：产出 REPORT/summary。',
      snapshot: DEMO_SNAPSHOT,
      acceptance: ['true'],
      docRefs: ['docs/quality/supply-quota-gating.md §2'],
    }),
    gateRunner: createDefaultGateRunner(),
    clock: () => clock.now,
    catalog: createModelCatalog(models),
    ...(modelRouting !== undefined ? { modelRouting } : {}),
    ...(opts.withRelay === true ? { onWorkComplete: (s) => { relayPublish?.(s) } } : {}),
    config: {
      ...ENGINE_CONFIG_DEFAULTS,
      company: DEMO_SNAPSHOT.slug,
      rootDir: path.join(root, 'var'),
      defaultPersonId: 'AGENT-1',
      deptFallback: 'departments/工程部',
      defaultLane: 'core',
      mirrorRescanEveryTicks: 0, // 显式关 rescan：证明 activity/relay/schedule 自身走门控
      modelTierByRole: models.roles,
      ...opts.configOverrides,
    },
    people: DEMO_SNAPSHOT.people,
  })
  if (opts.withRelay === true) {
    const relay = createRelaySource({ company: DEMO_SNAPSHOT.slug, sink: (intent) => engine.ingest([intent]) })
    relayPublish = (s) => relay.publish(s)
  }
  return { engine, platform, ledgerPath, launches, clock }
}

const eventsOf = (h: ProdHarness, ticket: string): EventRecord[] => openLedger(h.ledgerPath).queryEvents({ issue: ticket })
const holdsOf = (r: TickReport): string[] => r.phases.stateDiff.decisions.filter((d) => d.code === 'HOLD_QUOTA_WAIT').map((d) => d.ticket).sort()
const countEvent = (events: EventRecord[], name: string, needle = ''): number =>
  events.filter((e) => e.event === name && (needle === '' || (e.note ?? '').includes(needle))).length
const ping = (h: ProdHarness, ticket: string, body: string): Promise<void> =>
  h.platform.comments.add(ticket, { author: 'tester', body, signature: 'test-sig' })

describe('task-168：1308/1310 在活动/收割/半开/定时岗路径的供给配额门控', () => {
  it('① 581 全程重放（dsh-mid 单源 mid 遇 1308）：首败落池→activity/relay 重派 HOLD、0 连击熔断/0 bug、跨档共享、过 reset 单探针开池', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sn-168-581-')); roots.push(root)
    const h = createProdHarness(
      root,
      (i) => (i === 0 ? { kind: 'turn_error', error: GLM_1308_ERROR } : { kind: 'mode', mode: 'ok' }),
      {
        withRelay: true,
        configOverrides: {
          laneCapacity: { core: 2 },
          limits: { maxActionsPerTick: 5, maxInflight: 5, maxInflightPerPerson: 5 },
        },
      },
    )
    const t581 = (await h.platform.issues.create({ title: 'LOCAL-581 定时岗重放', type: 'task', level: 0 })).id
    // Tick 1 (19:00:00)：首次派发 att1 on dsh-mid
    const t1 = await h.engine.tick()
    expect(t1.phases.dispatch.dispatched).toBe(1)
    expect(h.launches).toEqual([{ executor: 'dsh-mid', ticket: t581 }])
    // Tick 2 (19:00:30)：att1 收割遇 GLM 1308 → 写 glm 5h 池、落 1 条 GATE_FAIL（带完整 errorKind+provider=glm）、回滚新单+入 relay
    h.clock.now = T1900 + 30_000
    const t2 = await h.engine.tick()
    expect(t2.phases.harvest.failed).toBe(1)
    const gateFails = eventsOf(h, t581).filter((e) => e.event === 'GATE_FAIL')
    expect(gateFails).toHaveLength(1)
    expect(gateFails[0]?.note?.endsWith(`;errorKind=quota;retryable=false;quotaWindow=five_hour;resetAt=${RESET_2049_ISO};providerCode=1308;provider=glm;account=-`)).toBe(true)
    expect(h.engine.modelRoutingHealth?.()?.quota).toEqual([
      { provider: 'glm', state: 'blocked', window: 'five_hour', blockedUntil: RESET_2049, resetAt: RESET_2049, sources: ['glm-54', 'glm-main'] },
    ])
    expect(openLedger(h.ledgerPath).kvGet(SUPPLY_QUOTA_KV_KEY)).toContain('"five_hour"')
    // Tick 3 (19:00:31)：回滚产生 activity + relay 意图 → 立即重派入口被 HOLD_QUOTA_WAIT 拦下（无 att2/att3、无熔断、无 bug 单）
    h.clock.now = T1900 + 31_000
    const t3 = await h.engine.tick()
    expect(holdsOf(t3)).toEqual([t581])
    expect(t3.phases.stateDiff.decisions.find((d) => d.ticket === t581)?.quota).toMatchObject({
      tier: 'mid', provider: 'glm', window: 'five_hour', resetAt: RESET_2049, blockedUntil: RESET_2049,
    })
    expect(t3.phases.dispatch.dispatched).toBe(0)
    expect(t3.errors).toEqual([])
    expect(h.launches).toHaveLength(1)
    expect(countEvent(eventsOf(h, t581), 'ESCALATE', 'MODEL_ROUTING_QUOTA_HOLD')).toBe(1)
    expect(countEvent(eventsOf(h, t581), 'ESCALATE', 'CIRCUIT_BREAK')).toBe(0)
    expect(countEvent(eventsOf(h, t581), 'GATE_FAIL')).toBe(1)
    expect(countEvent(eventsOf(h, t581), 'DISPATCH')).toBe(1)
    expect((await h.platform.issues.list({})).filter((i) => i.type === 'bug')).toHaveLength(0)
    // 跨档共享：新单（high→dsh-high，low→dsh-low）经 activity 到达同被 HOLD_QUOTA_WAIT，零新 launch/零 GATE_FAIL
    const tHigh = (await h.platform.issues.create({ title: 'high tier ticket', type: 'task', level: 0 })).id
    const tLow = (await h.platform.issues.create({ title: 'low tier ticket', type: 'task', level: 0 })).id
    ;(h.engine.config as { modelTierTickets?: Record<string, 'high' | 'mid' | 'low'> }).modelTierTickets = { [tHigh]: 'high', [tLow]: 'low' }
    h.clock.now = T1900 + 60_000
    const t4 = await h.engine.tick()
    expect(holdsOf(t4)).toEqual([tHigh, tLow].sort())
    expect(t4.phases.dispatch.dispatched).toBe(0)
    expect(h.launches).toHaveLength(1)
    expect(countEvent(eventsOf(h, tHigh), 'GATE_FAIL')).toBe(0)
    expect(countEvent(eventsOf(h, tLow), 'GATE_FAIL')).toBe(0)
    // 20:49:37 过 reset：两单同时触发 activity → 恢复期仅放单探针（routing-quota-probe=1），另一单 probe-other HOLD
    h.clock.now = RESET_2049 + 1_000
    await ping(h, t581, 'ping after reset')
    await ping(h, tHigh, 'ping high after reset')
    const probeTick = await h.engine.tick()
    expect(probeTick.errors).toEqual([])
    expect(probeTick.phases.dispatch.dispatched, JSON.stringify({ decisions: probeTick.phases.stateDiff.decisions, quota: h.engine.modelRoutingHealth?.()?.quota })).toBe(1)
    expect(h.launches).toHaveLength(2)
    const probeTicket = probeTick.phases.stateDiff.decisions.find((d) => d.actionType === 'dispatch')?.ticket
    const otherTicket = probeTicket === t581 ? tHigh : t581
    expect(probeTicket).toBeDefined()
    expect(holdsOf(probeTick)).toEqual([otherTicket])
    expect(probeTick.phases.stateDiff.decisions.find((d) => d.ticket === otherTicket)?.quota?.probeTicket).toBe(probeTicket)
    expect(eventsOf(h, probeTicket!).filter((e) => e.event === 'DISPATCH').at(-1)?.note).toContain('routing-quota-probe=1;routing-quota-pool=glm')
    // 探针成功收割 → 池全开 → 其余单正常派发
    h.clock.now = RESET_2049 + 2_000
    await h.engine.tick()
    expect(h.engine.modelRoutingHealth?.()?.quota).toEqual([])
    await ping(h, otherTicket, 'ping after open')
    h.clock.now = RESET_2049 + 3_000
    const openTick = await h.engine.tick()
    expect(openTick.phases.dispatch.dispatched).toBe(1)
    expect(eventsOf(h, otherTicket).filter((e) => e.event === 'DISPATCH').at(-1)?.note ?? '').not.toContain('routing-quota-probe')
  })

  it('② 1308 池已空 → scheduled dispatch（含同拍 PATROL 岗档锚）与 activity 入口：HOLD 1 条、0 GATE_FAIL、0 bug 单、attempt 不增、不占泳道', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sn-168-sched-')); roots.push(root)
    const seeded = recordQuotaBlock(emptySupplyQuotaState(), {
      pool: 'glm', window: 'five_hour', resetAt: RESET_2049, now: T1900, fallbackMs: 900_000, sourceId: 'tier:mid', providerCode: '1308',
    })
    const h = createProdHarness(root, () => ({ kind: 'mode', mode: 'ok' }), { seedQuota: seeded })
    const ledger = openLedger(h.ledgerPath)
    ledger.upsertJob({ job_id: 'job-581-mid', company: DEMO_SNAPSHOT.slug, cron: '0 * * * *', dept: 'departments/工程部', role: 'AGENT-1', level: 1, model_tier: 'mid', next_run_at: T1900, payload: { type: 'task' } })
    ledger.upsertJob({ job_id: 'job-581-high', company: DEMO_SNAPSHOT.slug, cron: '0 * * * *', dept: 'departments/工程部', role: 'AGENT-1', level: 1, model_tier: 'high', next_run_at: T1900, payload: { type: 'task' } })
    h.engine.ingest([
      { kind: 'schedule', company: DEMO_SNAPSHOT.slug, source: 'scheduler', dedupKey: 'job-581-mid@1900', priority: 2, payload: { job_id: 'job-581-mid' } },
      { kind: 'schedule', company: DEMO_SNAPSHOT.slug, source: 'scheduler', dedupKey: 'job-581-high@1900', priority: 2, payload: { job_id: 'job-581-high' } },
    ])
    // 同拍物化 + 决策：两定时岗均被 HOLD_QUOTA_WAIT，且 job-581-high 同拍正确解析为 high 档（不误回落 main_worker=mid）
    const schedTick = await h.engine.tick()
    expect(schedTick.phases.dispatch.dispatched).toBe(0)
    expect(h.launches).toHaveLength(0)
    expect(holdsOf(schedTick)).toEqual(['T-1', 'T-2'])
    expect(schedTick.phases.stateDiff.decisions.find((d) => d.ticket === 'T-1')?.quota?.tier).toBe('mid')
    expect(schedTick.phases.stateDiff.decisions.find((d) => d.ticket === 'T-2')?.quota?.tier).toBe('high')
    expect(countEvent(eventsOf(h, 'T-1'), 'ESCALATE', 'MODEL_ROUTING_QUOTA_HOLD')).toBe(1)
    expect(countEvent(eventsOf(h, 'T-1'), 'GATE_FAIL')).toBe(0)
    expect(countEvent(eventsOf(h, 'T-1'), 'DISPATCH')).toBe(0)
    expect((await h.platform.issues.list({})).filter((i) => i.type === 'bug')).toHaveLength(0)
    // activity 入口再触发（mirrorRescan=0，纯 activity 驱动：上一拍物化产出的 issue-created + 本拍评论活动）：
    // 仍全被 HOLD_QUOTA_WAIT，ESCALATE 不重复、0 GATE_FAIL、0 bug 单、attempt 不增
    await ping(h, 'T-1', 'activity ping before reset')
    h.clock.now = T1900 + 60_000
    const actTick = await h.engine.tick()
    expect(holdsOf(actTick)).toEqual(['T-1', 'T-2'])
    expect(actTick.phases.dispatch.dispatched).toBe(0)
    expect(h.launches).toHaveLength(0)
    expect(countEvent(eventsOf(h, 'T-1'), 'ESCALATE', 'MODEL_ROUTING_QUOTA_HOLD')).toBe(1)
    expect(countEvent(eventsOf(h, 'T-2'), 'ESCALATE', 'MODEL_ROUTING_QUOTA_HOLD')).toBe(1)
    expect(countEvent(eventsOf(h, 'T-1'), 'GATE_FAIL')).toBe(0)
    expect(countEvent(eventsOf(h, 'T-1'), 'DISPATCH')).toBe(0)
    expect((await h.platform.issues.list({})).filter((i) => i.type === 'bug')).toHaveLength(0)
    // 不占泳道证明：单槽 core 泳道上 T-1（glm 池）被 HOLD，同拍 T-3（他池 opencode-go）立即获派不撞 HOLD_LANE_BUSY
    const rootLane = mkdtempSync(path.join(tmpdir(), 'sn-168-lane-')); roots.push(rootLane)
    const mixedLowYaml = PROD_MODELS_YAML.replace('low: {provider: glm, model: GLM-5.3-Flash', 'low: {provider: opencode-go, model: kimi-k3.1-pro')
    const hLane = createProdHarness(rootLane, () => ({ kind: 'mode', mode: 'ok' }), { yaml: mixedLowYaml, seedQuota: seeded })
    const tGlm = (await hLane.platform.issues.create({ title: 'glm blocked', type: 'task', level: 0 })).id
    const tOther = (await hLane.platform.issues.create({ title: 'other pool ok', type: 'task', level: 0 })).id
    ;(hLane.engine.config as { modelTierTickets?: Record<string, 'high' | 'mid' | 'low'> }).modelTierTickets = { [tGlm]: 'mid', [tOther]: 'low' }
    const laneTick = await hLane.engine.tick()
    expect(holdsOf(laneTick)).toEqual([tGlm])
    expect(laneTick.phases.stateDiff.decisions.find((d) => d.ticket === tOther)?.code).toBe('DISPATCH')
    expect(laneTick.phases.dispatch.dispatched).toBe(1)
    expect(hLane.launches).toEqual([{ executor: 'dsh-low', ticket: tOther }])
  })

  it('③ circuit half-open（breakerProbe=true）在 reset 前被 HOLD_QUOTA_WAIT 拦截；过 reset 后半开+配额探针合一并复位', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sn-168-halfopen-')); roots.push(root)
    const BREAKER_COOLDOWN = 5 * 60_000
    // 前 3 次 no_report 触发断路熔断；第 4 次（另一单 T-2）遇 1308 阻塞 glm 池；第 5 次（半开+配额探针）成功
    const h = createProdHarness(
      root,
      (i) => (i < 3 ? { kind: 'mode', mode: 'no_report' } : i === 3 ? { kind: 'turn_error', error: GLM_1308_ERROR } : { kind: 'mode', mode: 'ok' }),
      { configOverrides: { breakerCooldownMs: BREAKER_COOLDOWN, mirrorRescanEveryTicks: 1 } },
    )
    const t1 = (await h.platform.issues.create({ title: 'half-open ticket', type: 'task', level: 0 })).id
    for (let r = 0; r < 3; r += 1) {
      h.clock.now += 1_000
      await h.engine.tick() // dispatch
      h.clock.now += 1_000
      await h.engine.tick() // harvest fail
    }
    expect(countEvent(eventsOf(h, t1), 'ESCALATE', 'CIRCUIT_BREAK')).toBe(1)
    expect(countEvent(eventsOf(h, t1), 'DISPATCH')).toBe(3)
    // T-2 遇 1308 阻塞 glm 5h 池（至 RESET_2049）
    const t2 = (await h.platform.issues.create({ title: 'pool blocker', type: 'task', level: 0 })).id
    h.clock.now += 1_000
    await h.engine.tick() // dispatch T-2
    h.clock.now += 1_000
    await h.engine.tick() // harvest T-2 1308 → glm blocked
    expect(h.engine.modelRoutingHealth?.()?.quota?.[0]).toMatchObject({ provider: 'glm', state: 'blocked', window: 'five_hour' })
    // 过断路冷却窗（+6min）但仍在 20:49 reset 前 → decide 放行 breakerProbe=true，须被 HOLD_QUOTA_WAIT 拦下
    h.clock.now += BREAKER_COOLDOWN + 60_000
    expect(h.clock.now).toBeLessThan(RESET_2049)
    const heldHalfOpen = await h.engine.tick()
    expect(holdsOf(heldHalfOpen)).toContain(t1)
    expect(heldHalfOpen.phases.dispatch.dispatched).toBe(0)
    expect(h.launches).toHaveLength(4) // 零新 launch
    expect(countEvent(eventsOf(h, t1), 'DISPATCH')).toBe(3) // attempt 不增
    expect(countEvent(eventsOf(h, t1), 'GATE_FAIL')).toBe(3) // 零新 GATE_FAIL
    // 过 reset（20:49:37）→ 仅 T-1 放行（若先到）或单探针；此处先关掉 T-2 干扰以精准验证 T-1 半开+配额探针合一
    await h.platform.issues.transition(t2, '已交付')
    h.clock.now = RESET_2049 + 1_000
    const probeTick = await h.engine.tick()
    expect(probeTick.phases.dispatch.dispatched).toBe(1)
    const disp4 = eventsOf(h, t1).filter((e) => e.event === 'DISPATCH')[3]
    expect(disp4?.note).toContain('breaker=half-open-probe')
    expect(disp4?.note).toContain('routing-quota-probe=1;routing-quota-pool=glm')
    h.clock.now = RESET_2049 + 2_000
    await h.engine.tick() // 收割成功 → 断路复位 + 池开
    expect(countEvent(eventsOf(h, t1), 'GATE_PASS')).toBe(1)
    expect(h.engine.modelRoutingHealth?.()?.quota).toEqual([])
  })

  it('④ 纯单源 catalog（无 modelRouting）、流异常 fault 面、非路由 launch 429 均入池且 HOLD；execute 级 guardTierSupplyQuota 兜底', async () => {
    // 4a: 纯单源（无 modelRouting，仅 catalog）收割 1308 → 入池 + healthz 可见 + activity HOLD
    const rootA = mkdtempSync(path.join(tmpdir(), 'sn-168-single-')); roots.push(rootA)
    const hA = createProdHarness(
      rootA,
      (i) => (i === 0 ? { kind: 'turn_error', error: GLM_1308_ERROR } : { kind: 'mode', mode: 'ok' }),
      { yaml: SINGLE_ONLY_YAML, withModelRouting: false },
    )
    const tA = (await hA.platform.issues.create({ title: 'single-only 1308', type: 'task', level: 0 })).id
    await hA.engine.tick()
    hA.clock.now = T1900 + 30_000
    await hA.engine.tick()
    expect(hA.engine.modelRoutingHealth?.()?.quota).toEqual([
      { provider: 'glm', state: 'blocked', window: 'five_hour', blockedUntil: RESET_2049, resetAt: RESET_2049, sources: ['tier:high', 'tier:mid', 'tier:low'] },
    ])
    hA.clock.now = T1900 + 31_000
    const holdA = await hA.engine.tick()
    expect(holdsOf(holdA)).toEqual([tA])
    expect(hA.launches).toHaveLength(1)

    // 4b: 流异常直落 hosts.ts fault 面（绕过 finalizeHarvest）遇 1308 → 照样写池 + 下拍 activity HOLD
    const rootB = mkdtempSync(path.join(tmpdir(), 'sn-168-fault-')); roots.push(rootB)
    const hB = createProdHarness(
      rootB,
      (i) => (i === 0 ? { kind: 'stream_throw', error: new Error(GLM_1308_ERROR) } : { kind: 'mode', mode: 'ok' }),
    )
    const tB = (await hB.platform.issues.create({ title: 'stream fault 1308', type: 'task', level: 0 })).id
    await hB.engine.tick()
    hB.clock.now = T1900 + 30_000
    await hB.engine.tick()
    expect(hB.engine.modelRoutingHealth?.()?.quota?.[0]).toMatchObject({ provider: 'glm', state: 'blocked', window: 'five_hour', resetAt: RESET_2049 })
    hB.clock.now = T1900 + 31_000
    const holdB = await hB.engine.tick()
    expect(holdsOf(holdB)).toEqual([tB])
    expect(hB.launches).toHaveLength(1)

    // 4c: 非路由面（dsh-mid 单源）launch 直接抛 1308 → 照样写池 + 下拍 HOLD（零二次 launch）
    const rootC = mkdtempSync(path.join(tmpdir(), 'sn-168-launch-')); roots.push(rootC)
    const hC = createProdHarness(
      rootC,
      (i) => (i === 0 ? { kind: 'launch_throw', error: new Error(GLM_1308_ERROR) } : { kind: 'mode', mode: 'ok' }),
      { configOverrides: { mirrorRescanEveryTicks: 1 } },
    )
    const tC = (await hC.platform.issues.create({ title: 'non-routed launch 1308', type: 'task', level: 0 })).id
    await hC.engine.tick()
    expect(hC.launches).toHaveLength(1)
    expect(hC.engine.modelRoutingHealth?.()?.quota?.[0]).toMatchObject({ provider: 'glm', state: 'blocked', window: 'five_hour', resetAt: RESET_2049 })
    hC.clock.now = T1900 + 1_000
    const holdC = await hC.engine.tick()
    expect(holdsOf(holdC)).toEqual([tC])
    expect(holdC.errors).toEqual([])
    expect(hC.launches).toHaveLength(1)

    // 4d: execute 级兜底 guardTierSupplyQuota（单测）：blocked fail-closed、恢复期派发即认领、probe-other fail-closed、非 dsh 放行
    const kv = new Map<string, string>()
    const quota = recordQuotaBlock(emptySupplyQuotaState(), {
      pool: 'glm', window: 'five_hour', resetAt: RESET_2049, now: T1900, fallbackMs: 900_000, sourceId: 'tier:mid', providerCode: '1308',
    })
    const rt = { supplyQuota: quota, ledger: { kvSet: (k: string, v: string) => { kv.set(k, v) } } } as unknown as EngineRuntime
    const blocked = guardTierSupplyQuota(rt, { provider: 'glm', tier: 'mid', adapterName: 'dsh-mid', ticket: 'T-1', at: T1900 + 1_000 })
    expect(blocked.ok).toBe(false)
    expect(!blocked.ok && blocked.detail).toContain('quota-window(window=five_hour')
    const claimed = guardTierSupplyQuota(rt, { provider: 'glm', tier: 'mid', adapterName: 'dsh-mid', ticket: 'T-1', at: RESET_2049 + 1 })
    expect(claimed).toEqual({ ok: true, probeNote: ';routing-quota-probe=1;routing-quota-pool=glm' })
    expect(kv.get(SUPPLY_QUOTA_KV_KEY)).toContain('"ticket":"T-1"')
    const other = guardTierSupplyQuota(rt, { provider: 'glm', tier: 'high', adapterName: 'dsh-high', ticket: 'T-2', at: RESET_2049 + 2 })
    expect(other.ok).toBe(false)
    expect(!other.ok && other.detail).toContain('quota-probe-pending(ticket=T-1)')
    expect(guardTierSupplyQuota(rt, { provider: 'glm', tier: 'high', adapterName: 'kimi', ticket: 'T-3', at: T1900 + 1_000 })).toEqual({ ok: true, probeNote: '' })
  })

  it('⑤ 直调 executeDispatch（无 modelRouting，tier 供给池已阻塞）：fail-closed、零 launch、零预算预留、归还泳道', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sn-168-m4-')); roots.push(root)
    const clock = { now: T1900 }
    const platform = createFakePlatform({ now: () => new Date(clock.now).toISOString() })
    const ledger = openLedger(path.join(root, 'ledger.sqlite'))
    const seeded = recordQuotaBlock(emptySupplyQuotaState(), {
      pool: 'glm', window: 'five_hour', resetAt: RESET_2049, now: T1900, fallbackMs: 900_000, sourceId: 'tier:mid', providerCode: '1308',
    })
    ledger.kvSet(SUPPLY_QUOTA_KV_KEY, serializeSupplyQuotaState(seeded))
    const models = parseModelsYaml(SINGLE_ONLY_YAML)
    const launches: Array<{ executor: string; ticket: string }> = []
    const registry = createRegistry()
    registry.register(makeTierAdapter('dsh-mid', launches, () => ({ kind: 'mode', mode: 'ok' })), { default: true })
    const seams: EngineSeams = {
      crash: { dispatchReserved() {}, dispatchLaunched() {}, harvestVerdict() {}, heartbeatWrite() {}, shutdownDrain() {} },
      dispatchPreflight: async (adapter, ticket, workspace) => {
        const seatbelt = resolveWorkerDispatchSeatbelt({ ticket, executor: adapter.name, workspace })
        return { seatbelt, detect: await adapter.detect(), seatbeltSegment: `;${seatbeltNote(seatbelt)}` }
      },
    }
    const rt = createRuntime({
      platform,
      ledger,
      registry,
      assembler: createDefaultAssembler({
        fwkVersion: 'v0.5-test',
        frameworkPrompts: '你是 demo worker：产出 REPORT/summary。',
        snapshot: DEMO_SNAPSHOT,
        acceptance: ['true'],
        docRefs: ['docs/quality/supply-quota-gating.md §2.5'],
      }),
      gateRunner: createDefaultGateRunner(),
      clock: () => clock.now,
      catalog: createModelCatalog(models),
      config: {
        ...ENGINE_CONFIG_DEFAULTS,
        company: DEMO_SNAPSHOT.slug,
        rootDir: path.join(root, 'var'),
        defaultPersonId: 'AGENT-1',
        deptFallback: 'departments/工程部',
        defaultLane: 'core',
        modelTierByRole: models.roles,
      },
      people: DEMO_SNAPSHOT.people,
    }, seams)
    const issue = await platform.issues.create({ title: 'direct executeDispatch blocked tier', type: 'task', level: 0 })
    const epoch = rt.lanes.acquire('core', issue.id, T1900 + 1_000)
    const tickEvents: EventRecord[] = []
    const budget = { budgetReserved: 0, budgetRefused: 0 }
    clock.now = T1900 + 1_000
    const res = await executeDispatch(
      rt,
      { type: 'dispatch', code: 'DISPATCH', ticket: issue.id, lane: 'core', toState: '已派发' },
      `direct:${issue.id}`,
      buildEventIndex([]),
      tickEvents,
      budget,
      undefined,
      undefined,
      undefined,
      epoch,
    )
    expect(res.ok).toBe(false)
    expect(res.detail).toContain('MODEL_ROUTING_FAIL')
    expect(res.detail).toContain('quota-window(window=five_hour')
    expect(launches).toHaveLength(0)
    expect(budget).toEqual({ budgetReserved: 0, budgetRefused: 0 })
    expect(ledger.listBudgets()).toEqual([])
    expect(rt.inflight.size).toBe(0)
    expect(rt.lanes.state('core').holders).toHaveLength(0)
  })

  it('⑥ quotaGateVerdict 对非 dsh 适配器（kimi）且 provider 池已阻塞时返回 undefined（不被 tiers[t].provider 误拦）', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sn-168-m7-')); roots.push(root)
    const platform = createFakePlatform({ now: () => new Date(T1900).toISOString() })
    const ledger = openLedger(path.join(root, 'ledger.sqlite'))
    const seeded = recordQuotaBlock(emptySupplyQuotaState(), {
      pool: 'glm', window: 'five_hour', resetAt: RESET_2049, now: T1900, fallbackMs: 900_000, sourceId: 'tier:mid', providerCode: '1308',
    })
    ledger.kvSet(SUPPLY_QUOTA_KV_KEY, serializeSupplyQuotaState(seeded))
    const models = parseModelsYaml(SINGLE_ONLY_YAML)
    const registry = createRegistry()
    registry.register(createFakeAdapter({ name: 'kimi' }), { default: true })
    registry.register(createFakeAdapter({ name: 'dsh-mid' }))
    const noopSeams: EngineSeams = {
      crash: { dispatchReserved() {}, dispatchLaunched() {}, harvestVerdict() {}, heartbeatWrite() {}, shutdownDrain() {} },
      dispatchPreflight: async (adapter) => ({ seatbelt: resolveWorkerDispatchSeatbelt({ ticket: 'T-1', executor: adapter.name, workspace: root }), detect: await adapter.detect(), seatbeltSegment: '' }),
    }
    const makeRt = (tierExecutors?: Partial<Record<'high' | 'mid' | 'low', string>>): EngineRuntime =>
      createRuntime({
        platform,
        ledger,
        registry,
        assembler: createDefaultAssembler({ fwkVersion: 'v0.5-test', frameworkPrompts: 'test', snapshot: DEMO_SNAPSHOT, acceptance: ['true'], docRefs: ['docs/quality/supply-quota-gating.md §2.3'] }),
        gateRunner: createDefaultGateRunner(),
        clock: () => T1900 + 1_000,
        catalog: createModelCatalog(models),
        config: { ...ENGINE_CONFIG_DEFAULTS, company: DEMO_SNAPSHOT.slug, rootDir: path.join(root, 'var'), defaultPersonId: 'AGENT-1', deptFallback: 'departments/工程部', defaultLane: 'core', modelTierByRole: models.roles, ...(tierExecutors !== undefined ? { tierExecutors } : {}) },
        people: DEMO_SNAPSHOT.people,
      }, noopSeams)
    const issue = await platform.issues.create({ title: 'kimi external adapter', type: 'task', level: 0 })
    const idx = buildEventIndex([])
    expect(quotaGateVerdict(makeRt({ mid: 'kimi' }), issue.id, issue, 'AGENT-1', undefined, idx, T1900 + 1_000)).toBeUndefined()
    expect(quotaGateVerdict(makeRt({ mid: 'dsh-mid' }), issue.id, issue, 'AGENT-1', undefined, idx, T1900 + 1_000)?.hold).toMatchObject({
      tier: 'mid', provider: 'glm', window: 'five_hour', resetAt: RESET_2049,
    })
  })

  it('⑦ 启动无 catalog/modelRouting，经 applyModelsUpdate 热补 catalog 后即时启用 supplyQuota 门控（无需重启）', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sn-168-hotswap-')); roots.push(root)
    const clock = { now: T1900 }
    const platform = createFakePlatform({ now: () => new Date(clock.now).toISOString() })
    const ledger = openLedger(path.join(root, 'ledger.sqlite'))
    const seeded = recordQuotaBlock(emptySupplyQuotaState(), {
      pool: 'glm', window: 'five_hour', resetAt: RESET_2049, now: T1900, fallbackMs: 900_000, sourceId: 'tier:mid', providerCode: '1308',
    })
    ledger.kvSet(SUPPLY_QUOTA_KV_KEY, serializeSupplyQuotaState(seeded))
    const launches: Array<{ executor: string; ticket: string }> = []
    const registry = createRegistry()
    registry.register(makeTierAdapter('dsh-mid', launches, () => ({ kind: 'mode', mode: 'ok' })), { default: true })
    const engine = createEngine({
      platform,
      ledger,
      registry,
      assembler: createDefaultAssembler({ fwkVersion: 'v0.5-test', frameworkPrompts: 'test', snapshot: DEMO_SNAPSHOT, acceptance: ['true'], docRefs: ['docs/quality/supply-quota-gating.md §2.1'] }),
      gateRunner: createDefaultGateRunner(),
      clock: () => clock.now,
      config: { ...ENGINE_CONFIG_DEFAULTS, company: DEMO_SNAPSHOT.slug, rootDir: path.join(root, 'var'), defaultPersonId: 'AGENT-1', deptFallback: 'departments/工程部', defaultLane: 'core', mirrorRescanEveryTicks: 0 },
      people: DEMO_SNAPSHOT.people,
    })
    expect(engine.modelRoutingHealth?.()).toBeUndefined()
    const models = parseModelsYaml(SINGLE_ONLY_YAML)
    engine.applyModelsUpdate({ catalog: createModelCatalog(models), modelTierByRole: models.roles })
    expect(engine.modelRoutingHealth?.()?.quota).toEqual([
      { provider: 'glm', state: 'blocked', window: 'five_hour', blockedUntil: RESET_2049, resetAt: RESET_2049, sources: ['tier:high', 'tier:mid', 'tier:low'] },
    ])
    const t = (await platform.issues.create({ title: 'hot-patched catalog quota hold', type: 'task', level: 0 })).id
    clock.now = T1900 + 1_000
    const tick = await engine.tick()
    expect(holdsOf(tick)).toEqual([t])
    expect(tick.phases.dispatch.dispatched).toBe(0)
    expect(launches).toHaveLength(0)
  })
})
