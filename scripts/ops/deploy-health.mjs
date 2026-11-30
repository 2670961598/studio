#!/usr/bin/env node
/**
 * deploy-health —— 部署成功判定（studio-dev-717）
 *
 * 背景（2026-11-04 20:21 实测 18778aa 部署）：
 *   ① 假成功窗口：`deploy.mjs deploy` 在 `launchctl kickstart -k` 后 **81ms** 就轮询到
 *      `health=ok pid=<旧 daemon pid>`——旧 daemon 尚未被 guardian 停完即被当作「部署成功」，
 *      state 里也记了旧 pid。
 *   ② writer-lease 重启竞态：新 daemon 首启因旧 daemon drain 中仍持台账写者租约 exit 1
 *      （`STALL writer-lease-held`），guardian 2s 退避重试后自愈；部署等待必须把「旧 daemon
 *      退出中/新 daemon 尚未起来」的过渡态计入等待，而不是首轮即判。
 *
 * 本模块只做一件事：**等「healthz 200 ∧ ok=true ∧ pid ≠ 部署前 pid」的新 daemon**。
 *   - previousPid = 部署前（kickstart 之前）探测到的 daemon pid；null=部署前 daemon 未运行
 *     （此时任一健康 daemon 视为替换完成——没有「旧进程」可混淆）。
 *   - 过渡态（旧 pid 仍响应 / 连接不可达 / HTTP 非 200 / pid 缺失）全部只记录观测并继续等，
 *     直到超时——统一覆盖假成功窗口与 writer-lease 重试窗口。
 *   - 纯 IO 面：fetch/sleep/now 全注入，测试零网络、零真实计时（除显式集成用例）。
 *
 * 手工演练（717 evidence）：用 node:http 假旧/新 daemon 复现「旧 pid 仍 200 → 不可达 →
 * 新 pid 200」时序，证明旧实现会假成功、新实现不会。
 *
 * 门禁（task-177；docs/quality/writer-fencing.md §9.4、docs/plan/studio-next-restart-runbook.md §三）：
 *   - `timeoutMs` 只约束「新 pid 首次健康」的等待上限（117 万行台账冷启动实测 79–160s）；`soakMs` 观察窗**另计**
 *     （旧语义 soak 挤占同一预算：冷启动 >150s 必败）。总时长有界：timeoutMs + soakMs + 一个轮询。
 *   - 下限 `DEPLOY_GATE_FLOOR`（health 等待上限 ≥240s、soak ≥90s）fail-closed；演练/测试须显式
 *     `--relax-gate <原因>`（原因落盘到结果，不得静默放宽）。
 *   - `--daemon-log`：只扫本次等待期间**新增**的日志行（启动时记文件偏移），命中写者租约/围栏失效类
 *     写者围栏失效行 `STALL/writer-fence-(expired|stale|rejected|corrupt|missing)` → exit 3 并打印命中原文；
 *     `STALL/writer-lease-held`（旧 daemon drain 过渡态，guardian 退避自愈）只记 `transients` 不判失败；
 *     业务事件词（STALL_SILENT／STALL 响置/咬合/收口）、`writer-fence-released`、`STALL/write-mode-*` 不计。
 *
 * 类型（JSDoc；本文件是 .mjs，不依赖 TS 语法）：
 * @typedef {{kind: 'ok'|'previous-pid'|'not-ready', http: number|null, pid: number|null, okBody: boolean, reason?: string, atMs: number,
 *            reasons?: string[], lagMs?: number|null}} HealthProbe
 * @typedef {'acquire'|'soak'} HealthWaitPhase
 * @typedef {{replaced: boolean, pid: number|null, previousPid: number|null, waitedMs: number, totalMs: number, soakMs: number, observations: HealthProbe[], phase: HealthWaitPhase, reason?: string}} HealthWaitResult
 * @typedef {{clean: boolean, hits: string[], transients: string[]}} FenceStallScan
 * @typedef {{file: string, offsetBytes: number, scannedBytes: number, clean: boolean, hits: string[], transients: string[]}} FenceLogReport
 */

import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 生产部署持续存活观察窗口（task-174 P0；2026-11-29 writer-fence 启动 TTL 竞态事故门禁）：
 * 新 pid 必须连续 health ok 满 ≥90s（task-178 起默认 TTL 120s→续期周期 40s：≈2 个续期周期，覆盖第 1/2 次续期），
 * 防止「首探 200 后在首轮/二轮续期自杀退出」的假成功窗口。
 */
export const DEFAULT_HEALTH_SOAK_MS = 90_000

/**
 * 部署门禁下限（task-177；单一来源——guardian 侧 `startupRestartDeadlineMs` 须 ≥ healthTimeoutMs，
 * scripts/guardian.mjs 的 STARTUP_RESTART_DEADLINE_FLOOR_MS 与 healthTimeoutMs 缺省同值，测试钉死）。
 * healthTimeoutMs 是**硬下限**（低于须 --relax-gate）——240s 仍是合法慢启动的底线，task-182 不动它。
 */
export const DEPLOY_GATE_FLOOR = Object.freeze({ healthTimeoutMs: 240_000, soakMs: 90_000 })

/**
 * health 等待上限缺省（task-182）：300s——对齐实测（2026-11-30 重部署 boot-reverify 首跑 120s 超时＋
 * 退避 120s＋重试 24s → health 288s 才 ok，缺省 240s 会把合法慢启动误判部署失败）。修复后预期 ≈80s，
 * 300s 是「首跑超时后重试仍成功」整条路径的上限；guardian 侧 STARTUP_RESTART_DEADLINE_FLOOR_MS 与此同值。
 */
export const DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS = 300_000

/**
 * 门禁下限校验（fail-closed）：低于下限且无 `relaxedReason`（非空）→ ok=false。
 * @param {{healthTimeoutMs: number, soakMs: number, relaxedReason?: string}} gate
 * @returns {{ok: boolean, relaxed: boolean, violations: string[], relaxedReason?: string}}
 */
export function validateDeployGate(gate) {
  /** @type {string[]} */
  const violations = []
  if (!Number.isInteger(gate.healthTimeoutMs) || gate.healthTimeoutMs < DEPLOY_GATE_FLOOR.healthTimeoutMs) {
    violations.push(`health 等待上限 ${String(gate.healthTimeoutMs)}ms < ${String(DEPLOY_GATE_FLOOR.healthTimeoutMs)}ms`)
  }
  if (!Number.isInteger(gate.soakMs) || gate.soakMs < DEPLOY_GATE_FLOOR.soakMs) {
    violations.push(`soak ${String(gate.soakMs)}ms < ${String(DEPLOY_GATE_FLOOR.soakMs)}ms`)
  }
  if (violations.length === 0) return { ok: true, relaxed: false, violations }
  const relaxedReason = typeof gate.relaxedReason === 'string' ? gate.relaxedReason.trim() : ''
  if (relaxedReason === '') return { ok: false, relaxed: false, violations }
  return { ok: true, relaxed: true, violations, relaxedReason }
}

/**
 * 写者**围栏失效**类日志行（门禁命中；2026-11-29 事故原文 `[serve] 停机（error：STALL/writer-fence-expired：写者租约
 * TTL 已过期…`）：`STALL/writer-fence-(expired|stale|rejected|corrupt|missing)` 及其空格写法、独立子因词。
 * 不计：`writer-fence-released`（停机正常释放）、业务事件词（STALL_SILENT、STALL 响置/咬合/收口）、
 * `STALL/write-mode-*`（只读面拒写，非围栏失效）。
 */
export const FENCE_STALL_LINE = /\bSTALL[\/ ]writer-fence-(?:expired|stale|rejected|corrupt|missing)\b|\bwriter-fence-(?:expired|stale|rejected|corrupt|missing)\b/

/**
 * 写者租约仍被旧 daemon 持有的过渡态行（新 daemon 首启撞上旧 daemon drain）：只记 `transients` 不判失败——
 * guardian 退避重试自愈（717 口径），且「新 pid 健康＋soak」已由健康等待验证；若始终未自愈，健康等待自会失败。
 */
export const LEASE_HELD_LINE = /\bSTALL[\/ ]writer-lease-held\b/

/**
 * 扫描日志文本：收集围栏失效行（hits，原文截 240 字）与租约过渡态行（transients）。
 * @param {string} text
 * @returns {FenceStallScan}
 */
export function scanFenceStallLog(text) {
  /** @type {string[]} */
  const hits = []
  /** @type {string[]} */
  const transients = []
  const clip = (line) => (line.length > 240 ? `${line.slice(0, 240)}…` : line)
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd()
    if (FENCE_STALL_LINE.test(line)) hits.push(clip(line))
    else if (LEASE_HELD_LINE.test(line)) transients.push(clip(line))
  }
  return { clean: hits.length === 0, hits, transients }
}

/**
 * 读日志文件自 `offsetBytes` 起的新增内容（文件缺失→null；偏移超过文件长度＝无新增）。
 * @param {string} file
 * @param {number} offsetBytes
 * @returns {{text: string, bytes: number}|null}
 */
export function readLogSlice(file, offsetBytes) {
  let buffer
  try {
    buffer = readFileSync(file)
  } catch {
    return null
  }
  const start = Math.min(Math.max(0, offsetBytes), buffer.length)
  return { text: buffer.subarray(start).toString('utf8'), bytes: buffer.length }
}

/**
 * 记录日志文件当前字节数（扫描起点；缺失→0）。
 * @param {string} file
 * @returns {number}
 */
export function logFileBytes(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/**
 * 单次探测（fetch 注入；AbortSignal 超时；JSON 坏/网络错=not-ready 不抛）。
 * @param {string} url
 * @param {number|null} previousPid
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number, nowImpl?: () => number}} [options]
 * @returns {Promise<HealthProbe>}
 */
export async function probeDeployHealth(url, previousPid, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 5_000
  const nowImpl = options.nowImpl ?? (() => Date.now())
  const atMs = nowImpl()
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
    const body = await response.json().catch(() => null)
    const pid = body !== null && typeof body.pid === 'number' && Number.isFinite(body.pid) ? body.pid : null
    const okBody = body !== null && body.ok === true
    // task-179 观测字段（不是放行条件）：healthz `reasons` 原文（如 chain-verifying）与 `loop.lagMs`——
    // 「进程在应答的 503」与「无应答（unreachable）」必须在落盘记录里分得清（docs/quality/event-loop-stall-bound.md §7）
    const seen = classifyProbeBody(body)
    const extra = { reasons: seen.reasons, lagMs: seen.lagMs }
    if (response.status !== 200) {
      return { kind: 'not-ready', http: response.status, pid, okBody, reason: `http-${String(response.status)}`, atMs, ...extra }
    }
    if (!okBody) return { kind: 'not-ready', http: response.status, pid, okBody, reason: 'body-not-ok', atMs, ...extra }
    if (pid === null) return { kind: 'not-ready', http: response.status, pid, okBody, reason: 'body-pid-missing', atMs, ...extra }
    if (previousPid !== null && pid === previousPid) {
      // 假成功窗口：旧 daemon 尚未停完仍在应答——不得判成功
      return { kind: 'previous-pid', http: response.status, pid, okBody, reason: 'still-previous-pid', atMs, ...extra }
    }
    return { kind: 'ok', http: response.status, pid, okBody, atMs, ...extra }
  } catch (err) {
    // 过渡态（连接拒绝/超时）=旧 daemon 已停、新 daemon 尚未起（含 writer-lease 首启失败重试窗）
    return {
      kind: 'not-ready',
      http: null,
      pid: null,
      okBody: false,
      reasons: [],
      lagMs: null,
      reason: `unreachable:${err instanceof Error ? err.message : String(err)}`,
      atMs,
    }
  }
}

/**
 * 从 healthz 体取观测字段：`reasons`（字符串数组原文）与 `loop.lagMs`（有限数字，否则 null）。体坏/缺字段＝空值。
 * @param {unknown} body
 * @returns {{reasons: string[], lagMs: number|null}}
 */
export function classifyProbeBody(body) {
  const reasons = body !== null && typeof body === 'object' && Array.isArray(/** @type {any} */ (body).reasons)
    ? /** @type {unknown[]} */ (/** @type {any} */ (body).reasons).filter((r) => typeof r === 'string')
    : []
  const loop = body !== null && typeof body === 'object' ? /** @type {any} */ (body).loop : undefined
  const lag = loop !== null && typeof loop === 'object' ? /** @type {any} */ (loop).lagMs : undefined
  return { reasons, lagMs: typeof lag === 'number' && Number.isFinite(lag) ? lag : null }
}

/**
 * 探测归类（摘要用）：`ok`／`previous-pid`／`unreachable`（无应答）／`<http>[<reasons 用 + 连接>]`（进程在应答的 not-ready，
 * 如 `503[chain-verifying]`）。只影响可读摘要，不影响判定。
 * @param {HealthProbe} probe
 * @returns {string}
 */
export function probeClass(probe) {
  if (probe.kind !== 'not-ready') return probe.kind
  if (probe.http === null) return 'unreachable'
  const reasons = Array.isArray(probe.reasons) ? probe.reasons : []
  return `${String(probe.http)}${reasons.length > 0 ? `[${reasons.join('+')}]` : ''}`
}

/**
 * 观测汇总（task-179；只观测不判）：`unreachableProbes`＝无应答探数；`loopLagMaxMs`＝各探 `loop.lagMs` 的最大值（都无＝null）。
 * @param {HealthWaitResult} result
 * @returns {{unreachableProbes: number, loopLagMaxMs: number|null}}
 */
export function healthObservations(result) {
  let loopLagMaxMs = null
  let unreachableProbes = 0
  for (const probe of result.observations) {
    if (probe.kind === 'not-ready' && probe.http === null) unreachableProbes += 1
    if (typeof probe.lagMs === 'number' && (loopLagMaxMs === null || probe.lagMs > loopLagMaxMs)) loopLagMaxMs = probe.lagMs
  }
  return { unreachableProbes, loopLagMaxMs }
}

/**
 * 等「新 daemon」就绪并持续存活：healthz 200 ∧ ok=true ∧ pid ≠ previousPid，且当 `soakMs > 0`
 * 时同一新 pid 须连续健康满 `soakMs`（期间任何非 ok 或 pid 变更均重置观察窗，防续期自杀假成功）。
 * - previousPid=null（部署前 daemon 未运行）：任一健康 daemon 即视为替换完成。
 * - `timeoutMs`＝新 pid **首次健康**的等待上限；首健康后 soak 另计（上限已过仍存活则等满 soak）。
 *   候选在等待上限后失守（soak-interrupted）或到期仍无健康新 pid → replaced=false + 观测序列
 *   （含最后 pid/reason/phase），调用方据此报错并给回滚提示。`waitedMs`＝最终候选首次健康用时。
 * - 成功返回 phase='acquire'（soak=0）或 'soak'（soak>0）。
 * @param {{url: string, previousPid: number|null, timeoutMs: number, soakMs?: number, intervalMs?: number, probeTimeoutMs?: number, fetchImpl?: typeof fetch, sleepImpl?: (ms: number) => Promise<void>, nowImpl?: () => number}} options
 * @returns {Promise<HealthWaitResult>}
 */
export async function waitForReplacedDaemon(options) {
  const intervalMs = options.intervalMs ?? 1_000
  const soakMs = options.soakMs ?? 0
  if (!Number.isFinite(soakMs) || soakMs < 0) throw new Error('soakMs 必须是非负有限数字')
  const sleepImpl = options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const nowImpl = options.nowImpl ?? (() => Date.now())
  const startedAt = nowImpl()
  // 等待上限只约束「新 pid 首次健康」；soak 另计（task-177：冷启动 79–160s 不得与 soak 争同一预算）
  const acquireDeadlineMs = startedAt + options.timeoutMs
  /** @type {HealthProbe[]} */
  const observations = []
  let last = null
  /** @type {number|null} */
  let candidatePid = null
  /** @type {number|null} */
  let candidateSinceMs = null
  /** @param {HealthWaitPhase} phase @param {string} reason */
  const fail = (phase, reason) => ({
    replaced: false,
    pid: last !== null ? last.pid : null,
    previousPid: options.previousPid,
    waitedMs: nowImpl() - startedAt,
    totalMs: nowImpl() - startedAt,
    soakMs: 0,
    observations,
    phase,
    reason,
  })
  for (;;) {
    const probe = await probeDeployHealth(options.url, options.previousPid, {
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.probeTimeoutMs !== undefined ? { timeoutMs: options.probeTimeoutMs } : {}),
      nowImpl,
    })
    last = probe
    observations.push(probe)
    if (probe.kind === 'ok') {
      if (soakMs <= 0) {
        return { replaced: true, pid: probe.pid, previousPid: options.previousPid, waitedMs: probe.atMs - startedAt, totalMs: nowImpl() - startedAt, soakMs: 0, observations, phase: 'acquire' }
      }
      if (candidatePid !== probe.pid) {
        candidatePid = probe.pid
        candidateSinceMs = probe.atMs
      } else if (candidateSinceMs !== null && probe.atMs - candidateSinceMs >= soakMs) {
        return {
          replaced: true,
          pid: probe.pid,
          previousPid: options.previousPid,
          waitedMs: (candidateSinceMs ?? probe.atMs) - startedAt,
          totalMs: nowImpl() - startedAt,
          soakMs: probe.atMs - (candidateSinceMs ?? probe.atMs),
          observations,
          phase: 'soak',
        }
      }
    } else if (candidatePid !== null) {
      // 持续存活窗中断（退回旧 pid / 503 / 不可达 / 自杀重启）：重置观察窗，禁止假成功
      const lostPid = candidatePid
      const lostReason = probe.reason ?? probe.kind
      candidatePid = null
      candidateSinceMs = null
      // 等待上限已过：不再等第二次就绪（总时长有界：timeoutMs + soakMs + 一个轮询）
      if (probe.atMs > acquireDeadlineMs) return fail('soak', `soak-interrupted(pid=${String(lostPid)}, ${lostReason})`)
    }
    if (probe.atMs > acquireDeadlineMs && candidatePid === null) {
      return fail('acquire', last.reason ?? last.kind)
    }
    await sleepImpl(intervalMs)
  }
}

/**
 * 观测序列压缩成一行（错误信息/日志用；不全量刷屏）。
 * @param {HealthWaitResult} result
 * @returns {string}
 */
export function summarizeHealthWait(result) {
  /** @type {string[]} */
  // task-179：not-ready 细分为「进程在应答的 503[reasons]」与「unreachable（无应答）」——15:11 事故里前者是预期、后者才是停顿现场
  const transitions = []
  for (const probe of result.observations) {
    const cls = probeClass(probe)
    if (transitions.length === 0 || transitions[transitions.length - 1] !== cls) transitions.push(cls)
  }
  const lastPid = result.pid !== null ? `last-pid=${String(result.pid)}` : 'last-pid=none'
  const soakPart = typeof result.soakMs === 'number' && result.soakMs > 0 ? `；soak=${String(result.soakMs)}ms` : ''
  const observed = healthObservations(result)
  const lagPart = observed.loopLagMaxMs === null ? '' : `；loop-lag-max=${String(observed.loopLagMaxMs)}ms`
  return `previous-pid=${result.previousPid === null ? 'none' : String(result.previousPid)}；${lastPid}；probes=${String(result.observations.length)}；transitions=${transitions.join('→')}；phase=${result.phase}；waited=${String(result.waitedMs)}ms${soakPart}；total=${String(result.totalMs)}ms；unreachable=${String(observed.unreachableProbes)}${lagPart}；reason=${result.reason ?? 'ok'}`
}

// ————————————————————————— CLI（717 演练/测试用；与 deploy.mjs 共用同一实现） —————————————————————————
/**
 * 扫 `daemonLog` 自 `offsetBytes` 起的新增日志（task-177 门禁：无 STALL/writer-fence）。
 * 未指定 daemonLog → 'unchecked'（如实报「未检」而非「干净」）。
 * @param {string|undefined} daemonLog
 * @param {number} offsetBytes
 * @returns {FenceLogReport|'unchecked'}
 */
export function scanDaemonLogSince(daemonLog, offsetBytes) {
  if (daemonLog === undefined) return 'unchecked'
  const slice = readLogSlice(daemonLog, offsetBytes)
  if (slice === null) return { file: daemonLog, offsetBytes, scannedBytes: 0, clean: false, hits: [`daemon-log-missing:${daemonLog}`], transients: [] }
  const scan = scanFenceStallLog(slice.text)
  return {
    file: daemonLog,
    offsetBytes,
    scannedBytes: slice.bytes - Math.min(offsetBytes, slice.bytes),
    clean: scan.clean,
    hits: scan.hits,
    transients: scan.transients,
  }
}

async function main(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      process.stdout.write(
        '用法：node scripts/ops/deploy-health.mjs --url <healthz> --previous-pid <pid|none> [--timeout-ms 300000] [--soak-ms 90000] [--interval-ms 1000]\n' +
          '       [--daemon-log <daemon.log>] [--relax-gate <原因>] [--once] [--json]\n' +
          '  部署成功判定（717 + task-174/177）：等 healthz 200∧ok=true∧pid≠部署前 pid（--timeout-ms 只约束首次健康）；\n' +
          '  --soak-ms>0 时同新 pid 须连续健康满观察窗（另计）；--daemon-log 扫本次等待期间新增行，命中写者围栏失效\n' +
          '  STALL/writer-fence-*（expired/stale/rejected/corrupt/missing）→ exit 3；writer-lease-held 过渡态只记 transients。\n' +
          '  --timeout-ms 缺省 300000（实测对齐，task-182）；门禁下限：--timeout-ms ≥240000 且 --soak-ms ≥90000，\n' +
          '  演练/测试须 --relax-gate <原因>。\n' +
          '  exit 0=全过；2=等待上限内新 pid 未健康；3=soak 未满/中断或 daemon 日志命中围栏失效；1=用法或门禁下限错误\n',
      )
      return 0
    }
      if (token === '--json' || token === '--once' || token === '--wait') {
      opts[token.slice(2)] = true
      continue
    }
    const key = token.replace(/^--/, '')
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`参数缺值：${token}`)
    opts[key] = value
    i += 1
  }
  if (typeof opts.url !== 'string' || opts.url === '') throw new Error('缺少 --url')
  const rawPid = typeof opts['previous-pid'] === 'string' ? opts['previous-pid'] : 'none'
  const previousPid = rawPid === 'none' ? null : Number(rawPid)
  if (previousPid !== null && (!Number.isInteger(previousPid) || previousPid < 0)) throw new Error('--previous-pid 必须是整数或 none')
  const timeoutMs = opts['timeout-ms'] !== undefined ? Number(opts['timeout-ms']) : DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS
  const soakMs = opts['soak-ms'] !== undefined ? Number(opts['soak-ms']) : DEFAULT_HEALTH_SOAK_MS
  if (!Number.isFinite(soakMs) || soakMs < 0) throw new Error('--soak-ms 必须是非负整数')
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('--timeout-ms 必须是非负有限数字')
  const intervalMs = opts['interval-ms'] !== undefined ? Number(opts['interval-ms']) : 1_000
  if (typeof opts['daemon-log'] !== 'undefined' && (typeof opts['daemon-log'] !== 'string' || opts['daemon-log'] === '')) throw new Error('--daemon-log 必须是非空路径')
  const emit = (payload) => {
    if (opts.json === true) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    else process.stdout.write(`${payload.summary ?? JSON.stringify(payload)}\n`)
  }
  if (opts.once === true) {
    const probe = await probeDeployHealth(opts.url, previousPid)
    const payload = { mode: 'once', kind: probe.kind, pid: probe.pid, previousPid, http: probe.http, reason: probe.reason ?? null, summary: `probe kind=${probe.kind} pid=${probe.pid ?? 'none'} reason=${probe.reason ?? 'ok'}` }
    emit(payload)
    return probe.kind === 'ok' ? 0 : 2
  }
  const gate = validateDeployGate({ healthTimeoutMs: timeoutMs, soakMs, ...(typeof opts['relax-gate'] === 'string' ? { relaxedReason: opts['relax-gate'] } : {}) })
  if (!gate.ok) {
    throw new Error(`部署门禁下限未满足（fail-closed；task-177）：${gate.violations.join('；')}——演练/测试请显式 --relax-gate <原因>`)
  }
  const daemonLog = typeof opts['daemon-log'] === 'string' ? opts['daemon-log'] : undefined
  const logOffsetBytes = daemonLog !== undefined ? logFileBytes(daemonLog) : 0
  const result = await waitForReplacedDaemon({ url: opts.url, previousPid, timeoutMs, soakMs, intervalMs })
  const fenceLog = scanDaemonLogSince(daemonLog, logOffsetBytes)
  const payload = {
    mode: 'wait',
    ...result,
    gate: { healthTimeoutMs: timeoutMs, soakMs, ...(gate.relaxed ? { relaxed: true, relaxedReason: gate.relaxedReason, violations: gate.violations } : { relaxed: false }) },
    fenceLog,
    ...healthObservations(result),
    summary: summarizeHealthWait(result),
  }
  emit(payload)
  if (!result.replaced) return result.phase === 'soak' ? 3 : 2
  return fenceLog === 'unchecked' || fenceLog.clean ? 0 : 3
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  try {
    const code = await main(process.argv.slice(2))
    process.exit(code)
  } catch (err) {
    process.stderr.write(`[deploy-health] 失败：${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}
