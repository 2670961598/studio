/**
 * writer-fence-boot —— daemon 启动期慢初始化（>TTL）与 fail-closed 回归测试（task-174 P0）
 *
 * 依据：
 *   - docs/sentinel-logs/部署事故-ARCH01-writerfence启动TTL-2026-11-29.md（23:45 启动 TTL 竞态事故）；
 *   - docs/quality/writer-fencing.md（启动时序保护与后台续期心跳）。
 *
 * 覆盖：
 *   1. pre-fence 慢启动（>2×TTL）：非台账初始化在 openLedgerWriter 前执行，daemon 不得自杀；
 *   2. post-fence 慢启动（>2×TTL）：取得围栏后异步等待 >2×TTL，后台心跳持续续期（renewSeq >= 2），
 *      daemon 正常入拍并优雅收口（去掉启动心跳保护 → 立即触发 STALL/writer-fence-expired 转红）；
 *   3. 启动期外部强行接管（fail-closed）：心跳立即检测 STALL/writer-fence-stale 并以 error 停机；
 *   4. 双进程互斥拒启与信号监听器零泄漏：已有活写者持锁时 runServe 立即 STALL/writer-lease-held 拒启。
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { openLedger, openLedgerWriter, readPersistedFence, writerLeasePath } from '@studio-next/store'
import { runServe } from '../../../src/assembly/serve.ts'
import { writeStopRequest } from '../../../src/control/stop-channel.ts'

const roots: string[] = []

async function makeWorkspace(): Promise<{ root: string; varDir: string; dbPath: string; configPath: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'sn-fence-boot-'))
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
  return { root, varDir, dbPath, configPath }
}

afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('daemon 启动期 writer-fence TTL 竞态修复（task-174 P0）', () => {
  it('pre-fence 慢初始化耗时 > 2×TTL：延后取围栏不提前过期，daemon 正常入拍与优雅收口', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    writeStopRequest(varDir, { id: 'boot-pre-fence-1', requestedAt: Date.now(), reason: 'slow-pre-fence' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let lockPresentDuringPreFence = false
    try {
      const res = await runServe(configPath, {
        apiStart: false,
        writerLeaseTtlMs: 240,
        onBootPhase: async (phase) => {
          if (phase === 'pre-fence') {
            lockPresentDuringPreFence = existsSync(writerLeasePath(dbPath))
            await new Promise((resolve) => setTimeout(resolve, 560)) // > 2×TTL
          }
        },
      })
      expect(lockPresentDuringPreFence).toBe(false)
      expect(res.stopReason).toBe('stop-request')
      expect(res.ticks).toBeGreaterThanOrEqual(1)
      expect(res.lastError).toBeUndefined()
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      const inspect = openLedger(dbPath)
      try {
        expect(readPersistedFence(inspect.db)).toMatchObject({ token: 1, released: true })
      } finally {
        inspect.close()
      }
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('post-fence 慢初始化耗时 > 2×TTL：后台心跳持续续期（renewSeq >= 2），不触发 writer-fence-expired 自杀', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    writeStopRequest(varDir, { id: 'boot-post-fence-1', requestedAt: Date.now(), reason: 'slow-post-fence' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await runServe(configPath, {
        apiStart: false,
        writerLeaseTtlMs: 240,
        onBootPhase: async (phase) => {
          if (phase === 'post-fence') {
            await new Promise((resolve) => setTimeout(resolve, 600)) // 2.5×TTL，触发多次心跳续期
          }
        },
      })
      expect(res.stopReason).toBe('stop-request')
      expect(res.ticks).toBeGreaterThanOrEqual(1)
      expect(res.lastError).toBeUndefined()
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      const inspect = openLedger(dbPath)
      try {
        const persisted = readPersistedFence(inspect.db)
        expect(persisted).toMatchObject({ token: 1, released: true })
        expect(persisted!.renewSeq).toBeGreaterThanOrEqual(3)
      } finally {
        inspect.close()
      }
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('启动期仍保持 fail-closed：活写者持锁立即拒启；启动中若被新写者接管则心跳停机不继续写入', async () => {
    const { dbPath, configPath } = await makeWorkspace()
    const sigintBefore = process.listenerCount('SIGINT')
    const sigtermBefore = process.listenerCount('SIGTERM')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 1. 活写者已持锁 → runServe 立即 STALL/writer-lease-held 拒启，不泄漏信号监听器
      const holder = openLedgerWriter(dbPath, 'other-daemon', { ttlMs: 30_000 })
      try {
        await expect(runServe(configPath, { apiStart: false, writerLeaseTtlMs: 240 })).rejects.toThrow(
          /STALL\/writer-lease-held/,
        )
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
      } finally {
        holder.close()
      }

      // 2. 启动进入 post-fence 阶段时被外部接管（token 递增）→ 心跳立即 fail-closed 以 error 退出（0 拍写入）
      let usurper: ReturnType<typeof openLedgerWriter> | undefined
      try {
        const res = await runServe(configPath, {
          apiStart: false,
          writerLeaseTtlMs: 240,
          onBootPhase: async (phase) => {
            if (phase === 'post-fence') {
              const inspect = openLedger(dbPath)
              const current = readPersistedFence(inspect.db)!
              inspect.close()
              usurper = openLedgerWriter(dbPath, 'usurper-daemon', {
                ttlMs: 30_000,
                clock: () => current.expiresAt + 1_000,
                pid: 99_999,
                isPidAlive: () => true,
              })
              // 等待至少一个心跳周期（80ms）让心跳检测到 STALL/writer-fence-stale
              await new Promise((resolve) => setTimeout(resolve, 220))
            }
          },
        })
        expect(res.stopReason).toBe('error')
        expect(res.ticks).toBe(0)
        expect(res.lastError).toContain('STALL/writer-fence-stale')
        expect(existsSync(writerLeasePath(dbPath))).toBe(true) // 旧写者关闭不得误删新写者锁
      } finally {
        usurper?.close()
      }
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
