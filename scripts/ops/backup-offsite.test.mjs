/**
 * task-194 P1：异地副本（backup-offsite.sh）＋ platform-backup.sh 接入面（node:test；真跑 /bin/bash）
 *
 * 覆盖：成功复制+sha256／幂等重跑／sha 不符不覆盖／复制失败回退（半成品即删、本地完好、非零）／
 * 用法错（同目录·嵌套·相对路径）／**同盘伪异地（同设备号＝用法错 exit 2）**／**dst 未预先存在（未挂载）
 * 不自动建目录、FAIL exit 1**／保留策略只删清单内产物／**清单条目路径穿越守卫**／verify-only／
 * 未配置 WARN 跳过（不伪成功）／platform-backup 接入（SUMMARY offsite 段、FAIL offsite、exit 1）。
 * 夹具全在临时目录，零生产触碰。
 *
 * 第二设备：异地语义＝dst 与 src **不同设备号**，故正向用例的 dst 不能放 os.tmpdir()——放仓根所在卷
 * （.gitignore: node_modules → node_modules/.cache 不污染 git status）。仓根与 tmpdir 同设备的机器上
 * 正向用例显式失败（不 skip、不伪造异地）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OFFSITE = path.join(HERE, 'backup-offsite.sh')
const BACKUP = path.join(HERE, 'platform-backup.sh')
const roots = []
after(() => {
  for (const r of roots.splice(0)) {
    try { chmodSync(r, 0o700) } catch { /* 已清 */ }
    for (const d of readdirSync(r)) { try { chmodSync(path.join(r, d), 0o700) } catch { /* 忽略 */ } }
    rmSync(r, { recursive: true, force: true })
  }
})
const tmp = (tag) => { const d = mkdtempSync(path.join(tmpdir(), `sn-offsite-${tag}-`)); roots.push(d); return d }
/** 第二设备（仓根所在卷）上的临时根：与 tmpdir 不同设备号才可用；否则显式失败 */
const TMP_DEV = statSync(tmpdir()).dev
const REPO_ROOT = path.resolve(HERE, '..', '..')
const secondBase = existsSync(REPO_ROOT) && statSync(REPO_ROOT).dev !== TMP_DEV ? path.join(REPO_ROOT, 'node_modules', '.cache') : null
const tmp2 = (tag) => {
  assert.ok(secondBase, `无第二设备可放异地目录：仓根与 tmpdir 同设备（dev=${TMP_DEV}）——正向异地用例需另一块盘`)
  mkdirSync(secondBase, { recursive: true })
  const d = mkdtempSync(path.join(secondBase, `sn-offsite-${tag}-`)); roots.push(d); return d
}
/** 已挂载的异地目录（预先存在，落在第二设备） */
const mountedDst = (tag) => { const d = path.join(tmp2(tag), 'off'); mkdirSync(d); return d }
const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const run = (script, args, env = {}) => spawnSync('/bin/bash', [script, ...args], {
  env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME, ...env }, encoding: 'utf8',
})
const envClean = (extra = {}) => ({ ...extra }) // 显式不继承 OFFSITE_BACKUP_DIR/PLATFORM_BACKUP_DIR
const coreFiles = (dir) => readdirSync(dir).filter((n) => /^(core-|chatd-)/.test(n)).sort()
const offLines = (out, level) => out.split('\n').filter((l) => l.includes(`offsite ${level}`))
const summaryOf = (stdout) => JSON.parse(stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop())

/** 微型公司目录：platform jsonl / company(git 目录形态) / ledger.sqlite / chat.db */
function makeCompany(root) {
  const c = path.join(root, 'co-demo'); mkdirSync(path.join(c, 'platform', '2026'), { recursive: true })
  mkdirSync(path.join(c, 'company', '.git'), { recursive: true }); mkdirSync(path.join(c, 'var', 'workbench'), { recursive: true })
  writeFileSync(path.join(c, 'platform', '2026', 'a.jsonl'), '{"id":"e1"}\n')
  writeFileSync(path.join(c, 'company', 'README.md'), '# company\n'); writeFileSync(path.join(c, 'company', '.git', 'HEAD'), 'ref: refs/heads/main\n')
  for (const db of [path.join(c, 'ledger.sqlite'), path.join(c, 'var', 'workbench', 'chat.db')]) {
    const r = spawnSync('sqlite3', [db, 'create table t(x); insert into t values(1);'], { encoding: 'utf8' })
    assert.equal(r.status, 0, `sqlite3 建库失败：${r.stderr}`)
  }
  return c
}
function runBackup(root, company, env = {}, extraArgs = []) {
  return run(BACKUP, ['--skip-docker', '--backup-dir', path.join(root, 'src'), '--core-company', company, '--chatd-db', path.join(company, 'var', 'workbench', 'chat.db'), ...extraArgs], envClean(env))
}

test('用法错 exit 2：无 dst／相对路径／dst==src／dst 嵌套于 src／src 嵌套于 dst', () => {
  const root = tmp('usage'); const s = path.join(root, 'src'); mkdirSync(s)
  assert.equal(run(OFFSITE, ['--src', s]).status, 2)
  assert.equal(run(OFFSITE, ['--src', 'relative', '--dst', '/tmp/x']).status, 2)
  mkdirSync(path.join(s, 'nested'))
  for (const dst of [s, path.join(s, 'nested'), root]) { // root 包含 src ⇒ src 嵌套于 dst
    const r = run(OFFSITE, ['--src', s, '--dst', dst]); assert.equal(r.status, 2, `${dst} 应 exit 2：${r.stderr}`); assert.match(r.stderr, /伪异地|同一目录/)
  }
  assert.equal(run(OFFSITE, ['--src', s, '--dst', path.join(root, 'o'), '--keep-days', '0']).status, 2)
})

test('同盘伪异地：dst 与 src 同设备号（兄弟目录）→ 用法错 exit 2、零写入；--dry-run 对不存在的 dst 上溯最近存在的祖先同判', () => {
  const root = tmp('samedev'); const s = path.join(root, 'src'); const d = path.join(root, 'off'); mkdirSync(s); mkdirSync(d)
  assert.equal(statSync(s).dev, statSync(d).dev, '夹具前提：同设备')
  const r = run(OFFSITE, ['--src', s, '--dst', d])
  assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /同一设备.*伪异地/); assert.deepEqual(readdirSync(d), [], '零写入')
  assert.equal(run(OFFSITE, ['--src', s, '--dst', d, '--verify-only']).status, 2, 'verify-only 同判')
  const notYet = path.join(root, 'not-yet')
  const dr = run(OFFSITE, ['--src', s, '--dst', notYet, '--dry-run'])
  assert.equal(dr.status, 2, dr.stdout + dr.stderr); assert.match(dr.stderr, /同一设备/); assert.equal(existsSync(notYet), false, 'dry-run 不建目录')
})

test('dst 未预先存在（未挂载伪异地）：不自动建目录、FAIL exit 1、无 SUMMARY；--verify-only 同；--dry-run 提示且零写入', () => {
  const root = tmp('nomount'); const c = makeCompany(root); const src = path.join(root, 'src')
  const d = path.join(tmp2('nomount'), 'off') // 异设备上不存在的 dst：只差「未挂载/未建目录」这一个条件
  const r = runBackup(root, c, {}, ['--offsite-dir', d])
  assert.equal(r.status, 1, r.stdout + r.stderr); assert.equal(existsSync(d), false, '不 mkdir——未挂载不在本机/目标盘建伪异地')
  const s = summaryOf(r.stdout); assert.equal(s.ok, false); assert.equal(s.offsite.ok, false)
  assert.match(readFileSync(path.join(src, 'backup.log'), 'utf8'), /OFFSITE offsite FAIL dst 不存在或非目录/); assert.match(r.stderr, /FAIL dst 不存在或非目录/)
  assert.equal(coreFiles(src).length, 4, '本地备份照常')
  const v = run(OFFSITE, ['--src', src, '--dst', d, '--verify-only']); assert.equal(v.status, 1); assert.equal(existsSync(d), false)
  const dr = run(OFFSITE, ['--src', src, '--dst', d, '--dry-run'])
  assert.equal(dr.status, 0, dr.stderr); assert.equal(existsSync(d), false, 'dry-run 零写入'); assert.match(dr.stdout, /DRY dst 不存在.*正式运行将 FAIL/)
})

test('platform-backup --dry-run：未配置=WARN 跳过不算成功；已配置=打印异地计划且零写入', () => {
  const root = tmp('dryrun'); const dst = path.join(root, 'off')
  const a = runBackup(root, '/nonexistent-co', {}, ['--dry-run'])
  assert.equal(a.status, 0); assert.match(a.stdout, /WARN not-configured/); assert.match(a.stdout, /不算成功/)
  const b = runBackup(root, '/nonexistent-co', {}, ['--dry-run', '--offsite-dir', dst])
  assert.equal(b.status, 0); assert.match(b.stdout, /offsite: .*off/); assert.equal(existsSync(path.join(root, 'src')), false); assert.equal(existsSync(dst), false)
})

test('成功路径：4 件核心产物复制+sha256 相等；600；异地清单带 digest；SUMMARY offsite ok', () => {
  const root = tmp('ok'); const c = makeCompany(root); const src = path.join(root, 'src'); const dst = mountedDst('ok')
  const r = runBackup(root, c, { OFFSITE_BACKUP_DIR: dst })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const s = summaryOf(r.stdout); assert.equal(s.ok, true); assert.equal(s.offsite.configured, true); assert.equal(s.offsite.ok, true); assert.equal(s.offsite.synced, 4)
  const files = coreFiles(src); assert.equal(files.length, 4, files.join(',')); assert.deepEqual(coreFiles(dst), files)
  for (const f of files) { assert.equal(sha256(path.join(src, f)), sha256(path.join(dst, f)), `${f} sha256`); assert.equal(statSync(path.join(dst, f)).mode & 0o777, 0o600) }
  const man = readFileSync(path.join(dst, '.platform-backup-offsite-manifest'), 'utf8').trim().split('\n')
  assert.equal(man.length, 4); for (const l of man) { const [, name, digest] = l.split('|'); assert.equal(digest, sha256(path.join(src, name))); }
  const log = readFileSync(path.join(src, 'backup.log'), 'utf8'); assert.match(log, /OFFSITE offsite OK copied sha256=/); assert.match(log, /"offsite":\{"configured":true,"ok":true/)
  assert.equal(readdirSync(src).some((n) => n.startsWith('.offsite-out')), false, '临时输出已清')
})

test('未配置：exit 0（以本地为准）但 SUMMARY offsite.skipped=true + backup.log/stderr WARN not-configured（不伪成功）', () => {
  const root = tmp('unconf'); const c = makeCompany(root); const src = path.join(root, 'src')
  const r = runBackup(root, c)
  assert.equal(r.status, 0, r.stderr); const s = summaryOf(r.stdout)
  assert.deepEqual(s.offsite, { configured: false, skipped: true, reason: 'not-configured' }); assert.equal(s.ok, true)
  assert.match(readFileSync(path.join(src, 'backup.log'), 'utf8'), /WARN offsite not-configured/); assert.match(r.stderr, /WARN offsite not-configured/)
  assert.equal(coreFiles(src).length, 4, '本地备份照常')
})

test('幂等重跑=already-synced 不重复写清单；补齐（backfill）新条目', () => {
  const root = tmp('idem'); const c = makeCompany(root); const src = path.join(root, 'src'); const dst = mountedDst('idem')
  assert.equal(runBackup(root, c, { OFFSITE_BACKUP_DIR: dst }).status, 0)
  const m = path.join(dst, '.platform-backup-offsite-manifest')
  const r1 = run(OFFSITE, ['--src', src, '--dst', dst]); assert.equal(r1.status, 0, r1.stderr)
  const s1 = JSON.parse(r1.stdout.trim().split('\n').pop()); assert.equal(s1.synced, 0); assert.equal(s1.alreadySynced, 4); assert.equal(s1.ok, true)
  assert.equal(readFileSync(m, 'utf8').trim().split('\n').length, 4, '清单不重复追加')
  // 补齐：本地清单新增一件（模拟异地不可用期间本地继续产出）
  const now = Math.floor(Date.now() / 1000); writeFileSync(path.join(src, 'core-platform-co-demo-20260101-000000.tgz'), 'backfill-fixture')
  writeFileSync(path.join(src, '.platform-backup-manifest'), `${now}|core-platform-co-demo-20260101-000000.tgz\n`, { flag: 'a' })
  const r2 = run(OFFSITE, ['--src', src, '--dst', dst]); assert.equal(r2.status, 0, r2.stderr)
  const s2 = JSON.parse(r2.stdout.trim().split('\n').pop()); assert.equal(s2.synced, 1); assert.equal(s2.alreadySynced, 4)
  assert.equal(sha256(path.join(dst, 'core-platform-co-demo-20260101-000000.tgz')), sha256(path.join(src, 'core-platform-co-demo-20260101-000000.tgz')))
  assert.equal(readFileSync(m, 'utf8').trim().split('\n').length, 5)
})

test('sha256 不符：dst 已有同名异内容 → FAIL 不覆盖 exit 1；其余照常；无半成品', () => {
  const root = tmp('mismatch'); const c = makeCompany(root); const src = path.join(root, 'src'); const dst = mountedDst('mismatch')
  assert.equal(runBackup(root, c, { OFFSITE_BACKUP_DIR: dst }).status, 0)
  const victim = coreFiles(dst).find((n) => n.startsWith('core-ledger-')); writeFileSync(path.join(dst, victim), 'tampered')
  const r = run(OFFSITE, ['--src', src, '--dst', dst])
  assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /offsite FAIL sha256 不符.*不覆盖/); assert.match(r.stderr, /FAIL/, '告警进 stderr（launchd err 面）')
  const s = JSON.parse(r.stdout.trim().split('\n').pop()); assert.equal(s.ok, false); assert.equal(s.failed, 1); assert.equal(s.alreadySynced, 3)
  assert.equal(readFileSync(path.join(dst, victim), 'utf8'), 'tampered', '不覆盖')
  assert.equal(readdirSync(dst).some((n) => n.startsWith('.offsite-tmp')), false)
})

test('复制失败回退：dst 不可写 → 单件 FAIL、半成品即删、本地完好、exit 1；--verify-only 对损坏副本 FAIL', () => {
  const root = tmp('copyfail'); const c = makeCompany(root); const src = path.join(root, 'src'); const dst = mountedDst('copyfail')
  assert.equal(runBackup(root, c, { OFFSITE_BACKUP_DIR: dst }).status, 0)
  assert.equal(run(OFFSITE, ['--src', src, '--dst', dst, '--verify-only']).status, 0, 'verify-only 通过')
  const now = Math.floor(Date.now() / 1000); writeFileSync(path.join(src, 'chatd-x-20260101-000000.db.gz'), 'new-fixture')
  writeFileSync(path.join(src, '.platform-backup-manifest'), `${now}|chatd-x-20260101-000000.db.gz\n`, { flag: 'a' })
  chmodSync(dst, 0o500) // 不可写（非 root 下 cp/mkdir 均拒）
  const r = run(OFFSITE, ['--src', src, '--dst', dst])
  chmodSync(dst, 0o700)
  assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /offsite FAIL 复制失败/)
  const s = JSON.parse(r.stdout.trim().split('\n').pop()); assert.equal(s.ok, false); assert.ok(s.failed >= 1, '至少复制件计 FAIL'); assert.equal(s.alreadySynced, 4)
  assert.equal(existsSync(path.join(dst, 'chatd-x-20260101-000000.db.gz')), false, '失败件不落位')
  assert.equal(readdirSync(dst).some((n) => n.startsWith('.offsite-tmp')), false, '半成品即删')
  assert.equal(coreFiles(src).length, 5, '本地产物完好')
  // verify-only：损坏一件 → exit 1 + FAIL 行
  const v = coreFiles(dst)[0]; writeFileSync(path.join(dst, v), 'rot')
  const r2 = run(OFFSITE, ['--src', src, '--dst', dst, '--verify-only'])
  assert.equal(r2.status, 1); assert.match(r2.stdout + r2.stderr, /offsite FAIL verify sha256 不符/); assert.match(r2.stdout, /bad=1/)
})

test('保留策略：只删异地清单内、命名匹配、超 keep-days 的产物；非清单文件与非匹配命名不动', () => {
  const root = tmp('retain'); const src = path.join(root, 'src'); const dst = mountedDst('retain'); mkdirSync(src)
  const old = Math.floor(Date.now() / 1000) - 10 * 86400; const fresh = Math.floor(Date.now() / 1000) - 60
  const mk = (n, body) => writeFileSync(path.join(dst, n), body)
  mk('core-ledger-old-20260101-000000.db.gz', 'old'); mk('core-ledger-fresh-20260102-000000.db.gz', 'fresh')
  mk('matrix-config-20260101-000000.tgz', 'foreign-pattern'); mk('manual-note.txt', 'foreign-file')
  writeFileSync(path.join(dst, '.platform-backup-offsite-manifest'),
    `${old}|core-ledger-old-20260101-000000.db.gz|x\n${fresh}|core-ledger-fresh-20260102-000000.db.gz|y\n${old}|matrix-config-20260101-000000.tgz|z\n${old}|manual-note.txt|w\n`)
  const r = run(OFFSITE, ['--src', src, '--dst', dst, '--keep-days', '7'])
  assert.equal(r.status, 0, r.stderr); const s = JSON.parse(r.stdout.trim().split('\n').pop()); assert.equal(s.retentionDeleted, 1); assert.match(r.stdout, /本地清单内无核心产物/, '空集明示 WARN')
  assert.equal(existsSync(path.join(dst, 'core-ledger-old-20260101-000000.db.gz')), false, '过期产物已删')
  for (const n of ['core-ledger-fresh-20260102-000000.db.gz', 'matrix-config-20260101-000000.tgz', 'manual-note.txt']) assert.equal(existsSync(path.join(dst, n)), true, `${n} 不动`)
  assert.equal(readFileSync(path.join(dst, '.platform-backup-offsite-manifest'), 'utf8').trim().split('\n').length, 1, '清单只留窗内匹配条目')
})

test('路径穿越守卫：清单条目名含 /（../）＝非本脚本命名：保留段不删 dst 外文件、不写回；同步段不读 src 外、不落 dst 外', () => {
  const root = tmp('traversal'); const src = path.join(root, 'src'); mkdirSync(src)
  const d2 = tmp2('traversal'); const dst = path.join(d2, 'off'); mkdirSync(path.join(dst, 'core-platform-a'), { recursive: true })
  const victim = path.join(d2, 'victim.tgz'); writeFileSync(victim, 'victim') // dst 之外（与 dst 同层）
  const old = Math.floor(Date.now() / 1000) - 10 * 86400
  const evil = 'core-platform-a/../../victim.tgz' // 命中 core-platform-*.tgz 且词法上落到 dst 外
  writeFileSync(path.join(dst, '.platform-backup-offsite-manifest'), `${old}|${evil}|x\n`)
  writeFileSync(path.join(src, '.platform-backup-manifest'), `${Math.floor(Date.now() / 1000)}|${evil}\n`)
  const r = run(OFFSITE, ['--src', src, '--dst', dst])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const s = summaryOf(r.stdout); assert.equal(s.retentionDeleted, 0); assert.equal(s.synced + s.alreadySynced + s.failed, 0, '同步段对该条目零动作')
  assert.match(r.stdout, /本地清单内无核心产物/, '穿越条目不计入核心产物')
  assert.equal(existsSync(victim), true, 'dst 外文件不被删'); assert.equal(readFileSync(victim, 'utf8'), 'victim')
  assert.equal(readFileSync(path.join(dst, '.platform-backup-offsite-manifest'), 'utf8'), '', '穿越条目不写回清单')
  const v = run(OFFSITE, ['--src', src, '--dst', dst, '--verify-only']); assert.equal(v.status, 0, 'verify-only 亦忽略该条目')
})

test('platform-backup 接入：异地失败 → backup.log FAIL offsite、SUMMARY ok:false、exit 1；本地 4 件完好', () => {
  const root = tmp('pbfail'); const c = makeCompany(root); const src = path.join(root, 'src')
  const notDir = path.join(root, 'a-file'); writeFileSync(notDir, 'x')
  const r = runBackup(root, c, {}, ['--offsite-dir', notDir])
  assert.equal(r.status, 1, r.stdout); const s = summaryOf(r.stdout); assert.equal(s.ok, false); assert.equal(s.offsite.configured, true); assert.equal(s.offsite.ok, false)
  const log = readFileSync(path.join(src, 'backup.log'), 'utf8')
  assert.match(log, /FAIL offsite rc=1/); assert.match(log, /"ok":false,/); assert.match(r.stderr, /FAIL offsite/)
  assert.equal(coreFiles(src).length, 4, '本地备份产物完好')
})
