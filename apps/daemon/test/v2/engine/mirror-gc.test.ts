/**
 * mirror-gc —— daemon 相位 1 尾镜像 GC 维护步（studio-dev-511；task-190 两拍状态机）
 *
 * 依据：docs/17-§2（相位内维护步，不增删相位）/ docs/17-§3（ticket_mirror=可重建投影）、
 *       任务书 §3（daemon 侧 GC + 备份 + 观测留痕 + 不误删在册行 + 幂等）；
 *       docs/quality/event-loop-stall-bound.md §9.3/§9.5（备份在 worker：触发拍/合并拍/单飞/失败不删）。
 *
 * 覆盖：
 *   1. 删除面：触发拍不删 → 备份结算后下一窗口拍合并删除（在册行不动、备份落盘、日志/daemon_kv 留痕）；
 *      二次评估 no-stale、0 删、不重复备份；
 *   2. fail-safe：平台拉取失败/活动集空=跳过（不备份不删）；节流窗=undefined；
 *   3. 并发触发去重：在飞时第二窗 `backup-in-flight`，执行面只被调用一次；
 *   4. 备份失败 ⇒ `backup-failed` 不删（残行仍在、无备份文件），下窗重新启动；
 *   5. 总超时 ⇒ 定格 timeout ⇒ backup-failed 不删；**僵尸闸**：worker 退出前（执行面未回传）不开下一窗，
 *      退出后解锁重启；备份目录不可用 ⇒ 异常上抛且不启动；
 *   6. 合并拍按本拍活动集重评估：残行回到活动集 ⇒ no-stale 不删；停机中止在飞信号；
 *   7. 引擎接线（真 worker）：首拍 `backup-started`，备份落位后下一拍 `deleted`，tick report 可读。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { openLedger, LedgerBackupWorkerError, type Ledger } from '@studio-next/store'
import {
  MIRROR_GC_LAST_KEY,
  mirrorGcBackupDir,
  runMirrorGcTick,
  type MirrorGcDeps,
} from '../../../src/engine/mirror-gc/step.ts'
import {
  createMirrorGcBackupQueue,
  type LedgerWorkerLike,
  type MirrorGcBackupQueue,
} from '../../../src/engine/mirror-gc/backup-queue.ts'
import { createTicket, createWorkStack, disposeWorkStacks, T0, tick } from '../records/fixtures/work-stack.ts'

const COMPANY = 'studio-dev'

afterAll(async () => {
  await disposeWorkStacks()
})

/** 镜像行构造器（GC 只关心 issue/company） */
function mirror(issue: string, company = COMPANY): Record<string, unknown> {
  return {
    issue,
    company,
    created: T0,
    updated: T0,
    state: '新单',
    type: 'task',
    dept: 'departments/研发部',
    level: 1,
    dispatcher: 'daemon',
  }
}

/** 建临时库根 + 台账；返回清理函数 */
async function makeLedger(label: string): Promise<{ root: string; ledger: Ledger; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), `sn-mirror-gc-${label}-`))
  const ledger = openLedger(path.join(root, 'ledger.sqlite'))
  return {
    root,
    ledger,
    cleanup: async () => {
      ledger.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** 步骤依赖基线（测试按需覆盖；backupQueue 必填） */
function depsOf(ledger: Ledger, root: string, backupQueue: MirrorGcBackupQueue, over: Partial<MirrorGcDeps> = {}): MirrorGcDeps {
  return {
    ledger,
    company: COMPANY,
    rootDir: root,
    activeIssues: ['studio-dev-1'],
    listOk: true,
    seq: 1,
    now: T0,
    force: true,
    backupQueue,
    ...over,
  }
}

/** 真 worker 队列（日志进数组） */
function realQueue(logs: string[]): MirrorGcBackupQueue {
  return createMirrorGcBackupQueue({ log: (line) => logs.push(line) })
}

interface ControlledCall {
  readonly outPath: string
  readonly signal: AbortSignal
  /** 队列中止信号已发（超时/停机）——在其后的同步段内结果已被定格 */
  readonly aborted: Promise<void>
  resolveOk(): void
  reject(err: Error): void
}

/** 可控备份执行面（状态机单测）：每次 start 登记一个可 resolve/reject 的手柄；不落盘、不自结算（僵尸窗口由用例控制） */
function controlledQueue(logs: string[]): { queue: MirrorGcBackupQueue; calls: ControlledCall[] } {
  const calls: ControlledCall[] = []
  const queue = createMirrorGcBackupQueue({
    log: (line) => logs.push(line),
    backup: (opts) =>
      new Promise<LedgerWorkerLike>((resolve, reject) => {
        const aborted = new Promise<void>((onAbort) => {
          opts.signal.addEventListener('abort', () => onAbort(), { once: true })
        })
        calls.push({
          outPath: opts.outPath,
          signal: opts.signal,
          aborted,
          resolveOk: () => resolve({ path: opts.outPath, bytes: 4096, vacuumMs: 1, integrityMs: 1, totalMs: 2 }),
          reject: (err: Error) => reject(err),
        })
      }),
  })
  return { queue, calls }
}

describe('runMirrorGcTick（相位 1 尾维护步）', () => {
  it('触发拍不删 → 备份结算后下一窗口拍合并删除；备份/日志/daemon_kv 留痕；二次 0 删不重复备份', async () => {
    const { root, ledger, cleanup } = await makeLedger('delete')
    try {
      ledger.upsertTicketMirror(mirror('studio-dev-1'))
      ledger.upsertTicketMirror(mirror('LOCAL-1'))
      ledger.upsertTicketMirror(mirror('LOCAL-2'))
      const logs: string[] = []
      const queue = realQueue(logs)

      // 触发拍：只启动 worker 备份，不删
      const started = runMirrorGcTick(depsOf(ledger, root, queue, { log: (line) => logs.push(line) }))
      expect(started).toMatchObject({ ran: false, reason: 'backup-started', deleted: 0, staleBefore: 2, totalBefore: 3 })
      const backupPath = started?.backupPath ?? ''
      expect(backupPath.startsWith(mirrorGcBackupDir(root))).toBe(true)
      expect(existsSync(backupPath)).toBe(false) // 目标在结算前不出现
      expect(ledger.getTicketMirror('LOCAL-1')).toBeDefined()
      expect(queue.inFlight()).toBe(true)

      await queue.idle()
      expect(queue.inFlight()).toBe(false)
      expect(existsSync(backupPath)).toBe(true)
      expect(logs.some((line) => line.includes('备份完成（worker）') && line.includes(`path=${backupPath}`))).toBe(true)
      expect(logs.some((line) => line.includes('主线程漂移='))).toBe(true)

      // 合并拍：备份 ok → 按本拍活动集删残行
      const report = runMirrorGcTick(depsOf(ledger, root, queue, { seq: 2, log: (line) => logs.push(line) }))
      expect(report).toMatchObject({
        ran: true,
        reason: 'deleted',
        deleted: 2,
        samples: ['LOCAL-1', 'LOCAL-2'],
        totalBefore: 3,
        kept: 1,
        backupPath,
      })
      expect(report?.backupBytes).toBeGreaterThan(0)
      expect(typeof report?.backupMs).toBe('number')
      expect(ledger.getTicketMirror('LOCAL-1')).toBeUndefined()
      expect(ledger.getTicketMirror('LOCAL-2')).toBeUndefined()
      expect(ledger.getTicketMirror('studio-dev-1')?.issue).toBe('studio-dev-1')
      expect(logs.some((line) => line.includes('[mirror-gc]') && line.includes('deleted=2') && line.includes('backupMs='))).toBe(true)

      const last = JSON.parse(ledger.kvGet(MIRROR_GC_LAST_KEY) ?? '{}') as Record<string, unknown>
      expect(last).toMatchObject({ company: COMPANY, deleted: 2, kept: 1, totalBefore: 3 })
      expect(typeof last['backupMs']).toBe('number')

      // 幂等：三次评估=no-stale，0 删、不新增备份
      const backupsBefore = readdirSync(mirrorGcBackupDir(root)).length
      expect(backupsBefore).toBe(1)
      const third = runMirrorGcTick(depsOf(ledger, root, queue, { seq: 3 }))
      expect(third).toMatchObject({ ran: true, reason: 'no-stale', deleted: 0, kept: 1 })
      expect(readdirSync(mirrorGcBackupDir(root)).length).toBe(backupsBefore)
      // 备份目录无临时残留
      expect(readdirSync(mirrorGcBackupDir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('fail-safe：平台拉取失败/活动集空=跳过（不备份不删）；节流窗=undefined', async () => {
    const { root, ledger, cleanup } = await makeLedger('skip')
    try {
      ledger.upsertTicketMirror(mirror('LOCAL-1'))
      const { queue, calls } = controlledQueue([])

      const unavailable = runMirrorGcTick(depsOf(ledger, root, queue, { listOk: false }))
      expect(unavailable).toMatchObject({ ran: false, reason: 'platform-unavailable', deleted: 0 })
      expect(ledger.getTicketMirror('LOCAL-1')).toBeDefined()
      expect(existsSync(mirrorGcBackupDir(root))).toBe(false)

      const empty = runMirrorGcTick(depsOf(ledger, root, queue, { activeIssues: [] }))
      expect(empty).toMatchObject({ ran: false, reason: 'empty-active-set', deleted: 0 })
      expect(ledger.getTicketMirror('LOCAL-1')).toBeDefined()
      expect(calls).toHaveLength(0)

      // 非首拍且未到节流窗 → undefined（不进 tick report、不评估）
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { force: false, seq: 2 }))).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

  it('并发触发去重：在飞时第二窗 backup-in-flight，执行面只被调用一次', async () => {
    const { root, ledger, cleanup } = await makeLedger('dedupe')
    try {
      ledger.upsertTicketMirror(mirror('LOCAL-1'))
      const { queue, calls } = controlledQueue([])

      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 1 }))).toMatchObject({ reason: 'backup-started' })
      expect(calls).toHaveLength(1)
      // 下一窗口拍：备份仍在飞 → 不重复启动、不删
      const inflight = runMirrorGcTick(depsOf(ledger, root, queue, { seq: 2 }))
      expect(inflight).toMatchObject({ ran: false, reason: 'backup-in-flight', deleted: 0, staleBefore: 1, totalBefore: 1 })
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 3 }))).toMatchObject({ reason: 'backup-in-flight' })
      expect(calls).toHaveLength(1)
      expect(ledger.getTicketMirror('LOCAL-1')).toBeDefined()

      // 结算后合并：只删一次
      calls[0]?.resolveOk()
      await queue.idle()
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 4 }))).toMatchObject({ ran: true, reason: 'deleted', deleted: 1 })
      expect(ledger.getTicketMirror('LOCAL-1')).toBeUndefined()
      expect(calls).toHaveLength(1)
      queue.dispose()
    } finally {
      await cleanup()
    }
  })

  it('备份失败 ⇒ backup-failed 不删（残行仍在、无备份文件），下窗重新启动', async () => {
    const { root, ledger, cleanup } = await makeLedger('backup-fail')
    try {
      ledger.upsertTicketMirror(mirror('LOCAL-1'))
      const logs: string[] = []
      const { queue, calls } = controlledQueue(logs)

      expect(runMirrorGcTick(depsOf(ledger, root, queue))).toMatchObject({ reason: 'backup-started' })
      calls[0]?.reject(new Error('STALL/store/backup:worker-failed：disk I/O error'))
      await queue.idle()
      expect(logs.some((line) => line.includes('备份失败（不删，临时文件已清理）'))).toBe(true)

      const failed = runMirrorGcTick(depsOf(ledger, root, queue, { seq: 2 }))
      expect(failed).toMatchObject({ ran: false, reason: 'backup-failed', deleted: 0, totalBefore: 1 })
      expect(failed?.error).toContain('disk I/O error')
      expect(ledger.getTicketMirror('LOCAL-1')).toBeDefined()
      expect(readdirSync(mirrorGcBackupDir(root))).toEqual([]) // 触发拍只建目录；失败后无备份、无残留
      expect(JSON.parse(ledger.kvGet(MIRROR_GC_LAST_KEY) ?? '{}')).toEqual({}) // 未留「已删」口径

      // 下窗：重新启动备份（不是继续报失败）
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 3 }))).toMatchObject({ reason: 'backup-started' })
      expect(calls).toHaveLength(2)
      calls[1]?.resolveOk()
      await queue.idle()
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 4 }))).toMatchObject({ ran: true, reason: 'deleted', deleted: 1 })
    } finally {
      await cleanup()
    }
  })

  it('总超时 ⇒ 定格 timeout ⇒ backup-failed 不删；僵尸闸：worker 退出前不开下一窗、退出后重启；备份目录不可用 ⇒ 异常上抛', async () => {
    const { root, ledger, cleanup } = await makeLedger('timeout')
    try {
      ledger.upsertTicketMirror(mirror('LOCAL-1'))
      const logs: string[] = []
      const { queue, calls } = controlledQueue(logs)

      expect(runMirrorGcTick(depsOf(ledger, root, queue, { backupTimeoutMs: 30 }))).toMatchObject({ reason: 'backup-started' })
      expect(queue.inFlight()).toBe(true)
      // 执行面永不自行结算 → 由队列超时定格（abort 已发）；结果可取、本窗如实报 backup-failed
      await calls[0]?.aborted
      expect(calls[0]?.signal.aborted).toBe(true)
      expect(logs.some((line) => line.includes('store/backup:timeout'))).toBe(true)
      // 僵尸闸：terminate 打断不了同步 VACUUM——执行面（worker）未退出 ⇒ 队列仍在飞
      expect(queue.inFlight()).toBe(true)

      const failed = runMirrorGcTick(depsOf(ledger, root, queue, { seq: 2 }))
      expect(failed).toMatchObject({ ran: false, reason: 'backup-failed', deleted: 0 })
      expect(failed?.error).toContain('store/backup:timeout')
      expect(ledger.getTicketMirror('LOCAL-1')).toBeDefined()

      // 下一窗：worker 未退出 ⇒ 不开新备份（慢盘下不与僵尸 VACUUM 并发）
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 3 }))).toMatchObject({ reason: 'backup-in-flight' })
      expect(calls).toHaveLength(1)
      expect(() =>
        queue.start({
          company: COMPANY,
          dbPath: 'x.sqlite',
          outPath: path.join(root, 'backups', 'mirror-gc', 'zombie.sqlite'),
          timeoutMs: 1000,
          backupDir: path.join(root, 'backups', 'mirror-gc'),
        }),
      ).toThrow(/未退出/)

      // 执行面回传（store 执行面在 worker 真正退出后才拒绝）⇒ 闸开、僵尸时长如实落日志、下一窗重启
      calls[0]?.reject(new LedgerBackupWorkerError('STALL', 'store/backup:aborted', 'worker 已退出'))
      await queue.idle()
      expect(queue.inFlight()).toBe(false)
      expect(logs.some((line) => line.includes('备份 worker 已退出（源库读锁释放）') && line.includes('subcause=store/backup:timeout'))).toBe(true)
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 4 }))).toMatchObject({ reason: 'backup-started' })
      expect(calls).toHaveLength(2)
      calls[1]?.resolveOk()
      await queue.idle()

      // 备份目录位置被占成普通文件 → 触发拍异常上抛（调用方记 tick errors），残行仍在、执行面未启动
      const other = await makeLedger('not-a-dir')
      try {
        other.ledger.upsertTicketMirror(mirror('LOCAL-1'))
        mkdirSync(path.join(other.root, 'backups'), { recursive: true })
        writeFileSync(mirrorGcBackupDir(other.root), 'not-a-dir')
        const { queue: queue2, calls: calls2 } = controlledQueue([])
        expect(() => runMirrorGcTick(depsOf(other.ledger, other.root, queue2))).toThrow()
        expect(other.ledger.getTicketMirror('LOCAL-1')).toBeDefined()
        expect(calls2).toHaveLength(0)
      } finally {
        await other.cleanup()
      }
    } finally {
      await cleanup()
    }
  })

  it('执行面同步抛出（worker 未启动，如目标已存在）⇒ 不留僵尸闸、无超时残留，队列可立即重启', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sn-mirror-gc-sync-throw-'))
    const job = { company: COMPANY, dbPath: 'x.sqlite', outPath: path.join(dir, 'b.sqlite'), timeoutMs: 1000, backupDir: dir }
    let calls = 0
    const logs: string[] = []
    const queue = createMirrorGcBackupQueue({
      log: (line) => logs.push(line),
      backup: () => {
        calls += 1
        if (calls === 1) throw new Error('CONFIG_INVALID/store/backup:exists：目标已存在')
        return Promise.resolve({ path: job.outPath, bytes: 1, vacuumMs: 1, integrityMs: 1, totalMs: 2 })
      },
    })
    try {
      expect(() => queue.start(job)).toThrow(/store\/backup:exists/)
      expect(queue.inFlight()).toBe(false)
      queue.start(job) // 闸未被上一次同步抛出卡住
      await queue.idle()
      expect(calls).toBe(2)
      // 超时残留：同步抛出那次的队列定时器不得在 1s 后再定格一条 timeout
      await new Promise((resolve) => setTimeout(resolve, 1100))
      expect(logs.filter((line) => line.includes('store/backup:timeout'))).toEqual([])
      expect(queue.inFlight()).toBe(false)
    } finally {
      queue.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('合并拍按本拍活动集重评估：残行回到活动集 ⇒ no-stale 不删（结果丢弃）；停机中止在飞信号', async () => {
    const { root, ledger, cleanup } = await makeLedger('reeval')
    try {
      ledger.upsertTicketMirror(mirror('LOCAL-1'))
      const logs: string[] = []
      const { queue, calls } = controlledQueue(logs)

      expect(runMirrorGcTick(depsOf(ledger, root, queue))).toMatchObject({ reason: 'backup-started' })
      calls[0]?.resolveOk()
      await queue.idle()
      // 合并拍：LOCAL-1 回到活动集 → 无残行 → 不删、丢弃结算结果
      expect(
        runMirrorGcTick(depsOf(ledger, root, queue, {
          seq: 2,
          activeIssues: ['studio-dev-1', 'LOCAL-1'],
          log: (line) => logs.push(line),
        })),
      ).toMatchObject({ ran: true, reason: 'no-stale', deleted: 0, kept: 1 })
      expect(ledger.getTicketMirror('LOCAL-1')).toBeDefined()
      expect(logs.some((line) => line.includes('备份已结算但本窗无残行，不合并'))).toBe(true)

      // 再次出现残行 → 重新备份（旧快照不含本窗残行，不当回滚点）
      expect(runMirrorGcTick(depsOf(ledger, root, queue, { seq: 3 }))).toMatchObject({ reason: 'backup-started' })
      expect(calls).toHaveLength(2)

      // 停机：在飞备份收到中止信号
      queue.dispose()
      expect(calls[1]?.signal.aborted).toBe(true)
      await queue.idle()
    } finally {
      await cleanup()
    }
  })
})

describe('引擎接线（首拍 force 触发备份；真 worker）', () => {
  it('首拍 backup-started（不删）→ 备份落位后下一拍 deleted；在册单仍在、collect.mirrorGc 留痕', async () => {
    const stack = await createWorkStack('mirror-gc-engine', { mirrorGcEveryTicks: 1 })
    const ticket = await createTicket(stack)
    // 引擎配置 company=DEMO_SNAPSHOT.slug='demo'（syncMirror 落 company=config.company）
    stack.ledger.upsertTicketMirror(mirror('LOCAL-ENGINE-1', 'demo'))
    const backupDir = mirrorGcBackupDir(path.join(stack.root, 'var'))

    const first = await tick(stack)
    expect(first.phases.collect.mirrorGc).toMatchObject({ ran: false, reason: 'backup-started', deleted: 0, staleBefore: 1 })
    expect(stack.ledger.getTicketMirror('LOCAL-ENGINE-1')).toBeDefined()

    // 备份在 worker：每拍都是 GC 窗口（mirrorGcEveryTicks=1），结算前的窗口如实报 backup-in-flight；
    // 结算后的第一个窗口合并删除。轮询窗口拍直到合并（墙钟 20s 有界；超时=红）。
    // 拍间让出宏任务（setTimeout）：假时钟 tick 只走微任务，不主动让出就收不到 worker 的结算回传
    // （生产 tick 之间有真定时器/IO，天然让出）。
    let merged = first.phases.collect.mirrorGc
    let windowTicks = 0
    const deadline = Date.now() + 20_000
    while (merged?.reason !== 'deleted') {
      if (Date.now() > deadline) throw new Error(`备份未在 20s 内合并：${JSON.stringify(merged)} dir=${readdirSync(backupDir).join(',')}`)
      await new Promise((resolve) => setTimeout(resolve, 25))
      merged = (await tick(stack)).phases.collect.mirrorGc
      windowTicks += 1
    }
    expect(windowTicks).toBeGreaterThan(0)
    expect(stack.ledger.getTicketMirror('LOCAL-ENGINE-1')).toBeUndefined()
    expect(stack.ledger.getTicketMirror(ticket)).toBeDefined()
    const files = readdirSync(backupDir)
    expect(files.filter((name) => name.endsWith('.sqlite'))).toHaveLength(1)
    expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})
