/**
 * serve/lifecycle/loop-lag —— 事件循环延迟采样器（studio-dev-785 观测面；task-184 修盲区）
 *
 * 旧实现（run.ts 内联 50ms setInterval）盲区（2026-12-01 06:00 事故，docs/sentinel-logs/事故-稳定版fence自停-2026-12-01.md）：
 *   采样回调先判 60s 窗口翻转（打旧行并清零）再记录本次漂移 → 一次 >60s 的同步卡顿解卡后，第一拍翻转的是
 *   **旧窗**（卡顿前的小 max 或不出行）并清零，卡顿漂移落进新窗；进程随即 fail-closed 退出 → 123–133s 的卡顿
 *   没留下任何 `[loop-lag]` 行，只剩 healthz loop.lagMs 一闪而过。
 *
 * 本件：
 *   - **先记后翻**：漂移先进入当前窗 max，再判翻转（翻转行永远包含本窗真实 max）；
 *   - **卡顿即时告警**：单次漂移 > stallAlarmMs（缺省 10s）立刻打一行 `[loop-lag] stall lagMs=…`——不等窗口、
 *     不依赖进程活到下一次翻转；该漂移自成一窗（后续窗口统计不被旧卡顿污染）；
 *   - healthz 加法字段 loop.lagMs/windowMs 口径不变。
 * task-187 追加（docs/quality/event-loop-stall-bound.md §8.4）：stall 行与 healthz 加法字段 loop.lastStall 带
 *   **主线程最后活动位置**（卡在哪一段）——位置戳由 engine/tools/activity-point 维护，本件经注入的
 *   locateStall(from,to) 在解卡后回看，自己不落戳；未注入/窗内无戳＝如实打「未知」。不改契约/事件词；纯观测。
 */

/** 卡点定位输入（engine/tools/activity-point 的 StallLocation 结构子集；本件只读三个字段） */
export interface LoopStallLocation {
  readonly point: string
  readonly at: number
  readonly gapMs: number
}

/** 最近一次卡顿告警（healthz loop.lastStall） */
export interface LoopStallInfo {
  readonly ms: number
  readonly at: number
  readonly seq: number
  /** 卡前最后进入的段（定位不到＝null） */
  readonly point: string | null
  readonly pointAt: number | null
  readonly gapMs: number | null
}
export interface LoopLagSampler {
  /** 一次采样（缺省内建 setInterval 调用；测试可显式驱动）：返回本次漂移 ms */
  sample(now?: number): number
  /** 当前窗最大漂移（healthz loop.lagMs） */
  maxMs(): number
  /** 当前窗已历经毫秒（healthz loop.windowMs） */
  windowMs(now?: number): number
  /** healthz loop 面（lagMs/windowMs 口径不变；task-187：有卡顿告警时附 lastStall） */
  healthz(): { readonly lagMs: number; readonly windowMs: number; readonly lastStall?: LoopStallInfo }
  /** 最近一次卡顿告警的漂移（ms；无则 null） */
  lastStallMs(): number | null
  /** 最近一次卡顿告警（含主线程最后活动位置；无则 null） */
  lastStall(): LoopStallInfo | null
  dispose(): void
}

export interface LoopLagSamplerOptions {
  /** 采样周期（ms；缺省 50） */
  readonly intervalMs?: number
  /** 统计窗口（ms；缺省 60_000） */
  readonly windowMs?: number
  /** 卡顿即时告警阈值（ms；缺省 10_000） */
  readonly stallAlarmMs?: number
  /** 当前拍号（告警行标注） */
  readonly seq: () => number
  readonly log: (line: string) => void
  /** 时钟注入（缺省 Date.now） */
  readonly now?: () => number
  /** 卡点定位（缺省不定位＝行内打「未知」）：from=卡前最后一次采样时刻，to=发现卡顿的时刻 */
  readonly locateStall?: (fromMs: number, toMs: number) => LoopStallLocation | undefined
  /** 定时器是否 unref（缺省 true） */
  readonly unref?: boolean
}

/** 窗口翻转行的最低 max（ms）：低于此不打（一行/分钟的成本控制口径不变） */
const WINDOW_LOG_MIN_MS = 1000

export function startLoopLagSampler(opts: LoopLagSamplerOptions): LoopLagSampler {
  const intervalMs = opts.intervalMs ?? 50
  const windowMs = opts.windowMs ?? 60_000
  const stallAlarmMs = opts.stallAlarmMs ?? 10_000
  const now = opts.now ?? ((): number => Date.now())
  let windowStart = now()
  let lastSampleAt = windowStart
  let max = 0
  let lastStall: LoopStallInfo | null = null
  let disposed = false

  const sample = (at = now()): number => {
    if (disposed) return 0
    const drift = at - lastSampleAt - intervalMs
    lastSampleAt = at
    if (drift > stallAlarmMs) {
      // 卡顿即时告警：自成一窗（本行即证据，不等翻转、不依赖进程活到下一窗）；task-187：带上主线程最后活动位置
      const seq = opts.seq()
      const loc = opts.locateStall?.(at - drift - intervalMs, at)
      const where = loc === undefined ? '未知（窗内无位置戳）' : `${loc.point}@${new Date(loc.at).toISOString()}（其后空档≈${String(loc.gapMs)}ms）`
      lastStall = { ms: drift, at, seq, point: loc?.point ?? null, pointAt: loc?.at ?? null, gapMs: loc?.gapMs ?? null }
      opts.log(
        `[loop-lag] stall lagMs=${String(drift)} seq=${String(seq)}（单次漂移>${String(stallAlarmMs)}ms：事件循环被同步段阻塞；围栏续期同期停摆，见 fence-backstop）主线程最后活动位置=${where}`,
      )
      windowStart = at
      max = drift
      return drift
    }
    // 先记后翻：本窗 max 含本次漂移，翻转行不再丢掉卡顿前积累
    if (drift > max) max = drift
    if (at - windowStart > windowMs) {
      if (max > WINDOW_LOG_MIN_MS) {
        opts.log(`[loop-lag] lagMs=${String(max)} seq=${String(opts.seq())}`)
      }
      windowStart = at
      max = 0
    }
    return drift
  }

  const timer = setInterval(() => sample(), intervalMs)
  if (opts.unref !== false) timer.unref?.()

  return {
    sample,
    maxMs: () => max,
    windowMs: (at = now()) => Math.max(1, at - windowStart),
    lastStallMs: () => lastStall?.ms ?? null,
    lastStall: () => lastStall,
    healthz: () => {
      const base = { lagMs: max, windowMs: Math.max(1, now() - windowStart) }
      return lastStall === null ? base : { ...base, lastStall }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      clearInterval(timer)
    },
  }
}
