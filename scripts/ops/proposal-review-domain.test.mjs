#!/usr/bin/env node
/**
 * proposal-review-domain.test.mjs —— L1 domain 契约独立自测（node --test）
 * 覆盖设计 docs/quality/proposal-import-l3.md §3.2 / §7.1：
 * 冻结枚举、仅 adopt 必填、不得推断/预填、pending-info/reject 可空、
 * 硬禁止域与 other 拒绝、旧 triage 无 domain 兼容、--in 重算/幂等。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALLOWED_DOMAINS, DENIED_DOMAINS, validateDomain } from './proposal-review-domain.mjs'
import { buildTriage, buildWorksheet } from './proposal-review.mjs'

const SCRIPT = fileURLToPath(new URL('./proposal-review.mjs', import.meta.url))
const KEYS = ['mission', 'acceptance', 'value_cost', 'duplication', 'dependency', 'contract_security']
const GOOD_ACC = [
  { id: 'A1', check: '运行 node --test exit=0', evidence: '测试输出' },
  { id: 'A2', check: '输出文件非空', evidence: '文件路径' },
]
const SCORES_OK = Object.fromEntries(KEYS.map((x) => [x, { score: 2, reason: `${x} 理由` }]))
const k = (ch) => ch.repeat(64)

function tmp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-review-domain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const cli = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })

function rec(id, key, overrides = {}) {
  return {
    proposal_id: id,
    source_role: 'PLN',
    title: `提案 ${id}`,
    background: '背景。',
    expected: '建议：做法。',
    acceptance_criteria: GOOD_ACC,
    priority: 'P2',
    risk_level: 'low',
    source_report: '.AIWS/departments/研发部/PLN-1/deliverables/plan.md',
    dedupe_key: key,
    status: 'collected',
    ...overrides,
  }
}

function item(overrides = {}) {
  return {
    proposal_id: 'PROP-20261218-01',
    dedupe_key: k('a'),
    verdict: 'adopt',
    domain: 'docs',
    proposal_kind: 'ops',
    priority: 'P2',
    scores: SCORES_OK,
    acceptance_criteria: GOOD_ACC,
    acceptance_suggestion: '',
    rationale: '理由',
    ...overrides,
  }
}

function writeReview(dir, name, items, extra = {}) {
  const file = path.join(dir, name)
  writeFileSync(file, JSON.stringify({ date: '2026-12-18', items, ...extra }))
  return file
}

test('validateDomain：允许域通过，缺失仅 adopt 拒绝，pending/reject 可空', () => {
  for (const d of ALLOWED_DOMAINS) {
    assert.deepEqual(validateDomain(d, { verdict: 'adopt', label: 'X' }), { ok: true, value: d })
    assert.deepEqual(validateDomain(d, { verdict: 'pending-info', label: 'X' }), { ok: true, value: d })
    assert.deepEqual(validateDomain(d, { verdict: 'reject', label: 'X' }), { ok: true, value: d })
  }
  for (const raw of [undefined, null, '']) {
    const r = validateDomain(raw, { verdict: 'adopt', label: 'PROP-1' })
    assert.equal(r.ok, false)
    assert.match(r.reason, /PROP-1: adopt requires non-empty domain/)
    for (const verdict of ['pending-info', 'reject']) {
      assert.deepEqual(validateDomain(raw, { verdict, label: 'X' }), { ok: true, value: '' })
    }
  }
})

test('validateDomain：硬禁止域与 other 永不放行（含 pending/reject 显式给出）', () => {
  for (const d of DENIED_DOMAINS) {
    for (const verdict of ['adopt', 'pending-info', 'reject']) {
      const r = validateDomain(d, { verdict, label: 'X' })
      assert.equal(r.ok, false, d)
      assert.match(r.reason, /hard-denied/)
    }
  }
  for (const verdict of ['adopt', 'pending-info', 'reject']) {
    const r = validateDomain('other', { verdict, label: 'X' })
    assert.equal(r.ok, false)
    assert.match(r.reason, /"other" is denied/)
  }
  for (const raw of ['unknown-domain', 'docs2', 'DOCS', 'docs_v2', '1docs', '-docs', 'a'.repeat(33), ' docs ']) {
    const r = validateDomain(raw, { verdict: 'adopt', label: 'X' })
    assert.equal(r.ok, false, String(raw))
  }
  const hostPath1 = ['', 'etc', 'passwd'].join('/')
  const hostPath2 = 'C:' + '\\' + 'Users' + '\\' + 'x'
  for (const raw of [hostPath1, hostPath2, 'docs/../x', 'docs\nnext', 'docs\tnext']) {
    const r = validateDomain(raw, { verdict: 'adopt', label: 'X' })
    assert.equal(r.ok, false, String(raw))
    assert.match(r.reason, /must not contain host path|invalid domain|too long/)
    assert.ok(!r.reason.includes(hostPath1) && !r.reason.includes(hostPath2), '不回显宿主路径')
  }
  for (const raw of [123, {}, [], true]) {
    assert.match(validateDomain(raw, { verdict: 'adopt', label: 'X' }).reason, /must be a string/)
  }
})

test('prepare：worksheet 每条留空 domain 占位，不预填/不推断（含 L0 夹带 domain）', () => {
  const l0 = JSON.stringify(rec('PROP-20261218-01', k('a'), { title: 'docs 文档类提案', domain: 'docs' })) + '\n'
  const ws = buildWorksheet(l0)
  assert.equal(ws.items.length, 1)
  assert.equal(ws.items[0].domain, '')
  assert.equal(ws.items[0].review.domain, '')
  assert.equal(ws.items[0].review.verdict, '')
  const review = item({ domain: '' })
  const fileReview = { date: '2026-12-18', items: [review] }
  // 未填 domain 的 adopt 不得由工具推断/默认填充。
  assert.throws(() => buildTriage(JSON.stringify(fileReview), { l0Text: l0 }), /adopt requires non-empty domain/)
})

test('finalize：adopt 合法 domain（六项允许域）写入 triage item，与 priority/risk_level 同级', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n')
  for (const d of ALLOWED_DOMAINS) {
    const f = writeReview(dir, `ok-${d}.json`, [item({ domain: d })])
    const r = cli(['--finalize', '--review', f, '--in', l0File])
    assert.equal(r.status, 0, `${d}: ${r.stderr}`)
    const tr = JSON.parse(r.stdout)
    assert.equal(tr.schema_version, 'proposal-review-v1')
    assert.equal(tr.items[0].domain, d)
    assert.equal(tr.items[0].priority, 'P2')
    assert.equal(tr.items[0].risk_level, 'low')
  }
})

test('finalize：adopt 缺/空/非法/禁止/other/宿主路径 domain 全部拒绝且给 item 与原因', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n')
  const bad = [
    [{ domain: undefined }, /adopt requires non-empty domain/],
    [{ domain: '' }, /adopt requires non-empty domain/],
    [{ domain: null }, /adopt requires non-empty domain/],
    [{ domain: 'other' }, /"other" is denied/],
    [{ domain: 'security' }, /hard-denied/],
    [{ domain: 'contract' }, /hard-denied/],
    [{ domain: ['', 'Users', 'me', 'secret'].join('/') }, /must not contain host path/],
    [{ domain: 'docs/../x' }, /must not contain host path/],
    [{ domain: 'docs\nx' }, /must not contain host path/],
    [{ domain: 'a'.repeat(33) }, /too long/],
    [{ domain: 'NOT-A-DOMAIN' }, /invalid domain token/],
    [{ domain: 'unknown-domain' }, /unknown domain/],
    [{ domain: 123 }, /must be a string/],
  ]
  for (let i = 0; i < bad.length; i++) {
    const [patch, re] = bad[i]
    const it = item(patch)
    if ('domain' in patch && patch.domain === undefined) delete it.domain
    const f = writeReview(dir, `bad-${i}.json`, [it])
    const r = cli(['--finalize', '--review', f, '--in', l0File])
    assert.equal(r.status, 1, `case ${i} 应拒绝`)
    assert.equal(r.stdout, '', `case ${i} 不应输出`)
    assert.match(r.stderr, /PROP-20261218-01:/, `case ${i} 应指明 item`)
    assert.match(r.stderr, re, `case ${i}`)
  }
})

test('finalize：pending-info/reject 可省略 domain；显式给出仍须合法', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, [
    rec('PROP-20261218-01', k('a')),
    rec('PROP-20261218-02', k('b')),
    rec('PROP-20261218-03', k('c')),
    rec('PROP-20261218-04', k('d')),
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  const items = [
    item({ proposal_id: 'PROP-20261218-01', dedupe_key: k('a'), verdict: 'pending-info', domain: undefined, acceptance_criteria: [], acceptance_suggestion: '补标准', rationale: '缺信息' }),
    item({ proposal_id: 'PROP-20261218-02', dedupe_key: k('b'), verdict: 'pending-info', domain: 'tests', acceptance_criteria: [], acceptance_suggestion: '补标准', rationale: '缺信息' }),
    item({ proposal_id: 'PROP-20261218-03', dedupe_key: k('c'), verdict: 'reject', domain: undefined, acceptance_criteria: [], rationale: '不做' }),
    item({ proposal_id: 'PROP-20261218-04', dedupe_key: k('d'), verdict: 'reject', domain: 'observability', acceptance_criteria: [], rationale: '不做' }),
  ]
  for (const it of items) if (it.domain === undefined) delete it.domain
  const f = writeReview(dir, 'non-adopt.json', items)
  const r = cli(['--finalize', '--review', f, '--in', l0File])
  assert.equal(r.status, 0, r.stderr)
  const tr = JSON.parse(r.stdout)
  assert.deepEqual(tr.items.map((x) => x.domain), ['', 'tests', '', 'observability'])
  for (const [verdict, d] of [['pending-info', 'other'], ['pending-info', 'security'], ['reject', 'credentials'], ['reject', '/tmp/x']]) {
    const badItem = item({ verdict, domain: d, acceptance_criteria: [], acceptance_suggestion: '补', rationale: '理由' })
    const bf = writeReview(dir, `bad-nonadopt-${verdict}-${d.replace(/\W/gu, '-')}.json`, [badItem])
    const br = cli(['--finalize', '--review', bf, '--in', l0File])
    assert.equal(br.status, 1, `${verdict}/${d} 应拒绝`)
    assert.equal(br.stdout, '')
  }
})

test('finalize：review 嵌套（worksheet 流）/扁平兼容；--in 重算/幂等/旧 L0 无 domain 不回归', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n')
  const nested = {
    proposal_id: 'PROP-20261218-01',
    dedupe_key: k('a'),
    domain: '',
    proposal_kind: '',
    review: {
      verdict: 'adopt',
      domain: 'scripts',
      proposal_kind: 'ops',
      priority: 'P1',
      scores: SCORES_OK,
      acceptance_criteria: GOOD_ACC,
      acceptance_suggestion: '',
      rationale: '嵌套 review 填写',
    },
  }
  const f1 = writeReview(dir, 'nested.json', [nested])
  const a = cli(['--finalize', '--review', f1, '--in', l0File])
  const b = cli(['--finalize', '--review', f1, '--in', l0File])
  assert.equal(a.status, 0, a.stderr)
  assert.equal(a.stdout, b.stdout, '同输入同字节（幂等）')
  const tr = JSON.parse(a.stdout)
  assert.equal(tr.schema_version, 'proposal-review-v1')
  assert.equal(tr.items[0].domain, 'scripts')
  assert.equal(tr.items[0].mechanical.acceptance_complete, true)
  const md = cli(['--finalize', '--review', f1, '--in', l0File, '--format', 'md'])
  assert.equal(md.status, 0, md.stderr)
  assert.match(md.stdout, /domain：scripts/)
})

test('历史 triage 无 domain 仍合法可读（不强制、不自动回填）；新 triage 写 domain', () => {
  const oldTriagePath = path.resolve('docs/sentinel-logs/triage-2026-12-18.json')
  const old = JSON.parse(readFileSync(oldTriagePath, 'utf8'))
  assert.equal(old.schema_version, 'proposal-review-v1')
  assert.ok(Array.isArray(old.items) && old.items.length > 0)
  assert.ok(old.items.every((x) => !Object.prototype.hasOwnProperty.call(x, 'domain')), '历史 triage 无 domain')
  assert.ok(old.items.every((x) => ['adopt', 'pending-info', 'reject'].includes(x.verdict)))

  const l0NoDomain = JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n'
  const legacyPending = buildTriage(JSON.stringify({
    date: '2026-12-18',
    items: [item({ verdict: 'pending-info', domain: undefined, acceptance_criteria: [], acceptance_suggestion: '补', rationale: '缺' })],
  }), { l0Text: l0NoDomain })
  assert.equal(legacyPending.schema_version, 'proposal-review-v1')
  assert.equal(legacyPending.items[0].domain, '')
  const newAdopt = buildTriage(JSON.stringify({ date: '2026-12-18', items: [item({ domain: 'readonly-ops' })] }), { l0Text: l0NoDomain })
  assert.equal(newAdopt.items[0].domain, 'readonly-ops')
  assert.equal(newAdopt.items[0].risk_level, 'low')
  assert.equal(newAdopt.items[0].mechanical.acceptance_complete, true)
})

test('proposal_kind 与 domain 组合：adopt 两者缺一不可；pending 可省略且不默认 feature', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  const l0 = JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n'
  writeFileSync(l0File, l0)
  const noKind = item({ domain: 'docs', proposal_kind: undefined })
  delete noKind.proposal_kind
  assert.throws(() => buildTriage(JSON.stringify({ date: '2026-12-18', items: [noKind] }), { l0Text: l0 }), /adopt requires non-empty proposal_kind/)
  const noDomain = item({ domain: undefined, proposal_kind: 'feature' })
  delete noDomain.domain
  assert.throws(() => buildTriage(JSON.stringify({ date: '2026-12-18', items: [noDomain] }), { l0Text: l0 }), /adopt requires non-empty domain/)
  const both = buildTriage(JSON.stringify({ date: '2026-12-18', items: [item({ domain: 'tests', proposal_kind: 'feature' })] }), { l0Text: l0 })
  assert.equal(both.schema_version, 'proposal-review-v1')
  assert.equal(both.items[0].domain, 'tests')
  assert.equal(both.items[0].proposal_kind, 'feature')
  const pending = buildTriage(JSON.stringify({
    date: '2026-12-18',
    items: [item({ verdict: 'pending-info', domain: undefined, proposal_kind: undefined, acceptance_criteria: [], acceptance_suggestion: '补', rationale: '缺' })],
  }), { l0Text: l0 })
  assert.equal(pending.items[0].domain, '')
  assert.equal(pending.items[0].proposal_kind, '')
  const old = JSON.parse(readFileSync('docs/sentinel-logs/triage-2026-12-18.json', 'utf8'))
  assert.ok(old.items.every((x) => !Object.prototype.hasOwnProperty.call(x, 'proposal_kind')), '历史 triage 无 proposal_kind')
  const r = cli(['--finalize', '--review', writeReview(dir, 'kind-adopt.json', [item({ proposal_kind: 'ops' })]), '--in', l0File])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).items[0].proposal_kind, 'ops')
})
