/**
 * 慢启动 × guardian（task-177；docs/quality/writer-fencing.md §9.5）
 *
 * 2026-11-29 事故：新/旧构建冷启动 81–160s 超过 guardian 启动宽限（60s + 5×10s ≈100s 即杀），guardian 在 daemon
 * 启动完成前判定 health-fail 并杀死，重试仍失败 → 部署失败回滚。本测试以脚本方式驱动
 * `scripts/ops/verify-writer-fence-slow-boot.mjs --only guardian`（真实 guardian 子进程 + 自调用 daemon-once 进程：
 * 真 runServe、apiStart、隔离目录/环回临时端口；pre-fence 注入慢启动 delay；daemon TTL 固定 30s——场景测宽限语义
 * 不测 TTL 竞速，300ms 级 TTL 在并行满载下会走与宽限无关的 fail-closed `writer-fence-expired`），断言两端：
 *   - guardian-watching：宽限覆盖慢启动 → 全程恰 1 次 daemon-start、停机请求前无 health-fail/重启/杀，
 *     daemon 健康后被 guardian 持续探活越过宽限末 ≥400ms 仍无失败，最后由控制面停机请求优雅收口，
 *     daemon.log 无写者围栏失效行（STALL/writer-fence-*）；
 *   - guardian-too-short：同一慢启动 daemon、宽限 0 → 启动完成前即被杀（health-fail-restart ≥ 1、
 *     daemon-stop reason=health-fail:*、重启 ≥ 2 次、无一进程曾健康）——复现事故机理。
 *
 * 说明：不触 live daemon/guardian；全部在临时目录与环回临时端口内完成。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const REPO_ROOT = process.cwd()
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'ops', 'verify-writer-fence-slow-boot.mjs')
/**
 * pre-fence 注入延迟（测试取值；脚本缺省 700ms 不变）。满载下守护进程冷启动的大头是**模块装载**（脚本静态 import 的
 * daemon 模块图：隔离 ≈1.8s，全量满载实测 ≈7–9s），而校准只量 daemonOnce 内 startedAt 起的耗时（不含模块装载），
 * guardian 的宽限却从 spawn 起算 → watching 通过条件 ≈ 模块装载 < delay + ≈2.45s + 首探余量。delay=700 时 ≈4.3s，
 * 全量满载必败（2026-11-30 实测：宽限 3700、7 次 daemon-start、6 次 health-fail-restart、「未在时限内收口」；同负载下
 * delay=8000 一次通过）。取 10s → 容忍 ≈13s 模块装载（实测上界的 1.5×）。断言实质不变（delayMs=本值、首次健康 ≥ delay、
 * 宽限链复算）；too-short 不受 delay 影响（宽限 0，启动完成前即杀）。
 */
const DELAY_MS = 10_000
/** guardian 场景 daemon TTL（脚本常量 GUARDIAN_TTL_MS）：钉死，防回落到 fence 场景的 300ms 而被负载搅乱 */
const GUARDIAN_TTL_MS = 30_000

/**
 * 脚本硬杀上限（满载口径；task-177 返工）：旧值 55s 对隔离实测（13–33s）只有 1.67× 余量，全量满载下 node 启动／
 * 模块装载／探活全部被拉长数倍（2026-11-30 实测模块装载 1.8s → ≈9s），两条场景随共享的脚本一起被硬杀。
 * 上限只兜「脚本挂死」，不是预算：delay=10s 时脚本全量满载实测 ≈60s，按满载上界留 3× 取 200s；用例超时再留 15s，
 * 保证硬杀先于 vitest 超时触发——报错带脚本 stderr（可诊断），而不是裸「Test timed out」。
 */
const HARD_KILL_MS = 200_000
const SCENARIO_TIMEOUT_MS = HARD_KILL_MS + 15_000
/** 参数校验路径也要先装载脚本顶部的 daemon 模块图（隔离 ≈2s，满载实测 6.7s）；旧值 15s 贴边，放到套件上限 60s */
const ARG_CHECK_TIMEOUT_MS = 60_000

/** 仍在运行的脚本子进程（afterAll 兜底：用例被中止/ vitest 超时先于硬杀时，同样整组收口，不留孤儿） */
const live = new Set<ChildProcess>()

/** 整组硬杀：脚本以 detached 起在独立进程组（组长＝脚本 pid），guardian／daemon-once 都是它的子孙，一次带走。
 *  只杀仍在运行的自家子进程（组长活着＝组号不会被复用；ESRCH＝组已不存在，视为已收口）。 */
function killGroup(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
}

afterAll(() => {
  for (const child of live) killGroup(child)
})

interface GuardianScenario {
  phase: string
  ok: boolean
  ttlMs: number
  delayMs: number
  startupGraceMs: number
  calibratedHealthyAfterMs: number | null
  /** watching 实际尝试次数（负载尖峰致启动慢于宽限 → 加倍宽限重试，≤3） */
  attempts?: number
  /** watching 被重试掉的各次宽限（每次＝前次×2，下界 delay+3000） */
  retriedGraces?: number[]
  daemonStarts: number
  healthFail: number
  /** 停机请求前的 health-fail（warn）总数＝首次健康前＋健康后 */
  healthFailBeforeStop: number
  /** 首次健康之前的 health-fail＝宽限末 daemon 仍在启动（宽限没覆盖慢启动） */
  healthFailBeforeHealthy: number
  /** 首次健康之后、停机请求之前的 health-fail＝已健康进程探活失败 */
  healthFailWhileHealthy: number
  healthFailRestart: number
  daemonStop: number
  daemonStopInScope: number
  fenceHits: string[]
  error: string | null
  stopReason?: string | null
  ticks?: number
  healthyAfterMs?: number | null
  postGraceWatchMs?: number
  killedByHealthFail?: boolean
  everHealthy?: boolean
}

interface Payload {
  ok: boolean
  ttlMs: number
  delayMs: number
  scenarios: GuardianScenario[]
}

function runScript(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // detached：脚本自成进程组，硬杀时才能连 guardian／daemon-once 一并带走——否则脚本被杀后 guardian 成孤儿，
    // 在后台按退避无限拉起 daemon-once（实测持续数分钟），持续加压拖垮并行用例
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, detached: true })
    live.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    const timer = setTimeout(() => {
      killGroup(child)
      reject(new Error(`verify-writer-fence-slow-boot 超时（${String(HARD_KILL_MS)}ms）：${stderr}`))
    }, HARD_KILL_MS)
    child.once('error', (err) => {
      clearTimeout(timer)
      live.delete(child)
      reject(err)
    })
    child.once('exit', (status) => {
      clearTimeout(timer)
      live.delete(child)
      resolve({ status, stdout, stderr })
    })
  })
}

const run = runScript(['--only', 'guardian', '--json', '--delay-ms', String(DELAY_MS)])

async function scenario(phase: 'guardian-watching' | 'guardian-too-short'): Promise<{ payload: Payload; scenario: GuardianScenario }> {
  const result = await run
  const evidence = `\n--- verify-writer-fence-slow-boot stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`
  expect(result.stderr, evidence).toBe('')
  expect(result.status, evidence).toBe(0)
  const payload = JSON.parse(result.stdout) as Payload
  const found = payload.scenarios.find((s) => s.phase === phase)
  expect(found).toBeDefined()
  return { payload, scenario: found as GuardianScenario }
}

describe('慢启动 × guardian（task-177：宽限覆盖慢启动不杀 / 宽限不足启动完成前即杀）', () => {
  it('guardian-watching：宽限=max(delay+3000,2×校准)(负载尖峰×2 重试≤3)：恰 1 次 daemon-start、停机请求前无 health-fail/重启/杀、越过宽限末持续探活无失败、控制面优雅收口、无围栏失效行', async () => {
    const { payload, scenario: s } = await scenario('guardian-watching')
    expect(payload.ok).toBe(true)
    expect(s.ok).toBe(true)
    expect(s.delayMs).toBe(DELAY_MS)
    expect(s.ttlMs).toBe(GUARDIAN_TTL_MS)
    expect(s.error).toBeNull()
    // 宽限覆盖慢启动（口径同核心缺省 240s：宽限 ≥ 启动耗时）：下界 delay+3000，且 ≥ 2×校准实测「启动至健康」
    const calibrated = s.calibratedHealthyAfterMs ?? -1
    const healthyAfterMs = s.healthyAfterMs ?? -1
    expect(calibrated).toBeGreaterThanOrEqual(DELAY_MS)
    // 首次宽限＝max(delay+3000, 2×校准)；若负载尖峰使 daemon 未健康即被杀（宽限不足的真实行为），按 ×2 重试（≤3 次），
    // 最终宽限须精确等于这条链——不允许凭空放宽
    let expectedGrace = Math.max(DELAY_MS + 3_000, calibrated * 2)
    const retried = s.retriedGraces ?? []
    for (const g of retried) {
      expect(g).toBe(expectedGrace)
      expectedGrace = Math.max(DELAY_MS + 3_000, expectedGrace * 2)
    }
    expect(s.attempts).toBe(retried.length + 1)
    expect(s.attempts).toBeLessThanOrEqual(3)
    expect(s.startupGraceMs).toBe(expectedGrace)
    expect(s.startupGraceMs).toBeGreaterThanOrEqual(healthyAfterMs)
    // 真的慢启动：首次健康时刻 ≥ pre-fence 注入延迟（校准值与实测值都含 delay）
    expect(healthyAfterMs).toBeGreaterThanOrEqual(DELAY_MS)
    expect(s.daemonStarts).toBe(1)
    expect(s.healthFailBeforeStop).toBe(0)
    expect(s.healthFailBeforeHealthy).toBe(0)
    expect(s.healthFailWhileHealthy).toBe(0)
    expect(s.healthFailRestart).toBe(0)
    expect(s.daemonStopInScope).toBe(0)
    expect(s.stopReason).toBe('stop-request')
    expect(s.ticks).toBeGreaterThanOrEqual(1)
    // 宽限末之后仍被 guardian 持续探活 ≥400ms（interval 50ms）而无失败
    expect(s.postGraceWatchMs).toBeGreaterThanOrEqual(400)
    expect(s.fenceHits).toEqual([])
  }, SCENARIO_TIMEOUT_MS)

  it('guardian-too-short：宽限 0 → health-fail-restart ≥ 1、daemon-stop reason=health-fail:*、重启 ≥ 2、无一进程曾健康', async () => {
    const { scenario: s } = await scenario('guardian-too-short')
    expect(s.ok).toBe(true)
    expect(s.startupGraceMs).toBe(0)
    expect(s.ttlMs).toBe(GUARDIAN_TTL_MS)
    expect(s.healthFailRestart).toBeGreaterThanOrEqual(1)
    expect(s.killedByHealthFail).toBe(true)
    expect(s.daemonStarts).toBeGreaterThanOrEqual(2)
    expect(s.everHealthy).toBe(false)
    expect(s.error).toBeNull()
  }, SCENARIO_TIMEOUT_MS)

  it('--only 非法值 → exit 1 明报用法（fail-closed）', async () => {
    const result = await runScript(['--only', 'bogus'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--only 须为 fence 或 guardian')
  }, ARG_CHECK_TIMEOUT_MS)
})
