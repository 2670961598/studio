#!/usr/bin/env node
/**
 * precommit-gate.mjs —— 提交前硬闸（task-207 P1；AGENTS.md §五.3「无验证=无过审」的提交面机器化）
 *
 * 教训（docs/sentinel-logs/哨班-2026-12-03-0815.md §三）：2026-12-03 task-206 提交前 scan 已打印
 *   `newHits=1`（文档里的本机路径），但只靠人目测、没有硬闸，仍被 commit（事后 dd834316 归零）。
 *   本脚本把「目测」换成「解析」：scan 的 JSON 结论由机器判，不满足即 exit≠0，后续步骤不再执行。
 *
 * 步骤（顺序执行；任一步失败立即短路，其余标 SKIP——绝不静默通过）：
 *   1. scan-repo-secrets `--json`：**硬解析** stdout 末行，要求 `ok === true` **且** `newHits` 是空数组；
 *      exit≠0、非 JSON、字段缺失、exit 与结论矛盾，一律判负。stdout 捕获后**原样转发**（不吞输出）；
 *   2. v0-doc-check：exit 0；
 *   3. 可选 `--with-typecheck`（tsc --noEmit，同 package.json `typecheck`）／`--with-boundaries`
 *      （scripts/guards/boundaries.mjs，同 `guard:boundaries`）；**缺省关**（默认两步≈3s）。
 *      未启用的可选步在输出里明示「未跑」，不冒充已过。
 *
 * 执行方式：node 直接 spawn（无 shell）；子进程用本进程的 node（process.execPath），stdio 继承
 *   （仅 scan 步 stdout 改为「捕获＋转发」以供解析）。SIGINT/SIGTERM 转发给在跑子进程，按失败计。
 *
 * 用法：
 *   node scripts/ops/precommit-gate.mjs [--with-typecheck] [--with-boundaries] [--repo <dir>]
 *   bun run precommit            # package.json 脚本入口（Lead commit 前必须跑）
 *   可选 git 钩子（不强制安装；与 install-git-hooks 的 commit-msg/pre-push 互不干扰）：
 *     printf '#!/bin/sh\nexec node scripts/ops/precommit-gate.mjs\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit
 * 自测：node --test scripts/ops/precommit-gate.test.mjs
 * 退出码：0=全部启用步骤通过；1=有失败／被中断；2=用法错误。
 */
import { spawn as realSpawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const TOOL_REPO = path.resolve(import.meta.dirname, '..', '..')
const EXIT = { ok: 0, fail: 1, usage: 2 }
const USAGE = `用法：node scripts/ops/precommit-gate.mjs [--with-typecheck] [--with-boundaries] [--repo <dir>]

步骤（顺序执行，首个失败即短路）：
  scan-repo-secrets --json   硬解析结论：ok === true 且 newHits 为空（exit 0 不足以放行）
  v0-doc-check               exit 0
  --with-typecheck           追加 tsc --noEmit（缺省关）
  --with-boundaries          追加 scripts/guards/boundaries.mjs（缺省关）
  --repo <dir>               仓根（缺省=本脚本所在仓；自测夹具用）

退出码：0=全部启用步骤通过；1=有失败／被中断；2=用法错误。`

/** 可选步 → 开关（输出里据此明示「未跑」） */
export const OPTIONAL = { typecheck: '--with-typecheck', boundaries: '--with-boundaries' }

/** 步骤表：顺序即执行序；argv 相对仓根解析（--repo 可指向夹具）；judge 缺省=exit 0。 */
export function buildPlan({ repo = TOOL_REPO, withTypecheck = false, withBoundaries = false, execPath = process.execPath } = {}) {
  const plan = [
    {
      key: 'scan', id: 'scan-repo-secrets', capture: true, judge: judgeScan,
      title: '仓面秘密扫描：ok:true 且 newHits=0',
      argv: [execPath, path.join(repo, 'scripts', 'scan-repo-secrets.mjs'), '--json'],
    },
    { key: 'docs', id: 'v0-doc-check', title: 'V0 文档六项自检', argv: [execPath, path.join(repo, 'scripts', 'verify', 'v0-doc-check.mjs')] },
  ]
  if (withTypecheck) plan.push({ key: 'typecheck', id: 'typecheck', title: 'tsc --noEmit', argv: [execPath, path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'] })
  if (withBoundaries) plan.push({ key: 'boundaries', id: 'guard:boundaries', title: '分层宪法门禁', argv: [execPath, path.join(repo, 'scripts', 'guards', 'boundaries.mjs')] })
  return plan
}

const lastLine = (text) => text.trim().split('\n').at(-1) ?? ''
const listHits = (hits) => hits.map((h) => `${h.file}:${h.line} [${h.rule}] 指纹 ${h.valueHash}`).join('；')

/** 纯函数：由 scan 子进程的 { code, signal, stdout } 判定；只有「exit 0 ∧ ok===true ∧ newHits===[]」才通过。 */
export function judgeScan({ code, signal, error, stdout = '' }) {
  if (error !== undefined) return { ok: false, reason: `无法启动：${error.message}` }
  if (signal) return { ok: false, reason: `scan 被信号 ${signal} 终止` }
  let report = null
  try {
    report = JSON.parse(lastLine(stdout))
  } catch {
    // 非 JSON：下面按「不可采信」判负
  }
  const hits = Array.isArray(report?.newHits) ? report.newHits : null
  const detail = hits !== null && hits.length > 0 ? `；新命中 ${hits.length} 条：${listHits(hits)}` : ''
  if (code !== 0) return { ok: false, reason: `scan exit ${code}（结论 ok=${report?.ok}）${detail}` }
  if (report === null) return { ok: false, reason: 'scan exit 0 但 stdout 末行不是合法 JSON（结论不可采信）' }
  if (report.ok !== true || hits === null || hits.length > 0) {
    return { ok: false, reason: `scan exit 0 但结论不满足 ok:true∧newHits=0（ok=${report.ok}，newHits=${hits === null ? '缺失' : hits.length}）${detail}` }
  }
  return { ok: true, reason: 'ok:true 且 newHits=0' }
}

/** 缺省判定：exit 0；被信号终止／无法启动均判负。 */
export function judgeExit({ code, signal, error }) {
  if (error !== undefined) return { ok: false, reason: `无法启动：${error.message}` }
  if (signal) return { ok: false, reason: `被信号 ${signal} 终止` }
  return code === 0 ? { ok: true, reason: 'exit 0' } : { ok: false, reason: `exit ${code}` }
}

function parseArgs(argv) {
  const opts = { withTypecheck: false, withBoundaries: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') return { help: true, opts }
    if (token === OPTIONAL.typecheck) {
      opts.withTypecheck = true
    } else if (token === OPTIONAL.boundaries) {
      opts.withBoundaries = true
    } else if (token === '--repo') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error('--repo 缺目录参数')
      opts.repo = value
      i += 1
    } else {
      throw new Error(`未知参数：${token}`)
    }
  }
  return { help: false, opts }
}

/** 跑一步：无 shell 直 spawn；capture 步 stdout 收集并原样转发。返回 { code, signal, stdout, error, durationMs }。 */
function runStep(step, { repo, spawn = realSpawn, write, state }) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const finish = (raw) => resolve({ stdout: '', error: undefined, ...raw, durationMs: Date.now() - startedAt })
    let stdout = ''
    const child = spawn(step.argv[0], step.argv.slice(1), { cwd: repo, stdio: step.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' })
    state.active = child
    if (state.interrupted !== null) child.kill(state.interrupted) // 信号先于子进程起来：立即终止
    if (step.capture) child.stdout.on('data', (chunk) => { stdout += chunk; write(String(chunk)) })
    child.once('error', (error) => finish({ code: null, signal: null, error, stdout }))
    child.once('close', (code, signal) => finish({ code, signal, stdout }))
  })
}

export async function main(argv, { deps = {} } = {}) {
  const write = deps.write ?? ((text) => process.stdout.write(text))
  const out = (line) => write(`${line}\n`)
  const err = (line) => (deps.writeErr ?? ((text) => process.stderr.write(text)))(`${line}\n`)
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (e) {
    err(`precommit-gate：${e.message}\n\n${USAGE}`)
    return EXIT.usage
  }
  if (parsed.help) {
    out(USAGE)
    return EXIT.ok
  }
  const { opts } = parsed
  const repo = path.resolve(opts.repo ?? TOOL_REPO)
  const plan = buildPlan({ repo, withTypecheck: opts.withTypecheck, withBoundaries: opts.withBoundaries })
  const off = Object.entries(OPTIONAL).filter(([key]) => !plan.some((step) => step.key === key)).map(([, flag]) => flag)
  const startedAt = Date.now()
  const state = { active: null, interrupted: null }
  const stop = (sig) => { state.interrupted = sig; state.active?.kill(sig) }
  for (const sig of ['SIGINT', 'SIGTERM']) (deps.onSignal ?? ((handler) => process.once(sig, handler)))(stop)
  out(`[precommit-gate] repo=${repo} 步骤=${plan.map((step) => step.id).join(' → ')}${off.length > 0 ? `（可选步未启用：${off.join(' ')}）` : ''}`)
  const results = []
  const skipReason = () => (state.interrupted !== null ? `被 ${state.interrupted} 中断，未跑` : '前序失败，短路未跑')
  for (const step of plan) {
    if (state.interrupted !== null) {
      results.push({ id: step.id, status: 'skip', reason: skipReason() })
      continue
    }
    out(`[RUN ] ${step.id}  ${step.title}`)
    const raw = await runStep(step, { repo, spawn: deps.spawn, write, state })
    const verdict = state.interrupted !== null ? { ok: false, reason: `被 ${state.interrupted} 中断` } : (step.judge ?? judgeExit)(raw)
    results.push({ id: step.id, status: verdict.ok ? 'pass' : 'fail', reason: verdict.reason })
    out(`[${verdict.ok ? 'PASS' : 'FAIL'}] ${step.id}（${raw.durationMs}ms）${verdict.reason}`)
    if (!verdict.ok) break
  }
  for (const step of plan.slice(results.length)) results.push({ id: step.id, status: 'skip', reason: skipReason() })
  for (const result of results.filter((r) => r.status === 'skip')) out(`[SKIP] ${result.id}  ${result.reason}`)
  const ok = results.length === plan.length && results.every((result) => result.status === 'pass')
  const notRun = results.filter((result) => result.status !== 'pass').map((result) => result.id)
  out(`precommit-gate ${ok ? 'PASS' : 'FAIL'} ${results.filter((r) => r.status === 'pass').length}/${plan.length}（${Date.now() - startedAt}ms）`)
  if (off.length > 0) out(`  未跑可选步：${off.join(' ')}（加开关才跑；不等于已过）`)
  if (!ok) out(`  未通过：${notRun.join('、')}${state.interrupted !== null ? `（被 ${state.interrupted} 中断）` : ''}`)
  return ok ? EXIT.ok : EXIT.fail
}

function realpathOrResolved(target) {
  try {
    return realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && realpathOrResolved(process.argv[1]) === realpathOrResolved(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => process.exit(code))
}
