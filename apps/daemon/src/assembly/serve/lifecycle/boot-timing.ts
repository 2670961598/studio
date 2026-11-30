/**
 * serve/lifecycle/boot-timing —— 启动阶段归因计时器（task-177；docs/quality/writer-fencing.md §9.1）
 *
 * 冷启动 81–160s 的事故里只有「开库同步全量」一块有数字；本模块把 runServe 的关键阶段各打一行
 * `[boot-timing]`（ms 级，时钟/日志注入），让剩余耗时（取围栏前的 X 段、开库后的 Y 段）可归因。
 *
 * 口径：
 *   - `mark(stage)`：内部阶段收口——耗时自**上一阶段**起算，累计自计时器创建（进入 runServe）起算；
 *     上一阶段之后由 `external` 上报的分段（store 开库计时、读取器复核收尾）并入本行括号内；
 *   - `external(stage, ms, note)`：外部上报（不自 lastAt 起算，不改阶段游标）——用于 store `onTiming`
 *     与链后台复核收尾（后者在汇总行之后才到，只打自己的行）；
 *   - `summary()`：源启动（sources.startAll 同步返回）后调用——本身即 `sources` 阶段的收口（不打单独行，
 *     只进汇总行末项），汇总行「至可服务=<累计>ms」；
 *   - **不含**进程启动到进入 runServe 之前的模块装载（本机 ≈2s）——由 guardian `daemon-start` →
 *     API 监听的差值覆盖。
 * 阶段键稳定可机读（文档 §9.1 表）；测试以注入时钟/日志断言行格式，不依赖真实耗时。
 */

/** runServe 内部阶段（文档 §9.1 表；键名即日志键） */
export type BootStage =
  | 'config'
  | 'restart-face'
  | 'company'
  | 'taiga'
  | 'anchors'
  | 'ledger'
  | 'takeover'
  | 'runtime'
  | 'chain-kick'
  | 'api'
  | 'post-fence'
  | 'sources'

/** 外部上报分段：store 开库计时（writer-lease/open/migrate/chain-verify）＋ 链后台全量复核收尾 */
export type BootExternalStage = 'writer-lease' | 'ledger-open' | 'ledger-migrate' | 'chain-verify' | 'chain-reverify'

export interface BootTimer {
  /** 内部阶段收口：打 `[boot-timing] <stage>=<ms>ms（<外部子项…>；<note>；累计 <ms>ms）` */
  mark(stage: BootStage, note?: string): void
  /** 外部上报：打 `[boot-timing] <stage>=<ms>ms（<note>；累计 <ms>ms）`，并在下一个 mark 行里复述 */
  external(stage: BootExternalStage, ms: number, note?: string): void
  /** 汇总行（同时收口 `sources` 阶段）：`[boot-timing] 启动汇总：<stage>=<ms>ms(<子项=..ms>)… sources=<ms>ms｜至可服务=<ms>ms` */
  summary(): void
  /** 已收口阶段耗时快照（只读；测试/验证用） */
  stages(): Readonly<Record<string, number>>
}

export interface BootTimerOptions {
  /** 时钟注入（缺省 performance.now） */
  readonly now?: () => number
  /** 日志面（缺省 console.log） */
  readonly log?: (line: string) => void
}

export function createBootTimer(opts: BootTimerOptions = {}): BootTimer {
  const now = opts.now ?? ((): number => performance.now())
  const log = opts.log ?? ((line: string): void => console.log(line))
  const startedAt = now()
  let lastAt = startedAt
  const timings: Record<string, number> = {}
  /** 上一个 mark 之后收到的外部分段（并入下一个 mark 行） */
  let pendingExternal: { stage: string; ms: number }[] = []
  /** 各阶段的外部子项（汇总行复述） */
  const subsOf: Record<string, { stage: string; ms: number }[]> = {}

  const line = (stage: string, ms: number, parts: string[]): void => {
    log(`[boot-timing] ${stage}=${String(Math.round(ms))}ms${parts.length > 0 ? `（${parts.join('；')}）` : ''}`)
  }
  const cum = (): number => now() - startedAt

  return {
    mark(stage, note) {
      const at = now()
      const ms = at - lastAt
      lastAt = at
      timings[stage] = ms
      const parts = pendingExternal.map((sub) => `${sub.stage}=${String(Math.round(sub.ms))}ms`)
      if (pendingExternal.length > 0) subsOf[stage] = pendingExternal
      pendingExternal = []
      if (note !== undefined) parts.push(note)
      parts.push(`累计 ${String(Math.round(at - startedAt))}ms`)
      line(stage, ms, parts)
    },
    external(stage, ms, note) {
      if (stage !== 'chain-reverify') pendingExternal.push({ stage, ms })
      else timings[stage] = ms
      const parts = note !== undefined ? [note, `累计 ${String(Math.round(cum()))}ms`] : [`累计 ${String(Math.round(cum()))}ms`]
      line(stage, ms, parts)
    },
    summary() {
      // 汇总即 sources 阶段的收口：自上一阶段（post-fence）到源启动完成
      const at = now()
      timings.sources = at - lastAt
      lastAt = at
      const parts = Object.entries(timings)
        .filter(([stage]) => stage !== 'chain-reverify')
        .map(([stage, ms]) => {
          const subs = subsOf[stage]
          return subs === undefined
            ? `${stage}=${String(Math.round(ms))}ms`
            : `${stage}=${String(Math.round(ms))}ms(${subs.map((sub) => `${sub.stage}=${String(Math.round(sub.ms))}ms`).join(' ')})`
        })
      log(`[boot-timing] 启动汇总：${parts.join(' ')}｜至可服务=${String(Math.round(at - startedAt))}ms`)
    },
    stages: () => ({ ...timings }),
  }
}
