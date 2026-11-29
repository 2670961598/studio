/**
 * lifecycle-limits —— daemon 生命周期限值：写者围栏 TTL（默认 120s、env 覆盖）与停机总超时（task-178）
 *
 * 依据：docs/quality/writer-fencing.md §7.1（TTL 120s 与 env `STUDIO_WRITER_LEASE_TTL_MS`）、
 * §7.3（停机总超时 env `STUDIO_SHUTDOWN_TIMEOUT_MS`）。
 *
 * 覆盖：
 *   1. 解析纯函数：缺省 / env 合法覆盖 / opts 最高优先级（TTL 与停机超时）；
 *   2. env 非法/越界/空串 fail-closed（CONFIG_INVALID/<subcause>，不静默回落）；opts 停机超时须正整数；
 *   3. runServe 接线：env 越界在取围栏**之前**拒启（不进 pre-fence、不建库、无 .writer.lock）；
 *   4. runServe 接线：env 合法值生效（启动日志「生命周期限值」行 + 持久围栏 ttlMs）；
 *   5. 正常停机路径不受停机超时影响（stop 期限内返回 → 不触发强退、无超时日志）。
 *
 * 变异口径：去掉 env 范围校验 → 用例 2/3 转红；去掉 runServe 接线 → 用例 3/4 转红。
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_WRITER_LEASE_TTL_MS, defaultFenceRenewIntervalMs, openLedger, readPersistedFence, writerLeasePath } from '@studio-next/store'
import { runServe } from '../../../src/assembly/serve.ts'
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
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

const ENV_KEYS = [WRITER_LEASE_TTL_ENV, SHUTDOWN_TIMEOUT_ENV] as const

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

describe('生命周期限值解析（task-178；docs/quality/writer-fencing.md §7.1/§7.3）', () => {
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

  it('runServe：env 合法值生效——启动日志「生命周期限值」行（来源=env）且持久围栏 ttlMs 与之一致', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    process.env[WRITER_LEASE_TTL_ENV] = '60000'
    writeStopRequest(varDir, { id: 'ttl-env-ok-1', requestedAt: Date.now(), reason: 'env-ttl' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await runServe(configPath, { apiStart: false })
      expect(res.stopReason).toBe('stop-request')
      expect(res.lastError).toBeUndefined()
      const lines = logSpy.mock.calls.map((c) => String(c[0]))
      expect(lines.filter((l) => l.includes('[serve] 生命周期限值'))).toEqual([
        '[serve] 生命周期限值：写者围栏 TTL=60000ms（来源=env；续期周期=20000ms）｜停机总超时=15000ms（来源=default；超时强退 exit=3）',
      ])
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      const inspect = openLedger(dbPath)
      try {
        expect(readPersistedFence(inspect.db)).toMatchObject({ token: 1, ttlMs: 60_000, released: true })
      } finally {
        inspect.close()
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
        forceExit: (code) => {
          exits.push(code)
        },
      })
      expect(res.stopReason).toBe('stop-request')
      expect(res.lastError).toBeUndefined()
      expect(exits).toEqual([])
      const lines = logSpy.mock.calls.map((c) => String(c[0]))
      expect(lines.filter((l) => l.includes('[serve] 生命周期限值'))).toEqual([
        '[serve] 生命周期限值：写者围栏 TTL=120000ms（来源=default；续期周期=40000ms）｜停机总超时=60ms（来源=opts；超时强退 exit=3）',
      ])
      expect(lines.some((l) => l.includes('[serve] 已优雅关闭'))).toBe(true)
      expect(errSpy.mock.calls.map((c) => String(c[0])).some((l) => l.includes('停机超时'))).toBe(false)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
