/**
 * test/v2/chain/events-query-plan —— queryEvents 索引钉定回归（docs/sentinel-logs/哨班-2026-12-09-1215.md §二；
 * docs/quality/recycle-stall-analysis-2026-12-09.md §3 R4）。
 *
 * 背景：recycle 停顿真因＝closeReport 的 `queryEvents({company,issue,limit:200})` 被 planner 误选
 * idx_events_company_ts（company=? 恰满足 ORDER BY 左列）⇒ 全公司扫描＋TEMP B-TREE（单司生产库 141 万行，
 * E2 closeReportMs 10.5–11.7s）。修法：带 issue 即 `INDEXED BY idx_events_issue`（eventQuerySql）。
 *
 * 钉死：
 *   1. company+issue+limit（closeReport R4 形状）的查询计划走 idx_events_issue，不碰 idx_events_company_ts；
 *   2. 索引钉只改访问路径——带 issue 的各过滤/排序/limit 形状与「无过滤全量＋JS 过滤排序」参考同集同序；
 *   3. 不带 issue 的形状不加索引钉（company-only 仍由 planner 选 idx_events_company_ts）。
 * 变异口径：去掉 eventQuerySql 的 INDEXED BY → 用例 1 转红（planner 回选 idx_events_company_ts）。
 * 隔离：临时目录真文件库；不碰真实台账。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { EventRecord } from '@studio-next/contract'
import { openLedger, type Ledger } from '../../../src/index.ts'
import { eventQuerySql, type EventQuery } from '../../../src/ledger/events.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'events-query-plan-'))
const ledger: Ledger = openLedger(path.join(dir, 'l.sqlite'))
afterAll(() => {
  ledger.close()
  rmSync(dir, { recursive: true, force: true })
})

const BASE_TS = 1_700_000_000_000
let n = 0
function record(over: Partial<EventRecord> = {}): EventRecord {
  n += 1
  return {
    id: `01J${String(n).padStart(23, '0')}`,
    ts: BASE_TS + n * 10,
    company: 'demo',
    issue: 'T-1',
    event: 'DISPATCH',
    actor: 'AGENT-1:agent-1',
    attempt: 1,
    level: 3,
    dept: 'departments/工程部',
    tokens: { input: 1, output: 1 },
    ...over,
  }
}

describe('queryEvents 索引钉定（INDEXED BY idx_events_issue）', () => {
  const rows: EventRecord[] = [
    record({ company: 'alpha', issue: 'A-1', ts: BASE_TS + 10 }),
    record({ company: 'alpha', issue: 'A-1', ts: BASE_TS + 10 }), // 同 ts 两行：id 决定稳定序
    record({ company: 'alpha', issue: 'A-2', ts: BASE_TS + 20 }),
    record({ company: 'beta', issue: 'A-1', ts: BASE_TS + 30 }), // 同 issue 跨公司：company 过滤须仍生效
    record({ company: 'beta', issue: 'B-1', ts: BASE_TS + 40 }),
    record({ company: 'alpha', issue: 'T-1', ts: BASE_TS + 50 }),
    record({ company: 'beta', issue: 'T-1', ts: BASE_TS + 60 }),
  ]
  for (const row of rows) ledger.appendEvent(row)

  it('1. 查询计划回归：company+issue+limit（closeReport R4 形状）走 idx_events_issue，不再全公司扫 idx_events_company_ts', () => {
    const { sql, params } = eventQuerySql({ company: 'alpha', issue: 'A-1', limit: 200 })
    const plan = (ledger.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: unknown }>)
      .map((row) => String(row.detail))
      .join('\n')
    expect(plan).toContain('USING INDEX idx_events_issue')
    expect(plan).not.toContain('idx_events_company_ts')
  })

  it('2. 只改访问路径：带 issue 的各过滤/排序/limit 形状与无索引钉的 JS 参考同集同序', () => {
    // 参考＝无过滤全量（不带索引钉）在 JS 内过滤＋(ts,id) 排序；id 为 ASCII ULID ⇒ 字典序＝SQLite BINARY
    const all = ledger.queryEvents()
    const byTsId = (a: EventRecord, b: EventRecord): number => a.ts - b.ts || (a.id < b.id ? -1 : 1)
    const shapes: EventQuery[] = [
      { issue: 'A-1' },
      { company: 'alpha', issue: 'A-1' },
      { company: 'alpha', issue: 'A-1', limit: 1 },
      { company: 'alpha', issue: 'A-1', order: 'desc', limit: 1 },
      { issue: 'A-1', since: BASE_TS + 10, until: BASE_TS + 30 },
      { issue: 'T-1', order: 'desc', limit: 3 },
    ]
    for (const shape of shapes) {
      const expected = all
        .filter(
          (e) =>
            (shape.company === undefined || e.company === shape.company) &&
            (shape.issue === undefined || e.issue === shape.issue) &&
            (shape.since === undefined || e.ts >= shape.since) &&
            (shape.until === undefined || e.ts <= shape.until),
        )
        .sort(byTsId)
      if (shape.order === 'desc') expected.reverse()
      expect(ledger.queryEvents(shape), JSON.stringify(shape)).toEqual(
        shape.limit === undefined ? expected : expected.slice(0, shape.limit),
      )
    }
  })

  it('3. 不带 issue 的形状不加索引钉（company-only 仍由 planner 选 idx_events_company_ts）', () => {
    const { sql, params } = eventQuerySql({ company: 'alpha', limit: 50 })
    expect(sql).not.toContain('INDEXED BY')
    const plan = (ledger.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: unknown }>)
      .map((row) => String(row.detail))
      .join('\n')
    expect(plan).toContain('USING INDEX idx_events_company_ts')
  })
})
