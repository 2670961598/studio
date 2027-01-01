/**
 * deploy-log.test —— LOCAL-2406 方案 A：部署事件流默认开启与 state 双通道对齐
 *
 * 覆盖：默认 <部署树>.deploy.log / --log none / 显式 --log；成功终态字段与 state 一致（§4.4–§4.5）；
 * 写失败 stderr+json 可见且不改部署结果；deploy-failed / health-failed-rollback 终态恰 1 行；
 * status 读取入口 log.lastEvent 与 live.pidStale；channel-reopened 首行声明。
 * 隔离：临时 git 仓/部署树 + 假 launchctl + 假 healthz（不触生产/不写主工作区）。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

const HERE = import.meta.dirname
const DEPLOY = path.join(HERE, 'deploy.mjs')
const TERMINAL = new Set(['deploy-done', 'health-failed-rollback', 'deploy-failed'])
const roots = []
const servers = []
after(() => {
  for (const s of servers.splice(0)) s.close()
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function tempRoot() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sn-deploy-log-'))
  roots.push(dir)
  return dir
}

function run(cmd, args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...(env ?? {}) } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.once('error', reject)
    child.once('exit', (status) => resolve({ status, stdout, stderr }))
  })
}

function gitSync(repo, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.once('error', reject)
    child.once('exit', (status) => (status === 0 ? resolve(out.trim()) : reject(new Error(`git ${args.join(' ')}：${err || out}`))))
  })
}

function tempRepo(root) {
  const repo = path.join(root, 'repo')
  mkdirSync(path.join(repo, 'apps/boot/src'), { recursive: true })
  mkdirSync(path.join(repo, 'apps/daemon/src'), { recursive: true })
  mkdirSync(path.join(repo, 'scripts'), { recursive: true })
  writeFileSync(path.join(repo, 'package.json'), '{"name":"deploy-log-fixture","private":true}\n')
  writeFileSync(path.join(repo, 'apps/boot/src/main.ts'), '// base\n')
  writeFileSync(path.join(repo, 'apps/daemon/src/index.ts'), '// entry\n')
  writeFileSync(path.join(repo, 'scripts/guardian.mjs'), '// guardian\n')
  return repo
}

async function initRepo(root) {
  const repo = tempRepo(root)
  await gitSync(repo, ['init', '-q'])
  await gitSync(repo, ['config', 'user.email', 'deploy-log@studio-next.invalid'])
  await gitSync(repo, ['config', 'user.name', 'deploy-log'])
  await gitSync(repo, ['add', '-A'])
  await gitSync(repo, ['commit', '-qm', 'base'])
  const base = await gitSync(repo, ['rev-parse', 'HEAD'])
  writeFileSync(path.join(repo, 'apps/boot/src/main.ts'), '// target\n')
  await gitSync(repo, ['add', '-A'])
  await gitSync(repo, ['commit', '-qm', 'target'])
  const target = await gitSync(repo, ['rev-parse', 'HEAD'])
  const tree = await gitSync(repo, ['rev-parse', `${target}^{tree}`])
  return { repo, base, target, tree }
}

async function cloneDeploy(repo, commit, root) {
  const deploy = path.join(root, 'deploy')
  await run('git', ['clone', '-q', repo, deploy], root)
  await gitSync(deploy, ['checkout', '-q', '--detach', commit])
  return deploy
}

function seedState(statePath, deploy, repo, commit, tree) {
  writeFileSync(statePath, `${JSON.stringify({
    schema: 'studio-next/deploy-state/v1', status: 'active', deployedAt: new Date(0).toISOString(),
    targetCommit: commit, tree, previousCommit: null, deployDir: deploy, repo,
    ref: commit, depsInstalled: false, launchdLabel: 'io.studionext.daemon',
    health: { ok: true, pid: 1, previousPid: null, waitedMs: 1, probes: 1 },
  }, null, 2)}\n`)
}

function fakeLaunchctl(root) {
  const bin = path.join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(path.join(bin, 'launchctl'), '#!/bin/sh\nexit 0\n')
  chmodSync(path.join(bin, 'launchctl'), 0o755)
  return bin
}

/** 假 healthz：前 2 次返回 oldPid（部署前探测+首轮），之后返回 currentPid（可改，模拟非部署重启 pid） */
function fakeHealth(oldPid, newPid) {
  let hits = 0
  let currentPid = newPid
  const server = createServer((_req, res) => {
    hits += 1
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, pid: hits <= 2 ? oldPid : currentPid }))
  })
  servers.push(server)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/healthz`,
        setPid: (pid) => { currentPid = pid },
      })
    })
  })
}

function eventsOf(logPath) {
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function terminalEvents(logPath) {
  return eventsOf(logPath).filter((e) => TERMINAL.has(e.event))
}

function deployArgs(env, extra) {
  return [
    DEPLOY, 'deploy', '--repo', env.repo, '--deploy', env.deploy,
    '--ref', env.target, '--state', env.statePath, '--skip-install',
    '--health-url', env.health.url, '--health-timeout-ms', '8000', '--health-soak-ms', '0',
    '--relax-gate', 'test', '--daemon-log', 'none', ...extra, '--json',
  ]
}

async function envWithHealth(label) {
  const root = tempRoot()
  const { repo, base, target, tree } = await initRepo(root)
  const deploy = await cloneDeploy(repo, base, root)
  const statePath = path.join(root, 'state.json')
  seedState(statePath, deploy, repo, base, tree)
  const bin = fakeLaunchctl(root)
  const health = await fakeHealth(41001, 41002)
  return { root, repo, base, target, tree, deploy, statePath, bin, health, label }
}

function runDeploy(env, extra = []) {
  return run(process.execPath, deployArgs(env, extra), env.root, { PATH: `${env.bin}:${process.env.PATH}` })
}

test('默认开启：省略 --log → <部署树>.deploy.log；成功终态字段与 state 一致；status 可读 log/live', async () => {
  const env = await envWithHealth('default')
  const defaultLog = `${env.deploy}.deploy.log`
  const r = await runDeploy(env)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(defaultLog), true)
  const payload = JSON.parse(r.stdout)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.log, { path: defaultLog, error: null })
  assert.equal(payload.logPath, defaultLog)
  const all = eventsOf(defaultLog)
  assert.equal(all[0].event, 'channel-reopened')
  assert.match(String(all[0].note), /28/)
  const state = JSON.parse(readFileSync(env.statePath, 'utf8'))
  const done = terminalEvents(defaultLog)
  assert.equal(done.length, 1)
  assert.equal(done[0].event, 'deploy-done')
  assert.equal(done[0].deployedAt, state.deployedAt)
  assert.equal(done[0].targetCommit, state.targetCommit)
  assert.equal(done[0].tree, state.tree)
  assert.equal(done[0].health.pid, state.health.pid)
  assert.equal(done[0].health.ok, true)
  assert.equal(done[0].health.soakMs, state.health.soakMs)
  const delta = Date.parse(done[0].ts) - Date.parse(state.deployedAt)
  assert.ok(delta >= 0 && delta <= 5000, `log.ts - state.deployedAt=${delta}`)

  const st = await run(process.execPath, [DEPLOY, 'status', '--deploy', env.deploy, '--state', env.statePath, '--health-url', env.health.url, '--json'], env.root)
  assert.equal(st.status, 0, st.stderr)
  const sp = JSON.parse(st.stdout)
  assert.equal(sp.log.path, defaultLog)
  assert.equal(sp.log.lastEvent.event, 'deploy-done')
  assert.equal(sp.log.lastEvent.ts, done[0].ts)
  assert.equal(sp.log.lastEvent.targetCommit, env.target)
  assert.equal(sp.log.lastEvent.pid, 41002)
  assert.deepEqual(sp.live, { healthUrl: env.health.url, pid: 41002, pidStale: false })
  env.health.setPid(49999)
  const st2 = await run(process.execPath, [DEPLOY, 'status', '--deploy', env.deploy, '--state', env.statePath, '--health-url', env.health.url, '--json'], env.root)
  assert.equal(JSON.parse(st2.stdout).live.pidStale, true)
})

test('--log none 关闭事件流：不产生默认日志，payload.log.path=null', async () => {
  const root = tempRoot()
  const { repo, base, target, tree } = await initRepo(root)
  const deploy = await cloneDeploy(repo, base, root)
  const statePath = path.join(root, 'state.json')
  seedState(statePath, deploy, repo, base, tree)
  const r = await run(process.execPath, [DEPLOY, 'deploy', '--repo', repo, '--deploy', deploy, '--ref', target, '--state', statePath, '--skip-install', '--skip-restart', '--log', 'none', '--json'], root)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(`${deploy}.deploy.log`), false)
  assert.deepEqual(JSON.parse(r.stdout).log, { path: null, error: null })
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).status, 'active')
})

test('显式 --log <path> 兼容：写入指定路径且默认路径不生成', async () => {
  const root = tempRoot()
  const { repo, base, target, tree } = await initRepo(root)
  const deploy = await cloneDeploy(repo, base, root)
  const statePath = path.join(root, 'state.json')
  seedState(statePath, deploy, repo, base, tree)
  const explicit = path.join(root, 'custom', 'events.jsonl')
  const r = await run(process.execPath, [DEPLOY, 'deploy', '--repo', repo, '--deploy', deploy, '--ref', target, '--state', statePath, '--skip-install', '--skip-restart', '--log', explicit, '--json'], root)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(explicit), true)
  assert.equal(existsSync(`${deploy}.deploy.log`), false)
  assert.equal(JSON.parse(r.stdout).log.path, explicit)
  assert.equal(terminalEvents(explicit).at(-1).event, 'deploy-done')
})

test('写失败不改变部署结果：stderr 可见且 --json payload 含 log:{path,error}', async () => {
  const root = tempRoot()
  const { repo, base, target, tree } = await initRepo(root)
  const deploy = await cloneDeploy(repo, base, root)
  const statePath = path.join(root, 'state.json')
  seedState(statePath, deploy, repo, base, tree)
  const blocker = path.join(root, 'blocker')
  writeFileSync(blocker, 'not a directory\n')
  const badLog = path.join(blocker, 'deploy.log')
  const r = await run(process.execPath, [DEPLOY, 'deploy', '--repo', repo, '--deploy', deploy, '--ref', target, '--state', statePath, '--skip-install', '--skip-restart', '--log', badLog, '--json'], root)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /\[deploy:log\] 写失败/)
  assert.match(r.stderr, /blocker\/deploy\.log/)
  const payload = JSON.parse(r.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.log.path, badLog)
  assert.equal(typeof payload.log.error, 'string')
  assert.ok(payload.log.error.length > 0)
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(state.status, 'active')
  assert.equal(state.targetCommit, target)
})

test('被拒部署（部署树不干净）恰 1 行 deploy-failed：code/stage/targetCommit/previousCommit/rollback', async () => {
  const root = tempRoot()
  const { repo, base, target, tree } = await initRepo(root)
  const deploy = await cloneDeploy(repo, base, root)
  const statePath = path.join(root, 'state.json')
  seedState(statePath, deploy, repo, base, tree)
  writeFileSync(path.join(deploy, 'untracked.txt'), 'dirty\n')
  const r = await run(process.execPath, [DEPLOY, 'deploy', '--repo', repo, '--deploy', deploy, '--ref', target, '--state', statePath, '--skip-install', '--skip-restart', '--json'], root)
  assert.equal(r.status, 2, r.stderr)
  const logPath = `${deploy}.deploy.log`
  const terminals = terminalEvents(logPath)
  assert.equal(terminals.length, 1)
  const t = terminals[0]
  assert.equal(t.event, 'deploy-failed')
  assert.equal(t.code, 2)
  assert.equal(t.stage, 'clean')
  assert.equal(t.targetCommit, target)
  assert.equal(t.previousCommit, base)
  assert.equal(typeof t.rollback.ok, 'boolean')
  assert.ok('commit' in t.rollback)
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).targetCommit, base)
})

test('回滚终态：health 失败 → 恰 1 行 health-failed-rollback，rollback.commit==state.targetCommit', async () => {
  const root = tempRoot()
  const { repo, base, target, tree } = await initRepo(root)
  const deploy = await cloneDeploy(repo, base, root)
  const statePath = path.join(root, 'state.json')
  seedState(statePath, deploy, repo, base, tree)
  const bin = fakeLaunchctl(root)
  const health = await fakeHealth(42001, 42002)
  // 让 healthz 恒旧 pid（永不 replaced）
  const bad = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, pid: 42001 }))
  })
  servers.push(bad)
  const badUrl = await new Promise((resolve) => bad.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${bad.address().port}/healthz`)))
  const r = await run(process.execPath, [
    DEPLOY, 'deploy', '--repo', repo, '--deploy', deploy, '--ref', target, '--state', statePath,
    '--skip-install', '--health-url', badUrl, '--health-timeout-ms', '800', '--health-soak-ms', '0',
    '--relax-gate', 'test', '--daemon-log', 'none', '--json',
  ], root, { PATH: `${bin}:${process.env.PATH}` })
  assert.equal(r.status, 4, r.stderr)
  const logPath = `${deploy}.deploy.log`
  const terminals = terminalEvents(logPath)
  assert.equal(terminals.length, 1)
  const t = terminals[0]
  assert.equal(t.event, 'health-failed-rollback')
  assert.equal(t.rollback.ok, true)
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(t.rollback.commit, state.targetCommit)
  assert.ok(Date.parse(t.ts) > Date.parse(state.deployedAt))
  assert.equal(await gitSync(deploy, ['rev-parse', 'HEAD']), base)
  void health
})
