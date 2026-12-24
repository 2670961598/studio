#!/usr/bin/env node
/** proposal-implement.test.mjs —— L4 部件 A dry-run/monitor 自测（node --test；只读） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dryRun } from './proposal-implement.mjs'
import { collectL4Metrics } from './proposal-l4-monitor.mjs'

const DRY = fileURLToPath(new URL('./proposal-implement.mjs', import.meta.url))
const MON = fileURLToPath(new URL('./proposal-l4-monitor.mjs', import.meta.url))
const idx = (ticket, pid, over = {}) => ({ key: `proposal.${pid}`, value: JSON.stringify({ state: 'ticket-created', issue_id: ticket, actor: 'daemon:auto-l3', proposal_id: pid, created_by: 'l3-auto', priority: 'P2', risk_level: 'low', domain: 'docs', proposal_kind: 'ops', ...over }) })

test('dry-run 只读重算：默认 false 全停；白名单+release 可 would-dispatch；停闸/非白名单/feature hold；cap 1', () => {
  const entries = [
    idx('T-1', 'PROP-20261225-01'),
    idx('T-2', 'PROP-20261225-02', { domain: 'scripts' }),
    idx('T-3', 'PROP-20261225-03', { proposal_kind: 'feature' }),
    { key: 'proposal.l4.release.T-1', value: JSON.stringify({ ticket: 'T-1', proposal_id: 'PROP-20261225-01', assignee: 'AGENT-1' }) },
  ]
  const off = dryRun({ entries, mode: 'false', now: Date.parse('2026-12-25T12:00:00Z') })
  assert.equal(off.readOnly, true)
  assert.equal(off.wouldDispatchCount, 0)
  assert.ok(off.decisions.every((d) => d.reason === 'l4-off'))
  const on = dryRun({ entries, mode: 'canary', now: Date.parse('2026-12-25T12:00:00Z') })
  assert.equal(on.wouldDispatchCount, 1)
  assert.equal(on.decisions.find((d) => d.ticket === 'T-1')?.wouldDispatch, true)
  assert.equal(on.decisions.find((d) => d.ticket === 'T-2')?.reason, 'domain-not-allowed')
  assert.equal(on.decisions.find((d) => d.ticket === 'T-3')?.reason, 'proposal-kind-feature')
  const held = dryRun({ entries: [...entries, { key: 'proposal.l4.hold', value: '1' }], mode: 'canary', now: Date.parse('2026-12-25T12:00:00Z') })
  assert.equal(held.stopped, 'l4-hold')
  assert.equal(held.wouldDispatchCount, 0)
})

test('monitor 指标分列 + CLI 只读输出无宿主路径', () => {
  const entries = [
    { key: 'proposal.l4.dispatch.T-1', value: JSON.stringify({ status: 'dispatched', created_day: '2026-12-25', at: '2026-12-25T11:00:00Z', domain: 'docs' }) },
    { key: 'proposal.l4.dispatch.T-2', value: JSON.stringify({ status: 'dispatch-failed', created_day: '2026-12-25', at: '2026-12-25T11:00:00Z' }) },
    { key: 'proposal.l4.dispatch.T-3', value: JSON.stringify({ status: 'authorized', created_day: '2026-12-25', at: '2026-12-25T11:00:00Z' }) },
    { key: 'proposal.l4.release.T-9', value: JSON.stringify({ ticket: 'T-9', actor: 'PROD-0', role: 'producer' }) },
    idx('T-1', 'PROP-20261225-01'),
    { key: 'proposal.l4.dispatch.T-4', value: JSON.stringify({ status: 'dispatched', created_day: '2026-12-25' }) },
    idx('T-4', 'PROP-20261225-04'),
  ]
  const m = collectL4Metrics({ entries, events: [{ event: 'ESCALATE', actor: 'daemon:auto-l4', note: 'code=L4_AUTO_HOLD;reason=daily-cap' }], now: Date.parse('2026-12-25T12:00:00Z') })
  assert.equal(m.dispatchByStatus.dispatched, 2)
  assert.equal(m.dispatchByStatus['dispatch-failed'], 1)
  assert.equal(m.dispatchByStatus.authorized, 1)
  assert.deepEqual(m.stuckPending, ['T-3'])
  assert.deepEqual(m.releaseNotDispatched, ['T-9'])
  assert.equal(m.holdReasons['daily-cap'], 1)
  assert.equal(m.autoImplementRate.allL3, 2)
  assert.ok(m.alerts.includes('stuck-pending:1'))
  assert.ok(m.alerts.includes('dispatch-failed:1'))
  assert.ok(m.alerts.includes('release-not-dispatched:1'))
  assert.ok(Array.isArray(m.degradationAdvice))
  assert.ok(m.degradationAdvice.some((x) => x.includes('dispatch-failed')))
  assert.equal(m.hold.l4Hold.state, 'unset')
  for (const [script, args] of [[DRY, ['--mode', 'false', '--json']], [MON, ['--json']]]) {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0)
    assert.equal(r.stdout.includes('/Volumes/'), false)
    assert.equal(r.stdout.includes('/Users/'), false)
  }
})

test('monitor alerts：violations>0 与停闸态告警/降级建议（不自动写任何事实源）', () => {
  const entries = [
    { key: 'proposal.l4.violation.T-7', value: JSON.stringify({ ticket: 'T-7', kind: 'violation', reason: 'out-of-scope' }) },
  ]
  const m = collectL4Metrics({ entries, events: [], now: Date.parse('2026-12-25T12:00:00Z'), l4HoldRaw: JSON.stringify({ reason: 'diff-violation:out-of-scope', at: '2026-12-25T11:00:00Z' }) })
  assert.equal(m.violations, 1)
  assert.ok(m.alerts.includes('violations:1'))
  assert.ok(m.alerts.includes('stop:proposal.l4.hold'))
  assert.equal(m.hold.l4Hold.engaged, true)
  assert.ok(m.degradationAdvice.some((x) => x.includes('proposal.l4.hold')))
})
