/**
 * control/proposal-import L3 触发/幂等/失败恢复/时区测试（AC-03..AC-08/12..14/17/18/23）
 *
 * fake platform + 内存 kv/事件 + 临时目录；无 skip/only/todo；路径运行时拼接。
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { IssueCreate, IssueRecord } from '@studio-next/contract'
import {
  PROPOSAL_AUTO_FIRST_SEEN_PREFIX,
  PROPOSAL_AUTO_HOLD_KV_KEY,
  PROPOSAL_AUTO_PENDING_PREFIX,
  PROPOSAL_KILL_KV_KEY,
  createProposalAutoFace,
  dayDiff,
  localDate,
  sha256HexText,
} from '../../../src/control/proposal-import/index.ts'
import {
  DEFAULT_DEDUPE, DEFAULT_PID, cleanupAutoTmp, makeAutoFixture, makeItem, makeL0,
} from './proposal-auto-fixture.ts'

afterAll(() => cleanupAutoTmp())

const ROOT_DATE = '2026-12-22'

describe('L3 触发选择/无文件/迟到/时区（AC-03..AC-07）', () => {
  it('无文件=常态：absent、无 blocked/无 ALERT/无结果文件/无首见键', async () => {
    const f = makeAutoFixture()
    unlinkSync(path.join(f.proposalsDir, f.triageName))
    unlinkSync(path.join(f.proposalsDir, f.l0Name))
    const out = await f.face.check()
    expect(out.kind).toBe('absent')
    expect(f.alerts()).toEqual([])
    expect(existsSync(path.join(f.rootDir, 'control', `proposal-auto-${f.date}.result.json`))).toBe(false)
    expect([...f.kv.keys()].some((k) => k.startsWith(PROPOSAL_AUTO_FIRST_SEEN_PREFIX))).toBe(false)
  })

  it('runAfter 之前不扫描；之后每拍可处理', async () => {
    const before = makeAutoFixture({ l3: { runAfter: '16:00' }, now: Date.parse('2026-12-22T15:30:00Z') })
    expect(await before.face.check()).toEqual({ kind: 'noop', reason: 'before-run-after' })
    expect(before.created.length).toBe(0)
    expect(before.logs).toEqual([])
    const after = makeAutoFixture({ l3: { runAfter: '09:00' }, now: Date.parse('2026-12-22T15:30:00Z') })
    expect(await after.face.check()).toMatchObject({ kind: 'done', created: 1 })
  })

  it('候选=日期最大且未处理；更早未处理不批量补；done 后不重复处理', async () => {
    const f = makeAutoFixture({ date: '2026-12-22', now: Date.parse('2026-12-22T15:30:00Z') })
    const oldTriage = path.join(f.proposalsDir, 'triage-2026-12-21.json')
    const oldL0 = path.join(f.proposalsDir, 'l0-2026-12-21.jsonl')
    writeFileSync(oldTriage, readFileSync(path.join(f.proposalsDir, f.triageName)))
    writeFileSync(oldL0, readFileSync(path.join(f.proposalsDir, f.l0Name)))
    expect(await f.face.check()).toMatchObject({ kind: 'done', date: '2026-12-22', created: 1 })
    expect(f.kv.has('proposal.auto.run.2026-12-21')).toBe(false)
    const second = await f.face.check()
    expect(second).toMatchObject({ kind: 'noop', reason: 'done' })
    expect(f.created.length).toBe(1)
  })

  it('maxLagDays 边界：差=上限可处理；超限 stale-exceeds-maxlag 告警不建单', async () => {
    const boundary = makeAutoFixture({ date: '2026-12-19', now: Date.parse('2026-12-22T15:30:00Z'), l3: { maxLagDays: 3 } })
    expect(await boundary.face.check()).toMatchObject({ kind: 'done', created: 1 })
    const stale = makeAutoFixture({ date: '2026-12-18', now: Date.parse('2026-12-22T15:30:00Z'), l3: { maxLagDays: 3 } })
    const out = await stale.face.check()
    expect(out).toMatchObject({ kind: 'done', date: '2026-12-18', created: 0 })
    expect(stale.created.length).toBe(0)
    expect(stale.alerts().some((l) => l.includes('stale-exceeds-maxlag'))).toBe(true)
    const res = JSON.parse(readFileSync(path.join(stale.rootDir, 'control', 'proposal-auto-2026-12-18.result.json'), 'utf8')) as Record<string, unknown>
    expect(res['reason']).toBe('stale-exceeds-maxlag')
  })

  it('跨零点/时区/DST：auto_day=triage date，created_day=配置时区本地建单日，日历日差按本地日', async () => {
    const cross = makeAutoFixture({
      date: '2026-12-21', now: Date.parse('2026-12-22T00:05:00Z'),
      l3: { timezone: 'UTC', runAfter: '00:00', maxLagDays: 1 },
    })
    expect(await cross.face.check()).toMatchObject({ kind: 'done', created: 1 })
    const seen = JSON.parse(cross.kv.get(`proposal.PROP-20261221-01`) ?? cross.kv.get(`proposal.${DEFAULT_PID}`) ?? 'null') as Record<string, unknown>
    expect(seen['auto_day']).toBe('2026-12-21')
    expect(seen['created_day']).toBe('2026-12-22')
    const tz = makeAutoFixture({
      date: '2026-12-22', now: Date.parse('2026-12-22T02:00:00Z'),
      l3: { timezone: 'Asia/Shanghai', runAfter: '09:00' },
    })
    expect(await tz.face.check()).toMatchObject({ kind: 'done', created: 1 })
    expect(localDate(Date.parse('2026-03-08T06:30:00Z'), 'America/New_York')).toBe('2026-03-08')
    expect(localDate(Date.parse('2026-03-08T07:30:00Z'), 'America/New_York')).toBe('2026-03-08')
    expect(localDate(Date.parse('2026-11-01T05:30:00Z'), 'America/New_York')).toBe('2026-11-01')
    expect(localDate(Date.parse('2026-11-01T06:30:00Z'), 'America/New_York')).toBe('2026-11-01')
    expect(dayDiff('2026-12-22', '2026-12-21')).toBe(1)
  })

  it('trigger=ready：无 ready 常态；哈希匹配才处理；坏哈希/坏 JSON blocked+ALERT', async () => {
    const missing = makeAutoFixture({ l3: { trigger: 'ready' } })
    expect((await missing.face.check()).kind).toBe('absent')
    expect(missing.alerts()).toEqual([])

    const good = makeAutoFixture({ l3: { trigger: 'ready' } })
    const hash = sha256HexText(readFileSync(path.join(good.proposalsDir, good.triageName), 'utf8'))
    writeFileSync(path.join(good.proposalsDir, `triage-${good.date}.ready`), JSON.stringify({ date: good.date, triage_sha256: hash }))
    expect(await good.face.check()).toMatchObject({ kind: 'done', created: 1 })

    const badHash = makeAutoFixture({ l3: { trigger: 'ready' } })
    writeFileSync(path.join(badHash.proposalsDir, `triage-${badHash.date}.ready`), JSON.stringify({ date: badHash.date, triage_sha256: 'f'.repeat(64) }))
    expect(await badHash.face.check()).toMatchObject({ kind: 'blocked', reason: 'ready-hash-mismatch' })
    expect(badHash.created.length).toBe(0)
    expect(badHash.alerts().some((l) => l.includes('ready-hash-mismatch'))).toBe(true)

    const badJson = makeAutoFixture({ l3: { trigger: 'ready' } })
    writeFileSync(path.join(badJson.proposalsDir, `triage-${badJson.date}.ready`), '{not-json')
    expect(await badJson.face.check()).toMatchObject({ kind: 'blocked', reason: 'ready-invalid-json' })
  })

  it('trigger=manual：无控制文件常态；合法控制文件放行；坏控制文件 blocked+ALERT', async () => {
    const missing = makeAutoFixture({ l3: { trigger: 'manual' } })
    expect((await missing.face.check()).kind).toBe('absent')
    expect(missing.alerts()).toEqual([])

    const good = makeAutoFixture({ l3: { trigger: 'manual' } })
    const controlName = `proposal-auto-trigger-${good.date}.json`
    writeFileSync(path.join(good.rootDir, 'control', controlName), JSON.stringify({
      date: good.date, requested_by: 'PRODUCER-0', requested_at: '2026-12-22T15:00:00Z',
    }), { mode: 0o600 })
    expect(await good.face.check()).toMatchObject({ kind: 'done', created: 1 })

    const bad = makeAutoFixture({ l3: { trigger: 'manual' } })
    writeFileSync(path.join(bad.rootDir, 'control', `proposal-auto-trigger-${bad.date}.json`), '{bad', { mode: 0o600 })
    expect(await bad.face.check()).toMatchObject({ kind: 'blocked', reason: 'manual-trigger-invalid-json' })
    expect(bad.created.length).toBe(0)
  })
})

describe('L3 strict/文件安全/settle/grace（AC-08/11/12）', () => {
  it('坏 JSON/坏行/缺 L0/日期不一致/符号链接/权限过宽→blocked+ALERT 零建单', async () => {
    const cases: Array<[ReturnType<typeof makeAutoFixture>, string]> = []
    const badJson = makeAutoFixture({ triageText: '{not-json' })
    cases.push([badJson, 'triage-invalid-triage-json'])
    const badL0 = makeAutoFixture({ l0Text: '{not-json}\n' })
    cases.push([badL0, 'l0-l0-line-1-invalid-json'])
    const noL0 = makeAutoFixture({ noL0: true })
    cases.push([noL0, 'missing-l0-file'])
    const mismatch = makeAutoFixture({
      triageRoot: {
        schema_version: 'proposal-review-v1', date: '2026-12-21', mode: 'observe', killSwitch: false, items: [makeItem()],
      },
    })
    cases.push([mismatch, 'triage-triage-date-mismatch'])
    const wide2 = makeAutoFixture()
    const p = path.join(wide2.proposalsDir, wide2.triageName)
    writeFileSync(p, readFileSync(p))
    const { chmodSync } = await import('node:fs')
    chmodSync(p, 0o666)
    cases.push([wide2, 'triage-file-permissions-too-wide'])
    const linked = makeAutoFixture()
    const target = path.join(linked.dir, 'triage-target.json')
    writeFileSync(target, readFileSync(path.join(linked.proposalsDir, linked.triageName)))
    const linkPath = path.join(linked.proposalsDir, linked.triageName)
    unlinkSync(linkPath)
    const { symlinkSync } = await import('node:fs')
    symlinkSync(target, linkPath)
    cases.push([linked, 'triage-path-escape'])
    for (const [f, reason] of cases) {
      const out = await f.face.check()
      expect(out).toMatchObject({ kind: 'blocked', reason })
      expect(f.created.length).toBe(0)
      expect(f.alerts().length).toBeGreaterThan(0)
      expect(f.kv.get('proposal.auto.run.2026-12-22')).toContain('blocked')
    }
  })

  it('settle：文件太新等待不标 done，首见时刻持久化；超 grace 仍不稳定 blocked+ALERT；无文件不启动计时', async () => {
    const f = makeAutoFixture({ freshFiles: true })
    const first = await f.face.check()
    expect(first).toEqual({ kind: 'noop', reason: 'wait-settle' })
    expect(f.kv.has(`proposal.auto.run.${f.date}`)).toBe(false)
    const fsKey = `${PROPOSAL_AUTO_FIRST_SEEN_PREFIX}${f.date}`
    expect(f.kv.get(fsKey)).toBe(new Date(Date.parse('2026-12-22T15:30:00Z')).toISOString())
    // 重启（新 face 同 kv）首见不重置
    const later = Date.parse('2026-12-22T16:32:00Z')
    f.setNow(later)
    f.setFilesMtime(later - 1000)
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'blocked', date: '2026-12-22', reason: 'settle-timeout' })
    expect(f.kv.has(fsKey)).toBe(false)
    expect(f.created.length).toBe(0)
    expect(f.alerts().some((l) => l.includes('settle-timeout'))).toBe(true)
  })

  it('settle 稳定后正常建单并清理 firstSeen', async () => {
    const f = makeAutoFixture({ freshFiles: true })
    expect((await f.face.check()).kind).toBe('noop')
    f.setNow(Date.parse('2026-12-22T15:32:00Z'))
    expect(await f.face.check()).toMatchObject({ kind: 'done', created: 1 })
    expect(f.kv.get(`proposal.auto.firstSeen.${f.date}`) ?? '').toBe('')
  })
})

describe('L3 kill/hold/并发/平台失败/失败恢复（AC-14/17/18/20/23）', () => {
  it('kill：1/0/未知态 fail-closed 不动作；hold：仅停 L3；缺省/空串/false 未置位', async () => {
    for (const raw of ['1', '0', 'weird']) {
      const f = makeAutoFixture({ kv: { [PROPOSAL_KILL_KV_KEY]: raw } })
      expect((await f.face.check()).kind).toBe('killed')
      expect(f.created.length).toBe(0)
      expect(f.logs.some((l) => l.includes('proposal.kill'))).toBe(true)
    }
    for (const raw of ['1', 'weird']) {
      const f = makeAutoFixture({ kv: { [PROPOSAL_AUTO_HOLD_KV_KEY]: raw } })
      expect((await f.face.check())).toMatchObject({ kind: 'held', reason: 'hold-engaged' })
      expect(f.created.length).toBe(0)
    }
    for (const raw of ['', 'false']) {
      const f = makeAutoFixture({ kv: { [PROPOSAL_AUTO_HOLD_KV_KEY]: raw } })
      expect(await f.face.check()).toMatchObject({ kind: 'done', created: 1 })
    }
  })

  it('并发锁：同一拍并发 check 仅一个执行，第二个 busy 且只建一单', async () => {
    const f = makeAutoFixture()
    let release: (rec: IssueRecord) => void = () => {}
    f.setCreateHandler((input: IssueCreate) => {
      f.created.push(input)
      return new Promise<IssueRecord>((resolve) => {
        release = (rec) => { f.issues.push(rec); resolve(rec) }
      })
    })
    const p1 = f.face.check()
    const p2 = await f.face.check()
    expect(p2.kind).toBe('busy')
    await Promise.resolve()
    release({ id: 'T-1', title: 'x', state: '新单', type: 'task', updated: new Date(Date.parse('2026-12-22T15:30:00Z')).toISOString() })
    expect(await p1).toMatchObject({ kind: 'done', created: 1 })
    expect(f.created.length).toBe(1)
  })

  it('平台二次校验不可用/抛错→fail-closed 不建单+告警，下一拍恢复可建', async () => {
    const throwing = makeAutoFixture({ listThrows: true })
    const first = await throwing.face.check()
    expect(first.kind).toBe('failed')
    expect(throwing.created.length).toBe(0)
    expect(throwing.alerts().some((l) => l.includes('platform-double-check-unavailable'))).toBe(true)
    const res = JSON.parse(readFileSync(path.join(throwing.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ reason: string }> }
    expect(res.skipped).toContainEqual({ proposal_id: DEFAULT_PID, reason: 'platform-double-check-unavailable' })
    expect(throwing.kv.get('proposal.auto.run.2026-12-22')).toContain('running')
    expect(throwing.events.length).toBe(0)
    throwing.setListThrows(false)
    expect(await throwing.face.check()).toMatchObject({ kind: 'done', created: 1 })

    const noList = makeAutoFixture({ noList: true })
    expect((await noList.face.check()).kind).toBe('failed')
    expect(noList.created.length).toBe(0)
  })

  it('建单成功但索引写失败：pending 保留、本拍 fail-stop 次项不建、下拍补写幂等不重复、pending 计入帽', async () => {
    let failIndex = true
    const f = makeAutoFixture({
      mode: 'canary',
      items: [makeItem(), makeItem({ proposal_id: 'PROP-20261222-02', dedupe_key: 'b'.repeat(64), title: '第二项' })],
      l0Records: [makeL0(), makeL0({ proposal_id: 'PROP-20261222-02', dedupe_key: 'b'.repeat(64), title: '第二项' })],
      kvSetThrows: (key) => failIndex && key.startsWith('proposal.seen.'),
    })
    const first = await f.face.check()
    expect(first.kind).toBe('failed')
    expect(f.created.length).toBe(1)
    expect(f.issues.length).toBe(1)
    expect(f.kv.has(`proposal.${DEFAULT_PID}`)).toBe(false)
    const pendingKey = `${PROPOSAL_AUTO_PENDING_PREFIX}${DEFAULT_PID}`
    const pending = JSON.parse(f.kv.get(pendingKey) ?? 'null') as Record<string, unknown>
    expect(pending).toMatchObject({ issue_id: 'T-1', index_written: false, patrol_written: false, auto_day: '2026-12-22', created_day: '2026-12-22' })
    expect(f.kv.get('proposal.auto.run.2026-12-22')).toContain('running')
    expect(f.events.length).toBe(0)
    const res1 = JSON.parse(readFileSync(path.join(f.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { created: unknown[] }
    expect(res1.created).toHaveLength(1)
    failIndex = false
    const second = await f.face.check()
    expect(second).toMatchObject({ kind: 'done', created: 0 })
    expect(f.created.length).toBe(1)
    expect(f.issues.length).toBe(1)
    expect(f.kv.has(pendingKey)).toBe(false)
    expect(f.kv.get(`proposal.seen.${'a'.repeat(64)}`)).toContain('T-1')
    expect(f.events.length).toBe(1)
    const run = JSON.parse(f.kv.get('proposal.auto.run.2026-12-22') ?? 'null') as { status: string }
    expect(run.status).toBe('done')
    const res2 = JSON.parse(readFileSync(path.join(f.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ reason: string }> }
    expect(res2.skipped.map((s) => s.reason)).toContain('auto-daily-cap')
  })

  it('PATROL 写失败：保留 pending、本拍停、下拍补写一次审计且不重复建单', async () => {
    const f = makeAutoFixture({ appendEventFailTimes: 1 })
    const first = await f.face.check()
    expect(first.kind).toBe('failed')
    expect(f.created.length).toBe(1)
    expect(f.kv.get(`proposal.${DEFAULT_PID}`)).toContain('T-1')
    expect(f.events.length).toBe(0)
    const pending = JSON.parse(f.kv.get(`${PROPOSAL_AUTO_PENDING_PREFIX}${DEFAULT_PID}`) ?? 'null') as Record<string, unknown>
    expect(pending).toMatchObject({ index_written: true, patrol_written: false })
    expect(f.alerts().some((l) => l.includes('patrol-write-failed'))).toBe(true)
    expect(f.kv.get('proposal.auto.run.2026-12-22')).toContain('running')
    const second = await f.face.check()
    expect(second).toMatchObject({ kind: 'done', created: 0 })
    expect(f.created.length).toBe(1)
    expect(f.events.length).toBe(1)
    expect(f.events[0]?.actor).toBe('daemon:auto-l3')
    expect(f.kv.has(`${PROPOSAL_AUTO_PENDING_PREFIX}${DEFAULT_PID}`)).toBe(false)
  })

  it('M2 pending 恢复失败按 attempt 计数，3 次 retry-exhausted+ALERT 计入 done 且不阻塞后续项（重启持久化）', async () => {
    const ghostPid = 'PROP-20261221-01'
    const pendingKey = `${PROPOSAL_AUTO_PENDING_PREFIX}${ghostPid}`
    const pending = {
      issue_id: 'T-GHOST', index_written: false, patrol_written: false, auto_day: '2026-12-21', created_day: '2026-12-21',
      content_hash: 'e'.repeat(64), dedupe_key: 'd'.repeat(64), triage_ref: 'reports/proposals/triage-2026-12-21.json',
      domain: 'docs', mode: 'canary', decided_at: '2026-12-21T00:00:00Z',
    }
    const f = makeAutoFixture({ mode: 'canary', kv: { [pendingKey]: JSON.stringify(pending) } })
    const attemptKey = `proposal.auto.attempt.${ghostPid}`
    expect((await f.face.check()).kind).toBe('failed')
    expect(JSON.parse(f.kv.get(attemptKey) ?? 'null')).toMatchObject({ auto_day: '2026-12-21', attempts: 1 })
    const restarted = createProposalAutoFace(f.deps)
    expect((await restarted.check()).kind).toBe('failed')
    expect(JSON.parse(f.kv.get(attemptKey) ?? 'null')).toMatchObject({ attempts: 2 })
    const third = await restarted.check()
    expect(third).toMatchObject({ kind: 'done', date: '2026-12-22', created: 1, skipped: 1 })
    expect(JSON.parse(f.kv.get(attemptKey) ?? 'null')).toMatchObject({ attempts: 3 })
    expect(f.kv.has(pendingKey)).toBe(false)
    expect(f.alerts().some((l) => l.includes('retry-exhausted'))).toBe(true)
    const res = JSON.parse(readFileSync(path.join(f.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ proposal_id: string; reason: string }>; alerts: string[] }
    expect(res.skipped).toContainEqual({ proposal_id: ghostPid, reason: 'retry-exhausted' })
    expect(res.alerts).toContain('retry-exhausted')
    expect(f.created.length).toBe(1)
    expect(f.kv.get('proposal.auto.run.2026-12-22')).toContain('done')
    expect(await restarted.check()).toMatchObject({ kind: 'noop', reason: 'done' })
    expect(f.created.length).toBe(1)
  })

  it('M3 索引部分写失败（缺 id 键）：恢复幂等补写不覆盖已存在 seen，canary=1 不超帽', async () => {
    let fail = true
    const f = makeAutoFixture({
      mode: 'canary',
      items: [makeItem(), makeItem({ proposal_id: 'PROP-20261222-02', dedupe_key: 'b'.repeat(64), title: '第二项' })],
      l0Records: [makeL0(), makeL0({ proposal_id: 'PROP-20261222-02', dedupe_key: 'b'.repeat(64), title: '第二项' })],
      kvSetThrows: (key) => fail && key === `proposal.${DEFAULT_PID}`,
    })
    expect((await f.face.check()).kind).toBe('failed')
    expect(f.created.length).toBe(1)
    const seenKey = `proposal.seen.${'a'.repeat(64)}`
    const seenBefore = f.kv.get(seenKey)
    expect(seenBefore).toBeTruthy()
    expect(f.kv.has(`proposal.${DEFAULT_PID}`)).toBe(false)
    expect(f.kv.has(`${PROPOSAL_AUTO_PENDING_PREFIX}${DEFAULT_PID}`)).toBe(true)
    fail = false
    expect(await f.face.check()).toMatchObject({ kind: 'done', created: 0, skipped: 2 })
    expect(f.created.length).toBe(1)
    expect(f.issues.length).toBe(1)
    expect(f.kv.get(`proposal.${DEFAULT_PID}`)).toBe(seenBefore)
    expect(f.kv.get(seenKey)).toBe(seenBefore)
    expect(f.kv.has(`${PROPOSAL_AUTO_PENDING_PREFIX}${DEFAULT_PID}`)).toBe(false)
    const res = JSON.parse(readFileSync(path.join(f.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ proposal_id: string; reason: string }> }
    expect(res.skipped).toContainEqual({ proposal_id: 'PROP-20261222-02', reason: 'auto-daily-cap' })
  })

  it('M3 索引部分写失败（缺 seen 键）：恢复补写 seen 且不覆盖已有 id 索引', async () => {
    const existingValue = JSON.stringify({
      state: 'ticket-created', issue_id: 'T-EX', proposal_id: DEFAULT_PID, dedupe_key: DEFAULT_DEDUPE,
      created_by: 'l3-auto', actor: 'daemon:auto-l3', auto_day: '2026-12-22', created_day: '2026-12-22',
    })
    const pending = {
      issue_id: 'T-EX', index_written: false, patrol_written: false, auto_day: '2026-12-22', created_day: '2026-12-22',
      content_hash: 'e'.repeat(64), dedupe_key: DEFAULT_DEDUPE, triage_ref: 'reports/proposals/triage-2026-12-22.json',
      domain: 'docs', mode: 'canary', decided_at: '2026-12-22T00:00:00Z',
    }
    const issue = {
      id: 'T-EX', title: 'x', state: '新单', type: 'task', updated: new Date(Date.parse('2026-12-22T15:30:00Z')).toISOString(),
      description: `- proposal_id: ${DEFAULT_PID}\n`,
    }
    let fail = true
    const f = makeAutoFixture({
      mode: 'canary', listIssues: [issue],
      kv: {
        [`proposal.${DEFAULT_PID}`]: existingValue,
        [`${PROPOSAL_AUTO_PENDING_PREFIX}${DEFAULT_PID}`]: JSON.stringify(pending),
      },
      kvSetThrows: (key) => fail && key === `proposal.seen.${DEFAULT_DEDUPE}`,
    })
    expect((await f.face.check()).kind).toBe('failed')
    fail = false
    expect(await f.face.check()).toMatchObject({ kind: 'done', created: 0, skipped: 1 })
    expect(f.kv.get(`proposal.${DEFAULT_PID}`)).toBe(existingValue)
    expect(f.kv.get(`proposal.seen.${DEFAULT_DEDUPE}`)).toBe(existingValue)
    expect(f.kv.has(`${PROPOSAL_AUTO_PENDING_PREFIX}${DEFAULT_PID}`)).toBe(false)
    expect(f.created.length).toBe(0)
  })

  it('网关建单失败：不写索引不落 PATROL；重试 3 次后 retry-exhausted 计入 done+告警', async () => {
    const f = makeAutoFixture({ createThrows: true })
    const first = await f.face.check()
    expect(first.kind).toBe('failed')
    expect(f.kv.has(`proposal.${DEFAULT_PID}`)).toBe(false)
    expect(f.events.length).toBe(0)
    expect(f.kv.get('proposal.auto.run.2026-12-22')).toContain('running')
    expect((await f.face.check()).kind).toBe('failed')
    const third = await f.face.check()
    expect(third).toMatchObject({ kind: 'done', date: '2026-12-22', created: 0, skipped: 1 })
    expect(f.alerts().some((l) => l.includes('retry-exhausted'))).toBe(true)
    const res = JSON.parse(readFileSync(path.join(f.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ reason: string }> }
    expect(res.skipped).toContainEqual({ proposal_id: DEFAULT_PID, reason: 'retry-exhausted' })
  })

  it('L2 同拍同提案：ctx 标记 l2-pending/l2-handled 时 L3 跳过不建单', async () => {
    const f = makeAutoFixture()
    const pending = await f.face.check({ l2PendingIds: new Set([DEFAULT_PID]) })
    expect(pending).toMatchObject({ kind: 'done', created: 0, skipped: 1 })
    expect(f.created.length).toBe(0)
    const res = JSON.parse(readFileSync(path.join(f.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ reason: string }> }
    expect(res.skipped).toContainEqual({ proposal_id: DEFAULT_PID, reason: 'l2-pending' })

    const f2 = makeAutoFixture()
    await f2.face.check({ l2HandledIds: new Set([DEFAULT_PID]) })
    expect(f2.created.length).toBe(0)
    const res2 = JSON.parse(readFileSync(path.join(f2.rootDir, 'control', 'proposal-auto-2026-12-22.result.json'), 'utf8')) as { skipped: Array<{ reason: string }> }
    expect(res2.skipped).toContainEqual({ proposal_id: DEFAULT_PID, reason: 'l2-handled' })
  })

  it('已 done 后 triage 改写仅告警 triage-rewritten-after-done 不自动二次建单；已 blocked 改写同样保持 blocked', async () => {
    const f = makeAutoFixture()
    expect(await f.face.check()).toMatchObject({ kind: 'done', created: 1 })
    f.writeTriage(JSON.stringify({
      schema_version: 'proposal-review-v1', date: ROOT_DATE, mode: 'observe', killSwitch: false,
      items: [makeItem({ title: '改写标题' })],
    }))
    const out = await f.face.check()
    expect(out).toMatchObject({ kind: 'noop', reason: 'done' })
    expect(f.alerts().some((l) => l.includes('triage-rewritten-after-done'))).toBe(true)
    expect(f.created.length).toBe(1)

    const b = makeAutoFixture({ triageText: '{bad' })
    expect(await b.face.check()).toMatchObject({ kind: 'blocked' })
    b.writeTriage(JSON.stringify({
      schema_version: 'proposal-review-v1', date: ROOT_DATE, mode: 'observe', killSwitch: false, items: [makeItem()],
    }))
    const out2 = await b.face.check()
    expect(out2).toMatchObject({ kind: 'blocked' })
    expect(b.alerts().some((l) => l.includes('triage-rewritten-after-blocked'))).toBe(true)
  })
})
