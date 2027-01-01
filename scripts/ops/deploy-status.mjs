/**
 * deploy-status —— deploy check/status 只读命令面（LOCAL-2406 拆件：deploy.mjs 保持 ≤600 行）
 *
 * check：guardian preflight 只读 state/树，fail-closed（语义同原 deploy.mjs，不变）。
 * status：部署现状 + 双通道读取入口（§4.8）——`log:{path,lastEvent}` 与 `live:{healthUrl,pid,pidStale}`；
 *         live 只探 healthz 观测 pid 是否陈旧，不写 state。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { logPathOf, readLogSummary } from './deploy-events.mjs'
import { probeDeployHealth } from './deploy-health.mjs'
import { readState, STATE_SCHEMA, statePathOf } from './deploy-state.mjs'

const DEFAULT_HEALTH_URL = 'http://127.0.0.1:8788/healthz'
const LIVE_PROBE_TIMEOUT_MS = 2_000

export function createInspectCommands(deps) {
  const { DeployError, EXIT, absPath, requireOpt, ensureDeployRepo, assertClean, headInfo, isGitWorkTree, dirtyEntries, requireEntryPoints, emit, nowIso } = deps

  function cmdCheck(opts) {
    const deploy = absPath(requireOpt(opts, 'deploy'), '部署树')
    const statePath = statePathOf(opts, deploy)
    ensureDeployRepo(deploy)
    const state = readState(statePath)
    if (state === null) {
      throw new DeployError(EXIT.preflight, `部署状态文件缺失（${statePath}）——未经部署脚本记录的树不允许启动`)
    }
    if (state.schema !== STATE_SCHEMA) {
      throw new DeployError(EXIT.preflight, `部署状态文件 schema 不符（期望 ${STATE_SCHEMA}）`)
    }
    if (typeof state.deployDir === 'string' && path.resolve(state.deployDir) !== deploy) {
      throw new DeployError(EXIT.preflight, `状态文件属于另一部署树：${state.deployDir} != ${deploy}`)
    }
    assertClean(deploy, '部署树')
    const head = headInfo(deploy)
    if (head.commit !== state.targetCommit) {
      throw new DeployError(EXIT.preflight, `部署树 HEAD 漂移：HEAD=${head.commit} 已验证 commit=${String(state.targetCommit)}`)
    }
    if (head.tree !== state.tree) {
      throw new DeployError(EXIT.preflight, `部署树 tree digest 漂移：实际=${head.tree} 已验证=${String(state.tree)}`)
    }
    requireEntryPoints(deploy)
    if (state.depsInstalled === true && !existsSync(path.join(deploy, 'node_modules'))) {
      throw new DeployError(EXIT.preflight, '部署树 node_modules 缺失（state 记录已安装依赖）')
    }
    const payload = {
      ok: true,
      command: 'check',
      checkedAt: nowIso(),
      deployDir: deploy,
      statePath,
      commit: head.commit,
      tree: head.tree,
      depsInstalled: state.depsInstalled === true,
      deployedAt: state.deployedAt ?? null,
    }
    emit(opts, payload, [
      `[deploy:check] OK  deploy=${deploy}`,
      `  commit=${payload.commit}`,
      `  tree=${payload.tree}`,
      `  state=${statePath}`,
    ])
    return EXIT.ok
  }

  async function cmdStatus(opts) {
    const deploy = absPath(requireOpt(opts, 'deploy'), '部署树')
    const statePath = statePathOf(opts, deploy)
    const state = readState(statePath)
    let head = null
    let dirty = null
    let isRepo = false
    try {
      isRepo = isGitWorkTree(deploy)
      if (isRepo) {
        head = headInfo(deploy)
        dirty = dirtyEntries(deploy).length
      }
    } catch (err) {
      dirty = `不可读（${err instanceof Error ? err.message : String(err)}）`
    }
    const healthUrl =
      typeof opts['health-url'] === 'string' && opts['health-url'] !== ''
        ? opts['health-url']
        : typeof state?.healthUrl === 'string' && state.healthUrl !== ''
          ? state.healthUrl
          : DEFAULT_HEALTH_URL
    const probe = await probeDeployHealth(healthUrl, null, { timeoutMs: LIVE_PROBE_TIMEOUT_MS })
    const livePid = typeof probe.pid === 'number' ? probe.pid : null
    const statePid = typeof state?.health?.pid === 'number' ? state.health.pid : null
    const live = { healthUrl, pid: livePid, pidStale: statePid !== null && livePid !== null && livePid !== statePid }
    const log = readLogSummary(logPathOf(opts, deploy))
    const payload = {
      command: 'status',
      checkedAt: nowIso(),
      deployDir: deploy,
      exists: existsSync(deploy),
      isGitWorkTree: isRepo,
      head,
      dirtyEntries: dirty,
      statePath,
      state,
      drifted:
        state !== null && head !== null ? head.commit !== state.targetCommit || head.tree !== state.tree : null,
      log,
      live,
    }
    const last = log.lastEvent
    emit(opts, payload, [
      `[deploy:status] deploy=${deploy}`,
      `  isGitWorkTree=${String(isRepo)} head=${head === null ? 'n/a' : head.commit}`,
      `  dirty=${String(dirty)} state=${state === null ? '缺失' : `commit=${String(state.targetCommit)}`}`,
      `  log=${log.path ?? '（关闭）'} lastEvent=${last === null ? '无' : `${String(last.event)}@${String(last.ts)}`}`,
      `  live=${healthUrl} pid=${livePid === null ? 'n/a' : String(livePid)} pidStale=${String(live.pidStale)}`,
    ])
    return EXIT.ok
  }

  return { cmdCheck, cmdStatus }
}
