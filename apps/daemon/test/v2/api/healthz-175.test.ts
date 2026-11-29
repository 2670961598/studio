/** task-175 加法：链全量校验移出事件循环后的探针语义——在飞/超时/尚无结论三态、加法字段 verifying/timedOutAt、旧字段零回归。 */
import { describe, expect, it } from 'vitest'
import { buildHealthz, type HealthzInput } from '../../../src/assembly/api/healthz.ts'

const NOW = 1_790_000_000_000
function base(chain: HealthzInput['chain'], over: Partial<HealthzInput> = {}): HealthzInput {
  return {
    pid: 4242,
    startedAt: NOW - 10_000,
    now: NOW,
    tick: { seq: 5, count: 5, lastAt: NOW - 1_000, tickMs: 1_000 },
    chain,
    ...over,
  }
}

describe('175 healthz 链三态（全量校验后台化）', () => {
  it('无结论、后台在飞：503 chain-verifying（不宣 ok；不误判 chain-invalid）', () => {
    const report = buildHealthz(base({ ok: false, checkedAt: NOW - 100, verifying: true, timedOutAt: null }))
    expect(report.status).toBe(503)
    expect(report.body.ok).toBe(false)
    expect(report.body.reasons).toEqual(['chain-verifying'])
    expect(report.body.chain).toMatchObject({ ok: false, error: null, verifying: true, timedOutAt: null })
  })

  it('超时未得结论：503 chain-verify-timeout；timedOutAt 原样出 body', () => {
    const report = buildHealthz(base({ ok: false, checkedAt: NOW - 100, verifying: false, timedOutAt: NOW - 5_000 }))
    expect(report.status).toBe(503)
    expect(report.body.reasons).toEqual(['chain-verify-timeout'])
    expect(report.body.chain.timedOutAt).toBe(NOW - 5_000)
    expect(report.body.chain.verifying).toBe(false)
  })

  it('尚无结论（无 error/无在飞/无超时）：503 chain-unverified', () => {
    const report = buildHealthz(base({ ok: false, checkedAt: NOW }))
    expect(report.status).toBe(503)
    expect(report.body.reasons).toEqual(['chain-unverified'])
  })

  it('完成态判负优先于在飞/超时：503 chain-invalid，error 原样', () => {
    const error = 'CONFIG_INVALID/store/events-chain:hash-mismatch：seq=7'
    const report = buildHealthz(base({ ok: false, checkedAt: NOW, error, verifying: true, timedOutAt: NOW }))
    expect(report.status).toBe(503)
    expect(report.body.reasons).toEqual(['chain-invalid'])
    expect(report.body.chain.error).toBe(error)
  })

  it('有 ok 摘要且新鲜：200，即便后台在飞/曾超时（不因探测自身误报不健康）', () => {
    const report = buildHealthz(base({ ok: true, events: 10, tipPrefix: 'abc', checkedAt: NOW - 500, mode: 'delta', sinceSeq: 8, verifying: true, timedOutAt: NOW - 1_000 }))
    expect(report.status).toBe(200)
    expect(report.body.ok).toBe(true)
    expect(report.body.reasons).toEqual([])
    expect(report.body.chain).toMatchObject({ ok: true, fresh: true, verifying: true, timedOutAt: NOW - 1_000, mode: 'delta', sinceSeq: 8 })
  })

  it('ok 摘要过期：503 chain-stale（在飞标记不改判）', () => {
    const report = buildHealthz(base({ ok: true, checkedAt: NOW - 10 * 60_000 - 1, verifying: true }))
    expect(report.status).toBe(503)
    expect(report.body.reasons).toEqual(['chain-stale'])
  })

  it('加法缺省（旧调用兼容）：verifying=false、timedOutAt=null；旧字段零回归', () => {
    const report = buildHealthz(base({ ok: true, events: 10, tipPrefix: 'abc', checkedAt: NOW - 500 }))
    expect(report.status).toBe(200)
    expect(report.body.chain).toEqual({
      ok: true,
      events: 10,
      tipPrefix: 'abc',
      checkedAt: NOW - 500,
      ageMs: 500,
      fresh: true,
      error: null,
      mode: 'full',
      sinceSeq: 0,
      verifying: false,
      timedOutAt: null,
    })
  })

  it('链三态与 tick 面并列上报（reasons：tick 在前、链在后）', () => {
    const report = buildHealthz(base({ ok: false, checkedAt: NOW, verifying: true }, { tick: { seq: 0, count: 0, lastAt: null, tickMs: 1_000 } }))
    expect(report.status).toBe(503)
    expect(report.body.reasons).toEqual(['tick-never-ran', 'chain-verifying'])
  })
})
