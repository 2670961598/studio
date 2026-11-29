/**
 * accept-release-shadow-config —— ARCH-02 S6 改案：影子链开关配置面（daemon.yaml → serve → engine → CLI）
 *
 * 依据：docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md §8（配置键 `acceptReleaseShadowMode`
 * 可选、缺省 `shadow`、回滚置 `off`；CLI `acceptance record --shadow off|shadow`）；docs/17-§4 配置体系
 * （全部外置、坏配拒启 fail-closed）。
 *
 * 断言面：
 *   ① 缺省不配＝`shadow`（既有部署 yaml 字节不变——生产 yaml 不新增键）；
 *   ② 显式 `shadow` / `off` 解析（YAML 值带不带引号均可）并经 buildServeEngineConfig 原样透传；
 *   ③ 坏值 fail-closed 拒启（`须为 off|shadow`；空值由解析器「value 为空」先行拒收）；
 *   ④ CLI：`--shadow off` → 验收事件照落、零影子 kv；缺省 → 影子落 daemon_kv；坏值 → usageFail(exit 1)
 *      且零写入；`--help` 文案含 `--shadow off|shadow`。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcceptReleaseShadowKvStore, openLedger, type Ledger } from '@studio-next/store'
import { buildServeEngineConfig } from '../../../src/assembly/serve/engine-config.ts'
import { parseDaemonConfig } from '../../../src/assembly/serve.ts'
import { DEFAULT_ACCEPT_RELEASE_SHADOW_MODE } from '../../../src/engine/accept-release/shadow.ts'
import { cmdAcceptance } from '../../../src/cli/acceptance.ts'

const BASE_YAML = ['db: ./x.sqlite', 'company: demo', 'platform: localfile'].join('\n')

function engineShadowOf(config: ReturnType<typeof parseDaemonConfig>): string | undefined {
  return buildServeEngineConfig({
    config,
    snapshot: {
      slug: 'demo',
      name: 'Demo',
      level: 2,
      charter: 'charter.md',
      platform: { platform: 'localfile' },
      departments: [{ name: '工程部', path: 'departments/工程部', parent: null, leader: 'AGENT-1', level: 2, lanes: ['core'], functions: ['交付'], relations: [] }],
      people: [{ id: 'AGENT-1', name: '示例工程师', login: 'agent-1', level: 2, dept: 'departments/工程部' }],
      jobs: [],
    },
    aiwsRoot: '/tmp/aiws',
    dataChangeRoutes: undefined,
    modelRoles: undefined,
    modelTierTickets: undefined,
    acceptance: [],
    typeFlows: undefined,
    evidenceExportGuard: (text) => text,
  }).acceptReleaseShadowMode
}

describe('acceptReleaseShadowMode 解析即验（ARCH-02 S6；缺省 shadow、坏值＝启动拒 fail-closed）', () => {
  it('缺省不配＝shadow（既有部署零行为变；不新增生产 yaml 键）', () => {
    const cfg = parseDaemonConfig(BASE_YAML)
    expect(cfg.acceptReleaseShadowMode).toBe('shadow')
    expect(cfg.acceptReleaseShadowMode).toBe(DEFAULT_ACCEPT_RELEASE_SHADOW_MODE)
    expect(engineShadowOf(cfg)).toBe('shadow')
  })

  it('显式 shadow / off（YAML 值带不带引号均可）并经 buildServeEngineConfig 原样透传', () => {
    expect(parseDaemonConfig(`${BASE_YAML}\nacceptReleaseShadowMode: off`).acceptReleaseShadowMode).toBe('off')
    expect(parseDaemonConfig(`${BASE_YAML}\nacceptReleaseShadowMode: "off"`).acceptReleaseShadowMode).toBe('off')
    expect(parseDaemonConfig(`${BASE_YAML}\nacceptReleaseShadowMode: 'shadow'`).acceptReleaseShadowMode).toBe('shadow')
    const off = parseDaemonConfig(`${BASE_YAML}\nacceptReleaseShadowMode: off`)
    expect(engineShadowOf(off)).toBe('off')
  })

  it('坏值 fail-closed 拒启：on / true / 大小写变体 皆拒（须为 off|shadow；空值由解析器先行拒收）', () => {
    for (const bad of ['on', 'true', 'Shadow', 'enable']) {
      expect(() => parseDaemonConfig(`${BASE_YAML}\nacceptReleaseShadowMode: ${bad}`)).toThrow(/daemon\.yaml：acceptReleaseShadowMode 须为 off\|shadow/)
    }
    expect(() => parseDaemonConfig(`${BASE_YAML}\nacceptReleaseShadowMode:`)).toThrow(/value 为空/)
  })
})

describe('CLI acceptance record --shadow（验收留痕照落；影子写与否受开关约束；坏值 usageFail 零写入）', () => {
  const dirs: string[] = []
  const spies: Array<{ mockRestore: () => void }> = []
  afterEach(() => {
    while (spies.length > 0) spies.pop()?.mockRestore()
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  function newDb(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 's6-cli-shadow-'))
    dirs.push(dir)
    return path.join(dir, 'ledger.sqlite')
  }

  function capture(): { out: string[]; err: string[] } {
    const out: string[] = []
    const err: string[] = []
    spies.push(vi.spyOn(console, 'log').mockImplementation((m?: unknown) => void out.push(String(m))))
    spies.push(vi.spyOn(console, 'error').mockImplementation((m?: unknown) => void err.push(String(m))))
    return { out, err }
  }

  const baseArgs = (db: string): string[] => ['record', '--db', db, '--company', 'studio-dev', '--ticket', 'T-CLI-1', '--status', 'pass', '--by', 'QA-1', '--evidence', 'evd:cli', '--json']

  it('--shadow off → exit 0、APPROVE 验收留痕照落、零影子 kv（回滚位）', async () => {
    const db = newDb()
    const io = capture()
    expect(await cmdAcceptance([...baseArgs(db), '--shadow', 'off'])).toBe(0)
    expect(JSON.parse(io.out.join('\n'))).toMatchObject({ ok: true, status: 'pass', shadow: 'off' })
    const ledger = openLedger(db)
    try {
      const events = ledger.queryEvents({ issue: 'T-CLI-1' })
      expect(events.map((e) => e.event)).toEqual(['APPROVE'])
      expect(events[0]?.note).toContain('ACCEPTANCE;status=pass')
      expect(createAcceptReleaseShadowKvStore(ledger).list({ company: 'studio-dev' }).entries).toHaveLength(0)
    } finally {
      ledger.close()
    }
  })

  it('缺省（不带 --shadow）→ shadow：验收旁路落 daemon_kv（未绑定通过闸门 → ACCEPTED 且如实标 unbound gap）', async () => {
    const db = newDb()
    const io = capture()
    expect(await cmdAcceptance(baseArgs(db))).toBe(0)
    expect(JSON.parse(io.out.join('\n'))).toMatchObject({ ok: true, shadow: 'shadow' })
    const ledger: Ledger = openLedger(db)
    try {
      const shadows = createAcceptReleaseShadowKvStore(ledger).list({ company: 'studio-dev', ticket: 'T-CLI-1' }).entries.map((e) => e.record)
      expect(shadows).toHaveLength(1)
      expect(shadows[0]?.stage).toBe('ACCEPTED')
      expect(shadows[0]?.acceptance?.judgedBy).toBe('QA-1')
      expect(shadows[0]?.chainGaps).toEqual(['acceptance-unbound-to-gate'])
      expect(ledger.version()).toBe(17)
      expect((ledger.db.prepare('SELECT COUNT(*) AS c FROM records').get() as { c: number }).c).toBe(0)
    } finally {
      ledger.close()
    }
  })

  it('坏值 → usageFail(exit 1)，文案含「shadow 须 off|shadow」，零事件零影子', async () => {
    const db = newDb()
    const io = capture()
    expect(await cmdAcceptance([...baseArgs(db), '--shadow', 'bogus'])).toBe(1)
    expect(io.err.join('\n')).toContain('shadow 须 off|shadow')
    const ledger = openLedger(db)
    try {
      expect(ledger.queryEvents({ issue: 'T-CLI-1' })).toHaveLength(0)
      expect(createAcceptReleaseShadowKvStore(ledger).list({ company: 'studio-dev' }).entries).toHaveLength(0)
    } finally {
      ledger.close()
    }
  })

  it('--help 文案含 --shadow off|shadow（用法单源 usage.ts）', async () => {
    const io = capture()
    expect(await cmdAcceptance(['--help'])).toBe(0)
    expect(io.out.join('\n')).toContain('[--shadow off|shadow]')
  })
})
