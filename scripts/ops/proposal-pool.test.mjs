#!/usr/bin/env node
/**
 * proposal-pool.test.mjs —— 提案池 v0 自测（node --test；无 skip/only/todo/retry，不联网）
 *
 * 夹具：PLN 形态 / INT 形态（加粗编号）/ 无提案 / 跨报告重复 / 已有池人工状态保留 / 坏文件。
 * 运行：node --test scripts/ops/proposal-pool.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractItems, merge, overlap, parsePool, run } from './proposal-pool.mjs'

const SCRIPT = fileURLToPath(import.meta.url).replace(/\.test\.mjs$/, '.mjs')
const DAY = 86400000
const PLN = `# DEMO-1001 · pln-daily-review-研发部 策划自循环 plan

## §5 发现清单
- 归属：PRIME-0 分诊面（PLN 只提案：按母单状态批量核销/降级，见 §6-提案 P-3）。

## §6 前沿检索

1. **SQLite WAL**：映射 F1；候选＝限定 checkpoint 预算＋热路径迁内置盘。

\`\`\`text
- P-9 代码块内不提取
\`\`\`

**检索→提案映射（经 docs/20-§十三 提案流）**
- P-1（ops／task-9）：执行 \`sudo pmset -a disksleep 0\`＋外置盘硬件检查；以「lastStall 24h 不新增」为验收。〔源 1〕
- P-2（ENG-0／ops）：「fence 以 token 为准、租约为辅」——热写路径 token 校验＋lateMs > TTL/2 即告警。〔源 2〕

## §7 A 系滚动池
- A28 fence：lateMs 64,826 未恶化（P2 观察，入 P-2）
`
const INT = `# plan · int-frontier-patrol-综合部 · v1

## 三、交接单
- **kimi**：2.9.1 静态第 1 判；2.10.0-canary 续发候选。

## 四、观察项与提案候选

- **O1 会话归档路径面**：sessions 0/1,352 populated，不判负。
- **P-1 提案候选（仅情报，不立项）**：竞品治理面（CompanyOS 逐 operation Allow/Ask/Block、qwen maxTurns、dsh SSH Environment 沙箱）与 PORT-AUTH/收割四要件边界的对标清单；建议由规划岗评估是否立研究单。
- **P-2 提案候选**：dsh 版本节奏（alpha.4 59.72h、rc.6 469.14h）与竞品 24h 密集发布对比，作为 low-tier executor 版本滞后观察项，不判故障。
`
const INT_LATER = INT.replace('alpha.4 59.72h、rc.6 469.14h', 'alpha.5 60.10h、rc.7 470.00h').replace(/- \*\*P-1[^\n]*\n/, '')
const NO_PROPOSAL = `# DEMO-1004 · int-frontier-patrol-综合部

## 一、摘要
- 一切正常。
`
const INT_P1_TITLE = '竞品治理面（CompanyOS 逐 operation Allow/Ask/Block、qwen maxTurns、dsh SSH Envir…' // 72 字截断
const MANUAL_ROW_PLN = '| PLN-P1 | 执行 `sudo pmset -a disksleep 0` + Ugreen USB 硬件检查（验收：24h lastStall 不新增） | PLN §6 P-1 | OPS/制作人 | **P1** | 待拍板（我手工改过） |'
const MANUAL_ROW_INT = '| INT-P2 | dsh 版本节奏观察（alpha.4 59.72h / rc.6 469.14h vs 竞品 24h 密集发布），low-tier executor 版本滞后 | INT 四、 P-2 | INT/ENG-0 | P3 | 观察项 |'
const MANUAL_SUB_ROW = '| PLN-P3a | 批量核销 19 张熔断自动 bug 单 | bug分诊 §3.1 | PRIME-0 | P2 | 待拍板 |' // 主表之后的子表：脚本只认第一张表，新行不得插到这里
const LEGACY_POOL = `# 候选提案池（2026-12-08，首版人工试点）

> 说明：首版人工试点，状态=待制作人拍板。

| ID | 标题 | 来源 | 建议归属 | 建议优先级 | 状态 |
|---|---|---|---|---|---|
${MANUAL_ROW_PLN}
${MANUAL_ROW_INT}

## 建议本次拍板（低风险、可立即执行）
1. **PLN-P1**：一条命令 + 硬件检查。

## 后续（若拍板）
- 每条提案 → 1 张 \`[提案评审]\` task 单；状态回写本池。

## PLN-P3 分诊摘要（手工追加的小节，含同表头子表）

| ID | 标题 | 来源 | 建议归属 | 建议优先级 | 状态 |
|---|---|---|---|---|---|
${MANUAL_SUB_ROW}
`

// ───────────── 纯函数 ─────────────
test('extractItems：PLN 形态——续行并入、回指不计、标题取冒号后首分句', () => {
  const { items, clues } = extractItems(PLN)
  assert.deepEqual(items.map((it) => [it.n, it.title, it.section]), [
    [1, '执行 `sudo pmset -a disksleep 0`＋外置盘硬件检查', '§6'],
    [2, '「fence 以 token 为准、租约为辅」', '§6'],
  ])
  assert.match(items[0].excerpt, /lastStall 24h 不新增/)
  assert.match(items[0].excerpt, /为验收。〔源 1〕/)
  assert.equal(clues.length, 2, '「只提案」回指行与「候选＝」条目计为线索')
  assert.ok(clues.every((c) => !/\bP-9\b/.test(c.text)), '代码块内不提取')
})

test('extractItems：INT 形态——加粗编号 + 「提案候选」标签剥离', () => {
  const { items, clues } = extractItems(INT)
  assert.equal(items.length, 2)
  assert.deepEqual(items.map((it) => it.section), ['四、', '四、'])
  assert.equal(items[0].title, INT_P1_TITLE, '超过 72 字截断加省略号')
  assert.ok(!/提案候选|仅情报/.test(items[0].title), '标签与括注不入标题')
  assert.equal(items[1].title, 'dsh 版本节奏（alpha.4 59.72h、rc.6 469.14h）与竞品 24h 密集发布对比，作为 low-tier executo…')
  assert.equal(clues.length, 1, '「续发候选」计为线索；标题行与 O1 不计')
})

test('extractItems：无提案报告 → 0 条提案 0 条线索', () => {
  assert.deepEqual(extractItems(NO_PROPOSAL), { items: [], clues: [] })
  assert.deepEqual(extractItems(''), { items: [], clues: [] })
})

test('overlap：扩写算同题、异题算异、短串只认全等', () => {
  assert.ok(overlap('执行 pmset＋硬件检查', '执行 pmset＋硬件检查（验收：24h 不新增；仍复发转 C 迁内置盘）') >= 0.6)
  assert.equal(overlap('bug 池批量分诊', 'models.yaml 变更入提案流'), 0)
  assert.equal(overlap('甲', '甲'), 1)
  assert.equal(overlap('甲乙', '甲丙'), 0)
})

test('parsePool：主表行、手工 ID 原样、扫描块指纹', () => {
  const p = parsePool(LEGACY_POOL)
  assert.deepEqual(p.rows.map((r) => [r.id, r.cells[5]]), [['PLN-P1', '待拍板（我手工改过）'], ['INT-P2', '观察项']])
  assert.equal(p.rowEnd, p.lines.indexOf(MANUAL_ROW_INT) + 1)
  const fp = parsePool(`x\n<!-- proposal-pool:scan begin -->\n- INT-P2 ⇐ DEMO-1002#P-2, DEMO-1003#P-2\n<!-- proposal-pool:scan end -->\n`)
  assert.deepEqual([...fp.fingerprints], [['DEMO-1002#P-2', 'INT-P2'], ['DEMO-1003#P-2', 'INT-P2']])
  assert.equal(fp.rows.length, 0)
})

test('merge：跨报告同题不新增（登记新指纹）；同号异题新增并带票号后缀', () => {
  const meta = { sinceDays: 1, today: '2026-12-08', cutoff: 0, found: 3, clues: 0, skipped: [], items: [] }
  const mk = (ticket, n, title, role) => ({ ticket, n, title, role, time: '2026-12-08 09:00', section: '§6', excerpt: title })
  const items = [mk('DEMO-1002', 1, '竞品治理面对标清单', 'INT'), mk('DEMO-1004', 1, '备份 ledger 基线', 'INT'), mk('DEMO-1003', 1, '竞品治理面对标清单（重申）', 'INT')]
  meta.items = items
  const { content, newIds } = merge('', items, meta)
  assert.deepEqual(newIds, ['INT-P1', 'INT-P1@DEMO-1004'], '同票同号按指纹必判重；异票同号异题才新增')
  assert.ok(content.includes('| INT-P1 | 竞品治理面对标清单 | §6 P-1（DEMO-1002，2026-12-08 09:00） | — | — | 待分诊 |'))
  assert.ok(content.includes('- INT-P1 ⇐ DEMO-1002#P-1, DEMO-1003#P-1'))
  assert.ok(content.includes('  - 2026-12-08 09:00｜DEMO-1003｜§6｜INT-P1｜竞品治理面对标清单（重申）'))
  const again = merge(content, items.map((it) => ({ ...it })), meta)
  assert.equal(again.content, content, '重跑幂等：指纹命中，内容逐字节相同')
  assert.deepEqual(again.newIds, [])
})

// ───────────── CLI 集成（临时夹具） ─────────────
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-pool-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const work = path.join(dir, 'work'), company = path.join(work, 'demo-co')
  const out = path.join(dir, 'docs', 'sentinel-logs', '提案池-测试.md')
  mkdirSync(path.dirname(out), { recursive: true })
  const midnight = new Date().setHours(0, 0, 0, 0)
  let i = 0
  const put = (rel, content, when = midnight + 60_000 * ++i) => { // 缺省落在「今天」窗口内且先后有序
    const file = path.join(company, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    if (typeof content === 'string') writeFileSync(file, content); else writeFileSync(file, content)
    utimesSync(file, when / 1000, when / 1000)
  }
  const plan = (dept, role, ticket) => `.AIWS/departments/${dept}/${role}/tickets/${ticket}/att1/deliverables/plan.md`
  put(plan('研发部', 'PLN-1', 'DEMO-1001'), PLN, midnight + 3 * 3600_000)
  put(plan('综合部', 'INT-1', 'DEMO-1002'), INT, midnight + 3600_000)
  put(plan('综合部', 'INT-1', 'DEMO-1003'), INT_LATER, midnight + 2 * 3600_000)
  put(plan('综合部', 'INT-1', 'DEMO-1004'), NO_PROPOSAL, midnight + 4 * 3600_000)
  put(plan('综合部', 'INT-1', 'DEMO-1000'), INT, midnight - 2 * DAY) // 窗口外
  put(plan('综合部', 'INT-1', 'DEMO-1005'), Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x41]), midnight + 5 * 3600_000) // 坏文件
  put(plan('研发部', 'QA-9', 'DEMO-1006'), PLN.replace('DEMO-1001', 'DEMO-1006'), midnight + 6 * 3600_000) // 角色过滤
  put('.AIWS/x/y/tickets/DEMO-1007/att1/deliverables/plan.md', PLN.replace('DEMO-1001', 'DEMO-1007'), midnight + 7 * 3600_000) // 规范 glob 深度，角色未知 → 过滤
  return { work, company, out, dir }
}
const cli = (args, cwd) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' })
const tmpLeft = (dir) => readdirSync(dir).filter((f) => f.includes('.tmp-'))

test('CLI：--dry-run 不落盘；新池写入 + 重跑幂等 + 无临时文件残留', (t) => {
  const { work, out, dir } = fixture(t)
  const dry = cli(['--root', work, '--since-days', '1', '--out', out, '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /报告 4 份；提案 5 条；线索 4 条；坏文件 1 份；新增 4 条/)
  assert.match(dry.stdout, /  \+ PLN-P1｜执行 `sudo pmset -a disksleep 0`＋外置盘硬件检查/)
  assert.match(dry.stdout, /\[dry-run\] 未写入/)
  assert.equal(readdirSync(path.dirname(out)).length, 0, 'dry-run 不得产生任何文件')

  const first = cli(['--root', work, '--since-days', '1', '--out', out])
  assert.equal(first.status, 0, first.stderr)
  const text = readFileSync(out, 'utf8')
  assert.match(text, /^# 候选提案池（\d{4}-\d{2}-\d{2}）\n/)
  assert.match(text, /\| INT-P1 \| 竞品治理面/)
  assert.equal(text.match(/^\| INT-P2 \| dsh 版本节奏[^\n]* \| — \| — \| 待分诊 \|$/gm).length, 1, '仅一行：DEMO-1003 的重申已判重')
  assert.equal(text.match(/^\| (PLN|INT)-P\d/gm).length, 4)
  assert.match(text, /- INT-P2 ⇐ DEMO-1002#P-2, DEMO-1003#P-2/)
  assert.match(text, /## 建议本次拍板\n\n（手工填写；脚本不改本节）/)
  assert.deepEqual(tmpLeft(path.dirname(out)), [])

  const second = cli(['--root', work, '--since-days', '1', '--out', out, '--json'])
  assert.equal(second.status, 0, second.stderr)
  const j = JSON.parse(second.stdout)
  assert.equal(j.write.changed, false)
  assert.deepEqual(j.pool, { out, existed: true, rows: 4, new: [] })
  assert.equal(readFileSync(out, 'utf8'), text, '无变化不重写')
})

test('CLI：已有池——人工状态逐字节保留，只追加新行；--json 可解析且含坏文件', (t) => {
  const { work, out } = fixture(t)
  writeFileSync(out, LEGACY_POOL)
  const r = cli(['--root', work, '--since-days', '1', '--out', out, '--json'])
  assert.equal(r.status, 0, r.stderr)
  const j = JSON.parse(r.stdout)
  assert.deepEqual(j.pool.new, ['INT-P1', 'PLN-P2'])
  assert.deepEqual(j.reports.skipped, [{ file: 'departments/综合部/INT-1/tickets/DEMO-1005/att1/deliverables/plan.md', reason: '非 UTF-8 文本' }])
  assert.deepEqual(j.items.map((it) => [it.id, it.isNew]), [['INT-P1', true], ['INT-P2', false], ['INT-P2', false], ['PLN-P1', false], ['PLN-P2', true]])

  const lines = readFileSync(out, 'utf8').split('\n')
  const iInt = lines.indexOf(MANUAL_ROW_INT), iPln = lines.indexOf(MANUAL_ROW_PLN)
  assert.ok(iInt > 0 && iPln > 0 && iInt === iPln + 1, '两条手工行原位原样')
  assert.equal(lines[iInt + 1], `| INT-P1 | ${INT_P1_TITLE} | 四、 P-1（DEMO-1002，${j.items[0].time}） | — | — | 待分诊 |`)
  assert.ok(lines[iInt + 2].startsWith('| PLN-P2 | 「fence 以 token 为准、租约为辅」 | §6 P-2（DEMO-1001，'), lines[iInt + 2])
  assert.equal(lines[iInt + 3], '', '新行紧跟主表，不吞掉后续空行')
  assert.ok(lines.indexOf(MANUAL_SUB_ROW) > lines.indexOf('## PLN-P3 分诊摘要'), '子表原位原样；新行没有插到子表后')
  const head = lines.slice(0, iInt + 1).join('\n')
  assert.ok(head.startsWith(LEGACY_POOL.split('\n').slice(0, 8).join('\n')), '标题、说明、表头、手工行一字不改')
  const text = lines.join('\n')
  assert.ok(text.includes(`${MANUAL_SUB_ROW}\n\n<!-- proposal-pool:scan begin -->`), '扫描块追加在文末')
  assert.ok(text.includes('## 建议本次拍板（低风险、可立即执行）\n1. **PLN-P1**：一条命令 + 硬件检查。'))
  assert.ok(text.includes('## 后续（若拍板）\n- 每条提案 → 1 张 `[提案评审]` task 单；状态回写本池。'))
  assert.match(text, /<!-- proposal-pool:scan begin -->\n## 扫描明细[\s\S]*坏文件已跳过：[^\n]*DEMO-1005[^\n]*非 UTF-8 文本[\s\S]*- INT-P2 ⇐ DEMO-1002#P-2, DEMO-1003#P-2\n[\s\S]*<!-- proposal-pool:scan end -->\n$/)
  assert.equal(lines.at(-1), '', '以单个换行结尾')
})

test('CLI：失败不写半份——池文件非 UTF-8 → exit 1、原字节不动、无临时文件', (t) => {
  const { work, out, dir } = fixture(t)
  const raw = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a])
  writeFileSync(out, raw)
  const r = cli(['--root', work, '--since-days', '1', '--out', out])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /不是 UTF-8 文本——拒绝写入/)
  assert.deepEqual(readFileSync(out), raw)
  assert.deepEqual(tmpLeft(path.dirname(out)), [])
  assert.deepEqual(readdirSync(dir).sort(), ['docs', 'work'], '目录内无额外产物')

  const dirOut = cli(['--root', work, '--out', dir])
  assert.equal(dirOut.status, 1, '输出路径是目录 → 拒绝')
  assert.match(dirOut.stderr, /不是普通文件/)
})

test('CLI：用法错误 exit 2；零报告不写；--help exit 0；run() 可注入 IO', (t) => {
  const { work, out } = fixture(t)
  for (const args of [['--since-days', 'x'], ['--since-days', '0'], ['--bogus'], ['--out'], ['--root', path.join(work, 'nope')], ['--roles', '']]) {
    const r = cli([...args, '--root', work, '--out', out])
    assert.equal(r.status, 2, `${args.join(' ')} → ${r.status}`)
    assert.match(r.stderr, /用法：node scripts\/ops\/proposal-pool\.mjs/)
  }
  assert.equal(readdirSync(path.dirname(out)).length, 0)

  const none = cli(['--root', work, '--since-days', '1', '--roles', 'HR', '--out', out, '--json'])
  assert.equal(none.status, 0, none.stderr)
  assert.equal(JSON.parse(none.stdout).write.skipped, true)
  assert.equal(readdirSync(path.dirname(out)).length, 0, '零报告不落盘')

  assert.equal(cli(['--help']).status, 0)
  let logged = ''
  assert.equal(run(['--root', work, '--since-days', '1', '--out', out], { stdout: { write: (s) => { logged += s } }, stderr: { write: (s) => { logged += s } } }), 0)
  assert.match(logged, /已写入 .*提案池-测试\.md（新增 4 行；既有行与手工段落原样保留）/)
  assert.equal(readdirSync(path.dirname(out)).length, 1)
})
