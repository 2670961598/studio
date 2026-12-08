/**
 * agy 终态事件合成（task-140 分片；BC-S2 尺寸阈「先拆后加」，docs/20-§十五）
 *
 * 自 agy.ts **原样搬出**（seatbelt 端子单：agy.ts 撞阈，按 docs/91 拆件纪律只搬不改——
 * 注释逐行保留、行为零漂移）。输入＝伴生状态位＋stdout/stderr 全文＋读取异常；输出＝
 * stream() 一次性 yield 的归一事件，并回填两处公共位（conversation_id / num_turns）。
 * 无进程、无 IO：终稿解析与失败分类在 agy-json.ts，适配器本体（伴生状态/watchdog/kill）在 agy.ts。
 * 只被 agy.ts 与测试直证引用（kimi-wire.ts 同例：不进 index.ts）。
 */
import type { Handle, StreamEvent, TokenCounts } from '@studio-next/contract'
import { agyOutcomeHasModelTurn, parseAgyJson, sanitizeAgyText, type AgyOutcome } from './agy-json.ts'

/** 终态合成所读 / 所回填的伴生状态位（agy.ts 的 SessionState 结构兼容——分片不反向依赖本体） */
export interface AgyTerminalState {
  killed: boolean
  timeoutFired: boolean
  /** promise 落定时留档的退出码（null=被信号杀死；未落定/spawn 失败时 undefined） */
  settledExitCode?: number | null
  /** stream() 收尾时记录的退出码（null=被信号杀死） */
  exitCode?: number | null
  /** CLI 上报 num_turns（未上报 undefined）——本件回填位 */
  cliNumTurns?: number
  /** stdout JSON 捕获的 conversation_id——本件回填位 */
  conversationId?: string
}

/**
 * 终态事件合成（决策树见 stream() 注）：killed=aborted 无终态；timeoutFired=timeout 面；
 * success（log=response＋turn_end.completed）；error（分类 detail＋errorCode＋已上报 usage）；
 * bad-shape/bad-json（非零退出＝退出码面，带脱敏 stderr 片段）。
 */
export function terminalEvents(
  state: AgyTerminalState,
  h: Handle,
  stdoutText: string,
  stderrText: string,
  readError: string | undefined,
): StreamEvent[] {
  if (state.killed) return [] // aborted：不合成终态（四家 killed 同口径）
  if (state.timeoutFired) {
    const detail = 'agy: print 超时（watchdog 已整组回收）——任务未收终稿；检查 --print-timeout 配置与网络/代理'
    return [
      { type: 'log', text: detail },
      { type: 'turn_end', completed: false, error: detail },
    ]
  }
  const outcome = parseAgyJson(stdoutText, stderrText)
  if (outcome.kind === 'success' || outcome.kind === 'error') {
    captureResultMeta(state, h, outcome)
  }
  if (outcome.kind === 'success') {
    return [
      { type: 'log', text: outcome.response },
      { type: 'turn_end', completed: true, ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}) },
    ]
  }
  if (outcome.kind === 'error') {
    const cls = outcome.errorClass
    return [
      { type: 'log', text: `agy ERROR(${cls.kind}): ${cls.detail}` },
      {
        type: 'turn_end',
        completed: false,
        error: cls.detail,
        ...(cls.code !== undefined ? { errorCode: cls.code } : {}),
        ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
      },
    ]
  }
  // bad-shape / bad-json：非零退出走退出码面（证据更直接）；退出码 0/信号＝终稿不可解析面
  const exitCode = state.exitCode ?? state.settledExitCode
  const stderrSnip = sanitizeAgyText(stderrText)
  const tail = `${readError !== undefined ? `${readError}；` : ''}${outcome.reason}${
    stderrSnip !== '' ? `；stderr: ${stderrSnip}` : ''
  }`
  const detail =
    exitCode !== null && exitCode !== undefined && exitCode !== 0
      ? `agy: 进程退出码 ${String(exitCode)}（${tail}）`
      : `agy: stdout 终稿不可解析（${tail}）`
  return [
    { type: 'log', text: detail },
    { type: 'turn_end', completed: false, error: detail },
  ]
}

/**
 * 终稿公共位入账：conversation_id → 伴生状态 + Handle.executorSessionId；num_turns → turns
 * （有效模型回合判据 agyOutcomeHasModelTurn：无证据的失败面记 0，不采信 CLI num_turns——task-149③）
 */
function captureResultMeta(state: AgyTerminalState, h: Handle, outcome: Extract<AgyOutcome, { kind: 'success' | 'error' }>): void {
  if (outcome.conversationId !== undefined) {
    state.conversationId = outcome.conversationId
    ;(h as { executorSessionId?: string }).executorSessionId = outcome.conversationId
  }
  state.cliNumTurns = agyOutcomeHasModelTurn(outcome) ? (outcome.numTurns ?? 1) : 0
}

/** 最后一个带 usage 的 turn_end（agy 终稿单 turn——即 CLI 上报 usage 直录） */
export function lastTurnEndUsage(events: readonly StreamEvent[]): TokenCounts | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e !== undefined && e.type === 'turn_end' && e.usage !== undefined) return e.usage
  }
  return undefined
}
