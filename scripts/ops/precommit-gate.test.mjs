/**
 * precommit-gate.test.mjs —— 提交前硬闸自测（task-207 P1；node --test）
 *
 * 覆盖：
 *   1) 计划：默认 scan→v0-doc-check；可选步缺省关、开关后按序追加；argv 用本进程 node 直指仓内脚本；
 *      可选步与 package.json 脚本同义（漂移即红）；
 *   2) judgeScan 纯函数矩阵：仅 exit 0 ∧ ok:true ∧ newHits=[] 通过；
 *   3) mock 子进程：绿路径／scan 红路径（含 exit 0 但结论不净的 12-03 同型）／v0 红路径／可选步红路径／
 *      spawn 失败／顺序短路／信号中断／stdio 口径／用法；
 *   4) 真进程：仓内默认步真跑应绿；--repo 夹具下真 scan 判负＋短路、v0 桩红路径。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test, { after } from 'node:test'
import { OPTIONAL, buildPlan, judgeExit, judgeScan, main } from './precommit-gate.mjs'

const TOOL = path.join(import.meta.dirname, 'precommit-gate.mjs')
const REPO = path.resolve(import.meta.dirname, '..', '..')
const SCAN_OK = `${JSON.stringify({ root: '<repo>', strict: false, ok: true, rules: ['r'], newHits: [], baselineHits: [], staleBaseline: 0 })}\n`
const HIT = { file: 'docs/x.md', rule: 'host-absolute-path', line: 3, valueHash: '0123456789abcdef' }
const dirty = (over = {}) => `${JSON.stringify({ ok: false, newHits: [HIT], ...over })}\n`
const roots = []
after(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** 假 spawn：按序返回预编程子进程（code／stdout／error）；记录 argv 与选项；hang=true 时不自动结束 */
function fakeHost(scripts) {
  const spawned = []
  const spawn = (cmd, argv, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.kills = []
    child.kill = (sig) => {
      child.kills.push(sig)
      return true
    }
    spawned.push({ cmd, argv, opts, child })
    const script = scripts[spawned.length - 1] ?? {}
    if (script.hang !== true) {
      setImmediate(() => {
        if (script.error !== undefined) {
          child.emit('error', script.error)
          return
        }
        if (script.stdout !== undefined) child.stdout.emit('data', script.stdout)
        child.emit('close', script.code ?? 0, script.signal ?? null)
      })
    }
    return child
  }
  return { spawned, spawn }
}

/** 跑 main（mock 子进程）：收集输出；返回 { code, out, err, host, handlers } */
async function runGate(argv, scripts) {
  const out = []
  const err = []
  const handlers = []
  const host = fakeHost(scripts)
  const code = await main(argv, {
    deps: { spawn: host.spawn, write: (text) => out.push(text), writeErr: (text) => err.push(text), onSignal: (h) => handlers.push(h) },
  })
  return { code, out: out.join(''), err: err.join(''), host, handlers }
}

test('计划：默认 scan→v0-doc-check；可选步缺省关、开关后按序追加；子进程用本进程 node 直指仓内脚本', () => {
  const base = buildPlan({ repo: '/r', execPath: 'NODE' })
  assert.deepEqual(base.map((step) => step.id), ['scan-repo-secrets', 'v0-doc-check'])
  assert.deepEqual(base[0].argv, ['NODE', path.join('/r', 'scripts', 'scan-repo-secrets.mjs'), '--json'])
  assert.equal(base[0].capture, true, 'scan 步需捕获 stdout 供硬解析')
  assert.deepEqual(base[1].argv, ['NODE', path.join('/r', 'scripts', 'verify', 'v0-doc-check.mjs')])
  const full = buildPlan({ repo: '/r', execPath: 'NODE', withTypecheck: true, withBoundaries: true })
  assert.deepEqual(full.map((step) => step.id), ['scan-repo-secrets', 'v0-doc-check', 'typecheck', 'guard:boundaries'])
  assert.deepEqual(full[2].argv, ['NODE', path.join('/r', 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'])
  assert.deepEqual(full[3].argv, ['NODE', path.join('/r', 'scripts', 'guards', 'boundaries.mjs')])
  assert.deepEqual(buildPlan({ withTypecheck: true }).map((step) => step.id), ['scan-repo-secrets', 'v0-doc-check', 'typecheck'], '单开一个不带入另一个')
  assert.equal(buildPlan()[0].argv[0], process.execPath)
})

test('可选步与 package.json 脚本同义（漂移即红：改脚本须同步闸）', () => {
  const scripts = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts
  assert.equal(scripts.typecheck, 'tsc --noEmit')
  assert.equal(scripts['guard:boundaries'], 'node scripts/guards/boundaries.mjs')
  assert.equal(scripts.precommit, `node ${path.relative(REPO, TOOL).split(path.sep).join('/')}`, 'package.json 的 precommit 入口指向本闸')
  assert.deepEqual(Object.values(OPTIONAL), ['--with-typecheck', '--with-boundaries'])
})

test('judgeScan：仅 exit 0 ∧ ok:true ∧ newHits=[] 通过；其余一律判负并给原因', () => {
  assert.deepEqual(judgeScan({ code: 0, signal: null, stdout: SCAN_OK }), { ok: true, reason: 'ok:true 且 newHits=0' })
  assert.equal(judgeScan({ code: 0, signal: null, stdout: `noise\n${SCAN_OK}` }).ok, true, '取 stdout 末行')
  // 12-03 同型：结论说了有新命中，exit 0 也不得放行
  const exit0Dirty = judgeScan({ code: 0, signal: null, stdout: dirty() })
  assert.equal(exit0Dirty.ok, false)
  assert.match(exit0Dirty.reason, /newHits=1/)
  assert.match(exit0Dirty.reason, /docs\/x\.md:3 \[host-absolute-path\] 指纹 0123456789abcdef/)
  assert.equal(judgeScan({ code: 0, signal: null, stdout: dirty({ ok: true }) }).ok, false, 'ok:true 却仍列新命中＝矛盾')
  // exit≠0：JSON 说干净也不采信（exit 与结论矛盾，不偏向任何一方）
  const exit1 = judgeScan({ code: 1, signal: null, stdout: SCAN_OK })
  assert.equal(exit1.ok, false)
  assert.match(exit1.reason, /exit 1/)
  assert.equal(judgeScan({ code: 1, signal: null, stdout: dirty() }).ok, false)
  // 不可采信：空输出／非 JSON／缺字段／非对象／类型不符
  const untrusted = ['', 'not json\n', JSON.stringify({ ok: true }), JSON.stringify({ newHits: [] }), '42', JSON.stringify({ ok: 'true', newHits: [] }), JSON.stringify({ ok: true, newHits: null })]
  for (const stdout of untrusted) {
    const verdict = judgeScan({ code: 0, signal: null, stdout })
    assert.equal(verdict.ok, false, `stdout=${stdout}`)
    assert.match(verdict.reason, /不可采信|不满足/)
  }
  assert.match(judgeScan({ code: null, signal: 'SIGKILL', stdout: '' }).reason, /SIGKILL/)
  assert.match(judgeScan({ code: null, signal: null, error: new Error('spawn scan ENOENT'), stdout: '' }).reason, /无法启动：spawn scan ENOENT/)
})

test('mock 绿路径：两步 PASS、exit 0；可选步明示未跑；scan 捕获＋转发、其余 stdio 继承', async () => {
  const run = await runGate([], [{ stdout: SCAN_OK }, {}])
  assert.equal(run.code, 0, run.out)
  assert.match(run.out, /\[PASS\] scan-repo-secrets（\d+ms）ok:true 且 newHits=0/)
  assert.match(run.out, /\[PASS\] v0-doc-check（\d+ms）exit 0/)
  assert.match(run.out, /precommit-gate PASS 2\/2/)
  assert.match(run.out, /未跑可选步：--with-typecheck --with-boundaries/)
  assert.doesNotMatch(run.out, /\[SKIP\]|\[FAIL\]/)
  assert.equal(run.host.spawned.length, 2)
  assert.deepEqual(run.host.spawned[0].argv, [path.join(REPO, 'scripts', 'scan-repo-secrets.mjs'), '--json'])
  assert.equal(run.host.spawned[0].cmd, process.execPath, '无 shell：直接起本进程 node')
  assert.equal(run.host.spawned[0].opts.cwd, REPO)
  assert.deepEqual(run.host.spawned[0].opts.stdio, ['ignore', 'pipe', 'inherit'], 'scan 步 stdout 捕获')
  assert.ok(run.out.includes(SCAN_OK.trim()), 'scan 的 stdout 原样转发，不吞输出')
  assert.equal(run.host.spawned[1].opts.stdio, 'inherit', '其余步骤 stdio 继承')
})

test('scan 红路径：exit 1 且列出新命中；v0 不再 spawn（顺序短路）；exit 1', async () => {
  const run = await runGate([], [{ code: 1, stdout: dirty() }])
  assert.equal(run.code, 1)
  assert.match(run.out, /\[FAIL\] scan-repo-secrets（\d+ms）scan exit 1（结论 ok=false）/)
  assert.match(run.out, /新命中 1 条：docs\/x\.md:3 \[host-absolute-path\]/)
  assert.equal(run.host.spawned.length, 1, '首个失败后不得再起子进程')
  assert.match(run.out, /\[SKIP\] v0-doc-check  前序失败，短路未跑/)
  assert.match(run.out, /precommit-gate FAIL 0\/2/)
  assert.match(run.out, /未通过：scan-repo-secrets、v0-doc-check/)
  // 12-03 同型：scan exit 0 但 newHits=1 → 仍判负短路（不靠目测、不靠 exit code）
  const twin = await runGate([], [{ code: 0, stdout: dirty() }])
  assert.equal(twin.code, 1, twin.out)
  assert.match(twin.out, /\[FAIL\] scan-repo-secrets（\d+ms）scan exit 0 但结论不满足/)
  assert.equal(twin.host.spawned.length, 1)
  // 输出不是 JSON：无法证明通过 → 判负
  const garbage = await runGate([], [{ code: 0, stdout: 'oops\n' }])
  assert.equal(garbage.code, 1)
  assert.match(garbage.out, /stdout 末行不是合法 JSON/)
  assert.equal(garbage.host.spawned.length, 1)
})

test('v0 红路径：scan 绿后 v0 exit 1 → exit 1；已启用的可选步短路不跑', async () => {
  const run = await runGate([OPTIONAL.typecheck, OPTIONAL.boundaries], [{ stdout: SCAN_OK }, { code: 1 }, {}])
  assert.equal(run.code, 1, run.out)
  assert.match(run.out, /\[PASS\] scan-repo-secrets/)
  assert.match(run.out, /\[FAIL\] v0-doc-check（\d+ms）exit 1/)
  assert.equal(run.host.spawned.length, 2)
  assert.match(run.out, /\[SKIP\] typecheck  前序失败，短路未跑/)
  assert.match(run.out, /\[SKIP\] guard:boundaries  前序失败，短路未跑/)
  assert.match(run.out, /precommit-gate FAIL 1\/4/)
  assert.doesNotMatch(run.out, /未跑可选步/, '开关已给：不得把短路说成「未启用」')
})

test('可选步：开关后全绿 4/4；typecheck exit 2 → FAIL 且 boundaries 短路；单开只明示另一个未跑', async () => {
  const green = await runGate([OPTIONAL.typecheck, OPTIONAL.boundaries], [{ stdout: SCAN_OK }, {}, {}, {}])
  assert.equal(green.code, 0, green.out)
  assert.match(green.out, /precommit-gate PASS 4\/4/)
  assert.doesNotMatch(green.out, /未跑可选步/)
  assert.equal(green.host.spawned.length, 4)
  const red = await runGate([OPTIONAL.boundaries, OPTIONAL.typecheck], [{ stdout: SCAN_OK }, {}, { code: 2 }, {}])
  assert.equal(red.code, 1)
  assert.match(red.out, /\[FAIL\] typecheck（\d+ms）exit 2/)
  assert.equal(red.host.spawned.length, 3)
  assert.match(red.out, /\[SKIP\] guard:boundaries  前序失败，短路未跑/)
  const onlyBoundaries = await runGate([OPTIONAL.boundaries], [{ stdout: SCAN_OK }, {}, {}])
  assert.equal(onlyBoundaries.code, 0)
  assert.match(onlyBoundaries.out, /precommit-gate PASS 3\/3/)
  assert.match(onlyBoundaries.out, /未跑可选步：--with-typecheck（加开关才跑；不等于已过）/)
})

test('spawn 失败（无法启动）→ 判负不崩；judgeExit 矩阵', async () => {
  const run = await runGate([OPTIONAL.typecheck], [{ stdout: SCAN_OK }, {}, { error: new Error('spawn tsc ENOENT') }])
  assert.equal(run.code, 1)
  assert.match(run.out, /\[FAIL\] typecheck（\d+ms）无法启动：spawn tsc ENOENT/)
  assert.equal(run.host.spawned.length, 3)
  const firstStep = await runGate([], [{ error: new Error('spawn scan ENOENT') }])
  assert.equal(firstStep.code, 1)
  assert.match(firstStep.out, /\[FAIL\] scan-repo-secrets（\d+ms）无法启动：spawn scan ENOENT/)
  assert.equal(firstStep.host.spawned.length, 1, 'scan 起不来也不得继续往下跑')
  assert.deepEqual(judgeExit({ code: 0, signal: null }), { ok: true, reason: 'exit 0' })
  assert.deepEqual(judgeExit({ code: 3, signal: null }), { ok: false, reason: 'exit 3' })
  assert.match(judgeExit({ code: null, signal: 'SIGKILL' }).reason, /SIGKILL/)
})

test('信号：SIGTERM 转发给在跑子进程、按失败计（不报 PASS）、后续步 SKIP', async () => {
  const out = []
  const host = fakeHost([{ hang: true }])
  const handlers = []
  const pending = main([], { deps: { spawn: host.spawn, write: (text) => out.push(text), onSignal: (h) => handlers.push(h) } })
  assert.equal(host.spawned.length, 1, 'main 同步起首个子进程')
  assert.equal(handlers.length, 2, '登记 SIGINT 与 SIGTERM')
  handlers.at(-1)('SIGTERM')
  assert.deepEqual(host.spawned[0].child.kills, ['SIGTERM'], '信号转发给在跑子进程')
  host.spawned[0].child.emit('close', 0, null) // 子进程即便报 exit 0，中断也不算过
  assert.equal(await pending, 1)
  const text = out.join('')
  assert.match(text, /\[FAIL\] scan-repo-secrets（\d+ms）被 SIGTERM 中断/)
  assert.match(text, /\[SKIP\] v0-doc-check  被 SIGTERM 中断，未跑/)
  assert.match(text, /precommit-gate FAIL 0\/2/)
  assert.doesNotMatch(text, /\[PASS\]/)
})

test('用法：未知参数／--repo 缺值 exit 2（stderr 给用法、不起子进程）；--help exit 0', async () => {
  for (const argv of [['--with-scan'], ['--repo'], ['--repo', '--with-typecheck']]) {
    const run = await runGate(argv, [])
    assert.equal(run.code, 2, argv.join(' '))
    assert.match(run.err, /用法：node scripts\/ops\/precommit-gate\.mjs/)
    assert.equal(run.host.spawned.length, 0)
  }
  const help = await runGate(['--help'], [])
  assert.equal(help.code, 0)
  assert.match(help.out, /退出码：0=/)
})

// ───────────────────────────── 真进程（真 spawn、真 scan） ─────────────────────────────

const runReal = (args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: REPO, encoding: 'utf8' })

test('真跑（仓内默认步）：exit 0，scan 与 v0-doc-check 皆 PASS', { timeout: 60_000 }, () => {
  const result = runReal([])
  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`)
  assert.match(result.stdout, /\[PASS\] scan-repo-secrets（\d+ms）ok:true 且 newHits=0/)
  assert.match(result.stdout, /\[PASS\] v0-doc-check（\d+ms）exit 0/)
  assert.match(result.stdout, /\[v0-doc-check\] OK/, 'v0 输出经继承透出')
  assert.match(result.stdout, /precommit-gate PASS 2\/2/)
  assert.match(result.stdout, /未跑可选步：--with-typecheck --with-boundaries/)
})

/** 夹具仓：拷**真** scan；v0 用桩（落标记文件、打印一行、按 v0Exit 退出）；plant=true 植入伪凭证 */
function fixture({ plant = false, v0Exit = 0 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sn-precommit-'))
  roots.push(dir)
  mkdirSync(path.join(dir, 'scripts', 'verify'), { recursive: true })
  copyFileSync(path.join(REPO, 'scripts', 'scan-repo-secrets.mjs'), path.join(dir, 'scripts', 'scan-repo-secrets.mjs'))
  const marker = path.join(dir, 'v0-was-run')
  writeFileSync(
    path.join(dir, 'scripts', 'verify', 'v0-doc-check.mjs'),
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, '1')\nconsole.log('[stub-v0] ran')\nprocess.exit(${v0Exit})\n`,
  )
  if (plant) {
    // 伪凭证运行时拼接——本文件源码不得自命中 scan 规则
    const fake = ['ghp_', 'q7'.repeat(12)].join('')
    writeFileSync(path.join(dir, 'leaked.txt'), `leak=${fake}\n`)
  }
  return { dir, marker }
}

test('真进程 scan 红路径：夹具植入伪凭证 → 真 scan 判负、列位置与规则不回显值；v0 未被调起（短路）', { timeout: 60_000 }, () => {
  const { dir, marker } = fixture({ plant: true })
  const result = runReal(['--repo', dir])
  assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`)
  assert.match(result.stdout, /\[FAIL\] scan-repo-secrets（\d+ms）scan exit 1/)
  assert.match(result.stdout, /leaked\.txt:1 \[provider-token\] 指纹 [0-9a-f]{16}/)
  assert.doesNotMatch(result.stdout, /q7q7/, '值不回显：只报位置／规则／指纹')
  assert.match(result.stdout, /\[SKIP\] v0-doc-check  前序失败，短路未跑/)
  assert.equal(existsSync(marker), false, 'v0 桩不得被调起')
  assert.match(result.stdout, /precommit-gate FAIL 0\/2/)
})

test('真进程 v0 红路径：夹具干净 → 真 scan 绿；v0 桩 exit 1 → exit 1，子进程输出透出', { timeout: 60_000 }, () => {
  const { dir, marker } = fixture({ v0Exit: 1 })
  const result = runReal(['--repo', dir])
  assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`)
  assert.match(result.stdout, /\[PASS\] scan-repo-secrets（\d+ms）ok:true 且 newHits=0/)
  assert.match(result.stdout, /\[stub-v0\] ran/, '子进程 stdout 经继承透出')
  assert.match(result.stdout, /\[FAIL\] v0-doc-check（\d+ms）exit 1/)
  assert.equal(existsSync(marker), true)
  assert.match(result.stdout, /precommit-gate FAIL 1\/2/)
})
