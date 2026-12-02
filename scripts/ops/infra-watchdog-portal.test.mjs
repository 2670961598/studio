/**
 * infra-watchdog-portal.test —— 公司门户 :8800 探活（task-204 P1；事故-portal8800-DB连接失鲜-2026-12-02）
 *
 * 与 infra-watchdog.test.mjs 同套 node:test（拆件守 600 行阈）：
 *   - probePortal 纯面：双端点（`/` 200+HTML、`/api/stats` 200+JSON ok）判定、reason 点名端点、空 url=not-configured；
 *   - 配置面：缺省 url=null 不进目标集；recoveryPlan → launchctl kickstart -k gui/<uid>/io.studionext.portal
 *     ＋ restartWindowMs 重启窗口标注；
 *   - CLI 端到端（假 launchctl 写 marker，绝不打生产门户/真 launchctl）：根页连续 500 → 阈值后告警＋kickstart
 *     恰在阈值轮、事件带 restartWindowSec；健康恒 200 → 不告警不 kickstart（不误杀）；stats 挂死超时 → kickstart。
 * 运行：node --test scripts/ops/infra-watchdog*.test.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test, { after } from 'node:test'
import { recoveryPlan } from './infra-watchdog.mjs'
import { DEFAULT_WATCHDOG_CONFIG, PORTAL_RESTART_WINDOW_MS, normalizeConfig, probePortal, targetList } from './infra-watchdog-lib.mjs'

const WATCHDOG = path.join(import.meta.dirname, 'infra-watchdog.mjs')
const roots = []
const servers = []
after(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sn-infra-watchdog-portal-'))
  roots.push(dir)
  return dir
}

function startHttp(handler) {
  const server = createServer(handler)
  servers.push(server)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)))
}

function fakeUnixSocket(handler) {
  const dir = tempRoot()
  const socketPath = path.join(dir, 'd.sock')
  const server = createNetServer(handler)
  servers.push(server)
  return new Promise((resolve) => server.listen(socketPath, () => resolve(socketPath)))
}

function writeFakeBin(dir, scripts) {
  const binDir = path.join(dir, 'bin')
  mkdirSync(binDir, { recursive: true })
  for (const [name, body] of Object.entries(scripts)) {
    const file = path.join(binDir, name)
    writeFileSync(file, body, 'utf8')
    chmodSync(file, 0o755)
  }
  return binDir
}

function runCliAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WATCHDOG, ...args], { env: { ...process.env, ...(env ?? {}) } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.once('exit', (status) => resolve({ status, stdout, stderr }))
    child.once('error', reject)
  })
}

// ————————————————————————— task-204 P1：公司门户 :8800 探活 —————————————————————————

/** 假门户：按序返回根页/stats 状态；state.mutate() 可在运行中切换故障 */
function fakePortalHandler() {
  const state = { rootStatus: 200, statsBody: { ok: true, pid: 67927 }, html: true }
  return (req, res) => {
    if (req.url === '/') {
      if (state.rootStatus !== 200) {
        res.statusCode = state.rootStatus
        res.setHeader('content-type', 'text/html')
        res.end('<html><body>500</body></html>')
        return
      }
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(state.html ? '<!doctype html><html lang="zh-CN"><body>portal</body></html>' : 'plain text')
      return
    }
    if (req.url === '/api/stats') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(state.statsBody))
      return
    }
    res.statusCode = 404
    res.end('{}')
  }
}

test('probePortal：双端点判定（根页 200+HTML 且 stats 200+JSON ok）；reason 点名端点；空 url=not-configured', async () => {
  const okBase = await startHttp(fakePortalHandler())
  const ok = await probePortal(`${okBase}/`, { timeoutMs: 1_000 })
  assert.equal(ok.ok, true)
  assert.equal(ok.reason, 'ok')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.endpoints.root.ok, true)
  assert.equal(ok.endpoints.stats.ok, true)
  assert.ok(ok.latencyMs >= 0)
  // 注入 fetch：逐端点制造故障，不动网络
  const statsErr = await probePortal(okBase, {
    timeoutMs: 1_000,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/')) return new Response('<!doctype html><html><body>x</body></html>', { status: 200 })
      return new Response(JSON.stringify({ ok: false, error: { code: 'portal-db-corrupt' } }), { status: 503 })
    },
  })
  assert.equal(statsErr.ok, false)
  assert.equal(statsErr.reason, 'stats:http-503')
  assert.equal(statsErr.body.ok, false)
  const statsNotOk = await probePortal(okBase, {
    fetchImpl: async (url) => (String(url).endsWith('/') ? new Response('<html></html>', { status: 200 }) : new Response('{"ok":false}', { status: 200 })),
  })
  assert.equal(statsNotOk.reason, 'stats:body-not-ok')
  const rootNotHtml = await probePortal(okBase, { fetchImpl: async () => new Response('not html', { status: 200 }) })
  assert.equal(rootNotHtml.ok, false)
  assert.equal(rootNotHtml.reason, 'root:body-not-ok')
  assert.equal(rootNotHtml.endpoints.stats, null, '根页失败即短路，不再打 stats')
  const root500 = await probePortal(okBase, { fetchImpl: async () => new Response('x', { status: 500 }) })
  assert.equal(root500.reason, 'root:http-500')
  assert.equal(root500.status, 500)
  const unreachable = await probePortal(okBase, { fetchImpl: async () => { throw new Error('connect ECONNREFUSED') } })
  assert.equal(unreachable.ok, false)
  assert.match(unreachable.reason, /^root:unreachable:connect ECONNREFUSED$/u)
  // 真超时：挂死服务 + 200ms 预算 → stats 阶段超时
  const hangBase = await startHttp(() => {})
  const timeout = await probePortal(hangBase, {
    timeoutMs: 200,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/')) return new Response('<html></html>', { status: 200 })
      return await fetch(url, init)
    },
  })
  assert.equal(timeout.ok, false)
  assert.match(timeout.reason, /^stats:unreachable:/u)
  const none = await probePortal(null)
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'not-configured')
  const blank = await probePortal('   ')
  assert.equal(blank.reason, 'not-configured')
})

test('portal 配置面：缺省 url=null（不进目标集）；配置后 targetList 含 portal；recoveryPlan 带 portal label 与重启窗口', () => {
  const dflt = normalizeConfig({})
  assert.equal(dflt.probes.portal.url, null)
  assert.equal(dflt.probes.portal.guardianLabel, null)
  assert.equal(DEFAULT_WATCHDOG_CONFIG.probes.portal.timeoutMs, 5_000)
  // 目标顺序：portal 紧随 studioDev（daemon 之后再探门户）
  const withPortal = normalizeConfig({ probes: { portal: { url: 'http://127.0.0.1:8800/', guardianLabel: 'io.studionext.portal' } } })
  assert.ok(targetList(withPortal).includes('portal'))
  assert.ok(targetList(withPortal).indexOf('portal') > targetList(withPortal).indexOf('studioDev'))
  // 恢复规划：launchctl kickstart -k gui/<uid>/io.studionext.portal + 重启窗口标注
  const probe = { ok: false, reason: 'root:http-500', status: 500 }
  const plan = recoveryPlan('portal', withPortal, probe)
  assert.deepEqual(plan.commands, [['launchctl', 'kickstart', '-k', `gui/${process.getuid()}/io.studionext.portal`]])
  assert.equal(plan.note, 'guardian-kickstart:io.studionext.portal')
  assert.equal(plan.restartWindowMs, PORTAL_RESTART_WINDOW_MS)
  // 未配 guardianLabel：只告警不恢复（与 chatd 同判例）
  const noLabel = normalizeConfig({ probes: { portal: { url: 'http://127.0.0.1:8800', guardianLabel: null } } })
  const planNone = recoveryPlan('portal', noLabel, probe)
  assert.deepEqual(planNone.commands, [])
  assert.match(planNone.note, /no-recovery-configured/u)
  assert.equal(planNone.restartWindowMs, undefined)
  // 配置化前缀（example 的 portalKickstart）优先
  const custom = normalizeConfig({
    probes: { portal: { url: 'http://127.0.0.1:8800', guardianLabel: 'io.studionext.portal' } },
    recoveryCommands: { portalKickstart: ['echo', 'kick'] },
  })
  assert.deepEqual(recoveryPlan('portal', custom, probe).commands, [['echo', 'kick', `gui/${process.getuid()}/io.studionext.portal`]])
})

/** CLI 夹具：只有 portal 在目标集（docker 栈与 daemon/taiga/matrix 全指假健康服务；studioProfit 无 pattern） */
async function portalCliFixture(portalHandler) {
  const dir = tempRoot()
  const markerDir = path.join(dir, 'markers')
  mkdirSync(markerDir, { recursive: true })
  const okBase = await startHttp((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('{"ok":true,"uptimeMs":999999}')
  })
  const dockerSocket = await fakeUnixSocket((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK')
    })
  })
  const binDir = await writeFakeBin(dir, {
    docker: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Docker version 27.0.0-fake"; exit 0; fi\nif [ "$1" = "inspect" ]; then echo true; exit 0; fi\nexit 1\n`,
    launchctl: `#!/bin/sh\necho "$@" >> ${markerDir}/launchctl-calls\nexit 0\n`,
  })
  const portalBase = await startHttp(portalHandler)
  const alertsFile = path.join(dir, 'alerts.jsonl')
  const configPath = path.join(dir, 'watchdog.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      probeIntervalMs: 20,
      failureThreshold: 2,
      alertRepeatMs: 1,
      logDir: dir,
      alertsFile,
      stateFile: path.join(dir, 'state.json'),
      recovery: { enabled: true, cooldownMs: 1, maxPerHour: 99 },
      containers: [],
      probes: {
        docker: { socket: dockerSocket, timeoutMs: 500 },
        matrix: { url: `${okBase}/versions`, timeoutMs: 500 },
        taiga: { url: `${okBase}/api/v1/`, timeoutMs: 500 },
        studioDev: { url: `${okBase}/healthz`, timeoutMs: 500, guardianLabel: 'io.studionext.daemon' },
        portal: { url: portalBase, timeoutMs: 500, guardianLabel: 'io.studionext.portal' },
        studioProfit: { processPattern: null },
      },
    }),
    'utf8',
  )
  return {
    markerDir,
    alertsFile,
    runRounds: (runs, extra = []) => runCliAsync(['--config', configPath, '--runs', String(runs), '--interval-ms', '20', '--json', ...extra], { PATH: `${binDir}:${process.env.PATH ?? ''}` }),
    events: () => {
      if (!existsSync(alertsFile)) return []
      return readFileSync(alertsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    },
    launchctlCalls: () => (existsSync(path.join(markerDir, 'launchctl-calls')) ? readFileSync(path.join(markerDir, 'launchctl-calls'), 'utf8') : null),
  }
}

test('CLI：门户根页连续 500 → 告警 + launchctl kickstart -k io.studionext.portal，事件标注重启窗口；恢复后记 recovered', async () => {
  let rootStatus = 500
  let hits = 0
  const fixture = await portalCliFixture((req, res) => {
    if (req.url === '/') {
      hits += 1
      if (hits > 2) rootStatus = 200
      res.statusCode = rootStatus
      res.setHeader('content-type', 'text/html')
      res.end('<!doctype html><html><body>portal</body></html>')
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end('{"ok":true}')
  })
  const result = await fixture.runRounds(3)
  assert.equal(result.status, 0, result.stderr)
  // 健康的第 3 轮之后才恢复：kickstart 恰在阈值（第 2 轮）触发一次
  const calls = fixture.launchctlCalls()
  assert.ok(calls !== null, 'launchctl 未执行')
  assert.equal(calls.trim().split('\n').length, 1, `kickstart 应恰一次，实际：${calls}`)
  assert.equal(calls.trim(), `kickstart -k gui/${process.getuid()}/io.studionext.portal`)
  const events = fixture.events()
  const portalEvents = events.filter((entry) => entry.target === 'portal')
  const attempt = portalEvents.find((entry) => entry.event === 'recovery-attempt')
  assert.ok(attempt, '缺 recovery-attempt')
  assert.equal(attempt.reason, 'root:http-500')
  assert.deepEqual(attempt.commands, [`launchctl kickstart -k gui/${process.getuid()}/io.studionext.portal`])
  assert.equal(attempt.restartWindowSec, 30)
  assert.match(attempt.note, /重启窗口≈30s/u)
  assert.ok(portalEvents.some((entry) => entry.event === 'probe-failed' && entry.level === 'error' && entry.reason === 'root:http-500'))
  assert.ok(portalEvents.some((entry) => entry.event === 'recovery-ok'))
  assert.ok(portalEvents.some((entry) => entry.event === 'recovered'))
  // 其它目标零事件（隔离：只有门户在失败）
  assert.equal(events.filter((entry) => entry.target !== 'portal' && entry.event !== 'watchdog-start' && entry.event !== 'watchdog-stop').length, 0)
})

test('CLI：门户健康（双端点恒 200）→ 不告警、不 kickstart（不误杀健康进程）', async () => {
  const fixture = await portalCliFixture(fakePortalHandler())
  const result = await fixture.runRounds(5)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(fixture.launchctlCalls(), null, '健康门户不应触发 launchctl')
  const events = fixture.events()
  assert.equal(events.filter((entry) => entry.target === 'portal' && entry.event !== 'probe-ok').length, 0, JSON.stringify(events))
  assert.equal(events.some((entry) => entry.event === 'probe-failed'), false)
})

test('CLI：门户 stats 挂死超时（连接在、不回包=事故形）→ 达阈值 kickstart；portal 未配置时整组不出现', async () => {
  // 1) 挂死：根页 200、stats 永不回包
  const hang = await portalCliFixture((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html')
      res.end('<!doctype html><html><body>portal</body></html>')
      return
    }
    // 不 end：挂死
  })
  const hung = await hang.runRounds(3)
  assert.equal(hung.status, 0, hung.stderr)
  const calls = hang.launchctlCalls()
  assert.ok(calls !== null, '超时达阈值未 kickstart')
  // 持续挂死：阈值轮 kickstart 一次；冷却（夹具 1ms）过后仍失败会再 kickstart——命令恒为 portal label，绝不碰 daemon
  const lines = calls.trim().split('\n')
  assert.ok(lines.length >= 1)
  assert.deepEqual([...new Set(lines)], [`kickstart -k gui/${process.getuid()}/io.studionext.portal`])
  const hangEvents = hang.events().filter((entry) => entry.target === 'portal')
  assert.ok(hangEvents.some((entry) => entry.event === 'probe-failed' && /^stats:unreachable:/u.test(String(entry.reason))))
  assert.ok(hangEvents.some((entry) => entry.event === 'recovery-attempt' && entry.restartWindowSec === 30))
  // 2) 未配置 portal（缺省 url=null）：配置里不写 portal → 不探不告警不恢复
  const dir = tempRoot()
  const okBase = await startHttp((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('{"ok":true}')
  })
  const alertsFile = path.join(dir, 'alerts.jsonl')
  const configPath = path.join(dir, 'watchdog.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      probeIntervalMs: 20,
      failureThreshold: 1,
      logDir: dir,
      alertsFile,
      stateFile: path.join(dir, 'state.json'),
      recovery: { enabled: true, cooldownMs: 1, maxPerHour: 99 },
      containers: [],
      probes: { studioDev: { url: `${okBase}/healthz`, timeoutMs: 500, guardianLabel: 'io.studionext.daemon' }, studioProfit: { processPattern: null } },
    }),
    'utf8',
  )
  // PATH 里只放假 launchctl：断言「没有 portal 相关调用」，也保证即便误探也打不到真 launchctl
  const markerDir = path.join(dir, 'markers')
  mkdirSync(markerDir, { recursive: true })
  const binDir = await writeFakeBin(dir, { docker: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Docker version 27.0.0-fake"; exit 0; fi\nexit 1\n`, launchctl: `#!/bin/sh\necho "$@" >> ${markerDir}/launchctl-calls\nexit 0\n` })
  const result = await runCliAsync(['--config', configPath, '--runs', '2', '--interval-ms', '20', '--json'], { PATH: `${binDir}:${process.env.PATH ?? ''}` })
  assert.equal(result.status, 0, result.stderr)
  const events = existsSync(alertsFile) ? readFileSync(alertsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
  assert.equal(events.some((entry) => entry.target === 'portal'), false, '未配置 portal 不应出现 portal 事件')
  assert.equal(existsSync(path.join(markerDir, 'launchctl-calls')), false, '未配置 portal 不应执行 launchctl')
})

