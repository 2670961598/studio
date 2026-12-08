/** task-100：tierExecutors 跨家族档位映射 + 配置校验；缺省/未注册回退零漂移。task-147：值集改引契约。
 * LOCAL-1162：serve → engine 接线（buildServeEngineConfig 此前从未注入 tierExecutors → 运行时恒 undefined，
 * configuredExecutor 分支永不命中；本组补上装配面断言）。 */
import { describe, expect, it } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import { EXECUTOR_VALUES } from '@studio-next/contract/records'
import { createFakeAdapter } from '../../../src/engine/fakes.ts'
import { modelTierDispatchFace } from '../../../src/engine/tier/model-tier.ts'
import { parseDaemonConfig } from '../../../src/assembly/serve/config.ts'
import { buildServeEngineConfig } from '../../../src/assembly/serve/engine-config.ts'

const BASE = ['db: /tmp/x/var/ledger.sqlite', 'platform: localfile', 'company: demo', 'rootDir: /tmp/x/var', 'jobs: false'].join('\n')
function registry(): ReturnType<typeof createRegistry> {
  const r = createRegistry()
  r.register(createFakeAdapter({ name: 'dsh' }), { default: true })
  r.register(createFakeAdapter({ name: 'kimi' }))
  return r
}

describe('task-100 tierExecutors', () => {
  it('配置 high:kimi → 档位面选 kimi 且 note 标配置；mid 未配回退 dsh 家族', () => {
    const r = registry()
    const fallback = r.resolve('dsh')
    const high = modelTierDispatchFace(r, 'high', fallback, 'kimi')
    expect(high.adapter.name).toBe('kimi')
    expect(high.noteAnchor).toContain('tier=high@kimi')
    expect(high.noteAnchor).toContain('tierExecutors 配置')
    const mid = modelTierDispatchFace(r, 'mid', fallback)
    expect(mid.adapter.name).toBe('dsh')
    expect(mid.noteAnchor).toContain('tier=mid@dsh')
  })

  it('配置未注册执行器/缺失 → 回退现逻辑（零漂移）', () => {
    const r = registry()
    const fallback = r.resolve('dsh')
    const missing = modelTierDispatchFace(r, 'high', fallback, 'claude')
    expect(missing.adapter.name).toBe('dsh')
    expect(missing.noteAnchor).toContain('tier=high@dsh')
    expect(modelTierDispatchFace(r, 'high', fallback, 'dsh-judge').adapter.name).toBe('dsh')
  })

  it('daemon.yaml tierExecutors 解析：合法 JSON/非法 executor/非法档位拒启', () => {
    const cfg = parseDaemonConfig(`${BASE}\ntierExecutors: '{"high":"kimi","mid":"dsh","low":"dsh"}'`)
    expect(cfg.tierExecutors).toEqual({ high: 'kimi', mid: 'dsh', low: 'dsh' })
    expect(() => parseDaemonConfig(`${BASE}\ntierExecutors: '{"high":"nope"}'`)).toThrow(/ENU-88/)
    expect(() => parseDaemonConfig(`${BASE}\ntierExecutors: '{"ultra":"kimi"}'`)).toThrow(/high\|mid\|low/)
    expect(() => parseDaemonConfig(`${BASE}\ntierExecutors: 'not-json'`)).toThrow(/JSON/)
  })

  it('task-147 ENU-88 值集以契约为唯一源（含 agy）：每个合法值可解析；非法值/大小写变体拒启', () => {
    // 合法面不手写枚举：契约 EXECUTOR_VALUES 逐个过（agy 登记不启用——可解析≠已注册，派工仍看 agent.yaml）
    for (const name of EXECUTOR_VALUES) {
      const quoted = JSON.stringify({ high: name })
      expect(parseDaemonConfig(`${BASE}\ntierExecutors: '${quoted}'`).tierExecutors).toEqual({ high: name })
    }
    for (const bad of ['nope', 'gemini', 'AGY', 'Kimi', 'kimi-code', '']) {
      const quoted = JSON.stringify({ high: bad })
      expect(() => parseDaemonConfig(`${BASE}\ntierExecutors: '${quoted}'`), `tierExecutors high=${bad}`).toThrow(/ENU-88/)
    }
  })
})

/** buildServeEngineConfig 最小入参（零 IO——档位映射投影只读 config） */
function engineConfigOf(config: ReturnType<typeof parseDaemonConfig>) {
  return buildServeEngineConfig({
    config,
    snapshot: {
      slug: 'demo',
      name: 'Demo',
      level: 2,
      charter: 'charter.md',
      platform: { platform: 'localfile' },
      departments: [{ name: '工程部', path: 'departments/工程部', parent: null, leader: 'AGENT-1', level: 2, lanes: ['core'], functions: ['交付'], relations: [] }],
      people: [{ id: 'AGENT-1', name: '示例工程师', login: 'agent-1', level: 2, dept: 'departments/工程部' }],
      jobs: [],
    },
    aiwsRoot: '/tmp/aiws',
    dataChangeRoutes: undefined,
    modelRoles: undefined,
    modelTierTickets: undefined,
    acceptance: [],
    typeFlows: undefined,
    evidenceExportGuard: (text) => text,
  })
}

describe('LOCAL-1162 serve → engine 接线：daemon.yaml tierExecutors 真正注入 EngineConfig', () => {
  it('配了即透传：{mid:agy} → engineConfig.tierExecutors.mid===agy（同一对象，非拷贝漂移）', () => {
    const cfg = parseDaemonConfig(`${BASE}\ntierExecutors: '{"mid":"agy"}'`)
    const engineConfig = engineConfigOf(cfg)
    expect(engineConfig.tierExecutors?.mid).toBe('agy')
    expect(engineConfig.tierExecutors).toBe(cfg.tierExecutors)
  })

  it('缺省不配 → 返回对象无 tierExecutors 键（undefined，引擎回退 <family>-<tier>，零漂移）', () => {
    const engineConfig = engineConfigOf(parseDaemonConfig(BASE))
    expect('tierExecutors' in engineConfig).toBe(false)
    expect(engineConfig.tierExecutors).toBeUndefined()
  })

  it('生产形态 {high:dsh,mid:agy,low:dsh}：mid 档经注入值命中 agy；未配档仍走 dsh 家族回退', () => {
    const r = createRegistry()
    r.register(createFakeAdapter({ name: 'dsh' }), { default: true })
    r.register(createFakeAdapter({ name: 'agy' }))
    const fallback = r.resolve('dsh')
    const engineConfig = engineConfigOf(parseDaemonConfig(`${BASE}\ntierExecutors: '{"high":"dsh","mid":"agy","low":"dsh"}'`))
    // 与 execute.ts:179 / quota-gate.ts:327 同一调用形状：第 4 参取自 rt.config.tierExecutors?.[tier]
    const mid = modelTierDispatchFace(r, 'mid', fallback, engineConfig.tierExecutors?.mid)
    expect(mid.adapter.name).toBe('agy')
    expect(mid.noteAnchor).toContain('tier=mid@agy')
    expect(mid.noteAnchor).toContain('tierExecutors 配置')
    const high = modelTierDispatchFace(r, 'high', fallback, engineConfig.tierExecutors?.high)
    expect(high.adapter.name).toBe('dsh')
    expect(high.noteAnchor).toContain('tier=high@dsh')
    // 对照：接线缺失（第 4 参 undefined）时 mid 落 dsh——即修复前的生产症状
    expect(modelTierDispatchFace(r, 'mid', fallback).adapter.name).toBe('dsh')
  })
})
