#!/usr/bin/env node
/**
 * verify-writer-fence-slow-boot —— 部署前慢启动（>TTL）模拟验证脚本（task-174 P0）
 *
 * 依据：
 *   - docs/sentinel-logs/部署事故-ARCH01-writerfence启动TTL-2026-11-29.md（P0 门禁要求）
 *   - docs/quality/writer-fencing.md（启动期保护与部署前慢启动模拟）
 *
 * 验证两类慢启动场景（默认 ttlMs=300, delayMs=700 > 2×TTL，真实走 runServe + 隔离临时目录）：
 *   1. pre-fence 慢启动（公司目录/资产/平台探针阶段耗时 > 2×TTL）：不提前持可过期租约，
 *      完成后取 token=1，daemon 正常入拍并按控制面停机优雅收口；
 *   2. post-fence 慢启动（持围栏后、首拍前异步初始化耗时 > 2×TTL）：后台续期心跳持续推进
 *      expiresAt 与 renewSeq，daemon 不触发 STALL/writer-fence-expired 自杀，正常入拍收口。
 *
 * 用法：
 *   node scripts/ops/verify-writer-fence-slow-boot.mjs [--ttl-ms 300] [--delay-ms 700] [--json]
 *
 * 退出码：0=两场景全通过；1=任一场景失败或参数错误。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openLedger, readPersistedFence, writerLeasePath } from '../../packages/store/src/index.ts'
import { runServe } from '../../apps/daemon/src/assembly/serve/run.ts'
import { writeStopRequest } from '../../apps/daemon/src/control/stop-channel.ts'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseArgs(argv) {
  const opts = { ttlMs: 300, delayMs: 700, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      process.stdout.write(
        '用法：node scripts/ops/verify-writer-fence-slow-boot.mjs [--ttl-ms 300] [--delay-ms 700] [--json]\n' +
          '  验证 pre-fence 与 post-fence 两类慢启动（delay > 2×TTL）下 daemon 不因 writer-fence TTL 过期自杀。\n',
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
    else throw new Error(`未知参数：${token}`)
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

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const results = [
    await runScenario('pre-fence', opts.ttlMs, opts.delayMs),
    await runScenario('post-fence', opts.ttlMs, opts.delayMs),
  ]
  const ok = results.every((r) => r.ok)
  const payload = { ok, ttlMs: opts.ttlMs, delayMs: opts.delayMs, scenarios: results }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    for (const r of results) {
      process.stdout.write(
        `[slow-boot:${r.phase}] ${r.ok ? 'PASS' : 'FAIL'} ttl=${String(r.ttlMs)}ms delay=${String(r.delayMs)}ms elapsed=${String(r.elapsedMs)}ms ticks=${String(r.ticks)} stop=${r.stopReason} token=${String(r.fenceToken)} renewSeq=${String(r.renewSeq)} lockResidual=${String(r.lockResidual)}${r.lastError !== null ? ` error=${r.lastError}` : ''}\n`,
      )
    }
  }
  return ok ? 0 : 1
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`[verify-writer-fence-slow-boot] 失败：${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}
