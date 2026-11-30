/**
 * fencing/types —— 跨进程写者围栏（FenceToken / TTL / 事务内代次校验）公共类型
 *
 * 依据：
 *   - docs/quality/reviews/2026-11-28/00-overall-review.md §2.1 P0-07（跨进程写者 fencing）；
 *   - docs/sentinel-logs/全面Review拆分-2026-11-28.md §2.3 ARCH-01；
 *   - docs/80-技术细节-StudioNext运行时与公共接口.md §6.2 TS-PORT-AUTH-04 / §8.5 / §8.6。
 *
 * 边界：本模块纯类型与常量声明，不改契约冻结面（packages/contract 零变更），不改 schema
 * 版本（复用既有的 daemon_kv 表持久化单调 FenceToken，LATEST_VERSION 不变）。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { Ledger, OpenLedgerTimingPhase } from '../ledger.ts'
import type { EventsChainVerificationMode } from '../events-chain.ts'

/** daemon_kv 保留键：持久化当前权威写者代次（禁止外部经 kvSet 直接覆盖） */
export const WRITER_FENCE_KV_KEY = '__writer_fence__'

/**
 * 默认写者租约 TTL（120s；task-178 由 30s 上调；调用方/测试可覆盖，必须为正整数）。
 *
 * 依据 docs/quality/writer-fencing.md §7.1：心跳续期与主循环同在一个事件循环上，同步阻塞会同时冻结两者；
 * 续期周期 TTL/3，最坏可容忍的事件循环停顿 ≈ TTL − 周期（30s→约 20s，现场 loop-lag 尖峰 59.7s 即自杀；
 * 120s→约 80s）。过期/旧代次仍 fail-closed，并发安全不依赖 TTL 大小。
 */
export const DEFAULT_WRITER_LEASE_TTL_MS = 120_000

/** 单调递增写者代次（每次新写者取锁/接管严格 +1，永不回退或归零） */
export type FenceToken = number

/** 写者围栏授权快照（内存与跨写口传递的只读凭证） */
export interface WriterFenceGrant {
  /** 单调递增代次（1, 2, 3, ...） */
  readonly token: FenceToken
  /** 本次取锁的唯一租约 id（区分同 pid 重开） */
  readonly leaseId: string
  /** 持有者标识（如 writer:<pid> / daemon:serve / cli:*） */
  readonly owner: string
  /** 持有者 OS pid */
  readonly pid: number
  /** 取锁时刻（epoch ms） */
  readonly acquiredAt: number
  /** 最近一次续期时刻（epoch ms；首次等于 acquiredAt） */
  readonly renewedAt: number
  /** 租约 TTL（ms） */
  readonly ttlMs: number
  /** 到期时刻（epoch ms；续期时单调不减，防墙钟回拨） */
  readonly expiresAt: number
  /** 同一代次内的单调续期序号（0 起，每次 renew +1） */
  readonly renewSeq: number
}

/** 持久化在 SQLite daemon_kv 的完整围栏状态（优雅关库置 released=true 但保留 token 单调水位） */
export interface PersistedWriterFence extends WriterFenceGrant {
  readonly released: boolean
}

/**
 * 跨写口共享的围栏校验器（SQLite / 平台网关 / 公司 git 共用同源接口）：
 *   - `assertCurrent(op?)`：fail-closed 校验当前持久代次仍等于本写者且未过期；
 *   - `renew()`：仅当前权威且未过期写者可续期；旧代次/已过期/已释放一律拒；
 *   - `currentGrant()`：本写者最近一次已确认的授权快照。
 */
export interface WriterFenceVerifier {
  currentGrant(): WriterFenceGrant
  assertCurrent(op?: string): WriterFenceGrant
  renew(): WriterFenceGrant
  isReleased(): boolean
}

/** 打开受围栏约束台账的可选参数（缺省向后兼容旧 `openLedgerWriter(dbPath, owner?)` 调用） */
export interface OpenLedgerWriterOptions {
  /** 租约 TTL（ms；缺省 `DEFAULT_WRITER_LEASE_TTL_MS`=120_000；必须为正整数） */
  readonly ttlMs?: number
  /** 时钟注入（缺省 Date.now；用于确定性 TTL/过期/接管测试） */
  readonly clock?: () => number
  /** 进程存活探针注入（缺省 process.kill(pid, 0)；用于模拟进程崩溃/双实例测试） */
  readonly isPidAlive?: (pid: number) => boolean
  /** 写者 pid 覆盖（仅测试同进程模拟双 daemon 实例用；缺省 process.pid） */
  readonly pid?: number
  /**
   * 开库事件链校验模式透传（task-177；docs/quality/writer-fencing.md §9.2）：缺省 `'full'`＝同步全量（拒开坏链）；
   * 常驻 serve 传 `'checkpoint-first'`＝检查点有效即 delta，全量复核转 liveness 后台（复核完成前不宣 ok）。
   */
  readonly chainVerification?: EventsChainVerificationMode
  /** 开库分段计时回调（含 `'writer-lease'` 取租约段；缺省不调用——零输出变化） */
  readonly onTiming?: (phase: OpenLedgerTimingPhase | 'writer-lease', ms: number) => void
}

/** 受跨进程围栏保护的台账句柄（extends Ledger：既有调用方零改动兼容） */
export interface FencedLedger extends Ledger {
  /** 本写者持有的围栏校验与续期句柄 */
  readonly writerFence: WriterFenceVerifier
  /**
   * 在单个 SQLite 事务内校验当前 fence 代次并执行写闭包：
   *   - 顶层调用使用 `BEGIN IMMEDIATE` 获取写锁后读 `daemon_kv` 校验代次；
   *   - 若连接已在外部 `BEGIN` 事务中，使用 `SAVEPOINT` + 强制写锁升级探针检测 `BEGIN` 后代次变化；
   *   - 旧代次/过期/已释放一律回滚并抛出 `STALL/writer-fence-*`（fail-closed，零覆盖）。
   */
  runFencedTransaction<T>(fn: (db: DatabaseSync, grant: WriterFenceGrant) => T, op?: string): T
}
