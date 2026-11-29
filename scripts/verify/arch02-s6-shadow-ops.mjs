#!/usr/bin/env node
/**
 * ARCH-02 S6 影子链运维面（只动 daemon_kv 的 `arch02.shadow.accept-release.` 命名空间；零写 records 表、零改 schema）
 *
 * 依据：docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md §8.2（回滚步骤 3：可选清理）/ §8.4（诊断口径）
 * 实现单引用：packages/store/src/shadow/accept-release-kv.ts（list / cleanup 唯一实现）、
 *              apps/daemon/src/engine/accept-release/shadow.ts（runAcceptReleaseShadowPreflight 唯一实现）——本脚本只做薄参数面。
 *
 * 子命令（结果一律 JSON 打到 stdout）：
 *   list      <dbPath> <company> [--ticket T] [--stage S]
 *             只读（只读句柄 readOnly＋query_only，SQLite 层拒写）：影子记录清单（键 / recordId / 工单 / 阶段 / 链缺口）＋损坏键
 *   preflight <dbPath> <company> [--enforce-since <epochMs|ISO8601>] [--persist]
 *             缺失链批量预检报告（§8.3 字段）。缺省只读；`--persist` 才把快照写入 `report.last` 键（需写句柄）
 *   cleanup   <dbPath> <company> [--ticket T] [--stage S] [--record-id ID]... [--older-than-days N]
 *             [--include-report] [--include-corrupt] [--apply]
 *             **缺省演练**（只统计、不删键，`dryRun:true`）；`--apply` 才真删；重复执行幂等（二次 matched=0）
 *
 * 判定（exit）：0＝成功；1＝用法错；2＝执行错（库打不开 / 键越出命名空间被拒等，stderr 打印分类原文）。
 * 安全边界：清理面被 store 严格限定在 `arch02.shadow.accept-release.` 前缀（越界键 fail-closed 拒删），
 *           系统键（`__writer_fence__` / `tick.seq` / `activity.cursor` / `runtime.write_mode`）零触碰。
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')
const STAGES = ['EXECUTION_DONE', 'GATE_PASS', 'ACCEPTED', 'RELEASED']

const USAGE = [
  'usage: arch02-s6-shadow-ops.mjs list     <dbPath> <company> [--ticket T] [--stage S]',
  '       arch02-s6-shadow-ops.mjs preflight <dbPath> <company> [--enforce-since <epochMs|ISO8601>] [--persist]',
  '       arch02-s6-shadow-ops.mjs cleanup  <dbPath> <company> [--ticket T] [--stage S] [--record-id ID]...',
  '                 [--older-than-days N] [--include-report] [--include-corrupt] [--apply]',
].join('\n')
const BOOL_FLAGS = ['persist', 'include-report', 'include-corrupt', 'apply']
const VALUE_FLAGS = ['ticket', 'stage', 'record-id', 'older-than-days', 'enforce-since']

function fail(message, code = 1) {
  if (code === 1) console.error(`${USAGE}\n(${message})`)
  else console.error(`arch02-s6-shadow-ops 失败：${message}`)
  process.exit(code)
}

/** 旗标解析：布尔旗不带值；取值旗须带值（`--k v` 与 `--k=v` 皆可）；`--record-id` 可重复 */
function parseArgs(argv) {
  const out = { positional: [], flags: {} }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      const key = eq >= 0 ? token.slice(2, eq) : token.slice(2)
      if (BOOL_FLAGS.includes(key)) {
        out.flags[key] = true
        continue
      }
      if (!VALUE_FLAGS.includes(key)) fail(`未知参数：${token}`)
      const value = eq >= 0 ? token.slice(eq + 1) : argv[++i]
      if (value === undefined || value === '') fail(`参数缺值：${token}`)
      if (key === 'record-id') (out.flags['record-id'] ??= []).push(value)
      else out.flags[key] = value
      continue
    }
    out.positional.push(token)
  }
  return out
}

/** 只读 kv 适配器：复用 store 影子工具面的读路径（list 走 db 查询、readLastReport 走 kvGet）；kvSet 恒拒 */
function readOnlyKvLike(db) {
  const get = db.prepare('SELECT value FROM daemon_kv WHERE key = ?')
  return {
    db,
    kvGet: (key) => {
      const row = get.get(key)
      return row === undefined ? null : row.value
    },
    kvSet: () => {
      throw new Error('read-only 句柄禁止写 daemon_kv')
    },
  }
}

async function loadModules() {
  const store = await import(pathToFileURL(path.join(REPO_ROOT, 'packages/store/src/index.ts')).href)
  const daemon = await import(pathToFileURL(path.join(REPO_ROOT, 'apps/daemon/src/engine/accept-release/shadow.ts')).href)
  return { store, daemon }
}

/** 打开库：read-only（缺省）→ 只读句柄；write → 完整 Ledger 句柄。返回 { kv, close } */
async function openKv(store, dbPath, { write }) {
  if (!write) {
    const ro = store.openLedgerReadonly({ path: dbPath, expectedSchemaVersion: store.LATEST_VERSION, readOnly: true, queryOnly: true })
    if (ro.kind !== 'ok') fail(`只读打开失败：${ro.error.subcause ?? ro.error.code ?? String(ro.error)}`, 2)
    return { kv: readOnlyKvLike(ro.value.db), close: () => ro.value.close() }
  }
  let ledger
  try {
    ledger = store.openLedger(dbPath)
  } catch (err) {
    fail(`打开失败：${err instanceof Error ? err.message : String(err)}`, 2)
  }
  return { kv: ledger, close: () => ledger.close() }
}

const filterOf = (flags) => ({
  company: flags.company,
  ...(flags['ticket'] !== undefined ? { ticket: flags['ticket'] } : {}),
  ...(flags['stage'] !== undefined ? { stage: flags['stage'] } : {}),
})

async function cmdList(store, flags, dbPath, company) {
  const { kv, close } = await openKv(store, dbPath, { write: false })
  try {
    const listed = store.createAcceptReleaseShadowKvStore(kv).list(filterOf({ ...flags, company }))
    const stageCounts = Object.fromEntries(STAGES.map((s) => [s, 0]))
    for (const e of listed.entries) stageCounts[e.record.stage] = (stageCounts[e.record.stage] ?? 0) + 1
    return {
      cmd: 'list',
      dbPath: path.resolve(dbPath),
      company,
      readOnly: true,
      counts: { entries: listed.entries.length, corruptEntries: listed.corruptEntries.length },
      stageCounts,
      entries: listed.entries.map((e) => ({ key: e.key, recordId: e.record.recordId, ticket: e.record.ticket, stage: e.record.stage, chainGaps: [...e.chainGaps] })),
      corruptEntries: listed.corruptEntries,
    }
  } finally {
    close()
  }
}

function parseEnforceSince(raw) {
  if (raw === undefined) return 0
  if (/^\d+$/.test(raw)) return Number(raw)
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) fail(`--enforce-since 须为 epochMs 或 ISO8601（收到 ${raw}）`)
  return ms
}

async function cmdPreflight(store, daemon, flags, dbPath, company) {
  const persist = flags['persist'] === true
  const { kv, close } = await openKv(store, dbPath, { write: persist })
  try {
    const report = daemon.runAcceptReleaseShadowPreflight({ ledger: kv, company, enforceSince: parseEnforceSince(flags['enforce-since']), now: Date.now(), persistReport: persist })
    return { cmd: 'preflight', dbPath: path.resolve(dbPath), company, persisted: persist, report }
  } finally {
    close()
  }
}

async function cmdCleanup(store, flags, dbPath, company) {
  const apply = flags['apply'] === true
  const daysRaw = flags['older-than-days']
  if (daysRaw !== undefined && !/^\d+$/.test(daysRaw)) fail(`--older-than-days 须为非负整数（收到 ${daysRaw}）`)
  const { kv, close } = await openKv(store, dbPath, { write: apply })
  try {
    const report = store.createAcceptReleaseShadowKvStore(kv).cleanup({
      company,
      ...(flags['ticket'] !== undefined ? { ticket: flags['ticket'] } : {}),
      ...(flags['stage'] !== undefined ? { stage: flags['stage'] } : {}),
      ...(flags['record-id'] !== undefined ? { recordIds: flags['record-id'] } : {}),
      ...(daysRaw !== undefined ? { olderThanMs: Date.now() - Number(daysRaw) * 86_400_000 } : {}),
      includeReport: flags['include-report'] === true,
      includeCorrupt: flags['include-corrupt'] === true,
      dryRun: !apply,
    })
    return { cmd: 'cleanup', dbPath: path.resolve(dbPath), company, ...report }
  } finally {
    close()
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === undefined || cmd === '--help' || cmd === '-h') {
    console.log(USAGE)
    return 0
  }
  if (!['list', 'preflight', 'cleanup'].includes(cmd)) fail(`子命令须 list|preflight|cleanup（收到 ${cmd}）`)
  const { positional, flags } = parseArgs(rest)
  const [dbPath, company] = positional
  if (positional.length !== 2) fail(`${cmd} 须恰 2 个位置参数：<dbPath> <company>（收到 ${positional.length} 个）`)
  if (flags['stage'] !== undefined && !STAGES.includes(flags['stage'])) fail(`--stage 须 ${STAGES.join('|')}（收到 ${flags['stage']}）`)
  const allowed = {
    list: ['ticket', 'stage'],
    preflight: ['enforce-since', 'persist'],
    cleanup: ['ticket', 'stage', 'record-id', 'older-than-days', 'include-report', 'include-corrupt', 'apply'],
  }[cmd]
  for (const key of Object.keys(flags)) if (!allowed.includes(key)) fail(`${cmd} 不接受参数：--${key}`)

  const { store, daemon } = await loadModules()
  let out
  if (cmd === 'list') out = await cmdList(store, flags, dbPath, company)
  else if (cmd === 'preflight') out = await cmdPreflight(store, daemon, flags, dbPath, company)
  else out = await cmdCleanup(store, flags, dbPath, company)
  console.log(JSON.stringify(out))
  return 0
}

main().then(
  (code) => process.exit(code),
  (err) => fail(err instanceof Error ? err.message : String(err), 2),
)
