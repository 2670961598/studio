/**
 * serve/liveness/chain-snapshot —— liveness 探针 events 哈希链摘要读取器（studio-dev-697／785 增量）
 *
 * 自 serve/run.ts 逐字抽出（task-178：run.ts 守 600 行尺寸阈；零行为漂移——日志行/缓存节流/
 * 检查点回退口径与原内联实现相同）。run.ts 只编排生命周期，链摘要状态内聚于本模块。
 *
 * 口径：
 *   - liveness 探针状态（studio-dev-697，docs/17-§2）：tick 前进＋events 哈希链摘要 ——
 *     链摘要按 TTL 节流复算（16 万行全量校验不随每次探测跑；过期=不健康，防旧摘要冒充）。
 *   - 785：链摘要=checkpoint+delta——启动/检查点失效时全量 verify 一次，之后每次只验新增链行
 *     （毫秒级）+ tip 新鲜度；旧前缀由 daemon_kv 检查点 tip 锚定（不宣称每次全量密码学验证，
 *     docs/17-§2 诚实边界；全量 verify 保留给启动/回退/运维命令）。
 */
import { verifyEventsChain, verifyEventsChainDelta, type EventsChainCheckpoint, type FencedLedger } from '@studio-next/store'

const CHAIN_CHECKPOINT_KV_KEY = 'events.chain.checkpoint'
/** 链摘要复算节流 TTL（ms） */
const CHAIN_CACHE_TTL_MS = 120_000

/** 链摘要最大新鲜度（ms；healthz：超过即判不健康，防旧摘要冒充） */
export const CHAIN_MAX_AGE_MS = 10 * 60_000

export type ChainSnapshot = { ok: boolean; events?: number; tipPrefix?: string; checkedAt: number; error?: string; mode?: 'full' | 'delta'; sinceSeq?: number }

/** 构造链摘要读取器（闭包持有节流缓存；每次调用返回缓存或重算后的摘要） */
export function createChainSnapshotReader(ledger: FencedLedger): () => ChainSnapshot {
  let chainSnapshot: ChainSnapshot | undefined
  const readChainCheckpoint = (): EventsChainCheckpoint | undefined => {
    const raw = ledger.kvGet(CHAIN_CHECKPOINT_KV_KEY)
    if (raw === null || raw === '') return undefined
    try {
      const parsed = JSON.parse(raw) as { seq?: unknown; tip?: unknown; events?: unknown }
      if (typeof parsed.seq !== 'number' || typeof parsed.tip !== 'string' || typeof parsed.events !== 'number') return undefined
      return { seq: parsed.seq, tip: parsed.tip, events: parsed.events }
    } catch {
      return undefined
    }
  }
  const writeChainCheckpoint = (checkpoint: EventsChainCheckpoint): void => {
    try {
      ledger.kvSet(CHAIN_CHECKPOINT_KV_KEY, JSON.stringify(checkpoint))
    } catch (err) {
      console.error(`[serve] 链检查点写入失败（不阻断探针）：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const readChainSnapshot = (): ChainSnapshot => {
    const now = Date.now()
    if (chainSnapshot !== undefined && now - chainSnapshot.checkedAt < CHAIN_CACHE_TTL_MS) return chainSnapshot
    try {
      const checkpoint = readChainCheckpoint()
      let report
      let mode: 'full' | 'delta' = 'delta'
      let sinceSeq = 0
      if (checkpoint !== undefined) {
        try {
          report = verifyEventsChainDelta(ledger.db, checkpoint)
          sinceSeq = checkpoint.seq
        } catch {
          // 检查点失效（漂移/丢行/计数不符）→回退全量重算并重写检查点（fail-safe，不猜）
          report = verifyEventsChain(ledger.db)
          mode = 'full'
        }
      } else {
        report = verifyEventsChain(ledger.db)
        mode = 'full'
      }
      writeChainCheckpoint({ seq: report.events, tip: report.tip, events: report.events })
      chainSnapshot = { ok: true, events: report.events, tipPrefix: report.tip.slice(0, 12), checkedAt: now, mode, sinceSeq }
    } catch (err) {
      chainSnapshot = {
        ok: false,
        checkedAt: now,
        error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
      }
    }
    return chainSnapshot
  }
  return readChainSnapshot
}
