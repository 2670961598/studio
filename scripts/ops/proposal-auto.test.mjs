#!/usr/bin/env node
/** proposal-auto.test.mjs —— L3 dry-run/monitor 自测（node --test；只读，不写平台/台账/公司目录） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectMetrics } from './proposal-auto-monitor.mjs'

const DRY = fileURLToPath(new URL('./proposal-auto.mjs', import.meta.url))
const MON = fileURLToPath(new URL('./proposal-auto-monitor.mjs', import.meta.url))
const TMP = []
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'proposal-auto-script-')); TMP.push(d); return d }
test.after(() => { for (const d of TMP) rmSync(d, { recursive: true, force: true }) })

test('dry-run 历史无 domain triage（临时 L0 匹配）只读全 skip 不建单', () => {
  const dir = tmp()
  const triagePath = path.join(process.cwd(), 'docs/sentinel-logs/triage-2026-12-20.json')
  const triage = JSON.parse(readFileSync(triagePath, 'utf8'))
  const l0Path = path.join(dir, 'l0-2026-12-20.jsonl')
  const lines = triage.items.map((it) => JSON.stringify({
    proposal_id: it.proposal_id, title: it.title, background: it.background ?? '背景', expected: it.expected ?? '期望',
    acceptance_criteria: it.acceptance_criteria ?? [], priority: it.priority, risk_level: it.risk_level,
    source_report: it.source_report, dedupe_key: it.dedupe_key, source_role: it.source_role, status: it.status,
  }))
  writeFileSync(l0Path, `${lines.join('\n')}\n`)
  const run = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--date', '2026-12-20', '--mode', 'canary', '--now', '2026-12-22T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(run.status, 0)
  const out = JSON.parse(run.stdout)
  assert.equal(out.schema_version, 'proposal-auto-dry-run-v1')
  assert.equal(out.dryRun, true)
  assert.deepEqual(out.wouldCreate, [])
  const adopt = triage.items.filter((it) => it.verdict === 'adopt')
  for (const it of adopt) assert.ok(out.skipped.some((s) => s.proposal_id === it.proposal_id && s.reason === 'white-list-domain-missing'))
  assert.ok(!run.stdout.includes(dir) && !run.stdout.includes('/Users/'))
})

test('dry-run 带 domain 的临时样本：P2-low docs would-create；seen 命中/禁止域 skip', () => {
  const dir = tmp()
  const date = '2026-12-22'
  const pid = 'PROP-20261222-01'
  const dedupe = 'a'.repeat(64)
  const item = {
    proposal_id: pid, title: '临时只读样本', priority: 'P2', risk_level: 'low', source_report: 'reports/proposals/plan.md',
    dedupe_key: dedupe, source_role: 'PLN', status: 'collected', verdict: 'adopt', rationale: 'x', domain: 'docs',
    proposal_kind: 'ops',
    mechanical: { schema_ok: true, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: [] },
    acceptance_criteria: [{ id: 'A1', check: '只读检查', evidence: '只读输出' }],
  }
  const l0 = {
    proposal_id: pid, title: '临时只读样本', background: 'b', expected: 'e', acceptance_criteria: [],
    priority: 'P2', risk_level: 'low', source_report: 'reports/proposals/plan.md', dedupe_key: dedupe,
    source_role: 'PLN', status: 'collected',
  }
  const triagePath = path.join(dir, `triage-${date}.json`)
  const l0Path = path.join(dir, `l0-${date}.jsonl`)
  writeFileSync(triagePath, JSON.stringify({ schema_version: 'proposal-review-v1', date, mode: 'observe', killSwitch: false, items: [item] }))
  writeFileSync(l0Path, `${JSON.stringify(l0)}\n`)
  const ok = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--now', '2026-12-22T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(ok.status, 0)
  const okOut = JSON.parse(ok.stdout)
  assert.equal(okOut.wouldCreate.length, 1)
  assert.equal(okOut.wouldCreate[0].domain, 'docs')
  const seenPath = path.join(dir, 'seen.json')
  writeFileSync(seenPath, JSON.stringify({ [`proposal.seen.${dedupe}`]: JSON.stringify({ proposal_id: pid, dedupe_key: dedupe }) }))
  const seen = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--seen', seenPath, '--now', '2026-12-22T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(seen.status, 0)
  assert.equal(JSON.parse(seen.stdout).skipped[0].reason, 'already-indexed')
})

test('monitor collectMetrics：L3 建单/auto_day/pending/skip 原因/帽触发/kill/hold 只读汇总', () => {
  const entries = [
    { key: 'proposal.PROP-20261222-01', value: JSON.stringify({ proposal_id: 'PROP-20261222-01', created_by: 'l3-auto', created_day: '2026-12-22', auto_day: '2026-12-21', issue_id: 'T-1' }) },
    { key: 'proposal.auto.pending.PROP-20261222-02', value: JSON.stringify({ issue_id: 'T-2', auto_day: '2026-12-22', created_day: '2026-12-22' }) },
    { key: 'proposal.seen.' + 'a'.repeat(64), value: '{}' },
    { key: 'proposal.kill', value: '1' },
    { key: 'proposal.auto.hold', value: '0' },
  ]
  const results = [{
    date: '2026-12-22', mode: 'canary', trigger: 'posts', blocked: false, reason: null,
    created: [{ proposal_id: 'PROP-20261222-01', issue_id: 'T-1' }],
    skipped: [{ proposal_id: 'PROP-20261222-02', reason: 'auto-daily-cap' }],
    alerts: ['platform-double-check-unavailable'],
  }]
  const m = collectMetrics({ entries, results, killRaw: '1', holdRaw: '0' })
  assert.equal(m.readOnly, true)
  assert.equal(m.kill.engaged, true)
  assert.equal(m.hold.engaged, true)
  assert.equal(m.autoCreatedTotal, 2)
  assert.deepEqual(m.autoCreatedByCreatedDay, { '2026-12-22': 2 })
  assert.deepEqual(m.autoCreatedByAutoDay, { '2026-12-21': 1, '2026-12-22': 1 })
  assert.equal(m.pending.length, 1)
  assert.equal(m.skipReasons['auto-daily-cap'], 1)
  assert.equal(m.capHits, 1)
  assert.equal(m.alerts.length, 1)
  assert.equal(m.recentResults.length, 1)
})

test('dry-run proposal_kind：feature 的 P2-low docs 白名单 skip proposal-kind-feature；缺失/未知 unrecognized；仅 ops wouldCreate', () => {
  const dir = tmp()
  const date = '2026-12-24'
  const mk = (n, kind) => {
    const item = {
      proposal_id: `PROP-20261224-${String(n).padStart(2, '0')}`, title: `样本${n}`, priority: 'P2', risk_level: 'low',
      source_report: 'reports/proposals/plan.md', dedupe_key: String(n).repeat(64), source_role: 'PLN',
      status: 'collected', verdict: 'adopt', rationale: 'x', domain: 'docs',
      mechanical: { schema_ok: true, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: [] },
      acceptance_criteria: [{ id: 'A1', check: '只读检查', evidence: '只读输出' }],
    }
    if (kind !== undefined) item.proposal_kind = kind
    return item
  }
  const l0 = (n) => ({
    proposal_id: `PROP-20261224-${String(n).padStart(2, '0')}`, title: `样本${n}`, background: 'b', expected: 'e',
    acceptance_criteria: [], priority: 'P2', risk_level: 'low', source_report: 'reports/proposals/plan.md',
    dedupe_key: String(n).repeat(64), source_role: 'PLN', status: 'collected',
  })
  const items = [mk(1, 'feature'), mk(2, undefined), mk(3, 'bogus'), mk(4, 'ops')]
  const triagePath = path.join(dir, `triage-${date}.json`)
  const l0Path = path.join(dir, `l0-${date}.jsonl`)
  writeFileSync(triagePath, JSON.stringify({ schema_version: 'proposal-review-v1', date, mode: 'observe', killSwitch: false, items }))
  writeFileSync(l0Path, items.map((it) => JSON.stringify(l0(Number(it.proposal_id.slice(-2))))).join('\n') + '\n')
  const run = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--date', date, '--mode', 'canary', '--now', '2026-12-24T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(run.status, 0)
  const out = JSON.parse(run.stdout)
  assert.deepEqual(out.wouldCreate.map((w) => w.proposal_id), ['PROP-20261224-04'])
  const reason = (id) => out.skipped.find((s) => s.proposal_id === id)?.reason
  assert.equal(reason('PROP-20261224-01'), 'proposal-kind-feature')
  assert.equal(reason('PROP-20261224-02'), 'proposal-kind-unrecognized')
  assert.equal(reason('PROP-20261224-03'), 'proposal-kind-unrecognized')
})

test('M5 dry-run 日帽：canary=1 两项仅 1 个 wouldCreate 第 2 项 auto-daily-cap；on=3 放行；pending 占帽', () => {
  const dir = tmp()
  const date = '2026-12-22'
  const mk = (n) => ({
    proposal_id: `PROP-20261222-0${n}`, title: `样本${n}`, priority: 'P2', risk_level: 'low',
    source_report: 'reports/proposals/plan.md', dedupe_key: String(n).repeat(64), source_role: 'PLN',
    status: 'collected', verdict: 'adopt', rationale: 'x', domain: 'docs', proposal_kind: 'ops',
    mechanical: { schema_ok: true, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: [] },
    acceptance_criteria: [{ id: 'A1', check: '只读检查', evidence: '只读输出' }],
  })
  const l0 = (n) => ({
    proposal_id: `PROP-20261222-0${n}`, title: `样本${n}`, background: 'b', expected: 'e', acceptance_criteria: [],
    priority: 'P2', risk_level: 'low', source_report: 'reports/proposals/plan.md', dedupe_key: String(n).repeat(64),
    source_role: 'PLN', status: 'collected',
  })
  const triagePath = path.join(dir, `triage-${date}.json`)
  const l0Path = path.join(dir, `l0-${date}.jsonl`)
  writeFileSync(triagePath, JSON.stringify({ schema_version: 'proposal-review-v1', date, mode: 'observe', killSwitch: false, items: [mk(1), mk(2)] }))
  writeFileSync(l0Path, `${JSON.stringify(l0(1))}\n${JSON.stringify(l0(2))}\n`)
  const canary = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--mode', 'canary', '--now', '2026-12-22T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(canary.status, 0)
  const co = JSON.parse(canary.stdout)
  assert.equal(co.wouldCreate.length, 1)
  assert.ok(co.skipped.some((s) => s.proposal_id === 'PROP-20261222-02' && s.reason === 'auto-daily-cap'))
  const on = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--mode', 'on', '--now', '2026-12-22T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(on.status, 0)
  assert.equal(JSON.parse(on.stdout).wouldCreate.length, 2)
  const seenPath = path.join(dir, 'seen.json')
  writeFileSync(seenPath, JSON.stringify({
    'proposal.auto.pending.PROP-20261222-09': JSON.stringify({ issue_id: 'T-9', auto_day: date, created_day: date }),
  }))
  const capped = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--mode', 'canary', '--seen', seenPath, '--now', '2026-12-22T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(capped.status, 0)
  const capOut = JSON.parse(capped.stdout)
  assert.equal(capOut.wouldCreate.length, 0)
  assert.ok(capOut.skipped.every((s) => s.reason === 'auto-daily-cap'))
})

test('M6 monitor：重复非零（结果 skip + 索引对账），blocked 与 failed 互斥，retry/写失败单列', () => {
  const entries = [
    { key: 'proposal.PROP-20261222-01', value: JSON.stringify({ proposal_id: 'PROP-20261222-01', created_by: 'l3-auto', created_day: '2026-12-22', auto_day: '2026-12-22', issue_id: 'T-DUP' }) },
    { key: 'proposal.PROP-20261222-02', value: JSON.stringify({ proposal_id: 'PROP-20261222-02', created_by: 'l3-auto', created_day: '2026-12-22', auto_day: '2026-12-22', issue_id: 'T-DUP' }) },
  ]
  const results = [
    { date: '2026-12-22', mode: 'canary', blocked: true, reason: 'triage-invalid-json', created: [], skipped: [], alerts: ['triage-invalid-json'] },
    {
      date: '2026-12-23', mode: 'canary', blocked: false, reason: 'index-write-failed', created: [],
      skipped: [{ reason: 'already-created' }, { reason: 'already-indexed' }, { reason: 'retry-exhausted' }],
      alerts: ['index-write-failed', 'retry-exhausted'],
    },
  ]
  const m = collectMetrics({ entries, results, killRaw: null, holdRaw: null })
  assert.equal(m.duplicates, 3)
  assert.equal(m.blocked, 1)
  assert.equal(m.failed, 1)
  assert.equal(m.retryExhausted, 1)
  assert.equal(m.indexWriteFailures, 1)
  const onlyBlocked = collectMetrics({
    entries: [], results: [{ date: '2026-12-24', blocked: true, reason: 'triage-bad', skipped: [], alerts: [] }], killRaw: null, holdRaw: null,
  })
  assert.equal(onlyBlocked.blocked, 1)
  assert.equal(onlyBlocked.failed, 0)
  assert.equal(onlyBlocked.duplicates, 0)
})

test('monitor CLI 只读运行 exit=0 且输出无宿主路径', () => {
  const dir = tmp()
  const resultsDir = path.join(dir, 'control')
  const run = spawnSync(process.execPath, [MON, '--results-dir', resultsDir, '--json', '--now', '2026-12-22T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(run.status, 0)
  const out = JSON.parse(run.stdout)
  assert.equal(out.readOnly, true)
  assert.ok(!run.stdout.includes(dir))
})

test('dry-run 风险权威对齐：L0 medium+triage low 可候选；L0 high skip；triage medium skip；flags block；canary cap1', () => {
  const dir = tmp()
  const date = '2026-12-25'
  const mk = (n, triageRisk, l0Risk, flags = []) => {
    const pid = `PROP-20261225-0${n}`
    const dedupe = String(n).repeat(64)
    const item = {
      proposal_id: pid, title: `风险样本${n}`, priority: 'P2', risk_level: triageRisk,
      source_report: 'reports/proposals/plan.md', dedupe_key: dedupe, source_role: 'PLN',
      status: 'collected', verdict: 'adopt', rationale: '独立评审评估为低风险', scores: { mission: { score: 2, reason: 'x' } },
      domain: 'docs', proposal_kind: 'ops',
      mechanical: { schema_ok: true, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: flags },
      acceptance_criteria: [{ id: 'A1', check: '只读检查', evidence: '只读输出' }],
    }
    const l0 = {
      proposal_id: pid, title: `风险样本${n}`, background: 'b', expected: 'e', acceptance_criteria: [],
      priority: 'P2', risk_level: l0Risk, source_report: 'reports/proposals/plan.md', dedupe_key: dedupe,
      source_role: 'PLN', status: 'collected',
    }
    return { item, l0 }
  }
  const rows = [
    mk(1, 'low', 'medium'),
    mk(2, 'low', 'medium'),
    mk(3, 'low', 'high'),
    mk(4, 'medium', 'medium'),
    mk(5, 'low', 'medium', ['凭据']),
  ]
  const triagePath = path.join(dir, `triage-${date}.json`)
  const l0Path = path.join(dir, `l0-${date}.jsonl`)
  writeFileSync(triagePath, JSON.stringify({ schema_version: 'proposal-review-v1', date, mode: 'observe', killSwitch: false, items: rows.map((r) => r.item) }))
  writeFileSync(l0Path, `${rows.map((r) => JSON.stringify(r.l0)).join('\n')}\n`)
  const run = spawnSync(process.execPath, [DRY, '--triage', triagePath, '--l0', l0Path, '--date', date, '--mode', 'canary', '--now', '2026-12-25T15:30:00Z'], { encoding: 'utf8' })
  assert.equal(run.status, 0)
  const out = JSON.parse(run.stdout)
  assert.deepEqual(out.wouldCreate.map((w) => w.proposal_id), ['PROP-20261225-01'])
  assert.ok(out.skipped.some((s) => s.proposal_id === 'PROP-20261225-02' && s.reason === 'auto-daily-cap'))
  assert.equal(out.skipped.find((s) => s.proposal_id === 'PROP-20261225-03')?.reason, 'risk-source-high')
  assert.equal(out.skipped.find((s) => s.proposal_id === 'PROP-20261225-04')?.reason, 'risk-not-low')
  assert.equal(out.skipped.find((s) => s.proposal_id === 'PROP-20261225-05')?.reason, 'mechanical-risk-keyword')
})
