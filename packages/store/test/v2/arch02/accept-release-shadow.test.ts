/**
 * test/v2/arch02/accept-release-shadow —— ARCH-02 S6 改案：draft 形状 + daemon_kv 影子读写/回放/清理 + 预检报告 + 旧 binary 探针
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md（R1=甲 / R2 先 shadow / Spike S6 改案）
 *   - 目标 2/3/4/5：不写 records 表、schema_version 保持 17、四态分离、幂等回放/清理、缺失链/批量预检计数可核、
 *     旧 binary 探针（含 strict-74）100% 兼容、变异对照（不写 kv / 损坏键段数判断被删或改值，必转红）。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DRAFT_ACCEPT_RELEASE_RECORD_TYPE,
  DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION,
  LATEST_VERSION,
  SHADOW_ACCEPT_RELEASE_RECORD_PREFIX,
  SHADOW_ACCEPT_RELEASE_REPORT_KEY,
  WRITER_FENCE_KV_KEY,
  buildShadowPreflightReport,
  createAcceptReleaseShadowKvStore,
  createHistFace,
  openLedger,
  openLedgerWriter,
  sha256DigestOf,
  validateDraftAcceptReleaseShadow,
  type DraftAcceptReleaseShadow,
  type ShadowKvLedgerLike,
  type ShadowListFilter,
} from '../../../src/index.ts'
import { T0, iso, ulid } from '../hist-fixtures.ts'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '../../../../..')
const PROBE_SCRIPT = path.join(REPO_ROOT, 'scripts/verify/arch02-s6-probe.mjs')
const OPS_SCRIPT = path.join(REPO_ROOT, 'scripts/verify/arch02-s6-shadow-ops.mjs')

const tempDirs: string[] = []
function makeTempDb(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'arch02-s6-shadow-'))
  tempDirs.push(dir)
  return path.join(dir, name)
}

/** 跑运维脚本 arch02-s6-shadow-ops.mjs：exit 0 → 解析 stdout JSON；非 0 → json=undefined（只带 status）。 */
function ops(...args: string[]) {
  const res = spawnSync(process.execPath, [OPS_SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 })
  return { status: res.status, json: res.status === 0 ? (JSON.parse(res.stdout) as Record<string, any>) : undefined }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const DIGEST_A = sha256DigestOf('source-a')
const DIGEST_B = sha256DigestOf('brief-a')
const DIGEST_G = sha256DigestOf('gate-cfg-a')
const DIGEST_E = sha256DigestOf('report-a')

function makeShadowRecord(overrides: Partial<DraftAcceptReleaseShadow> = {}): DraftAcceptReleaseShadow {
  return {
    draftRecordType: DRAFT_ACCEPT_RELEASE_RECORD_TYPE,
    draftSchemaVersion: DRAFT_ACCEPT_RELEASE_SCHEMA_VERSION,
    recordId: 'shd-rel-1',
    company: 'studio-dev',
    ticket: 'T-SHD-1',
    stage: 'RELEASED',
    migrationMode: 'shadow',
    dispatch: { dispatchId: 'disp-1', dispatchedAt: T0 + 100 },
    attempt: { attemptId: 'T-SHD-1:att1', attemptNumber: 1, deliverer: 'ENG-1', workRecordId: 'wr-1' },
    revision: { revisionId: 'rev-1', sourceDigest: DIGEST_A, commitSha: 'abc1234', briefDigest: DIGEST_B },
    gateRun: {
      gateRunId: 'gate-1',
      gateConfigDigest: DIGEST_G,
      exitCode: 0,
      reportExists: true,
      reportPath: 'REPORT.md',
      evidenceIds: [{ evidenceId: 'evd-1', relPath: 'REPORT.md', sha256: DIGEST_E, bytes: 128 }],
    },
    acceptance: {
      acceptanceId: 'acc-1',
      status: 'pass',
      judgedBy: 'QA-1',
      eventId: 'evt-acc-1',
      evidenceRefs: ['evd-1'],
      decidedAt: T0 + 200,
      boundAttemptId: 'T-SHD-1:att1',
      boundGateRunId: 'gate-1',
      boundRevisionId: 'rev-1',
      boundSourceDigest: DIGEST_A,
    },
    release: {
      releaseId: 'rel-1',
      targetBranch: 'dev',
      mergeSha: 'abc1234',
      pushOk: true,
      pushNote: 'pushed',
      releasedAt: T0 + 300,
    },
    chainGaps: [],
    recordedAt: T0 + 300,
    producer: { decidedBy: 'QA-1', writtenBy: 'daemon' },
    ...overrides,
  }
}

function makeValidRecWork09(recordId: string, company: string) {
  return {
    recordId,
    recordType: 'REC-WORK-09',
    schemaRef: { schemaId: 'studio-next.records.work', schemaVersion: '1.0.0' },
    specVersion: '2.0.0',
    companyRef: company,
    producedAt: iso(T0 + 1_000),
    producer: { decidedBy: 'QA-1', writtenBy: 'daemon' },
    basisRefs: [],
    effectiveState: 'effective',
    effectiveTime: { from: iso(T0 + 1_000) },
    payload: {
      work_ref: { refType: 'REC-WORK-01', refId: 'w-1', refVersion: '1.0.0' },
      criteria_revision: 'v1',
      verdict: 'accepted',
      reworkable: false,
      scope_judged: { judged: ['all'], not_judged: [] },
      judged_by: 'QA-1',
      independence_verified_by: {
        verified_by: 'LEAD-QA',
        control_basis_ref: { refType: 'REC-LIFE-05', refId: 'life-5', refVersion: '1.0.0' },
      },
      evidence_refs: [{ refType: 'REC-EVD-03', refId: 'evd-3', refVersion: '1.0.0' }],
      conditions: [],
      basis_and_dissent: {
        basis: ['all green'],
        dissent_position: 'ENG-0',
        reply_deadline: '2026-12-01T00:00:00.000Z',
      },
      effect_level_applied: { refType: 'REC-WORK-07', refId: 'el-1', refVersion: '1.0.0' },
      acceptance_kind: 'artifact',
      decision_face: {
        decided_by: 'QA-1',
        authority_ref: { refType: 'REC-AUTH-01', refId: 'auth-1', refVersion: '1.0.0' },
        rationale: 'verified',
        basis_refs: [{ refType: 'REC-EVD-03', refId: 'evd-3', refVersion: '1.0.0' }],
        scope_judged: { judged: ['all'], not_judged: [] },
        dissent_position: 'ENG-0',
        effective_state: 'effective',
        effective_time: iso(T0 + 1_000),
      },
    },
  }
}

describe('ARCH-02 S6：draft immutable-accept-release 形状、daemon_kv 工具、预检报告与旧 binary 探针', () => {
  it('1) draft 形状与四态分离（EXECUTION_DONE / GATE_PASS / ACCEPTED / RELEASED）校验', () => {
    expect(validateDraftAcceptReleaseShadow(makeShadowRecord()).ok).toBe(true)

    // GATE_PASS 不允许 exitCode != 0
    const badGate = makeShadowRecord({
      stage: 'GATE_PASS',
      gateRun: { ...makeShadowRecord().gateRun!, exitCode: 1 },
    })
    expect(validateDraftAcceptReleaseShadow(badGate).ok).toBe(false)

    // RELEASED 不允许 pushOk=false
    const badPush = makeShadowRecord({
      stage: 'RELEASED',
      release: { ...makeShadowRecord().release!, pushOk: false },
    })
    expect(validateDraftAcceptReleaseShadow(badPush).ok).toBe(false)

    // RELEASED 缺 acceptance 且无 explicitSkip → 拒（R7）
    const noAcc = makeShadowRecord({ stage: 'RELEASED' })
    delete (noAcc as { acceptance?: unknown }).acceptance
    expect(validateDraftAcceptReleaseShadow(noAcc).ok).toBe(false)

    // RELEASED 匿名 explicitSkip → 拒
    const anonSkip = makeShadowRecord({
      stage: 'RELEASED',
      explicitSkip: {
        skipId: 'skip-1',
        authorizedBy: 'daemon',
        reason: 'auto',
        auditRef: 'aud-1',
        skippedAt: T0 + 250,
      },
    })
    delete (anonSkip as { acceptance?: unknown }).acceptance
    expect(validateDraftAcceptReleaseShadow(anonSkip).ok).toBe(false)

    // EXECUTION_DONE 不允许携 pushOk=true 的 release（I2 四态分离）
    const mixedExec = makeShadowRecord({ stage: 'EXECUTION_DONE' })
    expect(validateDraftAcceptReleaseShadow(mixedExec).ok).toBe(false)
  })

  it('2) daemon_kv 影子写读 + 幂等回放 + 幂等清理（零写 records 表、schema=17、不碰系统键、兼容 FencedLedger）', () => {
    const dbPath = makeTempDb('shadow-kv.sqlite')
    const fenced = openLedgerWriter(dbPath, 'daemon-s6', { ttlMs: 30_000 })

    try {
      expect(fenced.version()).toBe(17)
      expect(LATEST_VERSION).toBe(17)
      fenced.kvSet('tick.seq', '42')
      fenced.kvSet('activity.cursor', 'cur-9')

      const store = createAcceptReleaseShadowKvStore(fenced)
      const rec1 = makeShadowRecord({ recordId: 'shd-1', ticket: 'T-1', recordedAt: T0 + 100 })
      const rec2 = makeShadowRecord({ recordId: 'shd-2', ticket: 'T-2', stage: 'GATE_PASS', recordedAt: T0 + 500 })
      delete (rec2 as { acceptance?: unknown }).acceptance
      delete (rec2 as { release?: unknown }).release

      // 首次写入与幂等重放
      const p1 = store.put(rec1)
      expect(p1.ok).toBe(true)
      if (p1.ok) {
        expect(p1.written).toBe(true)
        expect(p1.idempotent).toBe(false)
      }
      const p1Dup = store.put(rec1)
      expect(p1Dup.ok).toBe(true)
      if (p1Dup.ok) {
        expect(p1Dup.written).toBe(false)
        expect(p1Dup.idempotent).toBe(true)
      }
      // 同键异内容拒写
      const p1Clash = store.put({ ...rec1, producer: { decidedBy: 'OTHER', writtenBy: 'daemon' } })
      expect(p1Clash.ok).toBe(false)
      if (!p1Clash.ok) expect(p1Clash.code).toBe('idempotency-conflict')

      expect(store.put(rec2).ok).toBe(true)

      // 确认 records 表仍为 0 行（绝不写 records 表）
      const recCount = fenced.db.prepare('SELECT COUNT(*) AS c FROM records').get() as { c: number }
      expect(recCount.c).toBe(0)

      // 种入一条损坏 shadow kv，确认 list 隔离计数而不炸
      fenced.kvSet(`${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}studio-dev.T-BAD.GATE_PASS.bad-1`, '{not-json')
      const listed = store.list({ company: 'studio-dev' })
      expect(listed.entries).toHaveLength(2)
      expect(listed.corruptEntries).toHaveLength(1)

      // 回放工具：默认 dryRun=true 不调 sink；dryRun=false 幂等转换
      const dry = store.replay({ company: 'studio-dev' })
      expect(dry.dryRun).toBe(true)
      expect(dry.eligible).toBe(2)
      expect(dry.corrupt).toBe(1)

      const seenIds = new Set<string>()
      const run1 = store.replay({
        company: 'studio-dev',
        dryRun: false,
        sink: (env) => {
          expect(env.recordType).toBe('REC-WORK-ACCEPT-RELEASE')
          if (seenIds.has(env.recordId)) return { status: 'deduped' }
          seenIds.add(env.recordId)
          return { status: 'appended' }
        },
      })
      expect(run1.appended).toBe(2)
      expect(run1.deduped).toBe(0)

      // 二次回放幂等（全 deduped）
      const run2 = store.replay({
        company: 'studio-dev',
        dryRun: false,
        sink: (env) => (seenIds.has(env.recordId) ? { status: 'deduped' } : { status: 'appended' }),
      })
      expect(run2.appended).toBe(0)
      expect(run2.deduped).toBe(2)

      // 写一份报告快照，测试清理工具（dryRun + 按 olderThanMs + 全清 + 二次清理幂等 + 系统键不受影响）
      const report = buildShadowPreflightReport({
        company: 'studio-dev',
        tickets: [{ ticket: 'T-1', createdAt: T0, state: '已交付' }],
        records: listed.entries.map((e) => e.record),
        corruptShadowRecords: listed.corruptEntries.length,
        enforceSince: T0 - 1,
        now: T0 + 1_000,
      })
      store.writeReport(report)
      expect(store.readLastReport()?.total).toBe(1)

      const cleanDry = store.cleanup({ company: 'studio-dev', olderThanMs: T0 + 200, dryRun: true })
      expect(cleanDry.matched).toBe(1)
      expect(cleanDry.deleted).toBe(0)

      const cleanOld = store.cleanup({ company: 'studio-dev', olderThanMs: T0 + 200 })
      expect(cleanOld.deleted).toBe(1)
      expect(store.list({ company: 'studio-dev' }).entries.map((e) => e.record.recordId)).toEqual(['shd-2'])

      // 二次同条件清理幂等（deleted=0）
      expect(store.cleanup({ company: 'studio-dev', olderThanMs: T0 + 200 }).deleted).toBe(0)

      // 清理剩余 shadow + 报告键，并确认系统键完好无损
      const cleanAll = store.cleanup({ company: 'studio-dev', includeReport: true })
      expect(cleanAll.deleted).toBe(2)
      expect(fenced.kvGet(SHADOW_ACCEPT_RELEASE_REPORT_KEY)).toBeNull()
      expect(fenced.kvGet('tick.seq')).toBe('42')
      expect(fenced.kvGet('activity.cursor')).toBe('cur-9')
    } finally {
      fenced.close()
    }
  })

  it('3) 缺失链与批量预检报告：四类计数精确可核、无 overallSuccess、mutated=false；变异（不写 kv）可检出', () => {
    const tOk = makeShadowRecord({ recordId: 'r-ok', ticket: 'T-OK' })
    const tNoAcc = makeShadowRecord({ recordId: 'r-noacc', ticket: 'T-NOACC', stage: 'GATE_PASS' })
    delete (tNoAcc as { acceptance?: unknown }).acceptance
    delete (tNoAcc as { release?: unknown }).release
    const tWrongGate = makeShadowRecord({
      recordId: 'r-wrong',
      ticket: 'T-WRONG',
      stage: 'ACCEPTED',
      acceptance: { ...makeShadowRecord().acceptance!, boundGateRunId: 'gate-old' },
    })
    delete (tWrongGate as { release?: unknown }).release

    const report = buildShadowPreflightReport({
      company: 'studio-dev',
      tickets: [
        { ticket: 'T-OK', createdAt: T0 + 100, state: '已交付' },
        { ticket: 'T-NOACC', createdAt: T0 + 100, state: '证据就绪' },
        { ticket: 'T-WRONG', createdAt: T0 + 100, state: '复验通过' },
        { ticket: 'T-LEGACY', createdAt: T0 - 5_000, state: '已交付' },
        { ticket: 'T-VOID', createdAt: T0 + 100, state: '已取消' },
      ],
      records: [tOk, tNoAcc, tWrongGate],
      enforceSince: T0,
      now: T0 + 2_000,
    })

    expect(report.mutated).toBe(false)
    expect(report.total).toBe(5)
    expect(report.counts).toEqual({ acceptable: 1, needsRerun: 1, noValidEvidence: 2, void: 1 })
    expect(report.counts.acceptable + report.counts.needsRerun + report.counts.noValidEvidence + report.counts.void).toBe(report.total)
    expect(report.missingChain.zeroMissingChain).toBe(false)
    expect(report.missingChain.missingAcceptance).toBe(2) // T-NOACC + T-LEGACY
    expect(report.missingChain.crossMismatch).toBe(1) // T-WRONG
    expect(JSON.stringify(report)).not.toContain('overallSuccess')

    // 变异对照（不写 kv）：模拟 kvSet 变成空操作 → 列表为 0，预检全判缺链，原期望必转红
    const dbPath = makeTempDb('mutate-no-kv.sqlite')
    const ledger = openLedger(dbPath)
    try {
      const noWriteLedger: ShadowKvLedgerLike = {
        db: ledger.db,
        kvGet: (k) => ledger.kvGet(k),
        kvSet: () => {
          // 变异注入：吞掉写 kv
        },
      }
      const mutatedStore = createAcceptReleaseShadowKvStore(noWriteLedger)
      mutatedStore.put(tOk)
      expect(mutatedStore.list({ company: 'studio-dev' }).entries).toHaveLength(0)
      const mutatedReport = buildShadowPreflightReport({
        company: 'studio-dev',
        tickets: [{ ticket: 'T-OK', createdAt: T0 + 100, state: '已交付' }],
        records: mutatedStore.list({ company: 'studio-dev' }).entries.map((e) => e.record),
        enforceSince: T0,
        now: T0 + 3_000,
      })
      expect(mutatedReport.counts.acceptable).toBe(0)
      expect(mutatedReport.missingChain.zeroMissingChain).toBe(false)
      expect(mutatedReport.shadowRecordsScanned).toBe(0)
    } finally {
      ledger.close()
    }
  })

  it('4) 旧 binary 探针（含 --strict-74）：shadow 落 daemon_kv 后无 schema-ahead / 无 corrupt-row，旧查询与对账全绿', () => {
    const dbPath = makeTempDb('old-binary-shadow-kv.sqlite')
    const company = 'studio-dev'
    const oldId = ulid(T0 + 1_000, 31)
    const inflightTicket = 'T-INFLIGHT-KV'
    const ledger = openLedger(dbPath)

    try {
      ledger.upsertTicketMirror({
        issue: inflightTicket,
        company,
        created: T0,
        updated: T0,
        state: '已派发',
        type: 'feature',
        dept: 'departments/工程部',
        level: 3,
        dispatcher: 'PRIME-0',
      })
      ledger.insertWorkRecord({
        id: 'wr-inflight-kv',
        issue: inflightTicket,
        person_id: 'ENG-1',
        executor: 'dsh',
        session_id: 'sess-kv',
        lane: 'main',
        started_at: T0,
        attempt: 1,
        status: 'running',
      })
      const hist = createHistFace(ledger.db)
      hist.append(makeValidRecWork09(oldId, company))

      const shadowStore = createAcceptReleaseShadowKvStore(ledger)
      expect(shadowStore.put(makeShadowRecord({ recordId: 'shd-kv-1', ticket: 'T-KV-1' })).ok).toBe(true)
      shadowStore.writeReport(
        buildShadowPreflightReport({
          company,
          tickets: [{ ticket: 'T-KV-1', createdAt: T0, state: '已交付' }],
          records: shadowStore.list({ company }).entries.map((e) => e.record),
          enforceSince: T0 - 1,
          now: T0 + 500,
        }),
      )
    } finally {
      ledger.close()
    }

    for (const extraArgs of [[], ['--strict-74']]) {
      const res = spawnSync(
        process.execPath,
        [PROBE_SCRIPT, 'probe', dbPath, company, oldId, inflightTicket, ...extraArgs, '--expect-shadow', '2'],
        { encoding: 'utf8', timeout: 30_000 },
      )
      const probe = JSON.parse(res.stdout) as { facts: Record<string, unknown>; verdict: { ok: boolean; failed: string[] } }
      // 库内无未来类型行：当前仓与模拟旧读面（--strict-74）都必须 exit 0——影子落 daemon_kv 后
      // 零 schema-ahead / 零 corrupt-row，旧查询、对账、kv 点读、在途工单镜像全部存活
      expect(res.status).toBe(0)
      expect(probe.verdict).toEqual({ ok: true, failed: [] })
      const facts = probe.facts
      expect(facts['schemaVersion']).toBe(17)
      expect(facts['eventsChainOk']).toBe(true)
      expect(facts['kvPointReadOk']).toBe(true)
      expect(facts['inflightWorkRecords']).toBe(1)
      expect(facts['inflightMirrorState']).toBe('已派发')
      expect(facts['recordsCount']).toBe(1)
      expect(facts['futureRowsTotal']).toBe(0)
      expect(facts['shadowKvRecords']).toBe(1)
      expect(facts['shadowKvTotal']).toBe(2)
      expect(facts['histGetKnownOk']).toBe(true)
      expect(facts['histQueryKnownTypeOk']).toBe(true)
      expect(facts['histQueryArea']).toEqual([{ area: 'WORK', ok: true, count: 1, error: null }])
      expect(facts['histReconcile']).toEqual([
        { area: 'WORK', settled: true, error: null, differenceKinds: [], skippedUnknownCount: 0 },
      ])
    }
  })

  it('5) 运维脚本 arch02-s6-shadow-ops：list/preflight 只读；cleanup 缺省演练不删、--apply 幂等清理且不碰系统键', () => {
    const dbPath = makeTempDb('ops.sqlite')
    const company = 'studio-dev'
    const ledger = openLedger(dbPath)
    try {
      ledger.kvSet('tick.seq', '42')
      ledger.kvSet('activity.cursor', 'cur-9')
      // 受检工单源＝ticket_mirror（daemon 预检同源）：T-OPS-1 在镜像、T-OPS-2 不在（仅存影子）
      ledger.db
        .prepare('INSERT INTO ticket_mirror (issue, company, created, updated, state, type, dept, level, dispatcher) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('T-OPS-1', company, T0, T0, '已交付', 'task', '工程部', 1, 'PRIME-0')
      const shadowStore = createAcceptReleaseShadowKvStore(ledger)
      expect(shadowStore.put(makeShadowRecord({ recordId: 'shd-ops-1', ticket: 'T-OPS-1' })).ok).toBe(true)
      expect(shadowStore.put(makeShadowRecord({ recordId: 'shd-ops-2', ticket: 'T-OPS-2', stage: 'GATE_PASS', acceptance: undefined, release: undefined })).ok).toBe(true)
      shadowStore.writeReport(
        buildShadowPreflightReport({ company, tickets: [{ ticket: 'T-OPS-1', createdAt: T0, state: '已交付' }], records: [], enforceSince: T0 - 1, now: T0 + 500 }),
      )
    } finally {
      ledger.close()
    }
    const shadowTotal = (): number => {
      const l = openLedger(dbPath)
      try {
        return Number(l.db.prepare('SELECT COUNT(*) AS c FROM daemon_kv WHERE key GLOB ?').get(`${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}*`)?.c ?? -1)
      } finally {
        l.close()
      }
    }

    // list：只读句柄；两条影子记录按阶段计数，损坏键 0
    const listed = ops('list', dbPath, company)
    expect(listed.status).toBe(0)
    expect(listed.json).toMatchObject({ cmd: 'list', readOnly: true, counts: { entries: 2, corruptEntries: 0 } })
    expect(listed.json?.['stageCounts']).toEqual({ EXECUTION_DONE: 0, GATE_PASS: 1, ACCEPTED: 0, RELEASED: 1 })
    // 键序＝list 的 ORDER BY key（rec.<company>.<ticket>.<stage>.<recordId>：工单号先于阶段）
    expect((listed.json?.['entries'] as Array<{ recordId: string; stage: string }>).map((e) => [e.recordId, e.stage])).toEqual([
      ['shd-ops-1', 'RELEASED'],
      ['shd-ops-2', 'GATE_PASS'],
    ])
    // preflight：缺省只读（persisted=false）；报告字段齐全且 mutated=false、total＝镜像工单数、扫描数＝影子记录数（含仅存影子的 T-OPS-2）
    const pre = ops('preflight', dbPath, company, '--enforce-since', String(T0 - 1))
    expect(pre.status).toBe(0)
    expect(pre.json).toMatchObject({ cmd: 'preflight', persisted: false })
    expect(pre.json?.['report']).toMatchObject({ schemaVersion: 'draft-1', company, mutated: false, total: 1, shadowRecordsScanned: 2, corruptShadowRecords: 0 })
    // cleanup 缺省＝演练：只统计不删
    const dry = ops('cleanup', dbPath, company, '--include-report')
    expect(dry.status).toBe(0)
    expect(dry.json).toMatchObject({ cmd: 'cleanup', dryRun: true, matched: 3, deleted: 0, corruptMatched: 0 })
    expect(shadowTotal()).toBe(2)
    // --apply：连同 report 键一起清；再跑一次幂等（matched=0）；系统键与 records 表零触碰、schema 仍 17
    const applied = ops('cleanup', dbPath, company, '--include-report', '--apply')
    expect(applied.status).toBe(0)
    expect(applied.json).toMatchObject({ dryRun: false, matched: 3, deleted: 3 })
    expect(shadowTotal()).toBe(0)
    expect(ops('cleanup', dbPath, company, '--include-report', '--apply').json).toMatchObject({ matched: 0, deleted: 0 })
    const after = openLedger(dbPath)
    try {
      expect(after.kvGet('tick.seq')).toBe('42')
      expect(after.kvGet('activity.cursor')).toBe('cur-9')
      expect(after.kvGet(SHADOW_ACCEPT_RELEASE_REPORT_KEY)).toBeNull()
      expect(Number(after.db.prepare('SELECT COUNT(*) AS c FROM records').get()?.c ?? -1)).toBe(0)
      expect(after.version()).toBe(LATEST_VERSION)
    } finally {
      after.close()
    }
    // 用法错：exit 1 且零写入
    const bad = ops('cleanup', dbPath, company, '--stage', 'BOGUS')
    expect(bad.status).toBe(1)
    expect(ops('list', dbPath, company).status).toBe(0)
  })

  it('6) 损坏键（值非 JSON）：company 过滤下 list 隔离计数；cleanup --include-corrupt --apply 只删恰 4 段损坏键、段数不符键（<4 / >4 段）宁漏勿错删、不碰 __writer_fence__、再跑幂等', () => {
    const dbPath = makeTempDb('corrupt-cleanup.sqlite')
    const company = 'studio-dev'
    // 键结构合法（rec.<company>.<ticket>.<stage>.<recordId>）但值非 JSON → 损坏键
    const corruptKey = `${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}${company}.T-COR-BAD.RELEASED.bad-1`
    const foreignCorruptKey = `${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}other-co.T-COR-BAD.RELEASED.bad-2`
    // 段数不符（缺 stage/recordId，仅 2 段）→ 结构不可判，company 过滤下不纳入（宁漏勿错删）
    const malformedKey = `${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}${company}.T-COR-BAD`
    // 段数不符的另一侧（多出第 5 段）：前 4 段与 corruptKey 逐段相同、company/ticket/stage 全中，仅靠「恰 4 段」判定拦下 → 同样不纳入。
    // 缺此夹具时，删掉实现里的段数判断（parts.length !== 4）本用例仍绿——<4 段被 undefined 守卫兜住，只有 >4 段能检出
    const oversizedKey = `${SHADOW_ACCEPT_RELEASE_RECORD_PREFIX}${company}.T-COR-BAD.RELEASED.bad-1.extra`
    const ledger = openLedger(dbPath)
    try {
      ledger.kvSet('tick.seq', '42')
      // 模拟他进程持有的写围栏（kvSet 禁写保留键 → 直接 SQL 落库）；清理后须逐字节不变
      ledger.db.prepare('INSERT INTO daemon_kv (key, value) VALUES (?, ?)').run(WRITER_FENCE_KV_KEY, '{"holder":"other-daemon"}')
      const shadowStore = createAcceptReleaseShadowKvStore(ledger)
      expect(shadowStore.put(makeShadowRecord({ recordId: 'shd-cor-1', ticket: 'T-COR-1' })).ok).toBe(true)
      ledger.kvSet(corruptKey, '{not-json')
      ledger.kvSet(foreignCorruptKey, '{not-json')
      ledger.kvSet(malformedKey, '{not-json')
      ledger.kvSet(oversizedKey, '{not-json')
      // 键段精确匹配：损坏键只按 company/ticket/stage 段判定（演练，不删）
      const probe = (filter: ShadowListFilter): number => shadowStore.cleanup({ ...filter, includeCorrupt: true, dryRun: true }).corruptMatched
      expect(probe({ company })).toBe(1)
      expect(probe({ company, ticket: 'T-COR-BAD' })).toBe(1)
      expect(probe({ company, stage: 'ACCEPTED' })).toBe(0)
      expect(probe({ company: 'other-co' })).toBe(1)
      // 恰 4 段才算可判：company+ticket 过滤下 corruptMatched 仍 1，且命中键集精确＝[corruptKey]——
      // 2 段键（缺段）与 5 段键（多段，前 4 段与 corruptKey 全同）都不计入（宁漏勿错删）
      const segProbe = shadowStore.cleanup({ company, ticket: 'T-COR-BAD', includeCorrupt: true, dryRun: true })
      expect(segProbe.corruptMatched).toBe(1)
      expect(segProbe.keys).toEqual([corruptKey])
    } finally {
      ledger.close()
    }
    const corruptKeysOf = (json: Record<string, any> | undefined): string[] =>
      ((json?.['corruptEntries'] as Array<{ key: string }> | undefined) ?? []).map((c) => c.key).sort()
    // list（只读）：损坏键全量隔离计数（含 2 段 / 5 段的段数不符键），不混入 entries；
    // 四把损坏键逐把可见（宁漏≠不可见）：键集精确
    const listed = ops('list', dbPath, company).json
    expect(listed).toMatchObject({ counts: { entries: 1, corruptEntries: 4 } })
    expect(corruptKeysOf(listed)).toEqual([foreignCorruptKey, malformedKey, corruptKey, oversizedKey].sort())
    // cleanup 缺省演练：company 过滤下损坏键须被匹配（corruptMatched>0）且不删；2 段 / 5 段键不计入（matched 仍 2）
    expect(ops('cleanup', dbPath, company, '--include-corrupt').json).toMatchObject({ dryRun: true, matched: 2, corruptMatched: 1, deleted: 0 })
    // 同口径经 CLI 复核（company+ticket 过滤 → 不含合规影子记录）：命中键集精确＝[corruptKey]，5 段键前 4 段与之全同仍不计入
    expect(ops('cleanup', dbPath, company, '--ticket', 'T-COR-BAD', '--include-corrupt').json).toMatchObject({
      dryRun: true,
      matched: 1,
      corruptMatched: 1,
      deleted: 0,
      keys: [corruptKey],
    })
    // --apply：本公司影子记录 + 恰 4 段损坏键一并删除；他公司损坏键与段数不符键（2 段 / 5 段）保留（宁漏勿错删）；系统键与写围栏零触碰
    expect(ops('cleanup', dbPath, company, '--include-corrupt', '--apply').json).toMatchObject({ dryRun: false, matched: 2, deleted: 2, corruptMatched: 1 })
    const after = openLedger(dbPath)
    try {
      expect(after.kvGet(corruptKey)).toBeNull()
      expect(after.kvGet(foreignCorruptKey)).toBe('{not-json')
      expect(after.kvGet(malformedKey)).toBe('{not-json')
      expect(after.kvGet(oversizedKey)).toBe('{not-json')
      expect(after.kvGet(WRITER_FENCE_KV_KEY)).toBe('{"holder":"other-daemon"}')
      expect(after.kvGet('tick.seq')).toBe('42')
    } finally {
      after.close()
    }
    // 再跑幂等：matched=0 / deleted=0；残留集精确＝他公司损坏键 + 段数不符键（2 段 / 5 段）——无错删、合规键无漏删
    expect(ops('cleanup', dbPath, company, '--include-corrupt', '--apply').json).toMatchObject({ matched: 0, deleted: 0, corruptMatched: 0 })
    const leftover = ops('list', dbPath, company).json
    expect(leftover).toMatchObject({ counts: { entries: 0, corruptEntries: 3 } })
    expect(corruptKeysOf(leftover)).toEqual([foreignCorruptKey, malformedKey, oversizedKey].sort())
  })
})
