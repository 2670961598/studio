/**
 * deploy-health 部署成功判定（studio-dev-717，P1；子进程验证——沿用 guardian.test.ts 先例，
 * 测试不跨包 import scripts/，避免 BC-H2 相对引用越界）。
 *
 * 覆盖：
 *   1) 假成功窗口：旧 daemon 仍 200/ok=true 但 pid==部署前 pid → 不得判成功（717 事故现场）；
 *   2) 正常替换（旧→新 pid）→ 成功且 pid 正确；
 *   3) writer-lease 重启竞态：healthz 不可达过渡态继续等，新 daemon 起来后成功；
 *   4) 部署前 daemon 未运行（previousPid=none）→ 首个健康 daemon 视为替换完成；
 *   5) 超时（旧 pid 一直挡着）→ exit 2 + replaced=false + reason=still-previous-pid；
 *   6) HTTP 503/坏体/pid 缺失 → 不判成功（--once 口径可见）；
 *   7) 门禁（task-177；docs/quality/writer-fencing.md §9.4）：下限 fail-closed（health 等待上限 ≥240s、soak ≥90s；
 *      放宽须显式 --relax-gate <原因> 并落盘）；soak 另计（首健康用时 vs 总时长）；候选在上限后失守 exit 3；
 *      --daemon-log 只扫本次新增行、只计写者租约/围栏失效类（业务事件词不计）；未指定 → fenceLog=unchecked。
 *      与 scripts/guardian.mjs 的 STARTUP_RESTART_DEADLINE_FLOOR_MS 同值由本文件钉死（读源码文本比对）。
 *   8) 两种 not-ready 可辨（task-179；docs/quality/event-loop-stall-bound.md §7）：进程在应答的 503[chain-verifying]
 *      （预期冷启动）与 unreachable（无应答＝循环被冻/挂死，15:11 事故 soak 形态）在 observations/summary/落盘里分得清，
 *      并记 loop-lag-max；只加观测——soak 窗内失守仍硬回滚（exit 3）。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const HEALTH = path.join(process.cwd(), 'scripts', 'ops', 'deploy-health.mjs')
const GUARDIAN = path.join(process.cwd(), 'scripts', 'guardian.mjs')
const tempDirs: string[] = []
const servers: Server[] = []

/** 关停所有假 daemon 并**等 close 完成**（避免端口竞态：测试内切端口后立即复用） */
async function closeAllServers(): Promise<void> {
  const all = servers.splice(0)
  await Promise.all(
    all.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          setTimeout(resolve, 2_000) // 防御：极少数情况 close 回调不触发也不卡测试
        }),
    ),
  )
}

afterEach(async () => {
  await closeAllServers()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(process.cwd(), '.tmp-deploy-health-'))
  tempDirs.push(dir)
  return dir
}

/** 测试用小窗口一律显式放宽门禁（原因落盘；不得静默放宽） */
const RELAX = ['--relax-gate', 'test']

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
}

/** 起一个按顺序返回健康响应的假 daemon（用尽后重复最后一步；`drop`＝掐断连接模拟「无应答」） */
function startFakeDaemon(steps: Array<{ status?: number; body?: unknown; drop?: boolean }>): Promise<{ url: string; hits: () => number }> {
  let index = 0
  const server = createServer((_req, res) => {
    const step = steps[Math.min(index, steps.length - 1)] ?? { body: { ok: true, pid: 1 } }
    index += 1
    if (step.drop) {
      res.destroy()
      return
    }
    res.statusCode = step.status ?? 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(step.body ?? {}))
  })
  servers.push(server)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ url: `http://127.0.0.1:${port}/healthz`, hits: () => index })
    })
  })
}

function runHealthCli(args: string[], timeoutMs = 15_000): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HEALTH, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`deploy-health CLI 超时（${String(timeoutMs)}ms）`))
    }, timeoutMs)
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('exit', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>
}

describe('假成功窗口（717 事故现场：旧 daemon 仍应答）', () => {
  it('--once：旧 pid 仍 200/ok=true → kind=previous-pid、exit 2（不假成功）', async () => {
    const daemon = await startFakeDaemon([{ body: { ok: true, pid: 53665 } }])
    const result = await runHealthCli(['--once', '--json', '--url', daemon.url, '--previous-pid', '53665'])
    expect(result.status).toBe(2)
    const payload = parseJson(result.stdout)
    expect(payload.kind).toBe('previous-pid')
    expect(payload.pid).toBe(53665)
  })

  it('--wait：旧 pid 前两次应答 → 新 pid 出现才 exit 0（不再 81ms 假成功）', async () => {
    const daemon = await startFakeDaemon([
      { body: { ok: true, pid: 53665 } },
      { body: { ok: true, pid: 53665 } },
      { body: { ok: true, pid: 61234 } },
    ])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', '53665', '--soak-ms', '0', '--timeout-ms', '5000', '--interval-ms', '100',
    ])
    expect(result.status).toBe(0)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(true)
    expect(payload.pid).toBe(61234)
    expect(payload.previousPid).toBe(53665)
    expect(daemon.hits()).toBeGreaterThanOrEqual(3)
  })
})

describe('writer-lease 重启竞态（过渡态=不可达，继续等）', () => {
  it('过渡态（503/不可达）继续等：非首轮即判，新 pid 出现才 exit 0', async () => {
    // 确定性模拟 writer-lease 窗口的「过渡态」：前两轮 503（新 daemon 尚未通过 /healthz 健康判据），
    // 第三轮起新 pid 200——验证等待循环继续重试，不会首轮即判/超时误报。
    const daemon = await startFakeDaemon([
      { status: 503, body: { ok: false, reasons: ['tick-not-advancing'] } },
      { status: 503, body: { ok: false, reasons: ['tick-not-advancing'] } },
      { body: { ok: true, pid: 60002 } },
    ])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', '53665', '--soak-ms', '0', '--timeout-ms', '8000', '--interval-ms', '100',
    ])
    expect(result.status).toBe(0)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(true)
    expect(payload.pid).toBe(60002)
    const observations = payload.observations as Array<{ kind: string; reason: string | null }>
    expect(observations[0]?.kind).toBe('not-ready')
    expect(observations[0]?.reason).toBe('http-503')
    expect(observations.some((o) => o.kind === 'ok')).toBe(true)
  })

  it('不可达（连接拒绝）→ --once 判 not-ready/unreachable（确定性：端口无监听）', async () => {
    // 取一个先占后关的端口（无人监听；ECONNREFUSED 立即返回，无计时竞态）
    const probe = await startFakeDaemon([{ body: { ok: true, pid: 1 } }])
    const port = Number(new URL(probe.url).port)
    await closeAllServers()
    const result = await runHealthCli(['--once', '--json', '--url', `http://127.0.0.1:${port}/healthz`, '--previous-pid', '53665'])
    expect(result.status).toBe(2)
    const payload = parseJson(result.stdout)
    expect(payload.kind).toBe('not-ready')
    expect(String(payload.reason)).toContain('unreachable')
  })

  it('部署前 daemon 未运行（--previous-pid none）→ 首个健康 daemon 视为替换完成', async () => {
    const daemon = await startFakeDaemon([{ body: { ok: true, pid: 12345 } }])
    const result = await runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '0', '--timeout-ms', '3000', '--interval-ms', '100'])
    expect(result.status).toBe(0)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(true)
    expect(payload.pid).toBe(12345)
    expect(payload.previousPid).toBeNull()
  })
})

describe('异常面（不谎报成功）', () => {
  it('--once：HTTP 503 / body-not-ok / pid 缺失 → kind=not-ready、exit 2', async () => {
    const cases: Array<{ step: { status?: number; body?: unknown }; reason: string }> = [
      { step: { status: 503, body: { ok: false } }, reason: 'http-503' },
      { step: { body: { ok: false } }, reason: 'body-not-ok' },
      { step: { body: { ok: true } }, reason: 'body-pid-missing' },
    ]
    for (const item of cases) {
      const daemon = await startFakeDaemon([item.step])
      const result = await runHealthCli(['--once', '--json', '--url', daemon.url, '--previous-pid', '100'])
      expect(result.status).toBe(2)
      const payload = parseJson(result.stdout)
      expect(payload.kind).toBe('not-ready')
      expect(payload.reason).toBe(item.reason)
    }
  })

  it('--wait 超时（旧 pid 一直挡着）→ exit 2、replaced=false、reason=still-previous-pid（供 deploy.mjs 报错）', async () => {
    const daemon = await startFakeDaemon([{ body: { ok: true, pid: 1 } }])
    const result = await runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', '1', '--timeout-ms', '400', '--interval-ms', '100'])
    expect(result.status).toBe(2)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(false)
    expect(payload.reason).toBe('still-previous-pid')
    expect(String(payload.summary)).toContain('previous-pid=1')
  })
})

describe('持续存活观察窗（task-174 P0：--soak-ms 门禁）', () => {
  it('--soak-ms：同一新 pid 持续 health ok 满观察窗才 exit 0（记录 soakMs）', async () => {
    const daemon = await startFakeDaemon([
      { body: { ok: true, pid: 70001 } },
      { body: { ok: true, pid: 70002 } },
    ])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', '70001',
      '--soak-ms', '250', '--timeout-ms', '3000', '--interval-ms', '60',
    ])
    expect(result.status).toBe(0)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(true)
    expect(payload.pid).toBe(70002)
    expect(Number(payload.soakMs)).toBeGreaterThanOrEqual(250)
  })

  it('--soak-ms：新 pid 首探 200 后在观察窗内掉线（模拟续期自杀）→ 观察窗重置、不得假成功，持续 503 到等待上限 → exit 2（acquire/http-503）', async () => {
    const daemon = await startFakeDaemon([
      { body: { ok: true, pid: 71002 } },
      { status: 503, body: { ok: false, reasons: ['stopped'] } },
    ])
    // 失守相对等待上限的时刻决定分类（deploy-health.mjs）：候选失守时已过上限 → 立即 soak-interrupted＝exit 3，
    // 由下方「上限后候选失守」用例钉死；未过上限 → 观察窗重置、继续探到上限＝exit 2，即本用例。旧参数上限 500ms／
    // 间隔 60ms 只有 8× 余量，满载下第二轮探测被推迟过上限就翻成 exit 3——上限拉到 4s（相对探针间隔 60ms 为 66×
    // 余量）：仍依赖真实时钟，只是余量大、满载下「上限前失守」稳定成立；exit 3 由既有 soak 用例确定覆盖
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', '71001',
      '--soak-ms', '300', '--timeout-ms', '4000', '--interval-ms', '60',
    ])
    expect(result.status).toBe(2)
    const payload = parseJson(result.stdout)
    const observations = payload.observations as Array<{ kind: string; pid: number | null; reason: string | null }>
    expect(payload).toMatchObject({ replaced: false, phase: 'acquire', reason: 'http-503', soakMs: 0 })
    expect(observations[0]).toMatchObject({ kind: 'ok', pid: 71002 }) // 首探确为新 pid 200
    expect(observations[observations.length - 1]).toMatchObject({ kind: 'not-ready', reason: 'http-503' })
    // 失守后持续探到上限才判负（未假成功、未提前退出）：观测远多于首探＋失守两轮，等待时长 ≥ 上限
    expect(observations.length).toBeGreaterThanOrEqual(3)
    expect(Number(payload.waitedMs)).toBeGreaterThanOrEqual(4_000)
  })

  it('--soak-ms：新 pid 中途崩溃重启换 pid（72002→72003）→ 重置观察窗，仅稳定 pid 满窗才通过', async () => {
    const daemon = await startFakeDaemon([
      { body: { ok: true, pid: 72002 } },
      { body: { ok: true, pid: 72003 } },
    ])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', '72001',
      '--soak-ms', '220', '--timeout-ms', '3000', '--interval-ms', '60',
    ])
    expect(result.status).toBe(0)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(true)
    expect(payload.pid).toBe(72003)
    expect(Number(payload.soakMs)).toBeGreaterThanOrEqual(220)
  })
})

describe('部署门禁（task-177：下限 fail-closed、soak 另计、daemon 日志围栏失效扫描）', () => {
  it('下限：--timeout-ms/--soak-ms 低于 240000/90000 且无 --relax-gate → exit 1 并明报两项；--relax-gate 必须带原因', async () => {
    const daemon = await startFakeDaemon([{ body: { ok: true, pid: 81001 } }])
    const short = await runHealthCli(['--wait', '--json', '--url', daemon.url, '--previous-pid', 'none', '--timeout-ms', '5000', '--soak-ms', '1000'])
    expect(short.status).toBe(1)
    expect(short.stderr).toContain('部署门禁下限未满足')
    expect(short.stderr).toContain('5000ms < 240000ms')
    expect(short.stderr).toContain('1000ms < 90000ms')
    // 缺省值即满足下限（240000/90000）：不带 --relax-gate 也通过校验（此处放宽只为不等真 soak）
    const onlyTimeout = await runHealthCli(['--wait', '--json', '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '100'])
    expect(onlyTimeout.status).toBe(1)
    expect(onlyTimeout.stderr).toContain('100ms < 90000ms')
    const noReason = await runHealthCli(['--wait', '--json', '--url', daemon.url, '--previous-pid', 'none', '--relax-gate', '--json'])
    expect(noReason.status).toBe(1)
    expect(noReason.stderr).toContain('参数缺值')
    expect(daemon.hits()).toBe(0)
  })

  it('--relax-gate <原因>：放行且原因落盘（gate.relaxed=true、relaxedReason、violations），不得静默放宽', async () => {
    const daemon = await startFakeDaemon([{ body: { ok: true, pid: 81002 } }])
    const result = await runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--timeout-ms', '3000', '--soak-ms', '200', '--interval-ms', '50'])
    expect(result.status).toBe(0)
    const gate = parseJson(result.stdout).gate as Record<string, unknown>
    expect(gate.relaxed).toBe(true)
    expect(gate.relaxedReason).toBe('test')
    expect(gate.healthTimeoutMs).toBe(3000)
    expect(gate.soakMs).toBe(200)
    expect((gate.violations as string[]).join('；')).toContain('3000ms < 240000ms')
    expect((gate.violations as string[]).join('；')).toContain('200ms < 90000ms')
  })

  it('soak 另计（task-177）：--soak-ms 700 > --timeout-ms 200，daemon 首探即健康 → exit 0（旧语义必败），phase=soak、waitedMs<上限、totalMs≥soak', async () => {
    const daemon = await startFakeDaemon([{ body: { ok: true, pid: 82001 } }])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '700', '--timeout-ms', '200', '--interval-ms', '50',
    ])
    expect(result.status).toBe(0)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(true)
    expect(payload.phase).toBe('soak')
    expect(Number(payload.waitedMs)).toBeLessThan(200)
    expect(Number(payload.soakMs)).toBeGreaterThanOrEqual(700)
    expect(Number(payload.totalMs)).toBeGreaterThanOrEqual(700)
    expect(String(payload.summary)).toContain('phase=soak')
  })

  it('上限后候选失守（首健康 → soak 中 503）→ exit 3、phase=soak、reason=soak-interrupted(pid=…, http-503)，不再等第二次就绪', async () => {
    const daemon = await startFakeDaemon([
      ...Array.from({ length: 10 }, () => ({ body: { ok: true, pid: 83001 } })),
      { status: 503, body: { ok: false, reasons: ['stopped'] } },
    ])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '2000', '--timeout-ms', '200', '--interval-ms', '50',
    ])
    expect(result.status).toBe(3)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(false)
    expect(payload.phase).toBe('soak')
    expect(payload.reason).toBe('soak-interrupted(pid=83001, http-503)')
    // 有界：上限 200ms + soak 2000ms 远未满即判（≤3s），且探测次数 ≈ 11（10 次 ok + 1 次 503）
    expect(Number(payload.totalMs)).toBeLessThan(3_000)
    expect((payload.observations as unknown[]).length).toBeLessThanOrEqual(12)
  })

  it('--daemon-log：只扫本次等待期间新增行；只计写者租约/围栏失效类（业务 STALL 事件词与 writer-fence-released 不计）→ exit 3 + 命中原文', async () => {
    const dir = tempDir()
    const logFile = path.join(dir, 'daemon.log')
    // 启动前旧内容：不得计入（偏移从 CLI 启动时的文件大小起）
    writeFileSync(logFile, '[serve] 旧部署残留 STALL/writer-lease-held：上一轮\n', 'utf8')
    const daemon = await startFakeDaemon([
      { status: 503, body: { ok: false, reasons: ['chain-verifying'] } },
      { status: 503, body: { ok: false, reasons: ['chain-verifying'] } },
      { body: { ok: true, pid: 84001 } },
    ])
    const pending = runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '150', '--timeout-ms', '8000', '--interval-ms', '100', '--daemon-log', logFile])
    await waitUntil(() => daemon.hits() >= 1)
    appendFileSync(
      logFile,
      [
        '[serve] 启动链校验：mode=delta',
        '[engine] STALL_SILENT 候选 ticket=T-1（业务事件词，不计）',
        '[store] writer-fence-released（停机正常释放，不计）',
        '[serve] 停机（error：STALL/write-mode-read-only:mirror:kvSet：只读面拒写（非围栏失效，不计）',
        '[serve] 首启 STALL/writer-lease-held：旧 daemon drain 中（过渡态，只记不判）',
        '[serve] 停机（error：STALL/writer-fence-expired：写者租约 TTL 已过期（token=1 op=renew），fail-closed 拒绝写入）',
      ].join('\n') + '\n',
      'utf8',
    )
    const result = await pending
    expect(result.status).toBe(3)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(true)
    const fenceLog = payload.fenceLog as { file: string; offsetBytes: number; scannedBytes: number; clean: boolean; hits: string[]; transients: string[] }
    expect(fenceLog.file).toBe(logFile)
    expect(fenceLog.offsetBytes).toBeGreaterThan(0)
    expect(fenceLog.scannedBytes).toBeGreaterThan(0)
    expect(fenceLog.clean).toBe(false)
    expect(fenceLog.hits).toEqual(['[serve] 停机（error：STALL/writer-fence-expired：写者租约 TTL 已过期（token=1 op=renew），fail-closed 拒绝写入）'])
    expect(fenceLog.transients).toEqual(['[serve] 首启 STALL/writer-lease-held：旧 daemon drain 中（过渡态，只记不判）'])
  }, 15_000)

  it('--daemon-log：仅租约过渡态（writer-lease-held）且新 pid 健康＋soak 满 → exit 0（不判失败），transients 如实记录', async () => {
    const dir = tempDir()
    const logFile = path.join(dir, 'daemon.log')
    writeFileSync(logFile, '', 'utf8')
    const daemon = await startFakeDaemon([
      { status: 503, body: { ok: false } },
      { body: { ok: true, pid: 84501 } },
    ])
    const pending = runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '150', '--timeout-ms', '8000', '--interval-ms', '100', '--daemon-log', logFile])
    await waitUntil(() => daemon.hits() >= 1)
    appendFileSync(logFile, '[serve] 首启 STALL/writer-lease-held：旧 daemon drain 中\n', 'utf8')
    const result = await pending
    expect(result.status).toBe(0)
    const fenceLog = parseJson(result.stdout).fenceLog as { clean: boolean; hits: string[]; transients: string[] }
    expect(fenceLog.clean).toBe(true)
    expect(fenceLog.hits).toEqual([])
    expect(fenceLog.transients).toHaveLength(1)
  }, 15_000)

  it('--daemon-log：新增行干净 → exit 0、fenceLog.clean=true；未指定 --daemon-log → fenceLog=unchecked（如实报未检）；指定但文件缺失 → exit 3', async () => {
    const dir = tempDir()
    const cleanLog = path.join(dir, 'clean.log')
    writeFileSync(cleanLog, '[serve] boot\n', 'utf8')
    const daemon = await startFakeDaemon([{ body: { ok: true, pid: 85001 } }])
    const clean = await runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '150', '--timeout-ms', '3000', '--interval-ms', '50', '--daemon-log', cleanLog])
    expect(clean.status).toBe(0)
    const cleanPayload = parseJson(clean.stdout)
    expect((cleanPayload.fenceLog as { clean: boolean; scannedBytes: number }).clean).toBe(true)
    expect((cleanPayload.fenceLog as { transients: string[] }).transients).toEqual([])
    expect((cleanPayload.fenceLog as { scannedBytes: number }).scannedBytes).toBe(0)

    const daemon2 = await startFakeDaemon([{ body: { ok: true, pid: 85002 } }])
    const unchecked = await runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon2.url, '--previous-pid', 'none', '--soak-ms', '0', '--timeout-ms', '3000', '--interval-ms', '50'])
    expect(unchecked.status).toBe(0)
    expect(parseJson(unchecked.stdout).fenceLog).toBe('unchecked')

    const daemon3 = await startFakeDaemon([{ body: { ok: true, pid: 85003 } }])
    const missing = await runHealthCli(['--wait', '--json', ...RELAX, '--url', daemon3.url, '--previous-pid', 'none', '--soak-ms', '0', '--timeout-ms', '3000', '--interval-ms', '50', '--daemon-log', path.join(dir, 'nope.log')])
    expect(missing.status).toBe(3)
    const missingLog = parseJson(missing.stdout).fenceLog as { clean: boolean; hits: string[] }
    expect(missingLog.clean).toBe(false)
    expect(missingLog.hits).toHaveLength(1)
    expect(missingLog.hits[0]).toContain('daemon-log-missing:')
  })

  it('两种 not-ready 可辨（task-179）：503 chain-verifying（进程在应答）→ 每探落 http/reasons/lagMs、summary 细分 503[chain-verifying]、loop-lag-max 落盘；等待上限内转 ok → exit 0（预期冷启动不是失败）', async () => {
    const daemon = await startFakeDaemon([
      { status: 503, body: { ok: false, pid: 73001, uptimeMs: 4321, reasons: ['chain-verifying'], chain: { ok: false, verifying: true }, loop: { lagMs: 1832, windowMs: 60_000 } } },
      { status: 503, body: { ok: false, pid: 73001, reasons: ['chain-verifying'], loop: { lagMs: 95, windowMs: 60_000 } } },
      { body: { ok: true, pid: 73001, reasons: [], loop: { lagMs: 12, windowMs: 60_000 } } },
    ])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '0', '--timeout-ms', '4000', '--interval-ms', '60',
    ])
    expect(result.status).toBe(0)
    const payload = parseJson(result.stdout)
    expect(payload).toMatchObject({ replaced: true, pid: 73001, unreachableProbes: 0, loopLagMaxMs: 1832 })
    const observations = payload.observations as Array<{ kind: string; http: number | null; reasons?: string[]; lagMs?: number | null }>
    expect(observations[0]).toMatchObject({ kind: 'not-ready', http: 503, reasons: ['chain-verifying'], lagMs: 1832 })
    expect(observations[observations.length - 1]).toMatchObject({ kind: 'ok', http: 200, reasons: [], lagMs: 12 })
    const summary = String(payload.summary)
    expect(summary).toContain('transitions=503[chain-verifying]→ok')
    expect(summary).toContain('unreachable=0')
    expect(summary).toContain('loop-lag-max=1832ms')
  })

  it('soak 窗内无应答（假 daemon 掐断连接）→ 归类 unreachable（不是 503）、unreachable 计数落盘、reason=soak-interrupted(…, unreachable:…)；过了等待上限即硬回滚 exit 3（15:11 事故形态；观测不放宽门禁）', async () => {
    const daemon = await startFakeDaemon([
      ...Array.from({ length: 10 }, () => ({ body: { ok: true, pid: 84001, reasons: [], loop: { lagMs: 8 } } })),
      { drop: true },
    ])
    const result = await runHealthCli([
      '--wait', '--json', ...RELAX, '--url', daemon.url, '--previous-pid', 'none', '--soak-ms', '2000', '--timeout-ms', '200', '--interval-ms', '50',
    ])
    expect(result.status).toBe(3)
    const payload = parseJson(result.stdout)
    expect(payload.replaced).toBe(false)
    expect(payload.phase).toBe('soak')
    expect(String(payload.reason)).toMatch(/^soak-interrupted\(pid=84001, unreachable:/)
    expect(Number(payload.unreachableProbes)).toBe(1)
    expect(payload.loopLagMaxMs).toBe(8)
    expect(String(payload.summary)).toContain('transitions=ok→unreachable')
    expect(String(payload.summary)).toContain('unreachable=1')
    expect(Number(payload.totalMs)).toBeLessThan(3_000)
  })

  it('同一组数字：deploy-health 门禁硬下限（240000/90000）不动、缺省 health 等待 300000 与 guardian 启动期最早重启时刻下限同值（源码文本比对，防双源漂移；task-182）', () => {
    const health = readFileSync(HEALTH, 'utf8')
    expect(health).toContain('DEPLOY_GATE_FLOOR = Object.freeze({ healthTimeoutMs: 240_000, soakMs: 90_000 })')
    expect(health).toContain('export const DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS = 300_000')
    const guardian = readFileSync(GUARDIAN, 'utf8')
    expect(guardian).toContain('const STARTUP_RESTART_DEADLINE_FLOOR_MS = 300_000')
  })
})

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
