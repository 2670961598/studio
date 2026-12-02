/**
 * lifecycle-limits —— daemon 生命周期限值：写者围栏 TTL（默认 120s、env 覆盖）、停机总超时（task-178）
 * 与 liveness 链全量校验总预算（task-175）
 *
 * 依据：docs/quality/writer-fencing.md §7.1（TTL 120s 与 env `STUDIO_WRITER_LEASE_TTL_MS`）、
 * §7.3（停机总超时 env `STUDIO_SHUTDOWN_TIMEOUT_MS`）、§8（链全量校验预算 env
 * `STUDIO_CHAIN_VERIFY_TIMEOUT_MS`，缺省 120s）。
 *
 * 覆盖：
 *   1. 解析纯函数：缺省 / env 合法覆盖 / opts 最高优先级（TTL、停机超时、链校验预算）；
 *   2. env 非法/越界/空串 fail-closed（CONFIG_INVALID/<subcause>，不静默回落）；opts 停机超时/链校验预算须正整数；
 *   3. runServe 接线：env 越界在取围栏**之前**拒启（不进 pre-fence、不建库、无 .writer.lock）；
 *   4. runServe 接线：env 合法值生效（启动日志「生命周期限值」行 + 持久围栏 ttlMs）；
 *   5. 正常停机路径不受停机超时影响（stop 期限内返回 → 不触发强退、无超时日志）；
 *   6. runServe 开库（task-177，§9.2/§9.3）——无检查点库：开库**同步全量**并写回检查点（`[boot-timing] ledger`
 *      行 `mode=full`；横幅 `mode=full`）；boot kick 只走 delta、零后台全量（无「转入后台」行）；全程无「失败/超时」；
 *   7. runServe 开库遇有效检查点：开库只做 delta（`[boot-timing] ledger` 行 `mode=delta sinceSeq=N`；横幅 `mode=delta`），
 *      boot kick 起**后台全量复核恰好一次**（`转入后台（boot-reverify；预算=120000ms…`）、无失败行；
 *   8. （task-205）runServe 返回后的**回看走 D12 只读打开**（`openLedgerReadonly`：不设 journal_mode、不迁移；句柄
 *      `query_only=1`），并做 8 路并发 × 3 轮负载稳定性：每路返回即刻回看，不得 `database is locked`。
 *
 * 竞态（task-185 同类，docs/quality/event-loop-stall-bound.md §10）：runServe 返回时兜底 worker 是异步收口
 * （`stop` 即发即忘），其连接作为末连接关闭时做 checkpoint 并短暂持**独占库文件锁**；此时若用读写 `openLedger`
 * 回看，首条触盘语句 `PRAGMA journal_mode = WAL` 在 `busy_timeout` 生效之前（store driver 旧序）→ 重载下
 * `database is locked`。处置：回看一律只读（只取读锁、等锁有界）；store driver `busy_timeout` 改为最先设。
 * 两段 runServe 之间**落检查点是夹具写入**（不是回看），只读打不开，保留读写 `openLedger`——其竞态由 driver
 * 顺序修复消除（store `readonly-open.test.ts` 用例 6 钉死）。
 *
 * 变异口径：去掉 env 范围校验 → 用例 2/3 转红；去掉 runServe 接线 → 用例 3/4 转红；
 * 开库改回缺省同步全量（不写检查点）→ 用例 6 转红；读取器不起 boot-reverify → 用例 7 转红；
 * 回看改回读写 `openLedger`（去掉只读）→ 用例「回看走 D12 只读打开」转红（Result 形状不符 / `query_only=0`）。
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_WRITER_LEASE_TTL_MS,
  defaultFenceRenewIntervalMs,
  openLedger,
  openLedgerReadonly,
  readEventsChainCheckpoint,
  readPersistedFence,
  verifyEventsChain,
  verifyEventsChainDelta,
  writerLeasePath,
  type EventsChainCheckpoint,
  type ReadOnlyLedger,
} from '@studio-next/store'
import { runServe } from '../../../src/assembly/serve.ts'
import {
  CHAIN_VERIFY_TIMEOUT_ENV,
  CHAIN_VERIFY_TIMEOUT_ENV_MAX_MS,
  CHAIN_VERIFY_TIMEOUT_ENV_MIN_MS,
  DEFAULT_CHAIN_VERIFY_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  resolveChainVerifyTimeout,
  resolveShutdownTimeout,
  resolveWriterLeaseTtl,
  SHUTDOWN_TIMEOUT_ENV,
  SHUTDOWN_TIMEOUT_ENV_MAX_MS,
  SHUTDOWN_TIMEOUT_ENV_MIN_MS,
  WRITER_LEASE_TTL_ENV,
  WRITER_LEASE_TTL_ENV_MAX_MS,
  WRITER_LEASE_TTL_ENV_MIN_MS,
} from '../../../src/assembly/serve/lifecycle/limits.ts'
import { writeStopRequest } from '../../../src/control/stop-channel.ts'

const ENV_KEYS = [WRITER_LEASE_TTL_ENV, SHUTDOWN_TIMEOUT_ENV, CHAIN_VERIFY_TIMEOUT_ENV] as const

/** 链检查点 kv 键（读取器私有持久键；与 chain-snapshot.test 同口径——这里只在 daemon 退出后落一次） */
const CHAIN_CHECKPOINT_KV = 'events.chain.checkpoint'

const roots: string[] = []
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

async function makeWorkspace(): Promise<{ varDir: string; dbPath: string; configPath: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'sn-lifecycle-limits-'))
  roots.push(root)
  const varDir = path.join(root, 'var')
  await mkdir(varDir, { recursive: true })
  const dbPath = path.join(varDir, 'ledger.sqlite')
  const configPath = path.join(root, 'daemon.yaml')
  await writeFile(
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
  return { varDir, dbPath, configPath }
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** 捕获同步抛出并返回（分类错误的断言用） */
function caught(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

/**
 * runServe 返回后的回看一律走 D12 只读打开（task-205）：不设 journal_mode、不迁移，只取读锁——不与仍在收口的兜底
 * worker 连接抢锁；打开失败（含 `database is locked`）如实抛出。回读 `query_only=1`：D12 双保险，也钉住「回看不得
 * 换成读写句柄」。用完即关。
 */
function openLookbackReadonly(dbPath: string): ReadOnlyLedger {
  const opened = openLedgerReadonly(dbPath)
  if (opened.kind !== 'ok') {
    throw new Error(`只读回看台账失败：${String(opened.error.category)}/${String(opened.error.subcause)}：${String(opened.error.detail ?? '')}`)
  }
  const queryOnly = opened.value.db.prepare('PRAGMA query_only').get() as { query_only?: unknown } | undefined
  if (queryOnly === undefined || Number(queryOnly.query_only) !== 1) {
    opened.value.close()
    throw new Error('只读回看句柄 query_only≠1（拒绝读写句柄冒充只读回看）')
  }
  return opened.value
}

describe('生命周期限值解析（task-178／175；docs/quality/writer-fencing.md §7.1/§7.3/§8）', () => {
  it('写者围栏 TTL：env 未设=缺省 120_000；env 合法值覆盖；opts 最高优先级；边界含端点', () => {
    expect(DEFAULT_WRITER_LEASE_TTL_MS).toBe(120_000)
    expect(WRITER_LEASE_TTL_ENV).toBe('STUDIO_WRITER_LEASE_TTL_MS')
    expect(resolveWriterLeaseTtl({ optsValue: undefined, envValue: undefined })).toEqual({ valueMs: 120_000, source: 'default' })
    expect(resolveWriterLeaseTtl({ optsValue: undefined, envValue: '300000' })).toEqual({ valueMs: 300_000, source: 'env' })
    expect(resolveWriterLeaseTtl({ optsValue: 240, envValue: '300000' })).toEqual({ valueMs: 240, source: 'opts' })
    expect(resolveWriterLeaseTtl({ optsValue: 240, envValue: undefined })).toEqual({ valueMs: 240, source: 'opts' })
    expect(WRITER_LEASE_TTL_ENV_MIN_MS).toBe(30_000)
    expect(WRITER_LEASE_TTL_ENV_MAX_MS).toBe(600_000)
    expect(resolveWriterLeaseTtl({ optsValue: undefined, envValue: '30000' }).valueMs).toBe(30_000)
    expect(resolveWriterLeaseTtl({ optsValue: undefined, envValue: '600000' }).valueMs).toBe(600_000)
    expect(defaultFenceRenewIntervalMs(120_000)).toBe(40_000)
  })

  it('写者围栏 TTL：env 非法/越界/空串 fail-closed——CONFIG_INVALID/writer-lease-ttl-env-invalid，不静默回落', () => {
    const bad = ['29999', '600001', '0', 'abc', '30000.5', '', ' ', ' 30000', '30000 ', '-30000', '+30000', '3e4', '99999999999999999999']
    for (const raw of bad) {
      const err = caught(() => resolveWriterLeaseTtl({ optsValue: undefined, envValue: raw }))
      expect(err, `env=「${raw}」`).toBeInstanceOf(Error)
      expect(err).toMatchObject({ category: 'CONFIG_INVALID', subcause: 'writer-lease-ttl-env-invalid' })
      expect(String((err as Error).message)).toContain('STUDIO_WRITER_LEASE_TTL_MS')
      expect(String((err as Error).message)).toMatch(/CONFIG_INVALID\/writer-lease-ttl-env-invalid/)
    }
  })

  it('停机总超时：env 未设=缺省 15_000；env 范围 5_000..120_000；opts 最高优先级且须正整数', () => {
    expect(SHUTDOWN_TIMEOUT_ENV).toBe('STUDIO_SHUTDOWN_TIMEOUT_MS')
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBe(15_000)
    expect(resolveShutdownTimeout({ optsValue: undefined, envValue: undefined })).toEqual({ valueMs: 15_000, source: 'default' })
    expect(resolveShutdownTimeout({ optsValue: undefined, envValue: '30000' })).toEqual({ valueMs: 30_000, source: 'env' })
    expect(resolveShutdownTimeout({ optsValue: 60, envValue: '30000' })).toEqual({ valueMs: 60, source: 'opts' })
    expect(SHUTDOWN_TIMEOUT_ENV_MIN_MS).toBe(5_000)
    expect(SHUTDOWN_TIMEOUT_ENV_MAX_MS).toBe(120_000)
    expect(resolveShutdownTimeout({ optsValue: undefined, envValue: '5000' }).valueMs).toBe(5_000)
    expect(resolveShutdownTimeout({ optsValue: undefined, envValue: '120000' }).valueMs).toBe(120_000)
    for (const raw of ['4999', '120001', 'abc', '', '7.5', '5000.0', ' 5000', '-5000']) {
      const err = caught(() => resolveShutdownTimeout({ optsValue: undefined, envValue: raw }))
      expect(err, `env=「${raw}」`).toMatchObject({ category: 'CONFIG_INVALID', subcause: 'shutdown-timeout-env-invalid' })
      expect(String((err as Error).message)).toContain('STUDIO_SHUTDOWN_TIMEOUT_MS')
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const err = caught(() => resolveShutdownTimeout({ optsValue: bad, envValue: undefined }))
      expect(err, `opts=${String(bad)}`).toMatchObject({ category: 'CONFIG_INVALID', subcause: 'shutdown-timeout-invalid' })
    }
    // 非法 env 不因 opts 之外任何路径回落为缺省
    expect(caught(() => resolveShutdownTimeout({ optsValue: 60, envValue: 'oops' }))).toBeUndefined()
  })

  it('链全量校验总预算（task-175）：env 未设=缺省 120_000；env 范围 10_000..600_000；opts 最高优先级且须正整数', () => {
    expect(CHAIN_VERIFY_TIMEOUT_ENV).toBe('STUDIO_CHAIN_VERIFY_TIMEOUT_MS')
    expect(DEFAULT_CHAIN_VERIFY_TIMEOUT_MS).toBe(120_000)
    expect(resolveChainVerifyTimeout({ optsValue: undefined, envValue: undefined })).toEqual({ valueMs: 120_000, source: 'default' })
    expect(resolveChainVerifyTimeout({ optsValue: undefined, envValue: '300000' })).toEqual({ valueMs: 300_000, source: 'env' })
    expect(resolveChainVerifyTimeout({ optsValue: 80, envValue: '300000' })).toEqual({ valueMs: 80, source: 'opts' })
    expect(CHAIN_VERIFY_TIMEOUT_ENV_MIN_MS).toBe(10_000)
    expect(CHAIN_VERIFY_TIMEOUT_ENV_MAX_MS).toBe(600_000)
    expect(resolveChainVerifyTimeout({ optsValue: undefined, envValue: '10000' }).valueMs).toBe(10_000)
    expect(resolveChainVerifyTimeout({ optsValue: undefined, envValue: '600000' }).valueMs).toBe(600_000)
    for (const raw of ['9999', '600001', 'abc', '', '7.5', ' 120000', '-1']) {
      const err = caught(() => resolveChainVerifyTimeout({ optsValue: undefined, envValue: raw }))
      expect(err, `env=「${raw}」`).toMatchObject({ category: 'CONFIG_INVALID', subcause: 'chain-verify-timeout-env-invalid' })
      expect(String((err as Error).message)).toContain('STUDIO_CHAIN_VERIFY_TIMEOUT_MS')
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const err = caught(() => resolveChainVerifyTimeout({ optsValue: bad, envValue: undefined }))
      expect(err, `opts=${String(bad)}`).toMatchObject({ category: 'CONFIG_INVALID', subcause: 'chain-verify-timeout-invalid' })
    }
  })

  it('runServe：env 越界在取围栏之前拒启——不进 pre-fence、不建库、无 .writer.lock', async () => {
    const { dbPath, configPath } = await makeWorkspace()
    process.env[WRITER_LEASE_TTL_ENV] = '29999'
    let bootPhaseReached = false
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await expect(
        runServe(configPath, {
          apiStart: false,
          onBootPhase: () => {
            bootPhaseReached = true
          },
        }),
      ).rejects.toMatchObject({ category: 'CONFIG_INVALID', subcause: 'writer-lease-ttl-env-invalid' })
      expect(bootPhaseReached).toBe(false)
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      expect(existsSync(dbPath)).toBe(false)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('runServe：停机超时 env 非法同样在取围栏之前拒启', async () => {
    const { dbPath, configPath } = await makeWorkspace()
    process.env[SHUTDOWN_TIMEOUT_ENV] = '4000'
    let bootPhaseReached = false
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        runServe(configPath, {
          apiStart: false,
          onBootPhase: () => {
            bootPhaseReached = true
          },
        }),
      ).rejects.toMatchObject({ category: 'CONFIG_INVALID', subcause: 'shutdown-timeout-env-invalid' })
      expect(bootPhaseReached).toBe(false)
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      expect(existsSync(dbPath)).toBe(false)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('runServe：链全量校验预算 env 非法同样在取围栏之前拒启（task-175）', async () => {
    const { dbPath, configPath } = await makeWorkspace()
    process.env[CHAIN_VERIFY_TIMEOUT_ENV] = '9999'
    let bootPhaseReached = false
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        runServe(configPath, {
          apiStart: false,
          onBootPhase: () => {
            bootPhaseReached = true
          },
        }),
      ).rejects.toMatchObject({ category: 'CONFIG_INVALID', subcause: 'chain-verify-timeout-env-invalid' })
      expect(bootPhaseReached).toBe(false)
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      expect(existsSync(dbPath)).toBe(false)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('runServe：env 合法值生效——启动日志「生命周期限值」行（来源=env）且持久围栏 ttlMs 与之一致', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    process.env[WRITER_LEASE_TTL_ENV] = '60000'
    process.env[CHAIN_VERIFY_TIMEOUT_ENV] = '300000'
    writeStopRequest(varDir, { id: 'ttl-env-ok-1', requestedAt: Date.now(), reason: 'env-ttl' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await runServe(configPath, { apiStart: false })
      expect(res.stopReason).toBe('stop-request')
      expect(res.lastError).toBeUndefined()
      const lines = logSpy.mock.calls.map((c) => String(c[0]))
      expect(lines.filter((l) => l.includes('[serve] 生命周期限值'))).toEqual([
        '[serve] 生命周期限值：写者围栏 TTL=60000ms（来源=env；续期周期=20000ms）｜停机总超时=15000ms（来源=default；超时强退 exit=3）｜链全量校验预算=300000ms（来源=env；后台分批，超时不判链坏）',
      ])
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      const lookback = openLookbackReadonly(dbPath)
      try {
        expect(readPersistedFence(lookback.db)).toMatchObject({ token: 1, ttlMs: 60_000, released: true })
      } finally {
        lookback.close()
      }
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('runServe：env 未设走缺省——TTL=120000ms（来源=default；续期周期=40000ms）；注入强退实现但 stop 正常返回 → 不强退', async () => {
    const { varDir, configPath } = await makeWorkspace()
    writeStopRequest(varDir, { id: 'ttl-default-1', requestedAt: Date.now(), reason: 'default-ttl' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exits: number[] = []
    try {
      const res = await runServe(configPath, {
        apiStart: false,
        shutdownTimeoutMs: 60,
        chainVerifyTimeoutMs: 77,
        forceExit: (code) => {
          exits.push(code)
        },
      })
      expect(res.stopReason).toBe('stop-request')
      expect(res.lastError).toBeUndefined()
      expect(exits).toEqual([])
      const lines = logSpy.mock.calls.map((c) => String(c[0]))
      expect(lines.filter((l) => l.includes('[serve] 生命周期限值'))).toEqual([
        '[serve] 生命周期限值：写者围栏 TTL=120000ms（来源=default；续期周期=40000ms）｜停机总超时=60ms（来源=opts；超时强退 exit=3）｜链全量校验预算=77ms（来源=opts；后台分批，超时不判链坏）',
      ])
      expect(lines.some((l) => l.includes('[serve] 已优雅关闭'))).toBe(true)
      expect(errSpy.mock.calls.map((c) => String(c[0])).some((l) => l.includes('停机超时'))).toBe(false)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('runServe：无检查点库——开库同步全量并写回检查点（[boot-timing] ledger mode=full）；boot kick 只走 delta、零后台全量，无失败/超时', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    writeStopRequest(varDir, { id: 'chain-kick-1', requestedAt: Date.now(), reason: 'chain-kick' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // apiStart=false：全程没有任何 /healthz 探针——任何后台全量只能来自 boot kick
      const res = await runServe(configPath, { apiStart: false, chainVerifyTimeoutMs: 77 })
      expect(res.stopReason).toBe('stop-request')
      expect(res.lastError).toBeUndefined()
      const out = logSpy.mock.calls.map((c) => String(c[0]))
      const err = errSpy.mock.calls.map((c) => String(c[0]))
      // 开库分段计时行（task-177 §9.1）：四段齐全、mode=full（检查点缺失 → 同步全量，fail-closed 语义不变）
      const subLines = out.filter((l) => /^\[boot-timing\] (writer-lease|ledger-open|ledger-migrate|chain-verify)=\d+ms（累计 \d+ms）$/.test(l))
      expect(subLines.map((l) => l.slice('[boot-timing] '.length).split('=')[0])).toEqual(['writer-lease', 'ledger-open', 'ledger-migrate', 'chain-verify'])
      expect(out.filter((l) => /^\[boot-timing\] ledger=\d+ms（writer-lease=\d+ms；ledger-open=\d+ms；ledger-migrate=\d+ms；chain-verify=\d+ms；mode=full sinceSeq=0；累计 \d+ms）$/.test(l))).toHaveLength(1)
      expect(out.filter((l) => l === '[serve] 启动链校验：mode=full（开库同步全量已通过）')).toHaveLength(1)
      // 检查点缺失的一次性全量在**开库**里做完并写回——不再有后台二次全量
      expect(out.filter((l) => l.includes('链全量校验转入后台'))).toEqual([])
      // 校验绝不判坏、绝不超时
      expect([...out, ...err].filter((l) => /链全量校验(失败|超时|晚到失败)|链检查点写入失败|链增量校验失败/.test(l))).toEqual([])
      const lookback = openLookbackReadonly(dbPath)
      try {
        const checkpoint = readEventsChainCheckpoint(lookback.db)
        expect(checkpoint).toBeDefined()
        expect((checkpoint as EventsChainCheckpoint).events).toBeGreaterThanOrEqual(1)
        // 检查点锚点与落盘链一致（开库时点的链尾；之后追加的事件归 delta）：自检查点起的 delta 校验通过
        expect(() => verifyEventsChainDelta(lookback.db, checkpoint as EventsChainCheckpoint)).not.toThrow()
      } finally {
        lookback.close()
      }
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('runServe：遇有效检查点——开库只做 delta（[boot-timing] ledger mode=delta sinceSeq=N）；boot kick 起后台全量复核恰好一次（boot-reverify，预算=缺省），无失败行', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 第一次启动产生真实链（boot 事件）；daemon 退出后由检查器同步全量得链尾报告，落检查点
      writeStopRequest(varDir, { id: 'chain-kick-seed-1', requestedAt: Date.now(), reason: 'chain-kick-seed' })
      const seeded = await runServe(configPath, { apiStart: false })
      expect(seeded.stopReason).toBe('stop-request')
      // 夹具**写入**（落检查点，非回看）：只读打不开，保留读写打开；与兜底 worker 收口的锁竞态由 store driver
      // busy_timeout 先于 journal_mode 消除（等锁而非 0ms 报错）
      const seeder = openLedger(dbPath)
      try {
        seeder.kvSet(CHAIN_CHECKPOINT_KV, JSON.stringify(verifyEventsChain(seeder.db)))
      } finally {
        seeder.close()
      }
      logSpy.mockClear()
      errSpy.mockClear()
      writeStopRequest(varDir, { id: 'chain-kick-2', requestedAt: Date.now(), reason: 'chain-kick-cp' })
      const res = await runServe(configPath, { apiStart: false })
      expect(res.stopReason).toBe('stop-request')
      expect(res.lastError).toBeUndefined()
      const out = logSpy.mock.calls.map((c) => String(c[0]))
      const err = errSpy.mock.calls.map((c) => String(c[0]))
      // 开库 delta 快路径（task-177 §9.2）：chain-verify 段存在、mode=delta、sinceSeq=检查点 seq
      const ledgerLine = out.find((l) => l.startsWith('[boot-timing] ledger='))
      expect(ledgerLine).toMatch(/^\[boot-timing\] ledger=\d+ms（writer-lease=\d+ms；ledger-open=\d+ms；ledger-migrate=\d+ms；chain-verify=\d+ms；mode=delta sinceSeq=[1-9]\d*；累计 \d+ms）$/)
      expect(out.filter((l) => l === '[serve] 启动链校验：mode=delta（检查点有效，开库未做同步全量；旧前缀后台全量复核中，完成前 /healthz 503 chain-verifying）')).toHaveLength(1)
      // 旧前缀未在开库时复核 → boot kick 恰好起一次后台全量（apiStart=false：无探针，只能来自 boot kick）
      const kicked = out.filter((l) => l.includes('链全量校验转入后台'))
      expect(kicked).toHaveLength(1)
      expect(kicked[0]).toMatch(/^\[serve\] 链全量校验转入后台（boot-reverify；预算=120000ms，每批 1000 行、批间让出事件循环）/)
      // 复核是否在停机前跑完取决于事件循环是否轮转（本场景启动即停），不作断言；只钉不变量：绝不判坏、绝不超时
      expect([...out, ...err].filter((l) => /链全量校验(失败|超时|晚到失败)|链检查点写入失败|链增量校验失败/.test(l))).toEqual([])
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
  it('runServe 返回后回看走 D12 只读打开（task-205）：句柄 query_only=1；他连接仍开着（兜底 worker 收口形态）时回看即时成功', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    writeStopRequest(varDir, { id: 'lookback-ro-1', requestedAt: Date.now(), reason: 'lookback-ro' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await runServe(configPath, { apiStart: false })
      expect(res.stopReason).toBe('stop-request')
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      // 模拟仍在收口的另一连接（本例再持 WAL 写锁）：只读回看只取读锁，既不等锁也不需要写锁
      const lingering = new DatabaseSync(dbPath)
      lingering.exec('BEGIN IMMEDIATE')
      try {
        const startedAt = performance.now()
        const lookback = openLookbackReadonly(dbPath) // 内含 query_only=1 回读；改回读写 openLedger → 此处转红
        try {
          expect(readPersistedFence(lookback.db)).toMatchObject({ token: 1, ttlMs: 120_000, released: true })
          const checkpoint = readEventsChainCheckpoint(lookback.db) as EventsChainCheckpoint | undefined
          expect(checkpoint?.events ?? 0).toBeGreaterThanOrEqual(1)
          expect(() => verifyEventsChainDelta(lookback.db, checkpoint as EventsChainCheckpoint)).not.toThrow()
          // 读写面被引擎拒绝（D12：只读句柄不是「自律」，是引擎拒绝）
          expect(() => lookback.db.prepare('DELETE FROM events').run()).toThrow(/readonly|read-only/i)
        } finally {
          lookback.close()
        }
        // 没有进入 busy 等待（busy_timeout=5000）：回看在写锁被占时仍即时完成
        expect(performance.now() - startedAt).toBeLessThan(1_000)
      } finally {
        lingering.exec('ROLLBACK')
        lingering.close()
      }
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('负载稳定性（task-205）：8 路并发 runServe × 3 轮，每路返回即刻只读回看——无 database is locked、围栏已释放、检查点已落', async () => {
    const LANES = 8
    const ROUNDS = 3
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (let round = 1; round <= ROUNDS; round++) {
        const lanes = await Promise.all(Array.from({ length: LANES }, () => makeWorkspace()))
        for (const [i, lane] of lanes.entries()) {
          writeStopRequest(lane.varDir, { id: `load-${String(round)}-${String(i)}`, requestedAt: Date.now(), reason: 'load' })
        }
        const results = await Promise.all(lanes.map((lane) => runServe(lane.configPath, { apiStart: false })))
        for (const [i, lane] of lanes.entries()) {
          const where = `round=${String(round)} lane=${String(i)}`
          expect(results[i]?.stopReason, where).toBe('stop-request')
          expect(results[i]?.lastError, where).toBeUndefined()
          expect(existsSync(writerLeasePath(lane.dbPath)), where).toBe(false)
          // 只读回看：打开失败（含 database is locked）即抛 → 红；在其余 7 路仍可能收口的时刻回看
          const lookback = openLookbackReadonly(lane.dbPath)
          try {
            expect(readPersistedFence(lookback.db), where).toMatchObject({ token: 1, released: true })
            const checkpoint = readEventsChainCheckpoint(lookback.db) as EventsChainCheckpoint | undefined
            expect(checkpoint?.events ?? 0, where).toBeGreaterThanOrEqual(1)
          } finally {
            lookback.close()
          }
        }
      }
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
