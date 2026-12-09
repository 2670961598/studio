/**
 * close-report-log-wiring —— E 观测接线的**生产装配段**钉死（docs/quality/recycle-stall-analysis-2026-12-09.md §6.0 E-③）：
 *   assembly/serve/runtime.ts（`records` 处一并注入 `log`＝guardLog 产物）→ `EngineDeps.log` →
 *   state-diff.ts `recordCloseReport({…, log})` → `[records] CLOSE 完备性` 主结果行＋`[close-report]` 耗时行。
 *
 * 变异面（任一处断线即红）：runtime.ts 不注入 log／EngineDeps 无 log 字段／state-diff 不下传 ⇒ raw log 收不到两类行。
 * 引擎段（state-diff → 挂点 → 行格式）由 ticket-report-wiring／ticket-report 用例钉死，本件只认「raw log 真收到了」。
 *
 * 真栈形态：buildServeRuntime（localfile 平台）＋建单即终态单（未经引擎派发——与 ticket-report-wiring「无 assignee·
 * 无派发」同形：相位 1 采集尾写 REC-WORK-01 → 回收相位 CLOSE 前出报告）；断言只认 ledger 事实与 raw log 行。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLocalPlatform } from '@studio-next/localplatform'
import { openLedger } from '@studio-next/store'
import { buildServeRuntime, parseDaemonConfig } from '../../../src/assembly/serve.ts'
import { DEMO_SNAPSHOT } from '../../../src/assembly/demo/demo-snapshot.ts'

const T0 = Date.parse('2026-12-10T00:00:00.000Z')
/** localfile 非 demo 形态：签根须由部署秘密源注入（SEC-FC-02；与 security/seatbelt-config 同形的测试材料，非真凭证） */
const SECRET_ENV = 'STUDIO_GATEWAY_SECRET'
const KEY_MATERIAL = 'studio-next-v2-close-report-log-wiring-channel-key-material-0123456789'
const COMPANY = DEMO_SNAPSHOT.slug

const workdir = mkdtempSync(path.join(tmpdir(), 'close-report-log-wiring-'))
afterAll(() => {
  rmSync(workdir, { recursive: true, force: true })
})

let savedSecret: string | undefined
beforeEach(() => {
  savedSecret = process.env[SECRET_ENV]
  process.env[SECRET_ENV] = KEY_MATERIAL
})
afterEach(() => {
  if (savedSecret === undefined) delete process.env[SECRET_ENV]
  else process.env[SECRET_ENV] = savedSecret
  savedSecret = undefined
})

describe('E 观测接线 · 生产装配段：buildServeRuntime 注入 log → CLOSE 报告主结果行＋耗时行到达 raw log', () => {
  it('建单即终态单推拍到 CLOSE：raw log 恰 1 条主结果行＋1 条耗时行（ok=true，字段机器可读），且经出站闸原样送达', async () => {
    const root = mkdtempSync(path.join(workdir, 'serve-'))
    mkdirSync(path.join(root, 'var'), { recursive: true })
    const config = parseDaemonConfig(
      [
        `db: ${JSON.stringify(path.join(root, 'var', 'ledger.sqlite'))}`,
        'platform: localfile',
        `company: ${COMPANY}`,
        `rootDir: ${JSON.stringify(path.join(root, 'var'))}`,
        'tickMs: 25',
      ].join('\n'),
    )
    const seed = createLocalPlatform(path.join(root, 'var', 'platform'))
    const ticket = (await seed.issues.create({ title: 'E 观测接线单', type: 'task', level: 0, initialState: '已交付' })).id
    const ledger = openLedger(config.db)
    const lines: string[] = []
    const runtime = buildServeRuntime(config, ledger, DEMO_SNAPSHOT, { log: (line) => lines.push(line), clock: () => T0 })
    try {
      // 推拍到 CLOSE 落账（上限内未 CLOSE＝夹具前提破坏，直接红）
      for (let i = 0; i < 12 && ledger.queryEvents({ issue: ticket }).every((e) => e.event !== 'CLOSE'); i += 1) await runtime.engine.tick()
      expect(ledger.queryEvents({ issue: ticket }).filter((e) => e.event === 'CLOSE')).toHaveLength(1)

      const main = lines.filter((l) => l.startsWith(`[records] CLOSE 完备性 ${ticket}@`))
      const timing = lines.filter((l) => l.startsWith(`[close-report] ticket=${ticket} `))
      expect(main).toHaveLength(1)
      expect(timing).toEqual([
        expect.stringMatching(
          new RegExp(`^\\[close-report\\] ticket=${ticket} attempt=\\d+ totalMs=\\d+ r6Ms=\\d+ r7Ms=\\d+ r8Ms=\\d+ families=18 rows=\\d+ checked=\\d+ ok=true$`),
        ),
      ])
      expect(lines.indexOf(main[0]!)).toBeLessThan(lines.indexOf(timing[0]!))
      // E2：单 CLOSE 分段耗时行经同一 deps.log 抵达（state-diff → workRecycleHost.log → work/transition.ts），
      // 紧随 `[close-report]` 耗时行之后（单 CLOSE 结束才出）；`-`＝该步未执行（rooms 未装配时 closeRoomMs=-）
      const recycle = lines.filter((l) => l.startsWith(`[recycle] ticket=${ticket} `))
      expect(recycle).toEqual([
        expect.stringMatching(
          new RegExp(`^\\[recycle\\] ticket=${ticket} attempt=\\d+ closeReportMs=\\d+ applyMs=\\d+ closeRoomMs=(?:\\d+|-) ok=true$`),
        ),
      ])
      expect(lines.indexOf(timing[0]!)).toBeLessThan(lines.indexOf(recycle[0]!))
    } finally {
      await runtime.stop()
    }
  })
})
