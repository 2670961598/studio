#!/usr/bin/env node
/**
 * proposal-review-risk.test.mjs —— L1 risk_level 覆盖 + adopt 后 status=collected 自测（node --test）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildTriage } from './proposal-review.mjs'

const SCRIPT = fileURLToPath(new URL('./proposal-review.mjs', import.meta.url))
const KEYS = ['mission', 'acceptance', 'value_cost', 'duplication', 'dependency', 'contract_security']
const GOOD_ACC = [
  { id: 'A1', check: '运行 node --test exit=0', evidence: '测试输出' },
  { id: 'A2', check: '输出文件非空', evidence: '文件路径' },
]
const SCORES_OK = Object.fromEntries(KEYS.map((x) => [x, { score: 2, reason: `${x} 理由` }]))
const k = (ch) => ch.repeat(64)
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
const tmp = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), 'proposal-review-risk-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d }

function rec(id, key, overrides = {}) {
  return {
    proposal_id: id,
    source_role: 'PLN',
    title: `提案 ${id}`,
    background: '背景。',
    expected: '做法。',
    acceptance_criteria: [],
    priority: 'P2',
    risk_level: 'medium',
    source_report: '.AIWS/departments/研发部/PLN-1/deliverables/plan.md',
    dedupe_key: key,
    status: 'pending-info',
    ...overrides,
  }
}
function item(overrides = {}) {
  return {
    proposal_id: 'PROP-20261225-02',
    dedupe_key: k('a'),
    verdict: 'adopt',
    domain: 'readonly-ops',
    proposal_kind: 'ops',
    priority: 'P2',
    scores: SCORES_OK,
    acceptance_criteria: GOOD_ACC,
    acceptance_suggestion: '',
    rationale: '只读核收，独立评审判低风险',
    ...overrides,
  }
}
const reviewJson = (items) => JSON.stringify({ date: '2026-12-25', items })
const build = (it, l0) => buildTriage(reviewJson([it]), { l0Text: jsonl([l0]) })

test('risk_level：adopt 显式低风险覆盖 L0 并记录来源；缺省沿用 L0', () => {
  const l0 = rec('PROP-20261225-02', k('a'))
  const over = build(item({ risk_level: 'low' }), l0)
  assert.equal(over.items[0].risk_level, 'low')
  assert.equal(over.items[0].risk_level_source, 'review')
  assert.equal(over.items[0].status, 'collected')
  assert.equal(over.items[0].source_status, 'pending-info')
  assert.equal(over.items[0].mechanical.forced_verdict, null)
  assert.equal(over.items[0].mechanical.acceptance_complete, true)
  assert.equal(over.items[0].mechanical.source_acceptance_complete, false)
  assert.equal(over.items[0].mechanical.source_forced_verdict_reason, 'missing-acceptance-criteria')
  const dflt = build(item({ risk_level: '' }), l0)
  assert.equal(dflt.items[0].risk_level, 'medium')
  assert.equal(dflt.items[0].risk_level_source, 'l0')
  const l0Low = rec('PROP-20261225-02', k('a'), { risk_level: 'low', status: 'collected', acceptance_criteria: GOOD_ACC })
  const inherited = build(item({ risk_level: undefined }), l0Low)
  assert.equal(inherited.items[0].risk_level, 'low')
  assert.equal(inherited.items[0].risk_level_source, 'l0')
})

test('risk_level：非法值与非 adopt 覆盖一律拒绝', () => {
  const l0 = rec('PROP-20261225-02', k('a'))
  for (const bad of ['critical', 'LOW', 1, null, ' low ']) {
    assert.throws(() => build(item({ risk_level: bad }), l0), /invalid review\.risk_level/, String(bad))
  }
  for (const verdict of ['pending-info', 'reject']) {
    const it = item({ verdict, risk_level: 'low', acceptance_criteria: [], acceptance_suggestion: verdict === 'pending-info' ? '补' : '', rationale: '理由' })
    assert.throws(() => build(it, l0), /risk_level override only allowed for adopt/, verdict)
  }
  const nested = buildTriage(JSON.stringify({ date: '2026-12-25', items: [{ proposal_id: 'PROP-20261225-02', dedupe_key: k('a'), review: item({ risk_level: 'high' }) }] }), { l0Text: jsonl([l0]) })
  assert.equal(nested.items[0].risk_level, 'high')
  assert.equal(nested.items[0].risk_level_source, 'review')
})

test('status：仅 adopt 且验收补全后置 collected；pending/reject 按 L0 原规则', () => {
  const l0 = rec('PROP-20261225-02', k('a'))
  const pending = build(item({ verdict: 'pending-info', acceptance_criteria: [], acceptance_suggestion: '补 A1', rationale: '缺验收' }), l0)
  assert.equal(pending.items[0].status, 'pending-info')
  assert.equal(pending.items[0].source_status, 'pending-info')
  assert.equal(pending.items[0].mechanical.forced_verdict, 'pending-info')
  assert.equal(pending.items[0].mechanical.acceptance_complete, false)
  const reject = build(item({ verdict: 'reject', acceptance_criteria: [], rationale: '不做' }), l0)
  assert.equal(reject.items[0].status, 'pending-info')
  assert.equal(reject.items[0].source_status, 'pending-info')
  const l0Collected = rec('PROP-20261225-02', k('a'), { status: 'collected', acceptance_criteria: GOOD_ACC })
  const adopted = build(item({ acceptance_criteria: [] }), l0Collected)
  assert.equal(adopted.items[0].status, 'collected')
  assert.equal(adopted.items[0].source_status, 'collected')
  assert.equal(adopted.items[0].mechanical.acceptance_complete, true)
  assert.equal(adopted.items[0].mechanical.forced_verdict, null)
})

test('兼容：旧 triage 无新字段仍可读；CLI 输出含覆盖字段且无宿主路径', (t) => {
  const old = JSON.parse(readFileSync('docs/sentinel-logs/triage-2026-12-18.json', 'utf8'))
  assert.equal(old.schema_version, 'proposal-review-v1')
  assert.ok(old.items.every((x) => ['adopt', 'pending-info', 'reject'].includes(x.verdict)))
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, jsonl([rec('PROP-20261225-02', k('a'))]))
  const reviewFile = path.join(dir, 'review.json')
  writeFileSync(reviewFile, reviewJson([item({ risk_level: 'low' })]))
  const r = spawnSync(process.execPath, [SCRIPT, '--finalize', '--review', reviewFile, '--in', l0File], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const tr = JSON.parse(r.stdout)
  assert.equal(tr.schema_version, 'proposal-review-v1')
  assert.equal(tr.items[0].risk_level, 'low')
  assert.equal(tr.items[0].status, 'collected')
  assert.ok(!r.stdout.includes(dir))
})
