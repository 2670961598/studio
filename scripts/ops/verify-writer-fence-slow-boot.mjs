#!/usr/bin/env node
/**
 * verify-writer-fence-slow-boot —— 部署前慢启动（>TTL）模拟验证脚本（task-174 P0）
 *
 * 依据：
 *   - docs/sentinel-logs/部署事故-ARCH01-writerfence启动TTL-2026-11-29.md（P0 门禁要求）
 *   - docs/quality/writer-fencing.md（启动期保护与部署前慢启动模拟）
 *
 * 验证四类慢启动场景（fence 两场景默认 ttlMs=300, delayMs=700 > 2×TTL；guardian 两场景 daemon TTL 固定 30s；
 * 真实走 runServe + 隔离临时目录）：
 *   1. pre-fence 慢启动（公司目录/资产/平台探针阶段耗时 > 2×TTL）：不提前持可过期租约，
 *      完成后取 token=1，daemon 正常入拍并按控制面停机优雅收口；
 *   2. post-fence 慢启动（持围栏后、首拍前异步初始化耗时 > 2×TTL）：后台续期心跳持续推进
 *      expiresAt 与 renewSeq，daemon 不触发 STALL/writer-fence-expired 自杀，正常入拍收口；
 *   3. guardian-watching（task-177，docs/quality/writer-fencing.md §9.5）：真实 guardian 子进程
 *      监护一个 pre-fence 慢启动（真 runServe，apiStart，隔离端口，TTL 固定 30s——测宽限语义不测 TTL 竞速）的 daemon，宽限足够
 *      （max(delayMs + 3000ms, 2×校准实测启动耗时)；数值不是核心缺省 240s，口径相同＝「宽限覆盖慢启动」；
 *      运行时负载尖峰使宽限末仍在启动 → ×2 宽限重试 ≤3 次，每次独立现场）→ 全程恰 1 次 daemon-start、
 *      停机请求前无 health-fail／daemon-stop，daemon 健康后被 guardian 持续探活越过宽限末 ≥400ms 仍无失败，
 *      最后由控制面停机请求优雅收口；daemon.log 无写者围栏失效行；
 *   4. guardian-too-short：同一慢启动 daemon，宽限 0 → guardian 在启动完成前判定 health-fail 并杀
 *      （health-fail-restart ≥ 1、daemon-stop reason=health-fail:*、重启 ≥ 2 次、无一进程曾健康）——
 *      复现 2026-11-29 事故机理（冷启动 81–160s 超过宽限 → 被杀 → 重试仍失败）。
 *
 * 用法：
 *   node scripts/ops/verify-writer-fence-slow-boot.mjs [--ttl-ms 300] [--delay-ms 700] [--only fence|guardian] [--json]
 *   （内部）--daemon-once：guardian 场景的被监护 daemon 进程本体（本脚本自调用；勿手工使用）
 *
 * 退出码：0=所选场景全通过；1=任一场景失败或参数错误。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openLedger, readPersistedFence, writerLeasePath } from '../../packages/store/src/index.ts'
import { runServe } from '../../apps/daemon/src/assembly/serve/run.ts'
import { writeStopRequest } from '../../apps/daemon/src/control/stop-channel.ts'
import { scanFenceStallLog } from './deploy-health.mjs'

const SELF = fileURLToPath(import.meta.url)
const GUARDIAN = path.join(path.dirname(SELF), '..', 'guardian.mjs')
/** guardian-watching：宽限下界 = delayMs + 该余量；实际上取 max(下界, 2×校准实测「启动至健康」耗时)，见 calibrateBoot */
const GUARDIAN_GRACE_MARGIN_MS = 3_000
/** guardian-watching：daemon 健康后至少活到宽限末 + 该余量（证明宽限后被持续探活仍无失败） */
const POST_GRACE_WATCH_MS = 500
/** daemon-once：健康后最小驻留（guardian 至少完成数次探活） */
const MIN_HOLD_MS = 300
const GUARDIAN_PROBE_INTERVAL_MS = 50
/** guardian 两场景的 daemon TTL（固定，不吃 --ttl-ms）：场景测宽限语义不测 TTL 竞速；300ms 级 TTL 在并行测试满载下会让
 *  daemon 走与宽限无关的 fail-closed `writer-fence-expired`（§9.7-6 同类），把场景前提搅乱。取 env 下限值 30s */
const GUARDIAN_TTL_MS = 30_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseArgs(argv) {
  const opts = { ttlMs: 300, delayMs: 700, json: false, only: 'all' }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      process.stdout.write(
        '用法：node scripts/ops/verify-writer-fence-slow-boot.mjs [--ttl-ms 300] [--delay-ms 700] [--only fence|guardian] [--json]\n' +
          '  fence：pre-fence 与 post-fence 两类慢启动（delay > 2×TTL）下 daemon 不因 writer-fence TTL 过期自杀；\n' +
          '  guardian：真实 guardian 监护慢启动 daemon——宽限足够不杀 / 宽限 0 启动完成前即杀（task-177 事故机理）；\n' +
        '            daemon TTL 固定 30s（不吃 --ttl-ms），宽限=max(--delay-ms+3000, 2×校准实测启动耗时)，负载尖峰下 ×2 重试 ≤3 次。\n',
      )
      process.exit(0)
    }
    if (token === '--json') {
      opts.json = true
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) throw new Error(`参数缺值：${token}`)
    if (token === '--ttl-ms') opts.ttlMs = Number(next)
    else if (token === '--delay-ms') opts.delayMs = Number(next)
    else if (token === '--only') {
      if (next !== 'fence' && next !== 'guardian') throw new Error('--only 须为 fence 或 guardian')
      opts.only = next
    } else throw new Error(`未知参数：${token}`)
    i += 1
  }
  if (!Number.isInteger(opts.ttlMs) || opts.ttlMs < 100) throw new Error('--ttl-ms 须为 ≥100 的整数')
  if (!Number.isInteger(opts.delayMs) || opts.delayMs <= opts.ttlMs) {
    throw new Error('--delay-ms 须为大于 --ttl-ms 的整数（建议 ≥ 2×ttlMs）')
  }
  return opts
}

async function runScenario(phase, ttlMs, delayMs) {
  const root = mkdtempSync(path.join(tmpdir(), `sn-slow-boot-${phase}-`))
  const varDir = path.join(root, 'var')
  mkdirSync(varDir, { recursive: true })
  const dbPath = path.join(varDir, 'ledger.sqlite')
  const configPath = path.join(root, 'daemon.yaml')
  writeFileSync(
    configPath,
    [
      `db: ${JSON.stringify(dbPath)}`,
      'platform: fake',
      'company: demo',
      `rootDir: ${JSON.stringify(varDir)}`,
      'tickMs: 25',
      '',
    ].join('\n'),
    'utf8',
  )
  writeStopRequest(varDir, { id: `slow-boot-${phase}`, requestedAt: Date.now(), reason: `verify-${phase}` })

  const startedAt = Date.now()
  const origLog = console.log
  const origErr = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    const result = await runServe(configPath, {
      apiStart: false,
      writerLeaseTtlMs: ttlMs,
      onBootPhase: async (currentPhase) => {
        if (currentPhase === phase) await sleep(delayMs)
      },
    })
    const elapsedMs = Date.now() - startedAt
    const lockResidual = existsSync(writerLeasePath(dbPath))
    const inspect = openLedger(dbPath)
    let fence
    try {
      fence = readPersistedFence(inspect.db)
    } finally {
      inspect.close()
    }
    const ok =
      result.stopReason === 'stop-request' &&
      result.ticks >= 1 &&
      result.lastError === undefined &&
      !lockResidual &&
      fence !== null &&
      fence.token === 1 &&
      fence.released === true &&
      (phase === 'pre-fence' || fence.renewSeq >= 2)
    return {
      phase,
      ok,
      ttlMs,
      delayMs,
      elapsedMs,
      ticks: result.ticks,
      stopReason: result.stopReason,
      lastError: result.lastError ?? null,
      lockResidual,
      fenceToken: fence?.token ?? null,
      renewSeq: fence?.renewSeq ?? null,
    }
  } finally {
    console.log = origLog
    console.error = origErr
    rmSync(root, { recursive: true, force: true })
  }
}

// ——— guardian 场景（task-177 §9.5）：真实 guardian 子进程 + 自调用 daemon-once 进程 ———

function readMarker(file) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * daemon-once：被监护的 daemon 本体——pre-fence 慢启动 delayMs；真 runServe（apiStart）。
 * - 常规：健康后驻留到 max(首次健康+MIN_HOLD, 启动+minLifetimeMs) 再写控制面停机请求；
 * - 校准（calibrate，无 guardian）：首次健康即落 marker 退出（只量「启动至健康」耗时，不走停机收口）。
 * 退出前落 marker（pid/healthyAt/stopReason/…）供父进程断言。
 */
async function daemonOnce(opts) {
  const startedAt = Date.now()
  const marker = { pid: process.pid, startedAt, healthyAt: null, stopWrittenAt: null, stopReason: null, ticks: 0, lastError: null, exitedAt: null }
  const finish = (code) => {
    marker.exitedAt = Date.now()
    writeFileSync(opts.marker, JSON.stringify(marker), 'utf8')
    process.exit(code)
  }
  let stopWritten = false
  const healthUrl = `http://127.0.0.1:${String(opts.port)}/healthz`
  const poll = setInterval(() => {
    if (stopWritten) return
    if (marker.healthyAt === null) {
      void fetch(healthUrl)
        .then((res) => res.json())
        .then((body) => {
          if (body === null || typeof body !== 'object' || body.ok !== true) return
          marker.healthyAt = Date.now()
          if (opts.calibrate) finish(0)
        })
        .catch(() => {})
      return
    }
    const deadline = Math.max(marker.healthyAt + MIN_HOLD_MS, startedAt + opts.minLifetimeMs)
    if (Date.now() >= deadline) {
      stopWritten = true
      marker.stopWrittenAt = Date.now()
      writeStopRequest(opts.varDir, { id: `slow-boot-guardian-${String(process.pid)}`, requestedAt: Date.now(), reason: 'verify-guardian-scenario' })
    }
  }, GUARDIAN_PROBE_INTERVAL_MS)
  const origLog = console.log
  const origErr = console.error
  console.log = () => {}
  console.error = () => {}
  let result
  try {
    result = await runServe(opts.configPath, {
      apiStart: true,
      writerLeaseTtlMs: opts.ttlMs,
      onBootPhase: async (phase) => {
        if (phase === 'pre-fence') await sleep(opts.delayMs)
      },
    })
  } catch (err) {
    clearInterval(poll)
    marker.lastError = err instanceof Error ? err.message : String(err)
    origErr(`[slow-boot:daemon-once] pid=${String(process.pid)} 启动失败：${String(marker.lastError)}`)
    finish(1)
    return
  }
  clearInterval(poll)
  marker.stopReason = result.stopReason
  marker.ticks = result.ticks
  marker.lastError = result.lastError ?? null
  // daemon.log 由 guardian 接管子进程 stdio；runServe 自身日志已静默，这里显式落一行结论
  origLog(`[slow-boot:daemon-once] pid=${String(process.pid)} healthyAt=${String(marker.healthyAt)} stop=${String(result.stopReason)} ticks=${String(result.ticks)}`)
  finish(marker.lastError === null ? 0 : 1)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function readJsonl(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

async function waitFor(predicate, timeoutMs, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== false && value !== undefined && value !== null) return value
    if (Date.now() > deadline) return null
    await sleep(stepMs)
  }
}

/** 一个隔离的 daemon 现场：临时根目录（结束即删）＋隔离台账＋环回临时端口的 daemon.yaml */
async function prepareDaemonSite(tag) {
  const root = mkdtempSync(path.join(tmpdir(), `sn-slow-boot-${tag}-`))
  try {
    const varDir = path.join(root, 'var')
    mkdirSync(varDir, { recursive: true })
    const port = await freePort()
    const configPath = path.join(root, 'daemon.yaml')
    writeFileSync(
      configPath,
      [`db: ${JSON.stringify(path.join(varDir, 'ledger.sqlite'))}`, 'platform: fake', 'company: demo', `rootDir: ${JSON.stringify(varDir)}`, 'tickMs: 25', `apiPort: ${String(port)}`, ''].join('\n'),
      'utf8',
    )
    return { root, varDir, port, configPath, marker: path.join(root, 'daemon-marker.json'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
  } catch (err) {
    rmSync(root, { recursive: true, force: true })
    throw err
  }
}

/** daemon-once 的参数表（不含 node 可执行文件；guardian 的 daemon.command 与校准 spawn 共用） */
function daemonOnceArgs(site, opts) {
  return [
    SELF,
    '--daemon-once',
    '--config',
    site.configPath,
    '--var-dir',
    site.varDir,
    '--port',
    String(site.port),
    '--ttl-ms',
    String(opts.ttlMs),
    '--delay-ms',
    String(opts.delayMs),
    '--marker',
    site.marker,
    '--min-lifetime-ms',
    String(opts.minLifetimeMs),
    ...(opts.calibrate ? ['--calibrate'] : []),
  ]
}

/**
 * 校准（仅 guardian-watching）：无 guardian 起一次 daemon-once，量「进程启动 → 首次 /healthz ok」的耗时
 * （含 node 启动＋模块装载＋注入延迟；并行测试负载下可达数秒）。宽限取 max(delayMs+余量, 2×实测)，
 * 使「宽限覆盖慢启动」在负载波动下仍成立，又不把场景拖成固定长等。
 */
async function calibrateBoot(ttlMs, delayMs) {
  const site = await prepareDaemonSite('calibrate')
  try {
    const child = spawn(process.execPath, daemonOnceArgs(site, { ttlMs, delayMs, minLifetimeMs: 0, calibrate: true }), { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (d) => { output += String(d) })
    child.stderr.on('data', (d) => { output += String(d) })
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
    const spawnError = new Promise((_, reject) => child.once('error', reject))
    const first = await Promise.race([
      waitFor(() => {
        const x = readMarker(site.marker)
        return x !== null && x.healthyAt !== null ? x : false
      }, 45_000),
      exited,
      spawnError,
    ])
    // 校准模式 daemon 健康后即退出：以「退出」结束比赛时 marker 多半已写好，重读一次再判
    const m = first !== null && first !== false && 'healthyAt' in first ? first : readMarker(site.marker)
    if (m === null || m.healthyAt === null) {
      child.kill('SIGKILL')
      await Promise.race([exited, sleep(2_000)])
      const early = first !== null && first !== false && 'healthyAt' in first
      throw new Error(
        `校准：${early ? `daemon 提前退出（code=${String(first.code)} signal=${String(first.signal)}）` : 'daemon 45s 内未健康'}，无法确定宽限；` +
          `marker=${JSON.stringify(m)}${output === '' ? '' : `；输出尾=${JSON.stringify(output.slice(-400))}`}`,
      )
    }
    return m.healthyAt - m.startedAt
  } finally {
    site.cleanup()
  }
}

/**
 * 一次 guardian 监护运行（现场隔离：每次调用各用 prepareDaemonSite 的独立根目录／端口）：真实 guardian 子进程
 * 拉起 daemon-once，父进程等到场景终点后停 guardian，收集 guardian.jsonl／daemon.log／marker 断言。
 * @param {'guardian-watching'|'guardian-too-short'} kind
 */
async function runGuardianOnce(kind, site, ttlMs, delayMs, startupGraceMs) {
  const watching = kind === 'guardian-watching'
  const guardianConfigPath = path.join(site.root, 'guardian.json')
  writeFileSync(
    guardianConfigPath,
    JSON.stringify({
      daemon: {
        command: [process.execPath, ...daemonOnceArgs(site, { ttlMs, delayMs, minLifetimeMs: watching ? startupGraceMs + POST_GRACE_WATCH_MS : 0 })],
        cwd: site.root,
      },
      health: {
        url: `http://127.0.0.1:${String(site.port)}/healthz`,
        intervalMs: GUARDIAN_PROBE_INTERVAL_MS,
        // 探活超时取核心缺省值（GUARDIAN_DEFAULTS.health.timeoutMs=5000）：本场景测宽限语义，不测探活超时；
        // 1s 会让满载机器上被饿死的 daemon 产生与宽限无关的瞬态超时
        timeoutMs: 5_000,
        // watching：阈值只影响 daemon **自行收口后**（API 已关、进程 drain 中）的不可达窗口——本场景断言范围到停机
        // 请求为止，阈值取大避免把自家停机误计为「被 guardian 杀」；宽限语义与阈值无关
        failuresBeforeRestart: watching ? 50 : 2,
        startupGraceMs,
      },
      // watching：daemon 自行收口后 guardian 退避 1s——父进程（25ms 轮询 marker）在退避内停掉 guardian，退避走完不再拉起
      // stopGraceMs 5s：daemon 优雅停机（含 drain）≈2s，guardian 自身收到的 SIGTERM 不得升级为 daemon-kill
      restart: { initialBackoffMs: watching ? 1_000 : 500, maxBackoffMs: 2_000, multiplier: 1, stopGraceMs: 5_000 },
      crashLoop: { windowMs: 60_000, maxRestarts: 100, brakeMs: 100 },
      paths: { logDir: site.root },
    }),
    'utf8',
  )
  const guardianLog = path.join(site.root, 'guardian.jsonl')
  const daemonLog = path.join(site.root, 'daemon.log')
  const marker = site.marker
  const child = spawn(process.execPath, [GUARDIAN, '--config', guardianConfigPath], { stdio: 'ignore' })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  const spawnError = new Promise((_, reject) => child.once('error', reject))
  let waitError = null
  try {
    if (watching) {
      // 等被监护 daemon 自行优雅收口（marker.exitedAt 落定）
      const done = await waitFor(() => {
        const m = readMarker(marker)
        return m !== null && m.exitedAt !== null ? m : false
      }, startupGraceMs + 45_000)
      if (done === null) waitError = 'guardian-watching：daemon 未在时限内收口（marker 缺失）'
    } else {
      // 等 guardian 判定 health-fail 重启，且随后至少重启过一次（第 2 次 daemon-start）
      const restarted = await waitFor(() => readJsonl(guardianLog).filter((e) => e.event === 'daemon-start').length >= 2, 15_000)
      if (restarted === null) waitError = 'guardian-too-short：guardian 未在 15s 内完成两次 daemon-start（未复现「启动完成前即杀」）'
    }
  } finally {
    child.kill('SIGTERM')
    await Promise.race([exited, spawnError, sleep(5_000)])
  }
  const events = readJsonl(guardianLog)
  const starts = events.filter((e) => e.event === 'daemon-start')
  const count = (name) => events.filter((e) => e.event === name).length
  const guardStart = events.find((e) => e.event === 'guardian-start')
  const m = readMarker(marker)
  const fence = scanFenceStallLog(existsSync(daemonLog) ? readFileSync(daemonLog, 'utf8') : '')
  const tsOf = (e) => Date.parse(String(e.ts))
  const known = m !== null && m.healthyAt !== null && m.stopWrittenAt !== null
  // 断言范围到 daemon 自己发出停机请求为止：停机后 API 先关、进程 drain 中，guardian 探活失败属预期（不计）
  const inScope = (e) => !known || tsOf(e) < m.stopWrittenAt
  // health-fail（warn，streak 首次）按发生时刻分两类：daemon 首次健康**之前**＝宽限末仍在启动（宽限没覆盖慢启动）；
  // 健康**之后**＝已健康进程探活失败（瞬态候选）。两类在 watching 里都须为 0
  const healthFailBeforeHealthy = known ? events.filter((e) => e.event === 'health-fail' && tsOf(e) < m.healthyAt).length : count('health-fail')
  const healthFailWhileHealthy = known ? events.filter((e) => e.event === 'health-fail' && tsOf(e) >= m.healthyAt && tsOf(e) < m.stopWrittenAt).length : 0
  const healthFailBeforeStop = healthFailBeforeHealthy + healthFailWhileHealthy
  // daemon-stop 同样只看停机请求之前（之后的那条来自 guardian 自身收尾：SIGTERM 转发给正在 drain 的子进程）
  const daemonStopInScope = events.filter((e) => e.event === 'daemon-stop' && inScope(e)).length
  const base = {
    phase: kind,
    ttlMs,
    delayMs,
    startupGraceMs,
    daemonStarts: starts.length,
    healthFail: count('health-fail'),
    healthFailBeforeStop,
    healthFailBeforeHealthy,
    healthFailWhileHealthy,
    healthFailRestart: count('health-fail-restart'),
    daemonStop: count('daemon-stop'),
    daemonStopInScope,
    fenceHits: fence.hits,
    error: waitError,
  }
  if (watching) {
    const postGraceWatchMs = m !== null && guardStart !== undefined ? m.exitedAt - (Date.parse(String(guardStart.ts)) + startupGraceMs) : -1
    const ok =
      waitError === null &&
      m !== null &&
      starts.length === 1 &&
      starts[0].pid === m.pid &&
      m.healthyAt !== null &&
      m.stopWrittenAt !== null &&
      m.stopReason === 'stop-request' &&
      m.lastError === null &&
      m.ticks >= 1 &&
      healthFailBeforeStop === 0 &&
      count('health-fail-restart') === 0 &&
      daemonStopInScope === 0 &&
      count('daemon-kill') === 0 &&
      count('spawn-error') === 0 &&
      postGraceWatchMs >= 400 &&
      fence.clean
    return { ...base, ok, stopReason: m?.stopReason ?? null, ticks: m?.ticks ?? 0, healthyAfterMs: m !== null && m.healthyAt !== null ? m.healthyAt - m.startedAt : null, postGraceWatchMs }
  }
  const stopEvents = events.filter((e) => e.event === 'daemon-stop')
  const killedByHealthFail = stopEvents.some((e) => typeof e.reason === 'string' && e.reason.startsWith('health-fail:'))
  const everHealthy = m !== null && m.healthyAt !== null
  const ok = waitError === null && count('health-fail-restart') >= 1 && killedByHealthFail && starts.length >= 2 && !everHealthy
  return { ...base, ok, killedByHealthFail, everHealthy, lastStopReason: stopEvents.at(-1)?.reason ?? null }
}

/** guardian-watching 最多尝试次数：负载尖峰使启动慢于宽限 → 加倍宽限重试 */
const WATCHING_MAX_ATTEMPTS = 3

/**
 * guardian-watching 的宽限＝场景前提（「宽限覆盖慢启动」）而非被测行为：先校准实测启动耗时取
 * max(delayMs+余量, 2×实测)；若运行时负载尖峰使 daemon 尚未健康即被 guardian 杀（＝宽限不足的真实行为，由
 * too-short 场景专门覆盖），则**加倍宽限重试**（最多 WATCHING_MAX_ATTEMPTS 次，每次独立现场）。断言口径不变。
 * @param {'guardian-watching'|'guardian-too-short'} kind
 */
async function runGuardianScenario(kind, ttlMs, delayMs) {
  const watching = kind === 'guardian-watching'
  const calibratedHealthyAfterMs = watching ? await calibrateBoot(ttlMs, delayMs) : null
  const graceFloorMs = delayMs + GUARDIAN_GRACE_MARGIN_MS
  let startupGraceMs = watching ? Math.max(graceFloorMs, Math.ceil(calibratedHealthyAfterMs * 2)) : 0
  /** @type {Array<{startupGraceMs: number, healthyAfterMs: number|null}>} */
  const retried = []
  for (let attempt = 1; ; attempt += 1) {
    const site = await prepareDaemonSite(kind)
    let result
    try {
      result = await runGuardianOnce(kind, site, ttlMs, delayMs, startupGraceMs)
    } finally {
      site.cleanup()
    }
    // 仅「宽限末 daemon 仍在启动」（尚未健康即被杀，或首次健康前已记 health-fail）才值得加宽限重试；
    // 其余失败（已健康后被杀／收口异常／围栏行）与宽限无关，直接判负
    const graceShort = watching && result.error === null && result.healthFailBeforeHealthy >= 1 && result.healthFailWhileHealthy === 0
    if (!graceShort || attempt >= WATCHING_MAX_ATTEMPTS) {
      return watching
        ? { ...result, calibratedHealthyAfterMs, attempts: attempt, retriedGraces: retried.map((r) => r.startupGraceMs) }
        : { ...result, calibratedHealthyAfterMs: null }
    }
    retried.push({ startupGraceMs, healthyAfterMs: result.healthyAfterMs })
    startupGraceMs = Math.max(graceFloorMs, startupGraceMs * 2)
  }
}

async function main(argv) {
  if (argv[0] === '--daemon-once') {
    const opts = {}
    for (let i = 1; i < argv.length; i += 1) {
      const key = argv[i]
      if (key === '--calibrate') {
        opts[key] = '1'
        continue
      }
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`--daemon-once 参数缺值：${String(key)}`)
      opts[key] = value
      i += 1
    }
    await daemonOnce({
      configPath: opts['--config'],
      varDir: opts['--var-dir'],
      port: Number(opts['--port']),
      ttlMs: Number(opts['--ttl-ms']),
      delayMs: Number(opts['--delay-ms']),
      marker: opts['--marker'],
      minLifetimeMs: Number(opts['--min-lifetime-ms']),
      calibrate: opts['--calibrate'] === '1',
    })
    return 0
  }
  const opts = parseArgs(argv)
  const results = []
  if (opts.only === 'all' || opts.only === 'fence') {
    results.push(await runScenario('pre-fence', opts.ttlMs, opts.delayMs), await runScenario('post-fence', opts.ttlMs, opts.delayMs))
  }
  if (opts.only === 'all' || opts.only === 'guardian') {
    results.push(await runGuardianScenario('guardian-watching', GUARDIAN_TTL_MS, opts.delayMs), await runGuardianScenario('guardian-too-short', GUARDIAN_TTL_MS, opts.delayMs))
  }
  const ok = results.every((r) => r.ok)
  const payload = { ok, ttlMs: opts.ttlMs, guardianTtlMs: GUARDIAN_TTL_MS, delayMs: opts.delayMs, scenarios: results }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    for (const r of results) {
      const head = `[slow-boot:${r.phase}] ${r.ok ? 'PASS' : 'FAIL'}`
      if (r.phase === 'guardian-watching' || r.phase === 'guardian-too-short') {
        process.stdout.write(
          `${head} ttl=${String(r.ttlMs)}ms grace=${String(r.startupGraceMs)}ms daemonStarts=${String(r.daemonStarts)} healthFailBeforeStop=${String(r.healthFailBeforeStop)} healthFailRestart=${String(r.healthFailRestart)} daemonStop=${String(r.daemonStop)} fenceHits=${String(r.fenceHits.length)}${
            r.phase === 'guardian-watching'
              ? ` calib=${String(r.calibratedHealthyAfterMs)}ms healthyAfter=${String(r.healthyAfterMs)}ms attempts=${String(r.attempts)} retriedGraces=${JSON.stringify(r.retriedGraces)} stop=${String(r.stopReason)} postGraceWatch=${String(r.postGraceWatchMs)}ms`
              : ` killedByHealthFail=${String(r.killedByHealthFail)} everHealthy=${String(r.everHealthy)} lastStop=${String(r.lastStopReason)}`
          }${r.error === null ? '' : ` error=${r.error}`}\n`,
        )
        continue
      }
      process.stdout.write(
        `${head} ttl=${String(r.ttlMs)}ms delay=${String(r.delayMs)}ms elapsed=${String(r.elapsedMs)}ms ticks=${String(r.ticks)} stop=${r.stopReason} token=${String(r.fenceToken)} renewSeq=${String(r.renewSeq)} lockResidual=${String(r.lockResidual)}${r.lastError !== null ? ` error=${r.lastError}` : ''}\n`,
      )
    }
  }
  return ok ? 0 : 1
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(SELF)
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`[verify-writer-fence-slow-boot] 失败：${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}
