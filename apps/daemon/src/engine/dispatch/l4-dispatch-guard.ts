/**
 * engine/dispatch/l4-dispatch-guard —— 部件 A 执行位显式前置（不自动选人）
 *
 * 依据：docs/quality/proposal-import-l4.md §5.1/AC-L4-06。
 * L4 来源单无合法具名 assignee（票据已有或合法 release 提供）→ fail-closed 拒派，
 * **不调用 resolveDispatchPerson 自动选人、不写回平台 assignee**；非 L4 单原链零变化。
 */
import type { IssueRecord, TicketId } from '@studio-next/contract'
import type { ProposalL4GateFace } from '../../engine/runtime/contract.ts'
import { resolveDispatchPerson, type AssignRuntime, type AutoAssignCarry, type DispatchPersonResolution } from '../assign/auto-assign.ts'

export async function resolveDispatchPersonWithL4(
  rt: AssignRuntime,
  args: {
    ticket: TicketId
    fresh: IssueRecord
    carried?: AutoAssignCarry
    dispatchPersons?: ReadonlyMap<TicketId, string>
  },
  gate: ProposalL4GateFace | undefined,
): Promise<DispatchPersonResolution> {
  if (gate !== undefined && gate.isL3Source(args.ticket)) {
    const ticketAssignee = typeof args.fresh.assignee === 'string' ? args.fresh.assignee.trim() : ''
    if (ticketAssignee === '') {
      const gateAssignee = gate.assigneeFor(args.ticket)?.trim() ?? ''
      if (gateAssignee === '') {
        return { ok: false, detail: 'L4 来源单缺具名 assignee（fail-closed 拒派；不自动选人、不写回平台）' }
      }
      args.fresh.assignee = gateAssignee
    }
  }
  return resolveDispatchPerson(rt, args)
}
