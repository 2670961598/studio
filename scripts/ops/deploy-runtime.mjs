/**
 * deploy-runtime —— deploy CLI 运行原语与 git 只读/校验助手（LOCAL-2406 拆件：deploy.mjs ≤600 行）
 *
 * 语义与 717/787 原 deploy.mjs 内联实现一致（零行为变更）：参数解析、命令运行、部署树干净/漂移校验、
 * checkout/verify、launchctl kickstart。只依赖 Node 标准库；部署树外不写任何文件（调用方负责 state/log）。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

export const EXIT = Object.freeze({ ok: 0, usage: 1, preflight: 2, deploy: 3, health: 4 })

export class DeployError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DeployError'
    this.code = code
  }
}

export const nowIso = () => new Date().toISOString()
export const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

export function parseArgs(argv) {
  const command = argv[0]
  const opts = {}
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new DeployError(EXIT.usage, `未知参数：${token}`)
    const eq = token.indexOf('=')
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq)
    if (eq !== -1) {
      opts[key] = token.slice(eq + 1)
      continue
    }
    if (key === 'json' || key === 'skip-install' || key === 'skip-restart') {
      opts[key] = true
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new DeployError(EXIT.usage, `参数缺值：--${key}`)
    opts[key] = value
    i += 1
  }
  return { command, opts }
}

export function requireOpt(opts, key) {
  const value = opts[key]
  if (typeof value !== 'string' || value === '') throw new DeployError(EXIT.usage, `缺少必填参数 --${key}`)
  return value
}

export function absPath(value, what) {
  const resolved = path.resolve(value)
  if (what !== undefined && !existsSync(resolved)) throw new DeployError(EXIT.usage, `${what} 不存在：${resolved}`)
  return resolved
}

export function runCmd(argv, { cwd, timeoutMs = 600_000, env } = {}) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd,
    timeout: timeoutMs,
    encoding: 'utf8',
    env: { ...process.env, ...(env ?? {}) },
  })
  if (result.error !== undefined) {
    throw new DeployError(EXIT.deploy, `命令启动失败（${argv[0]}）：${result.error.message}`)
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
  }
}

function git(dir, args, opts) {
  return runCmd(['git', '-C', dir, ...args], opts)
}

export function gitOut(dir, args, opts) {
  const result = git(dir, args, opts)
  if (result.status !== 0) {
    throw new DeployError(EXIT.deploy, `git ${args.join(' ')} 失败（cwd=${dir}）：${result.output}`)
  }
  return result.stdout.trim()
}

export function isGitWorkTree(dir) {
  if (!existsSync(dir)) return false
  const result = git(dir, ['rev-parse', '--is-inside-work-tree'])
  return result.status === 0 && result.stdout.trim() === 'true'
}

export function headInfo(dir) {
  return {
    commit: gitOut(dir, ['rev-parse', 'HEAD']),
    tree: gitOut(dir, ['rev-parse', 'HEAD^{tree}']),
  }
}

export function dirtyEntries(dir) {
  const result = git(dir, ['status', '--porcelain=v1', '--untracked-files=normal'])
  if (result.status !== 0) throw new DeployError(EXIT.deploy, `读取工作树状态失败（${dir}）：${result.output}`)
  return result.stdout.split('\n').map((line) => line.trimEnd()).filter(Boolean)
}

export function assertClean(dir, what) {
  const dirty = dirtyEntries(dir)
  if (dirty.length > 0) {
    throw new DeployError(
      EXIT.preflight,
      `${what}不干净（${dirty.length} 项未提交/未跟踪改动）——拒绝运行未提交代码：\n${dirty.slice(0, 10).join('\n')}`,
    )
  }
}

export function assertDeployOutsideRepo(repo, deploy) {
  if (repo === deploy) throw new DeployError(EXIT.usage, '部署树不能等于主仓（部署树必须是独立检出）')
  const rel = path.relative(repo, deploy)
  const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  if (inside) throw new DeployError(EXIT.usage, `部署树必须在主仓之外：repo=${repo} deploy=${deploy}`)
}

export function ensureDeployRepo(deploy) {
  if (!existsSync(deploy)) {
    throw new DeployError(
      EXIT.usage,
      `部署树不存在：${deploy}\n首次准备：git clone --no-checkout <主仓> ${deploy} 然后 checkout 到已验证 commit`,
    )
  }
  if (!isGitWorkTree(deploy)) {
    throw new DeployError(EXIT.usage, `部署树不是 git 工作树（需要 clone/worktree）：${deploy}`)
  }
}

export function resolveCommit(repo, ref) {
  const result = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`])
  if (result.status !== 0) {
    throw new DeployError(EXIT.usage, `目标不是主仓中的 commit：${ref}\n${result.output}`)
  }
  return result.stdout.trim()
}

export function ensureCommitAvailable(repo, deploy, commit) {
  if (git(deploy, ['cat-file', '-e', `${commit}^{commit}`]).status === 0) return 'present'
  const fetched = git(deploy, ['fetch', '--no-tags', repo, commit])
  if (fetched.status === 0 && git(deploy, ['cat-file', '-e', `${commit}^{commit}`]).status === 0) return 'fetched'
  throw new DeployError(
    EXIT.deploy,
    `部署树缺少目标 commit（${commit}）且 fetch 失败——请先在部署树 checkout 到该 commit 或修复 remote：\n${fetched.output}`,
  )
}

export function checkoutCommit(deploy, commit) {
  const result = git(deploy, ['-c', 'advice.detachedHead=false', 'checkout', '--detach', commit, '--'])
  if (result.status !== 0) {
    throw new DeployError(EXIT.deploy, `部署树 checkout 失败（${commit}）：\n${result.output}`)
  }
}

export function verifyDeployTree(repo, deploy, commit) {
  const expectedTree = gitOut(repo, ['rev-parse', `${commit}^{tree}`])
  const head = headInfo(deploy)
  if (head.commit !== commit) {
    throw new DeployError(EXIT.deploy, `部署树 HEAD 不符：期望 ${commit}，实际 ${head.commit}`)
  }
  if (head.tree !== expectedTree) {
    throw new DeployError(EXIT.deploy, `部署树 tree digest 不符：主仓 ${expectedTree}，部署树 ${head.tree}`)
  }
  return head
}

function guiDomain() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return `gui/${uid}`
}

export function restartGuardian(label, opts) {
  if (opts['skip-restart'] === true) return { restarted: false, skipped: true }
  const target = `${guiDomain()}/${label}`
  const result = runCmd(['launchctl', 'kickstart', '-k', target], { timeoutMs: 60_000 })
  if (result.status !== 0) {
    throw new DeployError(EXIT.deploy, `launchctl kickstart 失败（${target}）：\n${result.output}`)
  }
  return { restarted: true, target }
}

export function requireEntryPoints(deploy) {
  const entries = ['apps/boot/src/main.ts', 'apps/daemon/src/index.ts', 'scripts/guardian.mjs', 'package.json']
  const missing = entries.filter((entry) => !existsSync(path.join(deploy, entry)))
  if (missing.length > 0) {
    throw new DeployError(EXIT.preflight, `部署树缺少入口文件：${missing.join(', ')}`)
  }
}
