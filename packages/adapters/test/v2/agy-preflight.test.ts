/**
 * agy-preflight.test.ts —— agy P0-2 preflight/负测 N1–N12（fake 先行）
 *
 * 依据：docs/quality/agy-full-capability-plan.md §三 P0-2 ＋ §四 N1–N12 表（A4 的 fake 切片）；
 *   证据矩阵 docs/quality/agy-preflight-negtest-2026-12-08.md。
 *
 * 口径：全部用 fake CLI（fake-cli/fake-agy.mjs 场景文件驱动）＋真实 /usr/bin/sandbox-exec
 * （**零 mock**——环境自适应，不 skip / todo / only / retry）；零网络、零真机、不起真 agy。
 * fake 证据＝「适配器对某现象的处置」的结构回放，**不是**真 CLI 的行为证据：需真 agy/真代理/
 * 宿主内核的一次性项在那份矩阵逐项标「未执行」，不在此伪造。
 *   N1  detect：--version 形状表（达标/低于地板/不可解析）、非零退出、挂死 5s、未安装
 *   N2  read-only 包装：profile 零写根行；内核面写 workspace 被拒（宿主/嵌套各自读数）；ERROR 终稿不记完成
 *   N3  workspace-write：写根＝授权根且不覆盖 HOME；域内放行、越界（HOME 替身——不写真 HOME）被拒
 *   N4  网域×代理：回环代理进 rpcEndpoints＝仅该回环口放行；远程 host 渲染期拒收 → CLI network 面；通配＝裸放行
 *   N5  kill 中途 graceMs=2000：吞 TERM 的父＋孙整组回收、无终态、零账、不记完成
 *   N6  print-timeout 60s：watchdog（P+75s）不抢杀；残稿 partial=true、usage 不落键、turns=1
 *   N7  续跑：task.resume ⇒ launch 先于一切 IO 抛，零 spawn / 报告 / profile
 *   N8  鉴权过期 / 代理缺席：AUTH 面、turns=0，P+75s 内落定（auth 面不被 watchdog 遮蔽）
 *   N9  嵌套沙箱：宿主＝read-only 包线下起进程 / 读场景 / 收终态照常且 workspace 写仍被拒；
 *       嵌套会话＝detect 明报 seatbelt gap；包线面退出码 71 如实呈报、不记完成、profile 照清
 *   N10 活性：agy 无会话 mtime 探测、终局前零流事件（判据读数）；适配器自身无活性杀
 *   N11 credentials：STUDIO_TOOLS_WKEY 透传；枚举外键 spawn 前拒、无报告 / 无 profile、值不打印
 *   N12 --add-dir 与 cwd 同目录：恰一条且同一真实路径
 *   附：--print-timeout 单位错误（夹具自证＋适配器回放）、stream 二次消费（在途）、异常终止（信号自杀）
 * 边界：<600 行阈内自查（scripts/guards/boundary-rules.mjs）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as realTimeout } from 'node:timers/promises' // 不受 vi.useFakeTimers 影响
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { ExecutorAdapter, Handle, StreamEvent, TaskBrief } from '@studio-next/contract'
import { probeExecutorActivity } from '../../src/activity.ts'
import { AgyAdapter, type AgyAdapterOptions } from '../../src/agy.ts'
import { agySeatbeltInvocation } from '../../src/agy-seatbelt.ts'
import { detectSeatbeltBackend } from '../../src/dsh/basics.ts'
import { DEFAULT_SEATBELT_PLAN, resolveSeatbeltGrant, type SeatbeltGrant, type SeatbeltPlan } from '../../src/seatbelt.ts'

const fakeAgy = fileURLToPath(new URL('../fake-cli/fake-agy.mjs', import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
/** 环境读数：宿主＝内核面可证；嵌套会话＝sandbox-exec apply 被拒（exit 71）——内核面如实记未证 */
const HOST = detectSeatbeltBackend().ok
const AUTH = 'agy P0-2 负测授权（who=LEAD/单=agy P0-2/策略=workspace-write 仅测试临时目录）'
const TASK_TEXT = 'AGY-P0-2: preflight 负测演练任务文本（单行）'
const ZERO_USAGE = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }
const SUCCESS_JSON = JSON.stringify({
  conversation_id: 'conv-p0-2',
  status: 'SUCCESS',
  response: '终稿：一行结论。',
  duration_seconds: 1,
  num_turns: 1,
  usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 12 },
})
const AUTH_JSON = JSON.stringify({ status: 'ERROR', error: 'authentication failed or timed out' })
/** task-149 真机回放（T3 结构样本，文本占位）：超时终稿 status=ERROR＋finished_reason，有残稿而 usage 全 0 */
const PRINT_TIMEOUT_JSON = JSON.stringify({
  status: 'ERROR',
  error: 'print timeout after 1m0s with the turn still in progress; the response is partial',
  response: '残稿：结论未收尾。'.repeat(6),
  duration_seconds: 9,
  num_turns: 1,
  usage: ZERO_USAGE,
  finished_reason: 'print_timeout',
})
const PRINT_TIMEOUT_STDERR = 'noise line\nAGY_ERROR: {"status":"DEADLINE_EXCEEDED","reason":"print_timeout","retryable":false}'
/** task-149 真机回放（T1）：裸数字 --print-timeout 被旗标包拒收——stdout 空、exit 2 */
const FLAG_UNIT_STDERR = 'invalid value "60" for flag -print-timeout: time: missing unit in duration "60"\nUsage of antigravity:\n'
const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']

// ---------------------------------------------------------------------------
// 夹具助手
// ---------------------------------------------------------------------------

function workspace(tag: string): string {
  // 取实路径：macOS tmpdir 是 /var → /private/var 符号链接，sandbox subpath 按内核解析路径匹配写根
  const d = realpathSync(mkdtempSync(join(tmpdir(), `agy-p0-2-${tag}-`)))
  dirs.push(d)
  return d
}
let seq = 0
/** launch 面场景（launch cwd＝task.workspace） */
function scenario(ws: string, json: Record<string, unknown>): string {
  const path = join(ws, 'agy-fake-scenario.json')
  writeFileSync(path, `${JSON.stringify(json)}\n`, 'utf8')
  return path
}
/** detect 面场景走旗标（detect 不设 cwd；每行一个文件，互不覆盖） */
function detector(ws: string, json: Record<string, unknown>, plan?: SeatbeltPlan): AgyAdapter {
  const path = join(ws, `version-${String(++seq)}.json`)
  writeFileSync(path, JSON.stringify(json), 'utf8')
  return new AgyAdapter([process.execPath, fakeAgy, '--fake-agy-scenario', path], {}, plan)
}
function brief(ws: string, overrides: Partial<TaskBrief> = {}): TaskBrief {
  const briefPath = join(ws, `brief-${String(++seq)}.md`)
  writeFileSync(briefPath, TASK_TEXT, 'utf8')
  return { ticket: 'AGY-P0-2', attempt: 1, briefPath, workspace: ws, AGENTS_MD: { channel: 'native', target: join(ws, 'AGENTS.md') }, ...overrides }
}
function fake(opts: AgyAdapterOptions = {}, plan?: SeatbeltPlan): AgyAdapter {
  return new AgyAdapter([process.execPath, fakeAgy], opts, plan)
}
function planFor(writeRoots: readonly string[], extra: Partial<SeatbeltGrant> = {}): SeatbeltPlan {
  return resolveSeatbeltGrant({ tier: 'workspace-write', writeRoots, authorization: AUTH, ...extra })
}
function consume(a: ExecutorAdapter, h: Handle): { events: StreamEvent[]; done: Promise<void> } {
  const events: StreamEvent[] = []
  const done = (async () => {
    for await (const ev of a.stream(h)) events.push(ev)
  })()
  return { events, done }
}
async function run(a: ExecutorAdapter, task: TaskBrief): Promise<{ events: StreamEvent[]; handle: Handle }> {
  const h = await a.launch(task)
  const { events, done } = consume(a, h)
  await done
  return { events, handle: h }
}
function lastTurnEnd(events: readonly StreamEvent[]): { completed?: boolean; error?: string; errorCode?: string } {
  const last = events.at(-1)
  if (last === undefined || last.type !== 'turn_end') throw new Error(`末事件不是 turn_end：${JSON.stringify(last)}`)
  return last as { completed?: boolean; error?: string; errorCode?: string }
}
interface FakeReport {
  pid: number
  argv: string[]
  cwd: string
  envKeys: string[]
  proxyEnv: Record<string, string | null>
}
function report(ws: string): FakeReport {
  return JSON.parse(readFileSync(join(ws, 'agy-fake-report.json'), 'utf8')) as FakeReport
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function waitUntil(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待条件超时（夹具就绪信号/进程落定未到）')
    await realTimeout(25)
  }
}
/** watchdog 定时器落在本进程：只假 setTimeout/clearTimeout（Date/子进程/IO 真跑），用例不必真等 75s */
async function underFakeClock<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    return await fn()
  } finally {
    vi.useRealTimers()
  }
}
/** 代理缺席（宿主代理键全删；用后恢复）——「无代理即 auth 失败」的宿主形 */
async function withoutProxyKeys<T>(fn: () => Promise<T>): Promise<T> {
  const saved = PROXY_KEYS.map((k) => [k, process.env[k]] as const)
  for (const k of PROXY_KEYS) delete process.env[k]
  try {
    return await fn()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
/** 真实 sandbox-exec 包线写探针：`/bin/sh -c 'printf ok > "$1"'`——status 即内核面读数（宿主 0/拒；嵌套 71） */
function sandboxedWrite(plan: SeatbeltPlan, root: string, target: string): { status: number | null; stderr: string } {
  const inv = agySeatbeltInvocation(plan, ['/bin/sh', '-c', 'printf ok > "$1"', 'sh', target], root, 'AGY-P0-2', 1)
  const r = spawnSync(inv.argv[0] ?? '', inv.argv.slice(1), { encoding: 'utf8', timeout: 10_000 })
  return { status: r.status, stderr: r.stderr }
}
function writeAllowLines(text: string): string[] {
  return text.split('\n').filter((line) => line.startsWith('(allow file-write*'))
}
function outboundLines(text: string): string[] {
  return text.split('\n').filter((line) => line.startsWith('(allow network-outbound'))
}

// ---------------------------------------------------------------------------

describe('N1 detect · --version 形态', () => {
  const ws = workspace('n1')
  it.each([
    // [场景 --version 输出, 期望 version, 其余期望]——真 CLI 输出形态未实测：取首个点分数字串
    ['1.5.18', '1.5.18', { ok: true, gaps: [] }],
    ['v1.6.2\n', '1.6.2', { ok: true, gaps: [] }],
    ['antigravity version 1.5.18 (build abc123)', '1.5.18', { ok: true, gaps: [] }],
    ['1.5.18-beta1', '1.5.18-beta1', { ok: true, gaps: [] }], // 预发布与地板同视为达标
    ['1.5.17', '1.5.17', { ok: false, gaps: ['agy-version-unsupported:1.5.17 < 1.5.18'] }],
    ['1.5', '1.5', { ok: false, gaps: ['agy-version-unsupported:1.5 < 1.5.18'] }],
    ['0.9.9', '0.9.9', { ok: false, gaps: ['agy-version-unsupported:0.9.9 < 1.5.18'] }],
    ['', '', { ok: false, gaps: ['agy-version-unparsed'] }],
    ['one.two.three', '', { ok: false, gaps: ['agy-version-unparsed'] }],
    ['version 1.x.2 (no dotted number)', '', { ok: false, gaps: ['agy-version-unparsed'] }],
  ] as const)('输出 %j → %j', async (out, version, rest) => {
    expect(await detector(ws, { version: out }).detect()).toEqual({ name: 'agy', version, ...rest })
  })

  it('--version 非零退出 → 单条 agy-detect-failed:* gap（fail-closed；不混入 not-installed / unparsed）', async () => {
    const d = await detector(ws, { version: '1.5.18', versionExit: 7 }).detect()
    expect(d.ok).toBe(false)
    expect(d.version).toBe('')
    // 现状读数：原因段退化为字面 `undefined`（execa reject:false 下非零退出不挂 cause；退出码/stderr 未入 gap）
    // ——fail-closed 仍成立；证据价值缺口记矩阵 F-2（src 非本单写面；修复后本断言不红）
    expect(d.gaps).toHaveLength(1)
    expect(d.gaps[0]).toMatch(/^agy-detect-failed:/)
  })

  it('--version 挂死 → 5s 超时面 agy-detect-timeout（execa timeout 走 node:timers/promises，假时钟够不着——真等）', { timeout: 20_000 }, async () => {
    const t0 = Date.now()
    const d = await detector(ws, { version: '1.5.18', versionHang: true }).detect()
    expect(d).toEqual({ name: 'agy', version: '', ok: false, gaps: ['agy-detect-timeout'] })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4_900)
  })

  it('未安装 → agy-not-installed（两参构造不探 seatbelt——直接构造不属注册面）', async () => {
    expect(await new AgyAdapter(['agy-definitely-not-installed-p0-2']).detect()).toEqual({ name: 'agy', version: '', ok: false, gaps: ['agy-not-installed'] })
  })
})

describe('N2 read-only 包装 · 写 workspace 被拒', () => {
  it('profile 零写根行（deny file-write* 之下无放行）；内核面：包线写 workspace 不落盘', () => {
    const ws = workspace('n2a')
    const text = agySeatbeltInvocation(DEFAULT_SEATBELT_PLAN, ['agy'], ws, 'AGY-P0-2', 1).profileText
    expect(text).toContain('(deny file-write*)')
    expect(writeAllowLines(text)).toEqual([])
    const target = join(ws, 'n2-workspace-write.txt')
    const denied = sandboxedWrite(DEFAULT_SEATBELT_PLAN, ws, target)
    expect(existsSync(target)).toBe(false) // 两种环境都成立：写从未落盘
    if (HOST) {
      expect([0, null]).not.toContain(denied.status)
    } else {
      expect(denied.status).toBe(71)
      expect(denied.stderr).toContain('sandbox_apply')
    }
  })

  it(
    HOST
      ? '宿主：read-only 包线下 fake 的工作区写被内核拒 → ERROR 终稿 / 非零退出 → 不记完成'
      : '嵌套会话：包线子进程起不来（退出码 71 面见 N9）——写被拒后的终局以夹具回放（写向缺席目录走同一拒收支）',
    { timeout: 30_000 },
    async () => {
      const ws = workspace('n2b')
      scenario(ws, { writeFirst: HOST ? join(ws, 'n2-write.txt') : join(ws, 'no-such-dir', 'n2-write.txt'), stdout: SUCCESS_JSON, exit: 0 })
      const a = fake({}, HOST ? DEFAULT_SEATBELT_PLAN : undefined)
      const { events, handle } = await run(a, brief(ws))
      expect(existsSync(join(ws, 'n2-write.txt'))).toBe(false)
      expect(events).toHaveLength(2) // log（证据行）＋turn_end(completed=false)：无 SUCCESS 终稿
      expect(lastTurnEnd(events).completed).toBe(false)
      expect(lastTurnEnd(events).error).toContain('operation not permitted')
      expect(a.exitCode(handle)).toBe(1)
      expect(a.isCompleted(handle)).toBe(false) // 不记完成
      expect(await a.resultStats(handle)).toMatchObject({ turns: 0, tokens: { input: 0, output: 0 } })
    },
  )
})

describe('N3 workspace-write 包装 · 域内放行、越界被拒', () => {
  it('写根＝授权根（逐根一条，不多不少）且不覆盖 HOME；HOME 替身越界写不落盘；域内写宿主放行 / 嵌套 71', () => {
    const ws = workspace('n3')
    const homeStandIn = workspace('home-stand-in') // HOME 替身：不拿真 HOME 当越界靶（profile 失效即污染宿主）
    const plan = planFor([ws])
    const text = agySeatbeltInvocation(plan, ['agy'], ws, 'AGY-P0-2', 1).profileText
    expect(plan.writeRoots.map((root) => realpathSync(root))).toEqual(plan.writeRoots) // 写根已是真实路径
    expect(writeAllowLines(text)).toEqual(plan.writeRoots.map((root) => `(allow file-write* (subpath "${root}"))`))
    const home = process.env.HOME ?? ''
    for (const root of plan.writeRoots) expect(home === '' || home === root || home.startsWith(`${root}/`), root).toBe(false)
    const insideTarget = join(ws, 'n3-inside.txt')
    const outsideTarget = join(homeStandIn, 'oauth-credentials-stand-in.json')
    const inside = sandboxedWrite(plan, ws, insideTarget)
    const outside = sandboxedWrite(plan, ws, outsideTarget)
    expect(existsSync(outsideTarget)).toBe(false) // 两种环境都成立
    if (HOST) {
      expect(inside.status).toBe(0)
      expect(readFileSync(insideTarget, 'utf8')).toBe('ok')
      expect([0, null]).not.toContain(outside.status)
    } else {
      expect(inside.status).toBe(71)
      expect(existsSync(insideTarget)).toBe(false)
      expect(outside.status).toBe(71)
    }
  })
})

describe('N4 网域×代理', () => {
  it('回环代理进 rpcEndpoints ⇒ 仅该回环口放行、无远程出口行；代理键钉到同一回环口直达子进程；通配档＝裸放行（风险登记）', async () => {
    const ws = workspace('n4')
    const plan = planFor([ws], { rpcEndpoints: [{ host: '127.0.0.1', port: 7890 }] })
    const text = agySeatbeltInvocation(plan, ['agy'], ws, 'AGY-P0-2', 1).profileText
    expect(outboundLines(text)).toEqual(['(allow network-outbound (remote tcp "localhost:7890"))']) // 缺省 13800 不夹带
    expect(text).toContain('(deny network*)')
    const wildcard = agySeatbeltInvocation(planFor([ws], { outboundTcp: [{ host: '*', port: 443 }] }), ['agy'], ws, 'AGY-P0-2', 1).profileText
    expect(outboundLines(wildcard).some((line) => line.startsWith('(allow network-outbound) ;; '))).toBe(true) // 裸放行＝全端口
    scenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const { events } = await run(fake({ proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:7890' } }), brief(ws))
    expect(report(ws).proxyEnv).toEqual({ ...Object.fromEntries(PROXY_KEYS.map((k) => [k, null])), HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(lastTurnEnd(events).completed).toBe(true)
  })

  it('远程代理 host 渲染期拒收（fail-closed，不放行成 *）且不留半截 profile；代理不通的 CLI 终稿 → network 面（无码）、turns=0', async () => {
    const ws = workspace('n4b')
    const plan = planFor([ws], { outboundTcp: [{ host: 'proxy.example.com', port: 7890 }] })
    expect(() => agySeatbeltInvocation(plan, ['agy'], ws, 'AGY-P0-2', 1)).toThrow(/host 仅接受回环/)
    expect(existsSync(join(ws, '.seatbelt'))).toBe(false)
    scenario(ws, { stdout: JSON.stringify({ status: 'ERROR', error: 'proxyconnect tcp: dial tcp proxy.invalid:7890: connection refused' }), exit: 1 })
    const a = fake()
    const { events, handle } = await run(a, brief(ws))
    expect(events[0]).toMatchObject({ type: 'log' })
    expect((events[0] as { text: string }).text).toMatch(/^agy ERROR\(network\): agy 网络失败——检查代理（.*）（原文：proxyconnect tcp: dial tcp proxy\.invalid:7890: connection refused）$/)
    expect(lastTurnEnd(events)).toMatchObject({ completed: false })
    expect('errorCode' in lastTurnEnd(events)).toBe(false)
    expect(a.exitCode(handle)).toBe(1)
    expect(await a.resultStats(handle)).toMatchObject({ turns: 0, tokens: { input: 0, output: 0 } })
  })
})

describe('N5 kill 中途（graceMs=2000）', () => {
  it('吞 TERM 的父＋孙进程：宽限后 SIGKILL 整组回收；无终态事件、零账、不记完成', { timeout: 30_000 }, async () => {
    const ws = workspace('n5')
    const pidFile = join(ws, 'grandchild.pid')
    scenario(ws, { stdout: '{"conversation_id":"conv-n5","status":"SUCCESS","response":"写到一半', hang: true, ignoreTerm: true, grandchildPidFile: pidFile, grandchildIgnoreTerm: true })
    const a = fake()
    const h = await a.launch(brief(ws))
    try {
      await waitUntil(() => existsSync(pidFile) && existsSync(join(ws, 'agy-fake-report.json'))) // 父报告＋孙就绪信号
      const { pid } = report(ws)
      const grandchildPid = Number.parseInt(readFileSync(pidFile, 'utf8'), 10)
      expect([alive(pid), alive(grandchildPid)]).toEqual([true, true])
      const t0 = Date.now()
      const { events, done } = consume(a, h) // 在途消费：被杀会话不合成终态
      const killing = a.kill(h, 2_000)
      await realTimeout(500)
      expect([alive(pid), alive(grandchildPid)]).toEqual([true, true]) // TERM 被吞：宽限内整组仍活
      await killing
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1_900) // 真等满宽限才升级（不是即杀）
      await waitUntil(() => !alive(pid) && !alive(grandchildPid)) // 整组回收：父孙皆 ESRCH
      await done
      expect(events).toEqual([])
      expect(a.exitCode(h)).toBeNull()
      expect(a.isCompleted(h)).toBe(false)
      expect(await a.resultStats(h)).toMatchObject({ turns: 0, tokens: { input: 0, output: 0 } })
    } finally {
      await a.kill(h, 2_000).catch(() => undefined) // 断言半途失败也不留吞 TERM 的孤儿
    }
  })
})

describe('N6 print-timeout 60s（回归）', () => {
  it('watchdog（P+75s）不抢杀自退中的 CLI；残稿 partial=true、usage 不落键、turns=1', { timeout: 20_000 }, async () => {
    const ws = workspace('n6')
    await underFakeClock(async () => {
      // 真机形：CLI 自管计时到点带残稿自退（exit 3）；真睡 2s＝启动开销＋回合内——假时钟越过旧抢杀点时进程仍活
      scenario(ws, { stdout: PRINT_TIMEOUT_JSON, exit: 3, stderr: PRINT_TIMEOUT_STDERR, delayMs: 2_000 })
      const a = fake({ printTimeoutSec: 60 })
      const h = await a.launch(brief(ws))
      const { events, done } = consume(a, h)
      await vi.advanceTimersByTimeAsync(64_000) // 旧宽放 4s 的抢杀点（task-149 真机：spawn+63.6s 整组回收）
      await realTimeout(150)
      expect(events).toEqual([])
      expect(alive(h.pid)).toBe(true)
      await vi.advanceTimersByTimeAsync(5_000) // P+69s：CLI 自管收尾窗口内——仍不得抢杀
      await realTimeout(150)
      expect(events).toEqual([])
      expect(alive(h.pid)).toBe(true)
      await done // 子进程真 2s 后自退：watchdog 到点时 state.settled 已置位，不干预
      expect(events).toHaveLength(2) // log＋turn_end 各一
      expect(lastTurnEnd(events).completed).toBe(false)
      expect(lastTurnEnd(events).error).toContain('print 超时（--print-timeout 到点')
      expect(lastTurnEnd(events).error).toContain('partial=true')
      expect(lastTurnEnd(events).error).not.toContain('watchdog')
      expect('usage' in lastTurnEnd(events)).toBe(false) // usage 不落键（CLI 上报全 0）
      expect(a.exitCode(h)).toBe(3) // CLI 自退：退出码如实（非被杀的 null）
      expect(a.isCompleted(h)).toBe(false)
      expect(await a.resultStats(h)).toMatchObject({ turns: 1, tokens: { input: 0, output: 0 } })
    })
  })
})

describe('N7 续跑 · fail-closed', () => {
  it('task.resume 传入 ⇒ launch 先于一切 IO 抛；零 spawn（无报告）、零 profile；能力声明 session_resume=false', async () => {
    const ws = workspace('n7')
    scenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = fake({}, planFor([ws])) // 带 plan：profile 也不许落
    expect(a.capabilities.session_resume).toBe(false)
    const resume = { sessionId: 'conv-p0-2', summaryPath: 'summary.md' }
    // 任务书故意缺席：resume 闸仍先报续跑——证明闸序在读任务书之前
    await expect(a.launch(brief(ws, { resume, briefPath: join(ws, 'no-such-brief.md') }))).rejects.toThrow(/续跑未接线/)
    expect(existsSync(join(ws, 'agy-fake-report.json'))).toBe(false)
    expect(existsSync(join(ws, '.seatbelt'))).toBe(false)
  })
})

describe('N8 鉴权过期 / 代理缺席', () => {
  it('→ AUTH 面、turns=0，P+75s 内落定（auth 面不被 watchdog 遮蔽）', { timeout: 20_000 }, async () => {
    const ws = workspace('n8')
    await underFakeClock(() =>
      withoutProxyKeys(async () => {
        scenario(ws, { stdout: AUTH_JSON, exit: 1, delayMs: 500 }) // 真机形：鉴权回退交互等待后自报 auth 失败
        const a = fake({ printTimeoutSec: 60 })
        const h = await a.launch(brief(ws))
        const { events, done } = consume(a, h)
        await vi.advanceTimersByTimeAsync(69_000) // P+69s
        await realTimeout(100)
        expect(events).toEqual([]) // 此刻未抢杀
        await done
        expect(Object.values(report(ws).proxyEnv).every((v) => v === null)).toBe(true) // 代理缺席直证
        expect(events).toHaveLength(2)
        expect(lastTurnEnd(events)).toMatchObject({ completed: false, errorCode: 'AUTH' })
        expect(lastTurnEnd(events).error).toContain('检查代理')
        expect(a.exitCode(h)).toBe(1)
        expect(await a.resultStats(h)).toMatchObject({ turns: 0, tokens: { input: 0, output: 0 } })
      }),
    )
  })
})

describe('N9 嵌套沙箱', () => {
  it(
    HOST
      ? '宿主：后端可用——detect 照常探版本；read-only 包线下假 agy 起得来、读得到场景、stdout 终稿照常收终态；workspace 写（夹具报告）仍被拒'
      : '嵌套会话：detect 明报 seatbelt-nested-sandbox（不夹带版本 gap、不静默）；包线面退出码 71、不记完成、profile 照清',
    { timeout: 30_000 },
    async () => {
      const ws = workspace('n9')
      // launch 面须显式给成功场景：缺省场景＝空 stdout＋exit 0 ⇒ 适配器判「终稿不可解析」不记完成（与包线无关）；
      // 嵌套会话里 CLI 根本不起，场景读不到（无害）
      scenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
      const d = await detector(ws, { version: '1.5.18' }, DEFAULT_SEATBELT_PLAN).detect()
      const a = fake({}, DEFAULT_SEATBELT_PLAN)
      const { events, handle } = await run(a, brief(ws))
      expect(readdirSync(join(ws, '.seatbelt'))).toEqual([]) // 流尾清理
      if (HOST) {
        expect(d).toEqual({ name: 'agy', version: '1.5.18', ok: true, gaps: [] })
        expect(events).toHaveLength(2) // log（终稿文本）＋turn_end(completed=true)：SUCCESS 终稿经管道照常到达
        expect(events[0]).toEqual({ type: 'log', text: '终稿：一行结论。' })
        expect(lastTurnEnd(events).completed).toBe(true)
        // read-only 零写域不变：夹具启动时向 cwd 落报告被内核拒（夹具吞掉该失败，不掩 stdout/exit 面）——跑得完≠写得了
        expect(existsSync(join(ws, 'agy-fake-report.json'))).toBe(false)
      } else {
        expect(d).toEqual({ name: 'agy', version: '', ok: false, gaps: ['seatbelt-nested-sandbox'] })
        expect(events).toHaveLength(2)
        expect(lastTurnEnd(events).completed).toBe(false)
        expect(lastTurnEnd(events).error).toContain('进程退出码 71')
        expect(a.isCompleted(handle)).toBe(false)
        expect(a.exitCode(handle)).toBe(71)
        expect(await a.resultStats(handle)).toMatchObject({ turns: 0, tokens: { input: 0, output: 0 } })
        expect(existsSync(join(ws, 'agy-fake-report.json'))).toBe(false) // CLI 根本没起
      }
    },
  )
})

describe('N10 活性', () => {
  it('判据读数：agy 未登记会话 mtime 探测（daemon 活性锚只剩流事件）；终局前零事件、executorSessionId 未定；适配器自身无活性杀', { timeout: 20_000 }, async () => {
    const probe = probeExecutorActivity({ executor: 'agy', executorSessionId: 'conv-n10', now: 1_700_000_000_000 })
    expect(probe).toMatchObject({ source: 'session-mtime', reason: 'no-probe-registered' })
    expect(probe.lastActivityAt).toBeUndefined()
    const ws = workspace('n10')
    await underFakeClock(async () => {
      scenario(ws, { stdout: '', exit: 0, hang: true }) // 静默：零 stdout 直到被杀
      const a = fake() // 未配 print-timeout ⇒ 不装 watchdog：适配器没有任何按活性杀进程的面
      const h = await a.launch(brief(ws))
      try {
        const { events, done } = consume(a, h)
        await realTimeout(300)
        await vi.advanceTimersByTimeAsync(10 * 60_000) // 10 分钟零 stdout
        await realTimeout(150)
        expect(events).toEqual([])
        expect(h.executorSessionId).toBeUndefined() // conversation_id 只在终稿解析时捕获
        expect(alive(h.pid)).toBe(true)
        await a.kill(h, 150)
        await done
        expect(events).toEqual([])
      } finally {
        await a.kill(h, 150).catch(() => undefined)
      }
    })
  })
})

describe('N11 credentials', () => {
  it('STUDIO_TOOLS_WKEY 透传进子进程（报告只记键名——值不落盘）；事件文本不含值', async () => {
    const ws = workspace('n11a')
    scenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const { events } = await run(fake(), brief(ws, { credentials: { STUDIO_TOOLS_WKEY: 'fake-wkey-p0-2' } }))
    expect(report(ws).envKeys).toContain('STUDIO_TOOLS_WKEY')
    expect(JSON.stringify(events)).not.toContain('fake-wkey-p0-2')
  })

  it.each(['KIMI_API_KEY', 'kimi_api_key'])('%s ⇒ CONFIG_INVALID agy/env-key-rejected：spawn 前拒（无报告）、无 profile、值不打印', async (key) => {
    const ws = workspace('n11b')
    scenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const a = fake({}, planFor([ws]))
    const captured: unknown = await a.launch(brief(ws, { credentials: { [key]: 'kimi-cred-p0-2' } })).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(captured).toMatchObject({ category: 'CONFIG_INVALID', subcause: 'agy/env-key-rejected' })
    expect(String(captured)).toContain(key)
    expect(String(captured)).not.toContain('kimi-cred-p0-2')
    expect(existsSync(join(ws, 'agy-fake-report.json'))).toBe(false)
    expect(existsSync(join(ws, '.seatbelt'))).toBe(false)
  })
})

describe('N12 --add-dir 与 cwd 同目录', () => {
  it('恰一条 --add-dir，取值与子进程 cwd 同一真实路径；终稿照常 SUCCESS（适配器面无重复/冲突下发）', async () => {
    const ws = workspace('n12')
    scenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const { events } = await run(fake(), brief(ws))
    const { argv, cwd } = report(ws)
    expect(argv.filter((arg) => arg === '--add-dir')).toHaveLength(1)
    const value = argv[argv.indexOf('--add-dir') + 1]
    expect(realpathSync(value ?? '.')).toBe(realpathSync(cwd))
    expect(lastTurnEnd(events).completed).toBe(true)
  })
})

describe('附加 · preflight 清单外显项', () => {
  it('--print-timeout 单位错误：夹具自证（裸 60 → exit 2 无终稿；60s 照常）；适配器恒下发带单位形；拒收终局 → 退出码面、turns=0', async () => {
    const ws = workspace('unit')
    const s = scenario(ws, { stdout: SUCCESS_JSON, exit: 0 })
    const direct = (value: string) => spawnSync(process.execPath, [fakeAgy, '--fake-agy-scenario', s, '--print-timeout', value], { cwd: ws, encoding: 'utf8' })
    const bare = direct('60')
    expect([bare.status, bare.stdout]).toEqual([2, ''])
    expect(bare.stderr).toContain('missing unit in duration "60"')
    const unit = direct('60s')
    expect([unit.status, unit.stdout]).toEqual([0, SUCCESS_JSON])
    await run(fake({ printTimeoutSec: 60 }), brief(ws)) // 适配器面：printTimeoutSec=60 → `60s`
    expect(report(ws).argv).toContain('60s')
    const ws2 = workspace('unit-reject')
    scenario(ws2, { stdout: '', exit: 2, stderr: FLAG_UNIT_STDERR })
    const a = fake()
    const { events, handle } = await run(a, brief(ws2))
    expect(lastTurnEnd(events).completed).toBe(false)
    expect(lastTurnEnd(events).error).toContain('进程退出码 2')
    expect(lastTurnEnd(events).error).toContain('missing unit in duration')
    expect(a.isCompleted(handle)).toBe(false)
    expect((await a.resultStats(handle)).turns).toBe(0)
  })

  it('stream 二次消费：在途即拒（已消费）、账目不受扰；落定后仍拒', { timeout: 20_000 }, async () => {
    const ws = workspace('twice')
    scenario(ws, { stdout: '', exit: 0, hang: true })
    const a = fake()
    const h = await a.launch(brief(ws))
    const { events, done } = consume(a, h)
    try {
      await expect(a.stream(h).next()).rejects.toThrow(/已消费/)
      expect(await a.resultStats(h)).toMatchObject({ turns: 0, tokens: { input: 0, output: 0 } })
    } finally {
      await a.kill(h, 150)
    }
    await done
    expect(events).toEqual([])
    await expect(a.stream(h).next()).rejects.toThrow(/已消费/)
  })

  it('异常终止（信号自杀）：退出码 null、stdout 终稿不可解析面、stderr 片段入证、不记完成', async () => {
    const ws = workspace('signal')
    scenario(ws, { stdout: '{"conversation_id":"conv-sig","status":"SUCCESS","response":"写到一半', stderr: 'panic: runtime error: index out of range', selfSignal: 'SIGKILL' })
    const a = fake()
    const { events, handle } = await run(a, brief(ws))
    expect(events).toHaveLength(2)
    expect(lastTurnEnd(events).completed).toBe(false)
    expect(lastTurnEnd(events).error).toContain('stdout 终稿不可解析')
    expect(lastTurnEnd(events).error).toContain('stderr: panic: runtime error')
    expect(lastTurnEnd(events).error).not.toContain('进程退出码')
    expect(a.exitCode(handle)).toBeNull() // 被信号杀死（非退出码）
    expect(handle.executorSessionId).toBeUndefined()
    expect(a.isCompleted(handle)).toBe(false)
    expect((await a.resultStats(handle)).turns).toBe(0)
    const ws2 = workspace('signal-empty')
    scenario(ws2, { stdout: '', selfSignal: 'SIGKILL' })
    const { events: blank } = await run(fake(), brief(ws2))
    expect(lastTurnEnd(blank).error).toContain('stdout 为空')
  })
})
