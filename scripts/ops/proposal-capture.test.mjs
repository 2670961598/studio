#!/usr/bin/env node
/**
 * proposal-capture.test.mjs —— L0 提案机读段只读提取/校验自测（node --test；不联网）
 *
 * 夹具：12-18 形态（回执表 + 今日提案）、历史段头基号形态、内嵌验收、缺/坏验收、重复、坏输入、窗口。
 * 运行：node --test scripts/ops/proposal-capture.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dedupeKey, normalizeKeyPart, parseReportText, run, sourceRoleOf } from './proposal-capture.mjs'

const SCRIPT = fileURLToPath(import.meta.url).replace(/\.test\.mjs$/, '.mjs')
const DAY = 86400000
const FENCE = '```'
const ACCEPT_A = `${FENCE}acceptance
{"criteria":[{"id":"A1","check":"运行 exit=0","evidence":"命令输出"},{"id":"A2","check":"输出非空","evidence":"文件"}]}
${FENCE}`

const PLAN_A = [
  '# plan · DEMO-2001 att1（测试夹具）',
  '',
  '## 一、上槽提案回执（PROP-20261217-01…05）',
  '| 提案 | 内容 | 回执 |',
  '|---|---|---|',
  '| PROP-20261217-01 | 上槽旧提案（不得当作今日提案） | 零批复 |',
  '',
  '## 四、今日提案（PROP-20261218-xx，随 plan 提交制作人批复）',
  '1. **PROP-20261218-01 合法提案**：背景一。',
  '   建议：做法一。',
  `   ${ACCEPT_A.split('\n').join('\n   ')}`,
  '2. **PROP-20261218-02 缺验收项**：背景二。',
  '   建议：做法二。',
  '3. **PROP-20261218-03 坏验收项**：背景三。建议做法三。',
  `   ${FENCE}acceptance`,
  '   {"criteria":[{"id":"A1","check":"缺证据"}]}',
  `   ${FENCE}`,
  '',
  '## 五、前沿检索面',
  '- PROP-20261218-99 正文里的编号不提取。',
].join('\n') + '\n'

const PLAN_B = [
  '# plan · DEMO-2002 att1（历史段头基号形态）',
  '',
  '## 四、今日提案（PROP-20261216，按文档面留痕）',
  '- **01（P0）低档接通改写**：models.yaml low 段改写。建议：改配置并复验。',
  '- **02（P1）inline 验收提案**：正文二。',
  '   acceptance_criteria: [{"id":"B1","check":"检查项可测","evidence":"证据文件"}]',
  '',
  '## 五、其他',
  '- 无。',
].join('\n') + '\n'

const PLAN_BAD = [
  '# plan · DEMO-2003 att1',
  '',
  '## 四、今日提案（PROP-20261218-xx）',
  '1. **PROP-2026-01 坏编号**：正文。',
  '2. **PROP-20261218-09**：缺标题。',
  '3. **PROP-20261218-10 好条目**：正常正文。建议：正常做法。',
  '',
  '## 五、完',
].join('\n') + '\n'

const PLAN_DUP = [
  '# plan · DEMO-2004 att1',
  '',
  '## 四、今日提案（PROP-20261218-xx）',
  '1. **PROP-20261218-01 重复件**：第一次。',
  '2. **PROP-20261218-01 重复件**：第二次。',
  '3. **PROP-20261218-02 另一件**：正常。',
].join('\n') + '\n'

const planPath = (company, ticket, att = 'att1') =>
  path.join(company, '.AIWS', 'departments', '研发部', 'PLN-1', 'tickets', ticket, att, 'deliverables', 'plan.md')

function makeCompany(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-capture-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const company = path.join(dir, 'demo-co')
  mkdirSync(path.join(company, '.AIWS'), { recursive: true })
  return { dir, company }
}

function putPlan(company, ticket, content, { att = 'att1', mtime = null } = {}) {
  const file = planPath(company, ticket, att)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
  if (mtime !== null) utimesSync(file, mtime / 1000, mtime / 1000)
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

const cli = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
const tmpLeft = (dir) => readdirSync(dir).filter((f) => f.includes('.tmp-'))

test('parseReportText：12-18 形态——回执表不提取；合法/缺验收/坏验收；建议切分', () => {
  const r = parseReportText(PLAN_A, '.AIWS/departments/研发部/PLN-1/tickets/DEMO-2001/att1/deliverables/plan.md')
  assert.equal(r.found, 3, '只取「今日提案」段 3 条；回执表与正文编号不提取')
  assert.deepEqual(r.skipped, [])
  assert.deepEqual(r.entries.map((e) => [e.line, e.proposal_id, e.title, e.priority, e.risk_level, e.status]), [
    [9, 'PROP-20261218-01', '合法提案', 'P2', 'medium', 'collected'],
    [14, 'PROP-20261218-02', '缺验收项', 'P2', 'medium', 'pending-info'],
    [16, 'PROP-20261218-03', '坏验收项', 'P2', 'medium', 'pending-info'],
  ])
  assert.ok(r.entries.every((e) => e.source_role === 'PLN'), '由 PLN-1 路径推导 source_role=PLN')
  assert.deepEqual(r.entries[0].acceptance_criteria, [
    { id: 'A1', check: '运行 exit=0', evidence: '命令输出' },
    { id: 'A2', check: '输出非空', evidence: '文件' },
  ])
  assert.equal(r.entries[0].background, '背景一。')
  assert.equal(r.entries[0].expected, '做法一。')
  assert.deepEqual(r.entries[1].acceptance_criteria, [], '缺验收标准=保留并标 pending-info')
  assert.equal(r.entries[1].pendingReason, 'missing-acceptance-criteria')
  assert.deepEqual(r.entries[2].acceptance_criteria, [], '坏验收项=保留并标 pending-info')
  assert.equal(r.entries[2].pendingReason, 'invalid-acceptance-item')
  assert.equal(r.entries[2].background, '背景三。')
  assert.equal(r.entries[2].expected, '做法三。')
})

test('parseReportText：历史段头基号 + 内嵌行验收 + P0/P1 优先级', () => {
  const r = parseReportText(PLAN_B)
  assert.equal(r.found, 2)
  assert.deepEqual(r.entries.map((e) => [e.proposal_id, e.title, e.priority, e.risk_level, e.status]), [
    ['PROP-20261216-01', '低档接通改写', 'P0', 'high', 'pending-info'],
    ['PROP-20261216-02', 'inline 验收提案', 'P1', 'high', 'collected'],
  ])
  assert.deepEqual(r.entries[1].acceptance_criteria, [{ id: 'B1', check: '检查项可测', evidence: '证据文件' }])
  assert.equal(r.entries[1].background, '正文二。')
  assert.equal(r.entries[0].expected, '改配置并复验。')
})

test('parseReportText：坏编号/缺标题跳过并留痕，好条目保留', () => {
  const r = parseReportText(PLAN_BAD)
  assert.equal(r.found, 3)
  assert.deepEqual(r.skipped, [
    { line: 4, reason: 'invalid-proposal-id' },
    { line: 5, reason: 'missing-title' },
  ])
  assert.deepEqual(r.entries.map((e) => [e.proposal_id, e.status]), [['PROP-20261218-10', 'pending-info']])
})

test('dedupeKey：64 位 hex、空白/大小写/标点归一、异题不同键', () => {
  const a = dedupeKey('demo-co', '.AIWS/x/plan.md', 'PROP-20261218-01', 'Low 档 Sources 化！')
  const b = dedupeKey('demo-co', '.AIWS/x/plan.md', 'PROP-20261218-01', 'low档sources化')
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.equal(a, b)
  assert.notEqual(a, dedupeKey('demo-co', '.AIWS/x/plan.md', 'PROP-20261218-01', '另一个标题'))
  assert.equal(normalizeKeyPart(' A b，C！'), 'abc')
})

test('CLI：JSONL 输出、确定性同字节、源只读、无宿主绝对路径', (t) => {
  const { dir, company } = makeCompany(t)
  putPlan(company, 'DEMO-2001', PLAN_A)
  putPlan(company, 'DEMO-2002', PLAN_B)
  const before = snapshot(company)
  const a = cli(['--root', company])
  const b = cli(['--root', company])
  assert.equal(a.status, 0, a.stderr)
  assert.equal(a.stdout, b.stdout, '同输入两次输出逐字节一致')
  assert.equal(a.stderr, b.stderr)
  const lines = a.stdout.trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 5, '3 + 2 条')
  assert.deepEqual(Object.keys(lines[0]), ['proposal_id', 'source_role', 'title', 'background', 'expected', 'acceptance_criteria', 'priority', 'risk_level', 'source_report', 'dedupe_key', 'status'])
  assert.ok(lines.every((l) => l.source_role === 'PLN'))
  assert.ok(lines.every((l) => ['low', 'medium', 'high'].includes(l.risk_level)))
  assert.deepEqual(lines.map((l) => l.proposal_id), ['PROP-20261218-01', 'PROP-20261218-02', 'PROP-20261218-03', 'PROP-20261216-01', 'PROP-20261216-02'], '报告按相对路径排序')
  assert.ok(lines.every((l) => l.source_report.startsWith('.AIWS/departments/')))
  assert.ok(lines.every((l) => /^[0-9a-f]{64}$/.test(l.dedupe_key)))
  assert.ok(!a.stdout.includes(company), '输出不含宿主绝对路径')
  assert.ok(!a.stderr.includes(company), 'stderr 不含宿主绝对路径')
  assert.deepEqual(snapshot(company), before, '源文件内容与 mtime 不变、无新增文件')

  const j = cli(['--root', company, '--json'])
  assert.equal(j.status, 0, j.stderr)
  const s = JSON.parse(j.stdout)
  assert.deepEqual([s.found, s.parsed, s.pending, s.skipped], [5, 5, 3, 0])
  assert.equal(s.reports.length, 2)
  assert.deepEqual(readdirSync(dir).sort(), ['demo-co'], '默认不落盘任何文件')
})

test('CLI：重复条目/跨报告同 ID 跳过留痕、不重复输出', (t) => {
  const { company } = makeCompany(t)
  putPlan(company, 'DEMO-2004', PLAN_DUP)
  putPlan(company, 'DEMO-2005', PLAN_DUP.replace('DEMO-2004', 'DEMO-2005'))
  const r = cli(['--root', company, '--json'])
  assert.equal(r.status, 0, r.stderr)
  const s = JSON.parse(r.stdout)
  assert.equal(s.found, 6)
  assert.equal(s.parsed, 2, '同内重复 1 次+跨报告同 ID 跳过；每份 3 条里仅 1 唯一')
  assert.equal(s.skipped, 4)
  const reasons = s.skipped_details.map((d) => d.reason).slice().sort()
  assert.deepEqual(reasons, ['duplicate', 'duplicate-proposal-id', 'duplicate-proposal-id', 'duplicate-proposal-id'].sort())
  const records = cli(['--root', company]).stdout.trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(records.map((x) => x.proposal_id), ['PROP-20261218-01', 'PROP-20261218-02'])
})

test('CLI：坏文件/坏行不崩溃、跳过留痕、有效记录照常输出', (t) => {
  const { company } = makeCompany(t)
  putPlan(company, 'DEMO-2003', PLAN_BAD)
  const badUtf8 = planPath(company, 'DEMO-2006')
  mkdirSync(path.dirname(badUtf8), { recursive: true })
  writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x41]))
  putPlan(company, 'DEMO-2007', '')
  const r = cli(['--root', company])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.stdout.trim().split('\n').map((l) => JSON.parse(l).proposal_id), ['PROP-20261218-10'])
  assert.match(r.stderr, /非 UTF-8 文本/)
  assert.match(r.stderr, /空文件/)
  assert.match(r.stderr, /invalid-proposal-id/)
  assert.match(r.stderr, /missing-title/)

  const s = JSON.parse(cli(['--root', company, '--json']).stdout)
  assert.equal(s.found, 3)
  assert.equal(s.parsed, 1)
  assert.equal(s.pending, 1)
  assert.equal(s.skipped, 4)
  const reasons = s.skipped_details.map((d) => d.reason).slice().sort()
  assert.deepEqual(reasons, ['missing-title', 'invalid-proposal-id', '空文件', '非 UTF-8 文本'].sort())
})

test('CLI：--report 单文件与 --since-days 窗口过滤', (t) => {
  const { company } = makeCompany(t)
  const midnight = new Date().setHours(0, 0, 0, 0)
  const oldFile = putPlan(company, 'DEMO-2001', PLAN_B, { mtime: midnight - 2 * DAY })
  const newFile = putPlan(company, 'DEMO-2002', PLAN_A, { mtime: midnight + 3600_000 })
  const one = cli(['--root', company, '--report', newFile, '--json'])
  assert.equal(one.status, 0, one.stderr)
  const j1 = JSON.parse(one.stdout)
  assert.deepEqual([j1.found, j1.parsed, j1.skipped], [3, 3, 0])
  assert.equal(j1.reports.length, 1)
  assert.match(j1.reports[0], /DEMO-2002/)

  const win = cli(['--root', company, '--since-days', '1', '--json'])
  const jw = JSON.parse(win.stdout)
  assert.deepEqual([jw.found, jw.parsed], [3, 3])
  assert.ok(!jw.reports.some((f) => f.includes('DEMO-2001')))

  const all = cli(['--root', company, '--json'])
  assert.deepEqual([JSON.parse(all.stdout).found, JSON.parse(all.stdout).parsed], [5, 5])
  assert.ok(statSync(oldFile).isFile() && statSync(newFile).isFile())
})

test('CLI：--out 才写文件（原子、无临时残留）；默认不写；--json+--out 写 JSONL', (t) => {
  const { dir, company } = makeCompany(t)
  putPlan(company, 'DEMO-2001', PLAN_A)
  const outDir = path.join(dir, 'docs-out')
  mkdirSync(outDir)
  const out = path.join(outDir, 'proposals.jsonl')
  const plain = cli(['--root', company])
  assert.equal(plain.status, 0, plain.stderr)
  assert.deepEqual(readdirSync(outDir), [], '默认不写')

  const w = cli(['--root', company, '--out', out])
  assert.equal(w.status, 0, w.stderr)
  assert.equal(w.stdout, plain.stdout)
  assert.equal(readFileSync(out, 'utf8'), plain.stdout)
  assert.deepEqual(tmpLeft(outDir), [])

  const out2 = path.join(outDir, 'proposals2.jsonl')
  const j = cli(['--root', company, '--out', out2, '--json'])
  assert.equal(j.status, 0, j.stderr)
  assert.equal(JSON.parse(j.stdout).parsed, 3)
  assert.equal(readFileSync(out2, 'utf8'), plain.stdout)
  assert.deepEqual(tmpLeft(outDir), [])
})

test('CLI：用法错误 exit 2；--help exit 0；run() 可注入 IO', (t) => {
  const { company } = makeCompany(t)
  for (const args of [['--since-days', '0'], ['--since-days', 'x'], ['--bogus'], ['--out']]) {
    const r = cli([...args, '--root', company])
    assert.equal(r.status, 2, `${args.join(' ')} → ${r.status}`)
    assert.match(r.stderr, /用法：node scripts\/ops\/proposal-capture\.mjs/)
  }
  const missing = cli(['--root', path.join(company, 'nope')])
  assert.equal(missing.status, 2)
  const help = cli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--since-days/)

  putPlan(company, 'DEMO-2001', PLAN_A)
  let out = '', err = ''
  const io = { stdout: { write: (s) => { out += s } }, stderr: { write: (s) => { err += s } } }
  assert.equal(run(['--root', company], io), 0)
  assert.equal(out.trim().split('\n').length, 3)
  assert.equal(err, '')
})


const PLAN_C = [
  '# plan · DEMO-2008 att1',
  '',
  '## 四、今日提案（PROP-20261218-xx）',
  '1. **PROP-20261218-21 文档小修**：正文。建议：改文案。',
  '2. **PROP-20261218-22 配置调整**：涉及生产部署。建议：改配置。',
  '3. **PROP-20261218-23 低风险显式件**：正文。建议：只读。',
  '   risk_level: low',
  '4. **PROP-20261218-24 契约补充**：新增权限说明。建议：写文档。',
  '| PROP-20261218-25 | 表格提案 | 表格正文。建议：表格做法。 |',
].join('\n') + '\n'

test('新字段：source_role 路径规则、P3 保留、risk_level 规则与表格行', () => {
  assert.equal(sourceRoleOf('.AIWS/departments/研发部/PLN-1/tickets/X/att1/deliverables/plan.md'), 'PLN')
  assert.equal(sourceRoleOf('.AIWS/departments/研发部/INT-1/tickets/X/att1/deliverables/plan.md'), 'INT')
  assert.equal(sourceRoleOf('.AIWS/departments/研发部/arch/tickets/X/att1/deliverables/plan.md'), 'ARCH')
  assert.equal(sourceRoleOf('.AIWS/departments/研发部/ENG-0/tickets/X/att1/deliverables/plan.md'), 'ENG')
  assert.equal(sourceRoleOf('.AIWS/departments/研发部/other/tickets/X/att1/deliverables/plan.md'), 'unknown')
  const r = parseReportText(PLAN_C, '.AIWS/departments/研发部/INT-1/tickets/DEMO-2008/att1/deliverables/plan.md')
  assert.equal(r.found, 5)
  assert.deepEqual(r.entries.map((e) => [e.proposal_id, e.priority, e.risk_level, e.source_role]), [
    ['PROP-20261218-21', 'P2', 'medium', 'INT'],
    ['PROP-20261218-22', 'P2', 'high', 'INT'],
    ['PROP-20261218-23', 'P2', 'low', 'INT'],
    ['PROP-20261218-24', 'P2', 'high', 'INT'],
    ['PROP-20261218-25', 'P2', 'medium', 'INT'],
  ])
  const p3 = parseReportText('## 今日提案（PROP-20261218-xx）\n- **PROP-20261218-30（P3）小项**：正文。建议：做。\n')
  assert.equal(p3.entries[0].priority, 'P3', 'P3 不得静默并入 P2')
  assert.equal(p3.entries[0].risk_level, 'low', 'P3 且无高危关键词 → low')
  const kw = parseReportText('## 今日提案（PROP-20261218-xx）\n- **PROP-20261218-31（P3）预算调整**：P3 小文本。建议：改预算。\n')
  assert.equal(kw.entries[0].priority, 'P3')
  assert.equal(kw.entries[0].risk_level, 'high', '命中预算关键词 → high')
  assert.equal(r.entries[4].title, '表格提案')
  assert.equal(r.entries[4].background, '表格正文。')
  assert.equal(r.entries[4].expected, '表格做法。')
})

test('CLI：--report 在公司目录外时拒绝并留痕，不泄漏宿主路径', (t) => {
  const { dir, company } = makeCompany(t)
  const outside = path.join(dir, 'outside-plan.md')
  writeFileSync(outside, '## 今日提案（PROP-20261218-xx）\n- **PROP-20261218-40 外部件**：正文。\n')
  const r = cli(['--root', company, '--report', outside, '--json'])
  assert.equal(r.status, 0, r.stderr)
  const s = JSON.parse(r.stdout)
  assert.deepEqual([s.found, s.parsed, s.pending, s.skipped], [0, 0, 0, 1])
  assert.equal(s.skipped_details[0].reason, '报告不在公司目录内')
  assert.ok(!r.stdout.includes(dir), 'stdout 不含宿主绝对路径')
  assert.ok(!r.stderr.includes(dir), 'stderr 不含宿主绝对路径')
})

const PLAN_1222 = [
  '# plan · DEMO-2009 att1（12-22 本槽新提案段样式）',
  '',
  '## 一、上槽移交',
  '- PROP-20261221-01 回执引用，不得提取。',
  '',
  '## 五、本槽新提案（PROP-20261222-01…04，供 L0/L1 收割）',
  '',
  '### PROP-20261222-01（P1）L2 坏单归档与核收件',
  '- background：1896/1897/1898 三单卡 24h+。level=0；risk_level=medium；priority=P1。',
  '- expected：①受控平台写通道；②回执核收；③1899 签收决议。',
  '- acceptance_criteria：ticket_mirror 新单=23；回执存在；1899 终态留痕。',
  '',
  '### PROP-20261222-02 (P2) bug 池决断件',
  '- background：bug 新单 23 张，最老 studio-dev-936 44.8 日。',
  '- expected：全池 triage 三选一逐单留痕。',
  '- acceptance_criteria：bug 新单 23→≤12 或全池决断表落盘。',
  '',
  '### PROP-20261222-03 notify 失败链归因件',
  '- background：notify-meter 120 事件 sent=0/failed=122。',
  '- priority：P3',
  '- expected：chat.sock 三查→根因归因→修复验证。',
  '- risk_level：low',
  '- acceptance_criteria：连续 24h sent>0；或根因档案+制作人豁免留痕。',
  '',
  '### PROP-20261222-04 部署面与 infra 宿主对账件',
  '- background：热修直更部署树无记录；infra 六靶断链。priority=P1。',
  '- expected：补留档；闪断根因判定。',
  '- risk_level=low',
  '- acceptance_criteria：部署对账记录落盘；闪断归因档案。',
  '',
  '## 六、行数与红线自管',
  '本单四件全部新建。',
].join('\n') + '\n'

const PLAN_1219 = [
  '# plan · DEMO-2010 att1（12-19 今日提案样式）',
  '',
  '## 四、今日提案（PROP-20261219-01…06，全部内嵌 acceptance_criteria）',
  '1. **PROP-20261219-01 配额窗口提前恢复工作流（P1）**：十二日背景。',
  '   建议：做法一。',
  `   ${FENCE}acceptance`,
  '   {"criteria":[{"id":"A1","check":"恢复可测","evidence":"恢复记录"}]}',
  `   ${FENCE}`,
  '2. **PROP-20261219-02 tierExecutors 移除（low/high 档正确接线）（P1）**：背景二。建议：做法二。',
  `   ${FENCE}acceptance`,
  '   {"criteria":[{"id":"B1","check":"接线正确","evidence":"配置"}]}',
  `   ${FENCE}`,
  '',
  '## 五、前沿检索面',
].join('\n') + '\n'

test('parseReportText：12-22 新段格式——4 条全 pending-info、priority/risk_level、background/expected', () => {
  const r = parseReportText(PLAN_1222, '.AIWS/departments/研发部/PLN-1/tickets/DEMO-2009/att1/deliverables/plan.md')
  assert.equal(r.found, 4)
  assert.deepEqual(r.skipped, [])
  assert.deepEqual(r.entries.map((e) => [e.proposal_id, e.title, e.priority, e.risk_level, e.status]), [
    ['PROP-20261222-01', 'L2 坏单归档与核收件', 'P1', 'medium', 'pending-info'],
    ['PROP-20261222-02', 'bug 池决断件', 'P2', 'medium', 'pending-info'],
    ['PROP-20261222-03', 'notify 失败链归因件', 'P3', 'low', 'pending-info'],
    ['PROP-20261222-04', '部署面与 infra 宿主对账件', 'P1', 'low', 'pending-info'],
  ])
  assert.ok(r.entries.every((e) => e.pendingReason === 'prose-acceptance-criteria'))
  assert.ok(r.entries.every((e) => e.acceptance_criteria.length === 0), '散文验收不得伪造结构化验收')
  assert.ok(r.entries.every((e) => e.source_role === 'PLN'))
  assert.equal(r.entries[0].background, '1896/1897/1898 三单卡 24h+。level=0；risk_level=medium；priority=P1。')
  assert.equal(r.entries[0].expected, '①受控平台写通道；②回执核收；③1899 签收决议。')
  assert.equal(r.entries[1].background, 'bug 新单 23 张，最老 studio-dev-936 44.8 日。')
  assert.equal(r.entries[1].expected, '全池 triage 三选一逐单留痕。')
  assert.equal(r.entries[2].expected, 'chat.sock 三查→根因归因→修复验证。')
  assert.equal(r.entries[3].background, '热修直更部署树无记录；infra 六靶断链。priority=P1。')
})

test('parseReportText：新段正文不含 acceptance 散文；结构化新段仍可 collected', () => {
  const txt = [
    '## 五、本槽新提案',
    '### PROP-20261222-20（P2）结构化新段',
    '- background：背景。',
    '- expected：做法。',
    `${FENCE}acceptance`,
    '{"criteria":[{"id":"C1","check":"可测","evidence":"证据文件"}]}',
    FENCE,
  ].join('\n') + '\n'
  const r = parseReportText(txt)
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0].status, 'collected')
  assert.equal(r.entries[0].acceptance_criteria.length, 1)
  assert.equal(r.entries[0].background, '背景。')
  assert.equal(r.entries[0].expected, '做法。')
})

test('parseReportText：新段标题优先级优先于行内；旧格式同 ID 不重复产出', () => {
  const txt = [
    '## 四、今日提案（PROP-20261222-xx）',
    '1. **PROP-20261222-10 旧格式件**：背景。建议：做法。',
    '',
    '## 五、本槽新提案',
    '### PROP-20261222-10（P1）旧格式同 ID 重复段',
    '- background：重复。',
    '- expected：重复。',
    '- acceptance_criteria：散文。',
    '',
    '### PROP-20261222-11（P1）标题优先件',
    '- background：背景。priority=P3；risk_level=low。',
    '- expected：做法。',
    '- acceptance_criteria：散文。',
  ].join('\n') + '\n'
  const r = parseReportText(txt)
  assert.deepEqual(r.entries.map((e) => e.proposal_id), ['PROP-20261222-10', 'PROP-20261222-11'])
  assert.equal(r.entries[0].status, 'pending-info', '旧格式仍走既有缺验收口径')
  assert.equal(r.entries[0].pendingReason, 'missing-acceptance-criteria')
  assert.equal(r.entries[1].priority, 'P1', '标题括号优先于行内 priority')
  assert.equal(r.entries[1].risk_level, 'low')
  assert.deepEqual(r.skipped, [{ line: 5, reason: 'duplicate-proposal-id' }])
})

test('parseReportText：12-19 式今日提案不受新段解析影响', () => {
  const r = parseReportText(PLAN_1219, '.AIWS/departments/研发部/PLN-1/tickets/DEMO-2010/att1/deliverables/plan.md')
  assert.equal(r.found, 2)
  assert.deepEqual(r.skipped, [])
  assert.deepEqual(r.entries.map((e) => [e.proposal_id, e.priority, e.status]), [
    ['PROP-20261219-01', 'P1', 'collected'],
    ['PROP-20261219-02', 'P1', 'collected'],
  ])
  assert.equal(r.entries[0].background, '十二日背景。')
  assert.equal(r.entries[0].expected, '做法一。')
  assert.deepEqual(r.entries[1].acceptance_criteria, [{ id: 'B1', check: '接线正确', evidence: '配置' }])
})

const PLAN_1224 = [
  '# plan · DEMO-2024 att1（12-24 中文散文提案段样式）',
  '',
  '## 四、今日提案（PROP-20261224-01…03；均为只读件，验收标准内嵌 A1–A4）',
  '### PROP-20261224-01 验收挂起家族核收件（P1）',
  '- 一句话：4 张已交付未 CLOSE（1899/1999/2000/2001）逐日年龄/证据就绪核收，供制作人签收决策，不代签。',
  '- 评分预判：①使命 2②可验收 2③收益成本 2④重复 1⑤前置 2⑥契约 2。预判 adopt。',
  '- 验收标准：A1 家族状态表行——4 单 mirror state＋hold status＋年龄逐日（证据：台账只读查询＋报告行）。',
  '',
  '### PROP-20261224-02 成本桶边界残余带校准件（P2，承已 adopt 的 PROP-20261223-02 增量）',
  '- 一句话：邻桶残余 −$2.95/+$2.94 净≈0 已两桶实证，把 ±$3 带规则成文并入预测口径，三桶定案。',
  '- 验收标准：A1 三桶残余行——12-21 −$2.95／12-22 +$2.9505／12-23 关账实测（证据：cost-close 事件注）。',
  '',
  '### PROP-20261224-03 watchdog 死靶告警摆动观测件（P3）',
  '- 一句话：窗末死靶 recoveryTimes 3 跳＋lastAlertAt 同刻但 lastOkAt 未动——摆动面首次成案。',
  '- 验收标准：A1 摆动面行——3+1 跳时点/间隔（证据：watchdog-state 快照）；A2 不变量行（证据：快照前后对照）。',
  '',
  '### 附：A2 值守逐槽续表',
  '| 日期 | 晨档双件 | 状态 |',
  '|---|---|---|',
  '| 12-24 | 待下槽核 | ⏳ |',
  '',
  '## 五、下槽移交',
  '1. 沿用正文不提取。',
].join('\n') + '\n'

test('parseReportText：12-24 中文散文段——一句话→expected、评分预判不污染、验收标准散文仍 pending-info', () => {
  const r = parseReportText(PLAN_1224, '.AIWS/departments/研发部/PLN-1/tickets/DEMO-2024/att1/deliverables/plan.md')
  assert.equal(r.found, 3)
  assert.deepEqual(r.skipped, [])
  assert.deepEqual(r.entries.map((e) => [e.proposal_id, e.priority, e.risk_level, e.status]), [
    ['PROP-20261224-01', 'P1', 'medium', 'pending-info'],
    ['PROP-20261224-02', 'P2', 'medium', 'pending-info'],
    ['PROP-20261224-03', 'P3', 'medium', 'pending-info'],
  ])
  assert.ok(r.entries.every((e) => e.expected.length > 0), '一句话→expected 非空')
  assert.ok(r.entries.every((e) => e.background.length > 0), '无显式背景时同取 expected，不丢信息')
  assert.ok(r.entries.every((e) => e.pendingReason === 'prose-acceptance-criteria'))
  assert.ok(r.entries.every((e) => e.acceptance_criteria.length === 0), '验收标准散文不得伪造结构化验收')
  assert.equal(r.entries[0].expected, '4 张已交付未 CLOSE（1899/1999/2000/2001）逐日年龄/证据就绪核收，供制作人签收决策，不代签。')
  assert.ok(!r.entries[0].expected.includes('评分预判'), '未知中文标签终止续行，不并入 expected')
  assert.equal(r.entries[1].expected, '邻桶残余 −$2.95/+$2.94 净≈0 已两桶实证，把 ±$3 带规则成文并入预测口径，三桶定案。')
  assert.equal(r.entries[2].expected, '窗末死靶 recoveryTimes 3 跳＋lastAlertAt 同刻但 lastOkAt 未动——摆动面首次成案。')

  const cliR = (() => {
    const { company } = (() => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-capture-1224-'))
      const company = path.join(dir, 'demo-co')
      mkdirSync(path.join(company, '.AIWS'), { recursive: true })
      return { company }
    })()
    try {
      putPlan(company, 'DEMO-2024', PLAN_1224)
      const out = cli(['--root', company, '--json'])
      assert.equal(out.status, 0, out.stderr)
      return JSON.parse(out.stdout)
    } finally {
      rmSync(path.dirname(company), { recursive: true, force: true })
    }
  })()
  assert.deepEqual([cliR.found, cliR.parsed, cliR.pending, cliR.skipped], [3, 3, 3, 0])
})

test('parseReportText：中文 背景/问题/现状 映射 background；验收标准行不并入正文', () => {
  const txt = [
    '## 五、本槽新提案',
    '### PROP-20261224-20（P2）背景别名件',
    '- 问题：验收挂起 4 张。',
    '- 一句话：逐日核收。',
    '- 验收标准：只读核对（散文）。',
  ].join('\n') + '\n'
  const r = parseReportText(txt)
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0].background, '验收挂起 4 张。')
  assert.equal(r.entries[0].expected, '逐日核收。')
  assert.equal(r.entries[0].status, 'pending-info')
  assert.equal(r.entries[0].pendingReason, 'prose-acceptance-criteria')
  assert.deepEqual(r.entries[0].acceptance_criteria, [])
})
