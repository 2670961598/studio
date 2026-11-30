/**
 * serve/lifecycle/boot-timing —— task-177：启动阶段归因计时器（行格式、外部子项归并、汇总）
 *
 * 依据：docs/quality/writer-fencing.md §9.1（阶段表＋脚本）、§9.3（后台复核收尾只打自己的行）。
 *
 * 覆盖：
 *   1. 注入时钟/日志：各阶段行格式逐字（`<stage>=<ms>ms（…；累计 <ms>ms）`）；耗时自上一阶段起算、累计自创建起算；
 *   2. 外部子项（store onTiming：writer-lease/open/migrate/chain-verify）各打自己的行，并按上报顺序并入**下一个** mark 行；
 *      汇总行在该阶段后以括号复述子项；
 *   3. chain-reverify（后台复核收尾）只打自己的行：不并入后续 mark 行、不进汇总行（在汇总之后才到，属运行期）；
 *      但 stages() 可见；
 *   4. summary 同时收口 sources 阶段：汇总行末项 sources=…ms、`至可服务=` 等于累计；ms 四舍五入为整数；
 *   5. 缺省时钟/日志（performance.now → console.log）：行打到 console.log；
 *   6. runServe 接线：`[boot-timing]` 行按文档 §9.1 的阶段键有序出现（无 company/taiga 配置则无这两段），
 *      ledger 行带四段开库子项与 mode 注记，最后一行是汇总行（含至可服务=）。
 *
 * 变异口径（逐条转红后复原）：
 *   - external 不并入下一 mark 行 → 用例 2 转红；chain-reverify 并入 mark/汇总 → 用例 3 转红；
 *   - summary 不收口 sources / 至可服务不等于累计 → 用例 4/6 转红；
 *   - run.ts 去掉任一 boot.mark → 用例 6 转红（阶段键缺项/乱序）。
 *
 * 隔离：用例 6 用临时目录临时库（不碰真实台账）；其余纯内存。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { runServe } from '../../../src/assembly/serve.ts'
import { createBootTimer } from '../../../src/assembly/serve/lifecycle/boot-timing.ts'
import { writeStopRequest } from '../../../src/control/stop-channel.ts'

const roots: string[] = []
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('boot-timing：行格式与归并（注入时钟/日志）', () => {
  it('mark 行逐字：耗时自上一阶段起算、累计自创建起算；无子项时括号内只有累计', () => {
    let at = 1_000
    const lines: string[] = []
    const timer = createBootTimer({ now: () => at, log: (l) => lines.push(l) })
    at = 1_012
    timer.mark('config')
    at = 1_013
    timer.mark('restart-face', 'face=reuse')
    at = 1_021
    timer.mark('company')
    expect(lines).toEqual(['[boot-timing] config=12ms（累计 12ms）', '[boot-timing] restart-face=1ms（face=reuse；累计 13ms）', '[boot-timing] company=8ms（累计 21ms）'])
    expect(timer.stages()).toEqual({ config: 12, 'restart-face': 1, company: 8 })
  })

  it('external 子项各打自己的行，并按上报顺序并入下一个 mark 行；汇总行括号复述', () => {
    let at = 1_000
    const lines: string[] = []
    const timer = createBootTimer({ now: () => at, log: (l) => lines.push(l) })
    at = 1_012
    timer.mark('anchors')
    timer.external('writer-lease', 5.2, 'ttl=120000ms')
    timer.external('ledger-open', 4)
    at = 1_021
    timer.external('ledger-migrate', 2.5)
    timer.external('chain-verify', 40.6)
    at = 1_025
    timer.mark('ledger', 'mode=delta sinceSeq=5')
    at = 1_026
    timer.mark('takeover')
    expect(lines).toEqual([
      '[boot-timing] anchors=12ms（累计 12ms）',
      '[boot-timing] writer-lease=5ms（ttl=120000ms；累计 12ms）',
      '[boot-timing] ledger-open=4ms（累计 12ms）',
      '[boot-timing] ledger-migrate=3ms（累计 21ms）',
      '[boot-timing] chain-verify=41ms（累计 21ms）',
      '[boot-timing] ledger=13ms（writer-lease=5ms；ledger-open=4ms；ledger-migrate=3ms；chain-verify=41ms；mode=delta sinceSeq=5；累计 25ms）',
      '[boot-timing] takeover=1ms（累计 26ms）',
    ])
    at = 1_030
    timer.summary()
    expect(lines.at(-1)).toBe('[boot-timing] 启动汇总：anchors=12ms ledger=13ms(writer-lease=5ms ledger-open=4ms ledger-migrate=3ms chain-verify=41ms) takeover=1ms sources=4ms｜至可服务=30ms')
    // stages() 只含内部阶段（外部子项已在各行/汇总行括号内，不重复入表）
    expect(timer.stages()).toEqual({ anchors: 12, ledger: 13, takeover: 1, sources: 4 })
  })

  it('chain-reverify（后台复核收尾）只打自己的行：不并入后续 mark 行、不进汇总行；stages() 可见', () => {
    let at = 1_000
    const lines: string[] = []
    const timer = createBootTimer({ now: () => at, log: (l) => lines.push(l) })
    at = 1_010
    timer.mark('api')
    at = 1_012
    timer.mark('post-fence')
    at = 1_015
    timer.summary()
    // 运行期：后台全量复核收尾（汇总之后才到）
    at = 90_000
    timer.external('chain-reverify', 22_326.4, 'boot-reverify=verified')
    at = 90_005
    timer.mark('api')
    expect(lines).toEqual([
      '[boot-timing] api=10ms（累计 10ms）',
      '[boot-timing] post-fence=2ms（累计 12ms）',
      '[boot-timing] 启动汇总：api=10ms post-fence=2ms sources=3ms｜至可服务=15ms',
      '[boot-timing] chain-reverify=22326ms（boot-reverify=verified；累计 89000ms）',
      // 运行期 mark 自上一游标（汇总行）起算——chain-reverify 没有推进游标、也没有并进本行
      '[boot-timing] api=88990ms（累计 89005ms）',
    ])
    expect(timer.stages()['chain-reverify']).toBe(22_326.4)
  })

  it('缺省时钟/日志：行打到 console.log（performance.now，非负整数毫秒）', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const timer = createBootTimer()
      timer.mark('config')
      timer.summary()
      const lines = spy.mock.calls.map((c) => String(c[0]))
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatch(/^\[boot-timing\] config=\d+ms（累计 \d+ms）$/)
      expect(lines[1]).toMatch(/^\[boot-timing\] 启动汇总：config=\d+ms sources=\d+ms｜至可服务=\d+ms$/)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('boot-timing：runServe 接线（文档 §9.1 阶段键有序）', () => {
  it('无 company/taiga 配置：阶段键按序出现，ledger 行带四段开库子项，最后一行为汇总行（至可服务=）', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sn-boot-timing-'))
    roots.push(root)
    const varDir = path.join(root, 'var')
    await mkdir(varDir, { recursive: true })
    const dbPath = path.join(varDir, 'ledger.sqlite')
    const configPath = path.join(root, 'daemon.yaml')
    await writeFile(configPath, [`db: ${JSON.stringify(dbPath)}`, 'platform: fake', 'company: demo', `rootDir: ${JSON.stringify(varDir)}`, 'tickMs: 25', ''].join('\n'), 'utf8')
    writeStopRequest(varDir, { id: 'boot-timing-stop-1', requestedAt: Date.now(), reason: 'boot-timing' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await runServe(configPath, { apiStart: false })
      expect(res.stopReason).toBe('stop-request')
      expect(res.lastError).toBeUndefined()
      const out = logSpy.mock.calls.map((c) => String(c[0]))
      const boot = out.filter((l) => l.startsWith('[boot-timing] '))
      // 每一行都是「键=整数ms（…累计 Nms）」
      for (const l of boot) expect(l).toMatch(/^\[boot-timing\] [a-z-]+=\d+ms（.*累计 \d+ms）$|^(\[boot-timing\] 启动汇总：.*)$/)
      const summary = boot.at(-1)!
      expect(summary.startsWith('[boot-timing] 启动汇总：')).toBe(true)
      const keys = boot.filter((l) => !l.includes('启动汇总')).map((l) => l.slice('[boot-timing] '.length).split('=')[0])
      expect(keys).toEqual(['config', 'restart-face', 'anchors', 'writer-lease', 'ledger-open', 'ledger-migrate', 'chain-verify', 'ledger', 'takeover', 'runtime', 'chain-kick', 'api', 'post-fence'])
      // ledger 行：四段开库子项按序并入 + mode 注记（无检查点库 → 同步全量）
      expect(boot.find((l) => l.startsWith('[boot-timing] ledger='))).toMatch(
        /^\[boot-timing\] ledger=\d+ms（writer-lease=\d+ms；ledger-open=\d+ms；ledger-migrate=\d+ms；chain-verify=\d+ms；mode=full sinceSeq=0；累计 \d+ms）$/,
      )
      // 汇总行：内部阶段全部在列且有序，ledger 带子项，末项 sources，至可服务=与累计同量级
      expect(summary).toMatch(
        /^\[boot-timing\] 启动汇总：config=\d+ms restart-face=\d+ms anchors=\d+ms ledger=\d+ms\(writer-lease=\d+ms ledger-open=\d+ms ledger-migrate=\d+ms chain-verify=\d+ms\) takeover=\d+ms runtime=\d+ms chain-kick=\d+ms api=\d+ms post-fence=\d+ms sources=\d+ms｜至可服务=\d+ms$/,
      )
      const serviceable = Number(/至可服务=(\d+)ms$/.exec(summary)![1])
      const cumulative = Number(/累计 (\d+)ms）$/.exec(boot.find((l) => l.startsWith('[boot-timing] post-fence='))!)![1])
      expect(serviceable).toBeGreaterThanOrEqual(cumulative)
      // 无检查点库开库为 full：没有后台复核收尾行
      expect(boot.filter((l) => l.startsWith('[boot-timing] chain-reverify='))).toEqual([])
      expect(errSpy.mock.calls.map((c) => String(c[0])).filter((l) => /链全量校验(失败|超时)|链增量校验失败/.test(l))).toEqual([])
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
