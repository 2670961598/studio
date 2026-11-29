/**
 * test/v2/engine/arch02-s6-shadow-hooks —— ARCH-02 S6 改案：daemon 侧 shadow 挂点（直呼面）+ 四态分离硬不变量 + 变异
 *
 * 依据：
 *   - docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md（R1=甲 / R2 先 shadow / §8 S6 改案）
 *   - 口径：直呼挂点函数（recordHarvestShadow / recordAcceptance）与校验器；真栈经真实 tick/合并跑触发的
 *     集成用例见同目录 arch02-s6-shadow-hooks-stack.test.ts。
 *   - 覆盖：
 *       1. 默认开关为 `shadow`，不写 `records` 表、schema=17、不阻断现有 CLOSE/验收；收割挂点四态分离；
 *       2. 验收挂点四结论矩阵：pass|waived → ACCEPTED；return|need-evidence 不得冒充已验收；
 *          未绑定通过闸门 → `acceptance-unbound-to-gate` 如实标注；
 *       3. 校验器硬不变量：ACCEPTED 携非通过结论拒；非 RELEASED 态携 pushOk=true 拒；pushOk=false 留痕可挂 GATE_PASS；
 *       4. 批量预检入口 `runAcceptReleaseShadowPreflight` 计数可核；
 *       5. 变异验证（shadow 开关翻 off / 底层 kv 写被吞 → 零 shadow 写入）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { IssueRecord } from '@studio-next/contract'
import {
  createAcceptReleaseShadowKvStore,
  openLedger,
  validateDraftAcceptReleaseShadow,
  type DraftAcceptReleaseShadow,
  type Ledger,
} from '@studio-next/store'
import {
  DEFAULT_ACCEPT_RELEASE_SHADOW_MODE,
  recordHarvestShadow,
  resolveAcceptReleaseShadowMode,
  runAcceptReleaseShadowPreflight,
} from '../../../src/engine/accept-release/shadow.ts'
import { evaluateCloseAcceptance, recordAcceptance, type AcceptanceStatus } from '../../../src/engine/acceptance/index.ts'
import { ENGINE_CONFIG_DEFAULTS } from '../../../src/engine/tick/types.ts'
import { makeUlid } from '../../../src/engine/tools/id.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'arch02-s6-daemon-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const NOW = 1_760_300_000_000

function makeIssue(id: string, state = '复验通过'): IssueRecord {
  return {
    id,
    title: `Ticket ${id}`,
    description: '',
    state,
    type: 'feature',
    dept: 'departments/工程部',
    level: 3,
    assignee: 'ENG-1',
    updated: new Date(NOW).toISOString(),
  }
}

describe('ARCH-02 S6：daemon shadow 挂点（收割/验收直呼面）、四态硬不变量、预检与变异验证', () => {
  it('1) 默认开启 shadow（不写 records、schema=17、不阻断现有 CLOSE/验收）+ 四态分离', () => {
    expect(DEFAULT_ACCEPT_RELEASE_SHADOW_MODE).toBe('shadow')
    expect(resolveAcceptReleaseShadowMode(undefined)).toBe('shadow')
    expect(ENGINE_CONFIG_DEFAULTS.acceptReleaseShadowMode).toBe('shadow')

    const dir = makeTempDir()
    const reportPath = path.join(dir, 'REPORT.md')
    const briefPath = path.join(dir, 'BRIEF.md')
    writeFileSync(reportPath, '# REPORT pass', 'utf8')
    writeFileSync(briefPath, '# BRIEF', 'utf8')

    const ledger = openLedger(path.join(dir, 'daemon-shadow.sqlite'))
    try {
      expect(ledger.version()).toBe(17)
      ledger.upsertTicketMirror({
        issue: 'T-S6-A',
        company: 'studio-dev',
        created: NOW - 5_000,
        updated: NOW,
        state: '证据就绪',
        type: 'feature',
        dept: 'departments/工程部',
        level: 3,
        dispatcher: 'PRIME-0',
      })
      ledger.appendEvent({
        id: makeUlid(NOW - 4_000),
        ts: NOW - 4_000,
        company: 'studio-dev',
        issue: 'T-S6-A',
        event: 'DISPATCH',
        actor: 'ENG-1',
        attempt: 1,
        level: 3,
        dept: 'departments/工程部',
        tokens: { input: 1 },
      })

      // A) 收割通过 → 写 GATE_PASS shadow 到 daemon_kv
      const gateRes = recordHarvestShadow({
        ledger,
        company: 'studio-dev',
        ticket: 'T-S6-A',
        attempt: 1,
        workRecordId: 'wr-a1',
        deliverer: 'ENG-1',
        workspace: dir,
        briefPath,
        passed: true,
        completed: true,
        exitCode: 0,
        reportExists: true,
        reportPath,
        gateEventId: 'evt-gate-a1',
        at: NOW,
      })
      expect(gateRes?.ok).toBe(true)

      // B) 执行完成但闸门失败 → 仅写 EXECUTION_DONE（严守 I2 四态分离）
      const execRes = recordHarvestShadow({
        ledger,
        company: 'studio-dev',
        ticket: 'T-S6-FAIL',
        attempt: 1,
        workRecordId: 'wr-f1',
        deliverer: 'ENG-1',
        workspace: dir,
        briefPath,
        passed: false,
        completed: true,
        exitCode: 1,
        reportExists: false,
        reportPath: path.join(dir, 'MISSING.md'),
        at: NOW + 10,
      })
      expect(execRes?.ok).toBe(true)

      // C) 验收记录（recordAcceptance）旁路写 ACCEPTED shadow，自动绑定到 GATE_PASS
      let seq = 1
      recordAcceptance({
        ledger,
        company: 'studio-dev',
        ticket: 'T-S6-A',
        status: 'pass',
        by: 'QA-1',
        evidence: 'evd:T-S6-A:att1:report',
        signoff: 'lead-verifier',
        at: NOW + 20,
        makeId: (ts) => makeUlid(ts + seq++),
      })

      // D) 现有 CLOSE 验收闸不被 shadow 阻断
      const closeRes = evaluateCloseAcceptance(
        { mode: 'enforce', enforceSince: NOW - 20_000, ledger, company: 'studio-dev' },
        makeIssue('T-S6-A', '已交付'),
      )
      expect(closeRes.allow).toBe(true)

      // E) 校验 daemon_kv 内容与 records 表零写入
      const store = createAcceptReleaseShadowKvStore(ledger)
      const listed = store.list({ company: 'studio-dev' }).entries
      expect(listed.map((e) => `${e.record.ticket}:${e.record.stage}`).sort()).toEqual([
        'T-S6-A:ACCEPTED',
        'T-S6-A:GATE_PASS',
        'T-S6-FAIL:EXECUTION_DONE',
      ])
      const accEntry = listed.find((e) => e.record.stage === 'ACCEPTED')!.record
      expect(accEntry.acceptance?.boundGateRunId).toBe('gate:evt-gate-a1')
      const recCount = ledger.db.prepare('SELECT COUNT(*) AS c FROM records').get() as { c: number }
      expect(recCount.c).toBe(0)

      // F) 批量预检报告计数可核
      const preflight = runAcceptReleaseShadowPreflight({
        ledger,
        company: 'studio-dev',
        enforceSince: NOW - 20_000,
        now: NOW + 50,
        persistReport: true,
      })
      expect(preflight.total).toBe(1)
      expect(preflight.counts.acceptable).toBe(1)
      expect(store.readLastReport()?.counts.acceptable).toBe(1)
    } finally {
      ledger.close()
    }
  })

  it('2) 验收挂点四结论矩阵：pass|waived → ACCEPTED；return|need-evidence 不冒充已验收；未绑定如实标 gap', () => {
    const dir = makeTempDir()
    const reportPath = path.join(dir, 'REPORT.md')
    const briefPath = path.join(dir, 'BRIEF.md')
    writeFileSync(reportPath, '# REPORT', 'utf8')
    writeFileSync(briefPath, '# BRIEF', 'utf8')
    const ledger = openLedger(path.join(dir, 'daemon-acceptance.sqlite'))
    const company = 'studio-dev'
    const statuses: readonly AcceptanceStatus[] = ['pass', 'waived', 'return', 'need-evidence']
    const passing = new Set<AcceptanceStatus>(['pass', 'waived'])
    let seq = 1
    try {
      for (const status of statuses) {
        const ticket = `T-ACC-${status}`
        ledger.appendEvent({
          id: makeUlid(NOW - 4_000 + seq++),
          ts: NOW - 4_000,
          company,
          issue: ticket,
          event: 'DISPATCH',
          actor: 'PRIME-0',
          attempt: 1,
          level: 3,
          dept: 'departments/工程部',
          tokens: { input: 1 },
        })
        expect(
          recordHarvestShadow({
            ledger,
            company,
            ticket,
            attempt: 1,
            workRecordId: `wr-${status}`,
            deliverer: 'ENG-1',
            workspace: dir,
            briefPath,
            passed: true,
            completed: true,
            exitCode: 0,
            reportExists: true,
            reportPath,
            gateEventId: `evt-gp-${status}`,
            at: NOW,
          })?.ok,
        ).toBe(true)
        recordAcceptance({
          ledger,
          company,
          ticket,
          status,
          by: 'QA-1',
          evidence: `evd:${status}`,
          signoff: 'lead-verifier',
          at: NOW + 20,
          makeId: (ts) => makeUlid(ts + seq++),
        })

        const stages = createAcceptReleaseShadowKvStore(ledger).list({ company, ticket }).entries.map((e) => e.record.stage)
        const accRecord = createAcceptReleaseShadowKvStore(ledger)
          .list({ company, ticket })
          .entries.map((e) => e.record)
          .find((r) => r.acceptance !== undefined)!
        expect(accRecord.acceptance?.status).toBe(status)
        expect(accRecord.acceptance?.judgedBy).toBe('QA-1')
        expect(accRecord.acceptance?.boundGateRunId).toBe(`gate:evt-gp-${status}`)
        expect(accRecord.gateRun?.gateRunId).toBe(`gate:evt-gp-${status}`)
        if (passing.has(status)) {
          expect(stages.sort()).toEqual(['ACCEPTED', 'GATE_PASS'])
          expect(accRecord.stage).toBe('ACCEPTED')
          expect(accRecord.chainGaps).toEqual([])
        } else {
          // 不通过结论：链停在已达最高态 GATE_PASS；结论原样携带并如实记 gap
          expect(stages).toEqual(['GATE_PASS', 'GATE_PASS'])
          expect(accRecord.stage).toBe('GATE_PASS')
          expect(accRecord.chainGaps).toEqual([`acceptance-not-passing:${status}`])
        }
      }

      // 未绑定通过闸门（该单从未落 GATE_PASS 影子）：占位锚建链 + 如实标注 unbound
      recordAcceptance({
        ledger,
        company,
        ticket: 'T-ACC-UNBOUND',
        status: 'return',
        by: 'QA-1',
        evidence: 'evd:unbound',
        signoff: 'lead-verifier',
        at: NOW + 30,
        makeId: (ts) => makeUlid(ts + seq++),
      })
      const unbound = createAcceptReleaseShadowKvStore(ledger).list({ company, ticket: 'T-ACC-UNBOUND' }).entries.map((e) => e.record)
      expect(unbound).toHaveLength(1)
      expect(unbound[0]!.stage).toBe('EXECUTION_DONE')
      expect(unbound[0]!.gateRun).toBeUndefined()
      expect(unbound[0]!.chainGaps).toEqual(['acceptance-unbound-to-gate', 'acceptance-not-passing:return'])
      expect(unbound[0]!.dispatch.dispatchId).toBe('disp:unbound:T-ACC-UNBOUND')
      // EXECUTION_DONE 本就不携 gateRun（不另记 missing-gate-run）：评估缺口＝记录自带 gap
      const assessed = validateDraftAcceptReleaseShadow(unbound[0])
      expect(assessed.ok && assessed.chainGaps).toEqual(unbound[0]!.chainGaps)
    } finally {
      ledger.close()
    }
  })

  it('2b) 校验器硬不变量（I2 四态分离 / R7）：越界宣称一律拒，失败发布尝试留痕可过', () => {
    const dir = makeTempDir()
    const reportPath = path.join(dir, 'REPORT.md')
    const briefPath = path.join(dir, 'BRIEF.md')
    writeFileSync(reportPath, '# REPORT', 'utf8')
    writeFileSync(briefPath, '# BRIEF', 'utf8')
    const ledger = openLedger(path.join(dir, 'daemon-validator.sqlite'))
    try {
      const put = recordHarvestShadow({
        ledger,
        company: 'studio-dev',
        ticket: 'T-I2',
        attempt: 1,
        workRecordId: 'wr-i2',
        deliverer: 'ENG-1',
        workspace: dir,
        briefPath,
        passed: true,
        completed: true,
        exitCode: 0,
        reportExists: true,
        reportPath,
        gateEventId: 'evt-i2',
        at: NOW,
      })
      expect(put?.ok).toBe(true)
      const base = createAcceptReleaseShadowKvStore(ledger).list({ company: 'studio-dev', ticket: 'T-I2' }).entries[0]!.record
      const acceptance = {
        acceptanceId: 'acc:x',
        status: 'return' as const,
        judgedBy: 'QA-1',
        eventId: 'x',
        evidenceRefs: ['evd'],
        decidedAt: NOW,
        boundAttemptId: base.attempt.attemptId,
      }
      const releaseOk = { releaseId: 'rel:x', targetBranch: 'dev', pushOk: true, pushNote: 'pushed', releasedAt: NOW }
      const releaseFailed = { ...releaseOk, pushOk: false, pushNote: 'remote rejected' }
      const issuePaths = (record: DraftAcceptReleaseShadow): string[] => {
        const outcome = validateDraftAcceptReleaseShadow(record)
        return outcome.ok ? [] : outcome.issues.map((i) => i.path)
      }
      const withFields = (fields: Partial<DraftAcceptReleaseShadow>): DraftAcceptReleaseShadow => ({ ...base, ...fields })

      // 基线：通过闸门的 GATE_PASS 合法
      expect(validateDraftAcceptReleaseShadow(base).ok).toBe(true)

      // I2：ACCEPTED 携非通过结论 → 拒（return / need-evidence 不得记为已验收）
      expect(issuePaths(withFields({ stage: 'ACCEPTED', acceptance }))).toEqual(['acceptance.status'])
      expect(issuePaths(withFields({ stage: 'ACCEPTED', acceptance: { ...acceptance, status: 'need-evidence' } }))).toEqual(['acceptance.status'])
      // I2：ACCEPTED 无验收 / 匿名验收者 → 拒
      expect(issuePaths(withFields({ stage: 'ACCEPTED', acceptance: undefined }))).toEqual(['acceptance'])
      expect(issuePaths(withFields({ stage: 'ACCEPTED', acceptance: { ...acceptance, status: 'pass', judgedBy: 'daemon' } }))).toEqual(['acceptance.judgedBy'])
      // I2：pass / waived 记 ACCEPTED 合法
      expect(validateDraftAcceptReleaseShadow(withFields({ stage: 'ACCEPTED', acceptance: { ...acceptance, status: 'pass' } })).ok).toBe(true)
      expect(validateDraftAcceptReleaseShadow(withFields({ stage: 'ACCEPTED', acceptance: { ...acceptance, status: 'waived' } })).ok).toBe(true)

      // I2：GATE_PASS 却闸未过 → 拒
      expect(issuePaths(withFields({ gateRun: { ...base.gateRun!, exitCode: 1 } }))).toEqual(['gateRun'])
      expect(issuePaths(withFields({ gateRun: undefined }))).toEqual(['gateRun'])

      // I2：非 RELEASED 态携 pushOk=true → 拒（EXECUTION_DONE / GATE_PASS / ACCEPTED 全覆盖）
      for (const stage of ['EXECUTION_DONE', 'GATE_PASS', 'ACCEPTED'] as const) {
        expect(issuePaths(withFields({ stage, release: releaseOk, ...(stage === 'ACCEPTED' ? { acceptance: { ...acceptance, status: 'pass' } } : {}) }))).toEqual(['stage'])
      }
      // pushOk=false 的失败发布尝试可挂 GATE_PASS 留痕（合法；不是 RELEASED）
      expect(validateDraftAcceptReleaseShadow(withFields({ release: releaseFailed })).ok).toBe(true)

      // R7：RELEASED 缺验收且无具名跳过 → 拒；pushOk=false → 拒；通过验收或具名跳过 → 合法
      const releasedBase = { ...base, stage: 'RELEASED' as const, release: releaseOk }
      expect(issuePaths({ ...releasedBase })).toEqual(['acceptance'])
      expect(issuePaths({ ...releasedBase, release: releaseFailed, acceptance: { ...acceptance, status: 'pass' } })).toEqual(['release.pushOk'])
      expect(validateDraftAcceptReleaseShadow({ ...releasedBase, acceptance: { ...acceptance, status: 'pass', boundGateRunId: base.gateRun!.gateRunId } }).ok).toBe(true)
      expect(
        validateDraftAcceptReleaseShadow({
          ...releasedBase,
          explicitSkip: { skipId: 'skip:1', authorizedBy: 'PRODUCER-0', reason: 'P0 止损', auditRef: 'AUDIT-1', skippedAt: NOW },
        }).ok,
      ).toBe(true)
      expect(
        issuePaths({
          ...releasedBase,
          explicitSkip: { skipId: 'skip:1', authorizedBy: 'daemon', reason: 'P0 止损', auditRef: 'AUDIT-1', skippedAt: NOW },
        }),
      ).toEqual(['explicitSkip.authorizedBy'])
    } finally {
      ledger.close()
    }
  })

  it('3) 开关 off / 底层 kv 写被吞 → 零 shadow 写入（变异靶：默认开关或 kv 写被移除时此处必红）', () => {
    const dir = makeTempDir()
    const reportPath = path.join(dir, 'REPORT.md')
    const briefPath = path.join(dir, 'BRIEF.md')
    writeFileSync(reportPath, '# REPORT', 'utf8')
    writeFileSync(briefPath, '# BRIEF', 'utf8')

    const ledger = openLedger(path.join(dir, 'mutate-switch.sqlite'))
    try {
      // A：显式 off → 不写
      const resOff = recordHarvestShadow({
        mode: 'off',
        ledger,
        company: 'studio-dev',
        ticket: 'T-MUT-OFF',
        attempt: 1,
        workRecordId: 'wr-m1',
        deliverer: 'ENG-1',
        workspace: dir,
        briefPath,
        passed: true,
        completed: true,
        exitCode: 0,
        reportExists: true,
        reportPath,
        at: NOW,
      })
      expect(resOff).toBeUndefined()
      expect(createAcceptReleaseShadowKvStore(ledger).list({ company: 'studio-dev' }).entries).toHaveLength(0)

      // B：开关仍为缺省 shadow，但底层 kvSet 被吞（不写 kv）→ 存储层零记录可观测
      const swallowedLedger = {
        db: ledger.db,
        kvGet: (k: string) => ledger.kvGet(k),
        kvSet: () => {},
        queryEvents: (q: Parameters<Ledger['queryEvents']>[0]) => ledger.queryEvents(q),
      }
      recordHarvestShadow({
        ledger: swallowedLedger,
        company: 'studio-dev',
        ticket: 'T-MUT-NOKV',
        attempt: 1,
        workRecordId: 'wr-m2',
        deliverer: 'ENG-1',
        workspace: dir,
        briefPath,
        passed: true,
        completed: true,
        exitCode: 0,
        reportExists: true,
        reportPath,
        at: NOW,
      })
      expect(createAcceptReleaseShadowKvStore(ledger).list({ company: 'studio-dev' }).entries).toHaveLength(0)
    } finally {
      ledger.close()
    }
  })
})
