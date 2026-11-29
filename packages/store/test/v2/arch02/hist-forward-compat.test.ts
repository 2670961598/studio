/**
 * test/v2/arch02/hist-forward-compat —— ARCH-02 S6 改案：hist 读面前向兼容 + 诊断计数 + 探针 + 变异测试
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md（Spike S6 结论与改案）
 *   - 目标 1：读面遇未来/未知 `REC-*` recordType 不抛 `corrupt-row`、跳过隔离并给诊断计数、
 *     `reconcile` 不判 `settled:false (conflict)`；已知类型与写面行为不变。
 *   - 目标 4/5：复跑隔离库探针 + 变异对照（去兼容跳过必转红）。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LATEST_VERSION,
  createHistFace,
  openLedger,
  openLedgerReadonly,
  type HistUnknownRecordEntry,
} from '../../../src/index.ts'
import { T0, envelope, evtPayload, iso, readContext as rc, ulid } from '../hist-fixtures.ts'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '../../../../..')
const PROBE_SCRIPT = path.join(REPO_ROOT, 'scripts/verify/arch02-s6-probe.mjs')

const tempDirs: string[] = []
function makeTempDb(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'arch02-s6-hist-'))
  tempDirs.push(dir)
  return path.join(dir, name)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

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

/** 模拟未来版本直接落盘到 `records` 表的未知类型行（如第 75 类 `REC-WORK-ACCEPT-RELEASE`） */
function insertFutureRecordRow(
  db: ReturnType<typeof openLedger>['db'],
  input: {
    readonly recordId: string
    readonly recordType: string
    readonly recordArea: string
    readonly company: string
    readonly producedAt?: number
    readonly payloadJson?: string
  },
): void {
  const ts = input.producedAt ?? T0 + 5_000
  db.prepare(
    'INSERT INTO records (record_id, record_type, record_area, schema_ref, spec_version, company, produced_at, producer, payload, proof_boundary, effective_state, effective_time, revises, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    input.recordId,
    input.recordType,
    input.recordArea,
    JSON.stringify({ schemaId: 'studio-next.records.work', schemaVersion: '1.0.0' }),
    '2.1.0',
    input.company,
    ts,
    JSON.stringify({ decidedBy: 'QA-1', writtenBy: 'daemon' }),
    input.payloadJson ?? JSON.stringify({ ticket: 'T-FUT-1', stage: 'RELEASED' }),
    null,
    'effective',
    ts,
    null,
    null,
    ts,
  )
}

describe('ARCH-02 S6：hist 读面前向兼容（未知未来 recordType 跳过隔离 + 诊断计数 + 探针 + 变异）', () => {
  it('1) query/get/reconcile 遇到未来 recordType 不抛 corrupt-row，跳过隔离并给精确诊断计数；reconcile 保持 settled:true', () => {
    const dbPath = makeTempDb('forward-compat.sqlite')
    const ledger = openLedger(dbPath)
    const company = 'studio-dev'
    const knownId = ulid(T0 + 1_000, 1)
    const futureId1 = ulid(T0 + 2_000, 2)
    const futureId2 = ulid(T0 + 3_000, 3)

    try {
      const skippedEvents: HistUnknownRecordEntry[] = []
      const hist = createHistFace(ledger.db, {
        now: () => T0 + 9_000,
        onUnknownRecord: (entry) => skippedEvents.push(entry),
      })

      hist.append(makeValidRecWork09(knownId, company))
      insertFutureRecordRow(ledger.db, {
        recordId: futureId1,
        recordType: 'REC-WORK-ACCEPT-RELEASE',
        recordArea: 'WORK',
        company,
        producedAt: T0 + 2_000,
      })
      insertFutureRecordRow(ledger.db, {
        recordId: futureId2,
        recordType: 'REC-WORK-FUTURE-99',
        recordArea: 'WORK',
        company,
        producedAt: T0 + 3_000,
      })

      // query：不抛 corrupt-row，仅返回已知 74 类记录
      const queried = hist.query({ company, area: 'WORK' }, rc(company))
      expect(queried.map((r) => r.recordId)).toEqual([knownId])

      // get：未知未来类型不抛 corrupt-row，跳过隔离返回 undefined；跨公司仍 read-forbidden
      expect(hist.get(futureId1, rc(company))).toBeUndefined()
      expect(() => hist.get(futureId1, rc('other-company'))).toThrow(/store\/hist:read-forbidden/)

      // reconcile：不因未来类型判 settled:false (conflict)，且给出跳过计数
      const recon = hist.reconcile({ company, area: 'WORK' }, rc(company))
      expect(recon.settled).toBe(true)
      expect(recon.differences).toEqual([])
      expect(recon.checked).toBe(3)
      expect(recon.skippedUnknownCount).toBe(2)
      expect(recon.skippedUnknownByType).toEqual({
        'REC-WORK-ACCEPT-RELEASE': 1,
        'REC-WORK-FUTURE-99': 1,
      })

      // 累计诊断计数可核（query 跳 2 + get 跳 1 + reconcile 跳 2 = 5）
      const diag = hist.unknownDiagnostics()
      expect(diag.skippedCount).toBe(5)
      expect(diag.countsByType).toEqual({
        'REC-WORK-ACCEPT-RELEASE': 3,
        'REC-WORK-FUTURE-99': 2,
      })
      expect(diag.sampleRecordIds).toEqual([futureId1, futureId2])
      expect(skippedEvents).toHaveLength(5)
      expect(skippedEvents.map((e) => e.method)).toEqual(['query', 'query', 'get', 'reconcile', 'reconcile'])
    } finally {
      ledger.close()
    }
  })

  it('2) 既有已知类型与写面纪律不变：坏 payload/非 REC- 垃圾类型/写面未登记类型一律 fail-closed', () => {
    const dbPath = makeTempDb('known-strict.sqlite')
    const ledger = openLedger(dbPath)
    const company = 'studio-dev'
    const badKnownId = ulid(T0 + 1_000, 11)
    const badFutureJsonId = ulid(T0 + 2_000, 12)
    const garbageTypeId = ulid(T0 + 3_000, 13)

    try {
      const hist = createHistFace(ledger.db, { now: () => T0 + 10_000 })

      // 写面仍严格拒绝未登记类型
      expect(() =>
        hist.append(envelope('REC-WORK-ACCEPT-RELEASE', {}, { companyRef: company, recordId: ulid(T0, 14) })),
      ).toThrow(/CONFIG_INVALID\/store\/record:invalid:recordType/)

      // 已知类型坏 payload 仍抛 corrupt-row 且 reconcile 报 conflict
      hist.append(envelope('REC-EVT-01', evtPayload(), { companyRef: company, recordId: badKnownId }))
      ledger.db.prepare("UPDATE records SET payload = '{}' WHERE record_id = ?").run(badKnownId)
      expect(() => hist.get(badKnownId, rc(company))).toThrow(/CONFIG_INVALID\/store\/hist:corrupt-row:/)
      expect(() => hist.query({ company, area: 'AUTH' }, rc(company))).toThrow(/CONFIG_INVALID\/store\/hist:corrupt-row:/)

      // 未来类型但 JSON 损坏：decodeRow 先判坏行，不误当合法未来类型跳过
      insertFutureRecordRow(ledger.db, {
        recordId: badFutureJsonId,
        recordType: 'REC-WORK-ACCEPT-RELEASE',
        recordArea: 'WORK',
        company,
        payloadJson: '{broken-json',
      })
      expect(() => hist.get(badFutureJsonId, rc(company))).toThrow(/CONFIG_INVALID\/store\/hist:corrupt-row:payload/)

      // 非法命名垃圾 record_type（非 REC-*）：不享受前向兼容，仍判坏行
      insertFutureRecordRow(ledger.db, {
        recordId: garbageTypeId,
        recordType: 'not_a_record_type',
        recordArea: 'WORK',
        company,
      })
      expect(() => hist.get(garbageTypeId, rc(company))).toThrow(/CONFIG_INVALID\/store\/hist:corrupt-row:recordType/)

      const recon = hist.reconcile({ company }, rc(company))
      expect(recon.settled).toBe(false)
      expect(recon.differences.some((d) => d.kind === 'conflict' && d.recordId === badKnownId)).toBe(true)
      expect(recon.differences.some((d) => d.kind === 'undeterminable' && d.recordId === badFutureJsonId)).toBe(true)
      expect(recon.differences.some((d) => d.kind === 'conflict' && d.recordId === garbageTypeId)).toBe(true)
    } finally {
      ledger.close()
    }
  })

  it('3) 变异验证（去兼容跳过应转红）：forwardCompatUnknownTypes:false 立即 corrupt-row 且 reconcile settled=false', () => {
    const dbPath = makeTempDb('probe-future.sqlite')
    const company = 'studio-dev'
    const oldId = ulid(T0 + 1_000, 21)
    const futureId = ulid(T0 + 2_000, 22)
    const inflightTicket = 'T-INFLIGHT-S6'
    const ledger = openLedger(dbPath)

    try {
      expect(ledger.version()).toBe(17)
      expect(LATEST_VERSION).toBe(17)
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
        id: 'wr-inflight-s6',
        issue: inflightTicket,
        person_id: 'ENG-1',
        executor: 'dsh',
        session_id: 'sess-s6',
        lane: 'main',
        started_at: T0,
        attempt: 1,
        status: 'running',
      })
      const hist = createHistFace(ledger.db)
      hist.append(makeValidRecWork09(oldId, company))
      insertFutureRecordRow(ledger.db, {
        recordId: futureId,
        recordType: 'REC-WORK-ACCEPT-RELEASE',
        recordArea: 'WORK',
        company,
      })

      // 变异对照：去掉前向兼容跳过（forwardCompatUnknownTypes: false）→ 立即抛 corrupt-row 且 reconcile settled=false
      const mutatedHist = createHistFace(ledger.db, { forwardCompatUnknownTypes: false })
      expect(() => mutatedHist.query({ company, area: 'WORK' }, rc(company))).toThrow(
        /CONFIG_INVALID\/store\/hist:corrupt-row:recordType/,
      )
      const mutatedRecon = mutatedHist.reconcile({ company, area: 'WORK' }, rc(company))
      expect(mutatedRecon.settled).toBe(false)
      expect(mutatedRecon.differences.some((d) => d.kind === 'conflict' && d.recordId === futureId)).toBe(true)
    } finally {
      ledger.close()
    }

    // D12 只读面确认 schema_version 保持 17（无 schema-ahead）
    const ro = openLedgerReadonly({ path: dbPath, expectedSchemaVersion: 17, readOnly: true, queryOnly: true })
    expect(ro.kind).toBe('ok')
    if (ro.kind === 'ok') ro.value.close()
  })

  /** 探针 JSON（scripts/verify/arch02-s6-probe.mjs probe 输出；仅断言用到的字段） */
  interface ProbeReport {
    readonly mode: string
    readonly binary: { readonly supportsForwardCompat: boolean; readonly recordTypeCount: number }
    readonly facts: {
      readonly schemaVersion: number
      readonly shadowKvRecords: number
      readonly shadowKvTotal: number
      readonly futureRowsByArea: Record<string, number>
      readonly futureRowsTotal: number
      readonly histReconcileSkippedUnknownCount: number | null
      readonly histQueryArea: ReadonlyArray<{ area: string; ok: boolean; error: string | null }>
    }
    readonly checks: ReadonlyArray<{ name: string; ok: boolean; detail?: string }>
    readonly verdict: { ok: boolean; failed: string[] }
  }

  function runProbe(args: string[]): { status: number | null; report: ProbeReport } {
    const res = spawnSync(process.execPath, [PROBE_SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 })
    return { status: res.status, report: JSON.parse(res.stdout) as ProbeReport }
  }

  interface SeedReport {
    readonly oldRecordId: string
    readonly schemaVersion: number
    readonly shadowRecords: number
    readonly futureIds: string[]
  }

  function runSeed(args: string[]): SeedReport {
    const res = spawnSync(process.execPath, [PROBE_SCRIPT, 'seed', ...args], { encoding: 'utf8', timeout: 30_000 })
    expect(res.status).toBe(0)
    return JSON.parse(res.stdout) as SeedReport
  }

  it('4) 隔离库探针实测：seed 造库后 probe 三口径——补丁面绿 / 模拟旧读面断 / --expect-corrupt-row 受控；影子 kv 行下旧读面存活', () => {
    const company = 'studio-dev'
    const inflight = 'T-INFLIGHT-S6'
    const futureDb = makeTempDb('probe-future.sqlite')
    const seeded = runSeed([futureDb, company, inflight, '--future-rows', '2', '--shadow-records', '3'])
    expect(seeded.schemaVersion).toBe(17)
    expect(seeded.futureIds).toHaveLength(2)
    expect(seeded.shadowRecords).toBe(3)
    const base = [futureDb, company, seeded.oldRecordId, inflight]

    // A：当前仓（含 S6 补丁）→ exit 0；未来行恰跳 2、影子 kv 恰 3、WORK 区对平
    const probeA = runProbe(['probe', ...base, '--expect-unknown', '2', '--expect-shadow', '3'])
    expect(probeA.status).toBe(0)
    expect(probeA.report.mode).toBe('forward-compat')
    expect(probeA.report.binary.supportsForwardCompat).toBe(true)
    expect(probeA.report.facts.schemaVersion).toBe(17)
    expect(probeA.report.facts.futureRowsByArea).toEqual({ WORK: 2 })
    expect(probeA.report.facts.shadowKvRecords).toBe(3)
    expect(probeA.report.facts.shadowKvTotal).toBe(3)
    expect(probeA.report.facts.histReconcileSkippedUnknownCount).toBe(2)
    expect(probeA.report.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining(['open', 'readonly-open', 'schema-not-ahead', 'events-chain', 'kv-point-read-survives-shadow', 'hist-query-area[WORK]', 'hist-reconcile[WORK]']),
    )
    expect(probeA.report.verdict).toEqual({ ok: true, failed: [] })

    // B：模拟旧读面（--strict-74）直读含未来行的库 → exit 1；仅 WORK 区（含未来行）corrupt-row/conflict，无未来行的区仍健康
    const probeB = runProbe(['probe', ...base, '--strict-74'])
    expect(probeB.status).toBe(1)
    expect(probeB.report.mode).toBe('strict-74-simulated')
    // 模拟口径＝同一 binary 关掉前向兼容开关（能力仍在、开关为 off）；真旧 binary 的 supportsForwardCompat=false 见提案 §8 回滚演练取证
    expect(probeB.report.binary.supportsForwardCompat).toBe(true)
    expect(probeB.report.facts.histReconcileSkippedUnknownCount).toBe(0) // 不跳过＝判 conflict（真旧 binary 该字段为 null）
    expect(probeB.report.verdict.ok).toBe(false)
    expect(probeB.report.verdict.failed).toEqual(['hist-query-area[WORK]', 'hist-reconcile[WORK]'])
    const workQuery = probeB.report.facts.histQueryArea.find((q) => q.area === 'WORK')
    expect(workQuery?.ok).toBe(false)
    expect(workQuery?.error).toMatch(/store\/hist:corrupt-row:recordType/)

    // C：受控反向预期（--expect-corrupt-row）→ exit 0；同一旗标打在补丁面上 → exit 1（补丁面不得抛）
    const probeC = runProbe(['probe', ...base, '--strict-74', '--expect-corrupt-row'])
    expect(probeC.status).toBe(0)
    expect(probeC.report.verdict).toEqual({ ok: true, failed: [] })
    const probeC2 = runProbe(['probe', ...base, '--expect-corrupt-row'])
    expect(probeC2.status).toBe(1)
    expect(probeC2.report.verdict.failed).toEqual(['hist-query-area[WORK]', 'hist-reconcile[WORK]'])

    // D：回滚场景（库内只有影子 kv 行、无未来行）——模拟旧读面零 schema-ahead、零 corrupt-row，旧查询与 kv 点读存活
    const shadowDb = makeTempDb('probe-shadow-only.sqlite')
    const seededD = runSeed([shadowDb, company, inflight, '--shadow-records', '3'])
    expect(seededD.futureIds).toEqual([])
    const probeD = runProbe(['probe', shadowDb, company, seededD.oldRecordId, inflight, '--strict-74', '--expect-shadow', '3'])
    expect(probeD.status).toBe(0)
    expect(probeD.report.facts.futureRowsTotal).toBe(0)
    expect(probeD.report.verdict).toEqual({ ok: true, failed: [] })

    // E：操作者预期写错（--expect-unknown 5）→ exit 1（探针不迎合预期）
    const probeE = runProbe(['probe', ...base, '--expect-unknown', '5'])
    expect(probeE.status).toBe(1)
    expect(probeE.report.verdict.failed).toEqual(['unknown-skipped-count'])
  })
})
