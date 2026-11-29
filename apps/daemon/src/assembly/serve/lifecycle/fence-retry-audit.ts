/**
 * serve/lifecycle/fence-retry-audit —— 写者围栏续期重试的日志与审计面（task-178）
 *
 * 依据：docs/quality/writer-fencing.md §7.2。心跳（store `fencing/heartbeat.ts`）在**瞬时类**续期失败时
 * 回调 `onRetry`：
 *   - `scheduled`：已排定一次退避重试——只留一行 error 日志（瞬时失败可能自愈，不落账防刷屏）；
 *   - `recovered`：该次重试成功、已恢复正常周期——一行日志 + 既有事件词 `ESCALATE` 落账留痕
 *     （note 以 `WRITER_FENCE;RENEW_RETRY;recovered;` 起；落账失败只留日志，不二次抛错——
 *     回调抛错不得影响心跳状态机）。
 * 终态失败（重试仍失败/裁决类）不在此处：沿用心跳 `onError` → runServe fail-closed 停机路径。
 * 不新增事件词、不改契约（先例：engine/fencing/platform-fence.ts `onReceiptUnknown` ESCALATE 审计）。
 */
import type { CompanySnapshot } from '@studio-next/contract'
import type { Ledger, WriterFenceRetryEvent } from '@studio-next/store'
import { appendDaemonEvent, eventMetaOf } from '../../../control/restart/channel.ts'

export interface FenceRetryAuditDeps {
  readonly ledger: Ledger
  readonly company: string
  readonly snapshot: CompanySnapshot
  /** error 日志出口（缺省 console.error） */
  readonly errorLine?: (line: string) => void
  /** 普通日志出口（缺省 console.log） */
  readonly log?: (line: string) => void
  /** 审计事件时间戳时钟（缺省 Date.now） */
  readonly now?: () => number
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** note 值清洗（同 control/restart/channel.ts noteValue 口径：不落换行/分号，长度有界） */
function noteValue(value: string, max = 200): string {
  const flat = value.replace(/[\r\n;]+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 构造心跳 `onRetry` 回调（观测/审计面：恒不抛） */
export function createFenceRetryAudit(deps: FenceRetryAuditDeps): (event: WriterFenceRetryEvent) => void {
  const errorLine = deps.errorLine ?? ((line: string): void => {
    console.error(line)
  })
  const log = deps.log ?? ((line: string): void => {
    console.log(line)
  })
  const now = deps.now ?? ((): number => Date.now())
  return (event: WriterFenceRetryEvent): void => {
    if (event.kind === 'scheduled') {
      errorLine(
        `[serve] 写者围栏续期失败（瞬时类；${String(event.retryInMs)}ms 后重试一次，再失败即 fail-closed 停机）：${errText(event.err)}`,
      )
      return
    }
    const note =
      `WRITER_FENCE;RENEW_RETRY;recovered;token=${String(event.grant.token)};renewSeq=${String(event.grant.renewSeq)}` +
      `;retryInMs=${String(event.retryInMs)};cause=${noteValue(errText(event.err))}`
    log(`[serve] 写者围栏续期重试成功（已恢复正常周期；审计 ESCALATE 留痕）：${note}`)
    try {
      const { level, dept } = eventMetaOf(deps.snapshot, undefined, deps.company)
      appendDaemonEvent(deps.ledger, { event: 'ESCALATE', company: deps.company, level, dept, note, now: now() })
    } catch (err) {
      errorLine(`[serve] 写者围栏续期重试成功，但审计落账失败（已留日志）：${errText(err)}`)
    }
  }
}
