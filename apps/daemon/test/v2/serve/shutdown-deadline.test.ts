/**
 * shutdown-deadline —— daemon 停机总超时强退（task-178）
 *
 * 依据：docs/quality/writer-fencing.md §7.3（停机总超时；只覆盖 drain 阶段）。
 *
 * 覆盖：
 *   1. withShutdownDeadline 纯件：期限内 settle（resolve/reject/同步抛）原样透传且无残留定时器；
 *   2. stop 不返回 → 超时：打一行「停机超时」日志、强退 exit=3、以 ShutdownTimeoutError 拒绝；
 *      超时后 stop 才返回不再 resolve、不重复强退；缺省强退实现=process.exit(3)（spy 拦截，不杀 worker）；
 *   3. runServe 集成：模拟 runtime.stop 永不返回（vi.mock）+ 预写停机请求 → 超时强退，且**不走**
 *      「已优雅关闭」日志/停机回执 ok=true（不伪造优雅收口）。
 *
 * 变异口径：去掉 withShutdownDeadline 包裹（run.ts 直接 await stop）→ 集成用例挂起到超时转红；
 * 去掉 exit 调用 → 「强退 exit=3」断言转红。
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runServe } from '../../../src/assembly/serve.ts'
import {
  SHUTDOWN_TIMEOUT_EXIT_CODE,
  ShutdownTimeoutError,
  withShutdownDeadline,
} from '../../../src/assembly/serve/lifecycle/shutdown-deadline.ts'
import { STOP_RESULT_FILE, writeStopRequest } from '../../../src/control/stop-channel.ts'

/** runtime.stop 永不返回（模拟在途 drain 挂死：逐个 adapter.kill 悬挂） */
vi.mock('../../../src/assembly/serve/runtime.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/assembly/serve/runtime.ts')>()
  return {
    ...actual,
    buildServeRuntime: (...args: Parameters<typeof actual.buildServeRuntime>) => {
      const runtime = actual.buildServeRuntime(...args)
      return { ...runtime, stop: () => new Promise<void>(() => {}) }
    },
  }
})

const roots: string[] = []

async function makeWorkspace(): Promise<{ varDir: string; configPath: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'sn-shutdown-deadline-'))
  roots.push(root)
  const varDir = path.join(root, 'var')
  await mkdir(varDir, { recursive: true })
  const configPath = path.join(root, 'daemon.yaml')
  await writeFile(
    configPath,
    [
      `db: ${JSON.stringify(path.join(varDir, 'ledger.sqlite'))}`,
      'platform: fake',
      'company: demo',
      `rootDir: ${JSON.stringify(varDir)}`,
      'tickMs: 25',
      '',
    ].join('\n'),
    'utf8',
  )
  return { varDir, configPath }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('withShutdownDeadline：停机总超时包裹（§7.3）', () => {
  it('期限内 settle：resolve/reject/同步抛原样透传，超时定时器清除', async () => {
    const lines: string[] = []
    const exits: number[] = []
    let calls = 0
    const ok = withShutdownDeadline(async () => {
      calls += 1
    }, 60_000, { exit: (c) => exits.push(c), errorLine: (l) => lines.push(l) })
    await expect(ok()).resolves.toBeUndefined()
    expect(calls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)

    const boom = new Error('close failed')
    const failing = withShutdownDeadline(async () => {
      throw boom
    }, 60_000, { exit: (c) => exits.push(c), errorLine: (l) => lines.push(l) })
    await expect(failing()).rejects.toBe(boom)
    expect(vi.getTimerCount()).toBe(0)

    // 「同步抛」= stop() 自身在返回 Promise 前抛错：同样透传且清定时器
    const syncBoom = new Error('sync throw')
    const direct = withShutdownDeadline((): Promise<void> => {
      throw syncBoom
    }, 60_000, { exit: (c) => exits.push(c), errorLine: (l) => lines.push(l) })
    await expect(direct()).rejects.toBe(syncBoom)
    expect(vi.getTimerCount()).toBe(0)
    expect(exits).toEqual([])
    expect(lines).toEqual([])
  })

  it('stop 不返回 → 超时：一行停机超时日志 + 强退 exit=3 + ShutdownTimeoutError 拒绝', async () => {
    const lines: string[] = []
    const exits: number[] = []
    const stop = withShutdownDeadline(() => new Promise<void>(() => {}), 15_000, {
      exit: (c) => exits.push(c),
      errorLine: (l) => lines.push(l),
    })
    const pending = stop()
    const assertion = expect(pending).rejects.toMatchObject({ name: 'ShutdownTimeoutError', exitCode: 3, timeoutMs: 15_000 })
    await vi.advanceTimersByTimeAsync(14_999)
    expect(exits).toEqual([])
    expect(lines).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await assertion
    expect(SHUTDOWN_TIMEOUT_EXIT_CODE).toBe(3)
    expect(exits).toEqual([3])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('[serve] 停机超时（预算=15000ms，实耗=15000ms）')
    expect(lines[0]).toContain('强制退出 exit=3')
    expect(vi.getTimerCount()).toBe(0)
    expect(new ShutdownTimeoutError(15_000, 15_000, 3)).toBeInstanceOf(Error)
  })

  it('超时后 stop 才返回：保持已拒绝，不重复强退/日志；每次调用独立计时', async () => {
    const lines: string[] = []
    const exits: number[] = []
    let release: (() => void) | undefined
    const stop = withShutdownDeadline(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
      1_000,
      { exit: (c) => exits.push(c), errorLine: (l) => lines.push(l) },
    )
    const first = stop()
    const rejection = first.catch((err: unknown) => err)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await rejection).toBeInstanceOf(ShutdownTimeoutError)
    release?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(exits).toEqual([3])
    expect(lines).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    // 第二次调用独立计时：期限内正常 resolve
    let release2: (() => void) | undefined
    const stop2 = withShutdownDeadline(
      () =>
        new Promise<void>((resolve) => {
          release2 = resolve
        }),
      1_000,
      { exit: (c) => exits.push(c), errorLine: (l) => lines.push(l) },
    )
    const second = stop2()
    await vi.advanceTimersByTimeAsync(500)
    release2?.()
    await expect(second).resolves.toBeUndefined()
    expect(exits).toEqual([3])
    expect(lines).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('缺省强退实现=process.exit(3)（spy 拦截记录，不杀 worker）', async () => {
    const recorded: number[] = []
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      recorded.push(Number(code))
    }) as unknown as typeof process.exit)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const stop = withShutdownDeadline(() => new Promise<void>(() => {}), 10)
      const pending = stop()
      const rejection = pending.catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(10)
      expect(await rejection).toBeInstanceOf(ShutdownTimeoutError)
      expect(recorded).toEqual([3])
      expect(errSpy).toHaveBeenCalledTimes(1)
      expect(String(errSpy.mock.calls[0]?.[0])).toContain('[serve] 停机超时（预算=10ms')
    } finally {
      exitSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})

describe('runServe：模拟 stop 不返回 → 超时强退（§7.3 集成）', () => {
  it('预写停机请求 → 进入停机收口后 drain 挂死 → exit=3 强退、以 ShutdownTimeoutError 拒绝，不走「已优雅关闭」/回执', async () => {
    vi.useRealTimers()
    const { varDir, configPath } = await makeWorkspace()
    writeStopRequest(varDir, { id: 'shutdown-timeout-1', requestedAt: Date.now(), reason: 'drain-hang' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exits: number[] = []
    try {
      const pending = runServe(configPath, {
        apiStart: false,
        shutdownTimeoutMs: 60,
        forceExit: (code) => {
          exits.push(code)
        },
      })
      await expect(pending).rejects.toMatchObject({ name: 'ShutdownTimeoutError', exitCode: 3, timeoutMs: 60 })
      expect(exits).toEqual([3])
      const logs = logSpy.mock.calls.map((c) => String(c[0]))
      const errs = errSpy.mock.calls.map((c) => String(c[0]))
      // 进入了停机收口（请求已受理）…
      expect(logs.some((l) => l.includes('[serve] 停机（stop-request'))).toBe(true)
      // …但超时强退：不伪造优雅收口
      expect(logs.some((l) => l.includes('[serve] 已优雅关闭'))).toBe(false)
      const timeoutLines = errs.filter((l) => l.includes('[serve] 停机超时'))
      expect(timeoutLines).toHaveLength(1)
      expect(timeoutLines[0]).toContain('预算=60ms')
      expect(timeoutLines[0]).toContain('强制退出 exit=3')
      // 停机回执不落 ok=true（CLI 不会被告知「已优雅停」）
      expect(existsSync(path.join(varDir, STOP_RESULT_FILE))).toBe(false)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
