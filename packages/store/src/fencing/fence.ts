/**
 * fencing/fence —— 持久化单调 FenceToken 状态机与 SQLite 事务内代次校验（ARCH-01 / P0-07）
 *
 * 依据：
 *   - docs/80 §6.2 TS-PORT-AUTH-04（WriterLeasePort：单调 FenceToken + TTL 续期 + 旧代次拒写）；
 *   - docs/80 §8.5（跨进程围栏：旧写者禁续期/禁写 → 新代次激活 → 安全接管）；
 *   - docs/80 §8.6（防墙钟回拨：expiresAt 单调下界 + 单调 token）。
 *
 * 关键不变量（任一被变异破坏，单测与集成测必须转红）：
 *   1. **单调递增**：每次 claim（首开/优雅重开/崩溃接管/TTL 过期接管）严格 `token = prev.token + 1`；
 *   2. **事务内写锁校验**：`assertFenceInTransaction` 先执行无害 UPDATE 强制 SQLite 获取写锁
 *      （若外部 `BEGIN DEFERRED` 后其他进程已换代，WAL 写升级立即报忙/快照冲突并映射为
 *      `STALL/writer-fence-stale`），再在写锁内回读 `daemon_kv['__writer_fence__']` 校验
 *      `token`、`leaseId`、`!released` 与 `now <= expiresAt`；
 *   3. **旧代次拒续期**：`renewWriterFence` 在 `BEGIN IMMEDIATE` 内执行同款校验，旧代次或已过期
 *      租约一律拒续（不覆写 `daemon_kv`、不刷新锁文件）；
 *   4. **优雅释放不降代次、不误伤新写者**：`releaseWriterFence` 仅当 `token` 与 `leaseId` 仍属于
 *      自己时置 `released=true`，保留 `token` 水位供下任递增。
 */
import type { DatabaseSync } from 'node:sqlite'
import { configInvalid, type ClassifiedError } from '@studio-next/contract'
import {
  WRITER_FENCE_KV_KEY,
  type FenceToken,
  type PersistedWriterFence,
  type WriterFenceGrant,
} from './types.ts'

const KV_GET_FENCE_SQL = 'SELECT value FROM daemon_kv WHERE key = ?'
const KV_SET_FENCE_SQL =
  'INSERT INTO daemon_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
const KV_TOUCH_FENCE_SQL = 'UPDATE daemon_kv SET value = value WHERE key = ?'

let savepointCounter = 0

/** 构造 STALL 分类错误（与 writer-lease.ts 同风格，无本机路径泄露） */
export function fenceStall(subcause: string, detail: string): Error & ClassifiedError {
  const err = new Error(`STALL/${subcause}：${detail}`) as Error & ClassifiedError
  err.category = 'STALL'
  err.subcause = subcause
  err.detail = detail
  return err
}

/** 校验 TTL 参数合法性（正有限整数 ms） */
export function assertValidTtlMs(ttlMs: number): number {
  if (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs <= 0) {
    configInvalid('writer-lease-ttl-invalid', `ttlMs 须为正整数毫秒，实得 ${String(ttlMs)}`)
  }
  return ttlMs
}

/** 解析持久化的围栏 JSON（畸形/缺字段/类型不符 → undefined，调用方 fail-closed） */
export function parsePersistedFence(raw: string): PersistedWriterFence | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const o = parsed as Record<string, unknown>
  const token = o['token']
  const leaseId = o['leaseId']
  const owner = o['owner']
  const pid = o['pid']
  const acquiredAt = o['acquiredAt']
  const renewedAt = o['renewedAt']
  const ttlMs = o['ttlMs']
  const expiresAt = o['expiresAt']
  const renewSeq = o['renewSeq']
  const released = o['released']
  if (typeof token !== 'number' || !Number.isInteger(token) || token <= 0) return undefined
  if (typeof leaseId !== 'string' || leaseId.trim() === '') return undefined
  if (typeof owner !== 'string' || owner.trim() === '') return undefined
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
  if (typeof acquiredAt !== 'number' || !Number.isFinite(acquiredAt) || acquiredAt < 0) return undefined
  if (typeof renewedAt !== 'number' || !Number.isFinite(renewedAt) || renewedAt < 0) return undefined
  if (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs <= 0) return undefined
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt < 0) return undefined
  if (typeof renewSeq !== 'number' || !Number.isInteger(renewSeq) || renewSeq < 0) return undefined
  if (typeof released !== 'boolean') return undefined
  return { token, leaseId, owner, pid, acquiredAt, renewedAt, ttlMs, expiresAt, renewSeq, released }
}

/** 读取 daemon_kv 中的持久围栏；缺键返 null；内容损坏抛 STALL/writer-fence-corrupt（fail-closed） */
export function readPersistedFence(db: DatabaseSync): PersistedWriterFence | null {
  const row = db.prepare(KV_GET_FENCE_SQL).get(WRITER_FENCE_KV_KEY) as { value?: unknown } | undefined
  if (row === undefined) return null
  if (typeof row.value !== 'string') {
    throw fenceStall('writer-fence-corrupt', 'daemon_kv 写者围栏记录非字符串（fail-closed）')
  }
  const parsed = parsePersistedFence(row.value)
  if (parsed === undefined) {
    throw fenceStall('writer-fence-corrupt', 'daemon_kv 写者围栏记录不可解析或字段非法（fail-closed）')
  }
  return parsed
}

function writePersistedFence(db: DatabaseSync, record: PersistedWriterFence): void {
  db.prepare(KV_SET_FENCE_SQL).run(WRITER_FENCE_KV_KEY, JSON.stringify(record))
}

function toGrant(record: PersistedWriterFence): WriterFenceGrant {
  return {
    token: record.token,
    leaseId: record.leaseId,
    owner: record.owner,
    pid: record.pid,
    acquiredAt: record.acquiredAt,
    renewedAt: record.renewedAt,
    ttlMs: record.ttlMs,
    expiresAt: record.expiresAt,
    renewSeq: record.renewSeq,
  }
}

function safeRollback(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec('ROLLBACK')
  } catch {
    // 事务已回滚或连接已关：不覆盖原始错误
  }
}

function safeRollbackSavepoint(db: DatabaseSync, sp: string): void {
  try {
    db.exec(`ROLLBACK TO ${sp}`)
    db.exec(`RELEASE ${sp}`)
  } catch {
    // 不覆盖原始错误
  }
}

/** SQLite WAL 写锁升级遇到并发换代（SQLITE_BUSY / snapshot conflict）→ 归类为 stale */
function isSqliteWriteConflict(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown }
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : ''
  return (
    e.code === 'ERR_SQLITE_ERROR' &&
    (e.errcode === 5 || e.errcode === 517 || msg.includes('database is locked') || msg.includes('busy'))
  )
}

export interface ClaimWriterFenceInput {
  readonly owner: string
  readonly pid: number
  readonly leaseId: string
  readonly ttlMs: number
  readonly clock: () => number
  readonly isPidAlive: (pid: number) => boolean
}

export interface ClaimWriterFenceResult {
  readonly grant: WriterFenceGrant
  /** 若本次属于崩溃/TTL 过期接管，记录被接管的前任快照 */
  readonly takeoverFrom?: PersistedWriterFence
}

/**
 * 在 SQLite `BEGIN IMMEDIATE` 事务内原子认领新写者代次：
 *   - 现有活跃未过期且进程存活的持有者 → 拒（STALL/writer-lease-held）；
 *   - 无前任 / 前任已优雅释放 / 前任 TTL 过期 / 前任进程已死 → token = prev.token + 1。
 */
export function claimWriterFence(db: DatabaseSync, input: ClaimWriterFenceInput): ClaimWriterFenceResult {
  const ttlMs = assertValidTtlMs(input.ttlMs)
  db.exec('BEGIN IMMEDIATE')
  try {
    const now = input.clock()
    const prev = readPersistedFence(db)
    let takeoverFrom: PersistedWriterFence | undefined
    if (prev !== null && !prev.released) {
      const expired = now > prev.expiresAt
      const alive = input.isPidAlive(prev.pid)
      if (!expired && alive) {
        throw fenceStall(
          'writer-lease-held',
          `台账写者围栏已被 pid=${prev.pid} owner=${prev.owner} token=${prev.token} 持有（expiresAt=${prev.expiresAt}）；拒绝并发写入`,
        )
      }
      takeoverFrom = prev
    }
    const nextToken: FenceToken = (prev?.token ?? 0) + 1
    const next: PersistedWriterFence = {
      token: nextToken,
      leaseId: input.leaseId,
      owner: input.owner,
      pid: input.pid,
      acquiredAt: now,
      renewedAt: now,
      ttlMs,
      expiresAt: now + ttlMs,
      renewSeq: 0,
      released: false,
    }
    writePersistedFence(db, next)
    db.exec('COMMIT')
    return takeoverFrom === undefined ? { grant: toGrant(next) } : { grant: toGrant(next), takeoverFrom }
  } catch (err) {
    safeRollback(db)
    throw err
  }
}

export interface ExpectedFenceIdentity {
  readonly fenceToken: FenceToken
  readonly leaseId: string
}

/**
 * 事务内代次校验（必须在已开启的事务或 SAVEPOINT 内调用）：
 *   1. 先通过 `UPDATE daemon_kv SET value = value WHERE key = '__writer_fence__'` 强制持有
 *      SQLite 写锁，防止 `BEGIN DEFERRED` 旧读快照绕过新代次检测；
 *   2. 在写锁内回读持久围栏，逐项核验：存在、未释放、token 匹配、leaseId 匹配、未超 TTL；
 *   3. 任一不过立即抛 `STALL/writer-fence-*`（fail-closed）。
 */
export function assertFenceInTransaction(
  db: DatabaseSync,
  expected: ExpectedFenceIdentity,
  now: number,
  op?: string,
): WriterFenceGrant {
  const opTag = op === undefined ? '' : ` op=${op}`
  try {
    db.prepare(KV_TOUCH_FENCE_SQL).run(WRITER_FENCE_KV_KEY)
  } catch (err) {
    if (isSqliteWriteConflict(err)) {
      throw fenceStall(
        'writer-fence-stale',
        `写者围栏事务写锁升级冲突（疑似 BEGIN 后外部换代；expectedToken=${expected.fenceToken}${opTag}），fail-closed 拒绝写入`,
      )
    }
    throw err
  }
  const current = readPersistedFence(db)
  if (current === null) {
    throw fenceStall(
      'writer-fence-missing',
      `持久化写者围栏记录缺失（expectedToken=${expected.fenceToken}${opTag}），fail-closed 拒绝写入`,
    )
  }
  if (current.token !== expected.fenceToken || current.leaseId !== expected.leaseId) {
    throw fenceStall(
      'writer-fence-stale',
      `写者代次已过期（expectedToken=${expected.fenceToken} currentToken=${current.token} currentOwner=${current.owner}${opTag}），fail-closed 拒绝覆盖`,
    )
  }
  if (current.released) {
    throw fenceStall(
      'writer-fence-released',
      `写者租约已释放（token=${expected.fenceToken}${opTag}），fail-closed 拒绝写入`,
    )
  }
  if (now > current.expiresAt) {
    throw fenceStall(
      'writer-fence-expired',
      `写者租约 TTL 已过期（token=${expected.fenceToken} expiresAt=${current.expiresAt} now=${now}${opTag}），fail-closed 拒绝写入`,
    )
  }
  return toGrant(current)
}

/**
 * 在受围栏保护的 SQLite 事务内执行闭包：
 *   - 未在事务中 → `BEGIN IMMEDIATE` → `assertFenceInTransaction` → `fn` → `COMMIT`（失败 `ROLLBACK`）；
 *   - 已在外部事务中 → `SAVEPOINT` → `assertFenceInTransaction` → `fn` → `RELEASE`（失败回滚到保存点）。
 */
export function runFencedTransaction<T>(
  db: DatabaseSync,
  expected: ExpectedFenceIdentity,
  clock: () => number,
  fn: (db: DatabaseSync, grant: WriterFenceGrant) => T,
  op?: string,
): T {
  if (!db.isTransaction) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const grant = assertFenceInTransaction(db, expected, clock(), op)
      const result = fn(db, grant)
      db.exec('COMMIT')
      return result
    } catch (err) {
      safeRollback(db)
      throw err
    }
  }
  const sp = `sp_writer_fence_${++savepointCounter}`
  db.exec(`SAVEPOINT ${sp}`)
  try {
    const grant = assertFenceInTransaction(db, expected, clock(), op)
    const result = fn(db, grant)
    db.exec(`RELEASE ${sp}`)
    return result
  } catch (err) {
    safeRollbackSavepoint(db, sp)
    throw err
  }
}

/**
 * 续期写者租约（`BEGIN IMMEDIATE` 原子）：
 *   - 先校验当前代次仍等于 expected、未释放、且 `now <= expiresAt`（旧代次与已过期一律拒续）；
 *   - 推进 `expiresAt = Math.max(current.expiresAt, now + ttlMs)` 与 `renewSeq + 1`；
 *   - 提交成功后可选回调刷新锁文件到期时间。
 */
export function renewWriterFence(
  db: DatabaseSync,
  expected: ExpectedFenceIdentity,
  ttlMs: number,
  clock: () => number,
  onCommitted?: (grant: WriterFenceGrant) => void,
): WriterFenceGrant {
  const validTtl = assertValidTtlMs(ttlMs)
  db.exec('BEGIN IMMEDIATE')
  let updated: PersistedWriterFence
  try {
    const now = clock()
    const current = assertFenceInTransaction(db, expected, now, 'renew')
    updated = {
      ...current,
      renewedAt: now,
      ttlMs: validTtl,
      // 防墙钟回拨（docs/80 §8.6）：同一代次续期后 expiresAt 永不倒退
      expiresAt: Math.max(current.expiresAt, now + validTtl),
      renewSeq: current.renewSeq + 1,
      released: false,
    }
    writePersistedFence(db, updated)
    db.exec('COMMIT')
  } catch (err) {
    safeRollback(db)
    throw err
  }
  const grant = toGrant(updated)
  onCommitted?.(grant)
  return grant
}

/**
 * 优雅释放写者围栏（`close()` 前调用）：
 *   - 仅当持久化记录仍属于 `(token, leaseId)` 且未释放时置 `released = true`；
 *   - 保留 `token` 水位不回退；已被新写者接管时静默不覆盖（返回 false）。
 */
export function releaseWriterFence(db: DatabaseSync, expected: ExpectedFenceIdentity): boolean {
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = readPersistedFence(db)
    if (current === null || current.token !== expected.fenceToken || current.leaseId !== expected.leaseId || current.released) {
      db.exec('ROLLBACK')
      return false
    }
    writePersistedFence(db, { ...current, released: true })
    db.exec('COMMIT')
    return true
  } catch {
    safeRollback(db)
    return false
  }
}
