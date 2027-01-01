#!/usr/bin/env node
/**
 * deploy.mjs —— 部署隔离工具（studio-dev-708；docs/90-§六）
 *
 * 铁律：**运行中的 daemon 只执行「部署树」里已提交/已验证的代码**；主工作区只用于施工，
 * 可以脏（builder 未提交改动），任何重启/守护核自动拉起都不会加载主工作区代码。
 *
 * 形态：
 *   - 部署树 = 主仓之外的独立检出（git clone 或 git worktree；推荐 clone），固定在目标 commit；
 *   - 已验证事实 = `deploy-state.json` 记录的 `targetCommit` + `tree`（git tree sha1）digest；
 *   - 部署 = 校验部署树干净 → checkout 到目标 commit → 校验树的 tree digest 与主仓一致 →
 *     （依赖变化时）`bun install --frozen-lockfile` → `launchctl kickstart -k` 重启守护核 →
 *     轮询 `/healthz` 直到 ok=true → 落 state；
 *   - 回滚 = 用同一命令 `--ref <上一 commit>` 重新部署（不重写历史）。
 *
 * guardian 侧兜底：`guardian.json` 的 `daemon.preflight` 指向本脚本 `check` 子命令——
 * 部署树不干净 / HEAD 与 state 不符 / digest 不符 / 依赖缺失时 **拒绝启动 daemon 并告警重试**
 * （fail-closed；主工作区脏不影响，因为它不在部署树里）。
 *
 * 约束：只依赖 Node 标准库；不 import 仓内业务代码；**永不写主工作区**（只写部署树 +
 * state/log 文件）；不 delete/不 amend 任何 git 历史；不含本机路径/凭据（路径全部入参）。
 *
 * 用法：
 *   node scripts/ops/deploy.mjs help
 *   node scripts/ops/deploy.mjs check  --deploy <部署树> [--state <state.json>] [--json]
 *   node scripts/ops/deploy.mjs deploy --repo <主仓> --deploy <部署树> --ref <commit|ref>
 *        [--state <state.json>] [--label io.studionext.daemon] [--health-url http://127.0.0.1:8788/healthz]
 *        [--node <node>] [--bun <bun>] [--skip-install] [--skip-restart] [--health-timeout-ms 300000]
 *        [--health-soak-ms 90000] [--daemon-log <daemon.log|none>] [--relax-gate <原因>] [--log <deploy.log|none>] [--json]
 *   node scripts/ops/deploy.mjs status --deploy <部署树> [--state <state.json>] [--health-url <url>] [--log <file|none>] [--json]
 *
 * 退出码：0=成功；1=用法/配置错误；2=preflight 拒绝（部署树不干净/漂移）；3=部署步骤失败；4=健康检查失败。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { bunLockSha, installDeps } from './deploy-deps.mjs'
import { createDeployLog, logPathOf } from './deploy-events.mjs'
import {
  DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS,
  DEPLOY_GATE_FLOOR,
  DEFAULT_HEALTH_SOAK_MS,
  healthObservations,
  logFileBytes,
  probeDeployHealth,
  scanDaemonLogSince,
  summarizeHealthWait,
  validateDeployGate,
  waitForReplacedDaemon,
} from './deploy-health.mjs'
import {
  EXIT,
  DeployError,
  absPath,
  assertClean,
  assertDeployOutsideRepo,
  checkoutCommit,
  dirtyEntries,
  ensureCommitAvailable,
  ensureDeployRepo,
  headInfo,
  isGitWorkTree,
  nowIso,
  parseArgs,
  requireEntryPoints,
  requireOpt,
  resolveCommit,
  restartGuardian,
  runCmd,
  sha256File,
  verifyDeployTree,
} from './deploy-runtime.mjs'
import { baseState, readState, rollbackDeployTree, statePathOf, writeState } from './deploy-state.mjs'
import { createInspectCommands } from './deploy-status.mjs'

export { EXIT }

const USAGE = `用法：node scripts/ops/deploy.mjs <check|deploy|status|help> [选项]

检查（guardian preflight 用；fail-closed）：
  --deploy <部署树>          部署树绝对路径（必填；必须在主仓之外）
  --state <state.json>       部署状态文件（缺省 <部署树>.deploy-state.json）
  --json                     stdout 输出 JSON（guardian 日志可直读）

部署（部署窗口执行；默认重启守护核并等待 /healthz）：
  --repo <主仓>              主仓路径（必填）
  --deploy <部署树>          部署树路径（必填；git clone/worktree，必须在主仓之外）
  --ref <commit|ref>         目标 commit（必填；部署树将 checkout --detach 到该 commit）
  --state <state.json>       状态文件（缺省 <部署树>.deploy-state.json）
  --label <launchd label>    launchd 守护核标签（缺省 io.studionext.daemon；单 label 兼容面）
  --labels-file <json>       多 label 批量部署（787）：JSON 数组 [{label,healthUrl}] 或 {"<label>":"<healthUrl>"}；
                             逐 label kickstart+healthz（pid≠部署前）+任一失败回滚树/state（与 719 release CLI 兼容）
  --health-url <url>         healthz URL（缺省 http://127.0.0.1:8788/healthz）
  --node <node 二进制>       记录用（缺省 node；部署树入口仍是 node apps/boot/src/main.ts）
  --bun <bun 二进制>         依赖安装用（缺省 bun）
  --skip-install             跳过依赖安装（演练/离线；真实部署不建议）
  --skip-restart             跳过 launchctl 重启（演练）
  --health-timeout-ms <ms>   新 pid 首次健康的等待上限（缺省 300000，下限 240000；soak 另计——117 万行台账冷启动 79–160s；
                             300s 对齐实测 288s「复核超时→退避→重试成功」整路径，task-182）
  --health-soak-ms <ms>      新 pid 连续健康观察窗（缺省 90000，下限 90000；≥2 续期周期）
  --daemon-log <file|none>   部署窗口内扫写者围栏失效行（STALL/writer-fence-*）；缺省 ~/Library/Logs/studio-next/daemon.log
                             （不存在=unchecked 如实报）；none=关闭
  --relax-gate <原因>        演练/测试放宽下限（原因落盘 state/日志；生产禁用）
  --log <file|none>          追加结构化部署日志（JSON lines）；缺省 <部署树>.deploy.log（与 .deploy-state.json 同级；
                             默认开启）；none=关闭；显式路径兼容（旧 ~/Library/Logs/.../deploy.log 不迁移/不回填）
  --json                     stdout 输出 JSON 摘要（含 log:{path,error}）

状态（读取入口；只读观测，不写 state）：
  --log <file|none>          要读取的部署日志路径（缺省 <部署树>.deploy.log）
  --health-url <url>         实时 healthz（缺省取 state.healthUrl 或 http://127.0.0.1:8788/healthz）
  --json                     stdout 输出 JSON（含 log:{path,lastEvent} 与 live:{healthUrl,pid,pidStale}）

示例（路径全部由调用方给出；仓内不写主机绝对路径）：
  # 首次准备（部署窗口、一次性）：clone 独立部署树并显式 checkout 到已验证 commit
  # （--no-checkout 后索引为空、git status 呈全部 staged deletions 属预期态；不先 checkout 会被 assertClean 拒绝）
  git clone --no-checkout <主仓路径> <部署树路径>
  git -C <部署树路径> checkout --detach <已验证 commit sha>
  # 部署（校验 → 依赖 → **先写 state(deploying)** → 重启守护核 → 等「新 pid」healthz → 落 state(active)）
  # 成功判据：healthz 200 ∧ ok=true ∧ pid ≠ 部署前 pid（旧 daemon 未停完=不算成功；writer-lease
  # 首启失败由 guardian 退避重试，本步持续等待到超时）
  # 失败处置：health 超时 → 部署树回滚到上一 commit 并恢复 state（树/state 一致，preflight 可放行
  # 旧代码启动）；绝不留「树=新/state=旧」漂移（717 真机事故）。
  node scripts/ops/deploy.mjs deploy --repo <主仓路径> \\
    --deploy <部署树路径> --ref <已验证 commit sha>
  # 回滚
  node scripts/ops/deploy.mjs deploy --repo <主仓路径> \\
    --deploy <部署树路径> --ref <上一 commit sha>
`

/** 缺省 daemon 日志（guardian 把子进程 stdout/stderr 追加到 <logDir>/daemon.log）；不存在 → undefined（如实 unchecked） */
function defaultDaemonLog() {
  const home = process.env.HOME
  if (home === undefined || home === '') return undefined
  const file = path.join(home, 'Library', 'Logs', 'studio-next', 'daemon.log')
  return existsSync(file) ? file : undefined
}

function emit(opts, payload, humanLines) {
  if (opts.json === true) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return
  }
  for (const line of humanLines) process.stdout.write(`${line}\n`)
}

/** 787：读取多 label 目标（JSON 数组或 {label: healthUrl} 映射；fail-closed 校验） */
function loadLabelTargets(opts) {
  const file = typeof opts['labels-file'] === 'string' && opts['labels-file'] !== '' ? path.resolve(opts['labels-file']) : ''
  if (file === '') return null
  if (!existsSync(file)) throw new DeployError(EXIT.usage, `--labels-file 不存在：${file}`)
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new DeployError(EXIT.usage, `--labels-file 解析失败：${err instanceof Error ? err.message : String(err)}`)
  }
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' && raw !== null && Array.isArray(raw.labels)
      ? raw.labels
      : typeof raw === 'object' && raw !== null
        ? Object.entries(raw).map(([label, healthUrl]) => ({ label, healthUrl }))
        : null
  if (list === null || list.length === 0) throw new DeployError(EXIT.usage, '--labels-file 须为非空数组或 {label: healthUrl} 映射')
  const seen = new Set()
  const targets = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) throw new DeployError(EXIT.usage, '--labels-file 条目须为 {label,healthUrl}')
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    const healthUrl = typeof item.healthUrl === 'string' ? item.healthUrl.trim() : ''
    if (label === '' || !/^[A-Za-z0-9._-]+$/.test(label)) throw new DeployError(EXIT.usage, `--labels-file label 非法：${JSON.stringify(item.label)}`)
    if (!/^https?:\/\//.test(healthUrl)) throw new DeployError(EXIT.usage, `--labels-file healthUrl 须为 http(s)：${JSON.stringify(item.healthUrl)}`)
    if (seen.has(label)) throw new DeployError(EXIT.usage, `--labels-file label 重复：${label}`)
    seen.add(label)
    targets.push({ label, healthUrl })
  }
  return targets
}

/** 787：多 label 部署前的旧 daemon pid 基线（每个 healthUrl 独立；不可达=null） */
async function probeLabelPreviousPids(targets) {
  const out = {}
  for (const target of targets) {
    const probe = await probeDeployHealth(target.healthUrl, null, { timeoutMs: 5_000 })
    out[target.label] = probe.pid ?? null
  }
  return out
}

async function cmdDeploy(opts) {
  const deploy = absPath(requireOpt(opts, 'deploy'), '部署树')
  const log = createDeployLog(logPathOf(opts, deploy))
  const run = { stage: 'preflight', targetCommit: null, previousCommit: null, rollback: { ok: false, commit: null }, terminal: false }
  try {
    const repo = absPath(requireOpt(opts, 'repo'), '主仓')
    const ref = requireOpt(opts, 'ref')
    return await deployOnce(opts, { repo, deploy, ref }, log, run)
  } catch (err) {
    if (!run.terminal) {
      const code = err instanceof DeployError ? err.code : typeof err?.code === 'number' ? err.code : EXIT.deploy
      log.append({
        event: 'deploy-failed',
        code,
        stage: run.stage,
        targetCommit: run.targetCommit,
        previousCommit: run.previousCommit,
        rollback: run.rollback,
      })
      run.terminal = true
    }
    if (err !== null && typeof err === 'object') err.deployLog = log.info()
    throw err
  }
}

async function deployOnce(opts, { repo, deploy, ref }, log, run) {
  const label = typeof opts.label === 'string' && opts.label !== '' ? opts.label : 'io.studionext.daemon'
  const healthUrl = typeof opts['health-url'] === 'string' && opts['health-url'] !== '' ? opts['health-url'] : 'http://127.0.0.1:8788/healthz'
  const labelTargets = loadLabelTargets(opts) // null=单 label 兼容路径
  const multilabel = labelTargets !== null
  const targets = multilabel ? labelTargets : [{ label, healthUrl }]
  const healthTimeoutMs = opts['health-timeout-ms'] === undefined ? DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS : Number(opts['health-timeout-ms'])
  if (!Number.isFinite(healthTimeoutMs) || healthTimeoutMs <= 0) {
    throw new DeployError(EXIT.usage, '--health-timeout-ms 必须是正整数')
  }
  const healthSoakMs = opts['health-soak-ms'] === undefined ? DEFAULT_HEALTH_SOAK_MS : Number(opts['health-soak-ms'])
  if (!Number.isFinite(healthSoakMs) || healthSoakMs < 0) {
    throw new DeployError(EXIT.usage, '--health-soak-ms 必须是非负整数')
  }
  // 门禁下限（task-177；docs/quality/writer-fencing.md §9.4）：fail-closed；放宽必须显式带原因并落盘
  const relaxGate = typeof opts['relax-gate'] === 'string' && opts['relax-gate'].trim() !== '' ? opts['relax-gate'].trim() : undefined
  if (opts['skip-restart'] !== true) {
    const gate = validateDeployGate({ healthTimeoutMs, soakMs: healthSoakMs, ...(relaxGate !== undefined ? { relaxedReason: relaxGate } : {}) })
    if (!gate.ok) {
      throw new DeployError(EXIT.usage, `部署门禁下限未满足（fail-closed；task-177）：${gate.violations.join('；')}——演练/测试须显式 --relax-gate <原因>`)
    }
  }
  // daemon 日志围栏失效扫描：缺省自动探测；`none` 关闭；显式路径缺失 → 扫描时判 daemon-log-missing（fail-closed）
  const daemonLogOpt = typeof opts['daemon-log'] === 'string' && opts['daemon-log'] !== '' ? opts['daemon-log'] : undefined
  const daemonLog = daemonLogOpt === undefined ? defaultDaemonLog() : daemonLogOpt === 'none' ? undefined : daemonLogOpt
  const gate = { healthTimeoutMs, soakMs: healthSoakMs, ...(relaxGate !== undefined ? { relaxedReason: relaxGate } : {}) }
  const statePath = statePathOf(opts, deploy)
  const startedAt = nowIso()

  if (!existsSync(repo) || !isGitWorkTree(repo)) throw new DeployError(EXIT.usage, `主仓不是 git 工作树：${repo}`)
  assertDeployOutsideRepo(repo, deploy)
  ensureDeployRepo(deploy)
  const previousState = readState(statePath)
  const previousHead = headInfo(deploy)
  run.previousCommit = previousHead.commit
  run.targetCommit = resolveCommit(repo, ref)
  // 部署树与 state 必须一致（717 事故：失败部署会留下「tree=新 commit / state=旧 commit」漂移，
  // guardian preflight 随即 fail-closed 死循环 → daemon 停摆；本检查在动手前列出恢复指令）
  if (previousState !== null && previousState.targetCommit !== previousHead.commit) {
    throw new DeployError(
      EXIT.preflight,
      `部署树与 state 漂移：tree HEAD=${previousHead.commit}，state.targetCommit=${String(previousState.targetCommit)}——拒绝在漂移态重启（preflight 会 fail-closed）。\n` +
        `恢复：git -C ${deploy} checkout --detach ${String(previousState.targetCommit)} 使树回到 state 记录，或手工修正 state 后再跑 deploy`,
    )
  }
  const targetCommit = run.targetCommit
  log.append({ event: 'deploy-start', repo, deploy, ref, targetCommit, startedAt, previousCommit: previousHead.commit })

  // ① 部署树必须干净（fail-closed：不覆盖未提交改动）
  run.stage = 'clean'
  assertClean(deploy, '部署树')
  run.stage = 'preflight'

  // ② 目标 commit 可见 + checkout；③ 树 digest 校验
  const commitSource = ensureCommitAvailable(repo, deploy, targetCommit)
  checkoutCommit(deploy, targetCommit)
  const verified = verifyDeployTree(repo, deploy, targetCommit)
  run.stage = 'clean'
  assertClean(deploy, '部署树（checkout 后）')
  run.stage = 'preflight'
  requireEntryPoints(deploy)
  log.append({ event: 'tree-verified', commit: verified.commit, tree: verified.tree })

  // ④ 依赖（失败即回滚部署树到上一 commit；state 未动——保持「树=state」一致）
  run.stage = 'deps'
  let deps
  try {
    deps = installDeps({
      opts,
      deploy,
      previousState,
      runCmd,
      sha256File,
      fail: (code, message) => {
        throw new DeployError(code, message)
      },
    })
  } catch (err) {
    const rollback = rollbackDeployTree({ repo, deploy, previousState, previousHead, inTree: checkoutCommit, verify: verifyDeployTree, clean: assertClean, entryCheck: requireEntryPoints })
    run.rollback = { ok: rollback.ok, commit: rollback.commit }
    throw err
  }

  // ⑤ 记旧 daemon pid（pid≠previous 判定基准；不可达=部署前 daemon 未运行）
  let previousHealthPid = null
  let previousHealthPids = null
  if (opts['skip-restart'] !== true) {
    if (multilabel) previousHealthPids = await probeLabelPreviousPids(targets)
    else {
      const preProbe = await probeDeployHealth(healthUrl, null, { timeoutMs: 5_000 })
      previousHealthPid = preProbe !== null ? preProbe.pid : null
    }
  }
  const common = {
    targetCommit: verified.commit,
    tree: verified.tree,
    previousCommit: previousHead.commit,
    deployDir: deploy,
    repo,
    ref,
    commitSource,
    lockSha256: deps.lockSha256,
    depsInstalled: deps.nodeModules === true,
    depsInstall: deps,
    launchdLabel: multilabel ? null : label,
    launchdLabels: targets.map((target) => target.label),
    gate,
  }

  // ⑥ **state 先写**：部署窗口内 guardian preflight 必须通过（state 已指向新 commit/tree，
  //    health=pending）；绝不留下「树=新 / state=旧」的窗口（717 真机事故根因）。
  const deployingState = baseState({
    status: 'deploying',
    deployedAt: nowIso(),
    ...common,
    restart: { pending: true },
    health: multilabel
      ? { ok: false, pending: true, labels: Object.fromEntries(targets.map((target) => [target.label, { previousPid: previousHealthPids?.[target.label] ?? null }])) }
      : { ok: false, pending: true, previousPid: previousHealthPid },
  })
  writeState(statePath, deployingState)
  log.append({ event: 'state-deploying', ...deployingState })

  // ⑦ 重启守护核（launchd kickstart -k → guardian 重启；此时 preflight 读到的 state 已是新值）
  //    787 多 label：逐 label kickstart + 逐 health（pid≠各 label 部署前 pid），任一失败=回滚树/state。
  // 重启前记 daemon 日志偏移：只扫本次部署窗口内新增的行（历史 STALL 行不误判）
  const daemonLogOffsetBytes = daemonLog !== undefined ? logFileBytes(daemonLog) : 0
  run.stage = 'restart'
  let restart
  if (multilabel) {
    const restarts = []
    try {
      for (const target of targets) {
        restarts.push({ label: target.label, ...restartGuardian(target.label, opts) })
      }
    } catch (err) {
      const rollback = rollbackDeployTree({ repo, deploy, previousState, previousHead, inTree: checkoutCommit, verify: verifyDeployTree, clean: assertClean, entryCheck: requireEntryPoints })
      run.rollback = { ok: rollback.ok, commit: rollback.commit }
      if (rollback.ok && previousState !== null) writeState(statePath, previousState)
      throw new DeployError(
        EXIT.deploy,
        `批量重启失败（897 多 label）：${err instanceof Error ? err.message : String(err)}\n` +
          (rollback.ok ? `已回滚部署树到 ${rollback.commit}${previousState !== null ? '并恢复 state' : ''}。` : `⚠ 回滚失败：${rollback.error ?? '未知'}。`),
      )
    }
    restart = { restarted: opts['skip-restart'] !== true, skipped: opts['skip-restart'] === true, labels: restarts.map((item) => item.label) }
  } else {
    restart = restartGuardian(label, opts)
  }

  // ⑧ 等新 daemon：healthz 200 ∧ ok=true ∧ pid ≠ 部署前 pid（healthTimeoutMs 只约束首次健康），且同新 pid
  //    连续健康满 healthSoakMs（另计；缺省 ≥90s / ≥2 续期周期，task-174 门禁：防首探 200 后在续期窗自杀假成功）；
  //    再扫 daemon 日志窗口内新增行：写者围栏失效（STALL/writer-fence-*）= 部署失败（task-177 门禁），
  //    writer-lease-held 过渡态只记不判（guardian 退避自愈，717 口径）。
  run.stage = 'health'
  let health = { replaced: false, skipped: true, reason: '--skip-restart' }
  let fenceLog = 'unchecked'
  if (multilabel) {
    if (restart.restarted === true) {
      const labels = {}
      for (const target of targets) {
        const h = await waitForReplacedDaemon({ url: target.healthUrl, previousPid: previousHealthPids?.[target.label] ?? null, timeoutMs: healthTimeoutMs, soakMs: healthSoakMs })
        labels[target.label] = { ok: h.replaced, pid: h.pid ?? null, previousPid: h.previousPid, waitedMs: h.waitedMs, totalMs: h.totalMs, soakMs: h.soakMs, probes: h.observations.length }
        health = { replaced: false, labels, ...(h.replaced ? {} : { failedLabel: target.label, reason: h.reason }) }
        if (!h.replaced) break
      }
      if (Object.values(labels).every((item) => item.ok === true)) health.replaced = true
      fenceLog = scanDaemonLogSince(daemonLog, daemonLogOffsetBytes)
    }
  } else if (restart.restarted === true) {
    health = await waitForReplacedDaemon({ url: healthUrl, previousPid: previousHealthPid, timeoutMs: healthTimeoutMs, soakMs: healthSoakMs })
    fenceLog = scanDaemonLogSince(daemonLog, daemonLogOffsetBytes)
  }
  const fenceLogSummary = fenceLog === 'unchecked' ? 'unchecked' : { file: fenceLog.file, clean: fenceLog.clean, hits: fenceLog.hits.length, transients: fenceLog.transients.length, scannedBytes: fenceLog.scannedBytes }
  const fenceBroken = fenceLog !== 'unchecked' && fenceLog.clean !== true
  if (restart.restarted === true && (health.replaced !== true || fenceBroken)) {
    // 失败处置：回滚部署树到上一 commit 并恢复 state（保持树=state 一致，preflight 可放行旧代码），
    // 绝不留 stale state 让 guardian 无限 fail-closed。
    const rollback = rollbackDeployTree({ repo, deploy, previousState, previousHead, inTree: checkoutCommit, verify: verifyDeployTree, clean: assertClean, entryCheck: requireEntryPoints })
    if (rollback.ok) {
      if (previousState !== null) {
        writeState(statePath, previousState)
      } else {
        writeState(
          statePath,
          baseState({
            status: 'failed',
            deployedAt: nowIso(),
            targetCommit: previousHead.commit,
            tree: previousHead.tree,
            previousCommit: null,
            deployDir: deploy,
            repo,
            ref,
            launchdLabel: label,
            health: { ok: false, pending: false },
            note: '首次部署失败，已回滚部署树到原 commit（树/state 一致）',
          }),
        )
      }
    }
    run.rollback = { ok: rollback.ok, commit: rollback.commit }
    log.append({
      event: 'health-failed-rollback',
      targetCommit: verified.commit,
      previousCommit: previousHead.commit,
      summary: multilabel ? JSON.stringify(health.labels ?? {}) : summarizeHealthWait(health),
      fenceLog: fenceLog === 'unchecked' ? 'unchecked' : { ...fenceLogSummary, hits: fenceLog.hits },
      rollback,
    })
    run.terminal = true
    const head = fenceBroken
      ? `部署已切换且新 daemon 已通过健康等待，但 daemon 日志在部署窗口内出现写者围栏失效行（task-177 门禁，fail-closed）：\n  ${fenceLog.hits.join('\n  ')}\n`
      : `部署已切换但 ${String(healthTimeoutMs)}ms 内未等到「healthz 200∧ok=true∧pid≠部署前 pid」的新 daemon：\n  ${multilabel ? `labels=${JSON.stringify(health.labels ?? {})}` : summarizeHealthWait(health)}\n` +
        (fenceLog === 'unchecked' ? '' : `  daemon 日志围栏失效扫描：${JSON.stringify(fenceLogSummary)}\n`)
    throw new DeployError(
      EXIT.health,
      head +
        (rollback.ok
          ? `已回滚部署树到 ${rollback.commit}${previousState !== null ? '并恢复 state' : '（首次部署：写 failed state；树/state 一致）'}——guardian preflight 将放行旧代码启动。\n`
          : `⚠ 回滚失败（${rollback.error ?? '未知'}）：需人工把部署树/state 恢复一致后再重启守护核。\n`) +
        `注意：daemon 可能已停。确认 guardian 已拉起（launchctl kickstart -k gui/<uid>/${label}）；仍失败查 ~/Library/Logs/studio-next/guardian.jsonl。\n` +
        `手工恢复：git -C ${deploy} checkout --detach <上一 commit> 并使 state.targetCommit 同值。`,
    )
  }

  const state = baseState({
    status: 'active',
    deployedAt: nowIso(),
    ...common,
    restart,
    health:
      restart.restarted !== true
        ? { ok: false, skipped: true, pid: null, previousPid: null, waitedMs: null, totalMs: null, soakMs: null, probes: null }
        : multilabel
          ? { ok: true, labels: health.labels, deployedCommit: verified.commit }
          : {
              ok: true,
              pid: health.pid,
              previousPid: health.previousPid,
              waitedMs: health.waitedMs,
              totalMs: health.totalMs,
              soakMs: health.soakMs ?? 0,
              probes: health.observations.length,
              ...healthObservations(health), // task-179 观测：loopLagMaxMs／unreachableProbes（部署成功态落盘可核；非放行条件）
              deployedCommit: verified.commit,
              fenceLog: fenceLogSummary,
            },
  })
  writeState(statePath, state)
  log.append({ event: 'deploy-done', ...state })
  run.terminal = true
  const payload = {
    command: 'deploy',
    ok: true,
    deployDir: deploy,
    statePath,
    commit: verified.commit,
    tree: verified.tree,
    previousCommit: state.previousCommit,
    deps,
    restart,
    health: state.health,
    logPath: log.path,
    log: log.info(),
  }
  emit(opts, payload, [
    `[deploy] OK  ${deploy}`,
    `  commit=${verified.commit} (previous=${String(state.previousCommit)})`,
    `  tree=${verified.tree}`,
    `  deps=${deps.installed === true ? 'installed' : 'unchanged/skipped'}`,
    `  restart=${restart.restarted === true ? restart.target : 'skipped'}`,
    `  health=${state.health.ok === true ? (multilabel ? `ok labels=${Object.keys(state.health.labels ?? {}).join(',')}` : `ok pid=${String(state.health.pid)} previous=${state.health.previousPid === null ? 'none' : String(state.health.previousPid)} (${String(state.health.waitedMs)}ms, probes=${String(state.health.probes)})`) : 'skipped'}`,
    `  state=${statePath}`,
  ])
  return EXIT.ok
}

const { cmdCheck, cmdStatus } = createInspectCommands({
  DeployError,
  EXIT,
  absPath,
  requireOpt,
  ensureDeployRepo,
  assertClean,
  headInfo,
  isGitWorkTree,
  dirtyEntries,
  requireEntryPoints,
  emit,
  nowIso,
})

export async function main(argv) {
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (err) {
    process.stderr.write(`deploy：${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`)
    return EXIT.usage
  }
  const { command, opts } = parsed
  if (command === undefined || command === 'help' || command === '--help' || command === '-h' || opts.help === true) {
    process.stdout.write(USAGE)
    return EXIT.ok
  }
  try {
    if (command === 'check') return cmdCheck(opts)
    if (command === 'deploy') return await cmdDeploy(opts)
    if (command === 'status') return await cmdStatus(opts)
    throw new DeployError(EXIT.usage, `未知子命令：${command}`)
  } catch (err) {
    const code = err instanceof DeployError ? err.code : typeof err?.code === 'number' ? err.code : EXIT.deploy
    const message = err instanceof Error ? err.message : String(err)
    if (opts.json === true) {
      const payload = { ok: false, command, code, error: message, ...(err?.deployLog !== undefined ? { log: err.deployLog } : {}) }
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    }
    process.stderr.write(`[deploy:${command ?? '?'}] 失败（exit ${String(code)}）：${message}\n`)
    return code
  }
}

function realpathOrResolved(target) {
  try {
    return realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && realpathOrResolved(path.resolve(process.argv[1])) === realpathOrResolved(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  const code = await main(process.argv.slice(2))
  process.exit(code)
}
