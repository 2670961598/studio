/**
 * ledger/backup-worker —— VACUUM INTO 快照的 worker_threads 执行面（task-190）
 *
 * 依据：docs/quality/event-loop-stall-bound.md §9.2（方案）/ §9.5（测试与变异口径）/ §9.6（探针实测）；
 *       docs/17-§3（ticket_mirror=可重建投影）。
 *
 * 覆盖（定向红→绿；真实线程/真实时钟，无 skip）：
 *   ① 505–618MiB 真库：备份期间主线程 50ms 采样器最大漂移 ≤500ms（§2 硬界），期间写者每 10ms 模拟拍
 *      （写＋读）不阻塞；在飞期间只有 .tmp；**目标首见即完整**（首见样本=头内页数×页大小==字节数；在飞期间
 *      未撞见不判负——断言不依赖 tick 相位，结算后再核头）；**目标与在飞 .tmp 同 inode**（rename 的确定性凭据：
 *      tmp→copy＋unlink 变异换 inode，不靠撞见 copy 短窗口——task-192）；产物字节数落在区间；快照含 WAL 已提交内容；
 *   ② 超时（如实口径）：到点即清 `.tmp`＋`.tmp-journal`、定格 timeout；拒绝**在 worker 真正退出后**才回传——
 *      退出前写者 `wal_checkpoint(TRUNCATE)`（`busy_timeout=0`，不等锁）busy=1（僵尸读事务持续到 VACUUM 自然完成），
 *      退出后 busy=0、WAL 归零、无残留；不依赖 5s 阻塞等待；
 *   ③ 中止信号：与超时同款（store/backup:aborted）、无残留；
 *   ④ 失败回退：源库缺失 → 拒 store/backup:worker-failed、目标不出现、无残留；目标已存在 →
 *      CONFIG_INVALID/store/backup:exists（既有分类不变）；非法 timeoutMs → bad-timeout；
 *   ⑤ 小库：分段耗时（vacuumMs/integrityMs/totalMs）如实回传；残留清扫只认前缀＋`.tmp`/`.tmp-journal` 后缀。
 */
import { closeSync, existsSync, mkdtempSync, openSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  LedgerBackupWorkerError,
  MIRROR_GC_BACKUP_PREFIX,
  backupLedgerInWorker,
  openLedger,
  sweepBackupTempFiles,
  type Ledger,
} from '../../../src/index.ts'

const MIB = 1024 * 1024
/** 实录区间（§8.6：505–618MB）：填充 510×1MiB + 台账本底 ≈ 511MiB */
const PAD_ROWS = 510
/** §2 硬界 */
const LOOP_LAG_BOUND_MS = 500

interface BigFixture {
  readonly root: string
  readonly dir: string
  readonly ledger: Ledger
  readonly dbPath: string
}

let root = ''
let big: Promise<BigFixture> | undefined

afterAll(async () => {
  if (big !== undefined) {
    const fixture = await big.catch(() => undefined)
    fixture?.ledger.close()
  }
  if (root !== '') rmSync(root, { recursive: true, force: true })
})

/** 惰性建 ~511MiB 真库（一次构建、全文件共享；构建本身属测试前置，不计入被测窗口） */
function bigFixture(): Promise<BigFixture> {
  if (big === undefined) {
    big = (async () => {
      root = await mkdtemp(path.join(tmpdir(), 'studio-next-v2-backup-worker-'))
      const dir = path.join(root, 'backups', 'mirror-gc')
      const dbPath = path.join(root, 'ledger-big.sqlite')
      const ledger = openLedger(dbPath)
      ledger.db.exec('CREATE TABLE _pad190 (id INTEGER PRIMARY KEY, blob BLOB NOT NULL)')
      const blob = Buffer.alloc(MIB, 7)
      ledger.db.exec('BEGIN')
      const insert = ledger.db.prepare('INSERT INTO _pad190 (id, blob) VALUES (?, ?)')
      for (let id = 1; id <= PAD_ROWS; id += 1) insert.run(id, blob)
      ledger.db.exec('COMMIT')
      ledger.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      return { root, dir, ledger, dbPath }
    })()
  }
  return big
}

function outPathOf(fixture: BigFixture, label: string): string {
  return path.join(fixture.dir, `${MIRROR_GC_BACKUP_PREFIX}${label}.sqlite`)
}

function listDir(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

/** 备份临时产物残留（`.tmp` 本体或其回滚日志 `.tmp-journal`） */
function tempResidue(dir: string): string[] {
  return listDir(dir).filter((name) => name.endsWith('.tmp') || name.endsWith('.tmp-journal'))
}

/**
 * 目标首见的完整性口径（只读头 100 字节，主线程零负担）：字节数 == 头内页数×页大小，且变更计数与
 * version-valid-for 一致（头内页数有效的前提）。rename 原子落位 ⇒ 首见即完整；直写目标会先小后大／头不全。
 */
function headConsistency(file: string): { size: number; expected: number; valid: boolean } {
  const head = Buffer.alloc(100)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, head, 0, 100, 0)
  } finally {
    closeSync(fd)
  }
  const pageSize = head.readUInt16BE(16) === 1 ? 65_536 : head.readUInt16BE(16)
  // 头偏移 28（4 字节大端）=库页数；偏移 24 变更计数==偏移 92 version-valid-for 时该页数才有效
  const pageCount = head.readUInt32BE(28)
  const valid = head.readUInt32BE(24) === head.readUInt32BE(92) && pageCount > 0
  return { size: statSync(file).size, expected: pageSize * pageCount, valid }
}

/** 50ms 采样器：返回 stop()=最大漂移 ms */
function startLagSampler(): { stop: () => number } {
  let max = 0
  let prev = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    max = Math.max(max, now - prev - 50)
    prev = now
  }, 50)
  return { stop: () => (clearInterval(timer), Math.round(max)) }
}

function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  )
}

describe('backupLedgerInWorker（worker 线程 VACUUM INTO 快照）', () => {
  it('① 505–618MiB 库：备份期间主线程漂移 ≤500ms、写者不阻塞；在飞只有 .tmp、结算后仅剩目标', async () => {
    const fixture = await bigFixture()
    const final = outPathOf(fixture, 'big-drift')
    const sizeBefore = statSync(fixture.dbPath).size
    expect(sizeBefore).toBeGreaterThanOrEqual(505 * MIB)

    // 备份前写一行且不 checkpoint：证明只读连接的快照含 WAL 已提交内容
    fixture.ledger.kvSet('sn190.walProbe', 'committed-before-backup')

    const sampler = startLagSampler()
    let ticks = 0
    // 目标首见样本：撞见即记（只读头）；未撞见=undefined（不依赖 10ms tick 恰在 rename 后触发）
    let firstSight: { size: number; expected: number; valid: boolean } | undefined
    let sawTmpDuringFlight = false
    // 原子落位的确定性凭据（task-192）：在飞期间见到的 .tmp 的 inode——rename 落位后目标与它同 inode
    //（tmp→copy＋unlink 的变异会换 inode；不靠 tick 撞见 copy 的短窗口）。.tmp 在整个 VACUUM 期间都在，必被采到
    let tmpInoDuringFlight: bigint | undefined
    const ticker = setInterval(() => {
      fixture.ledger.kvSet('sn190.tick', String(ticks))
      fixture.ledger.kvGet('sn190.tick')
      ticks += 1
      // 原子落位的可观测口径：目标第一次被看到时就必须是完整文件（rename 原子；直写目标会先小后大）
      if (firstSight === undefined && existsSync(final)) firstSight = headConsistency(final)
      const tmp = listDir(fixture.dir).find((name) => name.endsWith('.tmp'))
      if (tmp !== undefined) {
        sawTmpDuringFlight = true
        if (tmpInoDuringFlight === undefined) {
          try {
            tmpInoDuringFlight = statSync(path.join(fixture.dir, tmp), { bigint: true }).ino
          } catch {
            // rename 恰在 list 与 stat 之间：后续 tick 再取
          }
        }
      }
    }, 10)

    const startedAt = performance.now()
    let result: Awaited<ReturnType<typeof backupLedgerInWorker>> | undefined
    let failure: unknown
    try {
      result = await backupLedgerInWorker({ dbPath: fixture.dbPath, outPath: final })
    } catch (err) {
      failure = err
    }
    const elapsed = performance.now() - startedAt
    clearInterval(ticker)
    const maxDrift = sampler.stop()
    if (failure !== undefined) throw failure
    if (result === undefined) throw new Error('备份未返回结果')

    // 判据：主线程不随库体积停顿（同步路径同库实测 ≈9s 整段阻塞）
    console.log(
      `[sn190] bytes=${String(result.bytes)} vacuumMs=${String(result.vacuumMs)} integrityMs=${String(result.integrityMs)} totalMs=${String(result.totalMs)} elapsedMs=${String(Math.round(elapsed))} 主线程最大漂移=${String(maxDrift)}ms ticks=${String(ticks)}`,
    )
    expect(maxDrift).toBeLessThanOrEqual(LOOP_LAG_BOUND_MS)
    expect(elapsed).toBeGreaterThan(500) // 备份确实跨多个采样周期在飞
    expect(ticks).toBeGreaterThan(50) // 写者在备份期间持续推进

    // 原子落位：在飞期间只有 .tmp；目标在飞期间被撞见 ⇒ 首见即完整（字节数==头内页数×页大小）；
    // 结算后（无论是否撞见）：目录仅剩目标、产物头与字节数再核一次、目标与在飞 .tmp 同 inode（rename 的确定性凭据）——
    // 断言不依赖 tick 相位
    expect(sawTmpDuringFlight).toBe(true)
    if (firstSight !== undefined) {
      expect(firstSight.valid).toBe(true)
      expect(firstSight.size).toBe(firstSight.expected)
      expect(firstSight.size).toBe(result.bytes)
    }
    expect(existsSync(final)).toBe(true)
    expect(tempResidue(fixture.dir)).toEqual([])
    expect(listDir(fixture.dir)).toEqual([path.basename(final)])
    const settledHead = headConsistency(final)
    expect(settledHead.valid).toBe(true)
    expect(settledHead.size).toBe(settledHead.expected)
    expect(tmpInoDuringFlight).toBeDefined()
    expect(statSync(final, { bigint: true }).ino).toBe(tmpInoDuringFlight)

    // 产物：字节数落在实录区间，且与回传一致
    expect(result.bytes).toBeGreaterThanOrEqual(505 * MIB)
    expect(result.bytes).toBeLessThanOrEqual(618 * MIB)
    expect(statSync(final).size).toBe(result.bytes)
    expect(result.path).toBe(final)
    expect(result.vacuumMs).toBeGreaterThan(0)
    expect(result.integrityMs).toBeGreaterThan(0)
    expect(result.totalMs).toBeGreaterThanOrEqual(result.vacuumMs + result.integrityMs)

    // 快照内容：填充行数 + WAL 已提交行；源库未被改动（行数/键原样）
    const { DatabaseSync } = await import('node:sqlite')
    const snapshot = new DatabaseSync(final, { readOnly: true })
    try {
      expect((snapshot.prepare('SELECT count(*) AS n FROM _pad190').get() as { n: number }).n).toBe(PAD_ROWS)
      const probe = snapshot
        .prepare('SELECT value FROM daemon_kv WHERE key = ?')
        .get('sn190.walProbe') as { value: string } | undefined
      expect(probe?.value).toBe('committed-before-backup')
    } finally {
      snapshot.close()
    }
    expect(fixture.ledger.kvGet('sn190.walProbe')).toBe('committed-before-backup')
  })

  it('② 总超时如实：到点即清 .tmp/.tmp-journal、定格 timeout；拒绝在 worker 真正退出后才回传（退出前 busy=1、退出后 busy=0）', async () => {
    const fixture = await bigFixture()
    const final = outPathOf(fixture, 'big-timeout')
    const writer = fixture.ledger.db
    // 探针用 busy_timeout=0：checkpoint(TRUNCATE) 不等锁——读事务在即 busy=1；不靠 5s 阻塞等待「碰巧」通过
    const originalTimeout = (writer.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout
    writer.exec('PRAGMA busy_timeout = 0')
    try {
      let sawTmpDuringFlight = false
      let residueAtTimeout: string[] | undefined
      let probesAfterTimeout = 0
      let busyAfterTimeout = 0
      let timedOutAt = -1
      const probe = setInterval(() => {
        if (listDir(fixture.dir).some((name) => name.endsWith('.tmp'))) sawTmpDuringFlight = true
        if (timedOutAt < 0) return
        probesAfterTimeout += 1
        // 超时后第一次探测：临时产物（含 -journal）须已被主线程清掉（此时僵尸仍在 VACUUM，SQLite 自己还没清）
        if (residueAtTimeout === undefined) residueAtTimeout = tempResidue(fixture.dir)
        const row = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }
        if (row.busy !== 0) busyAfterTimeout += 1
      }, 10)
      const startedAt = performance.now()
      const pending = backupLedgerInWorker({ dbPath: fixture.dbPath, outPath: final, timeoutMs: 1500 })
      const timeoutTimer = setTimeout(() => {
        timedOutAt = performance.now()
      }, 1500)
      const rejection = await errorOf(pending)
      const rejectedAt = performance.now()
      clearTimeout(timeoutTimer)
      clearInterval(probe)

      expect(sawTmpDuringFlight).toBe(true) // 被终止的是进行中的备份
      expect(timedOutAt).toBeGreaterThan(0)
      expect(residueAtTimeout).toEqual([]) // 到点即清：.tmp 与 .tmp-journal 都不留
      // 僵尸读事务：超时后、worker 退出前，写者不等锁的 TRUNCATE 检查点如实报 busy
      expect(probesAfterTimeout).toBeGreaterThan(0)
      expect(busyAfterTimeout).toBeGreaterThan(0)
      expect(rejectedAt).toBeGreaterThan(timedOutAt)
      expect(rejection).toBeInstanceOf(LedgerBackupWorkerError)
      expect((rejection as LedgerBackupWorkerError).category).toBe('STALL')
      expect((rejection as LedgerBackupWorkerError).subcause).toBe('store/backup:timeout')
      expect(existsSync(final)).toBe(false)
      expect(tempResidue(fixture.dir)).toEqual([])
      console.log(
        `[sn190] timeoutMs=1500 拒绝回传=${String(Math.round(rejectedAt - startedAt))}ms 超时后探测=${String(probesAfterTimeout)} 次 busy=${String(busyAfterTimeout)} 次`,
      )
      // 拒绝回传 = worker 已真正退出：不等锁的 TRUNCATE 检查点 busy=0、WAL 归零（确定性，非 5s 等待）
      const checkpoint = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {
        busy: number
        log: number
        checkpointed: number
      }
      expect(checkpoint.busy).toBe(0)
      expect(existsSync(`${fixture.dbPath}-wal`) ? statSync(`${fixture.dbPath}-wal`).size : 0).toBe(0)
    } finally {
      writer.exec(`PRAGMA busy_timeout = ${String(originalTimeout)}`)
    }
  })

  it('③ 中止信号：与超时同款（aborted），无残留', async () => {
    const fixture = await bigFixture()
    const final = outPathOf(fixture, 'big-abort')
    const controller = new AbortController()
    const pending = backupLedgerInWorker({ dbPath: fixture.dbPath, outPath: final, signal: controller.signal })
    setTimeout(() => controller.abort(), 800)
    const rejection = await errorOf(pending)
    expect((rejection as LedgerBackupWorkerError).subcause).toBe('store/backup:aborted')
    expect(existsSync(final)).toBe(false)
    expect(tempResidue(fixture.dir)).toEqual([])
  })

  it('④ 失败回退：源库缺失/目标已存在/非法超时 → 既有分类不变、目标不出现、无残留', async () => {
    const fixture = await bigFixture()
    const missing = await errorOf(
      backupLedgerInWorker({ dbPath: path.join(fixture.root, 'nope.sqlite'), outPath: outPathOf(fixture, 'missing') }),
    )
    expect(missing).toBeInstanceOf(LedgerBackupWorkerError)
    expect((missing as LedgerBackupWorkerError).subcause).toBe('store/backup:worker-failed')
    expect(existsSync(outPathOf(fixture, 'missing'))).toBe(false)
    expect(tempResidue(fixture.dir)).toEqual([])

    const existing = outPathOf(fixture, 'exists')
    writeFileSync(existing, 'old-backup')
    expect(() => backupLedgerInWorker({ dbPath: fixture.dbPath, outPath: existing })).toThrow(/store\/backup:exists/)
    expect(statSync(existing).size).toBe('old-backup'.length) // 旧备份原样，不覆盖

    expect(() => backupLedgerInWorker({ dbPath: fixture.dbPath, outPath: outPathOf(fixture, 'bad'), timeoutMs: 0 })).toThrow(
      /store\/backup:bad-timeout/,
    )
    expect(() => backupLedgerInWorker({ dbPath: fixture.dbPath, outPath: '' })).toThrow(/store\/backup:bad-path/)
    expect(existsSync(outPathOf(fixture, 'bad'))).toBe(false)
  })

  it('⑤ 小库：分段耗时回传；残留清扫只认前缀＋.tmp/.tmp-journal 后缀', async () => {
    const smallRoot = mkdtempSync(path.join(tmpdir(), 'studio-next-v2-backup-worker-small-'))
    try {
      const small = openLedger(path.join(smallRoot, 'ledger-small.sqlite'))
      small.kvSet('sn190.small', 'ok')
      const out = path.join(smallRoot, 'backups', 'mirror-gc', `${MIRROR_GC_BACKUP_PREFIX}small.sqlite`)
      const result = await backupLedgerInWorker({ dbPath: small.db.location() ?? '', outPath: out, timeoutMs: 10_000 })
      expect(existsSync(out)).toBe(true)
      expect(result.bytes).toBeGreaterThan(0)
      expect(result.totalMs).toBeGreaterThanOrEqual(0)
      const snapshot = new (await import('node:sqlite')).DatabaseSync(out, { readOnly: true })
      try {
        const row = snapshot.prepare('SELECT value FROM daemon_kv WHERE key = ?').get('sn190.small') as { value: string }
        expect(row.value).toBe('ok')
      } finally {
        snapshot.close()
      }
      small.close()

      // 清扫：只删「前缀开头 + .tmp / .tmp-journal 结尾」（-journal=VACUUM INTO 事务未完被终止的回滚日志）
      const dir = path.dirname(out)
      writeFileSync(path.join(dir, `${MIRROR_GC_BACKUP_PREFIX}stale-1.sqlite.123.abc.tmp`), 'leftover')
      writeFileSync(path.join(dir, `${MIRROR_GC_BACKUP_PREFIX}stale-1.sqlite.123.abc.tmp-journal`), 'journal')
      writeFileSync(path.join(dir, 'other-prefix.tmp'), 'keep')
      writeFileSync(path.join(dir, 'other-prefix.tmp-journal'), 'keep')
      writeFileSync(path.join(dir, `${MIRROR_GC_BACKUP_PREFIX}keep-me.sqlite`), 'keep')
      writeFileSync(path.join(dir, `${MIRROR_GC_BACKUP_PREFIX}real-backup.sqlite-journal`), 'keep')
      expect(sweepBackupTempFiles(dir, MIRROR_GC_BACKUP_PREFIX)).toBe(2)
      expect(readdirSync(dir).sort()).toEqual(
        [
          `${MIRROR_GC_BACKUP_PREFIX}keep-me.sqlite`,
          `${MIRROR_GC_BACKUP_PREFIX}real-backup.sqlite-journal`,
          `${MIRROR_GC_BACKUP_PREFIX}small.sqlite`,
          'other-prefix.tmp',
          'other-prefix.tmp-journal',
        ].sort(),
      )
      expect(sweepBackupTempFiles(path.join(smallRoot, 'absent'), MIRROR_GC_BACKUP_PREFIX)).toBe(0)
    } finally {
      rmSync(smallRoot, { recursive: true, force: true })
    }
  })
})
