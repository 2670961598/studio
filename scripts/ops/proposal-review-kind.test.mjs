#!/usr/bin/env node
/**
 * proposal-review-kind.test.mjs —— L1 proposal_kind 契约独立自测（node --test）
 * 覆盖 docs/quality/proposal-import-l4.md §8.1/B4 与 docs/quality/proposal-review.md §2.4：
 * 枚举 ops|feature、仅 adopt 必填、不推断/不默认 feature、缺失/未知=unrecognized、
 * 历史 triage 无字段兼容且不回填、与 domain 同时必填、md 显示。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PROPOSAL_KINDS,
  PROPOSAL_KIND_UNRECOGNIZED,
  classifyProposalKind,
  validateProposalKind,
} from './proposal-review-kind.mjs'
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
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-review-kind-'))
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

test('validateProposalKind/classify：合法枚举通过；缺失/未知读取为 unrecognized（非 feature）', () => {
  assert.deepEqual(PROPOSAL_KINDS, ['ops', 'feature'])
  assert.equal(PROPOSAL_KIND_UNRECOGNIZED, 'unrecognized')
  for (const kind of PROPOSAL_KINDS) {
    for (const verdict of ['adopt', 'pending-info', 'reject']) {
      assert.deepEqual(validateProposalKind(kind, { verdict, label: 'X' }), { ok: true, value: kind })
      assert.equal(classifyProposalKind(kind), kind)
    }
  }
  for (const raw of [undefined, null, '']) {
    const r = validateProposalKind(raw, { verdict: 'adopt', label: 'PROP-1' })
    assert.equal(r.ok, false)
    assert.match(r.reason, /PROP-1: adopt requires non-empty proposal_kind/)
    for (const verdict of ['pending-info', 'reject']) {
      assert.deepEqual(validateProposalKind(raw, { verdict, label: 'X' }), { ok: true, value: '' })
    }
    assert.equal(classifyProposalKind(raw), 'unrecognized')
  }
  for (const raw of ['unknown', 'other', 'OPS', 'Feature', 'unrecognized', 'ops ', ' ops']) {
    assert.equal(classifyProposalKind(raw), 'unrecognized')
  }
})

test('validateProposalKind：非法值/宿主路径/超长/非字符串拒绝且不回显宿主路径', () => {
  for (const raw of ['unknown', 'ops-v2', 'OPS', 'unrecognized', 'other']) {
    const r = validateProposalKind(raw, { verdict: 'adopt', label: 'X' })
    assert.equal(r.ok, false, raw)
    assert.match(r.reason, /invalid proposal_kind/)
  }
  const hostPath = ['', 'Users', 'me', 'secret'].join('/')
  const winPath = 'C:' + '\\' + 'Users' + '\\' + 'x'
  for (const raw of [hostPath, winPath, 'ops/../feature', 'ops\nfeature', 'ops\tfeature']) {
    const r = validateProposalKind(raw, { verdict: 'adopt', label: 'X' })
    assert.equal(r.ok, false)
    assert.match(r.reason, /must not contain host path/)
    assert.ok(!r.reason.includes(hostPath) && !r.reason.includes(winPath), '不回显宿主路径')
  }
  assert.match(validateProposalKind('a'.repeat(33), { verdict: 'adopt', label: 'X' }).reason, /too long/)
  for (const raw of [123, {}, [], true]) {
    assert.match(validateProposalKind(raw, { verdict: 'adopt', label: 'X' }).reason, /must be a string/)
  }
})

test('prepare：worksheet 留空 proposal_kind 占位，不预填/不推断（含 L0 夹带 proposal_kind）', (t) => {
  const dir = tmp(t)
  const l0 = JSON.stringify(rec('PROP-20261218-01', k('a'), { title: 'feature 类提案', proposal_kind: 'feature' })) + '\n'
  const ws = buildWorksheet(l0)
  assert.equal(ws.items.length, 1)
  assert.equal(ws.items[0].proposal_kind, '')
  assert.equal(ws.items[0].review.proposal_kind, '')
  assert.equal(ws.items[0].domain, '')
  const review = { date: '2026-12-18', items: [item({ proposal_kind: undefined })] }
  delete review.items[0].proposal_kind
  assert.throws(() => buildTriage(JSON.stringify(review), { l0Text: l0 }), /adopt requires non-empty proposal_kind/)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, l0)
  const wsMd = cli(['--prepare', '--in', l0File, '--format', 'md'])
  assert.equal(wsMd.status, 0, wsMd.stderr)
  assert.match(wsMd.stdout, /proposal_kind 允许值：ops\|feature/)
})

test('finalize：adopt 合法 ops/feature 通过并写入 triage item；schema_version 不变；MD 显示', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n')
  for (const kind of PROPOSAL_KINDS) {
    const f = writeReview(dir, `ok-${kind}.json`, [item({ proposal_kind: kind })])
    const r = cli(['--finalize', '--review', f, '--in', l0File])
    assert.equal(r.status, 0, `${kind}: ${r.stderr}`)
    const tr = JSON.parse(r.stdout)
    assert.equal(tr.schema_version, 'proposal-review-v1')
    assert.equal(tr.items[0].verdict, 'adopt')
    assert.equal(tr.items[0].domain, 'docs')
    assert.equal(tr.items[0].proposal_kind, kind)
    const md = cli(['--finalize', '--review', f, '--in', l0File, '--format', 'md'])
    assert.equal(md.status, 0, md.stderr)
    assert.match(md.stdout, /proposal_kind/)
    assert.match(md.stdout, new RegExp(`proposal_kind：${kind}`))
  }
})

test('finalize：adopt 缺/非法 proposal_kind 全部拒绝；报 item 与原因、无输出', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n')
  const bad = [
    [{ proposal_kind: undefined }, /adopt requires non-empty proposal_kind/],
    [{ proposal_kind: '' }, /adopt requires non-empty proposal_kind/],
    [{ proposal_kind: null }, /adopt requires non-empty proposal_kind/],
    [{ proposal_kind: 'unrecognized' }, /invalid proposal_kind/],
    [{ proposal_kind: 'other' }, /invalid proposal_kind/],
    [{ proposal_kind: 'feature2' }, /invalid proposal_kind/],
    [{ proposal_kind: 'FEATURE' }, /invalid proposal_kind/],
    [{ proposal_kind: ['', 'Users', 'me'].join('/') }, /must not contain host path/],
    [{ proposal_kind: 'ops/../feature' }, /must not contain host path/],
    [{ proposal_kind: 'ops\nfeature' }, /must not contain host path/],
    [{ proposal_kind: 'a'.repeat(33) }, /too long/],
    [{ proposal_kind: 123 }, /must be a string/],
  ]
  for (let i = 0; i < bad.length; i++) {
    const [patch, re] = bad[i]
    const it = item(patch)
    if ('proposal_kind' in patch && patch.proposal_kind === undefined) delete it.proposal_kind
    const f = writeReview(dir, `bad-${i}.json`, [it])
    const r = cli(['--finalize', '--review', f, '--in', l0File])
    assert.equal(r.status, 1, `case ${i} 应拒绝`)
    assert.equal(r.stdout, '', `case ${i} 不应输出`)
    assert.match(r.stderr, /PROP-20261218-01:/, `case ${i} 应指明 item`)
    assert.match(r.stderr, re, `case ${i}`)
  }
})

test('finalize：pending-info/reject 可省略 proposal_kind（写空串，不默认 feature）；显式给出仍须合法', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, [
    rec('PROP-20261218-01', k('a')),
    rec('PROP-20261218-02', k('b')),
    rec('PROP-20261218-03', k('c')),
    rec('PROP-20261218-04', k('d')),
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  const noKind = [
    item({ proposal_id: 'PROP-20261218-01', dedupe_key: k('a'), verdict: 'pending-info', proposal_kind: undefined, domain: undefined, acceptance_criteria: [], acceptance_suggestion: '补标准', rationale: '缺信息' }),
    item({ proposal_id: 'PROP-20261218-02', dedupe_key: k('b'), verdict: 'pending-info', proposal_kind: 'feature', domain: 'tests', acceptance_criteria: [], acceptance_suggestion: '补标准', rationale: '缺信息' }),
    item({ proposal_id: 'PROP-20261218-03', dedupe_key: k('c'), verdict: 'reject', proposal_kind: undefined, domain: undefined, acceptance_criteria: [], rationale: '不做' }),
    item({ proposal_id: 'PROP-20261218-04', dedupe_key: k('d'), verdict: 'reject', proposal_kind: 'ops', domain: 'observability', acceptance_criteria: [], rationale: '不做' }),
  ]
  for (const it of noKind) {
    if (it.proposal_kind === undefined) delete it.proposal_kind
    if (it.domain === undefined) delete it.domain
  }
  const f = writeReview(dir, 'non-adopt.json', noKind)
  const r = cli(['--finalize', '--review', f, '--in', l0File])
  assert.equal(r.status, 0, r.stderr)
  const tr = JSON.parse(r.stdout)
  assert.deepEqual(tr.items.map((x) => x.proposal_kind), ['', 'feature', '', 'ops'])
  assert.equal(classifyProposalKind(tr.items[0].proposal_kind), 'unrecognized')
  assert.notEqual(tr.items[0].proposal_kind, 'feature')
  for (const [verdict, kind] of [['pending-info', 'other'], ['pending-info', 'unrecognized'], ['reject', 'unknown'], ['reject', '/tmp/x']]) {
    const badItem = item({ verdict, proposal_kind: kind, acceptance_criteria: [], acceptance_suggestion: '补', rationale: '理由' })
    const bf = writeReview(dir, `bad-nonadopt-${verdict}-${kind.replace(/\W/gu, '-')}.json`, [badItem])
    const br = cli(['--finalize', '--review', bf, '--in', l0File])
    assert.equal(br.status, 1, `${verdict}/${kind} 应拒绝`)
    assert.equal(br.stdout, '')
  }
})

test('与 domain 组合：adopt 必须同时有合法 domain 与 proposal_kind', (t) => {
  const dir = tmp(t)
  const l0File = path.join(dir, 'l0.jsonl')
  writeFileSync(l0File, JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n')
  const both = cli(['--finalize', '--review', writeReview(dir, 'both.json', [item({ domain: 'tests', proposal_kind: 'feature' })]), '--in', l0File])
  assert.equal(both.status, 0, both.stderr)
  const tr = JSON.parse(both.stdout)
  assert.equal(tr.items[0].domain, 'tests')
  assert.equal(tr.items[0].proposal_kind, 'feature')

  const noDomain = item({ domain: undefined })
  delete noDomain.domain
  const r1 = cli(['--finalize', '--review', writeReview(dir, 'no-domain.json', [noDomain]), '--in', l0File])
  assert.equal(r1.status, 1)
  assert.match(r1.stderr, /adopt requires non-empty domain/)

  const noKind = item({ proposal_kind: undefined })
  delete noKind.proposal_kind
  const r2 = cli(['--finalize', '--review', writeReview(dir, 'no-kind.json', [noKind]), '--in', l0File])
  assert.equal(r2.status, 1)
  assert.match(r2.stderr, /adopt requires non-empty proposal_kind/)
  assert.equal(r2.stdout, '')
})

test('历史 triage 无 proposal_kind 仍合法可读：读取视为 unrecognized，不自动回填', () => {
  const oldPath = path.resolve('docs/sentinel-logs/triage-2026-12-18.json')
  const old = JSON.parse(readFileSync(oldPath, 'utf8'))
  assert.equal(old.schema_version, 'proposal-review-v1')
  assert.ok(Array.isArray(old.items) && old.items.length > 0)
  assert.ok(old.items.every((x) => !Object.prototype.hasOwnProperty.call(x, 'proposal_kind')), '历史 triage 无 proposal_kind')
  assert.ok(old.items.every((x) => classifyProposalKind(x.proposal_kind) === 'unrecognized'), '历史缺失=unrecognized')
  const l0 = JSON.stringify(rec('PROP-20261218-01', k('a'))) + '\n'
  const newTriage = buildTriage(JSON.stringify({ date: '2026-12-18', items: [item({ proposal_kind: 'feature' })] }), { l0Text: l0 })
  assert.equal(newTriage.schema_version, 'proposal-review-v1')
  assert.equal(newTriage.items[0].proposal_kind, 'feature')
  assert.equal(old.items[0].proposal_kind, undefined, '读取不回填历史对象')
})
