/**
 * agy-registry.test.ts —— agy 登记面验收（team task-140 交付物②「登记不启用」；LANE-X）
 *
 * 冻结验收口径（task-140：先登记，缺省零行为漂移）：
 *   ① 零行为漂移：registerBuiltins(createRegistry()) 恰四家、注册序与 default 不变；overrides
 *      点名 agy → CONFIG_INVALID/agentconfig/agy-override-ignored（结构拒收，不静默跳过）
 *   ② 可达：builtinResolver('agy') / judge 位 / 模型档位名解析到 AgyAdapter 家族；agent.yaml
 *      executors 段登记 agy → wireRegistry 可注册（注册序=书写序，default 不被夺）
 *   ③ 闸门同款：能力镜像漂移 → cap-drift；seatbelt：agy 已补端子（docs/quality/agy-seatbelt-terminal.md）
 *      ——workspace-write 可解析（不再 seatbelt-unenforceable），非法档/未授权放宽仍解析期拒收；
 *      未证能力对齐面不波及 agy（同引用＝零改动）
 *   ④ patches 家族专属（分片 patches.ts）：agyOptionsFromPatches 形状闸（model / print-timeout-sec /
 *      proxy-env：JSON 对象字符串 → proxyEnv，键闸=封闭枚举单一源，值不带口令的 http(s) URL）；
 *      dshModelFromPatches 经
 *      agentconfig re-export 与包 index 的既有引用路径零变（同一函数引用）
 *   ⑤ ENU-88：EXECUTOR_VALUES 含 agy；选择链登记/解析与非主绑定执行器同款闸走
 *
 *   依据：docs/17-§4（agent.yaml=executor 注册与人事档案）、docs/18-§1.2（先写适配器再登记）、
 *   docs/v2/07 §一（选择链：单据指定＞岗位绑定＞默认；选择不是授权）、v2/12 §2.1（未证按不支持）。
 *   注：docs/v2/09 ENU-88 行已于 task-147 经提案流登记 agy（登记不启用；冻结件同批重冻结）——
 *   见 docs/sentinel-logs/提案-ENU88-执行器枚举新增agy-2026-11-27.md 与 docs/quality/agy-adapter.md §九。
 */
import { describe, expect, it } from 'vitest'
import type { ClassifiedError, ExecutorCapabilities, Result } from '@studio-next/contract'
import { EXECUTOR_VALUES } from '../../../contract/src/records/asset.ts'
import {
  builtinResolver,
  effectiveCapabilities,
  familyOfExecutorName,
  judgeAwareResolver,
  judgeFamilyOf,
  loadAgentConfig,
  registerBuiltins,
  tierAwareResolver,
  tierOfExecutorName,
  wireRegistry,
} from '../../src/agentconfig.ts'
import { dshModelFromPatches as dshModelFromPatchesViaAgentconfig } from '../../src/agentconfig.ts'
import { dshModelFromPatches as dshModelFromPatchesViaIndex } from '../../src/index.ts'
import { AgyAdapter } from '../../src/agy.ts'
import { agyOptionsFromPatches, dshModelFromPatches } from '../../src/patches.ts'
import { createRegistry } from '../../src/registry.ts'
import { EMPTY_SELECTION_CHAIN, registerSelection, resolveDispatchTarget } from '../../src/bindcard/index.ts'

const MODEL = 'Gemini 4 Neon (High)'
const AGY_CAPABILITIES: ExecutorCapabilities = {
  budget_cap: false,
  cancel_turn: false,
  session_resume: false,
  agents_md: 'append_system_prompt',
  cost_native: false,
}

function thrownBy(fn: () => unknown): ClassifiedError {
  try {
    fn()
  } catch (e) {
    return e as ClassifiedError
  }
  throw new Error('期望抛 CONFIG_INVALID——未抛即放行路径存在')
}

function okOf<T>(result: Result<T, ClassifiedError>): T {
  if (result.kind !== 'ok') throw new Error(`期望 ok，实际 ${result.error.subcause}：${result.error.detail ?? ''}`)
  return result.value
}

function errOf<T>(result: Result<T, ClassifiedError>): ClassifiedError {
  if (result.kind !== 'err') throw new Error('期望 err——放行路径必须不存在')
  return result.error
}

describe('① 零行为漂移（缺省不启用）', () => {
  it('registerBuiltins 恰四家、注册序与 default 不变；agy 未登记即 resolve 拒', () => {
    const registry = registerBuiltins(createRegistry())
    expect(registry.list().map((e) => e.name)).toEqual(['dsh', 'claude', 'codex', 'kimi'])
    expect(registry.defaultName()).toBe('dsh')
    expect(thrownBy(() => registry.resolve('agy')).subcause).toBe('executor/unknown')
  })

  it('overrides 点名 agy → CONFIG_INVALID/agentconfig/agy-override-ignored（不静默跳过）', () => {
    const error = thrownBy(() => registerBuiltins(createRegistry(), { agy: { cmd: ['agy'] } }))
    expect(error.category).toBe('CONFIG_INVALID')
    expect(error.subcause).toBe('agentconfig/agy-override-ignored')
    expect(error.detail).toContain('agent.yaml')
  })
})

describe('② 可达（工厂表有键即 resolver 可解析，启用归 agent.yaml）', () => {
  it('builtinResolver / judge 位 / 模型档位 / 家族归并：agy 全可达且是 AgyAdapter 家族', () => {
    const factory = builtinResolver('agy')
    if (factory === undefined) throw new Error('builtinResolver(agy) 应可解析')
    const adapter = factory(undefined, undefined)
    expect(adapter).toBeInstanceOf(AgyAdapter)
    expect(adapter.name).toBe('agy')
    expect(adapter.capabilities).toEqual(AGY_CAPABILITIES)
    expect(builtinResolver('gemini')).toBeUndefined() // 无别名旁路（ENU-88 值集外不解析）
    expect(judgeFamilyOf('agy-judge')).toBe('agy')
    expect(tierOfExecutorName('agy-high')).toEqual({ family: 'agy', tier: 'high' })
    expect(familyOfExecutorName('agy-low')).toBe('agy')
    expect(judgeAwareResolver()('agy-judge')?.(['agy'], undefined).name).toBe('agy-judge')
    const tiered = tierAwareResolver()('agy-low')?.(['agy'], { model: 'Gemini 4 Neon (Low)' })
    expect(tiered).toBeInstanceOf(AgyAdapter)
    expect(tiered?.name).toBe('agy-low')
  })

  it('agent.yaml 登记 agy → wireRegistry 可注册：注册序=书写序、default 不被夺、未登记不注册', () => {
    const config = loadAgentConfig(
      ['executors:', '  dsh: { default: true }', '  agy:', `    patches: { model: "${MODEL}", print-timeout-sec: 900 }`, ''].join('\n'),
    )
    const registry = wireRegistry(createRegistry(), config, builtinResolver)
    expect(registry.list().map((e) => [e.name, e.default])).toEqual([
      ['dsh', true],
      ['agy', false],
    ])
    expect(registry.resolve('agy')).toBeInstanceOf(AgyAdapter)
    expect(registry.defaultName()).toBe('dsh')
    // 镜像一致（与代码声明逐字段相同）照过；judge 位标 default 仍拒（判断位不是派工泳道）
    const mirrored = wireRegistry(
      createRegistry(),
      loadAgentConfig(['executors:', `  agy: { capabilities: { session_resume: false, agents_md: append_system_prompt } }`, ''].join('\n')),
      builtinResolver,
    )
    expect(mirrored.list().map((e) => e.name)).toEqual(['agy'])
    expect(
      thrownBy(() =>
        wireRegistry(
          createRegistry(),
          loadAgentConfig('executors:\n  agy-judge: { default: true }\n'),
          judgeAwareResolver(),
        ),
      ).subcause,
    ).toBe('agentconfig/judge-default')
  })
})

describe('③ 闸门同款（能力镜像 / seatbelt / 未证对齐）', () => {
  it('能力镜像漂移 → cap-drift（配置不得伪造能力；agy 不在 PB-6 未证名单，不落 cap-unproven）', () => {
    const wire = (capabilities: string): unknown =>
      wireRegistry(createRegistry(), loadAgentConfig(`executors:\n  agy: { capabilities: ${capabilities} }\n`), builtinResolver)
    expect(thrownBy(() => wire('{ session_resume: true }')).subcause).toBe('agentconfig/cap-drift')
    expect(thrownBy(() => wire('{ budget_cap: true }')).subcause).toBe('agentconfig/cap-drift')
    expect(thrownBy(() => wire('{ agents_md: native }')).subcause).toBe('agentconfig/cap-drift')
  })

  it('seatbelt：agy 有端子——workspace-write 显式放宽可解析（不再 seatbelt-unenforceable）；read-only 缺省照过；无端子家族照拒', () => {
    const grant = { tier: 'workspace-write', writeRoots: ['/absolute/work/root'], authorization: 'task-140 test' } as const
    // 注册面不再拒收：写域由 plan 携带授权（端子直证见 agy-seatbelt.test.ts；docs/quality/agy-seatbelt-terminal.md）
    expect(builtinResolver('agy', grant)?.(['agy'], undefined)).toBeInstanceOf(AgyAdapter)
    expect(builtinResolver('agy')?.(['agy'], undefined)).toBeInstanceOf(AgyAdapter)
    expect(thrownBy(() => builtinResolver('claude', grant)?.(['claude'], undefined)).subcause).toBe('agentconfig/seatbelt-unenforceable')
  })

  it('未证能力对齐面不波及 agy：对齐值与声明同引用（合法面零改动）', () => {
    expect(effectiveCapabilities('agy', AGY_CAPABILITIES)).toBe(AGY_CAPABILITIES)
    expect(effectiveCapabilities('agy-high', AGY_CAPABILITIES)).toBe(AGY_CAPABILITIES)
  })
})

describe('④ patches 家族专属（分片 patches.ts；既有引用路径零变）', () => {
  it('agyOptionsFromPatches：缺键如实缺席；合法照录；形状坏 → agentconfig/agy-patch-shape', () => {
    expect(agyOptionsFromPatches(undefined)).toEqual({})
    expect(agyOptionsFromPatches({})).toEqual({})
    expect(agyOptionsFromPatches({ model: MODEL, 'print-timeout-sec': 900, other: 1 })).toEqual({ model: MODEL, printTimeoutSec: 900 })
    for (const bad of [1, '', '   ', 'a\nb', null]) {
      expect(thrownBy(() => agyOptionsFromPatches({ model: bad })).subcause, JSON.stringify(bad)).toBe('agentconfig/agy-patch-shape')
    }
    for (const bad of [0, -1, 1.5, '900', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(thrownBy(() => agyOptionsFromPatches({ 'print-timeout-sec': bad })).subcause, String(bad)).toBe(
        'agentconfig/agy-patch-shape',
      )
    }
  })

  it('proxy-env：合法 JSON 对象字符串照录为 proxyEnv（四键大小写两形；NO_PROXY 是主机列表非 URL）；缺键如实缺席', () => {
    const PROXY = 'http://127.0.0.1:7897'
    const pinned = { HTTPS_PROXY: PROXY, HTTP_PROXY: PROXY, ALL_PROXY: PROXY, NO_PROXY: 'localhost,.internal' }
    expect(agyOptionsFromPatches({ 'proxy-env': JSON.stringify(pinned) })).toEqual({ proxyEnv: pinned })
    expect(agyOptionsFromPatches({ 'proxy-env': '{"https_proxy":"https://proxy.invalid","no_proxy":"*"}' })).toEqual({
      proxyEnv: { https_proxy: 'https://proxy.invalid', no_proxy: '*' },
    })
    for (const value of ['localhost', '*', 'localhost,.internal,192.0.2.0/24']) {
      expect(agyOptionsFromPatches({ 'proxy-env': JSON.stringify({ NO_PROXY: value }) }), value).toEqual({ proxyEnv: { NO_PROXY: value } })
    }
    expect(agyOptionsFromPatches({ model: MODEL })).toEqual({ model: MODEL }) // 不落 proxyEnv 键
  })

  it('proxy-env：非 JSON／非对象／空对象／非 string → agentconfig/agy-patch-shape', () => {
    const bad = ['not json', '', '[]', 'null', '"x"', '{}', 7, null, { HTTPS_PROXY: 'http://127.0.0.1:7897' }]
    for (const raw of bad) {
      expect(thrownBy(() => agyOptionsFromPatches({ 'proxy-env': raw })).subcause, JSON.stringify(raw)).toBe('agentconfig/agy-patch-shape')
    }
  })

  it('proxy-env：值须为不带口令的 http(s) URL；NO_PROXY 不得写成 URL／含空条目；值非 string／形状坏 → agentconfig/agy-patch-shape', () => {
    const patch = (entry: Record<string, unknown>): Record<string, unknown> => ({ 'proxy-env': JSON.stringify(entry) })
    const badUrl = [
      'socks5://127.0.0.1:7897', 'ftp://127.0.0.1:7897', 'ws://127.0.0.1:7897', '127.0.0.1:7897', 'http://',
      ' http://127.0.0.1:7897', 'http://127.0.0.1:7897\n',
      'http://127.0.0.1:7897/path', 'http://127.0.0.1:7897?x=1', 'http://127.0.0.1:7897#f', 'http://u:p@127.0.0.1:7897',
      7, null, {}, [],
    ]
    for (const value of badUrl) {
      expect(thrownBy(() => agyOptionsFromPatches(patch({ HTTPS_PROXY: value }))).subcause, String(value)).toBe('agentconfig/agy-patch-shape')
    }
    for (const value of ['http://localhost', 'localhost,,x', 'a b', '']) {
      expect(thrownBy(() => agyOptionsFromPatches(patch({ NO_PROXY: value }))).subcause, value).toBe('agentconfig/agy-patch-shape')
    }
  })

  it('proxy-env：键闸＝封闭枚举单一源（混合大小写／宿主专属键／他家凭据键／凭据通道键 → agy/env-key-rejected）；报文只带键名不带值', () => {
    const SECRET = 'SECRETPW'
    const withSecret = `http://u:${SECRET}@127.0.0.1:7897`
    const keys = ['Https_Proxy', 'HTTPS_proxy', 'HOME', 'PATH', 'NODE_OPTIONS', 'GEMINI_API_KEY', 'STUDIO_TOOLS_WKEY', '__proto__']
    for (const key of keys) {
      const error = thrownBy(() => agyOptionsFromPatches({ 'proxy-env': JSON.stringify({ [key]: withSecret }) }))
      expect(error.subcause, key).toBe('agy/env-key-rejected')
      expect(error.detail, key).toContain(key)
      expect(error.detail).not.toContain(SECRET) // 键闸先于值闸：{"HOME":…} 报宿主专属键而非「值不是 URL」
    }
    const leak = thrownBy(() => agyOptionsFromPatches({ 'proxy-env': JSON.stringify({ HTTPS_PROXY: withSecret }) }))
    expect(leak.subcause).toBe('agentconfig/agy-patch-shape') // 值闸同不带值
    expect(leak.detail).not.toContain(SECRET)
  })

  it('proxy-env：经 agent.yaml → wireRegistry → AgyAdapter 构造（生产路径）；坏值注册期即拒；其余家不读该键', () => {
    const yaml = (proxyEnv: string): string => `executors:\n  agy:\n    patches:\n      proxy-env: '${proxyEnv}'\n`
    const wire = (proxyEnv: string): ReturnType<typeof createRegistry> => wireRegistry(createRegistry(), loadAgentConfig(yaml(proxyEnv)), builtinResolver)
    expect(wire('{"HTTPS_PROXY":"http://127.0.0.1:7897"}').resolve('agy')).toBeInstanceOf(AgyAdapter)
    expect(thrownBy(() => wire('{"HOME":"/x"}')).subcause).toBe('agy/env-key-rejected')
    expect(thrownBy(() => wire('{"HTTPS_PROXY":"socks5://127.0.0.1:7897"}')).subcause).toBe('agentconfig/agy-patch-shape')
    expect(thrownBy(() => wire('not json')).subcause).toBe('agentconfig/agy-patch-shape')
    expect(dshModelFromPatches({ 'proxy-env': 'not json' })).toBeUndefined() // dsh 家族专属消费不读该键
    // 其余家对同一 patches 照常构造（generic 层透传不解释：坏 JSON 不波及非 agy 家）
    for (const family of ['claude', 'codex', 'kimi'] as const) {
      expect(builtinResolver(family)?.([family], { 'proxy-env': 'not json' }), family).toHaveProperty('name', family)
    }
  })

  it('dshModelFromPatches：agentconfig re-export 与包 index 同一引用（迁出零行为漂移）；解析口径不变', () => {
    expect(dshModelFromPatchesViaAgentconfig).toBe(dshModelFromPatches)
    expect(dshModelFromPatchesViaIndex).toBe(dshModelFromPatches)
    expect(dshModelFromPatches(undefined)).toBeUndefined()
    expect(dshModelFromPatches({ 'agent-default-model': { config: { provider: 'deepseek', model: 'deepseek-flash' } } })).toBe(
      'deepseek/deepseek-flash',
    )
    expect(thrownBy(() => dshModelFromPatches({ 'agent-default-model': { config: { provider: 'a/b', model: 'm' } } })).subcause).toBe(
      'agentconfig/dsh-model-patch',
    )
  })
})

describe('⑤ ENU-88 值集与选择链', () => {
  it('EXECUTOR_VALUES 含 agy；选择链：未登记直连拒、登记后可解析（选择≠授权）、别名拒', () => {
    expect([...EXECUTOR_VALUES]).toEqual(['dsh', 'claude', 'codex', 'kimi', 'agy'])
    expect(errOf(resolveDispatchTarget(EMPTY_SELECTION_CHAIN, { ticket: 'TASK-140', executor: 'agy' })).subcause).toBe(
      'dispatch/selection-unregistered',
    )
    const chain = okOf(
      registerSelection(EMPTY_SELECTION_CHAIN, {
        ticket: 'TASK-140',
        executor: 'agy',
        source: 'ticket',
        registeredBy: '制作人',
        reason: 'Gemini 异源复核（task-140）',
      }),
    )
    expect(chain.entries.map((e) => e.executor)).toEqual(['agy'])
    expect(okOf(resolveDispatchTarget(chain, { ticket: 'TASK-140', executor: 'agy' }))).toMatchObject({
      executor: 'agy',
      source: 'ticket',
      authorization: 'not-granted-here',
    })
    expect(errOf(resolveDispatchTarget(chain, { ticket: 'TASK-140', executor: 'gemini' })).subcause).toBe('dispatch/executor-unknown')
  })
})
