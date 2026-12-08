/**
 * agy-seatbelt.test.ts —— agy seatbelt 端子验收（零 mock；docs/quality/agy-seatbelt-terminal.md §二）
 *   ① 纯构造 agySeatbeltInvocation：argv[0]=/usr/bin/sandbox-exec、`-f <profile> --` 后子 argv 原样
 *      （--model / --print-timeout 30s 位于包装位之后）、profile 落 <ws>/.seatbelt/（profileDir 可覆盖）、
 *      标签行 `;; dispatch: <ticket>/att<attempt>`；除 agy 固定带的本地回环 bind/inbound 两行
 *      （＋段注）外与 kimi 端子渲染逐字节同文；清理幂等
 *   ①′ allowLocalBind（docs/quality/agy-seatbelt-terminal.md §四-7）：agy profile 恰含 bind / inbound
 *      两行（端子钉死，read-only 档同样带）、kimi 同 plan 不含——agy 起本地回环监听所需
 *   ② profile 文本：写域=plan.writeRoots（read-only 零写根行）、rpcEndpoints / outboundTcp 透传
 *      （回环归一 localhost:<port>；通配星号 → 裸放行行；缺省仅回环 RPC、无远程出口）；
 *      非回环 host 渲染期拒收且不留盘；rpcEndpoints 与渲染器缺省可分辨（非缺省端点无 13800 行、
 *      空数组零回环行——透传被删即红）
 *   ③ 注册面：workspace-write 可解析（工厂产物 AgyAdapter）、wireRegistry 可注册；非法档 / 未授权
 *      放宽 / read-only 带根 / 相对根仍由 seatbelt.ts resolveSeatbeltGrant 守门；claude/codex 照拒
 *   ④ detect 顺序：plan 在场**先**探 seatbelt 后端——后端不可用即 gaps 明报、不起 CLI 探测；
 *      两参构造（无 plan）不探测（dsh 判例：直接构造不属注册面）
 *   ⑤ 真实 sandbox-exec（环境自适应，不 skip / todo / only / retry）：宿主 → 域内写放行、域外写拒绝、
 *      假 agy 在 read-only 包线下跑完且报告写不进；嵌套会话（exit 71）→ 子进程起不来，适配器如实
 *      呈报「退出码 71＋sandbox_apply」、profile 照清——内核面拦截在嵌套环境**未证**（文档 §四）
 *
 * 包线后的生命周期（旗标透传 / kill / 失败清理）在 agy-seatbelt-wrap.test.ts（唯一 mock：argv[0] 换
 * 直通假件）。本文件不起包线假件，真实二进制路径写死、无注入口。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import type { ClassifiedError, StreamEvent, TaskBrief } from '@studio-next/contract'
import { AgyAdapter } from '../../src/agy.ts'
import { agySeatbeltInvocation, removeAgySeatbeltProfile } from '../../src/agy-seatbelt.ts'
import { builtinResolver, loadAgentConfig, wireRegistry } from '../../src/agentconfig.ts'
import { detectSeatbeltBackend } from '../../src/dsh/basics.ts'
import { kimiSeatbeltInvocation } from '../../src/kimi.ts'
import { createRegistry } from '../../src/registry.ts'
import {
  DEFAULT_SEATBELT_PLAN,
  SEATBELT_BIN,
  resolveSeatbeltGrant,
  type SeatbeltEndpoint,
  type SeatbeltGrant,
  type SeatbeltPlan,
} from '../../src/seatbelt.ts'

const fakeAgy = fileURLToPath(new URL('../fake-cli/fake-agy.mjs', import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function workspace(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-seatbelt-'))
  dirs.push(d)
  return d
}
const AUTH = 'agy-seatbelt 测试授权（who/何单/何策略）'
const SUCCESS_JSON = JSON.stringify({
  conversation_id: 'conv-sb-1',
  status: 'SUCCESS',
  response: '包线后终稿。',
  duration_seconds: 1,
  num_turns: 1,
  usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 12 },
})
function grantFor(writeRoots: readonly string[], extra: Partial<SeatbeltGrant> = {}): SeatbeltGrant {
  return { tier: 'workspace-write', writeRoots, authorization: AUTH, ...extra }
}
function widened(writeRoots: readonly string[], extra: Partial<SeatbeltGrant> = {}): SeatbeltPlan {
  return resolveSeatbeltGrant(grantFor(writeRoots, extra))
}
/** 写域白名单行（逐根一条；顺序=授权序） */
function writeAllowLines(text: string): string[] {
  return text.split('\n').filter((line) => line.startsWith('(allow file-write*'))
}
function outboundLines(text: string): string[] {
  return text.split('\n').filter((line) => line.startsWith('(allow network-outbound'))
}
const LOCAL_BIND = '(allow network-bind (local ip "localhost:*"))'
const LOCAL_INBOUND = '(allow network-inbound (local ip "localhost:*"))'
function localBindLines(text: string): string[] {
  return text.split('\n').filter((line) => /^\(allow network-(bind|inbound) /.test(line))
}
function subcauseOf(fn: () => unknown): string {
  try {
    fn()
  } catch (e) {
    return (e as ClassifiedError).subcause
  }
  throw new Error('期望抛 CONFIG_INVALID——未抛即放行路径存在')
}

describe('① 纯构造 · argv 包装位与 profile 落盘', () => {
  it('workspace-write：argv = [/usr/bin/sandbox-exec, -f, profile, --, …子 argv 原样]；profile 落 <ws>/.seatbelt/，标签行随单', () => {
    const ws = workspace()
    const child = ['agy', '-p', 'x', '--output-format', 'json', '--dangerously-skip-permissions', '--model', 'Gemini 4 Neon (High)', '--print-timeout', '30s']
    const inv = agySeatbeltInvocation(widened([ws]), child, ws, 'AGY-SB-1', 2)
    expect(SEATBELT_BIN).toBe('/usr/bin/sandbox-exec') // 路径写死（防 PATH 劫持），无注入口
    expect(inv.argv).toEqual([SEATBELT_BIN, '-f', inv.profilePath, '--', ...child])
    expect(inv.argv.slice(4)).toEqual(child) // 旗标在包装位之后原样到达（--model / --print-timeout 30s）
    expect(inv.profilePath.startsWith(`${ws}/.seatbelt/worker-`)).toBe(true)
    expect(inv.profilePath.endsWith('.sbpl')).toBe(true)
    expect(readFileSync(inv.profilePath, 'utf8')).toBe(inv.profileText) // 落盘全文=返回文本（证据随单走）
    expect(inv.profileText.split('\n')).toContain(';; dispatch: AGY-SB-1/att2')
  })

  it('照 kimi：同 plan/同单 → 除 agy 独有的 bind/inbound 两行（＋段注）外 profile 逐字节同文；包装 argv 同形（不新造机制）', () => {
    const ws = workspace()
    const plan = widened([ws], { rpcEndpoints: [{ host: '127.0.0.1', port: 13800 }], outboundTcp: [{ host: '*', port: 443 }] })
    const child = ['agy', '-p', 'x']
    const agy = agySeatbeltInvocation(plan, child, ws, 'T-1', 1)
    const kimi = kimiSeatbeltInvocation(plan, child, ws, 'T-1', 1)
    // 唯一差异＝网域收口段末的两行（＋一条 ;; 段注）：agy 含、kimi 不含
    expect(localBindLines(agy.profileText)).toEqual([LOCAL_BIND, LOCAL_INBOUND])
    expect(localBindLines(kimi.profileText)).toEqual([])
    const lines = agy.profileText.split('\n')
    expect(lines.slice(0, -1).slice(-3)).toEqual([expect.stringMatching(/^;; —— 本地回环 bind\/inbound/), LOCAL_BIND, LOCAL_INBOUND])
    expect([...lines.slice(0, -4), ''].join('\n')).toBe(kimi.profileText) // 剥掉追加段即 kimi 全文
    expect(agy.profileText.indexOf(LOCAL_BIND)).toBeGreaterThan(agy.profileText.indexOf('(deny network*)'))
    // argv 仅 profile 文件名（每 attempt 随机唯一）不同：包装位与子 argv 逐位同形
    expect([...agy.argv.slice(0, 2), ...agy.argv.slice(3)]).toEqual([...kimi.argv.slice(0, 2), ...kimi.argv.slice(3)])
    expect(agy.argv[2]).not.toBe(kimi.argv[2])
  })

  it('allowLocalBind 端子内钉死：read-only 档（缺省 plan）同样恰两行，位于 (deny network*) 之后', () => {
    const ws = workspace()
    const readOnly = agySeatbeltInvocation(DEFAULT_SEATBELT_PLAN, ['agy'], ws, 'T', 1).profileText
    expect(localBindLines(readOnly)).toEqual([LOCAL_BIND, LOCAL_INBOUND])
    expect(readOnly.indexOf(LOCAL_BIND)).toBeGreaterThan(readOnly.indexOf('(deny network*)'))
    expect(readOnly.indexOf(LOCAL_INBOUND)).toBeGreaterThan(readOnly.indexOf(LOCAL_BIND))
  })

  it('plan.profileDir 覆盖落盘目录；workspace/.seatbelt 不建', () => {
    const ws = workspace()
    const evidence = workspace()
    const inv = agySeatbeltInvocation(widened([ws], { profileDir: evidence }), ['agy'], ws, 'T', 1)
    expect(inv.profilePath.startsWith(`${evidence}/worker-`)).toBe(true)
    expect(existsSync(inv.profilePath)).toBe(true)
    expect(existsSync(join(ws, '.seatbelt'))).toBe(false)
  })

  it('removeAgySeatbeltProfile：删文件、状态回 undefined、重复调用幂等、文件缺席不抛', () => {
    const ws = workspace()
    const inv = agySeatbeltInvocation(widened([ws]), ['agy'], ws, 'T', 1)
    const state: { profilePath: string | undefined } = { profilePath: inv.profilePath }
    removeAgySeatbeltProfile(state)
    expect(state.profilePath).toBeUndefined()
    expect(existsSync(inv.profilePath)).toBe(false)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
    expect(() => removeAgySeatbeltProfile(state)).not.toThrow()
    expect(() => removeAgySeatbeltProfile({ profilePath: join(ws, 'no-such.sbpl') })).not.toThrow()
  })
})

describe('② profile 文本 · 写域 / 网域全来自 plan', () => {
  it('写域=plan.writeRoots（逐根 subpath 行，不多不少）；read-only 零写根行；缺省网域=仅回环 RPC、无远程出口', () => {
    const ws = workspace()
    const extra = workspace()
    const text = agySeatbeltInvocation(widened([ws, extra]), ['agy'], ws, 'T', 1).profileText
    expect(writeAllowLines(text)).toEqual([`(allow file-write* (subpath "${ws}"))`, `(allow file-write* (subpath "${extra}"))`])
    expect(text).toContain('(deny file-write*)')
    expect(text).toContain('(deny network*)')
    const readOnly = agySeatbeltInvocation(DEFAULT_SEATBELT_PLAN, ['agy'], ws, 'T', 1).profileText
    expect(writeAllowLines(readOnly)).toEqual([])
    expect(outboundLines(readOnly)).toEqual(['(allow network-outbound (remote tcp "localhost:13800"))'])
  })

  it('rpcEndpoints / outboundTcp 透传：回环归一 localhost:<port>、通配星号 → 裸放行行', () => {
    const ws = workspace()
    const rpc: readonly SeatbeltEndpoint[] = [{ host: '127.0.0.1', port: 13800 }]
    const text = agySeatbeltInvocation(widened([ws], { rpcEndpoints: rpc, outboundTcp: [{ host: '*', port: 443 }] }), ['agy'], ws, 'T', 1).profileText
    expect(outboundLines(text)).toEqual([
      '(allow network-outbound (remote tcp "localhost:13800"))',
      expect.stringMatching(/^\(allow network-outbound\) ;; /), // 通配出口=裸放行（宽档由派发方显式点名自担）
    ])
    const loopOnly = agySeatbeltInvocation(widened([ws], { outboundTcp: [{ host: '127.0.0.1', port: 7890 }] }), ['agy'], ws, 'T', 1).profileText
    expect(outboundLines(loopOnly)).toEqual([
      '(allow network-outbound (remote tcp "localhost:13800"))',
      '(allow network-outbound (remote tcp "localhost:7890"))',
    ])
  })

  it('rpcEndpoints 透传可分辨：非缺省端点 → 仅该回环行、缺省 13800 不出现；空数组 → 零回环行（透传被删即红）', () => {
    const ws = workspace()
    // 与渲染器缺省 DSH_HOST_RPC_DEFAULT（127.0.0.1:13800）不同值——透传与缺省可分
    const nonDefault = agySeatbeltInvocation(widened([ws], { rpcEndpoints: [{ host: '127.0.0.1', port: 7891 }] }), ['agy'], ws, 'T', 1).profileText
    expect(outboundLines(nonDefault)).toEqual(['(allow network-outbound (remote tcp "localhost:7891"))'])
    expect(nonDefault).not.toContain('13800')
    // 空数组≠缺省（不回落渲染器缺省）：禁回环 RPC；网域收口行仍在
    const noRpc = agySeatbeltInvocation(widened([ws], { rpcEndpoints: [] }), ['agy'], ws, 'T', 1).profileText
    expect(outboundLines(noRpc)).toEqual([])
    expect(noRpc).toContain('(deny network*)')
  })

  it('非回环 host 字面量：渲染期拒收（fail-closed，绝不静默放宽成 *），不留半截 profile', () => {
    const ws = workspace()
    const plan = widened([ws], { outboundTcp: [{ host: 'example.com', port: 443 }] })
    expect(() => agySeatbeltInvocation(plan, ['agy'], ws, 'T', 1)).toThrow(/host 仅接受回环/)
    expect(existsSync(join(ws, '.seatbelt'))).toBe(false) // 拒收发生在落盘之前
  })
})

describe('③ 注册面 · workspace-write 可解析可注册，守门不变', () => {
  it('builtinResolver(agy, grant) → 工厂产物 AgyAdapter；agent.yaml 登记 + wireRegistry 可注册（default 不被夺）', () => {
    const ws = workspace()
    const grant = grantFor([ws])
    const factory = builtinResolver('agy', grant)
    expect(factory).toBeTypeOf('function')
    expect(factory?.(['agy'], undefined)).toBeInstanceOf(AgyAdapter)
    expect(builtinResolver('agy')?.(['agy'], undefined)).toBeInstanceOf(AgyAdapter) // read-only 缺省照过
    const config = loadAgentConfig(['executors:', '  dsh: { default: true }', '  agy: {}', ''].join('\n'))
    const registry = wireRegistry(createRegistry(), config, (name) => builtinResolver(name, grant))
    expect(registry.list().map((e) => [e.name, e.default])).toEqual([
      ['dsh', true],
      ['agy', false],
    ])
    expect(registry.resolve('agy')).toBeInstanceOf(AgyAdapter)
  })

  it('非法档 / 未授权放宽 / read-only 带根 / 相对根：解析期拒收（守门唯一=resolveSeatbeltGrant，端子不另判也不放行）', () => {
    const ws = workspace()
    const cases: [SeatbeltGrant, string][] = [
      [{ tier: 'off' } as unknown as SeatbeltGrant, 'seatbelt/tier-invalid'],
      [{ tier: 'workspace-write', authorization: AUTH }, 'seatbelt/widening-without-roots'],
      [{ tier: 'workspace-write', writeRoots: [ws] }, 'seatbelt/widening-unauthorized'],
      [{ writeRoots: [ws] }, 'seatbelt/read-only-write-roots'],
      [{ tier: 'workspace-write', writeRoots: ['relative/root'], authorization: AUTH }, 'seatbelt/write-root-invalid'],
    ]
    for (const [grant, subcause] of cases) {
      expect(subcauseOf(() => builtinResolver('agy', grant)?.(['agy'], undefined)), JSON.stringify(grant)).toBe(subcause)
    }
  })

  it('claude/codex 无端子：同一 grant 照拒 seatbelt-unenforceable；kimi 与 agy 同款可解析', () => {
    const grant = grantFor([workspace()])
    for (const name of ['claude', 'codex']) {
      expect(subcauseOf(() => builtinResolver(name, grant)?.([name], undefined))).toBe('agentconfig/seatbelt-unenforceable')
    }
    expect(builtinResolver('kimi', grant)).toBeTypeOf('function')
    expect(builtinResolver('agy', grant)).toBeTypeOf('function')
  })
})

describe('④ detect 顺序 · plan 在场先探 seatbelt 后端', () => {
  const probe = detectSeatbeltBackend()
  it(
    probe.ok ? '宿主：后端可用 → 照常探 CLI 版本' : '嵌套会话：后端不可用 → gaps 明报 seatbelt-nested-sandbox、不起 CLI 探测',
    async () => {
      const missing = ['agy-definitely-not-installed-xyz']
      const bare = await new AgyAdapter(missing).detect()
      expect(bare).toMatchObject({ name: 'agy', ok: false, gaps: ['agy-not-installed'] }) // 两参构造：不探测
      const withPlan = await new AgyAdapter(missing, {}, DEFAULT_SEATBELT_PLAN).detect()
      const scenario = join(workspace(), 'agy-fake-scenario.json') // detect 不设 cwd：剧本走旗标（repo 目录不落产物）
      writeFileSync(scenario, JSON.stringify({ version: '1.5.18' }), 'utf8')
      const viaFake = await new AgyAdapter([process.execPath, fakeAgy, '--fake-agy-scenario', scenario], {}, DEFAULT_SEATBELT_PLAN).detect()
      if (probe.ok) {
        expect(withPlan).toEqual(bare)
        expect(viaFake).toMatchObject({ name: 'agy', ok: true, version: '1.5.18', gaps: [] })
      } else {
        expect(withPlan).toEqual({ name: 'agy', version: '', ok: false, gaps: probe.gaps })
        expect(withPlan.gaps).toEqual(['seatbelt-nested-sandbox'])
        expect(viaFake).toEqual(withPlan) // CLI 本可达标——没被探测即先报 seatbelt（圈不住就不派）
      }
    },
  )
})

describe('⑤ 真实 sandbox-exec（零 mock）· 环境自适应', () => {
  const probe = detectSeatbeltBackend()
  it('profile 语义直证：域内写 / 域外写——宿主放行域内拒域外；嵌套会话 apply 被拒 exit 71（如实记未证）', () => {
    // 写根取实路径：macOS tmpdir 为 /var/folders/… → /private/var/…，sandbox 按内核解析路径匹配 subpath——
    // 未 realpath 的根会让域内写也被拒（status 1）；域外根同理，保证「域外不落盘」比的是同一真实路径面
    const ws = realpathSync(workspace())
    const outside = realpathSync(workspace())
    const plan = widened([ws])
    expect(plan.writeRoots.map((root) => realpathSync(root))).toEqual(plan.writeRoots) // 写根已是真实路径（两种环境都可证）
    const run = (target: string): { status: number | null; target: string } => {
      const inv = agySeatbeltInvocation(plan, ['/bin/sh', '-c', 'printf ok > "$1"', 'sh', target], ws, 'T', 1)
      return { status: spawnSync(inv.argv[0] ?? '', inv.argv.slice(1)).status, target }
    }
    const inDomain = run(join(ws, 'in.txt'))
    const outOfDomain = run(join(outside, 'out.txt'))
    expect(existsSync(outOfDomain.target)).toBe(false) // 两种环境都成立：域外写从未落盘
    if (probe.ok) {
      expect(inDomain.status).toBe(0)
      expect(readFileSync(inDomain.target, 'utf8')).toBe('ok')
      expect([0, null]).not.toContain(outOfDomain.status)
    } else {
      expect(inDomain.status).toBe(71)
      expect(outOfDomain.status).toBe(71)
      expect(existsSync(inDomain.target)).toBe(false)
    }
  })

  it('适配器包线 launch（read-only 缺省 plan）：嵌套会话 → 退出码 71 面如实呈报、profile 照清；宿主 → 假 agy 跑完但报告写不进', { timeout: 30_000 }, async () => {
    const ws = workspace()
    writeFileSync(join(ws, 'agy-fake-scenario.json'), `${JSON.stringify({ stdout: SUCCESS_JSON, exit: 0 })}\n`, 'utf8')
    const briefPath = join(ws, 'brief.md')
    writeFileSync(briefPath, 'AGY-SEATBELT: 执行演练任务文本（单行）', 'utf8')
    const brief: TaskBrief = { ticket: 'AGY-SB', attempt: 1, briefPath, workspace: ws, AGENTS_MD: { channel: 'native', target: join(ws, 'AGENTS.md') } }
    const a = new AgyAdapter([process.execPath, fakeAgy], {}, DEFAULT_SEATBELT_PLAN)
    const h = await a.launch(brief)
    const profileDir = join(ws, '.seatbelt')
    expect(readdirSync(profileDir).filter((f) => f.endsWith('.sbpl')).length).toBe(1) // 流收尾前 profile 在盘
    const events: StreamEvent[] = []
    for await (const ev of a.stream(h)) events.push(ev)
    expect(readdirSync(profileDir)).toEqual([]) // 流尾清理
    expect(existsSync(join(ws, 'agy-fake-report.json'))).toBe(false) // read-only：报告是域外写（两种环境都写不进）
    if (probe.ok) {
      expect(events[0]).toMatchObject({ type: 'log', text: '包线后终稿。' })
      expect(a.exitCode(h)).toBe(0)
    } else {
      const turnEnd = events.at(-1)
      expect(events).toHaveLength(2) // 退出码面：log（证据行）＋turn_end(completed=false)
      expect(turnEnd).toMatchObject({ type: 'turn_end', completed: false })
      expect((turnEnd as { error?: string }).error).toContain('进程退出码 71')
      expect((turnEnd as { error?: string }).error).toContain('sandbox_apply: Operation not permitted')
      expect(a.exitCode(h)).toBe(71)
    }
  })
})
