#!/usr/bin/env node
/**
 * proposal-import.test.mjs —— L2 dry-run 自测（node --test；只读，不碰平台/台账）
 * 运行：node --test scripts/ops/proposal-import.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { approvalSigningString, approvedContentHash, canonicalJson } from './proposal-import.mjs'
import { dedupeKey } from './proposal-capture.mjs'

const SCRIPT = fileURLToPath(new URL('./proposal-import.mjs', import.meta.url))
const COMPANY = 'demo'
const REPORT = '.AIWS/departments/研发部/PLN-1/tickets/LOCAL-1/att1/deliverables/plan.md'
const SIG = 'a'.repeat(64)
const KEY_ID = 'k-0123456789abcdef'
const HOST = ['', 'Users', 'alice', 'secret.txt'].join('/')

function baseCase(over = {}) {
  const pid = over.proposal_id ?? 'PROP-20261218-02'
  const title = over.title ?? 'low 档 sources 化'
  const source_report = over.source_report ?? REPORT
  const key = over.dedupe_key ?? dedupeKey(COMPANY, source_report, pid, title)
  const priority = over.priority ?? 'P1'
  const l0 = {
    proposal_id: pid,
    source_role: 'PLN',
    title,
    background: '背景：降低失血面',
    expected: '期望：healthz routing.sources 出 low',
    acceptance_criteria: over.l0Criteria ?? [],
    priority,
    risk_level: over.risk_level ?? 'low',
    source_report,
    dedupe_key: key,
    status: 'pending-info',
    ...over.l0Extra,
  }
  const reviewCriteria = over.reviewCriteria ?? [
    { id: 'A1', check: 'healthz routing.sources 含 low', evidence: '只读 healthz 输出' },
    { id: 'A2', check: 'OPS-1 走 deepseek 计费行', evidence: 'cost_daily 只读查询' },
  ]
  const item = {
    proposal_id: pid,
    source_role: 'PLN',
    title,
    priority,
    risk_level: l0.risk_level,
    source_report,
    dedupe_key: key,
    status: 'pending-info',
    verdict: over.verdict ?? 'adopt',
    total_score: 9,
    rationale: over.rationale ?? '直击失血面且验收可测',
    acceptance_criteria: reviewCriteria,
    ...over.triageExtra,
  }
  return { l0, item, key }
}

function approvalFor(c, over = {}) {
  const merged = (over.mergedCriteria ?? [
    { id: 'A1', check: 'healthz routing.sources 含 low', evidence: '只读 healthz 输出' },
    { id: 'A2', check: 'OPS-1 走 deepseek 计费行', evidence: 'cost_daily 只读查询' },
  ])
  const hash = over.approved_content_hash ?? approvedContentHash({
    proposal_id: c.l0.proposal_id,
    title: c.l0.title,
    source_report: c.l0.source_report,
    priority: c.item.priority,
    dedupe_key: c.l0.dedupe_key,
    acceptance_criteria: merged,
  })
  return {
    proposal_id: c.l0.proposal_id,
    decision: 'approve',
    actor: '制作人-甲',
    role: 'producer',
    approved_at: '2026-12-18T12:00:00Z',
    approved_content_hash: hash,
    signature_alg: 'hmac-sha256',
    key_id: KEY_ID,
    signature: SIG,
    ...over.extra,
  }
}

function makeFixture(dir, { cases, approvals, triageExtra = {}, l0ExtraLines = [], signers }) {
  const triage = {
    schema_version: 'proposal-review-v1',
    date: '2026-12-18',
    mode: 'observe',
    reviewer: 'PR-1',
    proposalAutoCreate: false,
    killSwitch: false,
    counts: { total: cases.length, adopt: 0, 'pending-info': 0, reject: 0, skipped: 0 },
    items: cases.map((c) => c.item),
    ...triageExtra,
  }
  const l0Lines = cases.map((c) => JSON.stringify(c.l0)).concat(l0ExtraLines)
  writeFileSync(path.join(dir, 'triage-2026-12-18.json'), JSON.stringify(triage, null, 2))
  writeFileSync(path.join(dir, 'l0.jsonl'), `${l0Lines.join('\n')}\n`)
  if (approvals !== undefined) {
    writeFileSync(path.join(dir, 'approvals.json'), JSON.stringify({
      schema_version: 'proposal-import-approvals-v2',
      domain: 'studio-next/proposal-import/approval',
      signing_version: 1,
      date: '2026-12-18',
      proposalImportEnabled: false,
      signers: signers ?? [{ actor: '制作人-甲', role: 'producer', key_id: KEY_ID }],
      approvals,
    }, null, 2))
  }
  return {
    triage: path.join(dir, 'triage-2026-12-18.json'),
    l0: path.join(dir, 'l0.jsonl'),
    approvals: approvals === undefined ? undefined : path.join(dir, 'approvals.json'),
  }
}

function runCli(args, { cwd, env } = {}) {
  const cleanEnv = { ...process.env, ...env }
  if (env?.PROPOSAL_KILL === undefined) delete cleanEnv.PROPOSAL_KILL
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: cleanEnv, encoding: 'utf8' })
}

function withTemp(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('确认+adopt+验收完整：生成拟建 payload，固定标题/描述块，开关默认关', () => withTemp((dir) => {
  const c = baseCase()
  const f = makeFixture(dir, { cases: [c], approvals: [approvalFor(c)] })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals, '--company', COMPANY], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.schema_version, 'proposal-import-dry-run-v1')
  assert.equal(out.mode, 'dry-run')
  assert.equal(out.dryRun, true)
  assert.equal(out.proposalAutoCreate, false)
  assert.equal(out.proposalImportEnabled, false)
  assert.equal(out.killSwitch, false)
  assert.equal(out.counts.candidates, 1)
  assert.equal(out.counts.rejected, 0)
  const cand = out.candidates[0]
  assert.equal(cand.status, 'would-create')
  assert.equal(cand.ticket.title, `[提案] ${c.l0.proposal_id} ${c.l0.title}`)
  assert.equal(cand.ticket.type, 'task')
  assert.equal(cand.ticket.initialState, '新单')
  const d = cand.ticket.description
  for (const s of ['## 背景', '## 期望', '## 验收标准', '```json', '## 评审摘要', '## 人工确认']) {
    assert.ok(d.includes(s), `description missing ${s}`)
  }
  assert.ok(d.includes(c.l0.source_report))
  assert.ok(d.includes(c.l0.dedupe_key))
  assert.ok(d.includes('A1') && d.includes('A2'))
  assert.equal(cand.approval.signature_verified, false)
  assert.equal(cand.approval.verification, 'deferred-to-daemon')
  assert.equal(cand.approval.actor, '制作人-甲')
  assert.ok(!res.stdout.includes(dir), 'output must not contain host absolute path')
  assert.deepEqual(readdirSync(dir).sort(), ['approvals.json', 'l0.jsonl', 'triage-2026-12-18.json'])
}))

test('验收合并：L0 已有完整验收可继承，review 补缺；review 覆盖同 id', () => withTemp((dir) => {
  const c = baseCase({
    l0Criteria: [{ id: 'A1', check: 'L0 判据', evidence: 'L0 证据' }, { id: 'A3', check: '保留项', evidence: '报告' }],
    reviewCriteria: [{ id: 'A1', check: 'review 覆盖判据', evidence: 'review 证据' }, { id: 'A2', check: '补缺项', evidence: '只读输出' }],
  })
  const merged = [
    { id: 'A1', check: 'review 覆盖判据', evidence: 'review 证据' },
    { id: 'A3', check: '保留项', evidence: '报告' },
    { id: 'A2', check: '补缺项', evidence: '只读输出' },
  ]
  const f = makeFixture(dir, { cases: [c], approvals: [approvalFor(c, { mergedCriteria: merged })] })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 1)
  assert.deepEqual(out.candidates[0].acceptance_criteria.map((x) => x.id), ['A1', 'A3', 'A2'])
  assert.equal(out.candidates[0].acceptance_criteria[0].check, 'review 覆盖判据')
}))

test('未确认（无 approvals）→ rejected unconfirmed，零候选', () => withTemp((dir) => {
  const c = baseCase()
  const f = makeFixture(dir, { cases: [c], approvals: undefined })
  const res = runCli(['--triage', f.triage, '--l0', f.l0], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 0)
  assert.deepEqual(out.rejected.map((r) => [r.proposal_id, r.reason]), [[c.l0.proposal_id, 'unconfirmed']])
}))

test('非 adopt（pending-info/reject）不建单，即使有审批', () => withTemp((dir) => {
  const a = baseCase({ proposal_id: 'PROP-20261218-01', verdict: 'pending-info' })
  const b = baseCase({ proposal_id: 'PROP-20261218-03', title: '另一提案', verdict: 'reject' })
  const f = makeFixture(dir, { cases: [a, b], approvals: [approvalFor(a), approvalFor(b)] })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 0)
  for (const pid of [a.l0.proposal_id, b.l0.proposal_id]) {
    assert.ok(out.rejected.some((r) => r.proposal_id === pid && r.reason === 'not-adopt'))
  }
}))

test('缺验收标准/非法验收标准 → 拒绝留痕', () => withTemp((dir) => {
  const missing = baseCase({ proposal_id: 'PROP-20261218-04', reviewCriteria: [] })
  const invalid = baseCase({
    proposal_id: 'PROP-20261218-05',
    title: '坏验收',
    reviewCriteria: [{ id: 'A1', check: '只写 check', evidence: '' }],
  })
  const f = makeFixture(dir, { cases: [missing, invalid], approvals: [approvalFor(missing, { mergedCriteria: [] }), approvalFor(invalid, { mergedCriteria: [] })] })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 0)
  assert.ok(out.rejected.some((r) => r.proposal_id === 'PROP-20261218-04' && r.reason === 'missing-acceptance-criteria'))
  assert.ok(out.rejected.some((r) => r.proposal_id === 'PROP-20261218-05' && r.reason === 'invalid-acceptance-criteria'))
}))

test('重复（批内 proposal_id/dedupe_key + seen 已建）→ 拒绝或跳过留痕', () => withTemp((dir) => {
  const c1 = baseCase()
  const dupPid = baseCase()
  const dupKey = baseCase({ proposal_id: 'PROP-20261218-06', title: '同键重复', dedupe_key: c1.key })
  const f = makeFixture(dir, { cases: [c1, dupPid, dupKey], approvals: [approvalFor(c1)] })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 0)
  assert.ok(out.rejected.some((r) => r.proposal_id === c1.l0.proposal_id && r.reason === 'duplicate-proposal-id'))
  assert.ok(out.rejected.some((r) => r.proposal_id === 'PROP-20261218-06' && r.reason === 'duplicate-dedupe-key'))
  // seen 命中（proposal_id 或 dedupe_key）→ skipped already-created，零候选
  const dir2 = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-seen-'))
  try {
    const c2 = baseCase({ proposal_id: 'PROP-20261218-07' })
    const f2 = makeFixture(dir2, { cases: [c2], approvals: [approvalFor(c2)] })
    writeFileSync(path.join(dir2, 'seen.txt'), `${c2.l0.dedupe_key}\n`)
    writeFileSync(path.join(dir2, 'seen-ids.txt'), `${c2.l0.proposal_id}\n`)
    for (const seen of ['seen.txt', 'seen-ids.txt']) {
      const r = runCli(['--triage', f2.triage, '--l0', f2.l0, '--approvals', f2.approvals, '--seen', path.join(dir2, seen)], { cwd: dir2 })
      assert.equal(r.status, 0, r.stderr)
      const o = JSON.parse(r.stdout)
      assert.equal(o.counts.candidates, 0)
      assert.deepEqual(o.skipped.map((x) => [x.proposal_id, x.reason]), [[c2.l0.proposal_id, 'already-created']])
    }
  } finally { rmSync(dir2, { recursive: true, force: true }) }
}))

test('越界输入：source_report 绝对路径/.. /反斜杠/宿主路径 → rejected，无候选', () => withTemp((dir) => {
  const bads = ['/etc/passwd', '../evil.md', 'a/../../b.md', 'a\\b.md', 'file:///tmp/x', 'C:/x.md', '.AIWS//x.md']
  const cases = bads.map((p, i) => baseCase({ proposal_id: `PROP-20261218-1${i}`, source_report: p, title: `坏路径${i}` }))
  const f = makeFixture(dir, { cases, approvals: cases.map((c) => approvalFor(c)) })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 0)
  for (const c of cases) {
    assert.ok(out.rejected.some((r) => r.proposal_id === c.l0.proposal_id && (r.reason === 'invalid-source-report' || r.reason === 'host-path-detected')), c.l0.source_report)
  }
  // 正文内宿主绝对路径同样拒绝
  const c = baseCase({ proposal_id: 'PROP-20261218-20', title: '正文越界', l0Extra: { background: '见 ' + ['/Us', 'ers/alice/secret.txt'].join('') } })
  const dir2 = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-host-'))
  try {
    const f2 = makeFixture(dir2, { cases: [c], approvals: [approvalFor(c)] })
    const r = runCli(['--triage', f2.triage, '--l0', f2.l0, '--approvals', f2.approvals], { cwd: dir2 })
    assert.equal(r.status, 0, r.stderr)
    const o = JSON.parse(r.stdout)
    assert.equal(o.counts.candidates, 0)
    assert.ok(o.rejected.some((x) => x.reason === 'invalid-source-report' || x.reason === 'host-path-detected'))
  } finally { rmSync(dir2, { recursive: true, force: true }) }
}))

test('审批校验：hash 失配/缺签名/坏角色/坏时刻/重复审批 → 拒绝', () => withTemp((dir) => {
  const c1 = baseCase({ proposal_id: 'PROP-20261218-21' })
  const c2 = baseCase({ proposal_id: 'PROP-20261218-22', title: 't2' })
  const c3 = baseCase({ proposal_id: 'PROP-20261218-23', title: 't3' })
  const c4 = baseCase({ proposal_id: 'PROP-20261218-24', title: 't4' })
  const c5 = baseCase({ proposal_id: 'PROP-20261218-25', title: 't5' })
  const f = makeFixture(dir, {
    cases: [c1, c2, c3, c4, c5],
    approvals: [
      approvalFor(c1, { approved_content_hash: 'f'.repeat(64) }),
      approvalFor(c2, { extra: { signature: '' } }),
      approvalFor(c3, { extra: { role: 'eng' } }),
      approvalFor(c4, { extra: { approved_at: '2026-12-18 12:00' } }),
      approvalFor(c5),
      approvalFor(c5),
    ],
  })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 0)
  const expect = [
    ['PROP-20261218-21', 'approval-content-hash-mismatch'],
    ['PROP-20261218-22', 'missing-approval-signature'],
    ['PROP-20261218-23', 'invalid-approval-actor'],
    ['PROP-20261218-24', 'invalid-approval-time'],
    ['PROP-20261218-25', 'duplicate-approval'],
  ]
  for (const [pid, reason] of expect) {
    assert.ok(out.rejected.some((r) => r.proposal_id === pid && r.reason === reason), `${pid} ${reason}`)
  }
}))

test('坏 L0 行跳过留痕且不回显原文；好记录不受影响', () => withTemp((dir) => {
  const c = baseCase()
  const f = makeFixture(dir, {
    cases: [c],
    approvals: [approvalFor(c)],
    l0ExtraLines: ['{not json', JSON.stringify({ proposal_id: 'PROP-20261218-99', title: 'x' })],
  })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 1)
  assert.ok(out.inputErrors.some((e) => e.line === 2 && e.reason === 'invalid-json'))
  assert.ok(out.inputErrors.some((e) => e.line === 3 && e.reason !== 'invalid-json'))
  assert.ok(!res.stdout.includes('not json'), 'must not echo raw bad line')
  assert.ok(!res.stdout.includes('"title":"x"'), 'bad line content not echoed')
}))

test('kill switch（CLI 与环境变量）→ killed，零候选，不写 --out', () => withTemp((dir) => {
  const c = baseCase()
  const f = makeFixture(dir, { cases: [c], approvals: [approvalFor(c)] })
  const outFile = path.join(dir, 'out.json')
  for (const [args, env] of [
    [['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals, '--out', outFile, '--kill-switch'], undefined],
    [['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals, '--out', outFile], { PROPOSAL_KILL: '1' }],
  ]) {
    const res = runCli(args, { cwd: dir, env })
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout)
    assert.equal(out.mode, 'killed')
    assert.equal(out.killSwitch, true)
    assert.equal(out.counts.candidates, 0)
    assert.ok(!readdirSync(dir).includes('out.json'))
  }
}))

test('不安全声明 proposalAutoCreate=true → exit 1 fail-closed', () => withTemp((dir) => {
  const c = baseCase()
  const f = makeFixture(dir, { cases: [c], approvals: [approvalFor(c)], triageExtra: { proposalAutoCreate: true } })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 1)
  assert.equal(res.stdout, '')
  assert.match(res.stderr, /proposalAutoCreate/)
}))

test('确定性 + 只读：同输入重跑逐字节一致；--out 只写指定文件；输入不变', () => withTemp((dir) => {
  const c = baseCase()
  const f = makeFixture(dir, { cases: [c], approvals: [approvalFor(c)] })
  const before = Object.fromEntries(readdirSync(dir).sort().map((n) => [n, readFileSync(path.join(dir, n))]))
  const args = ['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals, '--company', COMPANY]
  const r1 = runCli(args, { cwd: dir })
  const r2 = runCli(args, { cwd: dir })
  assert.equal(r1.status, 0, r1.stderr)
  assert.equal(r2.status, 0, r2.stderr)
  assert.equal(r1.stdout, r2.stdout, 'same input must produce identical bytes')
  assert.ok(!r1.stdout.includes(dir), 'no host path in stdout')
  const outFile = path.join(dir, 'dry-run-output.json')
  const r3 = runCli([...args, '--out', outFile], { cwd: dir })
  assert.equal(r3.status, 0, r3.stderr)
  assert.equal(r3.stdout, '')
  assert.equal(readFileSync(outFile, 'utf8'), r1.stdout)
  for (const [name, buf] of Object.entries(before)) {
    assert.deepEqual(readFileSync(path.join(dir, name)), buf, `${name} must be untouched`)
  }
  // 规范化 hash 与内容无关键序
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}')
}))

test('审批签名契约：规范串绑五字段+域/版本；名单/角色/keyId 绑定；文件 lstat 校验', () => withTemp((dir) => {
  const a = {
    proposal_id: 'PROP-20261218-02',
    approved_content_hash: 'b'.repeat(64),
    actor: '制作人-甲',
    role: 'producer',
    approved_at: '2026-12-18T12:00:00Z',
  }
  const s0 = approvalSigningString(a)
  assert.ok(s0.startsWith('studio-next/proposal-import/approval/v1\n'))
  for (const k of ['proposal_id', 'approved_content_hash', 'actor', 'role', 'approved_at']) {
    assert.ok(s0.includes(k), `signing string must bind ${k}`)
  }
  for (const [k, v] of [['proposal_id', 'PROP-20261218-99'], ['approved_content_hash', 'c'.repeat(64)], ['actor', '制作人-乙'], ['role', 'lead'], ['approved_at', '2026-12-18T13:00:00Z']]) {
    assert.notEqual(approvalSigningString({ ...a, [k]: v }), s0, `field ${k} must be bound`)
  }
  const c1 = baseCase({ proposal_id: 'PROP-20261218-26' })
  const c2 = baseCase({ proposal_id: 'PROP-20261218-27', title: 'k2' })
  const f = makeFixture(dir, {
    cases: [c1, c2],
    approvals: [
      approvalFor(c1, { extra: { key_id: 'k-ffffffffffffffff' } }),
      approvalFor(c2, { extra: { key_id: 'bad-key' } }),
    ],
  })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 0)
  assert.ok(out.rejected.some((r) => r.proposal_id === 'PROP-20261218-26' && r.reason === 'approval-role-unbound'))
  assert.ok(out.rejected.some((r) => r.proposal_id === 'PROP-20261218-27' && r.reason === 'invalid-approval-key'))
  const c3 = baseCase({ proposal_id: 'PROP-20261218-28' })
  const dir2 = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-lstat-'))
  try {
    const f2 = makeFixture(dir2, { cases: [c3], approvals: [approvalFor(c3)] })
    chmodSync(f2.approvals, 0o666)
    const r1 = runCli(['--triage', f2.triage, '--l0', f2.l0, '--approvals', f2.approvals], { cwd: dir2 })
    assert.equal(r1.status, 1)
    assert.equal(r1.stdout, '')
    assert.match(r1.stderr, /权限过宽|0600/)
    chmodSync(f2.approvals, 0o600)
    const link = path.join(dir2, 'approvals-link.json')
    symlinkSync(f2.approvals, link)
    const r2 = runCli(['--triage', f2.triage, '--l0', f2.l0, '--approvals', link], { cwd: dir2 })
    assert.equal(r2.status, 1)
    assert.equal(r2.stdout, '')
    assert.match(r2.stderr, /常规文件|符号链接/)
    const bad = JSON.parse(readFileSync(f2.approvals, 'utf8'))
    bad.domain = 'other/domain'
    writeFileSync(f2.approvals, JSON.stringify(bad))
    const r3 = runCli(['--triage', f2.triage, '--l0', f2.l0, '--approvals', f2.approvals], { cwd: dir2 })
    assert.equal(r3.status, 1)
    assert.equal(r3.stdout, '')
    assert.match(r3.stderr, /domain\/signing_version/)
  } finally { rmSync(dir2, { recursive: true, force: true }) }
}))

test('全字段宿主路径拒绝+长度有界（含 CJK 邻接、actor/reviewer/scores/source_role/正文）', () => {
  const runOne = (c, opts = {}) => withTemp((dir) => {
    const f = makeFixture(dir, { cases: [c], approvals: [approvalFor(c, opts.approvalOver ?? {})], triageExtra: opts.triageExtra ?? {}, l0Extra: opts.l0Extra })
    const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
    assert.equal(res.status, 0, res.stderr)
    assert.ok(!res.stdout.includes(HOST), 'host path must not leak to stdout')
    return { res, out: JSON.parse(res.stdout) }
  })
  const expectReason = (pid, reason) => (r) => r.out.rejected.some((x) => x.proposal_id === pid && x.reason === reason)

  const aHost = baseCase({ proposal_id: 'PROP-20261218-30' })
  expectReason(aHost.l0.proposal_id, 'host-path-detected')(runOne(aHost, { approvalOver: { extra: { actor: HOST } } }))

  const rHost = baseCase({ proposal_id: 'PROP-20261218-31' })
  const rr = runOne(rHost, { triageExtra: { reviewer: `评审${HOST}` } })
  expectReason(rHost.l0.proposal_id, 'host-path-detected')(rr)
  assert.equal(rr.out.triage.reviewer, null)

  const sHost = baseCase({ proposal_id: 'PROP-20261218-32' })
  expectReason(sHost.l0.proposal_id, 'host-path-detected')(runOne(sHost, { triageExtra: { scores: { mission: { score: 2, reason: `见${HOST}` } } } }))

  const roleHost = baseCase({ proposal_id: 'PROP-20261218-33', l0Extra: { source_role: `PLN${HOST}` } })
  expectReason(roleHost.l0.proposal_id, 'host-path-detected')(runOne(roleHost))

  const bgHost = baseCase({ proposal_id: 'PROP-20261218-34', l0Extra: { background: `见${HOST} 说明` } })
  expectReason(bgHost.l0.proposal_id, 'host-path-detected')(runOne(bgHost))

  const longTitle = baseCase({ proposal_id: 'PROP-20261218-35', title: '长'.repeat(301) })
  expectReason(longTitle.l0.proposal_id, 'field-too-long')(runOne(longTitle))

  const longActor = baseCase({ proposal_id: 'PROP-20261218-36' })
  expectReason(longActor.l0.proposal_id, 'field-too-long')(runOne(longActor, { approvalOver: { extra: { actor: '甲'.repeat(129) } } }))
})

test('rejected[].detail 安全化：verdict/priority/其它不回显原文且有 120 上限', () => withTemp((dir) => {
  const longMarker = '长'.repeat(300)
  const cases = [
    ['PROP-20261218-50', { verdict: HOST }, 'not-adopt', 'host-path-detected'],
    ['PROP-20261218-51', { verdict: longMarker }, 'not-adopt', 'field-too-long'],
    ['PROP-20261218-52', { priority: HOST }, 'invalid-priority', 'host-path-detected'],
    ['PROP-20261218-53', { priority: longMarker }, 'invalid-priority', 'field-too-long'],
    ['PROP-20261218-54', { reviewCriteria: [{ id: 'A1', check: HOST, evidence: '证据' }] }, 'invalid-acceptance-criteria', 'review:0:host-path'],
  ]
  for (const [pid, over, reason, detail] of cases) {
    const c = baseCase({ proposal_id: pid, ...over })
    const d = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-detail-'))
    try {
      const approvals = pid === 'PROP-20261218-54'
        ? [approvalFor(c, { mergedCriteria: [] }), { proposal_id: HOST }]
        : [approvalFor(c)]
      const f = makeFixture(d, { cases: [c], approvals })
      const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: d })
      assert.equal(res.status, 0, res.stderr)
      assert.ok(!res.stdout.includes(HOST), 'host path must not leak to stdout')
      assert.ok(!res.stdout.includes(longMarker.slice(0, 131)), 'overlong raw value must not leak')
      const out = JSON.parse(res.stdout)
      assert.equal(out.counts.candidates, 0)
      const r = out.rejected.find((x) => x.proposal_id === pid && x.reason === reason)
      assert.ok(r, `missing reject ${reason}`)
      assert.equal(r.detail, detail)
      for (const x of out.rejected) {
        if (x.detail !== undefined) {
          assert.equal(typeof x.detail, 'string')
          assert.ok(x.detail.length <= 120, `detail too long: ${x.detail.length}`)
        }
      }
      if (pid === 'PROP-20261218-54') {
        assert.equal(out.rejected.find((x) => x.reason === 'invalid-approval-entry')?.detail, 'index=1')
      }
    } finally { rmSync(d, { recursive: true, force: true }) }
  }
}))

test('未知/真值 kill 态 fail-closed；日帽与按优先级计数输出', () => withTemp((dir) => {
  const c = baseCase({ proposal_id: 'PROP-20261218-37' })
  const outFile = path.join(dir, 'out.json')
  for (const kill of ['yes', 1, 'false', '1']) {
    const d = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-kill-'))
    try {
      const f = makeFixture(d, { cases: [c], approvals: [approvalFor(c)], triageExtra: { killSwitch: kill } })
      const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals, '--out', outFile], { cwd: d })
      assert.equal(res.status, 0, res.stderr)
      const out = JSON.parse(res.stdout)
      assert.equal(out.mode, 'killed')
      assert.equal(out.killSwitch, true)
      assert.equal(out.counts.candidates, 0)
      assert.ok(!readdirSync(d).includes('out.json'))
    } finally { rmSync(d, { recursive: true, force: true }) }
  }
  const envRes = runCli(['--triage', path.join(dir, 't.json'), '--l0', path.join(dir, 'l.jsonl')], { cwd: dir, env: { PROPOSAL_KILL: 'yes' } })
  assert.equal(envRes.status, 0, envRes.stderr)
  assert.equal(JSON.parse(envRes.stdout).mode, 'killed')

  const p0 = baseCase({ proposal_id: 'PROP-20261218-40', priority: 'P0', title: 'P0 提案' })
  const p1a = baseCase({ proposal_id: 'PROP-20261218-41', priority: 'P1', title: 'P1 甲' })
  const p1b = baseCase({ proposal_id: 'PROP-20261218-42', priority: 'P1', title: 'P1 乙' })
  const f = makeFixture(dir, { cases: [p0, p1a, p1b], approvals: [approvalFor(p0), approvalFor(p1a), approvalFor(p1b)] })
  const res = runCli(['--triage', f.triage, '--l0', f.l0, '--approvals', f.approvals], { cwd: dir })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout)
  assert.equal(out.counts.candidates, 3)
  assert.deepEqual(out.dailyCaps, { P0: 1, P1: 2 })
  assert.deepEqual(out.counts.candidatesByPriority, { P0: 1, P1: 2, P2: 0 })
}))
