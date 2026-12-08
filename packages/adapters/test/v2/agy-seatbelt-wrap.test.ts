/**
 * agy-seatbelt-wrap.test.ts —— agy seatbelt 端子端到端：包线后的生命周期零漂移
 * （docs/quality/agy-seatbelt-terminal.md §二 验收 #1/#2/#7/#8/#9）
 *
 * 接缝（本文件唯一 mock）：vi.mock('../../src/seatbelt.ts') 只把 seatbeltArgv 返回数组的 argv[0]
 * （/usr/bin/sandbox-exec）换成直通假件 fake-cli/fake-sandbox-exec.mjs，其余位原样——真实二进制路径
 * 写死、无注入口，测试不另开旁门；真实 sandbox-exec 的用例在 agy-seatbelt.test.ts（零 mock）。
 * 为什么需要：施工/测试会话常自身在 seatbelt 内（嵌套 apply EPERM → exit 71），真实包线的子进程
 * 起不来；本文件证的是「包装后适配器行为不漂移」，不证内核面拦截（PRB-04 口径不变）：
 *   ① 工厂产物（builtinResolver('agy') → read-only 缺省）：spawn argv = [-f profile -- node fake-agy …]，
 *      --model / --print-timeout 900s / --add-dir / -p 在包线后原样到达子进程；profile 拉起时在盘上且
 *      零写根；流尾已清理；终稿归一、resultStats.model、exitCode 不漂移
 *   ② workspace-write 工厂产物：profile 含授权写根（仅此一根）；流尾清理
 *   ③ kill 升级链穿过包装（挂起＋吞 TERM）：无消费方 → kill 路径清理、整组回收、aborted 口径；
 *      有消费方 → 流尾 finally 清理、零终态事件
 *   ④ 失败路径不留孤儿：spawn 失败（包装层 argv[0] 缺席）→ launch reject ＋ profile 已清；
 *      profile 落盘失败（profileDir 不可建）→ launch reject、子进程不起
 *   ⑤ 清理补证（独立核证必改 2）：(a) 进程已退出、流未消费、再 kill() → kill 已落定分支清理；
 *      (b) 消费方 for await … break 提前收流 / 消费中抛错 → 流尾 finally 清理；均以 readdir 断 .seatbelt 空
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as realTimeout } from 'node:timers/promises' // 真实时钟：等子进程拉起（不受假时钟影响）
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { ExecutorAdapter, StreamEvent, TaskBrief } from '@studio-next/contract'
import { AgyAdapter } from '../../src/agy.ts'
import { builtinResolver } from '../../src/agentconfig.ts'
import type { SeatbeltGrant } from '../../src/seatbelt.ts'

const seam = vi.hoisted(() => ({ missingMark: '__fake-sandbox-exec-missing__' }))

vi.mock('../../src/seatbelt.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/seatbelt.ts')>()
  const fakeBin = fileURLToPath(new URL('../fake-cli/fake-sandbox-exec.mjs', import.meta.url))
  return {
    ...actual,
    seatbeltArgv: (profilePath: string, childArgv: readonly string[]) => {
      const real = actual.seatbeltArgv(profilePath, childArgv) // [SEATBELT_BIN, '-f', profilePath, '--', ...child]
      // 子 argv 带缺席标记 → argv[0] 指向不存在的路径（spawn 失败面：真实二进制路径写死，只能从接缝造）
      const bin = childArgv.includes(seam.missingMark) ? join(dirname(fakeBin), 'no-such-sandbox-exec.mjs') : fakeBin
      return [bin, ...real.slice(1)]
    },
  }
})

const fakeAgy = fileURLToPath(new URL('../fake-cli/fake-agy.mjs', import.meta.url))
const MODEL = 'Gemini 4 Neon (High)'
const SUCCESS_JSON = JSON.stringify({
  conversation_id: 'conv-sb-1',
  status: 'SUCCESS',
  response: '包线后终稿。',
  duration_seconds: 1,
  num_turns: 1,
  usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 12 },
})
const TASK_TEXT = 'AGY-SEATBELT-WRAP: 执行演练任务文本（单行）'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function workspace(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-seatbelt-wrap-'))
  dirs.push(d)
  return d
}
function makeBrief(ws: string): TaskBrief {
  const briefPath = join(ws, 'brief.md')
  writeFileSync(briefPath, TASK_TEXT, 'utf8')
  return { ticket: 'AGY-SB', attempt: 1, briefPath, workspace: ws, AGENTS_MD: { channel: 'native', target: join(ws, 'AGENTS.md') } }
}
function makeScenario(ws: string, json: Record<string, unknown>): void {
  writeFileSync(join(ws, 'agy-fake-scenario.json'), `${JSON.stringify(json)}\n`, 'utf8')
}
/** 注册面工厂（省略 grant=read-only 缺省；与 agent.yaml 登记后的 wireRegistry 同一入口） */
function factory(grant?: SeatbeltGrant): Exclude<ReturnType<typeof builtinResolver>, undefined> {
  const f = builtinResolver('agy', grant)
  if (f === undefined) throw new Error('builtinResolver(agy) 应可解析')
  return f
}
/** 注册面按契约只 exposes ExecutorAdapter；exitCode / isCompleted 是 AgyAdapter 实现类公开位——运行时 instanceof 窄化（不靠 as） */
function agy(a: ExecutorAdapter): AgyAdapter {
  if (!(a instanceof AgyAdapter)) throw new Error(`builtinResolver(agy) 应产出 AgyAdapter，实得 ${a.constructor.name}`)
  return a
}
async function run(a: ExecutorAdapter, task: TaskBrief): Promise<{ events: StreamEvent[]; handle: Awaited<ReturnType<ExecutorAdapter['launch']>> }> {
  const h = await a.launch(task)
  const events: StreamEvent[] = []
  for await (const ev of a.stream(h)) events.push(ev)
  return { events, handle: h }
}
interface WrapReport {
  pid: number
  argv: string[]
  profilePath: string
  profileText: string | null
  childPid: number
}
function readWrapReport(ws: string): WrapReport {
  return JSON.parse(readFileSync(join(ws, 'sandbox-exec-fake-report.json'), 'utf8')) as WrapReport
}
async function waitFor(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`等待落盘超时：${path}`)
    await realTimeout(20)
  }
}
async function waitDead(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch (e) {
      if ((e as { code?: unknown }).code === 'ESRCH') return
      throw e
    }
    if (Date.now() > deadline) throw new Error(`pid ${String(pid)} 仍存活（整组回收未落定）`)
    await realTimeout(20)
  }
}
type Handle = Awaited<ReturnType<ExecutorAdapter['launch']>>
/** 等子进程落定（exitCode 由 undefined 变为已记录值）——不消费流、不起第二次 launch */
async function waitExit(a: AgyAdapter, h: Handle, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (a.exitCode(h) === undefined) {
    if (Date.now() > deadline) throw new Error('子进程未落定（exitCode 仍 undefined）')
    await realTimeout(20)
  }
}

describe('① read-only 缺省工厂产物 · 包线后旗标原样到达、流尾清理', () => {
  it('spawn argv = [-f profile -- node fake-agy …旗标]；profile 拉起时在盘上（零写根）；终稿归一与 resultStats 不漂移', async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = agy(factory()([process.execPath, fakeAgy], { model: MODEL, 'print-timeout-sec': 900 }))
    expect(a).toBeInstanceOf(AgyAdapter)
    const { events, handle } = await run(a, makeBrief(ws))
    expect(events).toEqual([
      { type: 'log', text: '包线后终稿。' },
      { type: 'turn_end', completed: true, usage: { input: 10, output: 2, cache_read: 0 } },
    ])
    const child = JSON.parse(readFileSync(join(ws, 'agy-fake-report.json'), 'utf8')) as { argv: string[]; cwd: string }
    expect(realpathSync(child.cwd)).toBe(realpathSync(ws)) // 子进程 cwd 继承 launch cwd（macOS /var → /private/var 取实路径比）
    expect(child.argv).toEqual([
      // 夹具报告不含 node/脚本名两位（fake-agy 头注）；完整子 argv 见下方包装层报告
      '-p',
      expect.stringContaining(TASK_TEXT),
      '--output-format',
      'json',
      '--dangerously-skip-permissions',
      '--model',
      MODEL,
      '--add-dir',
      ws,
      '--print-timeout',
      '900s',
    ])
    const wrap = readWrapReport(ws)
    expect(wrap.argv).toEqual(['-f', wrap.profilePath, '--', process.execPath, fakeAgy, ...child.argv]) // 包装位在前、子 argv 原样在后
    expect(wrap.profilePath.startsWith(`${ws}/.seatbelt/worker-`)).toBe(true)
    expect(wrap.profileText).toContain('(deny file-write*)')
    expect(wrap.profileText).not.toContain('(allow file-write* (subpath') // read-only 缺省：零写根
    // 包线后真落盘的 profile 带本地回环 bind/inbound 两行（agy 起本地监听所需；§四-7）——launch 接线面直证
    expect(wrap.profileText?.split('\n').filter((line) => /^\(allow network-(bind|inbound) /.test(line))).toEqual([
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
    ])
    expect(existsSync(wrap.profilePath)).toBe(false) // 流尾清理
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
    expect(handle.executorSessionId).toBe('conv-sb-1')
    expect(a.isCompleted(handle)).toBe(true)
    expect(a.exitCode(handle)).toBe(0)
    expect(await a.resultStats(handle)).toMatchObject({ turns: 1, model: MODEL })
  })
})

describe('② workspace-write 工厂产物 · profile 含授权写根', () => {
  it('profile 写域白名单恰为授权写根（不多不少）；子进程照常跑完；流尾清理', async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = agy(factory({ tier: 'workspace-write', writeRoots: [ws], authorization: 'agy-seatbelt-wrap 测试授权' })([process.execPath, fakeAgy]))
    const { handle } = await run(a, makeBrief(ws))
    const wrap = readWrapReport(ws)
    expect(wrap.profileText?.split('\n').filter((line) => line.startsWith('(allow file-write*'))).toEqual([
      `(allow file-write* (subpath "${ws}"))`,
    ])
    expect(wrap.profileText).toContain(';; dispatch: AGY-SB/att1')
    expect(a.exitCode(handle)).toBe(0)
    expect(existsSync(wrap.profilePath)).toBe(false)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
  })
})

describe('③ kill 升级链穿过包装', () => {
  it('无消费方：TERM 被包装层与子进程同吞 → 宽限后 KILL 整组回收；aborted 口径；profile 由 kill 路径清理', { timeout: 20_000 }, async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: '', exit: 0, hang: true, ignoreTerm: true })
    const a = agy(factory()([process.execPath, fakeAgy]))
    const h = await a.launch(makeBrief(ws))
    await waitFor(join(ws, 'agy-fake-report.json')) // 子进程已拉起（包装层与子进程两份报告都在盘）
    const wrap = readWrapReport(ws)
    const child = JSON.parse(readFileSync(join(ws, 'agy-fake-report.json'), 'utf8')) as { pid: number }
    expect(existsSync(wrap.profilePath)).toBe(true) // 运行中：profile 在盘上
    const t0 = Date.now()
    await a.kill(h, 150)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140) // 宽限走满才升级到 KILL
    await Promise.all([waitDead(wrap.pid), waitDead(child.pid)])
    expect(existsSync(wrap.profilePath)).toBe(false)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
    const events: StreamEvent[] = []
    for await (const ev of a.stream(h)) events.push(ev) // killed → 无终态事件
    expect(events).toEqual([])
    expect(a.isCompleted(h)).toBe(false)
    expect(a.exitCode(h)).toBeNull()
    expect(await a.kill(h, 150)).toBeUndefined() // 幂等
  })

  it('有消费方：挂起进程被 kill → 流零终态、finally 清理 profile', { timeout: 20_000 }, async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: '', exit: 0, hang: true })
    const a = agy(factory()([process.execPath, fakeAgy]))
    const h = await a.launch(makeBrief(ws))
    const events: StreamEvent[] = []
    const consuming = (async () => {
      for await (const ev of a.stream(h)) events.push(ev)
    })()
    await waitFor(join(ws, 'sandbox-exec-fake-report.json'))
    const wrap = readWrapReport(ws)
    expect(existsSync(wrap.profilePath)).toBe(true)
    await a.kill(h, 150)
    await consuming
    expect(events).toEqual([])
    expect(existsSync(wrap.profilePath)).toBe(false)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
  })
})

describe('④ 失败路径不留孤儿 profile', () => {
  it('spawn 失败（包装层 argv[0] 缺席）：launch reject、profile 已清、子进程不起', async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = factory()([seam.missingMark])
    await expect(a.launch(makeBrief(ws))).rejects.toThrow(/ENOENT|未取得 pid/)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([]) // 落过盘的 profile 已清
    expect(existsSync(join(ws, 'agy-fake-report.json'))).toBe(false)
  })

  it('profile 落盘失败（plan.profileDir 不可建）：launch reject、子进程不起', async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const blocker = join(ws, 'blocker')
    writeFileSync(blocker, 'x', 'utf8') // 普通文件当父目录 → mkdir 拒
    const a = factory({ profileDir: join(blocker, '.seatbelt') })([process.execPath, fakeAgy])
    await expect(a.launch(makeBrief(ws))).rejects.toThrow(/ENOTDIR|EEXIST/)
    expect(existsSync(join(ws, 'sandbox-exec-fake-report.json'))).toBe(false)
    expect(existsSync(join(ws, 'agy-fake-report.json'))).toBe(false)
  })
})

describe('⑤ 清理补证 · 已退出未消费再 kill / 消费方提前收流与异常路径', () => {
  it('(a) 进程已退出、流未消费、再 kill()：kill 是唯一清理点——profile 已删；已落定不重复杀（退出码留档不变、幂等）', { timeout: 20_000 }, async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = agy(factory()([process.execPath, fakeAgy]))
    const h = await a.launch(makeBrief(ws))
    await waitFor(join(ws, 'sandbox-exec-fake-report.json'))
    const wrap = readWrapReport(ws)
    await waitExit(a, h) // 自然退出落定；stream() 从未被调用
    expect(a.exitCode(h)).toBe(0)
    expect(existsSync(wrap.profilePath)).toBe(true) // 退出本身不清理——流未消费，无流尾
    await a.kill(h, 150)
    expect(existsSync(wrap.profilePath)).toBe(false)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
    expect(a.exitCode(h)).toBe(0) // 已落定分支：不标 killed、不发信号——退出码留档照旧
    await expect(a.kill(h, 150)).resolves.toBeUndefined() // 幂等
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
  })

  it('(b1) 消费方 for await … break 提前收流：generator.return 触发流尾 finally——profile 已删', { timeout: 20_000 }, async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = factory()([process.execPath, fakeAgy])
    const h = await a.launch(makeBrief(ws))
    await waitFor(join(ws, 'sandbox-exec-fake-report.json'))
    const wrap = readWrapReport(ws)
    expect(existsSync(wrap.profilePath)).toBe(true)
    const taken: StreamEvent[] = []
    for await (const ev of a.stream(h)) {
      taken.push(ev)
      break // 首事件即收流：终态事件未取完，生成器在 yield 处被 return
    }
    expect(taken).toEqual([{ type: 'log', text: '包线后终稿。' }])
    expect(existsSync(wrap.profilePath)).toBe(false)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
  })

  it('(b2) 消费中抛错：异常穿出生成器同样走流尾 finally——profile 已删、异常不吞', { timeout: 20_000 }, async () => {
    const ws = workspace()
    makeScenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = factory()([process.execPath, fakeAgy])
    const h = await a.launch(makeBrief(ws))
    await waitFor(join(ws, 'sandbox-exec-fake-report.json'))
    const wrap = readWrapReport(ws)
    expect(existsSync(wrap.profilePath)).toBe(true)
    const consuming = (async () => {
      for await (const _ev of a.stream(h)) throw new Error('消费方异常')
    })()
    await expect(consuming).rejects.toThrow('消费方异常')
    expect(existsSync(wrap.profilePath)).toBe(false)
    expect(readdirSync(join(ws, '.seatbelt'))).toEqual([])
  })
})
