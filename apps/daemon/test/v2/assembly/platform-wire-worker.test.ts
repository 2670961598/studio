/**
 * platform-wire-worker.test.ts —— daemon 平台接线必须走 worker 宿主（task-187；docs/quality/event-loop-stall-bound.md §4.3）
 *
 * 证明点在**接线层**：wirePlatform(localfile) 返回的平台在慢盘（测试注入 1500ms/调用）下不卡主线程——
 * 主线程 50ms 采样器最大漂移 ≤500ms（§3.5 硬界），而调用本身确实耗时 ≥1400ms（同步段真实存在，只是在 worker 内）。
 *
 * 变异口径：wirePlatform 改回 createLocalPlatform（主线程内联）→ 调用瞬间返回（耗时断言转红）；
 * 即便给内联版同样的同步等待，漂移 ≥1500ms 转红。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ServeConfig } from '../../../src/assembly/serve/config.ts'
import { wirePlatform } from '../../../src/assembly/platform/wire.ts'

describe('wirePlatform localfile → worker 宿主（task-187）', () => {
  it('慢盘 1500ms/调用：issues.list 不卡主线程（漂移 ≤500ms，调用耗时 ≥1400ms）；dispose 收口', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wire-worker-'))
    let last = performance.now()
    let maxDrift = 0
    const sampler = setInterval(() => {
      const now = performance.now()
      maxDrift = Math.max(maxDrift, now - last - 50)
      last = now
    }, 50)
    try {
      const config = { platform: 'localfile', platformDir: join(dir, 'platform'), rootDir: dir } as ServeConfig
      const platform = wirePlatform(config, { localfileIoDelayMs: 1500 })
      const t0 = performance.now()
      const list = await platform.issues.list({})
      const elapsed = performance.now() - t0
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(list).toEqual([])
      expect(elapsed).toBeGreaterThanOrEqual(1400)
      expect(maxDrift).toBeLessThanOrEqual(500)
      await platform.dispose()
    } finally {
      clearInterval(sampler)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
