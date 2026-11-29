/**
 * ARCH-02 R3 门户止损切片 · I6 宿主/平台不可达只读测试
 *
 * 覆盖：
 *   1. 宿主不可达 → 生产面 read-only(host_unreachable)：
 *      - 平台写（createGatedPlatform / wireGatedPlatform）= 0
 *      - 公司 git 写（company-write / reports-commit）= 0
 *      - 合并跑 git push = 0；已发生事件 GATE_PASS / MERGE / CLOSE = 0
 *      - 门户全部写接口（3 条）返回 503 read-only；监控面写接口返回 503；只读面全部 200
 *      - 事件/审计留痕（WRITE_MODE;READ_ONLY / RECONCILE_FAILED / RECOVERED）
 *   2. 恢复必须先经 takeover_reconcile 对账（对账失败保持只读，直接恢复被拒），通过后才恢复写；
 *   3. 引擎 tick 集成：collectPhase 探测平台不可达自动切只读，平台恢复后经 takeover_reconcile 自动对账恢复；
 *   4. daemon_kv 写态损坏 fail-closed 降级为只读。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRegistry } from '@studio-next/adapters'
import type { CompanySnapshot, FlowPlatform, PersonRef } from '@studio-next/contract'
import { DEFAULT_FLOW_TABLE } from '@studio-next/core'
import { CONTROL_TICKET, createGateway } from '@studio-next/gateway'
import { createLocalPlatform } from '@studio-next/localplatform'
import { createPanelApp } from '@studio-next/panel'
import type { ChatPanelTransport } from '@studio-next/panel/chat'
import { openLedger, openLedgerWriter, verifyEventsChain } from '@studio-next/store'
import { createPortalData } from '../../../src/assembly/portal/data.ts'
import { createPortalApp } from '../../../src/assembly/portal/server.ts'
import { createReportsCommitFace } from '../../../src/assembly/serve/reports-commit.ts'
import { createServeWriteMode, createServeWriteModeReconciler } from '../../../src/assembly/serve/write-mode/face.ts'
import { createCompanyWriteFace } from '../../../src/engine/company-write/runtime.ts'
import { ENGINE_CONFIG_DEFAULTS, createEngine } from '../../../src/engine/engine.ts'
import { createFakeAdapter, createFakePlatform } from '../../../src/engine/fakes.ts'
import { createGitCommitFence } from '../../../src/engine/fencing/git-fence.ts'
import {
  readPersistedWriteMode,
  WRITE_MODE_KV_KEY,
  WriteModeController,
} from '../../../src/engine/fencing/write-mode.ts'
import { createDefaultGateRunner } from '../../../src/engine/gate.ts'
import { createDefaultAssembler } from '../../../src/engine/prompt-assembly.ts'
import { createGatedPlatform } from '../../../src/engine/tools/gated-platform.ts'
import { makeUlid } from '../../../src/engine/tools/id.ts'
import { runRecycleTransitions, type WorkRecycleHost } from '../../../src/engine/work/transition.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    if (d !== undefined) rmSync(d, { recursive: true, force: true })
  }
})

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
}

function makeGitCompany(root: string): string {
  const companyDir = path.join(root, 'company')
  mkdirSync(path.join(companyDir, 'departments', '工程部'), { recursive: true })
  mkdirSync(path.join(companyDir, 'reports', '工程部'), { recursive: true })
  writeFileSync(path.join(companyDir, 'org-config.yaml'), 'company:\n  name: studio-dev\n', 'utf8')
  git(companyDir, ['init', '--quiet'])
  git(companyDir, ['config', 'user.email', 'daemon@localhost'])
  git(companyDir, ['config', 'user.name', 'StudioNext daemon'])
  git(companyDir, ['add', '-A'])
  git(companyDir, ['commit', '--quiet', '-m', 'baseline'])
  return companyDir
}

function makeCompanySnapshot(slug: string): CompanySnapshot {
  return {
    slug,
    name: `Company ${slug}`,
    level: 3,
    platform: { platform: 'localfile' },
    departments: [{ path: 'departments/工程部', name: '工程部', leader: 'ENG-0', level: 3, functions: ['研发'], lanes: ['main'], relations: [], parent: null }],
    people: [
      { id: 'PRIME-0', name: '宰相', login: 'prime', level: 8, dept: 'departments/工程部', role: '宰相' },
      { id: 'ENG-1', name: '工程师', login: 'eng1', level: 3, dept: 'departments/工程部', role: '研发' },
    ],
    workflows: [],
    jobs: [],
  } as unknown as CompanySnapshot
}

describe('ARCH-02 I6: 宿主不可达只读禁写与 takeover_reconcile 对账恢复', () => {
  it('宿主不可达窗口内：平台写=0、公司 git=0、push=0、GATE_PASS/MERGE/CLOSE=0、门户/面板写 503、只读 200；对账后恢复写', async () => {
    const dir = makeTempDir('arch02-i6-full-')
    const prodRoot = path.join(dir, 'platform')
    const companyDir = makeGitCompany(dir)
    const dbPath = path.join(dir, 'prod.db')
    const ledger = openLedgerWriter(dbPath, 'daemon-i6', { ttlMs: 30_000 })

    const underlying = createLocalPlatform(prodRoot)
    const seeded = await underlying.issues.create({ title: 'T-I6', description: 'prod', type: 'feature', dept: 'departments/工程部', level: 3 })
    let underlyingWrites = 0
    const spyPlatform: FlowPlatform = {
      ...underlying,
      issues: {
        ...underlying.issues,
        create: async (...a) => { underlyingWrites += 1; return underlying.issues.create(...a) },
        transition: async (...a) => { underlyingWrites += 1; return underlying.issues.transition(...a) },
        setField: async (...a) => { underlyingWrites += 1; return underlying.issues.setField(...a) },
      },
      comments: {
        ...underlying.comments,
        add: async (...a) => { underlyingWrites += 1; return underlying.comments.add(...a) },
      },
    }

    let now = 1_796_000_000_000
    const clock = (): number => now
    const wm = new WriteModeController({
      owner: 'daemon-i6',
      leaseId: 'lease-i6',
      ledger,
      company: 'studio-dev',
      dept: 'departments/工程部',
      actor: 'daemon',
      clock,
    })

    const gateway = createGateway({
      secret: new TextEncoder().encode('arch02-i6-test-secret-key-at-least-32-bytes!'),
      clock,
      ticket: CONTROL_TICKET,
      ctx: { company: 'studio-dev', dept: '工程部', role: 'daemon', level: 9 },
      author: 'daemon',
    })
    const gated = createGatedPlatform(spyPlatform, gateway, {
      ctx: { company: 'studio-dev', dept: '工程部', role: 'daemon', level: 9 },
      author: 'daemon',
      writeMode: wm,
    })

    const companyWrite = createCompanyWriteFace({
      companyDir,
      company: 'studio-dev',
      dept: 'departments/工程部',
      ledger,
      clock,
      makeId: makeUlid,
      writeMode: wm,
    })
    const reportsCommit = createReportsCommitFace({
      companyDir,
      fence: createGitCommitFence(ledger.writerFence, { writeMode: wm }),
      log: () => {},
      now: clock,
    })

    let chatWrites = 0
    const chatTransport: ChatPanelTransport = {
      listRooms: async () => [{ roomId: 'room-1', kind: 'broadcast', name: '大厅', memberIds: ['PRIME-0', 'ENG-1'], headRoomSeq: 1 }],
      inbox: async () => ({ actorId: 'PRIME-0', unread: 0, mentions: 0, pendingWakeIds: [], rooms: [{ roomId: 'room-1', unread: 0, pendingWakes: 0 }] }),
      listMessages: async () => ({ items: [], nextCursor: null, hasMore: false }),
      sendMessage: async () => { chatWrites += 1; return { seq: 1, roomSeq: 1, messageId: 'm1', replayed: false } },
      read: async () => { chatWrites += 1; return { roomId: 'room-1', actorId: 'PRIME-0', lastReadRoomSeq: 1, unread: 0, replayed: false } },
    }
    const portalData = createPortalData({
      company: makeCompanySnapshot('studio-dev'),
      companyDir,
      mission: 'i6 mission',
      platformRoot: prodRoot,
      ledger,
      chatStats: async () => ({ available: true, rooms: 1, messages: 1 }),
    })
    const portal = createPortalApp({
      data: portalData,
      chat: { transport: chatTransport, defaultActorId: 'PRIME-0' },
      version: '0.1.0-test',
      security: { allowedOrigins: ['http://127.0.0.1:8800'] },
    })
    const panel = createPanelApp({
      openLedger: () => ledger,
      chat: { transport: chatTransport, defaultActorId: 'PRIME-0' },
    })

    try {
      // —— 1) 宿主不可达：切换 read-only(host_unreachable) ——
      wm.markHostUnreachable(now, 'platform socket timeout 5000ms')
      expect(wm.isReadOnly()).toBe(true)
      expect(readPersistedWriteMode(ledger)).toMatchObject({ mode: 'read-only', reason: 'host_unreachable' })

      const commitsBefore = Number(git(companyDir, ['rev-list', '--count', 'HEAD']))
      let pushCalls = 0

      // (a) 平台全部写口被拒，底层写 = 0
      await expect(gated.issues.transition(seeded.id, '已交付')).rejects.toThrow(/write-mode-read-only:host_unreachable/)
      await expect(gated.issues.create({ title: 'x', description: '', type: 'feature', dept: 'departments/工程部', level: 3 })).rejects.toThrow(/write-mode-read-only:host_unreachable/)
      await expect(gated.comments.add(seeded.id, { author: 'daemon', body: 'hi', signature: '' })).rejects.toThrow(/write-mode-read-only:host_unreachable/)
      expect(underlyingWrites).toBe(0)

      // (b) 公司 git 写口（company-write + reports-commit）均被拒，commit = 0
      const orgOrder = {
        orderId: 'ORG-I6-01',
        summary: '只读态禁写测试',
        decidedBy: 'PRIME-0',
        decidedAt: '2026-11-29T10:00:00Z',
        recordRefs: ['REC-LIFE-08#evt-i6'],
        ops: [{ kind: 'upsert-file', path: 'departments/工程部/i6.md', content: 'blocked\n' }],
      }
      const orgRes = await companyWrite.submit(orgOrder)
      expect(orgRes.ok).toBe(false)
      expect(orgRes.subcause).toBe('write-mode-read-only:host_unreachable')

      writeFileSync(path.join(companyDir, 'reports', '工程部', 'i6-rep.md'), 'report\n', 'utf8')
      const repRes = await reportsCommit.commitPending()
      expect(repRes.status).toBe('blocked')
      expect(repRes.reason).toContain('write-mode-read-only:host_unreachable')
      expect(Number(git(companyDir, ['rev-list', '--count', 'HEAD']))).toBe(commitsBefore)

      // (c) git push = 0
      const pushRes = await wm.pushGuarded('company-git-push', async () => { pushCalls += 1; return { ok: true, note: 'ok' } })
      expect(pushRes.ok).toBe(false)
      expect(pushCalls).toBe(0)

      // (d) 已发生事件 GATE_PASS / MERGE / CLOSE = 0（含 recycle CLOSE 守卫）
      const occurredCountBefore = ledger.queryEvents().filter((e) => e.event === 'GATE_PASS' || e.event === 'MERGE' || e.event === 'CLOSE').length
      for (const evName of ['GATE_PASS', 'MERGE', 'CLOSE'] as const) {
        expect(() => wm.assertEventAllowed(evName)).toThrow(/write-mode-read-only:host_unreachable/)
        const res = wm.appendEventGuarded(ledger, {
          id: makeUlid(now + 10),
          ts: now + 10,
          company: 'studio-dev',
          issue: seeded.id,
          event: evName,
          actor: 'daemon',
          attempt: 1,
          level: 3,
          dept: 'departments/工程部',
          tokens: { input: 0 },
          note: 'blocked',
        })
        expect(res.ok).toBe(false)
      }
      let laneReleased = false
      let wkeyRevoked = false
      const recycleErrors: string[] = []
      const recycleHost: WorkRecycleHost = {
        platform: gated,
        syncMirror: () => {},
        emit: () => { throw new Error('must not emit CLOSE') },
        attemptOf: () => 1,
        now: clock,
        flowOf: () => DEFAULT_FLOW_TABLE['L1'],
        errors: recycleErrors,
        actionResults: [],
        onMutation: () => {},
        defaultLane: 'main',
        releaseLane: () => { laneReleased = true },
        revokeCredential: () => { wkeyRevoked = true; return true },
        assertWritable: (op) => { wm.assertWritable(op) },
      }
      const recycled = await runRecycleTransitions(recycleHost, [{ type: 'recycle', ticket: seeded.id, code: 'LANE_RELEASE' }])
      expect(recycled).toBe(0)
      expect(laneReleased).toBe(false)
      expect(wkeyRevoked).toBe(false)
      expect(recycleErrors[0]).toContain('write-mode-read-only:host_unreachable')
      expect(ledger.queryEvents().filter((e) => e.event === 'GATE_PASS' || e.event === 'MERGE' || e.event === 'CLOSE').length).toBe(occurredCountBefore)

      // (e) 门户 3 条写路由 + 监控面写路由一律 503 read-only；只读面 200
      const pHealth = await portal.request('/api/health')
      expect(pHealth.status).toBe(200)
      expect(await pHealth.json()).toMatchObject({ ok: true, readOnly: true, writeMode: { mode: 'read-only', reason: 'host_unreachable' } })

      const mHealth = await panel.request('/api/health')
      expect(mHealth.status).toBe(200)
      expect(await mHealth.json()).toMatchObject({ ok: true, readOnly: true, writeMode: { mode: 'read-only', reason: 'host_unreachable' } })

      for (const [p, body] of [
        ['/api/console/send', { person: 'ENG-1', roomId: 'room-1', text: '@ENG-1 问进度' }],
        ['/api/chat/send', { roomId: 'room-1', senderId: 'PRIME-0', body: 'hello' }],
        ['/api/chat/read', { roomId: 'room-1', actorId: 'PRIME-0', upToRoomSeq: 1 }],
      ] as const) {
        const res = await portal.request(p, {
          method: 'POST',
          headers: { origin: 'http://127.0.0.1:8800', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status, p).toBe(503)
        expect(await res.json()).toMatchObject({ ok: false, error: { code: 'read-only', reason: 'host_unreachable' } })
      }
      const panelChatPost = await panel.request('/api/chat/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId: 'room-1', senderId: 'PRIME-0', body: 'hi' }),
      })
      expect(panelChatPost.status).toBe(503)
      expect(chatWrites).toBe(0)

      // 只读面保持 200
      for (const ro of ['/', '/tickets', '/org', '/reports', '/api/health', '/api/stats', '/api/tickets', '/api/org', '/api/reports', '/api/chat/rooms']) {
        expect((await portal.request(ro)).status, ro).toBe(200)
      }

      // —— 2) 恢复必须先经 takeover_reconcile 对账 ——
      // 未先进入 takeover_reconcile 直接 completeReconcile → 必拒
      const directRecon = await wm.completeReconcile(async () => ({ ok: true, detail: 'bypass' }), now + 500)
      expect(directRecon.ok).toBe(false)
      expect(wm.isReadOnly()).toBe(true)

      // 进入 takeover_reconcile 后仍然禁写
      wm.beginTakeoverReconcile(now + 1000, 'host reachable, reconciling')
      await expect(gated.issues.transition(seeded.id, '已交付')).rejects.toThrow(/write-mode-read-only:takeover_reconcile/)
      expect(underlyingWrites).toBe(0)

      // 对账失败保持只读 + 留审计
      const badRecon = await wm.completeReconcile(async () => ({ ok: false, detail: 'chain check failed' }), now + 1100)
      expect(badRecon.ok).toBe(false)
      expect(wm.isReadOnly()).toBe(true)

      // 对账通过 → 恢复 read-write
      const okRecon = await wm.completeReconcile(async () => {
        const chain = verifyEventsChain(ledger.db)
        const got = await gated.issues.get(seeded.id)
        return { ok: chain.events >= 0 && got.id === seeded.id, detail: `events=${String(chain.events)}` }
      }, now + 1200)
      expect(okRecon.ok).toBe(true)
      expect(wm.isReadOnly()).toBe(false)
      expect(readPersistedWriteMode(ledger)).toEqual({ mode: 'read-write' })

      // 恢复后写路径全通
      await gated.issues.transition(seeded.id, '已交付')
      expect(underlyingWrites).toBe(1)
      const repOk = await reportsCommit.commitPending()
      expect(repOk.status).toBe('committed')
      const orgOk = await companyWrite.submit(orgOrder)
      expect(orgOk.ok).toBe(true)
      expect(orgOk.status).toBe('committed')
      const portalOk = await portal.request('/api/console/send', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:8800', 'content-type': 'application/json' },
        body: JSON.stringify({ person: 'ENG-1', roomId: 'room-1', text: '@ENG-1 恢复后正常消息' }),
      })
      expect(portalOk.status).toBe(200)
      expect(chatWrites).toBe(1)

      // 审计留痕检查（无新增事件词：全部经 ESCALATE + 内存审计轨）
      const escalates = ledger.queryEvents({ company: 'studio-dev' }).filter((e) => e.event === 'ESCALATE').map((e) => e.note ?? '')
      expect(escalates.some((n) => n.includes('WRITE_MODE;READ_ONLY;reason=host_unreachable'))).toBe(true)
      expect(escalates.some((n) => n.includes('WRITE_MODE;RECONCILE_FAILED'))).toBe(true)
      expect(escalates.some((n) => n.includes('WRITE_MODE;RECOVERED'))).toBe(true)
      expect(wm.auditTrail().some((a) => a.action === 'blocked')).toBe(true)
    } finally {
      ledger.close()
    }
  })

  it('引擎 tick 集成：采集探测平台不可达自动切 read-only(host_unreachable)，恢复后经 takeover_reconcile 自动对账恢复', async () => {
    const dir = makeTempDir('arch02-i6-engine-')
    const ledger = openLedger(path.join(dir, 'eng.db'))
    let now = 1_796_100_000_000
    const clock = (): number => { now += 1000; return now }
    let platformDown = true
    const inner = createFakePlatform({ now: () => new Date(now).toISOString() })
    await inner.issues.create({ title: 'T-ENG', type: 'task', level: 1, assignee: 'ENG-1', dept: 'departments/工程部' })
    const flakyPlatform: FlowPlatform = {
      ...inner,
      activity: {
        since: async (cursor) => {
          if (platformDown) throw new Error('ECONNREFUSED platform unreachable')
          return inner.activity.since(cursor)
        },
      },
      issues: {
        ...inner.issues,
        list: async (q) => {
          if (platformDown) throw new Error('ECONNREFUSED platform unreachable')
          return inner.issues.list(q)
        },
      },
    }
    const wm = new WriteModeController({ owner: 'eng-i6', leaseId: 'l-eng', ledger, company: 'demo', clock })
    let reconcileCalls = 0
    const registry = createRegistry()
    registry.register(createFakeAdapter({ name: 'fake' }), { default: true })
    const people: PersonRef[] = [{ id: 'ENG-1', name: 'ENG-1', login: 'eng1', level: 2, dept: 'departments/工程部' }]
    const engine = createEngine({
      platform: flakyPlatform,
      ledger,
      registry,
      assembler: createDefaultAssembler({ fwkVersion: 'v0', frameworkPrompts: 'p', snapshot: makeCompanySnapshot('demo'), acceptance: ['true'], docRefs: [] }),
      gateRunner: createDefaultGateRunner(),
      clock,
      config: { ...ENGINE_CONFIG_DEFAULTS, company: 'demo', rootDir: dir, defaultPersonId: 'ENG-1', mirrorGcEveryTicks: 0 },
      people,
      writeMode: wm,
      reconcileWriteMode: async () => {
        reconcileCalls += 1
        return { ok: true, detail: 'engine-reconcile-ok' }
      },
    })

    try {
      // Tick 1：平台不可达 → 自动切 read-only(host_unreachable) 且零派发
      const r1 = await engine.tick()
      expect(wm.current()).toMatchObject({ mode: 'read-only', reason: 'host_unreachable' })
      expect(r1.phases.dispatch.dispatched).toBe(0)
      expect(reconcileCalls).toBe(0)

      // Tick 2：平台恢复 → collect 进入 takeover_reconcile 并运行对账 → 恢复 read-write
      platformDown = false
      const r2 = await engine.tick()
      expect(reconcileCalls).toBe(1)
      expect(wm.current()).toEqual({ mode: 'read-write' })
      expect(r2.errors).toEqual([])
    } finally {
      await engine.dispose()
      ledger.close()
    }
  })

  it('daemon_kv 写态 JSON 损坏时 fail-closed 判只读', () => {
    const dir = makeTempDir('arch02-i6-corrupt-')
    const ledger = openLedger(path.join(dir, 'corrupt.db'))
    try {
      ledger.kvSet(WRITE_MODE_KV_KEY, '{not-valid-json')
      expect(readPersistedWriteMode(ledger)).toMatchObject({ mode: 'read-only', reason: 'host_unreachable' })
      ledger.kvSet(WRITE_MODE_KV_KEY, JSON.stringify({ mode: 'read-only', reason: 'bogus' }))
      expect(readPersistedWriteMode(ledger)).toMatchObject({ mode: 'read-only', reason: 'host_unreachable' })
    } finally {
      ledger.close()
    }
  })

  it('I6 持久态恢复：预置 RO(host_unreachable) 后 createServeWriteMode 启动仍保持 RO，仅对账通过才写回 RW', async () => {
    const dir = makeTempDir('arch02-i6-persist-')
    const ledger = openLedger(path.join(dir, 'persist.db'))
    const now = 1_796_300_000_000
    const clock = (): number => now
    try {
      // 1) 无旧态 → 默认 RW 且持久化
      const fresh = createServeWriteMode({ ledger, company: 'studio-dev', dept: 'departments/工程部', actor: 'daemon', clock, makeId: makeUlid, log: () => {} })
      expect(fresh.isReadOnly()).toBe(false)
      expect(readPersistedWriteMode(ledger)).toEqual({ mode: 'read-write' })

      // 2) 预置持久化 RO(host_unreachable) → 重建 createServeWriteMode 启动不得变 RW，也不得覆写 kv
      const priorRo = { mode: 'read-only' as const, reason: 'host_unreachable' as const, since: now - 5000, detail: 'prior host outage' }
      ledger.kvSet(WRITE_MODE_KV_KEY, JSON.stringify(priorRo))
      const restarted = createServeWriteMode({ ledger, company: 'studio-dev', dept: 'departments/工程部', actor: 'daemon', clock, makeId: makeUlid, log: () => {} })
      expect(restarted.isReadOnly()).toBe(true)
      expect(restarted.current()).toEqual(priorRo)
      expect(readPersistedWriteMode(ledger)).toEqual(priorRo)

      // 未经 takeover_reconcile 不得直接恢复 RW
      const direct = await restarted.completeReconcile(async () => ({ ok: true, detail: 'bypass' }), now + 100)
      expect(direct.ok).toBe(false)
      expect(restarted.isReadOnly()).toBe(true)
      expect(readPersistedWriteMode(ledger)).toEqual(priorRo)

      // 经 takeover_reconcile 对账通过 → 才写回 RW
      restarted.beginTakeoverReconcile(now + 200, 'host back')
      const ok = await restarted.completeReconcile(async () => ({ ok: true, detail: 'reconciled' }), now + 300)
      expect(ok.ok).toBe(true)
      expect(restarted.isReadOnly()).toBe(false)
      expect(readPersistedWriteMode(ledger)).toEqual({ mode: 'read-write' })

      // 3) 损坏 JSON 预置 → 启动 fail-closed 保持 RO
      ledger.kvSet(WRITE_MODE_KV_KEY, '{broken')
      const corruptBoot = createServeWriteMode({ ledger, company: 'studio-dev', dept: 'departments/工程部', actor: 'daemon', clock, makeId: makeUlid, log: () => {} })
      expect(corruptBoot.isReadOnly()).toBe(true)
      expect(corruptBoot.current()).toMatchObject({ mode: 'read-only', reason: 'host_unreachable' })
    } finally {
      ledger.close()
    }
  })

  it('I6 恢复真实对账：running=1 且平台单态漂移或查询失败时拒绝恢复（保持 RO 并落 ESCALATE）', async () => {
    const dir = makeTempDir('arch02-i6-reconcile-drift-')
    const ledger = openLedger(path.join(dir, 'drift.db'))
    let now = 1_796_400_000_000
    const clock = (): number => { now += 1000; return now }
    const platform = createFakePlatform({ now: () => new Date(now).toISOString() })
    const issue = await platform.issues.create({ title: 'T-DRIFT', type: 'task', level: 1, assignee: 'ENG-1', dept: 'departments/工程部', initialState: '已派发' })
    ledger.upsertTicketMirror({
      issue: issue.id,
      company: 'studio-dev',
      state: '已派发',
      assignee: 'ENG-1',
      dept: 'departments/工程部',
      level: 1,
      type: 'task',
      lane: 'core',
      dispatcher: 'daemon',
      created: now,
      updated: now,
    })
    ledger.insertWorkRecord({
      id: 'wr-drift-1',
      issue: issue.id,
      person_id: 'ENG-1',
      executor: 'fake',
      session_id: 'sess-1',
      lane: 'core',
      started_at: now,
      attempt: 1,
      status: 'running',
    })
    const wm = createServeWriteMode({ ledger, company: 'studio-dev', dept: 'departments/工程部', actor: 'daemon', clock, makeId: makeUlid, log: () => {} })
    const reconciler = createServeWriteModeReconciler({ ledger, platform })
    try {
      // 模拟不可达期间平台单态漂移（已派发 → 已交付）
      wm.markHostUnreachable(now, 'outage')
      await platform.issues.transition(issue.id, '已交付')

      // 1) 直接调用生产对账器：必须拒绝恢复、保持 RO、落 ESCALATE
      wm.beginTakeoverReconcile(now + 10, 'probe ok')
      const driftRes = await wm.completeReconcile(reconciler, now + 20)
      expect(driftRes.ok).toBe(false)
      expect(driftRes.detail).toContain('漂移')
      expect(wm.isReadOnly()).toBe(true)
      expect(readPersistedWriteMode(ledger)).toMatchObject({ mode: 'read-only', reason: 'takeover_reconcile' })
      expect(ledger.queryEvents({ company: 'studio-dev' }).some((e) => e.event === 'ESCALATE' && (e.note ?? '').includes('WRITE_MODE;RECONCILE_FAILED'))).toBe(true)

      // 2) 引擎 tick 默认对账路径（collectPhase）：同样检测漂移并保持 RO，且不覆写 mirror 掩盖漂移
      const registry = createRegistry()
      registry.register(createFakeAdapter({ name: 'fake' }), { default: true })
      const engine = createEngine({
        platform,
        ledger,
        registry,
        assembler: createDefaultAssembler({ fwkVersion: 'v0', frameworkPrompts: 'p', snapshot: makeCompanySnapshot('studio-dev'), acceptance: ['true'], docRefs: [] }),
        gateRunner: createDefaultGateRunner(),
        clock,
        config: { ...ENGINE_CONFIG_DEFAULTS, company: 'studio-dev', rootDir: dir, defaultPersonId: 'ENG-1', mirrorGcEveryTicks: 0 },
        people: [{ id: 'ENG-1', name: 'ENG-1', login: 'eng1', level: 2, dept: 'departments/工程部' }],
        writeMode: wm,
      })
      try {
        const tick1 = await engine.tick()
        expect(wm.isReadOnly()).toBe(true)
        expect(tick1.errors.some((m) => m.includes('写态对账未通过'))).toBe(true)
        expect(ledger.getTicketMirror(issue.id)?.state).toBe('已派发')
        // 第二拍镜像未被覆盖，仍然拒绝恢复
        const tick2 = await engine.tick()
        expect(wm.isReadOnly()).toBe(true)
        expect(tick2.errors.some((m) => m.includes('写态对账未通过'))).toBe(true)
      } finally {
        await engine.dispose()
      }

      // 3) 平台只读查询异常（状态不确定）→ 同样拒恢复
      const flakyGet: FlowPlatform = {
        ...platform,
        issues: { ...platform.issues, get: async () => { throw new Error('platform read timeout') } },
      }
      const uncertainRes = await wm.completeReconcile(createServeWriteModeReconciler({ ledger, platform: flakyGet }), now + 50)
      expect(uncertainRes.ok).toBe(false)
      expect(wm.isReadOnly()).toBe(true)

      // 4) 漂移消除（running 工时单收口）→ 对账通过恢复 RW
      ledger.endWorkRecord('wr-drift-1', { ended_at: now + 60, status: 'interrupted' })
      const recovered = await wm.completeReconcile(reconciler, now + 70)
      expect(recovered.ok).toBe(true)
      expect(wm.isReadOnly()).toBe(false)
      expect(readPersistedWriteMode(ledger)).toEqual({ mode: 'read-write' })
    } finally {
      ledger.close()
    }
  })
})
