#!/usr/bin/env node
/**
 * proposal-release.test.mjs —— L4 release 代签自测（node --test；临时目录+自生成测试 keys）
 * 运行：node --test scripts/ops/proposal-release.test.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  l4ReleaseContentHash,
  l4ReleaseSigningString,
  parseL4ReleaseRequest,
  verifyL4ReleaseRequest,
} from '../../apps/daemon/src/control/proposal-import/l4-policy.ts'

const SCRIPT = fileURLToPath(new URL('./proposal-release.mjs', import.meta.url))
const SOURCE = readFileSync(SCRIPT, 'utf8')
const LEAD_KEY_ID = 'k-0123456789abcdef'
const PRODUCER_KEY_ID = 'k-fedcba9876543210'
const LEAD_SECRET = 'test-lead-secret-0123456789'
const PRODUCER_SECRET = 'test-producer-secret-0123456789'
const TICKET = 'LOCAL-2001'
const PROPOSAL = 'PROP-20261229-01'
const ASSIGNEE = 'AGENT-1'
const REASON = '人工放行：白名单低风险'
const HOST_PATH = ['', 'Users', 'alice', 'private.txt'].join('/')
const TMP_ROOTS = []
after(() => {
  for (const root of TMP_ROOTS.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'proposal-release-test-'))
  TMP_ROOTS.push(root)
  return root
}

function keysDoc() {
  return {
    schema_version: 'proposal-import-approval-keys-v1',
    keys: [
      { keyId: LEAD_KEY_ID, actor: 'LEAD-0', role: 'lead', secret: LEAD_SECRET },
      { keyId: PRODUCER_KEY_ID, actor: 'PRODUCER-0', role: 'producer', secret: PRODUCER_SECRET },
    ],
  }
}

function writeKeys(root, doc = keysDoc(), { raw = false, mode = 0o600 } = {}) {
  const dir = path.join(root, 'control')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'proposal-import.approval-keys.json')
  writeFileSync(file, raw ? doc : `${JSON.stringify(doc, null, 2)}\n`, { mode })
  chmodSync(file, mode)
  return file
}

function runCli(args, extraEnv = {}) {
  const env = { ...process.env }
  delete env.STUDIO_ROOT
  Object.assign(env, extraEnv)
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env })
  return { code: res.status, out: res.stdout ?? '', err: res.stderr ?? '' }
}

function baseArgs(root, over = {}) {
  const args = [
    '--root', root,
    '--ticket', over.ticket ?? TICKET,
    '--proposal', over.proposal ?? PROPOSAL,
    '--assignee', over.assignee ?? ASSIGNEE,
    '--reason', over.reason ?? REASON,
  ]
  if (over.hours !== undefined) args.push('--hours', String(over.hours))
  if (over.keys !== undefined) args.push('--keys', over.keys)
  if (over.actor !== undefined) args.push('--actor', over.actor)
  if (over.check === true) args.push('--check')
  return args
}

function releasePath(root) {
  return path.join(root, 'control', 'proposal-import.release.json')
}

function assertNoSecrets(text) {
  assert.ok(!text.includes(LEAD_SECRET), '输出不得含 Lead secret')
  assert.ok(!text.includes(PRODUCER_SECRET), '输出不得含 Producer secret')
}

test('合法请求：自检通过、原子写 0600、验签/HMAC 签名串一致、输出不含 secret', () => {
  const root = makeRoot()
  writeKeys(root)
  const res = runCli(baseArgs(root))
  assert.equal(res.code, 0, res.err)
  assertNoSecrets(res.out + res.err)
  const summary = JSON.parse(res.out.trim())
  assert.equal(summary.ok, true)
  assert.equal(summary.written, 'control/proposal-import.release.json')
  assert.equal(summary.actor, 'LEAD-0')
  assert.equal(summary.role, 'lead')
  const file = releasePath(root)
  assert.equal(existsSync(file), true)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const req = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(req.schema_version, 'proposal-import-release-v1')
  assert.equal(req.ticket, TICKET)
  assert.equal(req.proposal_id, PROPOSAL)
  assert.equal(req.assignee, ASSIGNEE)
  assert.equal(req.reason, REASON)
  assert.equal(req.actor, 'LEAD-0')
  assert.equal(req.role, 'lead')
  assert.equal(req.key_id, LEAD_KEY_ID)
  assert.equal(req.content_hash, l4ReleaseContentHash(req))
  const payload = { ...req }
  delete payload.signature
  assert.equal(req.signature, createHmac('sha256', LEAD_SECRET).update(l4ReleaseSigningString(payload), 'utf8').digest('hex'))
  const ttlMs = Date.parse(req.expires_at) - Date.parse(req.at)
  assert.ok(ttlMs > 0 && ttlMs <= 24 * 3600 * 1000)
  const parsed = parseL4ReleaseRequest(req)
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    const verified = verifyL4ReleaseRequest(parsed.request, keysDoc().keys, Date.now())
    assert.equal(verified.ok, true, verified.ok ? '' : verified.reason)
  }
})

test('--check 只自检不写；--actor 选制作人；env STUDIO_ROOT 可用；无 schema_version 的 keys 也可读', () => {
  const root = makeRoot()
  const keys = keysDoc()
  delete keys.schema_version
  writeKeys(root, keys)
  const check = runCli(baseArgs(root, { check: true, actor: 'PRODUCER-0' }))
  assert.equal(check.code, 0, check.err)
  assertNoSecrets(check.out + check.err)
  const summary = JSON.parse(check.out.trim())
  assert.equal(summary.check, true)
  assert.equal(summary.actor, 'PRODUCER-0')
  assert.equal(summary.role, 'producer')
  assert.equal(summary.key_id, PRODUCER_KEY_ID)
  assert.equal(summary.written, undefined)
  assert.equal(existsSync(releasePath(root)), false)

  const envRun = runCli([
    '--ticket', TICKET, '--proposal', PROPOSAL, '--assignee', ASSIGNEE, '--reason', REASON, '--hours', '1.5',
  ], { STUDIO_ROOT: root })
  assert.equal(envRun.code, 0, envRun.err)
  assertNoSecrets(envRun.out + envRun.err)
  assert.equal(existsSync(releasePath(root)), true)
  const req = JSON.parse(readFileSync(releasePath(root), 'utf8'))
  assert.ok(Date.parse(req.expires_at) - Date.parse(req.at) <= 2 * 3600 * 1000)
})

test('缺参：缺 --root/env、缺必填项、未知参数均 exit≠0', () => {
  const root = makeRoot()
  writeKeys(root)
  const noRoot = runCli(['--ticket', TICKET, '--proposal', PROPOSAL, '--assignee', ASSIGNEE, '--reason', REASON])
  assert.notEqual(noRoot.code, 0)
  assert.match(noRoot.err, /--root|STUDIO_ROOT/)
  for (const flag of ['--ticket', '--proposal', '--assignee', '--reason']) {
    const args = baseArgs(root)
    const idx = args.indexOf(flag)
    args.splice(idx, 2)
    const res = runCli(args)
    assert.notEqual(res.code, 0, `缺 ${flag} 应失败`)
    assert.match(res.err, new RegExp(flag))
  }
  const unknown = runCli([...baseArgs(root), '--wat'])
  assert.notEqual(unknown.code, 0)
  assert.match(unknown.err, /未知参数/)
  const noValue = runCli([...baseArgs(root), '--hours'])
  assert.notEqual(noValue.code, 0)
  assert.match(noValue.err, /缺参数值/)
})

test('坏 actor / 坏 keys：未找到、非法 JSON、坏 schema、坏条目、权限过宽均拒绝且不泄露 secret', () => {
  const root = makeRoot()
  writeKeys(root)
  const badActor = runCli(baseArgs(root, { actor: 'LEAD-9' }))
  assert.notEqual(badActor.code, 0)
  assert.match(badActor.err, /未找到 actor=LEAD-9/)
  assertNoSecrets(badActor.out + badActor.err)
  assert.equal(existsSync(releasePath(root)), false)

  const badJsonRoot = makeRoot()
  writeKeys(badJsonRoot, '{not json', { raw: true })
  const badJson = runCli(baseArgs(badJsonRoot))
  assert.notEqual(badJson.code, 0)
  assert.match(badJson.err, /不是合法 JSON/)
  assertNoSecrets(badJson.out + badJson.err)

  const badSchemaRoot = makeRoot()
  writeKeys(badSchemaRoot, { ...keysDoc(), schema_version: 'wrong-v1' })
  const badSchema = runCli(baseArgs(badSchemaRoot))
  assert.notEqual(badSchema.code, 0)
  assert.match(badSchema.err, /格式非法/)

  const badEntryRoot = makeRoot()
  const broken = keysDoc()
  broken.keys[0].keyId = 'bad-key-id'
  writeKeys(badEntryRoot, broken)
  const badEntry = runCli(baseArgs(badEntryRoot))
  assert.notEqual(badEntry.code, 0)
  assert.match(badEntry.err, /格式非法/)
  assertNoSecrets(badEntry.out + badEntry.err)

  const missingRoot = makeRoot()
  const missing = runCli(baseArgs(missingRoot))
  assert.notEqual(missing.code, 0)
  assert.match(missing.err, /不可用/)

  const wideRoot = makeRoot()
  writeKeys(wideRoot, keysDoc(), { mode: 0o664 })
  const wide = runCli(baseArgs(wideRoot))
  assert.notEqual(wide.code, 0)
  assert.match(wide.err, /permissions-too-wide/)
  assertNoSecrets(wide.out + wide.err)
})

test('非法 TTL / assignee / reason / proposal / ticket 拒绝且不写文件', () => {
  const root = makeRoot()
  writeKeys(root)
  const cases = [
    [{ hours: 0 }, /--hours/],
    [{ hours: -1 }, /--hours/],
    [{ hours: 24.1 }, /--hours/],
    [{ hours: 'abc' }, /--hours/],
    [{ hours: '' }, /--hours/],
    [{ assignee: '   ' }, /assignee/],
    [{ assignee: 'A\nB' }, /assignee/],
    [{ assignee: HOST_PATH }, /assignee/],
    [{ assignee: 'x'.repeat(129) }, /assignee/],
    [{ reason: '' }, /reason/],
    [{ reason: 'reason\twith-tab' }, /reason/],
    [{ reason: `见 ${HOST_PATH}` }, /reason/],
    [{ reason: 'r'.repeat(257) }, /reason/],
    [{ proposal: 'PROP-bad' }, /proposal/],
    [{ ticket: 'T-1' }, /ticket/],
  ]
  for (const [over, pattern] of cases) {
    const res = runCli(baseArgs(root, over))
    assert.notEqual(res.code, 0, `${JSON.stringify(over)} 应失败`)
    assert.match(res.err, pattern, `${JSON.stringify(over)} 错误信息`)
    assert.ok(!res.out.includes('"ok":true'), `${JSON.stringify(over)} 不得输出成功`)
  }
  assert.equal(existsSync(releasePath(root)), false)
})

test('脚本无宿主路径字面量，且错误/普通输出不打印 key secret', () => {
  assert.equal(SOURCE.includes(['', 'Volumes', 'BigDisk'].join('/')), false)
  const root = makeRoot()
  writeKeys(root)
  const res = runCli(baseArgs(root, { check: true }))
  assert.equal(res.code, 0, res.err)
  assertNoSecrets(res.out + res.err)
  assert.equal(res.out.includes('"secret"'), false)
})
