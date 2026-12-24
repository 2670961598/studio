/**
 * merge/l4-scope-check —— L4 合并前 diff 越权检查接线（引擎→控制面 face 单向调用）
 *
 * 依据：docs/quality/proposal-import-l4.md v2 §2.3/AC-L4-05。只对已有 L4 dispatch 记录的票据
 * 枚举 base..branch 完整 diff（A/M/D/R、二进制/子模块；失败/基线缺位=undefined fail-closed），交 A face
 * `checkMergeDiff`（纯策略+evaluateL4Diff+写 violation/ESCALATE/自动 hold）。非 L4/面关零行为。
 * 覆盖边界：A 放行决策位（新单）无工作分支 diff 可枚举，只读既有 violation 记录 hold；
 * 实际 diff 在执行后/合并前双层检查，阻断合并/推送：
 *   - 合并跑派发前：base=targetBranch、branch=reviewTip（三点 diff=merge-base(target,reviewTip)..reviewTip，
 *     只含工作分支改动，不计入 target 上他人已落提交）；
 *   - 收割收口 push 前：base=已核验合并提交首父（mergeTip^1）、branch=mergeTip（targetBranch tip；
 *     三点 diff 等价 mergeTip^1..mergeTip，只含本次合并引入的改动含冲突解决，不因 reviewTip 已并入而为空，
 *     也不计入 target 上既有/并发他人提交）；基线缺位或枚举失败→scope-undecidable hold。
 */
import type { TicketId } from '@studio-next/contract'
import type { MergeGitPort } from './merge-gate.ts'
import type { MergeRunHost } from './merge-run.ts'

const L4_DISPATCH_PREFIX = 'proposal.l4.dispatch.'

export async function checkL4MergeScope(
  host: MergeRunHost,
  git: MergeGitPort,
  repoDir: string,
  ticket: TicketId,
  base: string | undefined,
  branch: string | undefined,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const gate = host.proposalL4Gate
  if (gate === undefined) return { ok: true }
  let raw: string | null
  try { raw = host.ledger.kvGet(`${L4_DISPATCH_PREFIX}${ticket}`) } catch { return { ok: false, reason: 'state-unavailable' } }
  if (raw === null || raw === '') return { ok: true }
  let entries: Awaited<ReturnType<NonNullable<MergeGitPort['diffEntries']>>> | undefined
  try {
    entries = base !== undefined && branch !== undefined && typeof git.diffEntries === 'function'
      ? await git.diffEntries(repoDir, base, branch)
      : undefined
  } catch { entries = undefined }
  const verdict = gate.checkMergeDiff(ticket, entries)
  if (verdict.checked && !verdict.allow) return { ok: false, reason: verdict.reason ?? 'scope-undecidable' }
  return { ok: true }
}
