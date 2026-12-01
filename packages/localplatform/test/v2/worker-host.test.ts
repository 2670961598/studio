/**
 * worker-host.test.ts —— LocalFile 平台 worker 宿主（task-187；docs/quality/event-loop-stall-bound.md §4.3）
 *
 * 背景：localplatform 端口方法体内全是同步 fs（issues.list 每拍全树扫描），在 daemon 主线程上按
 * 「文件数 × 单读延迟」放大（2026-12-01 06:00 事故 ≈123–133s 主线程失联的可疑放大器）。本件把端口调用
 * 搬进 worker 线程；本测试证明「同步段还在（慢盘照慢），但主线程事件循环不再被它卡住」。
 *
 * 覆盖：
 *   1. **模拟慢盘**（worker 内每次端口调用前同步等 1500ms；= 生产 40s 级同步段的同机制缩放）：调用确实耗时
 *      ≥1400ms（同步段真实存在），而主线程 50ms 采样器的最大漂移 ≤500ms（§3.5 硬界）；
 *   2. 错误同形：LocalPlatformError 原类原字段重建——readIssue 的「权威不存在」判定（instanceof＋issue-not-found）
 *      照常给 Ok(undefined)；坏游标 CONFIG_INVALID/bad-cursor 原样回传；
 *   3. 读写顺序与同根等价：经 worker 建单/流转后，worker 与 inline（createLocalPlatform）两实例读同一棵树结果逐字相同；
 *   4. dispose：在飞收口后调用一律拒（STALL/platform-disposed）；dispose 幂等；
 *   5. worker 起不来（平台根是普通文件 → ensureDir 抛）：在飞调用按 STALL/read-unconfirmable 拒绝（不冒充不存在）；
 *   6. **独立进程**收口：进程里只有本 worker（空闲期 unref）时 `dispose()` 仍能等到 worker 退出、进程 exit 0
 *      （daemon 停机尾场景：不 ref 会让进程以「未决顶层 await」exit 13 退场）；且停机尾不被残留定时器拖住
 *      （task-189：worker 先退出时 2s 兜底定时器须清——dispose→进程退出 ≤1s；用例 4 另以 ref 定时器计数不增为证）。
 *
 * 变异口径：把 worker-host 的 `call` 改回主线程内联调用（＋同样的同步等待）→ 用例 1 漂移 ≥1500ms 转红；
 * 错误重建改回裸 Error → 用例 2 转红；去掉 dispose 守卫 → 用例 4 转红；stopWorker 回退为「不 ref＋超时 unref」→ 用例 6 以「未决顶层 await」退场转红；
 * stopWorker 的 finally 去掉 clearTimeout → 用例 4 ref 定时器 +1 转红、用例 6 dispose→exit ≈2000ms 转红（task-189）。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LocalPlatformError } from '../../src/errors.ts'
import { createLocalPlatform } from '../../src/platform.ts'
import { readIssue } from '../../src/platform.ts'
import { tmpRoot } from '../../src/testutil.ts'
import { createLocalPlatformWorker, type LocalPlatformWorker } from '../../src/worker-host.ts'

let root: string
const disposables: LocalPlatformWorker[] = []

beforeEach(() => {
  root = tmpRoot('worker-host')
})

afterEach(async () => {
  for (const p of disposables.splice(0)) await p.dispose()
  rmSync(root, { recursive: true, force: true })
})

function worker(opts?: { ioDelayMs?: number; idleMs?: number }): LocalPlatformWorker {
  const p = createLocalPlatformWorker(root, opts)
  disposables.push(p)
  return p
}

/** 落一张历史单（最小合法事件流：一行 created） */
function seedIssue(id: string): void {
  mkdirSync(join(root, 'issues'), { recursive: true })
  writeFileSync(
    join(root, 'issues', `${id}.jsonl`),
    `${JSON.stringify({ type: 'created', ts: '2026-01-01T00:00:00.000Z', state: 'Open', input: { title: `单 ${id}` } })}\n`,
    'utf8',
  )
}

/** 主线程事件循环漂移采样（50ms 周期，同 serve loop-lag 口径）：主线程被同步段卡住时漂移=卡顿时长 */
function startDriftSampler(): { maxDrift: () => number; stop: () => void } {
  let last = performance.now()
  let max = 0
  const timer = setInterval(() => {
    const now = performance.now()
    const drift = now - last - 50
    last = now
    if (drift > max) max = drift
  }, 50)
  return { maxDrift: () => max, stop: () => clearInterval(timer) }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const READ_CTX = { readScope: { fields: ['state'] }, caller: { callerId: 'test' } } as unknown as Parameters<typeof readIssue>[2]

describe('localplatform worker-host（task-187：盘 I/O 移出主线程）', () => {
  it('1. 模拟慢盘：端口调用同步耗时 1500ms，主线程事件循环漂移仍 ≤500ms', async () => {
    seedIssue('LOCAL-1')
    seedIssue('LOCAL-2')
    const platform = worker({ ioDelayMs: 1500 })
    const sampler = startDriftSampler()
    try {
      const t0 = performance.now()
      const list = await platform.issues.list({})
      const elapsed = performance.now() - t0
      await sleep(120) // 让采样器在调用结束后再跑两拍（调用期间的漂移已全部计入）
      expect(elapsed).toBeGreaterThanOrEqual(1400) // 同步段真实存在（worker 内确实等了 1500ms）——只是不在主线程
      expect(sampler.maxDrift()).toBeLessThanOrEqual(500) // §3.5 硬界：主线程没有被这段 I/O 卡住
      expect(list.map((r) => r.id)).toEqual(['LOCAL-1', 'LOCAL-2'])
    } finally {
      sampler.stop()
    }
  })

  it('2. 错误同形：readIssue 的权威不存在判定照常（instanceof LocalPlatformError＋issue-not-found）；坏游标原样回传', async () => {
    seedIssue('LOCAL-1')
    const platform = worker()
    const absent = await readIssue(platform, 'LOCAL-404', READ_CTX)
    expect(absent).toEqual({ kind: 'ok', value: undefined })
    await expect(platform.activity.since('bad-cursor')).rejects.toMatchObject({
      name: 'LocalPlatformError',
      category: 'CONFIG_INVALID',
      subcause: 'bad-cursor',
    })
    let caught: unknown = null
    try {
      await platform.issues.get('LOCAL-404')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LocalPlatformError)
    expect((caught as LocalPlatformError).subcause).toBe('issue-not-found')
  })

  it('3. 读写顺序与同根等价：经 worker 建单/流转后，worker 与 inline 实例读同一棵树逐字相同', async () => {
    const platform = worker()
    const created = await platform.issues.create({ title: '新单', type: 'task' })
    await platform.issues.transition(created.id, 'Done')
    await platform.comments.add(created.id, { author: 'tester', body: '评论', signature: 'sig' } as never)
    const page = await platform.activity.since(null)
    expect(page.items.map((a) => a.kind)).toEqual(['created', 'transitioned', 'commented'])
    const inline = createLocalPlatform(root)
    expect(await platform.issues.list({})).toEqual(await inline.issues.list({}))
    expect(await platform.issues.get(created.id)).toEqual(await inline.issues.get(created.id))
    expect(await platform.comments.list(created.id)).toEqual(await inline.comments.list(created.id))
    expect(await platform.activity.since(null)).toEqual(await inline.activity.since(null))
  })

  it('4. dispose：收口后调用一律拒（STALL/platform-disposed）；幂等；stop 的 2s 兜底定时器不残留', async () => {
    const platform = createLocalPlatformWorker(root)
    await platform.issues.list({}) // 真用过（worker 已拉起）
    const refTimers = (): number => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
    const before = refTimers()
    await platform.dispose()
    // task-189：worker 先退出时 stopWorker 须清掉 2s race 定时器（ref 的）——不清则每次 stop 留一个 ref 定时器
    expect(refTimers()).toBe(before)
    await platform.dispose()
    await expect(platform.issues.list({})).rejects.toMatchObject({ category: 'STALL', subcause: 'platform-disposed' })
  })

  it('6. 独立进程：进程里只有本 worker 时 dispose 收口完整、exit 0；停机尾不被残留定时器拖住（dispose→exit ≤1s）', async () => {
    const entry = new URL('../../src/worker-host.ts', import.meta.url).href
    const script = [
      `import { createLocalPlatformWorker } from ${JSON.stringify(entry)}`,
      'const p = createLocalPlatformWorker(process.argv[2])',
      'await p.issues.list({})',
      'await p.dispose()',
      'const disposedAt = Date.now()',
      'process.on("exit", () => process.stdout.write(`EXIT_AT=${String(Date.now() - disposedAt)}\\n`))',
      '// 不显式 process.exit：与 daemon 停机尾同形（runServe 返回→exitCode→事件循环排空自然退出）',
    ].join('\n')
    // 原生 type-stripping 直接执行 .ts（与 daemon 同链路）；脚本须经文件加载（-e 不剥类型）
    const tmp = join(root, 'dispose-exit.ts')
    writeFileSync(tmp, script, 'utf8')
    const r = spawnSync(process.execPath, [tmp, root], { encoding: 'utf8', timeout: 20_000 })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    // task-189：stop 的 2s 兜底定时器若在 worker 退出后不清，事件循环要等它到点才排空（停机尾迟 ≈2s）
    const exitAt = /EXIT_AT=(\d+)/.exec(r.stdout)?.[1]
    expect(exitAt).toBeDefined()
    expect(Number(exitAt)).toBeLessThanOrEqual(1_000)
  })

  it('5. worker 起不来（平台根是普通文件）：在飞调用按 STALL/read-unconfirmable 拒绝，不冒充不存在', async () => {
    writeFileSync(join(root, 'not-a-dir'), 'x', 'utf8')
    const platform = createLocalPlatformWorker(join(root, 'not-a-dir'))
    await expect(platform.issues.list({})).rejects.toMatchObject({ category: 'STALL', subcause: 'read-unconfirmable' })
    await platform.dispose()
  })
})
