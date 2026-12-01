/**
 * activity-point —— 主线程活动位置追踪器（task-187；docs/quality/event-loop-stall-bound.md §8.4）
 * 放 engine/tools（control／engine／assembly 三域都要落戳；纵向表只冻结 control→engine/tools，20-§十五.二）。
 *
 * 事故（2026-12-01 06:00）：主线程被 engine.tick 内某同步段卡住 ≈123–133s，解卡即 fail-closed 自停——
 * 事后只剩「tick 内」这一级定位，没有证据指向哪一段。loop-lag 采样器只能说**卡了多久**，说不出**卡在哪**：
 * 主线程卡住时自己记不了账。本件用「进入每段之前先落一个位置戳」绕开这一点：
 *   - markActivity(point)：进入相位/同步段前 O(1) 落戳（环形 256 条：point＋时间）；
 *   - locateStall(from, to)：解卡后由采样器/兜底接线调用——取 (from, to] 内的戳，找**相邻两戳的最大空档**；
 *     空档前那个戳 = 卡住主线程的段（正常戳间距 ≤ 一拍 3s，卡顿告警线 10s，空档无歧义）；
 *     若窗内只有卡前戳（采样回调先于解卡后的任何落戳跑），末戳即卡点——以「末戳距观测时刻 ≥ STALL_GAP_MIN_MS」
 *     为限：解卡首戳先于采样回调时窗内只剩解卡后戳（距观测仅几毫秒）⇒ undefined，调用方如实打「未知」。
 *   - latestStall(minGapMs)：不带时间窗的回看（兜底接线用：解卡后只知道「静默 ≥ intervalMs」）——
 *     取最近一次 ≥ minGapMs 的相邻空档前戳；无空档且末戳距今 ≥ minGapMs → 末戳即卡点；否则 undefined。
 * 纯内存、不落盘、不参与任何判据；证据靠解卡后的即时日志行（`[loop-lag] stall`／`[fence-backstop]`）落盘。
 * 戳点词表（稳定、可 grep）：tick.<相位>｜collect.<段>｜phase.<段>｜account.<段>｜serve.<拍边界步>。
 */
export interface ActivityMark {
  readonly point: string
  readonly at: number
}

/** 卡点定位结果：point=卡前最后进入的段；gapMs=其后到下一戳（或到观测时刻）的空档 */
export interface StallLocation {
  readonly point: string
  readonly at: number
  readonly gapMs: number
  readonly nextPoint: string | null
}

const CAPACITY = 256
/** 相邻两戳空档 ≥ 此值才认作卡顿空档（低于此：窗内末戳即卡点） */
const STALL_GAP_MIN_MS = 1_000
/** 窗口右沿容差：覆盖「解卡后同一定时器相位里先落戳、后采样」的情形 */
const WINDOW_TOLERANCE_MS = 25

const marks: ActivityMark[] = []

/** 进入一段之前落戳（O(1)；环形覆盖最旧） */
export function markActivity(point: string, at: number = Date.now()): void {
  if (marks.length >= CAPACITY) marks.shift()
  marks.push({ point, at })
}

/** 最近一次落戳的段名（当前/刚进入的段；无戳＝'-'） */
export function currentActivityPoint(): string {
  return marks.length === 0 ? '-' : (marks[marks.length - 1] as ActivityMark).point
}

export function recentActivityMarks(): readonly ActivityMark[] {
  return marks
}

/** 定位 (fromMs, toMs] 内的卡点（见头注；窗内无戳＝undefined，调用方如实打「未知」） */
export function locateStall(fromMs: number, toMs: number): StallLocation | undefined {
  const inWindow = marks.filter((m) => m.at > fromMs && m.at <= toMs + WINDOW_TOLERANCE_MS)
  if (inWindow.length === 0) return undefined
  let bestGap = -1
  let bestIdx = -1
  for (let i = 1; i < inWindow.length; i += 1) {
    const gap = (inWindow[i] as ActivityMark).at - (inWindow[i - 1] as ActivityMark).at
    if (gap > bestGap) {
      bestGap = gap
      bestIdx = i - 1
    }
  }
  if (bestIdx >= 0 && bestGap >= STALL_GAP_MIN_MS) {
    const m = inWindow[bestIdx] as ActivityMark
    return { point: m.point, at: m.at, gapMs: bestGap, nextPoint: (inWindow[bestIdx + 1] as ActivityMark).point }
  }
  // 窗内无 ≥STALL_GAP_MIN_MS 的相邻空档 ⇒ 末戳只在「距观测时刻 ≥ STALL_GAP_MIN_MS」时才是卡点（卡前戳、解卡后尚未落下一戳）。
  // 否则末戳是解卡之后才落的（卡在未落戳段、解卡首戳先于采样回调跑 ⇒ 卡前戳在窗外）：如实 undefined，不把解卡后戳当卡点。
  // 采样器只在漂移 >10s 时回看 ⇒ 真卡前戳必有 to−at ≫ STALL_GAP_MIN_MS，此条件不会漏判。
  const last = inWindow[inWindow.length - 1] as ActivityMark
  const tailGap = Math.max(0, toMs - last.at)
  if (tailGap < STALL_GAP_MIN_MS) return undefined
  return { point: last.point, at: last.at, gapMs: tailGap, nextPoint: null }
}

/**
 * 不带时间窗的卡点回看（兜底接线用：解卡后只知道「静默 ≥ intervalMs」，不知道卡了几时开始）——
 * 取戳环里**最近一次 ≥ minGapMs 的相邻空档**（空档前的戳=卡点）；无相邻空档但末戳距今 ≥ minGapMs
 * （解卡后还没落到下一个戳）→ 末戳即卡点；都没有＝undefined。
 * 调用方给的 minGapMs 应 ≥ 触发条件（兜底 intervalMs）：正常戳间距 ≤ 一拍（tickMs），不会误报。
 */
export function latestStall(minGapMs: number, now: number = Date.now()): StallLocation | undefined {
  let bestGap = -1
  let bestIdx = -1
  for (let i = 1; i < marks.length; i += 1) {
    const gap = (marks[i] as ActivityMark).at - (marks[i - 1] as ActivityMark).at
    if (gap >= minGapMs && gap > bestGap) {
      bestGap = gap
      bestIdx = i - 1
    }
  }
  if (bestIdx >= 0) {
    const m = marks[bestIdx] as ActivityMark
    return { point: m.point, at: m.at, gapMs: bestGap, nextPoint: (marks[bestIdx + 1] as ActivityMark).point }
  }
  const last = marks[marks.length - 1]
  if (last !== undefined && now - last.at >= minGapMs) {
    return { point: last.point, at: last.at, gapMs: now - last.at, nextPoint: null }
  }
  return undefined
}

/** 测试用：清空戳环 */
export function resetActivityPoints(): void {
  marks.length = 0
}
