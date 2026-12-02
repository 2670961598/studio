#!/usr/bin/env node
// heavy-test-isolation.mjs —— 重负载测试隔离入口（task-206；docs/quality/event-loop-stall-bound.md §10.5）
//
// 现场：2026-12-03 00:33:46 同宿主跑 24 路并发 vitest（8 路×3 轮）⇒ 生产 daemon 主循环 10,935ms 停摆、
//   围栏续期同期停摆（worker 兜底未过期；无停机）。归因＝CPU 饥饿，非生产回归。
// 职责：测试入口缺省 ① 降调度优先级（nice 19；vitest worker fork 与用例内 spawn 的子进程继承）
//   ② 封顶 vitest 文件级并发（≤8）。只改「怎么跑」，不改「跑什么」：用例集/断言/超时/retry 零变化，
//   vitest 参数原样透传，退出码原样回传。
// 开关（显式才解除；缺省安全；取值非法＝exit 2，不静默放行——写错开关等于以为已隔离）：
//   SN_TEST_NICE=<0|1..19>       0＝不降优先级（＝00:33 事故形态；stderr 告警）
//   SN_TEST_MAX_WORKERS=<0|N>    0＝不封顶；N＝固定并发
//   SN_TEST_BG=1                 darwin 附加 taskpolicy -b（后台 QoS；taskpolicy -b 未做干净对照（两臂叠孤儿残留，不可核）；缺省关为保守处置）
// 边界：调用方自带 --maxWorkers/--maxForks/--maxThreads… 或 VITEST_MAX_FORKS/VITEST_MAX_THREADS 时不覆盖（尊重显式取值：
//   vitest 3.2.7 里 VITEST_MAX_FORKS 覆盖 poolOptions.maxForks／maxWorkers，注入即吞掉调用方的值）；`--min*` 是下界、与封顶不冲突，
//   不解除封顶。win32／缺 nice：只封顶并发（banner 如实标注）。并发只封「文件级」，用例内并发与跨进程叠加不受约束。
// 进程组：vitest 起独立进程组——信号整组转发，退出后回收残留（只杀 main 会留孤儿 fork worker，§10.5 中断纪律）。
//   win32 无 POSIX 进程组：**明确跳过**整组逻辑（不 detached；信号只发 vitest 主进程自身、不做退出后残留回收），stderr 如实标注。
// 用法：node scripts/verify/heavy-test-isolation.mjs vitest <vitest 参数…>
//   （根 package.json 的 test / test:v2 与 required-checks 无 bun 兜底步已串接；verify:v2 经 test:v2 继承）
// 退出码：子进程退出码（信号终止＝128+信号号）；开关非法/入口缺失＝2；spawn 失败＝1。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 文件级并发上限（缺省封顶值；实际取 min(本值, 核数−1)） */
export const MAX_WORKERS_CAP = 8
/** 缺省 nice 值（POSIX 最低档）。`nice -n N` 是**增量**语义：在调用方优先级上再降 N、钳到上限
 *  （darwin 20／其它 19）——调用方已被 nice 时实测 20，仍是最低档；SN_TEST_NICE 取值同为增量。 */
export const DEFAULT_NICE = 19
/** 调用方显式给定并发**上限**的 vitest 选项（出现即不封顶——封顶经 VITEST_MAX_FORKS 注入，而 vitest 3.2.7 让该 env 覆盖
 *  poolOptions.maxForks／maxWorkers，注入即吞掉调用方的显式值）。`--min*` 只是下界，与上限封顶不冲突，**不**解除封顶。 */
const WORKER_CAP_FLAGS = /^--(maxWorkers|maxThreads|maxForks)(=|$)/
const NICE_ENV = 'SN_TEST_NICE'
const WORKERS_ENV = 'SN_TEST_MAX_WORKERS'
const BG_ENV = 'SN_TEST_BG'
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

export const DEFAULT_NICE_BIN = '/usr/bin/nice'
export const DEFAULT_BG_BIN = '/usr/sbin/taskpolicy'
export const DEFAULT_VITEST_ENTRY = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url))

function parseNonNegativeInt(raw) {
  return /^\d+$/.test(raw) ? Number(raw) : null
}

/**
 * 纯函数：由 env／vitest 参数／平台推导隔离策略。
 * 返回 { nice: number|null, workers: number|null, bg: boolean, notes: string[], errors: string[] }；
 * null＝该项不施加。
 */
export function resolveIsolation({
  env = process.env,
  argv = [],
  platform = process.platform,
  cpus = availableParallelism(),
  niceBin = DEFAULT_NICE_BIN,
  bgBin = DEFAULT_BG_BIN,
} = {}) {
  const out = { nice: null, workers: null, bg: false, notes: [], errors: [] }

  const niceRaw = env[NICE_ENV]
  if (niceRaw === undefined) {
    if (platform === 'win32' || !existsSync(niceBin)) out.notes.push(`nice 不可用（${platform}／缺 ${niceBin}）：只封顶并发`)
    else out.nice = DEFAULT_NICE
  } else if (niceRaw === '0') {
    out.notes.push(`警告：${NICE_ENV}=0 不降优先级＝回到 00:33 事故形态（同宿主生产 daemon 可能被饿死）`)
  } else {
    const nice = parseNonNegativeInt(niceRaw)
    if (nice === null || nice < 1 || nice > DEFAULT_NICE) out.errors.push(`${NICE_ENV} 取值非法：${JSON.stringify(niceRaw)}（只收 0 或 1..${DEFAULT_NICE}）`)
    else out.nice = nice
  }

  const workersRaw = env[WORKERS_ENV]
  if (workersRaw === undefined) {
    out.workers = Math.min(MAX_WORKERS_CAP, Math.max(1, cpus - 1))
  } else if (workersRaw === '0') {
    out.notes.push(`警告：${WORKERS_ENV}=0 不封顶并发（vitest 缺省＝核数−1）`)
  } else {
    const workers = parseNonNegativeInt(workersRaw)
    if (workers === null || workers < 1) out.errors.push(`${WORKERS_ENV} 取值非法：${JSON.stringify(workersRaw)}（只收 0 或正整数）`)
    else out.workers = workers
  }
  const explicitFlag = argv.find((token) => WORKER_CAP_FLAGS.test(token))
  if (out.workers !== null && explicitFlag !== undefined) {
    out.workers = null
    out.notes.push(`调用方显式给定并发上限（${explicitFlag}）：不封顶`)
  }
  for (const key of ['VITEST_MAX_FORKS', 'VITEST_MAX_THREADS']) {
    if (out.workers !== null && env[key] !== undefined) {
      out.workers = null
      out.notes.push(`调用方已设 ${key}=${env[key]}：不封顶`)
    }
  }

  if (env[BG_ENV] === '1') {
    if (platform !== 'darwin' || !existsSync(bgBin)) out.errors.push(`${BG_ENV}=1 仅 darwin 且需 ${bgBin}`)
    else out.bg = true
  } else if (env[BG_ENV] !== undefined && env[BG_ENV] !== '0') {
    out.errors.push(`${BG_ENV} 取值非法：${JSON.stringify(env[BG_ENV])}（只收 0 或 1）`)
  }
  return out
}

/** 去掉可选的前导 `vitest` 字面量（`… heavy-test-isolation.mjs vitest run …`／`… heavy-test-isolation.mjs run …` 同义） */
export function vitestArgsOf(argv) {
  return argv[0] === 'vitest' ? argv.slice(1) : argv
}

/** 真实命令行：taskpolicy -b（可选）→ nice -n N（可选）→ node vitest.mjs <参数…>（参数原样） */
export function buildCommand({ isolation, args, execPath = process.execPath, vitestEntry = DEFAULT_VITEST_ENTRY, niceBin = DEFAULT_NICE_BIN, bgBin = DEFAULT_BG_BIN }) {
  const head = [execPath, vitestEntry, ...args]
  const niced = isolation.nice === null ? head : [niceBin, '-n', String(isolation.nice), ...head]
  return isolation.bg ? [bgBin, '-b', ...niced] : niced
}

/** 子进程环境：只在封顶时注入 VITEST_MAX_FORKS／VITEST_MAX_THREADS（threads／forks 两池同值） */
export function childEnv({ isolation, base = process.env }) {
  if (isolation.workers === null) return base
  return { ...base, VITEST_MAX_FORKS: String(isolation.workers), VITEST_MAX_THREADS: String(isolation.workers) }
}

export function formatBanner(isolation, args, cpus) {
  const parts = [
    `nice=${isolation.nice === null ? 'off' : isolation.nice}`,
    `workers=${isolation.workers === null ? 'uncapped' : isolation.workers}（cpus=${cpus}）`,
    ...(isolation.bg ? ['bg=taskpolicy -b'] : []),
  ]
  return `[heavy-test-isolation] ${parts.join(' ')} ｜ vitest ${args.join(' ')}`
}

function usage(stream) {
  stream.write(
    [
      '用法：node scripts/verify/heavy-test-isolation.mjs vitest <vitest 参数…>',
      `开关：${NICE_ENV}=<0|1..19>（0＝不降优先级）｜${WORKERS_ENV}=<0|N>（0＝不封顶）｜${BG_ENV}=<0|1>（darwin taskpolicy -b）`,
      '依据：docs/quality/event-loop-stall-bound.md §10.5',
    ].join('\n') + '\n',
  )
}

/** CLI 主体：返回退出码（异步）。deps 供测试注入 spawn／信号钩子。 */
export async function main(argv, { deps = {} } = {}) {
  const args = vitestArgsOf(argv)
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    usage(args.length === 0 ? process.stderr : process.stdout)
    return args.length === 0 ? 2 : 0
  }
  const vitestEntry = deps.vitestEntry ?? DEFAULT_VITEST_ENTRY
  if (!existsSync(vitestEntry)) {
    process.stderr.write(`heavy-test-isolation：找不到 vitest 入口 ${vitestEntry}（先 bun install）\n`)
    return 2
  }
  const resolveDeps = deps.resolve ?? {}
  const isolation = resolveIsolation({ argv: args, ...resolveDeps })
  if (isolation.errors.length > 0) {
    for (const error of isolation.errors) process.stderr.write(`heavy-test-isolation：${error}\n`)
    usage(process.stderr)
    return 2
  }
  const platform = resolveDeps.platform ?? process.platform
  // win32 无 POSIX 进程组（无负 pid 信号、detached 语义不同）→ 明确跳过整组逻辑，退化为主进程自身（见 createGroup group=false）；
  // 旧版此处置 group=null，随后 group.child/group.signal 直接 TypeError——注释写「退化」实为崩。
  const useGroup = platform !== 'win32'
  const notes = useGroup ? isolation.notes : [...isolation.notes, 'win32：不起独立进程组——信号只发 vitest 主进程自身，不做退出后残留回收']
  for (const note of notes) process.stderr.write(`[heavy-test-isolation] ${note}\n`)
  process.stderr.write(`${formatBanner(isolation, args, resolveDeps.cpus ?? availableParallelism())}\n`)

  const command = buildCommand({ isolation, args, vitestEntry, ...(deps.bins ?? {}) })
  // vitest 起独立进程组（POSIX）：信号与收尾都按「组」处理。依据＝2026-12-03 实测：vitest main 对 SIGTERM 走缺省终止、
  // 不清 fork worker，只发 main 会留下孤儿 worker 继续吃 CPU（A4 收车道后残留 8 个）。
  const group = createGroup(() => (deps.spawn ?? spawn)(command[0], command.slice(1), {
    stdio: 'inherit',
    detached: useGroup,
    env: childEnv({ isolation, base: resolveDeps.env }),
  }), { group: useGroup })
  const onSignal = deps.onSignal ?? ((handler) => { for (const signal of SIGNALS) process.on(signal, () => handler(signal)) })
  onSignal((signal) => group.signal(signal))
  const code = await new Promise((resolve) => {
    group.child.once('error', (error) => {
      process.stderr.write(`heavy-test-isolation：spawn 失败 ${command[0]}：${error instanceof Error ? error.message : String(error)}\n`)
      resolve(1)
    })
    group.child.once('exit', (code, signal) => resolve(code ?? (signal ? 128 + osSignalNumber(signal) : 1)))
  })
  // 收尾：子进程已退但组内仍有残留（被杀 mid-run 时卡在同步段的 worker／用例内起的子进程）→ 有界回收，不留孤儿
  if (await group.reap()) {
    process.stderr.write('[heavy-test-isolation] 已回收 vitest 退出后仍在跑的残留子进程（SIGTERM→必要时 SIGKILL）\n')
  }
  return code
}

/** 进程组句柄：组信号（负 pid）＋退出后有界回收；group=false（win32）／无 pid 时退化为「子进程自身」语义：
 *  signal 只 child.kill、alive 恒 false（reap 不做事）——任何路径不碰负 pid。 */
function createGroup(start, { group = true } = {}) {
  const child = start()
  const leader = group && typeof child.pid === 'number' ? child.pid : null
  const signal = (sig) => {
    if (leader === null) { child.kill(sig); return }
    try { process.kill(-leader, sig) } catch { child.kill(sig) }
  }
  const alive = () => {
    if (leader === null) return false
    try { process.kill(-leader, 0); return true } catch { return false }
  }
  return {
    child,
    signal,
    /** 组内仍有存活成员 → SIGTERM，最多等 graceMs，仍在则 SIGKILL；返回是否做过回收 */
    reap: async (graceMs = 3000) => {
      if (!alive()) return false
      signal('SIGTERM')
      const t0 = Date.now()
      while (alive() && Date.now() - t0 < graceMs) await new Promise((resolve) => setTimeout(resolve, 100))
      if (alive()) signal('SIGKILL')
      return true
    },
  }
}

function osSignalNumber(signal) {
  return { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGTERM: 15 }[signal] ?? 70
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main(process.argv.slice(2))
  process.exitCode = code
}
