#!/usr/bin/env node
/**
 * proposal-review.test.mjs —— L1 只读评审闸自测（node --test；不联网、不写平台/台账）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acceptanceCompleteness, buildTriage, buildWorksheet, precheck, riskKeywords, run } from './proposal-review.mjs'

const SCRIPT = fileURLToPath(import.meta.url).replace(/\.test\.mjs$/, '.mjs')
const KEYS = ['mission', 'acceptance', 'value_cost', 'duplication', 'dependency', 'contract_security']
const GOOD_ACC = [
  { id: 'A1', check: '运行 node --test exit=0', evidence: '测试输出' },
  { id: 'A2', check: '输出文件非空', evidence: '文件路径' },
]
const SCORES_OK = Object.fromEntries(KEYS.map((k) => [k, { score: 2, reason: `${k} 理由` }]))

function rec(id, key, overrides = {}) {
  return {
    proposal_id: id,
    source_role: 'PLN',
    title: `提案 ${id}`,
    background: '背景。',
    expected: '建议：做法。',
    acceptance_criteria: GOOD_ACC,
    priority: 'P2',
    risk_level: 'medium',
    source_report: '.AIWS/departments/研发部/PLN-1/tickets/LOCAL-1705/att1/deliverables/plan.md',
    dedupe_key: key,
    status: 'collected',
    ...overrides,
  }
}
const k = (ch) => ch.repeat(64)
const jsonl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'

function tmp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function writeTmp(dir, name, content) {
  const file = path.join(dir, name)
  writeFileSync(file, content)
  return file
}
function snapshot(dir) {
  const out = {}
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out[path.relative(dir, p)] = { bytes: readFileSync(p).toString('base64'), mtimeMs: statSync(p).mtimeMs }
    }
  }
  walk(dir)
  return out
}
const cli = (args, opts = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', ...opts })

const R1 = rec('PROP-20261218-01', k('a'), { title: '部署相关提案' })
const R2 = rec('PROP-20261218-02', k('b'), { acceptance_criteria: [], status: 'pending-info' })
const R3 = rec('PROP-20261218-03', k('c'))

test('机械预检纯函数：验收完整度、风险关键词、缺验收强制 pending-info', () => {
  assert.equal(acceptanceCompleteness(GOOD_ACC).complete, true)
  assert.equal(acceptanceCompleteness([]).reason, 'missing-acceptance-criteria')
  assert.equal(acceptanceCompleteness([{ id: 'A1', check: 'x', evidence: '' }]).reason, 'invalid-acceptance-item')
  assert.deepEqual(riskKeywords('需要部署并改 contract 和权限'), ['contract', '权限', '部署'])
  const p1 = precheck(R1)
  assert.equal(p1.acceptance_complete, true)
  assert.equal(p1.forced_verdict, null)
  assert.ok(p1.risk_keyword_flags.includes('部署'))
  const p2 = precheck(R2)
  assert.equal(p2.acceptance_complete, false)
  assert.equal(p2.forced_verdict, 'pending-info')
  assert.equal(p2.forced_verdict_reason, 'missing-acceptance-criteria')
})

test('prepare：schema/缺验收强制/重复键/坏行跳过留痕；JSON 输出确定且只读', (t) => {
  const dir = tmp(t)
  const l0 = jsonl([R1, R2, R2, '{bad json', JSON.stringify({ ...R1, proposal_id: 'PROP-20261218-09', dedupe_key: k('d'), priority: 'P9' })])
  const inFile = writeTmp(dir, 'l0.jsonl', l0)
  const before = snapshot(dir)
  const a = cli(['--prepare', '--in', inFile])
  const b = cli(['--prepare', '--in', inFile])
  assert.equal(a.status, 0, a.stderr)
  assert.equal(a.stderr, '')
  assert.equal(a.stdout, b.stdout, '同输入同字节')
  const ws = JSON.parse(a.stdout)
  assert.equal(ws.schema_version, 'proposal-review-worksheet-v1')
  assert.equal(ws.proposalAutoCreate, false)
  assert.equal(ws.observe, true)
  assert.equal(ws.items.length, 2)
  assert.equal(ws.counts.parsed, 2)
  assert.equal(ws.counts.forced_pending_info, 1)
  assert.equal(ws.counts.skipped, 3)
  assert.deepEqual(ws.skipped_details.map((s) => s.reason), ['duplicate-dedupe-key', 'invalid-json', 'schema:priority'])
  const item1 = ws.items.find((i) => i.proposal_id === 'PROP-20261218-01')
  const item2 = ws.items.find((i) => i.proposal_id === 'PROP-20261218-02')
  assert.deepEqual(item1.mechanical.risk_keyword_flags, ['部署'])
  assert.equal(item1.mechanical.forced_verdict, null)
  assert.equal(item2.mechanical.forced_verdict, 'pending-info')
  assert.equal(item2.status, 'pending-info')
  assert.equal(item2.review.verdict, '')
  assert.equal(item1.domain, '')
  assert.equal(item1.proposal_kind, '')
  assert.equal(item1.review.domain, '')
  assert.equal(item1.review.proposal_kind, '')
  assert.equal(item2.review.domain, '')
  assert.equal(item2.review.proposal_kind, '')
  assert.deepEqual(Object.keys(item2.review.scores), KEYS)
  assert.deepEqual(snapshot(dir), before, 'prepare 不写任何文件')
  assert.ok(!a.stdout.includes(dir), '输出不含宿主绝对路径')
})

test('prepare：支持 stdin 与 --format md；坏 schema/绝对路径来源跳过', (t) => {
  const dir = tmp(t)
  const l0 = jsonl([
    R1,
    rec('PROP-20261218-04', k('e'), { source_report: '/abs/path/plan.md' }),
  ])
  const inFile = writeTmp(dir, 'l0.jsonl', l0)
  const fromStdin = cli(['--prepare'], { input: l0 })
  assert.equal(fromStdin.status, 0, fromStdin.stderr)
  assert.equal(JSON.parse(fromStdin.stdout).items.length, 1)
  const md = cli(['--prepare', '--in', inFile, '--format', 'md'])
  assert.equal(md.status, 0, md.stderr)
  assert.match(md.stdout, /提案评审 worksheet/)
  assert.match(md.stdout, /PROP-20261218-01/)
  const ws = JSON.parse(cli(['--prepare', '--in', inFile]).stdout)
  assert.equal(ws.skipped_details[0].reason, 'schema:source_report')
})

function reviewFixture(overrides = {}) {
  return {
    date: '2026-12-18',
    reviewer: 'PR-1',
    proposalAutoCreate: false,
    items: [
      {
        proposal_id: 'PROP-20261218-01',
        dedupe_key: k('a'),
        verdict: 'adopt',
        domain: 'docs',
        proposal_kind: 'ops',
        priority: 'P1',
        scores: SCORES_OK,
        acceptance_criteria: GOOD_ACC,
        acceptance_suggestion: '',
        rationale: '值得立项',
      },
      {
        proposal_id: 'PROP-20261218-02',
        dedupe_key: k('b'),
        verdict: 'pending-info',
        scores: SCORES_OK,
        acceptance_criteria: [],
        acceptance_suggestion: '补 A1 可测标准',
        rationale: '缺验收标准',
      },
      {
        proposal_id: 'PROP-20261218-03',
        dedupe_key: k('c'),
        verdict: 'reject',
        scores: Object.fromEntries(KEYS.map((x) => [x, { score: 0, reason: '不相关' }])),
        acceptance_criteria: [],
        acceptance_suggestion: '',
        rationale: '重复且无收益',
      },
    ],
    ...overrides,
  }
}

test('finalize：正常三档/6 项评分/验收补全/去重键；JSON+MD 确定且 --out-dir 才写', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', jsonl([R1, R2, R3]))
  const reviewFile = writeTmp(dir, 'review.json', JSON.stringify(reviewFixture(), null, 2))
  const before = snapshot(dir)
  const out = cli(['--finalize', '--review', reviewFile, '--in', l0File])
  assert.equal(out.status, 0, out.stderr)
  const triage = JSON.parse(out.stdout)
  assert.equal(triage.schema_version, 'proposal-review-v1')
  assert.equal(triage.date, '2026-12-18')
  assert.equal(triage.mode, 'observe')
  assert.equal(triage.proposalAutoCreate, false)
  assert.equal(triage.reviewer, 'PR-1')
  assert.deepEqual(triage.counts, { total: 3, adopt: 1, 'pending-info': 1, reject: 1, skipped: 0 })
  assert.deepEqual(triage.items.map((i) => i.proposal_id), ['PROP-20261218-01', 'PROP-20261218-02', 'PROP-20261218-03'])
  assert.equal(triage.items[0].priority, 'P1')
  assert.equal(triage.items[0].domain, 'docs')
  assert.equal(triage.items[0].proposal_kind, 'ops')
  assert.equal(triage.items[1].domain, '')
  assert.equal(triage.items[1].proposal_kind, '')
  assert.equal(triage.items[0].total_score, 12)
  assert.equal(triage.items[0].acceptance_criteria.length, 2)
  assert.equal(triage.items[1].acceptance_criteria.length, 0)
  assert.equal(triage.items[1].mechanical.forced_verdict, 'pending-info')
  assert.equal(triage.items[2].verdict, 'reject')
  assert.deepEqual(snapshot(dir), before, '无 --out-dir 不写任何文件')
  const md = cli(['--finalize', '--review', reviewFile, '--in', l0File, '--format', 'md'])
  assert.equal(md.status, 0, md.stderr)
  assert.match(md.stdout, /# 提案评审 triage（2026-12-18）/)
  assert.match(md.stdout, /proposalAutoCreate=false/)
  assert.match(md.stdout, /proposal_kind/)
  assert.ok(!out.stdout.includes(dir), '输出不含宿主绝对路径')
  assert.ok(!md.stdout.includes(dir), 'MD 不含宿主绝对路径')
  const outDir = path.join(dir, 'out')
  const w1 = cli(['--finalize', '--review', reviewFile, '--in', l0File, '--out-dir', outDir])
  assert.equal(w1.status, 0, w1.stderr)
  const j1 = readFileSync(path.join(outDir, 'triage-2026-12-18.json'))
  const m1 = readFileSync(path.join(outDir, 'triage-2026-12-18.md'))
  const w2 = cli(['--finalize', '--review', reviewFile, '--in', l0File, '--out-dir', outDir])
  assert.equal(w2.status, 0, w2.stderr)
  assert.deepEqual(readFileSync(path.join(outDir, 'triage-2026-12-18.json')), j1, 'JSON 同字节')
  assert.deepEqual(readFileSync(path.join(outDir, 'triage-2026-12-18.md')), m1, 'MD 同字节')
  assert.deepEqual(readdirSync(outDir).sort(), ['triage-2026-12-18.json', 'triage-2026-12-18.md'])
})

test('缺验收强制 pending-info：最终 adopt 必须完成合法 acceptance_criteria', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', jsonl([R2]))
  const baseItem = {
    proposal_id: 'PROP-20261218-02',
    dedupe_key: k('b'),
    verdict: 'adopt',
    domain: 'docs',
    proposal_kind: 'ops',
    priority: 'P2',
    scores: SCORES_OK,
    acceptance_criteria: [],
    acceptance_suggestion: '',
    rationale: '想直接立项',
  }
  const badFile = writeTmp(dir, 'bad.json', JSON.stringify({ date: '2026-12-18', items: [baseItem] }))
  const bad = cli(['--finalize', '--review', badFile, '--in', l0File])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /adopt requires completed valid acceptance_criteria/)
  assert.equal(bad.stdout, '')
  const goodFile = writeTmp(dir, 'good.json', JSON.stringify({
    date: '2026-12-18',
    items: [{ ...baseItem, acceptance_criteria: GOOD_ACC, acceptance_suggestion: '已补全' }],
  }))
  const good = cli(['--finalize', '--review', goodFile, '--in', l0File])
  assert.equal(good.status, 0, good.stderr)
  const triage = JSON.parse(good.stdout)
  assert.equal(triage.items[0].verdict, 'adopt')
  assert.equal(triage.items[0].status, 'collected')
  assert.equal(triage.items[0].source_status, 'pending-info')
  assert.equal(triage.items[0].mechanical.forced_verdict, null)
  assert.equal(triage.items[0].mechanical.acceptance_complete, true)
  assert.equal(triage.items[0].mechanical.source_forced_verdict_reason, 'missing-acceptance-criteria')
  assert.equal(triage.items[0].acceptance_criteria.length, 2)
})

test('坏分数/坏结论/坏去重键/偷开 proposalAutoCreate 拒绝（exit 1，无输出）', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', jsonl([R1]))
  const cases = [
    ['score 3', { scores: { ...SCORES_OK, mission: { score: 3, reason: 'x' } } }, /score mission must be integer 0-2/],
    ['score 缺理由', { scores: { ...SCORES_OK, mission: { score: 1, reason: '' } } }, /score mission needs reason/],
    ['缺一项分数', { scores: { mission: SCORES_OK.mission } }, /missing score acceptance/],
    ['坏结论', { verdict: 'approve' }, /verdict must be adopt\|pending-info\|reject/],
    ['缺 rationale', { rationale: '' }, /rationale is required/],
    ['pending 无补全建议', { verdict: 'pending-info', acceptance_suggestion: '' }, /pending-info requires acceptance_suggestion/],
    ['坏去重键', { dedupe_key: 'not-a-key' }, /invalid dedupe_key/],
    ['去重键与 L0 不符', { dedupe_key: k('f') }, /not found in L0 input|mismatch/],
    ['adopt 标 P3', { priority: 'P3', verdict: 'adopt' }, /adopt priority must be P0-P2/],
  ]
  for (const [name, patch, re] of cases) {
    const item = {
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
      ...patch,
    }
    const f = writeTmp(dir, `bad-${name.replace(/[^a-z0-9]/gi, '-')}.json`, JSON.stringify({ date: '2026-12-18', items: [item] }))
    const r = cli(['--finalize', '--review', f, '--in', l0File])
    assert.equal(r.status, 1, `${name} 应拒绝`)
    assert.equal(r.stdout, '', `${name} 不应输出`)
    assert.match(r.stderr, re, name)
  }
  const auto = writeTmp(dir, 'auto.json', JSON.stringify({ date: '2026-12-18', proposalAutoCreate: true, items: [] }))
  const ar = cli(['--finalize', '--review', auto])
  assert.equal(ar.status, 1)
  assert.match(ar.stderr, /proposalAutoCreate must be false/)
  const badJson = writeTmp(dir, 'badjson.json', '{bad')
  assert.equal(cli(['--finalize', '--review', badJson]).status, 1)
})

test('重复键：prepare 跳过重复；finalize 进程内/--seen 同键只评一次并留痕', (t) => {
  const dir = tmp(t)
  const dupL0 = jsonl([R1, { ...R1, title: '另一标题' }, { ...R1, dedupe_key: k('d') }])
  const ws = buildWorksheet(dupL0)
  assert.equal(ws.items.length, 1)
  assert.deepEqual(ws.skipped_details.map((s) => s.reason), ['duplicate-dedupe-key', 'duplicate-proposal-id'])
  const review = {
    date: '2026-12-18',
    items: [
      { proposal_id: 'PROP-20261218-01', dedupe_key: k('a'), verdict: 'adopt', domain: 'docs', proposal_kind: 'ops', priority: 'P2', scores: SCORES_OK, acceptance_criteria: GOOD_ACC, rationale: '一次' },
      { proposal_id: 'PROP-20261218-01', dedupe_key: k('a'), verdict: 'reject', rationale: '二次应跳过' },
    ],
  }
  const reviewFile = writeTmp(dir, 'dup.json', JSON.stringify(review))
  const r = cli(['--finalize', '--review', reviewFile])
  assert.equal(r.status, 0, r.stderr)
  const t1 = JSON.parse(r.stdout)
  assert.equal(t1.items.length, 1)
  assert.equal(t1.skipped_details.length, 1)
  assert.equal(t1.skipped_details[0].reason, 'duplicate-key-seen')
  const seenFile = writeTmp(dir, 'seen.txt', `${k('a')}\n`)
  const r2 = cli(['--finalize', '--review', reviewFile, '--seen', seenFile])
  assert.equal(r2.status, 0, r2.stderr)
  const t2 = JSON.parse(r2.stdout)
  assert.equal(t2.items.length, 0)
  assert.equal(t2.counts.skipped, 2)
  assert.ok(t2.skipped_details.every((s) => s.reason === 'duplicate-key-seen'))
})

test('finalize --in 坏行跳过留痕；非法文件/用法错误返回码正确', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', `${jsonl([R1])}{bad\n`)
  const reviewFile = writeTmp(dir, 'r.json', JSON.stringify({
    date: '2026-12-18',
    items: [{ proposal_id: 'PROP-20261218-01', dedupe_key: k('a'), verdict: 'adopt', domain: 'docs', proposal_kind: 'ops', priority: 'P2', scores: SCORES_OK, acceptance_criteria: GOOD_ACC, rationale: '理由' }],
  }))
  const r = cli(['--finalize', '--review', reviewFile, '--in', l0File])
  assert.equal(r.status, 0, r.stderr)
  const tr = JSON.parse(r.stdout)
  assert.equal(tr.skipped_details.length, 1)
  assert.equal(tr.skipped_details[0].reason, 'l0:invalid-json')
  assert.equal(cli(['--prepare', '--finalize']).status, 2)
  assert.equal(cli([]).status, 2)
  assert.equal(cli(['--finalize']).status, 2)
  assert.equal(cli(['--finalize', '--review', path.join(dir, 'nope.json')]).status, 1)
})

test('kill switch fail-closed：不产出 worksheet/triage、不写文件', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', jsonl([R1]))
  const reviewFile = writeTmp(dir, 'r.json', JSON.stringify(reviewFixture()))
  const before = snapshot(dir)
  const kp = cli(['--prepare', '--in', l0File, '--kill-switch'])
  assert.equal(kp.status, 0, kp.stderr)
  const kpObj = JSON.parse(kp.stdout)
  assert.equal(kpObj.mode, 'killed')
  assert.equal(kpObj.killSwitch, true)
  assert.equal(kpObj.proposalAutoCreate, false)
  assert.deepEqual(kpObj.items, [])
  const outDir = path.join(dir, 'out')
  const kf = cli(['--finalize', '--review', reviewFile, '--kill-switch', '--out-dir', outDir])
  assert.equal(kf.status, 0, kf.stderr)
  assert.equal(JSON.parse(kf.stdout).mode, 'killed')
  assert.deepEqual(snapshot(dir), before)
})

test('run() 纯入口：prepare/finalize 可注入 io；默认输出 JSON；无宿主路径', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', jsonl([R1]))
  const chunks = []
  const errs = []
  const io = { stdout: { write: (s) => chunks.push(s) }, stderr: { write: (s) => errs.push(s) } }
  const code = run(['--prepare', '--in', l0File], io)
  assert.equal(code, 0)
  assert.equal(errs.join(''), '')
  const out = chunks.join('')
  assert.equal(JSON.parse(out).items.length, 1)
  assert.ok(!out.includes(dir))
  const triage = buildTriage(JSON.stringify(reviewFixture()), { l0Text: jsonl([R1, R2, R3]), seenKeys: new Set() })
  assert.equal(triage.counts.total, 3)
})

test('MF-1：L0 已有完整验收可被 adopt 继承，review 可仅补缺；L0 缺且 review 不补仍拒', (t) => {
  const dir = tmp(t)
  const l0Complete = writeTmp(dir, 'l0-complete.jsonl', jsonl([R1]))
  const adoptBase = {
    proposal_id: 'PROP-20261218-01',
    dedupe_key: k('a'),
    verdict: 'adopt',
    domain: 'docs',
    proposal_kind: 'ops',
    priority: 'P1',
    scores: SCORES_OK,
    rationale: '沿用 L0 验收',
  }
  const f1 = writeTmp(dir, 'r-inherit.json', JSON.stringify({ date: '2026-12-18', items: [adoptBase] }))
  const r1 = cli(['--finalize', '--review', f1, '--in', l0Complete])
  assert.equal(r1.status, 0, r1.stderr)
  const t1 = JSON.parse(r1.stdout)
  assert.equal(t1.items[0].verdict, 'adopt')
  assert.deepEqual(t1.items[0].acceptance_criteria, GOOD_ACC)
  assert.equal(t1.items[0].mechanical.acceptance_complete, true)
  const extra = { id: 'A3', check: '补测通知落盘', evidence: '通知文件' }
  const f2 = writeTmp(dir, 'r-merge.json', JSON.stringify({
    date: '2026-12-18',
    items: [{ ...adoptBase, acceptance_criteria: [extra] }],
  }))
  const r2 = cli(['--finalize', '--review', f2, '--in', l0Complete])
  assert.equal(r2.status, 0, r2.stderr)
  const t2 = JSON.parse(r2.stdout)
  assert.deepEqual(t2.items[0].acceptance_criteria.map((c) => c.id), ['A3', 'A1', 'A2'])
  const l0Missing = writeTmp(dir, 'l0-missing.jsonl', jsonl([R2]))
  const f3 = writeTmp(dir, 'r-noacc.json', JSON.stringify({
    date: '2026-12-18',
    items: [{
      proposal_id: 'PROP-20261218-02',
      dedupe_key: k('b'),
      verdict: 'adopt',
      domain: 'docs',
      proposal_kind: 'ops',
      priority: 'P2',
      scores: SCORES_OK,
      acceptance_criteria: [],
      rationale: '缺验收仍想 adopt',
    }],
  }))
  const r3 = cli(['--finalize', '--review', f3, '--in', l0Missing])
  assert.equal(r3.status, 1)
  assert.match(r3.stderr, /adopt requires completed valid acceptance_criteria/)
  assert.equal(r3.stdout, '')
})

test('MF-2：--in 下 mechanical 由 L0 重算，review 篡改字段被忽略', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', jsonl([R1, R2]))
  const fakeTrue = { schema_ok: true, acceptance_complete: true, acceptance_reason: null, forced_verdict: null, forced_verdict_reason: null, risk_keyword_flags: [] }
  const fakeFalse = { schema_ok: false, acceptance_complete: false, acceptance_reason: 'forged', forced_verdict: 'pending-info', forced_verdict_reason: 'forged', risk_keyword_flags: ['伪造'] }
  const bad = writeTmp(dir, 'tampered-adopt.json', JSON.stringify({
    date: '2026-12-18',
    items: [{
      proposal_id: 'PROP-20261218-02',
      dedupe_key: k('b'),
      verdict: 'adopt',
      domain: 'docs',
      proposal_kind: 'ops',
      priority: 'P2',
      scores: SCORES_OK,
      acceptance_criteria: [],
      rationale: '伪造 mechanical 想过闸',
      mechanical: fakeTrue,
    }],
  }))
  const br = cli(['--finalize', '--review', bad, '--in', l0File])
  assert.equal(br.status, 1)
  assert.match(br.stderr, /adopt requires completed valid acceptance_criteria/)
  const good = writeTmp(dir, 'tampered-out.json', JSON.stringify({
    date: '2026-12-18',
    items: [
      {
        proposal_id: 'PROP-20261218-01',
        dedupe_key: k('a'),
        verdict: 'adopt',
        domain: 'docs',
        proposal_kind: 'ops',
        priority: 'P2',
        scores: SCORES_OK,
        acceptance_criteria: GOOD_ACC,
        rationale: '真实 L0 验收完整',
        mechanical: fakeFalse,
      },
      {
        proposal_id: 'PROP-20261218-02',
        dedupe_key: k('b'),
        verdict: 'pending-info',
        priority: 'P2',
        scores: SCORES_OK,
        acceptance_criteria: [],
        acceptance_suggestion: '补验收',
        rationale: 'L0 缺验收',
        mechanical: fakeTrue,
      },
    ],
  }))
  const gr = cli(['--finalize', '--review', good, '--in', l0File])
  assert.equal(gr.status, 0, gr.stderr)
  const tr = JSON.parse(gr.stdout)
  const i1 = tr.items.find((i) => i.proposal_id === 'PROP-20261218-01')
  const i2 = tr.items.find((i) => i.proposal_id === 'PROP-20261218-02')
  assert.equal(i1.mechanical.schema_ok, true)
  assert.equal(i1.mechanical.acceptance_complete, true)
  assert.equal(i1.mechanical.forced_verdict, null)
  assert.deepEqual(i1.mechanical.risk_keyword_flags, ['部署'])
  assert.equal(i2.mechanical.acceptance_complete, false)
  assert.equal(i2.mechanical.acceptance_reason, 'missing-acceptance-criteria')
  assert.equal(i2.mechanical.forced_verdict, 'pending-info')
  assert.deepEqual(i2.mechanical.risk_keyword_flags, [])
})

test('MF-3：--seen 对象格式兼容 proposal.seen.<key> 与裸 64hex 键', (t) => {
  const dir = tmp(t)
  const reviewFile = writeTmp(dir, 'r.json', JSON.stringify({
    date: '2026-12-18',
    items: [{ proposal_id: 'PROP-20261218-01', dedupe_key: k('a'), verdict: 'adopt', domain: 'docs', proposal_kind: 'ops', priority: 'P2', scores: SCORES_OK, acceptance_criteria: GOOD_ACC, rationale: '理由' }],
  }))
  for (const [name, obj] of [
    ['prefixed', { [`proposal.seen.${k('a')}`]: { state: 'triaged' } }],
    ['bare', { [k('a')]: { state: 'triaged' } }],
    ['prefixed-arr', { seen: [`proposal.seen.${k('a')}`] }],
  ]) {
    const seenFile = writeTmp(dir, `seen-${name}.json`, JSON.stringify(obj))
    const r = cli(['--finalize', '--review', reviewFile, '--seen', seenFile])
    assert.equal(r.status, 0, `${name}: ${r.stderr}`)
    const tr = JSON.parse(r.stdout)
    assert.equal(tr.items.length, 0, name)
    assert.equal(tr.counts.skipped, 1, name)
    assert.equal(tr.skipped_details[0].reason, 'duplicate-key-seen', name)
  }
})

test('MF-4：PROPOSAL_KILL=1 环境变量 fail-closed，不产出/不写文件', (t) => {
  const dir = tmp(t)
  const l0File = writeTmp(dir, 'l0.jsonl', jsonl([R1]))
  const reviewFile = writeTmp(dir, 'r.json', JSON.stringify(reviewFixture()))
  const before = snapshot(dir)
  const env = { ...process.env, PROPOSAL_KILL: '1' }
  const kp = cli(['--prepare', '--in', l0File], { env })
  assert.equal(kp.status, 0, kp.stderr)
  const kpObj = JSON.parse(kp.stdout)
  assert.equal(kpObj.mode, 'killed')
  assert.equal(kpObj.killSwitch, true)
  const outDir = path.join(dir, 'out')
  const kf = cli(['--finalize', '--review', reviewFile, '--in', l0File, '--out-dir', outDir], { env })
  assert.equal(kf.status, 0, kf.stderr)
  assert.equal(JSON.parse(kf.stdout).mode, 'killed')
  assert.deepEqual(snapshot(dir), before)
  const ok = cli(['--prepare', '--in', l0File], { env: { ...process.env, PROPOSAL_KILL: '0' } })
  assert.equal(ok.status, 0, ok.stderr)
  assert.notEqual(JSON.parse(ok.stdout).mode, 'killed')
})
