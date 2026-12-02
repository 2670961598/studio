/**
 * heavy-test-isolation.test.mjs —— 重负载测试隔离入口自测（task-206；node --test）
 *
 * 覆盖（docs/quality/event-loop-stall-bound.md §10.5）：
 *   1) 缺省安全：nice 19 ＋ 文件级并发 min(8, 核数−1)（2–9 核机器与 vitest run 态缺省同值＝零变化）；
 *   2) 开关：SN_TEST_NICE／SN_TEST_MAX_WORKERS／SN_TEST_BG 的合法值、解除值（带告警）与非法值（exit 2）；
 *   3) 调用方显式并发上限（--maxWorkers…／VITEST_MAX_FORKS）不被覆盖；仅下界 `--min*` **不**解除封顶；
 *   4) 命令行拼装：nice → node vitest.mjs，参数原样；子进程环境只在封顶时注入；
 *   4b) 进程组分支：POSIX detached＋整组信号（负 pid）；win32 明确跳过整组逻辑（不 detached、只发主进程自身、不回收）且不崩；
 *   5) 端到端：真 wrapper → 真 vitest（临时 root）——worker 内实测优先级 ≥19（nice 增量语义）、封顶值透传、
 *      退出码原样回传；
 *   6) 孤儿守卫：vitest 独立进程组——正常退出后回收用例内遗留子进程；SIGTERM 整组转发（退出码 143，不留孤儿）。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, getPriority, tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DEFAULT_NICE,
  DEFAULT_VITEST_ENTRY,
  MAX_WORKERS_CAP,
  buildCommand,
  childEnv,
  formatBanner,
  main,
  resolveIsolation,
  vitestArgsOf,
} from './heavy-test-isolation.mjs'

const TOOL = path.resolve(import.meta.dirname, 'heavy-test-isolation.mjs')
const REPO = path.resolve(import.meta.dirname, '..', '..')
/** 必然存在的文件——充当「nice 可用」桩（自测与平台无关） */
const PRESENT = import.meta.filename
const ABSENT = path.join(REPO, '__no_such_bin__')
const base = (extra = {}) => ({ env: {}, argv: [], platform: 'linux', cpus: 10, niceBin: PRESENT, bgBin: PRESENT, ...extra })
/** 干净环境：剥掉外部可能带入的隔离/并发变量 */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_TEST_|VITEST_(MAX|MIN)_)/.test(key)))

test('缺省：nice 19 ＋ 文件级并发 min(8, 核数−1)', () => {
  for (const [cpus, workers] of [[1, 1], [2, 1], [4, 3], [8, 7], [10, 8], [64, 8]]) {
    const iso = resolveIsolation(base({ cpus }))
    assert.equal(iso.nice, DEFAULT_NICE, `cpus=${cpus}`)
    assert.equal(iso.workers, workers, `cpus=${cpus}`)
    assert.deepEqual(iso.errors, [])
    assert.deepEqual(iso.notes, [], '缺省不得有告警')
  }
  assert.equal(MAX_WORKERS_CAP, 8)
})

test('SN_TEST_NICE：解除带告警；1..19 合法；其余非法', () => {
  const off = resolveIsolation(base({ env: { SN_TEST_NICE: '0' } }))
  assert.equal(off.nice, null)
  assert.equal(off.workers, 8, '解除优先级不影响并发封顶')
  assert.equal(off.notes.length, 1)
  assert.match(off.notes[0], /00:33/)
  assert.equal(resolveIsolation(base({ env: { SN_TEST_NICE: '10' } })).nice, 10)
  for (const bad of ['20', '-1', 'abc', '']) {
    const iso = resolveIsolation(base({ env: { SN_TEST_NICE: bad } }))
    assert.equal(iso.nice, null)
    assert.equal(iso.errors.length, 1, `SN_TEST_NICE=${bad} 应判非法`)
  }
})

test('SN_TEST_MAX_WORKERS：0＝不封顶（告警）；正整数＝固定；其余非法', () => {
  const uncapped = resolveIsolation(base({ env: { SN_TEST_MAX_WORKERS: '0' } }))
  assert.equal(uncapped.workers, null)
  assert.equal(uncapped.nice, DEFAULT_NICE, '解除封顶不影响优先级')
  assert.equal(uncapped.notes.length, 1)
  for (const [raw, workers] of [['1', 1], ['3', 3], ['32', 32]]) {
    assert.equal(resolveIsolation(base({ env: { SN_TEST_MAX_WORKERS: raw } })).workers, workers)
  }
  for (const bad of ['-3', '1.5', 'abc', '']) {
    assert.equal(resolveIsolation(base({ env: { SN_TEST_MAX_WORKERS: bad } })).errors.length, 1, `SN_TEST_MAX_WORKERS=${bad} 应判非法`)
  }
})

test('调用方显式给定并发上限时不覆盖；仅下界 --min* 不解除封顶', () => {
  for (const argv of [['--maxWorkers=4'], ['--maxWorkers', '4'], ['--maxForks=2'], ['--maxThreads=3']]) {
    const iso = resolveIsolation(base({ argv }))
    assert.equal(iso.workers, null, argv.join(' '))
    assert.equal(iso.nice, DEFAULT_NICE, '并发显式给定不影响优先级')
    assert.match(iso.notes.at(-1), /显式给定并发上限/)
  }
  // --min* 是下界：与上限封顶不冲突，封顶照旧（此前误把 --minThreads=1 当作显式上限而解除封顶）
  for (const argv of [['--minThreads=1'], ['--minWorkers=4'], ['--minWorkers', '4'], ['--minForks=2']]) {
    const iso = resolveIsolation(base({ argv }))
    assert.equal(iso.workers, 8, `仅下界不得解除封顶：${argv.join(' ')}`)
    assert.equal(iso.nice, DEFAULT_NICE)
    assert.deepEqual(iso.notes, [], '下界不产生告警')
  }
  for (const key of ['VITEST_MAX_FORKS', 'VITEST_MAX_THREADS']) {
    const iso = resolveIsolation(base({ env: { [key]: '3' } }))
    assert.equal(iso.workers, null, key)
    assert.match(iso.notes.at(-1), new RegExp(key))
  }
  assert.equal(resolveIsolation(base({ env: { VITEST_MIN_FORKS: '2' } })).workers, 8, 'VITEST_MIN_* 是下界，不解除封顶')
  assert.equal(resolveIsolation(base({ argv: ['run', '--config', 'x.ts'] })).workers, 8, '无关参数不影响封顶')
})

test('nice 不可用（win32／缺 nice）：只封顶并发并如实标注', () => {
  for (const extra of [{ platform: 'win32' }, { niceBin: ABSENT }]) {
    const iso = resolveIsolation(base(extra))
    assert.equal(iso.nice, null)
    assert.equal(iso.workers, 8)
    assert.equal(iso.notes.length, 1)
    assert.match(iso.notes[0], /只封顶并发/)
  }
})

test('SN_TEST_BG：darwin 合法；其它平台／非法值判错；缺省关', () => {
  assert.equal(resolveIsolation(base({ env: {} })).bg, false)
  assert.equal(resolveIsolation(base({ env: { SN_TEST_BG: '0' } })).bg, false)
  assert.equal(resolveIsolation(base({ platform: 'darwin', env: { SN_TEST_BG: '1' } })).bg, true)
  assert.equal(resolveIsolation(base({ platform: 'darwin', niceBin: ABSENT, env: { SN_TEST_BG: '1' } })).nice, null, 'BG 与 nice 独立')
  assert.equal(resolveIsolation(base({ platform: 'darwin', bgBin: ABSENT, env: { SN_TEST_BG: '1' } })).errors.length, 1)
  assert.equal(resolveIsolation(base({ env: { SN_TEST_BG: '1' } })).errors.length, 1, 'linux 不支持 taskpolicy')
  assert.equal(resolveIsolation(base({ platform: 'darwin', env: { SN_TEST_BG: 'yes' } })).errors.length, 1)
})

test('命令行拼装与环境注入：nice → node vitest.mjs，参数原样；只在封顶时注入', () => {
  assert.deepEqual(vitestArgsOf(['vitest', 'run', '--config', 'c.ts']), ['run', '--config', 'c.ts'])
  assert.deepEqual(vitestArgsOf(['run']), ['run'])
  const args = ['run', '--config', 'vitest.v2.config.ts']
  const full = resolveIsolation(base({ platform: 'darwin', env: { SN_TEST_BG: '1' } }))
  assert.deepEqual(buildCommand({ isolation: full, args, execPath: 'node', vitestEntry: 'V', niceBin: 'N', bgBin: 'B' }), ['B', '-b', 'N', '-n', '19', 'node', 'V', ...args])
  const plain = resolveIsolation(base())
  assert.deepEqual(buildCommand({ isolation: plain, args, execPath: 'node', vitestEntry: 'V', niceBin: 'N' }), ['N', '-n', '19', 'node', 'V', ...args])
  const off = resolveIsolation(base({ env: { SN_TEST_NICE: '0', SN_TEST_MAX_WORKERS: '0' } }))
  assert.deepEqual(buildCommand({ isolation: off, args, execPath: 'node', vitestEntry: 'V', niceBin: 'N' }), ['node', 'V', ...args], '双解除＝裸 vitest')
  const envBase = { PATH: '/bin' }
  assert.deepEqual(childEnv({ isolation: plain, base: envBase }), { PATH: '/bin', VITEST_MAX_FORKS: '8', VITEST_MAX_THREADS: '8' })
  assert.equal(childEnv({ isolation: off, base: envBase }), envBase, '不封顶＝原环境对象（零改动）')
  assert.equal(formatBanner(plain, args, 10), `[heavy-test-isolation] nice=19 workers=8（cpus=10） ｜ vitest ${args.join(' ')}`)
  assert.match(formatBanner(off, args, 10), /nice=off workers=uncapped/)
})

test('CLI：无参 exit 2；--help exit 0；非法开关 exit 2；缺 vitest 入口 exit 2', async () => {
  assert.equal(await main([], { deps: {} }), 2)
  assert.equal(await main(['--help'], { deps: {} }), 0)
  const bad = await main(['vitest', 'run'], { deps: { resolve: { env: { SN_TEST_NICE: '42' }, niceBin: PRESENT } } })
  assert.equal(bad, 2, '写错开关不得静默放行')
  assert.equal(await main(['vitest', 'run'], { deps: { vitestEntry: ABSENT, resolve: { niceBin: PRESENT } } }), 2)
})

/** 假 spawn：记录命令行与选项，返回可编程假子进程（pid 固定、kill 记录、exit 在宏任务内触发） */
function fakeSpawnHost(exitCode) {
  const spawned = []
  const spawnFake = (cmd, argv, opts) => {
    const child = new EventEmitter()
    child.pid = 4242
    child.kills = []
    child.kill = (sig) => { child.kills.push(sig); return true }
    spawned.push({ cmd, argv, opts, child })
    setImmediate(() => child.emit('exit', exitCode, null))
    return child
  }
  return { spawned, spawnFake }
}

test('进程组分支：POSIX detached＋信号走负 pid 整组；win32 明确跳过整组逻辑且不崩', async (t) => {
  const realKill = process.kill
  const realWrite = process.stderr.write
  t.after(() => { process.kill = realKill; process.stderr.write = realWrite })
  const killCalls = []
  // 信号 0（存活探测）一律抛 ESRCH＝「组内无残留」（reap 不等待）；真信号只记录并视为送达——自测不真发信号
  process.kill = (pid, sig) => {
    killCalls.push([pid, sig])
    if (sig === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
    return true
  }
  const runArm = async (platform, exitCode) => {
    let stderr = ''
    process.stderr.write = (chunk) => { stderr += chunk; return true }
    const host = fakeSpawnHost(exitCode)
    const handlers = []
    const code = await main(['vitest', 'run'], { deps: { resolve: { platform, niceBin: PRESENT, cpus: 10 }, spawn: host.spawnFake, onSignal: (h) => handlers.push(h) } })
    process.stderr.write = realWrite
    return { code, stderr, host, handlers }
  }
  // POSIX：detached、信号按负 pid 整组转发、不回退子进程自身
  const posix = await runArm('linux', 0)
  assert.equal(posix.code, 0)
  assert.equal(posix.host.spawned[0].opts.detached, true)
  assert.equal(posix.handlers.length, 1)
  killCalls.length = 0
  posix.handlers[0]('SIGTERM')
  assert.deepEqual(killCalls, [[-4242, 'SIGTERM']])
  assert.deepEqual(posix.host.spawned[0].child.kills, [], '组信号未被拒时不回退子进程自身')
  // win32：旧实现 group=null → group.child TypeError（进程直接崩）；现＝不 detached、不碰负 pid、只发主进程自身、退出码照传
  const win = await runArm('win32', 7)
  assert.equal(win.code, 7, 'win32 退出码原样回传')
  assert.equal(win.host.spawned[0].opts.detached, false, 'win32 不 detached')
  assert.match(win.stderr, /win32：不起独立进程组/)
  assert.equal(win.handlers.length, 1)
  killCalls.length = 0
  win.handlers[0]('SIGINT')
  assert.deepEqual(killCalls, [], 'win32 不碰负 pid')
  assert.deepEqual(win.host.spawned[0].child.kills, ['SIGINT'], 'win32：信号只发 vitest 主进程自身')
})

/** 临时 root：node_modules 软链到仓内（用例内 `import "vitest"` 可解析），返回 { dir, run } */
function vitestSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sn-heavy-iso-'))
  symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  const run = (file) => spawnSync(process.execPath, [TOOL, 'vitest', 'run', '--root', dir, file], { encoding: 'utf8', env: cleanEnv() })
  return { dir, run }
}

test('端到端：真 wrapper → 真 vitest——worker 内优先级 19、封顶值透传、exit 0', { timeout: 60_000 }, (t) => {
  const { dir, run } = vitestSandbox()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    path.join(dir, 'prio.test.mjs'),
    [
      "import os from 'node:os'",
      "import { expect, test } from 'vitest'",
      "test('worker 继承隔离策略', () => {",
      "  console.log(`[e2e-worker] prio=${os.getPriority()} forks=${process.env.VITEST_MAX_FORKS ?? 'unset'}`)",
      '  expect(os.getPriority()).toBeGreaterThanOrEqual(19)',
      "  expect(process.env.VITEST_MAX_FORKS).toBeDefined()",
      '})',
      '',
    ].join('\n'),
  )
  const result = run('prio.test.mjs')
  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`)
  const expectedWorkers = String(Math.min(MAX_WORKERS_CAP, Math.max(1, availableParallelism() - 1)))
  assert.match(result.stderr, new RegExp(`^\\[heavy-test-isolation\\] nice=19 workers=${expectedWorkers}（cpus=\\d+） ｜ vitest run`, 'm'))
  // nice -n 19 是增量语义：在调用方优先级上再降 19、钳到上限（darwin 20／其它 19）；本自测若已被 nice 则实测 20
  const expectedPrio = Math.min(getPriority() + DEFAULT_NICE, process.platform === 'darwin' ? 20 : DEFAULT_NICE)
  assert.match(result.stdout, new RegExp(`\\[e2e-worker\\] prio=${expectedPrio} forks=${expectedWorkers}`), 'worker 进程实测：优先级与封顶值均已到位')
})

test('端到端：红测试退出码原样回传（不吞红、不改语义）', { timeout: 60_000 }, (t) => {
  const { dir, run } = vitestSandbox()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'red.test.mjs'), "import { expect, test } from 'vitest'\ntest('红', () => { expect(1).toBe(2) })\n")
  const result = run('red.test.mjs')
  assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`)
  assert.match(result.stdout, /1 failed/)
})

test('入口常量指向仓内 vitest bin', () => {
  assert.equal(DEFAULT_VITEST_ENTRY, path.join(REPO, 'node_modules', 'vitest', 'vitest.mjs'))
})

/** 起一个「没人回收」的孙进程并把 pid 写入 pidFile 的用例文件（模拟用例内 spawn 的 daemon／卡住的 worker） */
function writeLeakyTest(dir, file, pidFile, holdMs) {
  writeFileSync(
    path.join(dir, file),
    [
      "import { spawn } from 'node:child_process'",
      "import fs from 'node:fs'",
      "import { test } from 'vitest'",
      "test('用例内起子进程且不回收', async () => {",
      "  const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
      '  p.unref()',
      `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(p.pid))`,
      holdMs > 0 ? `  await new Promise((r) => setTimeout(r, ${holdMs}))` : '',
      '})',
      '',
    ].join('\n'),
  )
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

test('孤儿守卫：vitest 正常退出后，用例内遗留的子进程被回收', { timeout: 60_000 }, (t) => {
  const { dir, run } = vitestSandbox()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pidFile = path.join(dir, 'leak.pid')
  writeLeakyTest(dir, 'leak.test.mjs', pidFile, 0)
  const result = run('leak.test.mjs')
  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`)
  assert.match(result.stderr, /已回收 vitest 退出后仍在跑的残留子进程/)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.equal(alive(pid), false, `孙进程 ${pid} 应已被回收`)
})

test('孤儿守卫：SIGTERM 整组转发——vitest main／worker／用例内子进程一并退出，退出码非零回传', { timeout: 60_000 }, async (t) => {
  const { dir } = vitestSandbox()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pidFile = path.join(dir, 'leak.pid')
  writeLeakyTest(dir, 'slow.test.mjs', pidFile, 60_000)
  const wrapper = spawn(process.execPath, [TOOL, 'vitest', 'run', '--root', dir, 'slow.test.mjs'], { env: cleanEnv() })
  t.after(() => { if (wrapper.exitCode === null) wrapper.kill('SIGKILL') })
  let stderr = ''
  wrapper.stderr.on('data', (d) => { stderr += d })
  // 等孙进程 pid 落盘（用例已在跑）再发信号，避免拍在 vitest 启动段上
  const deadline = Date.now() + 40_000
  while (Date.now() < deadline && !existsSync(pidFile)) await new Promise((r) => setTimeout(r, 100))
  assert.ok(existsSync(pidFile), `用例未起（stderr=${stderr}）`)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.equal(alive(pid), true, '孙进程应在跑（守卫才有回收对象）')
  wrapper.kill('SIGTERM')
  const status = await new Promise((resolve) => wrapper.once('exit', (code, signal) => resolve(code ?? (signal ? 128 : -1))))
  // vitest 自身对 SIGTERM 的收口有两种结果：被信号终止（143）或自行退出（1）——都非零、都原样回传
  assert.ok(status === 143 || status === 1, `退出码应非零回传，实得 ${status}（stderr=${stderr}）`)
  // 信号投递异步：有界等待孙进程消失
  for (const until = Date.now() + 3000; alive(pid) && Date.now() < until;) await new Promise((r) => setTimeout(r, 50))
  assert.equal(alive(pid), false, `孙进程 ${pid} 应随进程组退出（不留孤儿）`)
})
