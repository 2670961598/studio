/**
 * control/proposal-import L3 自动建单测试（config/资格/严格解析/描述/索引/审计/帽/幂等）
 *
 * 依据：docs/quality/proposal-import-l3.md §3/§4/§5/§7.2 AC-01..AC-19；fake platform/内存 kv；
 * 所有路径运行时拼接（tmpdir），不含宿主绝对路径；无 skip/only/todo。
 */
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parseDaemonConfig } from '../../../src/assembly/serve/config.ts'
import { evaluateDispatchAcceptance, parseAcceptanceCriteria } from '../../../src/engine/acceptance/index.ts'
import {
  AUTO_ACTOR,
  PROPOSAL_AUTO_PENDING_PREFIX,
  analyzeAuto,
  buildAutoDescription,
  evaluateAutoEligibility,
  parseStrictL0ForAuto,
  parseStrictTriageForAuto,
  type StrictL0Record,
  type StrictTriageItem,
} from '../../../src/control/proposal-import/index.ts'
import {
  DEFAULT_DEDUPE, DEFAULT_PID, DEFAULT_TITLE, cleanupAutoTmp, makeAutoFixture, makeItem, makeL0,
} from './proposal-auto-fixture.ts'

afterAll(() => cleanupAutoTmp())

const NOW = Date.parse('2026-12-22T15:30:00Z')

describe('L3 配置解析/拒启（AC-01/02）', () => {
  it('缺省全关：proposalAutoCreate=false 枚举、proposalL3 默认、autoCreateDailyCap=3、无 killSwitch 键', () => {
    const cfg = parseDaemonConfig('company: demo')
    expect(cfg.proposalAutoCreate).toBe('false')
    expect(cfg.proposalProgram).toEqual({ enabled: false, l2: false, autoCreateDailyCap: 3, autoImplementDailyCap: 1 })
    expect(cfg.proposalL3).toEqual({
      trigger: 'posts', runAfter: '09:00', settleSeconds: 60, graceMinutes: 60, maxLagDays: 3,
      domainAllowlist: ['docs', 'tests', 'readonly-ops', 'scripts', 'config-ops', 'observability'],
    })
    expect(Object.prototype.hasOwnProperty.call(cfg.proposalProgram, 'killSwitch')).toBe(false)
    expect(() => parseDaemonConfig('company: demo\nproposalProgram.killSwitch: true')).toThrow(/未知配置键/)
  })

  it('裸/引号 false/canary/on 通过；bool true/"true"/未知串拒启；cap/时区/白名单/trigger/runAfter 非法拒启', () => {
    for (const line of ['proposalAutoCreate: false', 'proposalAutoCreate: "false"', 'proposalAutoCreate: canary', 'proposalAutoCreate: on']) {
      expect(parseDaemonConfig(`company: demo\n${line}`).proposalAutoCreate).toMatch(/^(false|canary|on)$/)
    }
    for (const bad of [
      'proposalAutoCreate: true', 'proposalAutoCreate: "true"', 'proposalAutoCreate: maybe',
      'proposalProgram.autoCreateDailyCap: 4', 'proposalProgram.autoCreateDailyCap: -1',
      'proposalL3.timezone: Not/AZone', 'proposalL3.trigger: cron',
      'proposalL3.runAfter: 24:00', 'proposalL3.settleSeconds: 3601', 'proposalL3.graceMinutes: 721',
      'proposalL3.maxLagDays: 31', 'proposalL3.domainAllowlist: docs,security',
      'proposalL3.domainAllowlist: docs,other', 'proposalL3.domainAllowlist: docs,weird-domain',
      'proposalL3.domainAllowlist: " "',
    ]) {
      expect(() => parseDaemonConfig(`company: demo\n${bad}`), bad).toThrow(/CONFIG_INVALID|daemon\.yaml/)
    }
    const full = parseDaemonConfig([
      'company: demo', 'proposalAutoCreate: canary', 'proposalL3.trigger: ready',
      'proposalL3.runAfter: 10:17', 'proposalL3.timezone: Asia/Shanghai', 'proposalL3.settleSeconds: 0',
      'proposalL3.graceMinutes: 720', 'proposalL3.maxLagDays: 30',
      'proposalL3.domainAllowlist: docs;tests', 'proposalProgram.autoCreateDailyCap: 0',
    ].join('\n'))
    expect(full.proposalAutoCreate).toBe('canary')
    expect(full.proposalL3).toMatchObject({ trigger: 'ready', runAfter: '10:17', timezone: 'Asia/Shanghai', maxLagDays: 30, domainAllowlist: ['docs', 'tests'] })
    expect(full.proposalProgram.autoCreateDailyCap).toBe(0)
  })

  it('默认关零副作用：开关关=disabled 且无日志/无建单/无索引', async () => {
    const f = makeAutoFixture({ switches: { proposalAutoCreate: 'false' } })
    const out = await f.face.check()
    expect(out.kind).toBe('disabled')
    expect(f.created.length).toBe(0)
    expect(f.kv.size).toBe(0)
    expect(f.logs).toEqual([])
    const off = await makeAutoFixture({ switches: { programEnabled: false } }).face.check()
    expect(off.kind).toBe('disabled')
  })
})

describe('L3 资格/白名单/验收/历史 triage（AC-09/10/11）', () => {
  const base = parseDaemonConfig('company: demo').proposalL3

  it('P2-low 白名单 docs 通过；domain 缺失/禁止/other/未知/非 P2/risk/状态/验收/mechanical/L0 不一致逐项 skip', () => {
    const l0 = { ...makeL0(), raw: makeL0() } as StrictL0Record
    const okItem = parseStrictTriageForAuto(JSON.stringify({ schema_version: 'proposal-review-v1', date: '2026-12-22', mode: 'observe', killSwitch: false, items: [makeItem()] }), '2026-12-22')
    expect(okItem.ok).toBe(true)
    if (!okItem.ok) return
    expect(evaluateAutoEligibility({ item: okItem.triage.items[0] as StrictTriageItem, l0, config: base })).toMatchObject({ eligible: true, domain: 'docs' })

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ domain: undefined }, 'white-list-domain-missing'],
      [{ domain: 'security' }, 'white-list-domain-denied'],
      [{ domain: 'other' }, 'white-list-domain-denied'],
      [{ domain: 'weird-domain' }, 'white-list-domain-denied'],
      [{ domain: 'Bad_Token' }, 'white-list-domain-invalid'],
      [{ priority: 'P1' }, 'not-p2'],
      [{ risk_level: 'medium' }, 'risk-not-low'],
      [{ status: 'pending-info' }, 'not-collected'],
      [{ verdict: 'reject' }, 'not-adopt'],
      [{ acceptance_criteria: undefined }, 'missing-acceptance-criteria'],
      [{ acceptance_criteria: [] }, 'missing-acceptance-criteria'],
      [{ acceptance_criteria: 'bad' }, 'invalid-acceptance-criteria'],
      [{ acceptance_criteria: [{ id: 'A1', check: '', evidence: 'y' }] }, 'invalid-acceptance-criteria'],
      [{ mechanical: undefined }, 'mechanical-missing'],
      [{ mechanical: { schema_ok: false, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: [] } }, 'mechanical-schema-not-ok'],
      [{ mechanical: { schema_ok: true, acceptance_complete: false, forced_verdict: null, risk_keyword_flags: [] } }, 'mechanical-acceptance-incomplete'],
      [{ mechanical: { schema_ok: true, acceptance_complete: true, forced_verdict: 'pending-info', risk_keyword_flags: [] } }, 'mechanical-forced-verdict'],
      [{ mechanical: { schema_ok: true, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: ['凭据'] } }, 'mechanical-risk-keyword'],
    ]
    for (const [over, reason] of cases) {
      const item = { ...okItem.triage.items[0] as StrictTriageItem, ...over } as StrictTriageItem
      expect(evaluateAutoEligibility({ item, l0, config: base }), reason).toEqual({ eligible: false, reason })
    }
    const mismatch = { ...(okItem.triage.items[0] as StrictTriageItem) }
    expect(evaluateAutoEligibility({ item: mismatch, l0: { ...l0, title: '不同标题' } as StrictL0Record, config: base })).toEqual({ eligible: false, reason: 'triage-l0-mismatch' })
    expect(evaluateAutoEligibility({ item: mismatch, l0: { ...l0, risk_level: 'medium' } as StrictL0Record, config: base })).toMatchObject({ eligible: true, domain: 'docs' })
    expect(evaluateAutoEligibility({ item: mismatch, l0: { ...l0, priority: 'P1' } as StrictL0Record, config: base })).toEqual({ eligible: false, reason: 'l0-not-p2' })
  })

  it('风险权威：L1 triage low 覆盖 L0 medium 可进入；L0 high 永不自动；triage 非 low/无佐证/flags 均 skip', () => {
    const parseOne = (item: Record<string, unknown>) => {
      const r = parseStrictTriageForAuto(JSON.stringify({ schema_version: 'proposal-review-v1', date: '2026-12-22', mode: 'observe', killSwitch: false, items: [item] }), '2026-12-22')
      expect(r.ok).toBe(true)
      return r.ok ? (r.triage.items[0] as StrictTriageItem) : undefined
    }
    const l0Of = (risk: string) => ({ ...makeL0({ risk_level: risk }), raw: makeL0({ risk_level: risk }) }) as StrictL0Record
    const lowReview = parseOne(makeItem({ risk_level: 'low', rationale: '独立评审评估为低风险' }))!
    expect(evaluateAutoEligibility({ item: lowReview, l0: l0Of('low'), config: base })).toMatchObject({ eligible: true, domain: 'docs' })
    expect(evaluateAutoEligibility({ item: lowReview, l0: l0Of('medium'), config: base })).toMatchObject({ eligible: true, domain: 'docs' })
    expect(evaluateAutoEligibility({ item: lowReview, l0: l0Of('high'), config: base })).toEqual({ eligible: false, reason: 'risk-source-high' })
    const mediumTriage = parseOne(makeItem({ risk_level: 'medium' }))!
    expect(evaluateAutoEligibility({ item: mediumTriage, l0: l0Of('medium'), config: base })).toEqual({ eligible: false, reason: 'risk-not-low' })
    expect(evaluateAutoEligibility({ item: mediumTriage, l0: l0Of('low'), config: base })).toEqual({ eligible: false, reason: 'risk-not-low' })
    const flagged = parseOne(makeItem({
      risk_level: 'low',
      mechanical: { schema_ok: true, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: ['凭据'] },
    }))!
    expect(evaluateAutoEligibility({ item: flagged, l0: l0Of('medium'), config: base })).toEqual({ eligible: false, reason: 'mechanical-risk-keyword' })
    const bare = makeItem({ risk_level: 'low' })
    delete bare['rationale']
    delete bare['scores']
    expect(evaluateAutoEligibility({ item: parseOne(bare)!, l0: l0Of('medium'), config: base })).toEqual({ eligible: false, reason: 'risk-override-unsubstantiated' })
  })

  it('proposal_kind：仅显式 ops 可建；feature 拒（proposal-kind-feature）；缺失/未知/非法=unrecognized skip', async () => {
    const l0 = { ...makeL0(), raw: makeL0() } as StrictL0Record
    const parseOne = (item: Record<string, unknown>) => {
      const r = parseStrictTriageForAuto(JSON.stringify({ schema_version: 'proposal-review-v1', date: '2026-12-22', mode: 'observe', killSwitch: false, items: [item] }), '2026-12-22')
      expect(r.ok).toBe(true)
      return r.ok ? (r.triage.items[0] as StrictTriageItem) : undefined
    }
    const okItem = parseOne(makeItem())
    expect(okItem).toBeDefined()
    expect(evaluateAutoEligibility({ item: okItem!, l0, config: base })).toMatchObject({ eligible: true, domain: 'docs' })
    const noKind = { ...makeItem() }
    delete noKind['proposal_kind']
    expect(evaluateAutoEligibility({ item: parseOne(noKind)!, l0, config: base })).toEqual({ eligible: false, reason: 'proposal-kind-unrecognized' })
    expect(evaluateAutoEligibility({ item: parseOne(makeItem({ proposal_kind: 'feature' }))!, l0, config: base })).toEqual({ eligible: false, reason: 'proposal-kind-feature' })
    for (const bad of ['unknown', 123, null, 'bad/token']) {
      const item = parseOne(makeItem({ proposal_kind: bad }))
      expect(evaluateAutoEligibility({ item: item!, l0, config: base })).toEqual({ eligible: false, reason: 'proposal-kind-unrecognized' })
    }
    // 旧 triage 有 domain 但无 proposal_kind：显式 skip 并记 unrecognized，不建单、不回填
    const noKindFixture = makeAutoFixture({ items: [noKind] })
    const out = await noKindFixture.face.check()
    expect(out).toMatchObject({ kind: 'done', created: 0, skipped: 1 })
    expect(noKindFixture.created.length).toBe(0)
    expect(JSON.parse(readFileSync(path.join(noKindFixture.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8'))).toMatchObject({
      skipped: [{ proposal_id: DEFAULT_PID, reason: 'proposal-kind-unrecognized' }],
    })
    // feature 走既有 skip
    const featFixture = makeAutoFixture({ items: [makeItem({ proposal_kind: 'feature' })] })
    const outFeat = await featFixture.face.check()
    expect(outFeat).toMatchObject({ kind: 'done', created: 0, skipped: 1 })
    expect(featFixture.created.length).toBe(0)
    expect(JSON.parse(readFileSync(path.join(featFixture.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8'))).toMatchObject({
      skipped: [{ proposal_id: DEFAULT_PID, reason: 'proposal-kind-feature' }],
    })
    // ops 通过并写索引/pending/描述
    const okFixture = makeAutoFixture({ mode: 'canary' })
    expect(await okFixture.face.check()).toMatchObject({ kind: 'done', created: 1 })
    expect(JSON.parse(okFixture.kv.get(`proposal.${DEFAULT_PID}`) ?? 'null')).toMatchObject({ proposal_kind: 'ops', created_by: 'l3-auto' })
    expect(String((okFixture.created[0] as unknown as Record<string, unknown>)['description'])).toContain('- proposal_kind: ops')
  })

  it('历史真实 triage（无 domain）全 skip 并记 white-list-domain-missing（不改历史文件）', () => {
    const raw = readFileSync(path.join(process.cwd(), 'docs/sentinel-logs/triage-2026-12-20.json'), 'utf8')
    const parsed = parseStrictTriageForAuto(raw, '2026-12-20')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const l0 = { ...makeL0(), raw: makeL0() } as StrictL0Record
    for (const item of parsed.triage.items) {
      const result = evaluateAutoEligibility({ item, l0, config: base })
      expect(result.eligible).toBe(false)
      if (item.verdict === 'adopt') expect(result).toEqual({ eligible: false, reason: 'white-list-domain-missing' })
    }
  })

  it('严格 triage/L0 解析：坏 JSON/坏行/非对象/日期不一致/重复冲突/根开关非法→整日失败', () => {
    const root = (over: Record<string, unknown> = {}) => JSON.stringify({
      schema_version: 'proposal-review-v1', date: '2026-12-22', mode: 'observe', killSwitch: false, items: [makeItem()], ...over,
    })
    expect(parseStrictTriageForAuto('{not-json', '2026-12-22')).toEqual({ ok: false, reason: 'invalid-triage-json' })
    expect(parseStrictTriageForAuto(root({ schema_version: 'v2' }), '2026-12-22')).toEqual({ ok: false, reason: 'invalid-triage-schema' })
    expect(parseStrictTriageForAuto(root({ date: '2026-12-21' }), '2026-12-22')).toEqual({ ok: false, reason: 'triage-date-mismatch' })
    expect(parseStrictTriageForAuto(root({ killSwitch: true }), '2026-12-22')).toEqual({ ok: false, reason: 'killed' })
    expect(parseStrictTriageForAuto(root({ mode: 'killed' }), '2026-12-22')).toEqual({ ok: false, reason: 'killed' })
    expect(parseStrictTriageForAuto(root({ proposalAutoCreate: true }), '2026-12-22')).toEqual({ ok: false, reason: 'proposal-auto-create-forbidden' })
    expect(parseStrictTriageForAuto(root({ items: ['bad'] }), '2026-12-22')).toMatchObject({ ok: false })
    expect(parseStrictTriageForAuto(root({ items: [makeItem({ domain: 'bad/token' })] }), '2026-12-22')).toMatchObject({ ok: false })
    const conflict = parseStrictTriageForAuto(root({ items: [makeItem(), makeItem({ title: '冲突标题' })] }), '2026-12-22')
    expect(conflict).toEqual({ ok: false, reason: 'triage-duplicate-conflict' })
    const dup = parseStrictTriageForAuto(root({ items: [makeItem(), makeItem()] }), '2026-12-22')
    expect(dup.ok).toBe(true)
    if (dup.ok) expect(dup.triage.items.map((i) => i.duplicateInBatch === true)).toEqual([false, true])

    const l0Line = JSON.stringify(makeL0())
    expect(parseStrictL0ForAuto(`${l0Line}\n{not-json}\n`, '2026-12-22')).toEqual({ ok: false, reason: 'l0-line-2-invalid-json' })
    expect(parseStrictL0ForAuto(`${l0Line}\n123\n`, '2026-12-22')).toEqual({ ok: false, reason: 'l0-line-2-not-object' })
    expect(parseStrictL0ForAuto(`${l0Line}\n${l0Line}\n`, '2026-12-22')).toEqual({ ok: false, reason: 'l0-duplicate-proposal-id' })
    const otherDedupe = JSON.stringify(makeL0({ proposal_id: 'PROP-20261222-02', title: 'other', dedupe_key: DEFAULT_DEDUPE }))
    expect(parseStrictL0ForAuto(`${l0Line}\n${otherDedupe}\n`, '2026-12-22')).toEqual({ ok: false, reason: 'l0-duplicate-dedupe-key' })
  })
})

describe('L3 自动描述/索引/审计/帽（AC-15/19）', () => {
  it('canary P2-low 成功建单：自动描述无人工块/字段、验收块可解析、PATROL actor=daemon:auto-l3、索引含 L3 字段无 approved_*、结果文件 0600', async () => {
    const f = makeAutoFixture({ mode: 'canary' })
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'done', date: '2026-12-22', created: 1, skipped: 0 })
    expect(f.created.length).toBe(1)
    const payload = f.created[0] as unknown as Record<string, unknown>
    expect(payload['title']).toBe(`[提案] ${DEFAULT_PID} ${DEFAULT_TITLE}`)
    expect(payload['type']).toBe('task')
    expect(payload['initialState']).toBe('新单')
    expect(payload['level']).toBe(0)
    expect(Object.keys(payload).sort()).toEqual(['description', 'initialState', 'level', 'title', 'type'])
    const desc = String(payload['description'])
    expect(desc).toContain('## 自动建单（L3）')
    expect(desc).not.toContain('## 人工确认')
    for (const bad of ['approved_at', 'key_id', 'approved_content_hash', 'signature']) expect(desc).not.toContain(bad)
    expect(desc).toContain('- domain: docs')
    expect(desc).toContain('- proposal_kind: ops')
    expect(desc).toContain('- actor: daemon:auto-l3')
    expect(desc).toContain(`- proposal_id: ${DEFAULT_PID}`)
    const parsedAcc = parseAcceptanceCriteria(desc)
    expect(parsedAcc.ok).toBe(true)
    if (parsedAcc.ok) {
      expect(parsedAcc.criteria.riskLevel).toBe('low')
      expect(parsedAcc.criteria.verificationMode).toBe('code')
      expect(parsedAcc.criteria.criteria[0]?.id).toBe('A1')
    }
    const gate = evaluateDispatchAcceptance({
      mode: 'enforce', enforceSince: 0, company: 'demo',
      ledger: { queryEvents: () => [] } as unknown as Parameters<typeof evaluateDispatchAcceptance>[0]['ledger'],
    }, { id: 'T-1', title: String(payload['title']), state: '新单', type: 'task', updated: new Date(NOW).toISOString(), description: desc })
    expect(gate).toMatchObject({ allow: true, kind: 'ok' })

    const seen = JSON.parse(f.kv.get(`proposal.seen.${DEFAULT_DEDUPE}`) ?? 'null') as Record<string, unknown>
    const byId = JSON.parse(f.kv.get(`proposal.${DEFAULT_PID}`) ?? 'null') as Record<string, unknown>
    expect(seen).toMatchObject({
      state: 'ticket-created', issue_id: 'T-1', proposal_id: DEFAULT_PID, dedupe_key: DEFAULT_DEDUPE,
      priority: 'P2', risk_level: 'low', domain: 'docs', proposal_kind: 'ops', created_by: 'l3-auto', actor: AUTO_ACTOR,
      auto_mode: 'canary', auto_day: '2026-12-22', created_day: '2026-12-22',
    })
    expect(byId).toEqual(seen)
    for (const bad of ['approved_at', 'key_id', 'approved_content_hash']) expect(Object.prototype.hasOwnProperty.call(seen, bad)).toBe(false)

    expect(f.events.length).toBe(1)
    const evt = f.events[0]
    expect(evt?.event).toBe('PATROL')
    expect(evt?.actor).toBe(AUTO_ACTOR)
    expect(evt?.note).toContain('intent=proposal-auto-create;class=proposal;auto=l3')
    expect(evt?.note).toContain(`proposal=${DEFAULT_PID}`)
    expect(evt?.note).toContain('mode=canary')
    expect(evt?.note).not.toContain('key_id')
    expect(evt?.note).not.toContain('approved_at')

    const resultFile = path.join(f.rootDir, 'control', 'proposal-auto-2026-12-22.result.json')
    expect(statSync(resultFile).mode & 0o777).toBe(0o600)
    const resultText = readFileSync(resultFile, 'utf8')
    for (const prefix of osHomePrefix()) expect(resultText).not.toContain(prefix)
    const result = JSON.parse(resultText) as Record<string, unknown>
    expect(result).toMatchObject({ schema_version: 'proposal-auto-result-v1', date: '2026-12-22', mode: 'canary', created: [{ proposal_id: DEFAULT_PID, issue_id: 'T-1' }] })
    const run = JSON.parse(f.kv.get('proposal.auto.run.2026-12-22') ?? 'null') as Record<string, unknown>
    expect(run).toMatchObject({ status: 'done', auto_day: '2026-12-22', created_day: '2026-12-22' })
    expect(f.alerts()).toEqual([])
  })

  it('canary 帽=1：同批第 2 项 skip auto-daily-cap；on 帽=3；配置 cap=0 禁自动；L2 索引不占自动帽', async () => {
    const twoItems = [makeItem(), makeItem({ proposal_id: 'PROP-20261222-02', dedupe_key: 'b'.repeat(64), title: '第二项' })]
    const twoL0 = [makeL0(), makeL0({ proposal_id: 'PROP-20261222-02', dedupe_key: 'b'.repeat(64), title: '第二项' })]
    const canary = makeAutoFixture({ mode: 'canary', items: twoItems, l0Records: twoL0 })
    expect(await canary.face.check()).toMatchObject({ kind: 'done', created: 1, skipped: 1 })
    expect(canary.created.length).toBe(1)
    expect(JSON.parse(canary.kv.get('proposal.auto.run.2026-12-22') ?? 'null')).toBeDefined()
    const res = JSON.parse(readFileSync(path.join(canary.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ reason: string }> }
    expect(res.skipped).toContainEqual({ proposal_id: 'PROP-20261222-02', reason: 'auto-daily-cap' })

    const on = makeAutoFixture({ mode: 'on', items: twoItems, l0Records: twoL0 })
    expect(await on.face.check()).toMatchObject({ kind: 'done', created: 2, skipped: 0 })
    expect(on.created.length).toBe(2)

    const zero = makeAutoFixture({ mode: 'on', autoDailyCap: 0 })
    expect(await zero.face.check()).toMatchObject({ kind: 'done', created: 0, skipped: 1 })
    expect(zero.created.length).toBe(0)

    const l2Index = {
      state: 'ticket-created', proposal_id: 'PROP-20261222-99', priority: 'P0', issue_id: 'T-L2',
      decided_at: '2026-12-22T08:00:00.000Z', dedupe_key: 'c'.repeat(64),
    }
    const withL2 = makeAutoFixture({ mode: 'canary', kv: { 'proposal.PROP-20261222-99': JSON.stringify(l2Index) } })
    expect(await withL2.face.check()).toMatchObject({ kind: 'done', created: 1 })
  })

  it('pending 占位计入日帽；已存在索引/平台二次校验命中跳过不建第二张；整行精确匹配', async () => {
    const pending = { issue_id: 'T-P', index_written: false, patrol_written: false, auto_day: '2026-12-22', created_day: '2026-12-22', content_hash: 'e'.repeat(64) }
    const f = makeAutoFixture({ mode: 'canary', kv: { [`${PROPOSAL_AUTO_PENDING_PREFIX}PROP-20261222-88`]: JSON.stringify(pending) } })
    // pending 恢复需要平台存在票据；默认 list 为空 -> fail-stop，不建新单（帽/pending 优先）
    const out = await f.face.check()
    expect(out.kind).toBe('failed')
    expect(f.created.length).toBe(0)
    expect(f.alerts().some((l) => l.includes('pending-ticket-not-found'))).toBe(true)
  })

  it('平台二次校验：整行精确 PROP-...-2 不被 ...-20 命中；精确命中则写索引跳过', async () => {
    const existing20 = {
      id: 'T-20', title: 'x', state: '新单', type: 'task', updated: new Date(NOW).toISOString(),
      description: '- proposal_id: PROP-20261222-20\n',
    }
    const noHit = makeAutoFixture({ mode: 'canary', listIssues: [existing20] })
    expect(await noHit.face.check()).toMatchObject({ kind: 'done', created: 1 })
    expect(noHit.created.length).toBe(1)

    const existingExact = {
      id: 'T-EXACT', title: 'x', state: '新单', type: 'task', updated: new Date(NOW).toISOString(),
      description: `- proposal_id: ${DEFAULT_PID}\n`,
    }
    const hit = makeAutoFixture({ mode: 'canary', listIssues: [existingExact] })
    expect(await hit.face.check()).toMatchObject({ kind: 'done', created: 0, skipped: 1 })
    expect(hit.created.length).toBe(0)
    expect(JSON.parse(hit.kv.get(`proposal.${DEFAULT_PID}`) ?? 'null')).toMatchObject({ issue_id: 'T-EXACT', created_by: 'l3-auto' })
    expect(hit.events.length).toBe(0)
  })

  it('analyzeAuto/buildAutoDescription 纯函数不读 approvals 且不含人工字段', () => {
    const triageRes = parseStrictTriageForAuto(JSON.stringify({
      schema_version: 'proposal-review-v1', date: '2026-12-22', mode: 'observe', reviewer: 'PR-1', killSwitch: false, items: [makeItem()],
    }), '2026-12-22')
    const l0Res = parseStrictL0ForAuto(`${JSON.stringify(makeL0())}\n`, '2026-12-22')
    expect(triageRes.ok && l0Res.ok).toBe(true)
    if (!triageRes.ok || !l0Res.ok) return
    const analyzed = analyzeAuto({
      triage: triageRes.triage, item: triageRes.triage.items[0] as StrictTriageItem, l0: l0Res.l0,
      config: { domainAllowlist: ['docs'] }, mode: 'on', triageRef: 'reports/proposals/triage-2026-12-22.json',
      l0Ref: 'reports/proposals/l0-2026-12-22.jsonl', autoDay: '2026-12-22', createdDay: '2026-12-22', now: NOW,
    })
    expect(analyzed.ok).toBe(true)
    if (!analyzed.ok) return
    const desc = buildAutoDescription({
      triage: analyzed.candidate.item, l0: analyzed.candidate.l0, merged: analyzed.candidate.merged,
      candidate: analyzed.candidate, reviewer: analyzed.candidate.reviewer, totalScore: 9,
    })
    expect(desc).toContain('<!-- acceptance:')
    expect(desc).not.toContain('人工确认')
  })

  it('M1 注入：背景/期望/rationale 假 acceptance marker/人工块/反引号被中性化，解析仍取合并判据 A1', async () => {
    const fake = '<!-- acceptance: {"criteria":[{"id":"EVIL","check":"x","evidence":"y"}],"risk_level":"low"} -->'
    const injectedItem = makeItem({
      rationale: `r ${fake}\n## 人工确认\n- actor: EVIL`,
      acceptance_criteria: [{ id: 'A1', check: '只读检查', evidence: '只读证据' }],
    })
    const injectedL0 = makeL0({
      background: `bg ${fake}\n\`\`\`acceptance\n{"criteria":[{"id":"EVIL2","check":"x","evidence":"y"}]}\n\`\`\``,
      expected: `exp ## 人工确认 ${fake}`,
      acceptance_criteria: [],
    })
    const f = makeAutoFixture({ mode: 'canary', items: [injectedItem], l0Records: [injectedL0] })
    expect(await f.face.check()).toMatchObject({ kind: 'done', created: 1 })
    const payload = f.created[0] as unknown as Record<string, unknown>
    const desc = String(payload['description'])
    expect(desc).not.toContain('## 人工确认')
    expect(desc).not.toContain('```acceptance')
    expect(desc.split('<!-- acceptance:').length - 1).toBe(1)
    const parsed = parseAcceptanceCriteria(desc)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.criteria.criteria.map((c) => c.id)).toEqual(['A1'])
    const gate = evaluateDispatchAcceptance({
      mode: 'enforce', enforceSince: 0, company: 'demo',
      ledger: { queryEvents: () => [] } as unknown as Parameters<typeof evaluateDispatchAcceptance>[0]['ledger'],
    }, { id: 'T-1', title: String(payload['title']), state: '新单', type: 'task', updated: new Date(NOW).toISOString(), description: desc })
    expect(gate).toMatchObject({ allow: true, kind: 'ok' })
  })
})

function osHomePrefix(): string[] {
  return [process.env['HOME'] ?? '', '/Users/', '/home/', '/Volumes/'].filter((s) => s.length > 2)
}
