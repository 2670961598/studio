/**
 * writer-fence-boot —— daemon 启动期慢初始化（>TTL）与 fail-closed 回归测试（task-174 P0）
 *
 * 依据：
 *   - docs/sentinel-logs/部署事故-ARCH01-writerfence启动TTL-2026-11-29.md（23:45 启动 TTL 竞态事故）；
 *   - docs/quality/writer-fencing.md（启动时序保护与后台续期心跳 §2.1）。
 *
 * 覆盖：
 *   1. pre-fence 慢启动（>2×TTL）：非台账初始化在 openLedgerWriter 前执行，daemon 不得自杀；
 *   2. post-fence 慢启动（>2×TTL）：取得围栏后异步等待 2.5×TTL，后台心跳持续续期（renewSeq >= 3），
 *      daemon 正常入拍并优雅收口（去掉启动心跳保护 → 立即触发 STALL/writer-fence-expired 转红）；
 *   3. 启动期外部强行接管（fail-closed）：心跳立即检测 STALL/writer-fence-stale 并以 error 停机；
 *   4. 双进程互斥拒启与信号监听器零泄漏：已有活写者持锁时 runServe 立即 STALL/writer-lease-held 拒启。
 *
 * 负载敏感修复（task-185 P2）：取围栏后「takeover → runtime 装配 → post-fence 首次让出」是一段**同步**启动段，
 *   心跳 setInterval 在其中无法触发（首个到期点被整段推迟）；段内还有围栏保护写入（op=kvSet）。旧用例 TTL=240ms
 *   与该段同量级：8 路并发重载实测该段 170–1_200ms+ → 解卡即 `STALL/writer-fence-expired`（间歇红，
 *   A/B HEAD 37/40 红）。修法＝把 TTL 拉到 ≥2×实测最坏启动段，各等待量按 TTL 倍数派生，覆盖语义逐字不变
 *   （启动期保护/心跳续期/过期与接管 fail-closed）；生产缺省 TTL 120s（§7.1），小 TTL 本就不是被测行为。
 *   第二处同类竞态：runServe 返回时兜底 worker 是异步收口（postMessage stop + unref），其独立连接可能仍在；
 *   用读写 openLedger 回看要跑 `PRAGMA journal_mode = WAL`（此时 busy_timeout 尚未生效）→ 重载下
 *   `database is locked`（TTL 修后 8 路实测 4/40）。回看改走 D12 只读打开（不设 journal_mode、不迁移）。
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { openLedgerReadonly, openLedgerWriter, readPersistedFence, writerLeasePath } from '@studio-next/store'
import { runServe } from '../../../src/assembly/serve.ts'
import { writeStopRequest } from '../../../src/control/stop-channel.ts'

/** 用例 TTL（ms）：≥2× 8 路并发重载下实测最坏同步启动段（约 1.2s）；原 240ms 与该段同量级即间歇红 */
const TTL_MS = 3_000
/** 心跳周期（ms）＝ max(25, floor(TTL/3))，与 store fencing/heartbeat.ts 同式；只用于派生等待量，不参与断言 */
const HEARTBEAT_MS = Math.max(25, Math.floor(TTL_MS / 3))
/** pre-fence 慢初始化时长：> 2×TTL */
const PRE_FENCE_WAIT_MS = 2 * TTL_MS + 100
/** post-fence 异步等待时长：2.5×TTL，触发多次心跳续期 */
const POST_FENCE_WAIT_MS = (TTL_MS * 5) / 2
/** 接管检测等待：≥ 2 个心跳周期，让心跳稳定命中 STALL/writer-fence-stale */
const TAKEOVER_DETECT_WAIT_MS = 2 * HEARTBEAT_MS

const roots: string[] = []

/** 只读回看持久化围栏（D12 只读打开）：不设 journal_mode、不迁移，不与仍在收口的兜底 worker 连接抢锁 */
function readFenceReadonly(dbPath: string): ReturnType<typeof readPersistedFence> {
  const opened = openLedgerReadonly(dbPath)
  if (opened.kind !== 'ok') throw new Error(`只读回看台账失败：${opened.error.category}/${opened.error.subcause}：${opened.error.detail ?? ''}`)
  try {
    return readPersistedFence(opened.value.db)
  } finally {
    opened.value.close()
  }
}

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
        writerLeaseTtlMs: TTL_MS,
        onBootPhase: async (phase) => {
          if (phase === 'pre-fence') {
            lockPresentDuringPreFence = existsSync(writerLeasePath(dbPath))
            await new Promise((resolve) => setTimeout(resolve, PRE_FENCE_WAIT_MS)) // > 2×TTL
          }
        },
      })
      expect(lockPresentDuringPreFence).toBe(false)
      expect(res.stopReason).toBe('stop-request')
      expect(res.ticks).toBeGreaterThanOrEqual(1)
      expect(res.lastError).toBeUndefined()
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      expect(readFenceReadonly(dbPath)).toMatchObject({ token: 1, released: true })
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it('post-fence 慢初始化耗时 > 2×TTL：后台心跳持续续期（renewSeq >= 3），不触发 writer-fence-expired 自杀', async () => {
    const { varDir, dbPath, configPath } = await makeWorkspace()
    writeStopRequest(varDir, { id: 'boot-post-fence-1', requestedAt: Date.now(), reason: 'slow-post-fence' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await runServe(configPath, {
        apiStart: false,
        writerLeaseTtlMs: TTL_MS,
        onBootPhase: async (phase) => {
          if (phase === 'post-fence') {
            await new Promise((resolve) => setTimeout(resolve, POST_FENCE_WAIT_MS)) // 2.5×TTL，触发多次心跳续期
          }
        },
      })
      expect(res.stopReason).toBe('stop-request')
      expect(res.ticks).toBeGreaterThanOrEqual(1)
      expect(res.lastError).toBeUndefined()
      expect(existsSync(writerLeasePath(dbPath))).toBe(false)
      const persisted = readFenceReadonly(dbPath)
      expect(persisted).toMatchObject({ token: 1, released: true })
      expect(persisted!.renewSeq).toBeGreaterThanOrEqual(3)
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
        await expect(runServe(configPath, { apiStart: false, writerLeaseTtlMs: TTL_MS })).rejects.toThrow(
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
          writerLeaseTtlMs: TTL_MS,
          onBootPhase: async (phase) => {
            if (phase === 'post-fence') {
              const current = readFenceReadonly(dbPath)!
              usurper = openLedgerWriter(dbPath, 'usurper-daemon', {
                ttlMs: 30_000,
                clock: () => current.expiresAt + 1_000,
                pid: 99_999,
                isPidAlive: () => true,
              })
              // 等待 ≥ 2 个心跳周期让心跳检测到 STALL/writer-fence-stale（周期 = floor(TTL/3)）
              await new Promise((resolve) => setTimeout(resolve, TAKEOVER_DETECT_WAIT_MS))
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
