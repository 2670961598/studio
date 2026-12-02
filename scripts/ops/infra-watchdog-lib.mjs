#!/usr/bin/env node
/**
 * infra-watchdog-lib —— 基础设施守护纯面（studio-dev-774）
 *
 * 拆件理由：774 主脚本含 CLI/launchd 编排，受 600 行阈约束；探测/状态机/退避/限流全部
 * 纯函数或注入式 IO 放本件，测试经 `node --test scripts/ops/infra-watchdog*.test.mjs` 覆盖。
 *
 * 铁律：只依赖 node 标准库；不 import daemon/公司目录/契约；只探测与「按配置执行命令」，
 * 不修改业务逻辑/端口/契约。默认只读探测；恢复动作由调用方按配置启用（默认开、可关）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import path from 'node:path'
import process from 'node:process'

/** 缺省配置（主机无关；路径全部由安装侧替换）。恢复命令缺省按 macOS/Docker Desktop 场景。 */
export const DEFAULT_WATCHDOG_CONFIG = Object.freeze({
  schema: 'studio-next/infra-watchdog-config/v1',
  probeIntervalMs: 15_000,
  failureThreshold: 2,
  alertRepeatMs: 300_000,
  recovery: { enabled: true, cooldownMs: 600_000, maxPerHour: 3 },
  /** boot/deploy 抑制窗（studio-dev 812 后续单；缺省启用；仅抑制 recovery，不抑制告警） */
  suppression: { bootUptimeMs: 120_000, deployWindowMs: 120_000 },
  probes: {
    docker: { socket: '/var/run/docker.sock', timeoutMs: 3_000 },
    matrix: { url: 'http://127.0.0.1:8008/_matrix/client/versions', timeoutMs: 3_000 },
    taiga: { url: 'http://127.0.0.1:9000/api/v1/', timeoutMs: 3_000 },
    studioDev: { url: 'http://127.0.0.1:8788/healthz', timeoutMs: 3_000, guardianLabel: 'io.studionext.daemon' },
    /** M5-4a（plan/08 §1.B#8）：chatd=新装默认 IM 探针；socket=null 时不出现在目标集（安装侧替换路径） */
    chatd: { socket: null, tokenFile: null, timeoutMs: 3_000, guardianLabel: null },
    studioProfit: { processPattern: null, guardianLabel: null },
    /**
     * task-204 P1（事故-portal8800-DB连接失鲜）：公司门户 :8800 探针。url=null 时不进目标集（安装侧在
     * infra-watchdog.json 打开——见 ops/launchd/infra-watchdog.example.json `portal`）；url 是**基址**，
     * 双端点由 probePortal 内定：`/`（200+HTML）与 `/api/stats`（200+JSON ok:true）。
     */
    portal: { url: null, timeoutMs: 5_000, guardianLabel: null },
  },
  containers: [],
})

/** 门户 kickstart 后的重启窗口（开库含全量链校验，生产 10–30s）：recovery-attempt 事件标注 restartWindowSec，哨班据此不误判 */
export const PORTAL_RESTART_WINDOW_MS = 30_000

const TARGET_ORDER = ['docker', 'matrix', 'taiga', 'studioDev', 'portal', 'chatd', 'studioProfit']

/** docker 栈目标（M5-4a：docker CLI 缺席时整组让位——matrix/taiga 现役部署都在容器面） */
const DOCKER_STACK_TARGET = /^(?:docker|matrix|taiga|container:)/u

/** 配置归一化（缺省补全 + 基本形状校验；非法抛错，fail-fast 不猜） */
export function normalizeConfig(raw) {
  if (typeof raw !== 'object' || raw === null) throw new Error('infra-watchdog 配置必须是 JSON 对象')
  const cfg = raw
  if (cfg.schema !== undefined && cfg.schema !== 'studio-next/infra-watchdog-config/v1') {
    throw new Error(`infra-watchdog 配置 schema 不符：${String(cfg.schema)}`)
  }
  const probes = { ...DEFAULT_WATCHDOG_CONFIG.probes, ...(cfg.probes ?? {}) }
  for (const [name, probe] of Object.entries(probes)) {
    if (typeof probe !== 'object' || probe === null) throw new Error(`probes.${name} 必须是对象`)
    for (const key of ['url', 'socket', 'tokenFile', 'processPattern', 'guardianLabel']) {
      const value = probe[key]
      if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`probes.${name}.${key} 必须是字符串或 null`)
    }
  }
  const positive = (value, name, fallback) => {
    if (value === undefined) return fallback
    const num = Number(value)
    if (!Number.isFinite(num) || num <= 0) throw new Error(`${name} 必须是正整数`)
    return Math.trunc(num)
  }
  const recovery = { ...DEFAULT_WATCHDOG_CONFIG.recovery, ...(cfg.recovery ?? {}) }
  const normalized = {
    schema: DEFAULT_WATCHDOG_CONFIG.schema,
    probeIntervalMs: positive(cfg.probeIntervalMs, 'probeIntervalMs', DEFAULT_WATCHDOG_CONFIG.probeIntervalMs),
    failureThreshold: positive(cfg.failureThreshold, 'failureThreshold', DEFAULT_WATCHDOG_CONFIG.failureThreshold),
    alertRepeatMs: positive(cfg.alertRepeatMs, 'alertRepeatMs', DEFAULT_WATCHDOG_CONFIG.alertRepeatMs),
    recovery: {
      enabled: recovery.enabled !== false,
      cooldownMs: positive(recovery.cooldownMs, 'recovery.cooldownMs', DEFAULT_WATCHDOG_CONFIG.recovery.cooldownMs),
      maxPerHour: positive(recovery.maxPerHour, 'recovery.maxPerHour', DEFAULT_WATCHDOG_CONFIG.recovery.maxPerHour),
    },
    probes,
    containers: Array.isArray(cfg.containers) ? cfg.containers.map(String) : [],
    logDir: typeof cfg.logDir === 'string' && cfg.logDir !== '' ? cfg.logDir : null,
    alertsFile: typeof cfg.alertsFile === 'string' && cfg.alertsFile !== '' ? cfg.alertsFile : null,
    stateFile: typeof cfg.stateFile === 'string' && cfg.stateFile !== '' ? cfg.stateFile : null,
    recoveryCommands: normalizeRecoveryCommands(cfg.recoveryCommands),
    alertOnly: cfg.alertOnly === true,
    suppression: normalizeSuppression(cfg.suppression),
    deployStateFile: typeof cfg.deployStateFile === 'string' && cfg.deployStateFile !== '' ? cfg.deployStateFile : null,
  }
  return normalized
}

/**
 * 恢复命令表归一化（774/B1：数组或 docker 对象两形状；由调用方 spawn 直接执行）
 *
 * - 常规键：非空字符串数组；
 * - `docker`：允许 `{dockerKill?: string[], dockerStart?: string[]}` 对象（shipped example 形状，
 *   与 recoveryPlan 期望一致；两键均可缺省——缺省回落内置 `pkill Docker.app`/`open -a Docker`）。
 * 未知键/未知 docker 子键/空对象一律 fail-fast，避免「example 能写、跑起来配置非法」。
 */
export function normalizeRecoveryCommands(raw) {
  if (raw === undefined) return {}
  if (typeof raw !== 'object' || raw === null) throw new Error('recoveryCommands 必须是对象')
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      if (value.length === 0 || !value.every((item) => typeof item === 'string' && item !== '')) {
        throw new Error(`recoveryCommands.${key} 必须是非空字符串数组`)
      }
      out[key] = [...value]
      continue
    }
    if (key === 'docker' && typeof value === 'object' && value !== null) {
      const docker = {}
      const unknown = Object.keys(value).filter((sub) => sub !== 'dockerKill' && sub !== 'dockerStart')
      if (unknown.length > 0) throw new Error(`recoveryCommands.docker 含未知子键：${unknown.join('/')}（只允许 dockerKill/dockerStart）`)
      for (const sub of ['dockerKill', 'dockerStart']) {
        const commands = value[sub]
        if (commands === undefined) continue
        if (!Array.isArray(commands) || commands.length === 0 || !commands.every((item) => typeof item === 'string' && item !== '')) {
          throw new Error(`recoveryCommands.docker.${sub} 必须是非空字符串数组`)
        }
        docker[sub] = [...commands]
      }
      if (Object.keys(docker).length === 0) throw new Error('recoveryCommands.docker 至少需 dockerKill 或 dockerStart（或整块省略走内置默认）')
      out[key] = docker
      continue
    }
    throw new Error(`recoveryCommands.${key} 必须是非空字符串数组（docker 可为 {dockerKill,dockerStart} 对象）`)
  }
  return out
}

/** 抑制窗配置归一化（缺省=120s/120s；未知键 fail-fast 保持配置纪律） */
export function normalizeSuppression(raw) {
  if (raw === undefined) return { ...DEFAULT_WATCHDOG_CONFIG.suppression }
  if (typeof raw !== 'object' || raw === null) throw new Error('suppression 必须是对象')
  const unknown = Object.keys(raw).filter((k) => k !== 'bootUptimeMs' && k !== 'deployWindowMs')
  if (unknown.length > 0) throw new Error(`suppression 含未知键：${unknown.join('/')}`)
  const positive = (value, name, fallback) => {
    if (value === undefined) return fallback
    const num = Number(value)
    if (!Number.isFinite(num) || num <= 0) throw new Error(`suppression.${name} 必须是正整数`)
    return Math.trunc(num)
  }
  return {
    bootUptimeMs: positive(raw.bootUptimeMs, 'bootUptimeMs', DEFAULT_WATCHDOG_CONFIG.suppression.bootUptimeMs),
    deployWindowMs: positive(raw.deployWindowMs, 'deployWindowMs', DEFAULT_WATCHDOG_CONFIG.suppression.deployWindowMs),
  }
}

/**
 * 部署状态抑制判定（纯函数；state=deploy.mjs 状态文件解析形）：
 *   - state.state==='deploying'（兼容 status）→ deploying；
 *   - deployedAt（ISO 或 ms）距今 < deployWindowMs → deploy-recent；
 * 非法/缺失=null（fail-open，不加噪声）。
 */
export function deploySuppressionReason(deployState, now, windowMs) {
  if (typeof deployState !== 'object' || deployState === null) return null
  const state = typeof deployState.state === 'string' ? deployState.state : deployState.status
  if (state === 'deploying') return { reason: 'deploying' }
  const raw = deployState.deployedAt
  const at = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : Number.NaN
  if (!Number.isFinite(at)) return null
  const ageMs = now - at
  if (ageMs >= 0 && ageMs < windowMs) return { reason: 'deploy-recent', deployedAt: new Date(at).toISOString(), ageMs }
  return null
}

/** 探活结果 → 审计观测字段（loop.lagMs/uptimeMs 从 healthz body 取；拿不到=null，另记 lastReason） */
export function observabilityOf(probe, targetState) {
  const body = probe?.body
  const loopLagMs = body !== null && typeof body === 'object' && typeof body.loop?.lagMs === 'number' ? body.loop.lagMs : null
  const uptimeMs = body !== null && typeof body === 'object' && typeof body.uptimeMs === 'number' ? body.uptimeMs : null
  return {
    loopLagMs,
    uptimeMs,
    failures: targetState?.failures ?? 0,
    lastReason: targetState?.lastReason ?? null,
  }
}

/**
 * 失败拍抑制判定（纯函数；仅抑制 recovery，不抑制告警）：
 *   ① boot：本拍 body.uptimeMs < bootUptimeMs（即使探活失败也解析 503 body）或上次成功探活
 *      为低 uptime 且距今 < bootUptimeMs → 正在启动；
 *   ② deploy：每轮读取的 deployState 命中 deploying/近窗 → 部署中。
 * 返回 {reason,...} = 抑制；null = 不抑制（行为与旧版一致，fail-open）。
 */
export function suppressionOf({ target, probe, targetState, deployState, config, now }) {
  const windowMs = config.suppression?.bootUptimeMs ?? DEFAULT_WATCHDOG_CONFIG.suppression.bootUptimeMs
  if (target === 'studioDev') {
    const bodyUptime = probe?.body !== null && typeof probe?.body === 'object' && typeof probe.body.uptimeMs === 'number' ? probe.body.uptimeMs : null
    if (bodyUptime !== null && bodyUptime >= 0 && bodyUptime < windowMs) {
      return { reason: 'boot-uptime', uptimeMs: bodyUptime, loopLagMs: probe?.body?.loop?.lagMs ?? null }
    }
    const lastOkAt = targetState?.lastOkAt
    const lastOkUptime = targetState?.lastOkUptimeMs
    if (typeof lastOkAt === 'number' && typeof lastOkUptime === 'number' && now - lastOkAt < windowMs && lastOkUptime < windowMs) {
      return { reason: 'boot-recent', uptimeMs: lastOkUptime, loopLagMs: null, lastOkAt }
    }
  }
  const deploy = deploySuppressionReason(deployState, now, config.suppression?.deployWindowMs ?? DEFAULT_WATCHDOG_CONFIG.suppression.deployWindowMs)
  return deploy === null ? null : { ...deploy, loopLagMs: null, uptimeMs: null }
}

/** 读部署状态文件（缺失/坏 JSON → null=fail-open；只读不修改） */
export function readDeployStateFile(file) {
  if (typeof file !== 'string' || file === '' || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/** HTTP 探活（fetch 注入；AbortSignal 超时；恒不抛） */
export async function probeHttp(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 3_000
  const nowImpl = options.nowImpl ?? (() => Date.now())
  const startedAt = nowImpl()
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } })
    // expectHtml：读文本判「是 HTML 文档」（门户根页探针用；expectJson 必须同时为 false）
    const html = options.expectHtml === true ? await response.text().catch(() => '') : null
    const body = options.expectJson !== false ? await response.json().catch(() => null) : null
    const okStatus = options.expectStatus === undefined ? response.status === 200 : options.expectStatus.includes(response.status)
    const okBody = html !== null ? /<html[\s>]/u.test(html) : options.expectOkBody === true ? body !== null && typeof body === 'object' && body.ok === true : true
    const ok = okStatus && okBody
    return {
      ok,
      status: response.status,
      reason: ok ? 'ok' : okStatus ? 'body-not-ok' : `http-${String(response.status)}`,
      latencyMs: nowImpl() - startedAt,
      body: typeof body === 'object' && body !== null ? body : null,
    }
  } catch (err) {
    return { ok: false, status: null, reason: `unreachable:${err instanceof Error ? err.message : String(err)}`, latencyMs: nowImpl() - startedAt, body: null }
  }
}

/**
 * 公司门户探活（task-204 P1；事故-portal8800-DB连接失鲜-2026-12-02）：同端口**双端点都要过**——
 *   ① `/`：200 且为 HTML（台账读面失鲜时根页正是 500 malformed 的现场）；
 *   ② `/api/stats`：200 且 JSON `ok:true`（哨班巡检口径同此两端点）。
 * 任一不过=目标失败，reason 前缀点名端点：`root:http-500` / `root:body-not-ok` / `stats:body-not-ok` /
 * `stats:unreachable:…` / `stats:timeout`（classifyProbe 按 unreachable 归瞬态 warn，其余 error）。
 * 根页失败即短路（不再打 stats）；timeoutMs 对每个端点各算一次（根页含全树派生，生产 1–2s）。
 * url 为空 → not-configured（缺省不进目标集；安装侧配置后恒在）。
 */
export async function probePortal(baseUrl, options = {}) {
  const url = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/u, '') : ''
  if (url === '') return { ok: false, status: null, reason: 'not-configured', latencyMs: 0, body: null, endpoints: null }
  const timeoutMs = options.timeoutMs ?? DEFAULT_WATCHDOG_CONFIG.probes.portal.timeoutMs
  const shared = { timeoutMs, fetchImpl: options.fetchImpl, nowImpl: options.nowImpl }
  const root = await probeHttp(`${url}/`, { ...shared, expectJson: false, expectHtml: true })
  if (!root.ok) return { ok: false, status: root.status, reason: `root:${root.reason}`, latencyMs: root.latencyMs, body: null, endpoints: { root, stats: null } }
  const stats = await probeHttp(`${url}/api/stats`, { ...shared, expectOkBody: true })
  if (!stats.ok) return { ok: false, status: stats.status, reason: `stats:${stats.reason}`, latencyMs: root.latencyMs + stats.latencyMs, body: stats.body, endpoints: { root, stats } }
  return { ok: true, status: 200, reason: 'ok', latencyMs: root.latencyMs + stats.latencyMs, body: stats.body, endpoints: { root, stats } }
}

/** Docker daemon 探活（unix socket `GET /_ping`；connect 注入；恒不抛） */
export async function probeDockerSocket(socketPath, options = {}) {
  const connectImpl = options.connectImpl ?? connect
  const timeoutMs = options.timeoutMs ?? 3_000
  const nowImpl = options.nowImpl ?? (() => Date.now())
  const startedAt = nowImpl()
  return await new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        /* 竞态 */
      }
      resolve({ ...result, latencyMs: nowImpl() - startedAt })
    }
    const socket = connectImpl(socketPath)
    const timer = setTimeout(() => finish({ ok: false, status: null, reason: `timeout-after-${String(timeoutMs)}ms` }), timeoutMs)
    socket.once('error', (err) => finish({ ok: false, status: null, reason: `socket-error:${err instanceof Error ? err.message : String(err)}` }))
    socket.once('connect', () => {
      socket.write('GET /_ping HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n')
    })
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
    })
    socket.once('close', () => {
      const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(buffer)
      const status = statusMatch !== null ? Number(statusMatch[1]) : null
      if (status === 200 && /\bOK\b/.test(buffer)) finish({ ok: true, status, reason: 'ok' })
      else finish({ ok: false, status, reason: status === null ? 'bad-response' : `http-${String(status)}` })
    })
  })
}

/** 进程探活（pgrep -f -- pattern；exec 注入；恒不抛） */
export function probeProcess(pattern, options = {}) {
  const execImpl = options.execImpl
  if (typeof pattern !== 'string' || pattern === '') return { ok: false, reason: 'no-pattern' }
  try {
    const out = execImpl(['pgrep', '-f', '--', pattern])
    if (out.status !== 0) return { ok: false, reason: `not-running(pgrep=${String(out.status)})` }
    const pids = `${out.stdout ?? ''}`
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    return pids.length > 0 ? { ok: true, reason: 'ok', pids } : { ok: false, reason: 'not-running' }
  } catch (err) {
    return { ok: false, reason: `probe-error:${err instanceof Error ? err.message : String(err)}` }
  }
}

/**
 * chatd 探活（M5-4a，plan/08 §1.B#8）：workbench-transport/v1 NDJSON 帧 —— 与
 * scripts/ops/chatd-health.mjs 同 wire 格式（id 关联 + params.token 鉴权），但本件只发
 * health 一帧即可判活（运维探针粒度，不做 rooms.list 双步）。socket/tokenFile 未配置 →
 * not-configured（安装侧替换路径后才进目标集）。纪律：token 只用不回显（结果面零 token）。
 */
export async function probeChatd(socketPath, options = {}) {
  const connectImpl = options.connectImpl ?? connect
  const timeoutMs = options.timeoutMs ?? 3_000
  const nowImpl = options.nowImpl ?? (() => Date.now())
  if (typeof socketPath !== 'string' || socketPath === '') return { ok: false, reason: 'not-configured' }
  let token = options.token
  if (token === undefined || token === null || token === '') {
    const tokenFile = options.tokenFile ?? null
    if (tokenFile === null) return { ok: false, reason: 'token-missing' }
    if (!existsSync(tokenFile)) return { ok: false, reason: 'token-file-missing' }
    token = readFileSync(tokenFile, 'utf8').trim()
    if (token === '') return { ok: false, reason: 'token-file-empty' }
  }
  const startedAt = nowImpl()
  return await new Promise((resolve) => {
    let settled = false
    let buffer = ''
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        /* 竞态 */
      }
      resolve({ ...result, latencyMs: nowImpl() - startedAt })
    }
    const socket = connectImpl(socketPath)
    const timer = setTimeout(() => finish({ ok: false, reason: `timeout-after-${String(timeoutMs)}ms` }), timeoutMs)
    socket.once('error', (err) => finish({ ok: false, reason: `socket-error:${err instanceof Error ? err.message : String(err)}` }))
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ id: 'infra-watchdog-health', method: 'health', params: { token } })}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const idx = buffer.indexOf('\n')
      if (idx < 0) return
      const line = buffer.slice(0, idx).trim()
      if (line === '') return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return finish({ ok: false, reason: 'bad-response:non-json' })
      }
      if (msg.id !== 'infra-watchdog-health') return // 乱序他帧（不应发生）：忽略
      if (msg.ok !== true) {
        const code = msg.error?.code ?? 'WB_PROTOCOL'
        return finish({ ok: false, reason: `protocol-error:${String(code)}` })
      }
      const result = msg.result ?? {}
      const healthy = result.ok === true && result.protocol === 'workbench-transport/v1'
      finish({
        ok: healthy,
        reason: healthy ? 'ok' : `bad-health:ok=${JSON.stringify(result.ok)} protocol=${JSON.stringify(result.protocol)}`,
        server: typeof result.server === 'string' ? result.server : null,
      })
    })
    socket.once('close', () => finish({ ok: false, reason: 'closed-before-response' }))
  })
}

/** docker CLI 在位探测（M5-4a）：CLI 不在 PATH = Docker 未装/已退役 → docker 栈整组 SKIP（缺栈≠故障） */
export function dockerCliAvailable(options = {}) {
  const execImpl = options.execImpl
  if (typeof execImpl !== 'function') return { available: false, reason: 'no-exec' }
  try {
    const out = execImpl(['docker', '--version'])
    return { available: out.status === 0, reason: out.status === 0 ? 'ok' : `exit-${String(out.status)}` }
  } catch (err) {
    return { available: false, reason: `error:${err instanceof Error ? err.message : String(err)}` }
  }
}

/**
 * 目标集自动裁剪（M5-4a 纯函数）：docker CLI 缺席 → docker/matrix/taiga/container:* 整组让位。
 * SKIP 不是失败（不进 failures 计数、不触发告警/恢复）；daemon（studioDev）/chatd 探针恒在
 * （M5 新装默认面=localfile＋chatd，零 Docker 外部依赖——plan/08 §一）。
 */
export function trimDockerStackTargets(targets, dockerAvailable) {
  if (dockerAvailable === true) return { targets: [...targets], skipped: [] }
  const kept = []
  const skipped = []
  for (const target of targets) {
    if (DOCKER_STACK_TARGET.test(target)) skipped.push(target)
    else kept.push(target)
  }
  return { targets: kept, skipped }
}

/** 容器运行态探测（docker inspect -f {{.State.Running}}；exec 注入；恒不抛） */
export function probeContainer(name, options = {}) {
  const execImpl = options.execImpl
  try {
    const out = execImpl(['docker', 'inspect', '-f', '{{.State.Running}}', name])
    if (out.status !== 0) return { ok: false, running: false, reason: 'inspect-failed' }
    const running = `${out.stdout ?? ''}`.trim() === 'true'
    return running ? { ok: true, running, reason: 'ok' } : { ok: false, running: false, reason: 'not-running' }
  } catch (err) {
    return { ok: false, running: false, reason: `probe-error:${err instanceof Error ? err.message : String(err)}` }
  }
}

/** 连续失败→告警/恢复决策（纯函数；无 IO、无时钟） */
export function decideFailureActions({ failures, state, config, now, alertOnly }) {
  const threshold = config.failureThreshold
  const lastAlertAt = state?.lastAlertAt ?? 0
  const alertDue = failures >= threshold && now - lastAlertAt >= config.alertRepeatMs
  const recoverTimes = pruneRecoveryTimes(state?.recoveryTimes ?? [], now)
  const cooldownUntil = (state?.lastRecoveryAt ?? 0) + config.recovery.cooldownMs
  let recover = null
  if (!config.recovery.enabled) recover = { allowed: false, reason: 'recovery-disabled' }
  else if (alertOnly) recover = { allowed: false, reason: 'alert-only' }
  else if (failures < threshold) recover = { allowed: false, reason: 'below-threshold' }
  else if (now < cooldownUntil) recover = { allowed: false, reason: `cooldown-${String(cooldownUntil - now)}ms-left` }
  else if (recoverTimes.length >= config.recovery.maxPerHour) recover = { allowed: false, reason: `max-per-hour(${String(config.recovery.maxPerHour)})` }
  else recover = { allowed: true }
  return { alertDue, recover, recoveryTimes: recoverTimes }
}

/** 裁剪一小时前的恢复尝试时间戳（限流窗口） */
export function pruneRecoveryTimes(times, now, windowMs = 3_600_000) {
  return (times ?? []).filter((at) => Number.isFinite(at) && now - at < windowMs)
}

/** 一次探测结果汇总成分级事件（纯函数；供脚本落日志） */
export function classifyProbe(name, probe) {
  if (probe.ok) return { target: name, level: 'info', event: 'probe-ok', reason: 'ok', detail: probe }
  const transient = /timeout|unreachable|socket-error|probe-error/.test(String(probe.reason))
  return {
    target: name,
    level: transient ? 'warn' : 'error',
    event: 'probe-failed',
    reason: String(probe.reason),
    detail: probe,
  }
}

/** 读状态文件（缺失/坏 JSON → 空态；坏 JSON 抛给调用方决定是否降级） */
export function readWatchdogState(stateFile) {
  if (typeof stateFile !== 'string' || stateFile === '' || !existsSync(stateFile)) return {}
  const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
  return typeof parsed === 'object' && parsed !== null ? parsed : {}
}

/** 写状态文件（目录自动创建） */
export function writeWatchdogState(stateFile, state) {
  if (typeof stateFile !== 'string' || stateFile === '') return
  mkdirSync(path.dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

/** 追加 JSONL 告警/事件（失败不炸守护；返回是否写成功） */
export function appendJsonl(file, entry) {
  if (typeof file !== 'string' || file === '') return false
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 目标清单（固定顺序 + 容器目标展开） */
export function targetList(config) {
  const targets = TARGET_ORDER.filter((name) => config.probes[name] !== undefined)
  for (const name of config.containers) targets.push(`container:${name}`)
  return targets
}

/** 缺省日志/状态文件路径（未配置时回落到 logDir 或 /tmp） */
export function resolvePaths(config, fallbackDir) {
  const logDir = config.logDir ?? fallbackDir ?? '/tmp'
  return {
    logDir,
    alertsFile: config.alertsFile ?? path.join(logDir, 'infra-alerts.jsonl'),
    stateFile: config.stateFile ?? path.join(logDir, 'infra-watchdog-state.json'),
  }
}
