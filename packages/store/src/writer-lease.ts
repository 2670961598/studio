/**
 * writer-lease —— 台账跨进程写围栏（PB-5 / PRB-14 正面；daemon serve 写入路径）
 *
 * 依据：
 *   - docs/v2/17 §五 PB-5：入口 MIG-04（D12 围栏/只读打开）；PRB-14 未过不得宣称台账单写；
 *   - docs/probe/pb-5/report.md PRB-14（负向）：两进程各自 `openLedger`、无框架围栏、
 *     实测 `query_only=0`；SQLite 引擎级串行化被如实登记为「不是框架围栏」；
 *   - docs/80 §8.2〔结论〕1「迁移只由 daemon 在独占窗口执行（启动时、且持有写者围栏/
 *     单实例锁）」；§8.5「无互认围栏时不得并发双写」。
 *
 * 边界（本件**不是**什么）：
 *   - 不是 docs/80 §8.2/§8.5 的 `WriterLeasePort`：没有 `acquire/renew/release` 的 TTL
 *     续期、没有单调 `FenceToken`、没有 `LeaseGrant`/`expiresAt` 语义。本件只解决
 *     「同一台机器、同一文件系统、同一 db 路径」上的 daemon 双实例互斥；
 *   - 不跨主机/不跨容器（NFS/overlay 的 O_EXCL/进程可见性未验证），不替代仓库层的
 *     唯一写入者纪律（v2/05 互认围栏语义仍归后续端口刀）；
 *   - 只约束调用 `openLedgerWriter` 的写者。本仓仍有 CLI/panel/rebuild/drill 等直接
 *     `openLedger` 的调用点，均**未**纳入围栏——不得据本件宣称「台账单写」整体成立。
 *
 * 协议（锁文件 = `<db>.writer.lock`，与库文件同目录；不含秘密）：
 *   1. `openSync(lockPath, 'wx', 0o600)` 排他创建——O_CREAT|O_EXCL 由内核保证唯一赢家；
 *      写入 `{pid, owner, at}`（JSON＋换行）并 fsync，然后关闭 fd；
 *   2. 已存在：读 pid——进程存活（`process.kill(pid, 0)`；EPERM 视为存活）⇒
 *      `STALL/writer-lease-held`（detail 含持有者 pid/owner/at，**不覆盖**）；进程已死
 *      （ESRCH）⇒ 内容复核一致后清理一次，再重试创建；
 *   3. 释放：只删**内容逐字等于本次写入**的锁（不误删他人锁）；文件已消失/内容不符/
 *      IO 失败一律返 false——宁可残留自己的锁（下次启动按死 pid 清理兜底），不误删他人锁；
 *      同一 handle 重复 release 直接返回 false（防旧 handle 误删同毫秒重取的新锁）；
 *      task-184 例外：内容带本句柄同一 `leaseId`（pid/owner/at 一致）亦认主——兜底 worker 代续期会改写
 *      镜像的 expiresAt/fenceToken（`refreshWriterLeaseMirror`），refresh/release 仍认作自己的锁；
 *   4. `openLedgerWriter`：取 lease → `openLedger`；打开失败**释放 lease** 后上抛；
 *      返回的 `Ledger.close()` 先关 db、成功后释放 lease（关库失败不释放——宁可残留也
 *      不放进第二个写者）。
 *
 * 失败分类（全部带 category/subcause 机器键；detail 已脱敏锁/库路径）：
 *   | 情形 | 分类 |
 *   |---|---|
 *   | dbPath/owner 非空串 | CONFIG_INVALID/writer-lease-path-invalid｜owner-invalid |
 *   | 锁父目录不存在 | CONFIG_INVALID/writer-lease-path-invalid |
 *   | 锁创建/读取/写入/清理 IO 失败 | STALL/writer-lease-io |
 *   | 锁在且持有者 pid 存活 | STALL/writer-lease-held |
 *   | 锁内容不可解析 / pid·owner·at 非法 | STALL/writer-lease-unreadable（fail-closed，不覆盖） |
 *   | 清理死锁一次后仍抢不到 | STALL/writer-lease-contended |
 *   | openLedger 失败 | 已分类错误原样上抛；未分类 → STALL/db-open-failed |
 *
 * 已知边界（诚实登记）：
 *   - **pid 复用**：死锁 pid 被无关进程复用时按「存活」拒（fail-closed，需人工清锁）；
 *   - **无 TTL**：存活判定只看 pid，`at` 仅供审计/观测，不参与判定（避开 docs/80 §8.6
 *     墙钟回拨问题；代价是持锁者真正死亡前不会自动过期）；
 *   - **崩溃窗口**：O_EXCL 创建后、内容落盘前崩溃留空锁——读不出 pid 即
 *     `writer-lease-unreadable` 拒启，不自动删除无法证明死亡的锁（需人工处理）；
 *   - **路径别名**：锁路径按 `path.resolve(dbPath)` 取；符号链接/绑定点指向同一库的不同
 *     路径得到不同锁文件（bypass）——本件不承诺跨路径别名互斥。
 */
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { resolve } from 'node:path'
import { configInvalid, type ClassifiedError } from '@studio-next/contract'
import { openLedger, type Ledger } from './ledger.ts'
import { assertValidTtlMs, claimWriterFence, releaseWriterFence } from './fencing/fence.ts'
import { wrapFencedLedger } from './fencing/ledger-guard.ts'
import {
  DEFAULT_WRITER_LEASE_TTL_MS,
  type FencedLedger,
  type OpenLedgerWriterOptions,
} from './fencing/types.ts'

/** 锁记录形状（锁文件内容；兼容旧版 {pid,owner,at} 与带 TTL/FenceToken 的扩展形态） */
interface LeaseFileContent {
  readonly pid: number
  readonly owner: string
  readonly at: number
  readonly leaseId?: string
  readonly ttlMs?: number
  readonly expiresAt?: number
  readonly fenceToken?: number
}

/** `acquireWriterLease` 可选参数（缺省保持传统 {pid,owner,at} 锁文件形态，向后兼容） */
export interface AcquireWriterLeaseOptions {
  /** 租约 TTL（ms；给出即写入 ttlMs/expiresAt，超时可被新写者安全接管） */
  readonly ttlMs?: number
  /** 租约唯一 id（区分同 pid 重开） */
  readonly leaseId?: string
  /** 时钟注入（缺省 Date.now） */
  readonly clock?: () => number
  /** 进程存活探针注入（缺省 process.kill(pid, 0)） */
  readonly isPidAlive?: (pid: number) => boolean
  /** pid 覆盖（测试用；缺省 process.pid） */
  readonly pid?: number
}

/**
 * 写者租约句柄：`release()` 只删内容逐字等于本次写入的锁文件。
 * 同一 handle 的 release 幂等（第二次起返 false）；启用 TTL 时支持 `refresh()` 原子续写到期时间。
 */
export interface WriterLease {
  /** 台账库的规范路径（`path.resolve(dbPath)`；openLedgerWriter 用它开库） */
  readonly dbPath: string
  /** 锁文件绝对路径（`<dbPath>.writer.lock`） */
  readonly lockPath: string
  /** 持有者进程 pid（写入锁文件时取 `opts?.pid ?? process.pid`） */
  readonly pid: number
  /** 持有者标识（调用方传入；写入锁文件，拒绝时出现在 detail 中） */
  readonly owner: string
  /** 取锁时刻（epoch ms，写入锁文件） */
  readonly acquiredAt: number
  /** 租约唯一 id（提供 leaseId 时存在） */
  readonly leaseId?: string
  /** 租约 TTL（ms；启用 TTL 时存在，随 refresh 推进） */
  readonly ttlMs?: number | undefined
  /** 当前到期时刻（epoch ms；启用 TTL 时存在，随 refresh 推进） */
  readonly expiresAt?: number | undefined
  /** 原子刷新锁文件的 expiresAt / fenceToken / ttlMs（仅当锁仍属本句柄——逐字等于上次写入或同一 leaseId——时更新） */
  refresh?(next: { readonly expiresAt: number; readonly fenceToken?: number; readonly ttlMs?: number }): boolean
  /** 释放：仅当锁文件内容属本句柄（逐字一致或同一 leaseId）时删除；返回是否真的删了 */
  release(): boolean
}

/** 抢锁最大尝试轮次（正常路径 1 轮；死锁清理后 1 轮；给锁消失/新持有者竞态留余量） */
const MAX_ACQUIRE_ATTEMPTS = 4

/** 库路径校验+规范化（锁与库共用同一口径；非法 → CONFIG_INVALID） */
function resolveLedgerPath(dbPath: string): string {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    configInvalid('writer-lease-path-invalid', 'dbPath 必须是非空字符串')
  }
  return resolve(dbPath)
}

/** 锁路径（唯一口径源；dbPath 非法 → CONFIG_INVALID）：`<resolve(dbPath)>.writer.lock` */
export function writerLeasePath(dbPath: string): string {
  return `${resolveLedgerPath(dbPath)}.writer.lock`
}

/** 取错误码（ENOENT/EEXIST/ESRCH…；非 fs 错误返 undefined） */
function errnoOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** 错误文本（内联用；与 store 其它面同风格） */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 错误文本脱敏：锁文件/库文件绝对路径替换为占位符（runtime 错误不把本机路径写进日志证据） */
function sanitize(message: string, ...paths: readonly string[]): string {
  let out = message
  for (const target of paths) {
    if (target === '') continue
    out = out.split(target).join('<ledger>').split(resolve(target)).join('<ledger>')
  }
  return out
}

/** 构造 STALL 分类 Error（message 首段 `STALL/<subcause>`，与 configInvalid 同风格） */
function stall(subcause: string, detail?: string): Error & ClassifiedError {
  const err = new Error(`STALL/${subcause}${detail === undefined ? '' : `：${detail}`}`) as Error &
    ClassifiedError
  err.category = 'STALL'
  err.subcause = subcause
  if (detail !== undefined) err.detail = detail
  return err
}

/** 已分类错误判定（保留原始分类，不二次包装） */
function isClassifiedError(err: unknown): err is Error & ClassifiedError {
  if (typeof err !== 'object' || err === null) return false
  const candidate = err as { category?: unknown; subcause?: unknown }
  return typeof candidate.category === 'string' && typeof candidate.subcause === 'string'
}

/** 进程存活判定：ESRCH=死；EPERM/其它=按存活处理（fail-closed，宁拒绝不双写） */
function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return errnoOf(err) !== 'ESRCH'
  }
}

/** 锁内容解析：缺字段/类型不符=undefined（调用方按 unreadable fail-closed）；兼容扩展 TTL/fence 字段 */
function parseLeaseRecord(raw: string): LeaseFileContent | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const pid = obj['pid']
  const owner = obj['owner']
  const at = obj['at']
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
  if (typeof owner !== 'string' || owner.trim() === '') return undefined
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) return undefined
  const leaseId = obj['leaseId']
  const ttlMs = obj['ttlMs']
  const expiresAt = obj['expiresAt']
  const fenceToken = obj['fenceToken']
  if (leaseId !== undefined && (typeof leaseId !== 'string' || leaseId.trim() === '')) return undefined
  if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs <= 0)) return undefined
  if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt < 0)) return undefined
  if (fenceToken !== undefined && (typeof fenceToken !== 'number' || !Number.isInteger(fenceToken) || fenceToken <= 0)) return undefined
  return {
    pid,
    owner,
    at,
    ...(leaseId !== undefined ? { leaseId } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(fenceToken !== undefined ? { fenceToken } : {}),
  }
}

/** 读锁文件原文：缺失=undefined；其它 IO 失败=STALL/writer-lease-io（不吞分类） */
function readLockRaw(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (errnoOf(err) === 'ENOENT') return undefined
    throw stall('writer-lease-io', `读取锁文件失败：${sanitize(errorMessage(err), lockPath)}`)
  }
}

/** 释放路径用的静默读：任何失败都当「读不到」（release 只做保守删除，不抛） */
function readLockRawQuietly(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, 'utf8')
  } catch {
    return undefined
  }
}

/** 关闭 fd（失败不覆盖原始错误；连接随进程回收） */
function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // 不覆盖原始分类
  }
}

/** 创建锁文件的 IO 失败分类：父目录不存在=路径问题；其余=STALL/io */
function classifyCreateFailure(err: unknown, lockPath: string): Error & ClassifiedError {
  if (errnoOf(err) === 'ENOENT') {
    configInvalid(
      'writer-lease-path-invalid',
      `锁文件父目录不存在：${sanitize(errorMessage(err), lockPath)}`,
    )
  }
  return stall('writer-lease-io', `创建锁文件失败：${sanitize(errorMessage(err), lockPath)}`)
}

/** 构造持有者冲突错误（detail 含持有者 pid/owner/at 及可选 token/expiresAt；message 首段 STALL/writer-lease-held） */
function heldError(holder: LeaseFileContent): Error & ClassifiedError {
  const extra =
    holder.fenceToken !== undefined || holder.expiresAt !== undefined
      ? ` token=${holder.fenceToken ?? '?'} expiresAt=${holder.expiresAt ?? '?'}`
      : ''
  const detail = `台账写者租约已被 pid=${holder.pid} owner=${holder.owner} 持有（at=${holder.at}${extra}）；拒绝并发打开，未覆盖持锁文件`
  return stall('writer-lease-held', detail)
}

/** 原子写入内容到指定临时文件并 fsync（0600）；失败清理临时文件 */
function writeTempSync(tmpPath: string, content: string): void {
  const fd = openSync(tmpPath, 'wx', 0o600)
  try {
    const written = writeSync(fd, content)
    if (written !== Buffer.byteLength(content, 'utf8')) {
      throw new Error(`写入字节数不符（${written}/${Buffer.byteLength(content, 'utf8')}）`)
    }
    fsyncSync(fd)
  } catch (err) {
    closeQuietly(fd)
    try {
      unlinkSync(tmpPath)
    } catch {
      // 忽略清理失败
    }
    throw err
  }
  closeSync(fd)
}

/** 锁内容原子换写：tmp 写入+fsync → 复核原文未变 → rename；原文已变（换手/并发写）或 IO 失败返 false */
function replaceLockContent(lockPath: string, expectedRaw: string, updatedRecord: LeaseFileContent): boolean {
  const tmpPath = `${lockPath}.refresh.${updatedRecord.pid}.${randomUUID()}`
  try {
    writeTempSync(tmpPath, `${JSON.stringify(updatedRecord)}\n`)
    if (readLockRawQuietly(lockPath) !== expectedRaw) {
      unlinkSync(tmpPath)
      return false
    }
    renameSync(tmpPath, lockPath)
    return true
  } catch {
    try {
      unlinkSync(tmpPath)
    } catch {
      // 忽略临时文件清理失败
    }
    return false
  }
}

/** 认主：锁记录带本句柄的 leaseId 且 pid/owner/at 一致（leaseId 每次取锁随机生成，不与他人重合） */
function sameLeaseIdentity(record: LeaseFileContent, lease: LeaseFileContent): boolean {
  return record.leaseId !== undefined && lease.leaseId !== undefined && record.leaseId === lease.leaseId &&
    record.pid === lease.pid && record.owner === lease.owner && record.at === lease.at
}

/**
 * 锁文件镜像刷新（task-184 兜底 worker 代续期时调用；§10.1）：只续 daemon_kv 会让 expiresAt 镜像陈旧到被第二启动者
 * 按「TTL 过期」清掉活写者的锁。以 leaseId+pid 认主后原子换写；缺锁/他锁/换手/IO 失败 → false（权威仍是 daemon_kv）。
 */
export function refreshWriterLeaseMirror(
  dbPath: string,
  expected: { readonly leaseId: string; readonly pid: number },
  next: { readonly expiresAt: number; readonly fenceToken?: number; readonly ttlMs?: number },
): boolean {
  const lockPath = writerLeasePath(dbPath)
  const current = readLockRawQuietly(lockPath) ?? '' // 缺锁 → 空串 → 解析失败 → false
  const holder = parseLeaseRecord(current)
  if (holder === undefined || holder.leaseId !== expected.leaseId || holder.pid !== expected.pid) return false
  return replaceLockContent(lockPath, current, {
    ...holder,
    ...(next.ttlMs !== undefined ? { ttlMs: next.ttlMs } : {}),
    expiresAt: next.expiresAt,
    ...(next.fenceToken !== undefined ? { fenceToken: next.fenceToken } : {}),
  })
}

/** 把已写入的锁包装成句柄：release/refresh 均认主（逐字等于上次写入，或同一 leaseId）后才动锁（不误伤他人锁） */
function makeLease(
  dbPath: string,
  lockPath: string,
  initialRecord: LeaseFileContent,
  initialRaw: string,
): WriterLease {
  let released = false
  let currentRecord = initialRecord
  let writtenRaw = initialRaw
  /** 锁原文仍属本句柄时返回其记录：逐字等于上次写入，或带本句柄 leaseId（兜底 worker 改写过 expiresAt/fenceToken） */
  const ownedByUs = (raw: string): LeaseFileContent | undefined => {
    if (raw === writtenRaw) return currentRecord
    const parsed = parseLeaseRecord(raw)
    return parsed !== undefined && sameLeaseIdentity(parsed, currentRecord) ? parsed : undefined
  }
  const lease: WriterLease = {
    dbPath,
    lockPath,
    pid: initialRecord.pid,
    owner: initialRecord.owner,
    acquiredAt: initialRecord.at,
    ...(initialRecord.leaseId !== undefined ? { leaseId: initialRecord.leaseId } : {}),
    get ttlMs(): number | undefined {
      return currentRecord.ttlMs
    },
    get expiresAt(): number | undefined {
      return currentRecord.expiresAt
    },
    refresh(next: { readonly expiresAt: number; readonly fenceToken?: number; readonly ttlMs?: number }): boolean {
      if (released) return false
      const current = readLockRawQuietly(lockPath)
      const base = current === undefined ? undefined : ownedByUs(current)
      if (current === undefined || base === undefined) return false
      const updatedRecord: LeaseFileContent = {
        ...base,
        ...(next.ttlMs !== undefined ? { ttlMs: next.ttlMs } : {}),
        expiresAt: next.expiresAt,
        ...(next.fenceToken !== undefined ? { fenceToken: next.fenceToken } : {}),
      }
      if (!replaceLockContent(lockPath, current, updatedRecord)) return false
      currentRecord = updatedRecord
      writtenRaw = `${JSON.stringify(updatedRecord)}\n`
      return true
    },
    release(): boolean {
      // 防旧 handle 误删同毫秒重取的新锁（同 pid/owner/at 时内容会逐字相同——新 handle 的 leaseId 不同，认主即拒）
      if (released) return false
      released = true
      const current = readLockRawQuietly(lockPath)
      if (current === undefined || ownedByUs(current) === undefined) return false
      try {
        unlinkSync(lockPath)
        return true
      } catch {
        // 只删自己的锁：删除失败（IO/竞态）不抛、返回 false，残留由死 pid/TTL 清理兜底
        return false
      }
    },
  }
  return lease
}

/**
 * 取台账写者租约（排他创建 `<db>.writer.lock`）。
 *
 * 接管判定（满足其一即可清理一次旧锁重试）：
 *   1. 旧持锁进程已死（`!isPidAlive(holder.pid)`）；
 *   2. 旧持锁带 `expiresAt` 且 TTL 已过期（`now > holder.expiresAt`，支持卡死/分区进程安全接管）。
 * 否则（存活且未过期）一律 `STALL/writer-lease-held` 拒启（不覆盖）。
 */
export function acquireWriterLease(
  dbPath: string,
  owner: string,
  opts?: AcquireWriterLeaseOptions,
): WriterLease {
  if (typeof owner !== 'string' || owner.trim() === '') {
    configInvalid('writer-lease-owner-invalid', 'owner 必须是非空字符串')
  }
  const ttlMs = opts?.ttlMs === undefined ? undefined : assertValidTtlMs(opts.ttlMs)
  const clock = opts?.clock ?? ((): number => Date.now())
  const aliveCheck = opts?.isPidAlive ?? isProcessAlive
  const pid = opts?.pid ?? process.pid
  if (!Number.isInteger(pid) || pid <= 0) {
    configInvalid('writer-lease-pid-invalid', `pid 须为正整数，实得 ${String(pid)}`)
  }
  const target = resolveLedgerPath(dbPath)
  const lockPath = `${target}.writer.lock`
  const at = clock()
  const record: LeaseFileContent = {
    pid,
    owner,
    at,
    ...(opts?.leaseId !== undefined ? { leaseId: opts.leaseId } : {}),
    ...(ttlMs !== undefined ? { ttlMs, expiresAt: at + ttlMs } : {}),
  }
  const writtenRaw = `${JSON.stringify(record)}\n`
  /** 死 pid / 过期锁只清理一次：防止两个新写者在同一把旧锁上互相删除 */
  let cleanedStaleLock = false

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    let fd: number
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (err) {
      if (errnoOf(err) !== 'EEXIST') throw classifyCreateFailure(err, lockPath)
      // —— 已有锁：判持有者生死与 TTL 是否过期 ——
      const raw = readLockRaw(lockPath)
      if (raw === undefined) continue // 竞态：锁在 EEXIST 后消失，重试创建
      const holder = parseLeaseRecord(raw)
      if (holder === undefined) {
        throw stall(
          'writer-lease-unreadable',
          `锁文件存在但内容不可解析（pid/owner/at 非法）：${sanitize(raw.trim(), lockPath)}；` +
            '拒绝自动清理无法证明死亡的锁（fail-closed）',
        )
      }
      const now = clock()
      const ttlExpired = holder.expiresAt !== undefined && now > holder.expiresAt
      if (!ttlExpired && aliveCheck(holder.pid)) throw heldError(holder)
      if (cleanedStaleLock) {
        throw stall(
          'writer-lease-contended',
          `已清理一次旧锁（pid=${holder.pid} owner=${holder.owner}）后仍被占用；` +
            '不再二次清理（避免与新写者互删）',
        )
      }
      cleanedStaleLock = true
      // 清理前复核内容未被换手：内容变了就回循环重新判（不删别人的新锁）
      const again = readLockRaw(lockPath)
      if (again === undefined) continue
      if (again !== raw) continue
      try {
        unlinkSync(lockPath)
      } catch (unlinkErr) {
        if (errnoOf(unlinkErr) !== 'ENOENT') {
          throw stall(
            'writer-lease-io',
            `清理旧锁失败：${sanitize(errorMessage(unlinkErr), lockPath)}`,
          )
        }
      }
      continue
    }

    // —— 赢家：写内容 → fsync → 关闭 ——
    try {
      const written = writeSync(fd, writtenRaw)
      if (written !== Buffer.byteLength(writtenRaw, 'utf8')) {
        throw new Error(`写入字节数不符（${written}/${Buffer.byteLength(writtenRaw, 'utf8')}）`)
      }
      fsyncSync(fd)
    } catch (err) {
      closeQuietly(fd)
      try {
        unlinkSync(lockPath)
      } catch {
        // 刚创建的锁清理失败：不覆盖原始 IO 分类；残留由下次启动处理
      }
      throw stall('writer-lease-io', `写入锁内容失败：${sanitize(errorMessage(err), lockPath)}`)
    }
    try {
      closeSync(fd)
    } catch (err) {
      try {
        unlinkSync(lockPath)
      } catch {
        // 同上：不覆盖原始 IO 分类
      }
      throw stall('writer-lease-io', `关闭锁文件失败：${sanitize(errorMessage(err), lockPath)}`)
    }
    return makeLease(target, lockPath, record, writtenRaw)
  }

  throw stall('writer-lease-contended', `重试 ${MAX_ACQUIRE_ATTEMPTS} 轮仍未能取得写者租约`)
}

/**
 * 打开**受跨进程围栏约束**的台账写者：
 *   1. 取 OS 锁文件租约（含 TTL/leaseId；活且未过期写者直接 `STALL/writer-lease-held` 拒）；
 *   2. 打开 SQLite 并迁移；
 *   3. 在 `BEGIN IMMEDIATE` 事务内认领严格单调递增 `FenceToken`（持久化到 `daemon_kv`）并刷新锁文件；
 *   4. 返回 `FencedLedger`（extends `Ledger`）：全部 SQLite 写口自动在事务内校验当前代次，
 *      旧代次/过期/已释放写一律 fail-closed 回滚；`close()` 先在库内标记释放（不降代次）→ 关库 → 删锁。
 */
export function openLedgerWriter(
  dbPath: string,
  owner: string = `writer:${process.pid}`,
  opts?: OpenLedgerWriterOptions,
): FencedLedger {
  const ttlMs = assertValidTtlMs(opts?.ttlMs ?? DEFAULT_WRITER_LEASE_TTL_MS)
  const clock = opts?.clock ?? ((): number => Date.now())
  const aliveCheck = opts?.isPidAlive ?? isProcessAlive
  const pid = opts?.pid ?? process.pid
  const leaseId = randomUUID()
  // task-174：openLedger（含大库 migrate + events 哈希链启动期同步全量校验）期间不预先写入可过期 TTL——
  // 期间由存活 pid 保护互斥（崩溃仍可按死 pid 接管），待开库完成并认领 FenceToken 后再原子写入 ttlMs/expiresAt，
  // 消除「大库打开 > TTL」导致锁文件在认领前提前过期的启动竞态。
  // task-175 注：这条启动期**同步**全量校验缺省保留（拒开坏链的 fail-closed 面；此时 API 尚未监听，不在探测路径上）；
  // 运行期 liveness 探针的全量回退另走 verifyEventsChainAsync 后台分批——两条路径，勿混为一谈。
  // task-177：常驻 serve 显式传 chainVerification='checkpoint-first'（检查点有效即 delta、不做同步全量；坏链仍在
  // 任何模式下拒开——docs/quality/writer-fencing.md §9.2）；缺省调用方语义不变。
  const timing = opts?.onTiming
  let phaseStartedAt = performance.now()
  const lease = acquireWriterLease(dbPath, owner, { leaseId, clock, isPidAlive: aliveCheck, pid })
  timing?.('writer-lease', performance.now() - phaseStartedAt)
  let ledger: Ledger
  try {
    ledger = openLedger(lease.dbPath, {
      ...(opts?.chainVerification !== undefined ? { chainVerification: opts.chainVerification } : {}),
      ...(timing !== undefined ? { onTiming: timing } : {}),
    })
  } catch (err) {
    lease.release()
    if (isClassifiedError(err)) throw err
    throw stall(
      'db-open-failed',
      `台账打开/迁移失败：${sanitize(errorMessage(err), lease.dbPath)}；本次写者租约已释放`,
    )
  }

  let grant
  try {
    const claimed = claimWriterFence(ledger.db, {
      owner,
      pid,
      leaseId,
      ttlMs,
      clock,
      isPidAlive: aliveCheck,
    })
    grant = claimed.grant
    const refreshed = lease.refresh?.({ ttlMs, expiresAt: grant.expiresAt, fenceToken: grant.token })
    if (refreshed === false) {
      releaseWriterFence(ledger.db, { fenceToken: grant.token, leaseId })
      throw stall(
        'writer-lease-contended',
        `认领写者围栏（token=${grant.token}）后刷新锁文件失败（锁已被外部修改或移除），fail-closed 拒绝启动`,
      )
    }
  } catch (err) {
    try {
      ledger.close()
    } catch {
      // 不覆盖原始围栏错误
    }
    lease.release()
    throw err
  }

  return wrapFencedLedger({
    ledger,
    initialGrant: grant,
    clock,
    onRenewCommitted: (renewed) => {
      lease.refresh?.({ expiresAt: renewed.expiresAt, fenceToken: renewed.token })
    },
    onCloseReleaseLock: () => {
      lease.release()
    },
  })
}
