#!/usr/bin/env node
/**
 * proposal-release.mjs —— Lead/制作人 L4 release 代签（一次性 HMAC；固化自 12-25 一次性 helper）
 *
 * 用法：node scripts/ops/proposal-release.mjs --root <rootDir> --ticket <LOCAL-...>
 *   --proposal <PROP-...> --assignee <具名> --reason <原因> [--hours 12]
 *   [--keys <approval-keys.json>] [--actor LEAD-0] [--check]
 * 规则/验签唯一源：apps/daemon/src/control/proposal-import/l4-policy.ts；
 * 凭据：--keys 或 <root>/control/proposal-import.approval-keys.json（0600 受控文件）；
 * 输出：<root>/control/proposal-import.release.json（0600，原子写）；--check 只自检不写。
 * 安全：不打印密钥/签名原文；错误只报分类/原因；不硬编码宿主路径；TTL ≤24h。
 * 自测：node --test scripts/ops/proposal-release.test.mjs
 */
import { createHmac, randomBytes } from 'node:crypto'
import { chmodSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  l4ReleaseContentHash,
  l4ReleaseSigningString,
  parseL4ReleaseRequest,
  verifyL4ReleaseRequest,
} from '../../apps/daemon/src/control/proposal-import/l4-policy.ts'
import {
  APPROVAL_KEYS_SCHEMA_VERSION,
  parseProposalApprovalKeysDocument,
} from '../../apps/daemon/src/control/proposal-import/approval-keys.ts'
import { readSecureText } from '../../apps/daemon/src/control/proposal-import/channel.ts'
import { hasHostPath } from '../../apps/daemon/src/control/proposal-import/validation.ts'
import { PROP_ID_RE } from '../../apps/daemon/src/control/proposal-import/types.ts'
import { writeJsonAtomic } from '../../apps/daemon/src/control/channel/file-io.ts'

const EXIT = { ok: 0, fail: 1, usage: 2 }
const OUTPUT_REL = 'control/proposal-import.release.json'
const KEYS_REL = 'control/proposal-import.approval-keys.json'
const KEYS_MAX_BYTES = 64 * 1024
const DEFAULT_HOURS = 12
const MAX_HOURS = 24
const TICKET_RE = /^LOCAL-[0-9]+$/
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const USAGE = `用法：node scripts/ops/proposal-release.mjs --root <rootDir> --ticket <LOCAL-...>
        --proposal <PROP-...> --assignee <具名> --reason <原因> [--hours 12]
        [--keys <approval-keys.json>] [--actor LEAD-0] [--check]
  --root <dir>       公司根目录（必填；缺省读 env STUDIO_ROOT）
  --ticket <id>      平台单号（LOCAL-<数字>）
  --proposal <id>    提案号（PROP-YYYYMMDD-NN）
  --assignee <name>  具名执行人（非空、无控制符/宿主路径、≤128）
  --reason <text>    放行原因（非空、无控制符/宿主路径、≤256）
  --hours <n>        有效小时数（默认 12；>0 且 ≤24）
  --keys <file>      审批密钥文件（默认 <root>/control/proposal-import.approval-keys.json）
  --actor <id>       签名 actor（默认 LEAD-0；须为 keys 中 lead/producer）
  --check            只做 parse+verify 自检，不写 release 文件
  --help, -h         显示本说明
退出码：0=成功；1=密钥/IO/自检失败；2=参数/输入错误。`

class CliError extends Error {
  constructor(message, exitCode = EXIT.fail) {
    super(message)
    this.exitCode = exitCode
  }
}

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseArgs(argv) {
  const opts = {
    root: undefined,
    ticket: undefined,
    proposal: undefined,
    assignee: undefined,
    reason: undefined,
    hours: String(DEFAULT_HOURS),
    keys: undefined,
    actor: 'LEAD-0',
    check: false,
    help: false,
  }
  const valueFlags = new Map([
    ['--root', 'root'], ['--ticket', 'ticket'], ['--proposal', 'proposal'],
    ['--assignee', 'assignee'], ['--reason', 'reason'], ['--hours', 'hours'],
    ['--keys', 'keys'], ['--actor', 'actor'],
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') { opts.help = true; continue }
    if (token === '--check') { opts.check = true; continue }
    const field = valueFlags.get(token)
    if (field !== undefined) {
      const value = argv[i + 1]
      if (value === undefined || (value.startsWith('--') && value.length > 2)) {
        throw new CliError(`${token} 缺参数值`, EXIT.usage)
      }
      opts[field] = value
      i += 1
      continue
    }
    throw new CliError(`未知参数：${token}`, EXIT.usage)
  }
  return opts
}

function requireText(value, label, max, usageError = true) {
  if (typeof value !== 'string') throw new CliError(`缺少 ${label}`, usageError ? EXIT.usage : EXIT.fail)
  const trimmed = value.trim()
  if (trimmed === '') throw new CliError(`${label} 不能为空`, EXIT.usage)
  if (trimmed.length > max) throw new CliError(`${label} 超长（上限 ${max}）`, EXIT.usage)
  if (CONTROL_RE.test(trimmed)) throw new CliError(`${label} 含非法控制符`, EXIT.usage)
  if (hasHostPath(trimmed)) throw new CliError(`${label} 含宿主路径`, EXIT.usage)
  return trimmed
}

function parseHours(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) throw new CliError(`--hours 非法：${String(raw)}（需 0<n≤24 的数字）`, EXIT.usage)
  const hours = Number(text)
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_HOURS) {
    throw new CliError(`--hours 非法：${String(raw)}（需 0<n≤24）`, EXIT.usage)
  }
  return hours
}

function loadKeys(text) {
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    throw new CliError('审批密钥文件不是合法 JSON', EXIT.fail)
  }
  if (!isObj(doc)) throw new CliError('审批密钥文件格式非法（invalid-document）', EXIT.fail)
  if (doc.schema_version === undefined && Array.isArray(doc.keys)) {
    doc = { schema_version: APPROVAL_KEYS_SCHEMA_VERSION, keys: doc.keys }
  }
  const parsed = parseProposalApprovalKeysDocument(JSON.stringify(doc))
  if (!parsed.ok) throw new CliError(`审批密钥文件格式非法（${parsed.reason}）`, EXIT.fail)
  return parsed.keys
}

function selectKey(keys, actor, now) {
  const candidates = keys.filter((key) => key.actor === actor)
  if (candidates.length === 0) throw new CliError(`未找到 actor=${actor} 的 Lead/制作人密钥`, EXIT.fail)
  const active = candidates.find((key) => key.expiresAt === undefined || now <= key.expiresAt)
  if (active === undefined) throw new CliError(`actor=${actor} 的密钥均已过期`, EXIT.fail)
  return active
}

export function run(argv, env = process.env) {
  let opts
  try {
    opts = parseArgs(argv)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    process.stderr.write(`proposal-release：${message}\n${USAGE}\n`)
    return e instanceof CliError ? e.exitCode : EXIT.usage
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`)
    return EXIT.ok
  }
  try {
    const rootRaw = opts.root ?? env.STUDIO_ROOT
    if (typeof rootRaw !== 'string' || rootRaw.trim() === '') {
      throw new CliError('缺少 --root（或环境变量 STUDIO_ROOT）', EXIT.usage)
    }
    if (CONTROL_RE.test(rootRaw)) throw new CliError('--root 含非法控制符', EXIT.usage)
    const root = path.resolve(rootRaw)
    const ticket = requireText(opts.ticket, '--ticket', 128)
    if (!TICKET_RE.test(ticket)) throw new CliError(`--ticket 非法：${ticket}（需 LOCAL-<数字>）`, EXIT.usage)
    const proposalId = requireText(opts.proposal, '--proposal', 64)
    if (!PROP_ID_RE.test(proposalId)) throw new CliError(`--proposal 非法：${proposalId}（需 PROP-YYYYMMDD-NN）`, EXIT.usage)
    const assignee = requireText(opts.assignee, '--assignee', 128)
    const reason = requireText(opts.reason, '--reason', 256)
    const hours = parseHours(opts.hours)
    const actor = requireText(opts.actor, '--actor', 128)
    const keysPath = opts.keys === undefined
      ? path.join(root, 'control', 'proposal-import.approval-keys.json')
      : path.resolve(opts.keys)
    const now = Date.now()
    const read = readSecureText(keysPath, {
      requireNoGroupOtherWrite: true,
      maxBytes: KEYS_MAX_BYTES,
      label: 'approval-keys',
    })
    if (!read.ok) {
      throw new CliError(`审批密钥文件不可用（${read.reason}；需常规文件/非符号链接/属主=当前用户/禁组其他写/≤64KiB）`, EXIT.fail)
    }
    const keys = loadKeys(read.text)
    const key = selectKey(keys, actor, now)
    const expiresMs = now + hours * 3600 * 1000
    const base = {
      schema_version: 'proposal-import-release-v1',
      ticket,
      proposal_id: proposalId,
      assignee,
      actor: key.actor,
      role: key.role,
      reason,
      at: new Date(now).toISOString(),
      expires_at: new Date(expiresMs).toISOString(),
      nonce: randomBytes(24).toString('hex'),
    }
    const content_hash = l4ReleaseContentHash(base)
    const payload = { ...base, content_hash, key_id: key.keyId }
    const signature = createHmac('sha256', key.secret)
      .update(l4ReleaseSigningString(payload), 'utf8')
      .digest('hex')
    const request = { ...payload, signature }
    const parsed = parseL4ReleaseRequest(request)
    if (!parsed.ok) throw new CliError(`release 自检失败（parse：${parsed.reason}）`, EXIT.fail)
    const verified = verifyL4ReleaseRequest(parsed.request, keys, now)
    if (!verified.ok) throw new CliError(`release 自检失败（verify：${verified.reason}）`, EXIT.fail)
    const summary = {
      ok: true,
      check: opts.check,
      ticket,
      proposal_id: proposalId,
      assignee,
      actor: key.actor,
      role: key.role,
      key_id: key.keyId,
      expires_at: base.expires_at,
    }
    if (!opts.check) {
      const out = path.join(root, 'control', 'proposal-import.release.json')
      writeJsonAtomic(out, parsed.request, { mode: 0o600, tmpSuffix: `${String(process.pid)}-${String(Date.now())}` })
      chmodSync(out, 0o600)
      summary.written = OUTPUT_REL
    }
    process.stdout.write(`${JSON.stringify(summary)}\n`)
    return EXIT.ok
  } catch (e) {
    const message = e instanceof Error ? e.message : '未知错误'
    process.stderr.write(`proposal-release：${message}\n`)
    return e instanceof CliError ? e.exitCode : EXIT.fail
  }
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = run(process.argv.slice(2))
