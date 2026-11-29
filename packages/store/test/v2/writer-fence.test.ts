/**
 * writer-fence —— 跨进程写者 FenceToken / TTL 续期 / SQLite 事务内代次校验单测（ARCH-01 / P0-07）
 *
 * 依据：
 *   - docs/quality/reviews/2026-11-28/00-overall-review.md §2.1 P0-07；
 *   - docs/sentinel-logs/全面Review拆分-2026-11-28.md §2.3 ARCH-01；
 *   - docs/80 §6.2 TS-PORT-AUTH-04 / §8.5 / §8.6。
 *
 * 覆盖：
 *   1. FenceToken 跨优雅重启与崩溃接管严格单调递增（持久化在 daemon_kv）；
 *   2. TTL 续期推进 expiresAt + 墙钟回拨不倒退；过期后拒续期、拒写入、允许新写者接管；
 *   3. 旧代次写者被拒（含外部 BEGIN 后 token 变化的事务内校验，fail-closed 回滚不覆盖）；
 *   4. 旧代次 close() 不误伤新写者锁与持久围栏；保留键 __writer_fence__ 禁外部直写；
 *   5. 真实双进程（spawn）PRB-14 拒启 + SIGKILL 崩溃安全接管。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  LEDGER_WRITE_METHODS,
  openLedger,
  openLedgerWriter,
  readPersistedFence,
  startWriterFenceHeartbeat,
  WRITER_FENCE_KV_KEY,
  writerFenceOf,
  writerLeasePath,
} from '../../src/index.ts'
import { eventRecord, T0, ulid } from './fixtures.ts'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '../../../..')
const STORE_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'packages/store/src/index.ts')).href

let root = ''

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'studio-next-v2-writer-fence-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

function dbPath(name: string): string {
  return path.join(root, name)
}

interface ClassifiedThrown extends Error {
  category?: string
  subcause?: string
  detail?: string
}

function catchThrown(fn: () => unknown): ClassifiedThrown {
  try {
    fn()
  } catch (err) {
    return err as ClassifiedThrown
  }
  throw new Error('期望抛错，但调用正常返回')
}

function runtimeArgs(script: string): string[] {
  return 'bun' in process.versions ? ['-e', script] : ['--no-warnings', '--input-type=module', '-e', script]
}

async function runChild(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, runtimeArgs(script), { cwd: REPO_ROOT, env: process.env })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (c: string) => {
    stdout += c
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (c: string) => {
    stderr += c
  })
  const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)))
  return { code, stdout, stderr }
}

describe('FenceToken 单调持久与 TTL 续期（ARCH-01）', () => {
  it('优雅重启与崩溃接管后 token 严格单调递增（1 → 2 → 3），永不回退', () => {
    const db = dbPath('monotonic.sqlite')
    let now = 1_700_000_000_000
    const clock = (): number => now
    const alive = new Set<number>([1001, 1002, 1003])
    const isPidAlive = (pid: number): boolean => alive.has(pid)

    // 第 1 代：正常打开、写入、优雅关闭（保留 token 水位）
    const w1 = openLedgerWriter(db, 'daemon-1', { ttlMs: 5_000, clock, pid: 1001, isPidAlive })
    expect(w1.writerFence.currentGrant().token).toBe(1)
    expect(writerFenceOf(w1)).toBe(w1.writerFence)
    w1.kvSet('gen', '1')
    w1.close()

    // 第 2 代：优雅重开 → token=2；随后模拟崩溃（不调 close，pid 死亡）
    now += 100
    const w2 = openLedgerWriter(db, 'daemon-2', { ttlMs: 5_000, clock, pid: 1002, isPidAlive })
    expect(w2.writerFence.currentGrant().token).toBe(2)
    w2.kvSet('gen', '2')
    // 模拟崩溃：直接底层关句柄（或留在原位）+ 进程死亡（不释锁、不置 released）
    w2.db.close()
    alive.delete(1002)

    // 第 3 代：崩溃接管 → token=3
    now += 100
    const w3 = openLedgerWriter(db, 'daemon-3', { ttlMs: 5_000, clock, pid: 1003, isPidAlive })
    try {
      expect(w3.writerFence.currentGrant().token).toBe(3)
      expect(w3.kvGet('gen')).toBe('2')
      const persisted = readPersistedFence(w3.db)
      expect(persisted).toMatchObject({ token: 3, owner: 'daemon-3', pid: 1003, released: false })
    } finally {
      w3.close()
    }
    const inspect = openLedger(db)
    try {
      expect(readPersistedFence(inspect.db)).toMatchObject({ token: 3, released: true })
    } finally {
      inspect.close()
    }
  })

  it('TTL 续期推进 expiresAt 与锁文件；墙钟回拨不使 expiresAt 倒退；过期后拒续期与拒写', () => {
    const db = dbPath('ttl-renew.sqlite')
    const lockPath = writerLeasePath(db)
    let now = 1_700_000_010_000
    const clock = (): number => now
    const w = openLedgerWriter(db, 'daemon-ttl', { ttlMs: 5_000, clock, pid: 2001, isPidAlive: () => true })
    try {
      const g0 = w.writerFence.currentGrant()
      expect(g0.token).toBe(1)
      expect(g0.expiresAt).toBe(1_700_000_015_000)
      expect(g0.renewSeq).toBe(0)

      // 正常续期
      now = 1_700_000_012_000
      const g1 = w.writerFence.renew()
      expect(g1.token).toBe(1)
      expect(g1.renewSeq).toBe(1)
      expect(g1.expiresAt).toBe(1_700_000_017_000)
      const lockJson = JSON.parse(readFileSync(lockPath, 'utf8')) as { expiresAt?: number; fenceToken?: number }
      expect(lockJson).toMatchObject({ expiresAt: 1_700_000_017_000, fenceToken: 1 })

      // 墙钟回拨：expiresAt 单调不倒退
      now = 1_700_000_011_000
      const g2 = w.writerFence.renew()
      expect(g2.renewSeq).toBe(2)
      expect(g2.expiresAt).toBe(1_700_000_017_000)

      // 推进至 TTL 之后（now > expiresAt）：续期与写入全部 fail-closed
      now = 1_700_000_017_001
      expect(catchThrown(() => w.writerFence.renew())).toMatchObject({
        category: 'STALL',
        subcause: 'writer-fence-expired',
      })
      expect(catchThrown(() => w.kvSet('after-expiry', 'nope'))).toMatchObject({
        category: 'STALL',
        subcause: 'writer-fence-expired',
      })
      expect(w.kvGet('after-expiry')).toBeNull()
    } finally {
      w.close()
    }
  })

  it('未过期活写者默认拒绝第二写者；TTL 过期后即使原 pid 仍存活也可安全接管，旧写者全拒', () => {
    const db = dbPath('ttl-takeover.sqlite')
    const lockPath = writerLeasePath(db)
    let now = 1_700_000_020_000
    const clock = (): number => now
    const alive = (): boolean => true // 模拟 A 卡死/网络分区但 OS 进程未退出

    const wA = openLedgerWriter(db, 'daemon-A', { ttlMs: 4_000, clock, pid: 3001, isPidAlive: alive })
    wA.kvSet('slot', 'A-live')

    // TTL 未过期前（t+3999ms）：第二写者 B 被拒
    now += 3_999
    expect(
      catchThrown(() => openLedgerWriter(db, 'daemon-B', { ttlMs: 4_000, clock, pid: 3002, isPidAlive: alive })),
    ).toMatchObject({ category: 'STALL', subcause: 'writer-lease-held' })

    // TTL 过期后（t+4001ms）：B 安全接管并拿到 token=2
    now += 2
    const wB = openLedgerWriter(db, 'daemon-B', { ttlMs: 4_000, clock, pid: 3002, isPidAlive: alive })
    try {
      expect(wB.writerFence.currentGrant().token).toBe(2)
      wB.kvSet('slot', 'B-active')
      wB.appendEvent(eventRecord({ id: ulid(T0, 10), issue: 'FENCE-1' }))

      // 旧代次 A 尝试续期与多类 SQLite 写：全部 fail-closed，零覆盖
      expect(catchThrown(() => wA.writerFence.renew())).toMatchObject({
        category: 'STALL',
        subcause: 'writer-fence-stale',
      })
      expect(catchThrown(() => wA.kvSet('slot', 'A-stale-overwrite'))).toMatchObject({
        category: 'STALL',
        subcause: 'writer-fence-stale',
      })
      expect(catchThrown(() => wA.appendEvent(eventRecord({ id: ulid(T0, 11), issue: 'FENCE-STALE' })))).toMatchObject({
        category: 'STALL',
        subcause: 'writer-fence-stale',
      })
      expect(
        catchThrown(() =>
          wA.upsertJob({
            job_id: 'stale-job',
            company: 'demo',
            dept: 'departments/工程部',
            cron: '0 * * * *',
            role: 'ENG',
            level: 2,
            model_tier: 'low',
            next_run_at: now,
          }),
        ),
      ).toMatchObject({ category: 'STALL', subcause: 'writer-fence-stale' })

      // 验证 A 未留下任何写入副作用
      expect(wB.kvGet('slot')).toBe('B-active')
      expect(wB.queryEvents().map((e) => e.issue)).toEqual(['FENCE-1'])
      expect(wB.getJob('stale-job')).toBeUndefined()

      // 旧代次 A 调用 close() 不得误删 B 的锁文件，也不得改写 B 的持久围栏
      wA.close()
      expect(existsSync(lockPath)).toBe(true)
      expect(readPersistedFence(wB.db)).toMatchObject({ token: 2, owner: 'daemon-B', released: false })
      wB.kvSet('after-a-close', 'still-ok')
      expect(wB.kvGet('after-a-close')).toBe('still-ok')
    } finally {
      wB.close()
    }
    expect(existsSync(lockPath)).toBe(false)
  })
})

describe('SQLite 事务内代次校验（BEGIN 后 token 变化 fail-closed）', () => {
  it('外部 BEGIN DEFERRED（无先读与有先读两种场景）后被新写者换代，旧写者写入必须拒绝并回滚', () => {
    const db = dbPath('begin-stale.sqlite')
    let now = 1_700_000_030_000
    const clock = (): number => now
    const alive = (): boolean => true

    // 场景 1：A 开启 BEGIN（未先读），期间 TTL 过期且 B 接管换代到 token=2
    const wA1 = openLedgerWriter(db, 'daemon-A1', { ttlMs: 2_000, clock, pid: 4001, isPidAlive: alive })
    wA1.kvSet('key', 'v1')
    wA1.db.exec('BEGIN')
    now += 3_000
    const wB1 = openLedgerWriter(db, 'daemon-B1', { ttlMs: 5_000, clock, pid: 4002, isPidAlive: alive })
    wB1.kvSet('key', 'v2-from-B1')

    const err1 = catchThrown(() => wA1.kvSet('key', 'stale-v1'))
    expect(err1).toMatchObject({ category: 'STALL', subcause: 'writer-fence-stale' })
    wA1.db.exec('ROLLBACK')
    expect(wB1.kvGet('key')).toBe('v2-from-B1')
    wA1.close()

    // 场景 2：B1 开启 BEGIN 并先读（钉住旧 WAL 读快照），期间 TTL 过期且 C 接管换代到 token=3
    wB1.db.exec('BEGIN')
    expect(wB1.kvGet('key')).toBe('v2-from-B1')
    now += 6_000
    const wC = openLedgerWriter(db, 'daemon-C', { ttlMs: 5_000, clock, pid: 4003, isPidAlive: alive })
    try {
      wC.kvSet('key', 'v3-from-C')
      // B1 在已钉住旧快照的事务内尝试通过 runFencedTransaction 写入 → 强制写锁升级检测并拒写
      const err2 = catchThrown(() =>
        wB1.runFencedTransaction((txDb) => {
          txDb.prepare('UPDATE daemon_kv SET value = ? WHERE key = ?').run('stale-v2', 'key')
        }, 'test-deferred-snapshot'),
      )
      expect(err2).toMatchObject({ category: 'STALL', subcause: 'writer-fence-stale' })
      wB1.db.exec('ROLLBACK')
      expect(wC.kvGet('key')).toBe('v3-from-C')
    } finally {
      wB1.close()
      wC.close()
    }
  })

  it('禁止外部经 kvSet 直接覆写 __writer_fence__ 保留键；嵌套事务写面（syncCompany/replaceTodoQueue）正常协同', () => {
    const db = dbPath('reserved-and-nested.sqlite')
    const w = openLedgerWriter(db, 'daemon-nested', { ttlMs: 10_000 })
    try {
      expect(catchThrown(() => w.kvSet(WRITER_FENCE_KV_KEY, '{"token":999}'))).toMatchObject({
        category: 'CONFIG_INVALID',
        subcause: 'writer-fence-reserved-key',
      })
      // 验证内部自带 runAtomic 的写面在 runFencedTransaction 内嵌套正常提交
      const synced = w.syncCompany({
        slug: 'demo',
        name: 'Demo',
        level: 1,
        charter: '# Demo',
        platform: { platform: 'localfile' },
        people: [{ id: 'P1', name: 'Alice', login: 'alice', level: 2, dept: 'departments/工程部' }],
        departments: [{ path: 'departments/工程部', name: '工程部', level: 1, leader: 'P1', parent: null, functions: ['dev'], lanes: ['core'], relations: [] }],
        jobs: [],
      })
      expect(synced).toEqual({ people: 1, departments: 1 })
      expect(
        w.replaceTodoQueue('demo', [
          {
            company: 'demo',
            ticket: 'T-1',
            person: 'P1',
            priority: 1,
            pinned: 0,
            boost_tier: 0,
            first_seen_at: T0,
            ready_state: 'ready',
            updated_at: T0,
          },
        ]),
      ).toBe(1)
      expect(LEDGER_WRITE_METHODS.has('appendEvent')).toBe(true)
      expect(LEDGER_WRITE_METHODS.has('kvSet')).toBe(true)
      expect(LEDGER_WRITE_METHODS.has('syncCompany')).toBe(true)
      expect(LEDGER_WRITE_METHODS.has('endWorkRecord')).toBe(true)
    } finally {
      w.close()
    }
  })
})

describe('PRB-14 真实双进程：持锁拒启 + SIGKILL 崩溃安全接管与 token 递增', () => {
  it('子进程 A 持 token=1 → 子进程 B 拒启 → SIGKILL A → 子进程 C 接管拿 token=2', async () => {
    const db = dbPath('real-two-proc-crash.sqlite')
    const holderScript = `
(async () => {
  const { openLedgerWriter } = await import(${JSON.stringify(STORE_INDEX_URL)})
  const ledger = openLedgerWriter(${JSON.stringify(db)}, 'proc-A', { ttlMs: 30000 })
  ledger.kvSet('owner', 'proc-A')
  console.log(JSON.stringify({ ready: true, pid: process.pid, fenceToken: ledger.writerFence.currentGrant().token }))
  setInterval(() => {}, 1000)
})().catch((e) => { console.error(e); process.exit(1) })
`
    const procA = spawn(process.execPath, runtimeArgs(holderScript), { cwd: REPO_ROOT, env: process.env })
    try {
      const readyLine = await new Promise<string>((resolve, reject) => {
        let buf = ''
        const timer = setTimeout(() => reject(new Error('proc-A 就绪超时')), 15_000)
        procA.stdout?.setEncoding('utf8')
        procA.stdout?.on('data', (c: string) => {
          buf += c
          const nl = buf.indexOf('\n')
          if (nl >= 0) {
            clearTimeout(timer)
            resolve(buf.slice(0, nl))
          }
        })
      })
      const ready = JSON.parse(readyLine) as { ready: boolean; pid: number; fenceToken: number }
      expect(ready).toMatchObject({ ready: true, fenceToken: 1 })

      // 子进程 B 尝试打开 → 被拒（STALL/writer-lease-held）
      const resB = await runChild(`
(async () => {
  const { openLedgerWriter } = await import(${JSON.stringify(STORE_INDEX_URL)})
  try {
    const l = openLedgerWriter(${JSON.stringify(db)}, 'proc-B')
    l.close()
    console.log(JSON.stringify({ ok: true }))
  } catch (err) {
    console.log(JSON.stringify({ ok: false, category: err.category, subcause: err.subcause }))
  }
})()
`)
      expect(resB.code).toBe(0)
      expect(JSON.parse(resB.stdout.trim())).toEqual({
        ok: false,
        category: 'STALL',
        subcause: 'writer-lease-held',
      })

      // SIGKILL 杀掉 A（真崩溃，不调 close）
      const exited = new Promise<void>((resolve) => procA.once('exit', () => resolve()))
      procA.kill('SIGKILL')
      await exited

      // 子进程 C 崩溃接管 → token=2 且原数据完好
      const resC = await runChild(`
(async () => {
  const { openLedgerWriter } = await import(${JSON.stringify(STORE_INDEX_URL)})
  const l = openLedgerWriter(${JSON.stringify(db)}, 'proc-C', { ttlMs: 30000 })
  const fenceToken = l.writerFence.currentGrant().token
  const prev = l.kvGet('owner')
  l.kvSet('owner', 'proc-C')
  l.close()
  console.log(JSON.stringify({ ok: true, fenceToken, prev }))
})()
`)
      expect(resC.code).toBe(0)
      expect(JSON.parse(resC.stdout.trim())).toEqual({ ok: true, fenceToken: 2, prev: 'proc-A' })
    } finally {
      if (procA.exitCode === null && procA.signalCode === null) procA.kill('SIGKILL')
    }
  })
})

describe('启动期长初始化保护与后台续期心跳（task-174 P0）', () => {
  it('openLedgerWriter：开库阶段耗时 > 2×TTL 时锁文件不提前过期，认领后以完成时刻起算 expiresAt', () => {
    const db = dbPath('slow-open-ledger.sqlite')
    const lockPath = writerLeasePath(db)
    let now = 1_700_001_000_000
    let calls = 0
    // 第 1 次 clock() 在 acquireWriterLease，第 2 次在 openLedger 完成后的 claimWriterFence
    const clock = (): number => {
      calls += 1
      if (calls === 2) now += 12_000 // 模拟 openLedger（大库迁移/events_chain 全量校验）耗时 2.4×TTL
      return now
    }
    const w = openLedgerWriter(db, 'daemon-slow-open', { ttlMs: 5_000, clock, pid: 7001, isPidAlive: () => true })
    try {
      const grant = w.writerFence.currentGrant()
      expect(grant.token).toBe(1)
      expect(grant.acquiredAt).toBe(1_700_001_012_000)
      expect(grant.expiresAt).toBe(1_700_001_017_000)
      const lockJson = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        ttlMs?: number
        expiresAt?: number
        fenceToken?: number
      }
      expect(lockJson).toMatchObject({ ttlMs: 5_000, expiresAt: 1_700_001_017_000, fenceToken: 1 })
      // 随后在有效窗口内正常写入与续期
      now += 2_000
      w.kvSet('slow-open', 'ok')
      const renewed = w.writerFence.renew()
      expect(renewed.renewSeq).toBe(1)
      expect(renewed.expiresAt).toBe(1_700_001_019_000)
    } finally {
      w.close()
    }
  })

  it('startWriterFenceHeartbeat：异步等待 > 2×TTL 期间持续续期不自杀，外部接管立即 fail-closed 回调', async () => {
    const db = dbPath('heartbeat-slow-init.sqlite')
    const wA = openLedgerWriter(db, 'daemon-hb-A', { ttlMs: 180 })
    const errors: unknown[] = []
    let renewedCount = 0
    const hb = startWriterFenceHeartbeat(wA.writerFence, {
      onRenewed: () => {
        renewedCount += 1
      },
      onError: (err) => {
        errors.push(err)
      },
    })
    try {
      // 模拟异步初始化耗时 2.5×TTL（450ms > 180ms）
      await new Promise((resolve) => setTimeout(resolve, 450))
      expect(errors).toEqual([])
      expect(hb.isStopped()).toBe(false)
      expect(renewedCount).toBeGreaterThanOrEqual(3)
      expect(wA.writerFence.currentGrant().renewSeq).toBeGreaterThanOrEqual(3)
      wA.kvSet('after-slow-init', 'alive')
      expect(wA.kvGet('after-slow-init')).toBe('alive')

      // 模拟外部强行换代（例如 B 在过期/分区后接管拿 token=2）→ A 心跳立即 fail-closed 停表并回调
      const fakeFutureNow = wA.writerFence.currentGrant().expiresAt + 1_000
      const wB = openLedgerWriter(db, 'daemon-hb-B', {
        ttlMs: 10_000,
        clock: () => fakeFutureNow,
        pid: 8002,
        isPidAlive: () => true,
      })
      try {
        expect(wB.writerFence.currentGrant().token).toBe(2)
        await new Promise((resolve) => setTimeout(resolve, 160))
        expect(hb.isStopped()).toBe(true)
        expect(errors.length).toBe(1)
        expect(errors[0]).toMatchObject({ category: 'STALL', subcause: 'writer-fence-stale' })
      } finally {
        wB.close()
      }
    } finally {
      hb.stop()
      wA.close()
    }
  })
})
