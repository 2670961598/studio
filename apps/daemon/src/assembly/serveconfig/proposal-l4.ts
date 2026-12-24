/**
 * serve/config-proposal-l4 —— 部件 S（L3 来源 hold 闸）配置解析
 *
 * 依据：docs/quality/proposal-import-l4.md §4.1。proposalSourceHold 仅收裸布尔：
 * 缺省 false（S 不装配、零读取/零日志/零写）；true 生效；字符串/数字/未知值一律
 * CONFIG_INVALID 拒启（fail-closed，不静默转布尔）。独立于 proposalProgram/proposalAutoCreate。
 */
export interface ProposalL4ConfigTarget {
  proposalSourceHold: boolean
}

export function parseProposalSourceHold(value: unknown): boolean {
  if (value === false) return false
  if (value === true) return true
  throw new Error(
    `CONFIG_INVALID/proposalSourceHold：须为布尔 true|false（仅裸 bool；字符串/数字/未知值拒启；实得 ${String(value)}）`,
  )
}

/** 处理部件 S 配置键；命中返回 true */
export function coerceProposalL4Key(cfg: ProposalL4ConfigTarget, key: string, value: unknown): boolean {
  if (key === 'proposalSourceHold') {
    cfg.proposalSourceHold = parseProposalSourceHold(value)
    return true
  }
  return false
}
