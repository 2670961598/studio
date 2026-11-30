/**
 * test/v2/chain/events-chain-open —— task-177：开库链校验模式（verifyEventsChainAtOpen / openLedger(opts)）
 *
 * 依据：docs/quality/writer-fencing.md §9.2（模式表＋安全评估）、§9.3（读取器/health 语义）；
 * 判据不变面 docs/v2/15 §一 SEC-FC-04、docs/v2/01 §三 I-17（链断/内容不符/未覆盖事件 fail-closed）。
 *
 * 覆盖：
 *   1. 缺省＝同步全量（CLI/审计/其他 openLedger 调用方语义不变）：mode=full sinceSeq=0；
 *   2. 检查点有效 → checkpoint-first 开库 mode=delta sinceSeq=检查点 seq，**不做同步全量**——自校准时间比：
 *      chain-verify 段 ≤ 同库同步全量耗时/20 且 ≤100ms 绝对上限（2.4 万行夹具，全量 ≈0.5s、delta ≈2ms）；
 *   3. 检查点陈旧（之后又有新事件）→ delta 覆盖新增行：mode=delta、sinceSeq=检查点 seq、events/tip=链尾；
 *   4. 检查点缺失/非 JSON/字段类型错/锚点不符 → 回落同步全量（mode=full）**并写回检查点**；再开即 delta；
 *   5. 检查点有效但其后链真断 → delta 失败交全量裁决 → 拒开（CONFIG_INVALID＋链 subcause；检查点不被改写）；
 *      缺省模式同样拒开；损坏点在检查点**之前**的旧前缀 → 开库 delta 看不见（由读取器后台全量判负，§9.3）；
 *   6. 检查点编解码：''/null/坏 JSON/类型错 → undefined；serialize↔parse 往返；invalidate → 读回 undefined；
 *   7. openLedgerWriter 透传：四段计时（writer-lease→ledger-open→ledger-migrate→chain-verify）各恰好一次且有序；
 *      chainVerification 缺省仍是 full（其他调用方不隐式放宽）。
 *
 * 变异口径（逐条转红后复原）：
 *   - verifyEventsChainAtOpen 改回无条件全量 → 用例 2/3/5（旧前缀段）/7 转红；
 *   - 回落全量通过后不写检查点 → 用例 4 转红（再开仍 full）；
 *   - delta 抛错时不回落全量直接放行 → 用例 5 转红（坏链带病返回）；
 *   - invalidate 写回 JSON 而非空串 → 用例 6 转红。
 *
 * 隔离：临时目录真文件库；不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { EventRecord } from '@studio-next/contract'
import {
  EVENTS_CHAIN_CHECKPOINT_KV_KEY,
  GENESIS_HASH,
  computeEventHash,
  invalidateEventsChainCheckpoint,
  openLedger,
  openLedgerWriter,
  parseEventsChainCheckpoint,
  readEventsChainCheckpoint,
  serializeEventsChainCheckpoint,
  verifyEventsChain,
  verifyEventsChainDelta,
  writeEventsChainCheckpoint,
  type EventsChainCheckpoint,
  type EventsChainReport,
  type Ledger,
  type OpenLedgerTimingPhase,
} from '../../../src/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempPath(tag: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `events-chain-open-${tag}-`))
  dirs.push(dir)
  return path.join(dir, 'ledger.sqlite')
}

let n = 0
function record(): EventRecord {
  n += 1
  return {
    id: `01J${String(n).padStart(23, '0')}`,
    ts: 1_700_000_000_000 + n,
    company: 'demo',
    issue: 'T-177',
    event: 'HEARTBEAT',
    actor: 'daemon',
    attempt: 1,
    level: 1,
    dept: 'departments/工程部',
    tokens: { input: 0 },
  }
}

/**
 * 批量造链（夹具）：与 appendEvent 同一写法（先链行、prev=链尾、hash=computeEventHash；事件行列序同
 * INSERT_EVENT_SQL、tokens 同 canonical 形），只把 prepare 提到循环外并合成单事务——appendEvent 逐条
 * prepare 在 6 万行量级要十几秒。夹具自证：任何用例前 verifyEventsChain 必须通过。
 */
function bulkAppend(ledger: Ledger, count: number): string[] {
  const insChain = ledger.db.prepare('INSERT INTO events_chain (event_id, prev_hash, hash, created_at) VALUES (?, ?, ?, ?)')
  const insEvent = ledger.db.prepare(
    'INSERT INTO events (id, ts, company, issue, event, actor, attempt, level, dept, correlation_id, causation_id, tokens, cost_usd, duration_ms, size, payload_hash, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const tail = ledger.db.prepare('SELECT hash FROM events_chain ORDER BY seq DESC LIMIT 1').get() as { hash?: string } | undefined
  let prevHash = tail?.hash ?? GENESIS_HASH
  const ids: string[] = []
  ledger.db.exec('BEGIN')
  try {
    for (let i = 0; i < count; i += 1) {
      const r = record()
      const hash = computeEventHash(prevHash, r)
      insChain.run(r.id, prevHash, hash, r.ts)
      insEvent.run(r.id, r.ts, r.company, r.issue, r.event, r.actor, r.attempt, r.level, r.dept, null, null, '{"input":0}', null, null, null, null, null)
      prevHash = hash
      ids.push(r.id)
    }
    ledger.db.exec('COMMIT')
  } catch (err) {
    ledger.db.exec('ROLLBACK')
    throw err
  }
  return ids
}

/** 文件级篡改模拟（打开态同连接）：摘 events 的 append-only 触发器后改一行内容（链哈希不再匹配） */
function tamperEvent(ledger: Ledger, id: string): void {
  ledger.db.exec('DROP TRIGGER trg_events_no_update')
  ledger.db.prepare("UPDATE events SET note = 'tampered' WHERE id = ?").run(id)
}

/** 建库：造链 → 同步全量报告（夹具自证）→ 按需写检查点 → 关库；返回全量报告 */
function seed(tag: string, rows: number, withCheckpoint: boolean): { path: string; report: EventsChainReport; ids: string[] } {
  const path = tempPath(tag)
  const ledger = openLedger(path)
  try {
    const ids = bulkAppend(ledger, rows)
    const report = verifyEventsChain(ledger.db)
    if (withCheckpoint) writeEventsChainCheckpoint(ledger.db, report)
    return { path, report, ids }
  } finally {
    ledger.close()
  }
}

function caught(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

/** fail-closed 机械形状：CONFIG_INVALID + 链 subcause */
function expectChainError(err: unknown, subcause: string): void {
  expect(err, `期望抛 ${subcause}`).toBeInstanceOf(Error)
  expect(err).toMatchObject({ category: 'CONFIG_INVALID', subcause })
}

/** 带计时开库（收 [phase, ms] 序列） */
function openTimed(path: string, chainVerification?: 'full' | 'checkpoint-first') {
  const phases: [OpenLedgerTimingPhase, number][] = []
  const startedAt = performance.now()
  const ledger = openLedger(path, { ...(chainVerification !== undefined ? { chainVerification } : {}), onTiming: (phase, ms) => phases.push([phase, ms]) })
  return { ledger, phases, wallMs: performance.now() - startedAt }
}

describe('开库链校验模式（task-177；§9.2）', () => {
  it('缺省＝同步全量：mode=full sinceSeq=0，计时三段有序（CLI/审计/其他调用方语义不变）', () => {
    const { path } = seed('default', 5, false)
    const { ledger, phases } = openTimed(path)
    try {
      expect(ledger.chainVerification).toEqual({ mode: 'full', sinceSeq: 0, events: 5, tip: expect.stringMatching(/^[0-9a-f]{64}$/) })
      expect(phases.map((p) => p[0])).toEqual(['ledger-open', 'ledger-migrate', 'chain-verify'])
      for (const [, ms] of phases) expect(ms).toBeGreaterThanOrEqual(0)
      // 缺省模式不落检查点（读取器首拍按 checkpoint-missing 起后台全量——task-175 语义原样）
      expect(readEventsChainCheckpoint(ledger.db)).toBeUndefined()
    } finally {
      ledger.close()
    }
  })

  it('检查点有效 → checkpoint-first 开库只做 delta：mode=delta sinceSeq=检查点 seq；chain-verify 段 ≤ 同步全量/20（不做同步全量）', () => {
    const ROWS = 24_000
    const { path, report } = seed('delta-fast', ROWS, true)
    // 自校准基准：同库同机、同一进程内的缺省模式开库（＝同步全量）的 chain-verify 段
    const calibration = openTimed(path)
    const fullMs = calibration.phases.find((p) => p[0] === 'chain-verify')?.[1] ?? 0
    calibration.ledger.close()
    expect(fullMs).toBeGreaterThan(100) // 夹具量级自证：全量确实要花时间，否则时间比断言无意义
    const delta = openTimed(path, 'checkpoint-first')
    try {
      expect(delta.ledger.chainVerification).toEqual({ mode: 'delta', sinceSeq: report.seq, events: ROWS, tip: report.tip })
      const chainVerifyMs = delta.phases.find((p) => p[0] === 'chain-verify')?.[1] ?? Number.POSITIVE_INFINITY
      expect(chainVerifyMs).toBeLessThanOrEqual(fullMs / 20)
      expect(chainVerifyMs).toBeLessThanOrEqual(100)
      expect(delta.phases.map((p) => p[0])).toEqual(['ledger-open', 'ledger-migrate', 'chain-verify'])
    } finally {
      delta.ledger.close()
    }
  })

  it('检查点陈旧（之后又有新事件）→ delta 覆盖新增行：sinceSeq=检查点 seq，events/tip=链尾', () => {
    const { path, report } = seed('stale-ok', 5, true)
    const writer = openLedger(path)
    try {
      bulkAppend(writer, 4)
    } finally {
      writer.close()
    }
    const { ledger } = openTimed(path, 'checkpoint-first')
    try {
      const tip = verifyEventsChain(ledger.db)
      expect(ledger.chainVerification).toEqual({ mode: 'delta', sinceSeq: report.seq, events: 9, tip: tip.tip })
      expect(report.seq).toBe(5)
    } finally {
      ledger.close()
    }
  })

  it('检查点缺失/非 JSON/字段类型错/锚点不符 → 回落同步全量（mode=full）并写回检查点；再开即 delta', () => {
    const { path, report } = seed('fallback', 5, false)
    const rawCases: Array<[string, string | null]> = [
      ['缺失', null],
      ['空串（已作废）', ''],
      ['非 JSON', 'not-json'],
      ['字段类型错', JSON.stringify({ seq: '1', tip: report.tip, events: 1 })],
      ['锚点不符（seq/tip 与链不符）', JSON.stringify({ seq: 1, tip: '0'.repeat(64), events: 1 })],
    ]
    for (const [label, raw] of rawCases) {
      if (raw !== null) {
        const setter = openLedger(path)
        try {
          setter.kvSet(EVENTS_CHAIN_CHECKPOINT_KV_KEY, raw)
        } finally {
          setter.close()
        }
      }
      const { ledger } = openTimed(path, 'checkpoint-first')
      try {
        expect(ledger.chainVerification, label).toEqual({ mode: 'full', sinceSeq: 0, events: 5, tip: report.tip })
        expect(readEventsChainCheckpoint(ledger.db), label).toEqual(report)
      } finally {
        ledger.close()
      }
      const again = openTimed(path, 'checkpoint-first')
      try {
        expect(again.ledger.chainVerification, `${label}：写回后再开`).toMatchObject({ mode: 'delta', sinceSeq: 5 })
      } finally {
        again.ledger.close()
      }
    }
  })

  it('检查点有效但其后链真断 → delta 失败交全量裁决 → 拒开（不带病返回；检查点不被改写）；缺省模式同样拒开', () => {
    const { path, report, ids } = seed('broken-after', 5, true)
    const writer = openLedger(path)
    try {
      const added = bulkAppend(writer, 3)
      // 检查点之后（seq=7）的事件被改：内容与链哈希不符——开库 delta 必须看见
      tamperEvent(writer, added[1]!)
      expect(() => verifyEventsChainDelta(writer.db, report)).toThrow()
    } finally {
      writer.close()
    }
    expectChainError(caught(() => openLedger(path, { chainVerification: 'checkpoint-first' })), 'store/events-chain:hash-mismatch')
    expectChainError(caught(() => openLedger(path)), 'store/events-chain:hash-mismatch')
    // 拒开发生在写回检查点之前：检查点原样（仍是篡改前写下的链尾报告）
    const raw = new DatabaseSync(path, { readOnly: true })
    try {
      const row = raw.prepare('SELECT value FROM daemon_kv WHERE key = ?').get(EVENTS_CHAIN_CHECKPOINT_KV_KEY) as { value: string }
      expect(parseEventsChainCheckpoint(row.value)).toEqual(report)
    } finally {
      raw.close()
    }
    expect(ids).toHaveLength(5)
  })

  it('损坏点在检查点之前的旧前缀：开库 delta 看不见（mode=delta）——由读取器后台全量判负并作废检查点（§9.3；读取器用例见 daemon）', () => {
    const { path, ids } = seed('broken-prefix', 5, true)
    const writer = openLedger(path)
    try {
      bulkAppend(writer, 3)
      tamperEvent(writer, ids[1]!)
    } finally {
      writer.close()
    }
    // 这正是 delta 快路径的已知盲区：旧前缀未经本进程复核——所以 health 在后台全量完成前不宣 ok
    const { ledger } = openTimed(path, 'checkpoint-first')
    try {
      expect(ledger.chainVerification).toMatchObject({ mode: 'delta', sinceSeq: 5 })
      expect(() => verifyEventsChain(ledger.db)).toThrow()
    } finally {
      ledger.close()
    }
  })

  it('检查点编解码：空串/null/坏 JSON/类型错 → undefined；serialize↔parse 往返；invalidate → 读回 undefined', () => {
    const { path, report } = seed('codec', 3, false)
    const ledger = openLedger(path)
    try {
      expect(parseEventsChainCheckpoint('')).toBeUndefined()
      expect(parseEventsChainCheckpoint(null)).toBeUndefined()
      expect(parseEventsChainCheckpoint(undefined)).toBeUndefined()
      expect(parseEventsChainCheckpoint('{broken')).toBeUndefined()
      expect(parseEventsChainCheckpoint('{"seq":1,"tip":"x"}')).toBeUndefined()
      expect(parseEventsChainCheckpoint(JSON.stringify({ seq: 1, tip: 1, events: 1 }))).toBeUndefined()
      const cp: EventsChainCheckpoint = { seq: 7, tip: 'a'.repeat(64), events: 7 }
      expect(parseEventsChainCheckpoint(serializeEventsChainCheckpoint(cp))).toEqual(cp)
      expect(serializeEventsChainCheckpoint(cp)).toBe(`{"seq":7,"tip":"${'a'.repeat(64)}","events":7}`)
      writeEventsChainCheckpoint(ledger.db, report)
      expect(readEventsChainCheckpoint(ledger.db)).toEqual(report)
      invalidateEventsChainCheckpoint(ledger.db)
      expect(ledger.kvGet(EVENTS_CHAIN_CHECKPOINT_KV_KEY)).toBe('')
      expect(readEventsChainCheckpoint(ledger.db)).toBeUndefined()
    } finally {
      ledger.close()
    }
    // 作废后再以 checkpoint-first 开库 → 检查点缺失 → 同步全量
    const reopened = openLedger(path, { chainVerification: 'checkpoint-first' })
    try {
      expect(reopened.chainVerification.mode).toBe('full')
    } finally {
      reopened.close()
    }
  })

  it('openLedgerWriter 透传：四段计时各恰好一次且有序；chainVerification 缺省仍是 full', () => {
    const { path } = seed('writer-pass', 4, false)
    const phases: [string, number][] = []
    const none = openLedgerWriter(path, undefined, { onTiming: (phase, ms) => phases.push([phase, ms]) })
    try {
      expect(none.chainVerification.mode).toBe('full')
      expect(phases.map((p) => p[0])).toEqual(['writer-lease', 'ledger-open', 'ledger-migrate', 'chain-verify'])
      // 缺省模式：回落全量通过后不写检查点
      expect(readEventsChainCheckpoint(none.db)).toBeUndefined()
    } finally {
      none.close()
    }
    phases.length = 0
    const first = openLedgerWriter(path, undefined, { chainVerification: 'checkpoint-first', onTiming: (phase, ms) => phases.push([phase, ms]) })
    try {
      expect(first.chainVerification).toEqual({ mode: 'full', sinceSeq: 0, events: 4, tip: expect.stringMatching(/^[0-9a-f]{64}$/) })
      expect(readEventsChainCheckpoint(first.db)).toMatchObject({ seq: 4, events: 4 })
    } finally {
      first.close()
    }
    phases.length = 0
    const second = openLedgerWriter(path, undefined, { chainVerification: 'checkpoint-first', onTiming: (phase, ms) => phases.push([phase, ms]) })
    try {
      expect(second.chainVerification.mode).toBe('delta')
      expect(phases.map((p) => p[0])).toEqual(['writer-lease', 'ledger-open', 'ledger-migrate', 'chain-verify'])
    } finally {
      second.close()
    }
  })
})
