/**
 * writer-fencing —— 跨进程/跨事实源写者围栏与安全接管集成测试（ARCH-01 / P0-07）
 *
 * 模拟两个 daemon 实例共享同一 SQLite 台账 + 同一 LocalFile 平台根 + 同一公司 git 仓库：
 *   1. 默认拒绝第二写者；TTL 过期后新写者 B 接管（token 1 → 2）；
 *   2. Stale writer A 对 SQLite / 平台网关 / 公司 git（company-write 与 reports-commit）
 *      的全部写入均被 fail-closed 拒绝，零副作用；
 *   3. 平台根 `.meta/writer-fence.json` 与公司仓 `StudioNext-Fence-Token` 高水位防线：
 *      即便旧写者绕过本地 SQLite 检查，目标端高水位仍拒旧代次；
 *   4. 接管后新写者 B 写入全通，且在途接管与同单挂单重放零重复副作用；
 *   5. 回执未知（commit 已推进 HEAD 但响应丢失 / 平台写副作用后抛超时异常）：
 *      不回滚历史、不伪造成功、不盲重放，落明确 RECEIPT_UNKNOWN 审计；同单重放幂等收敛。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FlowPlatform } from '@studio-next/contract'
import { createLocalPlatform } from '@studio-next/localplatform'
import { openLedgerWriter } from '@studio-next/store'
import { wireGatedPlatform } from '../../../src/assembly/platform/wire.ts'
import { DEMO_SNAPSHOT } from '../../../src/assembly/demo/demo-snapshot.ts'
import { daemonIdentity, GATEWAY_SECRET_ENV, parseDaemonConfig } from '../../../src/assembly/serve/config.ts'
import { createReportsCommitFace } from '../../../src/assembly/serve/reports-commit.ts'
import { applyOrgChangeOrder } from '../../../src/engine/company-commit/index.ts'
import { createCompanyWriteFace } from '../../../src/engine/company-write/runtime.ts'
import { createGitCommitFence } from '../../../src/engine/fencing/git-fence.ts'
import {
  createPlatformWriteFence,
  readPlatformFenceHighWater,
} from '../../../src/engine/fencing/platform-fence.ts'
import { takeOverRunningWorkRecords } from '../../../src/engine/harvest/inflight-takeover.ts'
import { makeUlid } from '../../../src/engine/tools/id.ts'

const SECRET_TEXT = '0123456789abcdef0123456789abcdef'
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeWorkspace(): { root: string; db: string; platformDir: string; companyDir: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'sn-arch01-fencing-'))
  tempDirs.push(root)
  const db = path.join(root, 'ledger.sqlite')
  const platformDir = path.join(root, 'platform')
  const companyDir = path.join(root, 'company')
  mkdirSync(path.join(companyDir, 'departments', '工程部'), { recursive: true })
  mkdirSync(path.join(companyDir, 'reports', '工程部'), { recursive: true })
  writeFileSync(path.join(companyDir, 'org-config.yaml'), 'company:\n  name: demo\n', 'utf8')
  git(companyDir, ['init', '--quiet'])
  git(companyDir, ['config', 'user.email', 'daemon@localhost'])
  git(companyDir, ['config', 'user.name', 'StudioNext daemon'])
  git(companyDir, ['add', '-A'])
  git(companyDir, ['commit', '--quiet', '-m', 'baseline'])
  return { root, db, platformDir, companyDir }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
}

function commitCount(companyDir: string): number {
  return Number(git(companyDir, ['rev-list', '--count', 'HEAD']))
}

function makeOrder(orderId: string, content: string): Record<string, unknown> {
  return {
    orderId,
    summary: `组织调整 ${orderId}`,
    decidedBy: 'P-CEO',
    decidedAt: '2026-11-28T10:00:00Z',
    recordRefs: ['REC-LIFE-08#evt-0001'],
    ops: [{ kind: 'upsert-file', path: 'departments/工程部/roster.md', content }],
  }
}

function makeServeConfig(root: string, db: string, platformDir: string, companyDir: string) {
  return parseDaemonConfig(
    [
      `rootDir: ${root}`,
      `db: ${db}`,
      'company: demo',
      'platform: localfile',
      `platformDir: ${platformDir}`,
      `companyDir: ${companyDir}`,
      '',
    ].join('\n'),
  )
}

describe('双 daemon 实例跨事实源围栏与安全接管（SQLite + LocalFile + Company Git）', () => {
  it('活写者 A 拒第二写者 B；TTL 过期 B 接管（token 1→2）；stale A 三源全拒零副作用；B 接管全通无重放副作用', async () => {
    const { root, db, platformDir, companyDir } = makeWorkspace()
    const config = makeServeConfig(root, db, platformDir, companyDir)
    const identity = daemonIdentity(config, DEMO_SNAPSHOT, { env: { [GATEWAY_SECRET_ENV]: SECRET_TEXT } })

    let now = 1_795_000_000_000
    const clock = (): number => now
    const alive = (): boolean => true // 模拟 A 分区/卡死但进程仍在

    // 1. Daemon A 启动并拿到 token=1
    const ledgerA = openLedgerWriter(db, 'daemon-A', { ttlMs: 5_000, clock, pid: 5001, isPidAlive: alive })
    expect(ledgerA.writerFence.currentGrant().token).toBe(1)

    // Daemon B 在 A 有效期内启动 → 默认拒启（STALL/writer-lease-held）
    expect(() => openLedgerWriter(db, 'daemon-B', { ttlMs: 5_000, clock, pid: 5002, isPidAlive: alive })).toThrow(
      /STALL\/writer-lease-held/,
    )

    const rawPlatformA = createLocalPlatform(platformDir, { now: () => new Date(clock()).toISOString() })
    await rawPlatformA.fields.provision({
      fields: { dept: '部门' },
      states: ['新单', '已派发', '证据就绪'],
      stateFlow: { 新单: ['已派发'], 已派发: ['证据就绪'] },
    })

    const platformA = wireGatedPlatform(rawPlatformA, config, identity, clock, () => {}, {
      fence: createPlatformWriteFence({
        verifier: ledgerA.writerFence,
        platformRoot: platformDir,
        ledger: ledgerA,
        company: 'demo',
        dept: 'departments/工程部',
        clock,
      }),
    })
    const companyWriteA = createCompanyWriteFace({
      companyDir,
      company: 'demo',
      dept: 'departments/工程部',
      ledger: ledgerA,
      clock,
      makeId: makeUlid,
    })
    const reportsCommitA = createReportsCommitFace({
      companyDir,
      fence: createGitCommitFence(ledgerA.writerFence),
      log: () => {},
      now: clock,
    })

    // 2. A 在合法代次 token=1 下三源写入全部成功
    const issue1 = await platformA.issues.create({ title: 'A 创建的单', type: 'task', level: 1 })
    expect(readPlatformFenceHighWater(platformDir)).toMatchObject({ highWaterToken: 1, owner: 'daemon-A' })

    const order1 = makeOrder('ORG-2026-0101', '# roster v1\n')
    const commit1 = await companyWriteA.submit(order1)
    expect(commit1.ok).toBe(true)
    expect(commit1.status).toBe('committed')
    expect(git(companyDir, ['log', '-1', '--format=%B'])).toContain('StudioNext-Fence-Token: 1')

    // 模拟 A 留下一条运行中工时单（供 B 接管时验证幂等收口）
    ledgerA.insertWorkRecord({
      id: makeUlid(now),
      issue: issue1.id,
      person_id: 'P1',
      executor: 'dsh',
      started_at: now,
      attempt: 1,
      status: 'running',
    })

    // 3. TTL 过期（模拟 A 冻结/分区）→ Daemon B 安全接管拿 token=2
    now += 6_000
    const ledgerB = openLedgerWriter(db, 'daemon-B', { ttlMs: 5_000, clock, pid: 5002, isPidAlive: alive })
    try {
      expect(ledgerB.writerFence.currentGrant().token).toBe(2)

      // 接管在途工时单（幂等：二次调用零重复副作用）
      const tk1 = takeOverRunningWorkRecords(ledgerB, clock())
      expect(tk1.takenOver).toBe(1)
      const tk2 = takeOverRunningWorkRecords(ledgerB, clock())
      expect(tk2.takenOver).toBe(0)

      const rawPlatformB = createLocalPlatform(platformDir, { now: () => new Date(clock()).toISOString() })
      const platformB = wireGatedPlatform(rawPlatformB, config, identity, clock, () => {}, {
        fence: createPlatformWriteFence({
          verifier: ledgerB.writerFence,
          platformRoot: platformDir,
          ledger: ledgerB,
          company: 'demo',
          dept: 'departments/工程部',
          clock,
        }),
      })
      const companyWriteB = createCompanyWriteFace({
        companyDir,
        company: 'demo',
        dept: 'departments/工程部',
        ledger: ledgerB,
        clock,
        makeId: makeUlid,
      })
      const reportsCommitB = createReportsCommitFace({
        companyDir,
        fence: createGitCommitFence(ledgerB.writerFence),
        log: () => {},
        now: clock,
      })

      // 4. Stale writer A 尝试写 SQLite / 平台网关 / company-write / reports-commit → 全部被拒、零副作用
      const commitsBeforeStale = commitCount(companyDir)
      const issuesBeforeStale = (await rawPlatformB.issues.list({})).length

      expect(() => ledgerA.kvSet('stale.key', 'bad')).toThrow(/STALL\/writer-fence-stale/)
      expect(() => ledgerA.writerFence.renew()).toThrow(/STALL\/writer-fence-stale/)
      await expect(platformA.issues.create({ title: 'stale-A 单', type: 'task', level: 1 })).rejects.toMatchObject({
        category: 'STALL',
        subcause: 'writer-fence-stale',
      })
      await expect(platformA.issues.transition(issue1.id, '已派发')).rejects.toMatchObject({
        category: 'STALL',
        subcause: 'writer-fence-stale',
      })
      const staleOrder = await companyWriteA.submit(makeOrder('ORG-2026-0102', '# stale\n'))
      expect(staleOrder.ok).toBe(false)
      expect(staleOrder.status).toBe('rejected')
      expect(staleOrder.subcause).toBe('writer-fence-stale')

      writeFileSync(path.join(companyDir, 'reports', '工程部', '2026-11-28-r1.md'), 'report-1\n', 'utf8')
      const staleReport = await reportsCommitA.commitPending()
      expect(staleReport.status).toBe('blocked')
      expect(staleReport.reason).toContain('writer-fence-rejected')
      expect(git(companyDir, ['diff', '--cached', '--name-only'])).toBe('')

      // 确认 stale A 零副作用
      expect(ledgerB.kvGet('stale.key')).toBeNull()
      expect((await rawPlatformB.issues.list({})).length).toBe(issuesBeforeStale)
      expect((await rawPlatformB.issues.get(issue1.id)).state).toBe('新单')
      expect(commitCount(companyDir)).toBe(commitsBeforeStale)

      // 5. 新写者 B 三源写入成功（高水位推进到 2，且重放 order1 幂等零重复 commit）
      await platformB.issues.transition(issue1.id, '已派发')
      expect((await rawPlatformB.issues.get(issue1.id)).state).toBe('已派发')
      expect(readPlatformFenceHighWater(platformDir)).toMatchObject({ highWaterToken: 2, owner: 'daemon-B' })

      // 先清掉未提交的测试报表脏文件，验证 B 的 org-change 挂单幂等重放 + 新单提交（token=2）
      rmSync(path.join(companyDir, 'reports', '工程部', '2026-11-28-r1.md'))
      const commitsBeforeReplay = commitCount(companyDir)
      const replayed = await companyWriteB.submit(order1)
      expect(replayed.ok).toBe(true)
      expect(replayed.status).toBe('replayed')
      expect(commitCount(companyDir)).toBe(commitsBeforeReplay)

      const committedB = await companyWriteB.submit(makeOrder('ORG-2026-0103', '# roster v2 by B\n'))
      expect(committedB.ok).toBe(true)
      expect(committedB.status).toBe('committed')
      expect(git(companyDir, ['log', '-1', '--format=%B'])).toContain('StudioNext-Fence-Token: 2')

      // 再写入报表文件并由 B 的 reportsCommit 提交（token=2）
      writeFileSync(path.join(companyDir, 'reports', '工程部', '2026-11-28-r1.md'), 'report-1\n', 'utf8')
      const reportB = await reportsCommitB.commitPending()
      expect(reportB.status).toBe('committed')
      expect(git(companyDir, ['log', '-1', '--format=%B'])).toContain('StudioNext-Fence-Token: 2')

      // 平台根高水位独立拒旧代次（即便绕过 SQLite 校验）
      const spoofedPlatform = wireGatedPlatform(rawPlatformB, config, identity, clock, () => {}, {
        fence: createPlatformWriteFence({
          verifier: {
            currentGrant: () => ledgerA.writerFence.currentGrant(),
            assertCurrent: () => ledgerA.writerFence.currentGrant(), // 故意绕过 SQLite 校验，仅靠平台根高水位拦截
            renew: () => ledgerA.writerFence.currentGrant(),
            isReleased: () => false,
          },
          platformRoot: platformDir,
          clock,
        }),
      })
      await expect(spoofedPlatform.issues.create({ title: '绕过SQLite的旧代次', type: 'task', level: 1 })).rejects.toMatchObject({
        category: 'EXTERNAL_REJECT',
        subcause: 'gw-fence-stale',
      })
    } finally {
      ledgerA.close()
      ledgerB.close()
    }
  })

  it('目标 git 仓历史高水位独立拒旧代次；挂单 commit 回执未知留痕且同单重放幂等收敛无重复 commit', async () => {
    const { root, db, platformDir, companyDir } = makeWorkspace()
    let now = 1_795_000_100_000
    const clock = (): number => now
    const alive = (): boolean => true

    const ledgerA = openLedgerWriter(db, 'daemon-A', { ttlMs: 5_000, clock, pid: 6001, isPidAlive: alive })
    const order1 = makeOrder('ORG-2026-0201', '# v1\n')
    const order2 = makeOrder('ORG-2026-0202', '# v2\n')
    const order3 = makeOrder('ORG-2026-0203', '# v3\n')

    // 1. A 提交 order1，但注入「commit 已落盘但响应丢失」
    const companyWriteA = createCompanyWriteFace({
      companyDir,
      company: 'demo',
      dept: 'departments/工程部',
      ledger: ledgerA,
      clock,
      makeId: makeUlid,
      fence: createGitCommitFence(ledgerA.writerFence, {
        afterCommitHook: () => {
          throw new Error('simulated IPC response dropped after git commit')
        },
      }),
    })
    const headBefore = git(companyDir, ['rev-parse', 'HEAD'])
    const unknownOutcome = await companyWriteA.submit(order1)
    expect(unknownOutcome.ok).toBe(false)
    expect(unknownOutcome.status).toBe('rejected')
    expect(unknownOutcome.subcause).toBe('company-commit/receipt-unknown')
    expect(unknownOutcome.rollback).toBe('none')
    expect(unknownOutcome.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(unknownOutcome.commit).not.toBe(headBefore)
    const landedCommit = unknownOutcome.commit!

    // 台账中必须存在明确 RECEIPT_UNKNOWN 审计事件
    const escalates = ledgerA.queryEvents({ company: 'demo' }).filter((e) => e.event === 'ESCALATE')
    expect(escalates.some((e) => e.note?.includes('COMPANY_COMMIT;RECEIPT_UNKNOWN;ORG-2026-0201'))).toBe(true)

    // 2. TTL 过期 → B 接管（token=2）并重放 order1 → 幂等命中原 commit，零重复提交
    now += 6_000
    const ledgerB = openLedgerWriter(db, 'daemon-B', { ttlMs: 5_000, clock, pid: 6002, isPidAlive: alive })
    try {
      const commitsAfterUnknown = commitCount(companyDir)
      const companyWriteB = createCompanyWriteFace({
        companyDir,
        company: 'demo',
        dept: 'departments/工程部',
        ledger: ledgerB,
        clock,
        makeId: makeUlid,
      })
      const reconciled = await companyWriteB.submit(order1)
      expect(reconciled.ok).toBe(true)
      expect(reconciled.status).toBe('replayed')
      expect(reconciled.commit).toBe(landedCommit)
      expect(commitCount(companyDir)).toBe(commitsAfterUnknown)

      // B 提交 order2（token=2）→ 推进公司仓历史高水位至 2
      const committed2 = await companyWriteB.submit(order2)
      expect(committed2.ok).toBe(true)
      expect(committed2.status).toBe('committed')
      expect(git(companyDir, ['log', '-1', '--format=%B'])).toContain('StudioNext-Fence-Token: 2')

      // 绕过 SQLite 校验、强行以旧代次 token=1 调 applyOrgChangeOrder → git log 高水位拒写
      await expect(
        applyOrgChangeOrder(companyDir, order3, {
          fence: {
            assertCurrent: () => ({ token: 1, leaseId: 'spoof-1', owner: 'daemon-A' }),
          },
        }),
      ).rejects.toMatchObject({
        category: 'EXTERNAL_REJECT',
        subcause: 'company-commit/fence-stale',
      })
      expect(git(companyDir, ['status', '--porcelain'])).toBe('')
    } finally {
      ledgerA.close()
      ledgerB.close()
    }
    void platformDir
    void root
  })

  it('平台网关写副作用后响应丢失：不伪造成功、落 RECEIPT_UNKNOWN 审计事件', async () => {
    const { root, db, platformDir, companyDir } = makeWorkspace()
    const config = makeServeConfig(root, db, platformDir, companyDir)
    const identity = daemonIdentity(config, DEMO_SNAPSHOT, { env: { [GATEWAY_SECRET_ENV]: SECRET_TEXT } })
    const now = 1_795_000_200_000
    const clock = (): number => now

    const ledger = openLedgerWriter(db, 'daemon-receipt', { ttlMs: 10_000, clock })
    try {
      const inner = createLocalPlatform(platformDir, { now: () => new Date(clock()).toISOString() })
      await inner.fields.provision({
        fields: { dept: '部门' },
        states: ['新单', '已派发'],
        stateFlow: { 新单: ['已派发'] },
      })
      const created = await inner.issues.create({ title: '回执未知测试单', type: 'task', level: 1 })

      // 模拟平台迁移已经落盘但网络响应超时丢失
      const flakyPlatform: FlowPlatform = {
        ...inner,
        issues: {
          ...inner.issues,
          transition: async (id, toState) => {
            await inner.issues.transition(id, toState)
            throw new Error('ETIMEDOUT response lost after platform write')
          },
        },
      }
      const auditHits: Array<{ op: string; fenceToken: number; eventId: string | null }> = []
      const gated = wireGatedPlatform(flakyPlatform, config, identity, clock, () => {}, {
        fence: createPlatformWriteFence({
          verifier: ledger.writerFence,
          platformRoot: platformDir,
          ledger,
          company: 'demo',
          dept: 'departments/工程部',
          clock,
          onReceiptUnknownAudit: (info) =>
            auditHits.push({ op: info.op, fenceToken: info.fenceToken, eventId: info.eventId }),
        }),
      })

      await expect(gated.issues.transition(created.id, '已派发')).rejects.toThrow(/ETIMEDOUT/)
      // 外部副作用确实已发生，但调用方未收到假成功且落了可审计 RECEIPT_UNKNOWN 事件
      expect((await inner.issues.get(created.id)).state).toBe('已派发')
      expect(auditHits.length).toBe(1)
      expect(auditHits[0]).toMatchObject({ op: 'issues.transition', fenceToken: 1 })
      expect(auditHits[0]?.eventId).toBeTruthy()
      const auditEvents = ledger.queryEvents({ company: 'demo', issue: created.id })
      expect(auditEvents.some((e) => e.event === 'ESCALATE' && e.note?.includes('RECEIPT_UNKNOWN;platform;op=issues.transition'))).toBe(true)
    } finally {
      ledger.close()
    }
  })

  it('reports-commit 回执未知时保留已提交 HEAD 并记录 RECEIPT_UNKNOWN，不重写历史', async () => {
    const { db, companyDir } = makeWorkspace()
    const ledger = openLedgerWriter(db, 'daemon-rep', { ttlMs: 10_000 })
    try {
      const logs: string[] = []
      writeFileSync(path.join(companyDir, 'reports', '工程部', '2026-11-28-loss.md'), 'loss-test\n', 'utf8')
      const headBefore = git(companyDir, ['rev-parse', 'HEAD'])
      const face = createReportsCommitFace({
        companyDir,
        fence: createGitCommitFence(ledger.writerFence, {
          afterCommitHook: () => {
            throw new Error('simulated stdout lost after report commit')
          },
        }),
        log: (line) => logs.push(line),
      })
      const res = await face.commitPending()
      expect(res.status).toBe('error')
      expect(res.reason).toContain('receipt-unknown')
      expect(res.commit).toMatch(/^[0-9a-f]{40}$/)
      expect(res.commit).not.toBe(headBefore)
      expect(git(companyDir, ['rev-parse', 'HEAD'])).toBe(res.commit)
      expect(logs.some((l) => l.includes('RECEIPT_UNKNOWN'))).toBe(true)
    } finally {
      ledger.close()
    }
  })
})
