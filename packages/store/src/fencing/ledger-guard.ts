/**
 * fencing/ledger-guard —— SQLite 台账全写口事务围栏包装器（ARCH-01 / P0-07）
 *
 * 定位：`openLedgerWriter` 产出的 `FencedLedger` 经本模块把 `Ledger` 上全部写方法收口到
 * `runFencedTransaction`——每次写入在 SQLite 事务内校验当前 `FenceToken` 未过期、未换代、未释放；
 * 旧代次写（含外部 `BEGIN` 后 token 变化）一律 fail-closed 回滚，绝不静默覆盖。
 *
 * 附加防线：
 *   - `kvSet` 禁止外部写入保留键 `__writer_fence__`（防绕过围栏直接改写代次）；
 *   - `writerFenceOf(ledger)` 提供统一提取口（穿透 `outbound-gate` 的 `Proxy` 包装）。
 */
import type { DatabaseSync } from 'node:sqlite'
import { configInvalid } from '@studio-next/contract'
import type { Ledger } from '../ledger.ts'
import {
  assertFenceInTransaction,
  fenceStall,
  releaseWriterFence,
  renewWriterFence,
  runFencedTransaction,
  type ExpectedFenceIdentity,
} from './fence.ts'
import {
  WRITER_FENCE_KV_KEY,
  type FencedLedger,
  type WriterFenceGrant,
  type WriterFenceVerifier,
} from './types.ts'

/**
 * `Ledger` 接口上的全部写方法集合（穷尽列表；读方法直通不加写事务开销）。
 * 新增台账写方法时须同步登记于此，测试面做方法覆盖断言防漏网。
 */
export const LEDGER_WRITE_METHODS: ReadonlySet<string> = new Set<string>([
  'appendEvent',
  'insertWorkRecord',
  'endWorkRecord',
  'insertSession',
  'endSession',
  'syncCompany',
  'upsertTicketMirror',
  'replaceTodoQueue',
  'appendPersonnelEvent',
  'appendBudget',
  'upsertJob',
  'markRan',
  'removeJob',
  'kvSet',
  'insertCandidate',
  'transitionCandidate',
  'updateVerification',
  'upsertLedgerEntry',
  'insertReport',
  'pruneTicketMirrors',
  'appendProbeRun',
  'enqueueHrSync',
  'claimHrSync',
  'completeHrSync',
  'failHrSync',
  'releaseHrSyncFailed',
  'resetStaleHrSyncApplying',
  'setPersonStatus',
  'appendPriceSnapshot',
  'upsertUsageDaily',
  'replaceUsageDaily',
  'appendCostDaily',
])

export interface WrapFencedLedgerInput {
  readonly ledger: Ledger
  readonly initialGrant: WriterFenceGrant
  readonly clock: () => number
  readonly onRenewCommitted?: (grant: WriterFenceGrant) => void
  readonly onCloseReleaseLock: () => void
}

/** 构造受围栏保护的 `FencedLedger`（所有 SQLite 写口自动进事务内代次校验） */
export function wrapFencedLedger(input: WrapFencedLedgerInput): FencedLedger {
  const { ledger, clock } = input
  const db: DatabaseSync = ledger.db
  let latestGrant: WriterFenceGrant = input.initialGrant
  let released = false
  let closed = false

  const expected: ExpectedFenceIdentity = {
    fenceToken: input.initialGrant.token,
    leaseId: input.initialGrant.leaseId,
  }

  const assertNotClosed = (op?: string): void => {
    if (closed || released) {
      throw fenceStall(
        'writer-fence-released',
        `写者租约已关闭/释放（token=${expected.fenceToken}${op === undefined ? '' : ` op=${op}`}），fail-closed 拒绝操作`,
      )
    }
  }

  const writerFence: WriterFenceVerifier = {
    currentGrant(): WriterFenceGrant {
      return latestGrant
    },
    assertCurrent(op?: string): WriterFenceGrant {
      assertNotClosed(op)
      // 在 SQLite 事务内校验权威持久态（顶层使用 BEGIN IMMEDIATE，嵌套使用 SAVEPOINT）
      const confirmed = runFencedTransaction(db, expected, clock, (_txDb, grant) => grant, op ?? 'assertCurrent')
      latestGrant = confirmed
      return confirmed
    },
    renew(): WriterFenceGrant {
      assertNotClosed('renew')
      const renewed = renewWriterFence(db, expected, latestGrant.ttlMs, clock, input.onRenewCommitted)
      latestGrant = renewed
      return renewed
    },
    isReleased(): boolean {
      return released || closed
    },
  }

  const fencedTx = <T>(fn: (txDb: DatabaseSync, grant: WriterFenceGrant) => T, op?: string): T => {
    assertNotClosed(op)
    return runFencedTransaction(
      db,
      expected,
      clock,
      (txDb, grant) => {
        latestGrant = grant
        return fn(txDb, grant)
      },
      op,
    )
  }

  const close = (): void => {
    if (closed) return
    // 先尝试在库内标记优雅释放（保留 token 水位；已被接管则不覆盖），再关库，最后释放锁文件
    try {
      releaseWriterFence(db, expected)
    } catch {
      // 库状态异常时不阻断关库；锁释放仍遵循「关库成功才释锁」
    }
    released = true
    ledger.close()
    closed = true
    input.onCloseReleaseLock()
  }

  const base = ledger as unknown as Record<string, unknown>
  const wrapped: Record<string, unknown> = {
    ...base,
    writerFence,
    runFencedTransaction: fencedTx,
    close,
  }

  for (const methodName of LEDGER_WRITE_METHODS) {
    const original = base[methodName]
    if (typeof original !== 'function') continue
    const fn = original as (...args: unknown[]) => unknown
    wrapped[methodName] = (...args: unknown[]): unknown => {
      if (methodName === 'kvSet' && args[0] === WRITER_FENCE_KV_KEY) {
        configInvalid(
          'writer-fence-reserved-key',
          `kv 键 ${WRITER_FENCE_KV_KEY} 为跨进程写者围栏保留键，禁止外部直接覆写`,
        )
      }
      assertNotClosed(methodName)
      return runFencedTransaction(
        db,
        expected,
        clock,
        (_txDb, grant) => {
          latestGrant = grant
          return fn.apply(ledger, args)
        },
        methodName,
      )
    }
  }

  return wrapped as unknown as FencedLedger
}

/**
 * 从任意 `Ledger`（含被 `createStoreWriteGuard` 等 Proxy 包装的句柄）安全提取 `WriterFenceVerifier`。
 * 非 `openLedgerWriter` 打开的句柄（如只读/旧单测直调 `openLedger`）返回 `undefined`。
 */
export function writerFenceOf(ledger: Ledger | undefined): WriterFenceVerifier | undefined {
  if (ledger === undefined) return undefined
  const candidate = (ledger as Partial<FencedLedger>).writerFence
  if (
    candidate !== undefined &&
    typeof candidate.assertCurrent === 'function' &&
    typeof candidate.renew === 'function' &&
    typeof candidate.currentGrant === 'function'
  ) {
    return candidate
  }
  return undefined
}

export { assertFenceInTransaction }
