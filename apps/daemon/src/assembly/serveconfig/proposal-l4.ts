/**
 * serve/config-proposal-l4 —— 部件 S/A（L4 来源 hold 闸 + 自动放行闸）配置解析
 *
 * 依据：docs/quality/proposal-import-l4.md §4.1/§6.1。proposalSourceHold 仅收裸布尔；
 * proposalAutoImplement 仅 false|canary|on（裸 false 归一 false；bool true/'true'/未知值拒启）；
 * proposalProgram.autoImplementDailyCap 0..1 整数（>1/负值/非整数拒启）；A 开且 S 关拒启。
 * 缺省全关；A 默认关不装配零读取/零写/零日志。
 */
import { intInRange } from './coerce.ts'
import type { ProposalAutoImplementMode } from '../../control/proposal-import/types.ts'

export interface ProposalL4ConfigTarget {
  proposalSourceHold: boolean
  proposalAutoImplement: ProposalAutoImplementMode
  proposalProgram: { autoImplementDailyCap: number }
}

export function parseProposalSourceHold(value: unknown): boolean {
  if (value === false) return false
  if (value === true) return true
  throw new Error(
    `CONFIG_INVALID/proposalSourceHold：须为布尔 true|false（仅裸 bool；字符串/数字/未知值拒启；实得 ${String(value)}）`,
  )
}

export function parseProposalAutoImplementMode(value: unknown): ProposalAutoImplementMode {
  if (value === false || value === 'false') return 'false'
  if (value === 'canary' || value === 'on') return value
  throw new Error(
    `CONFIG_INVALID/proposalAutoImplement：须为 false|canary|on（实得 ${String(value)}；bool true/'true'/未知值拒启）`,
  )
}

/** 交叉校验：A 开必须 S=true；否则 CONFIG_INVALID 拒启（不静默降级） */
export function validateProposalL4Cross(cfg: { proposalSourceHold: boolean; proposalAutoImplement: ProposalAutoImplementMode }): void {
  if (cfg.proposalAutoImplement !== 'false' && cfg.proposalSourceHold !== true) {
    throw new Error('CONFIG_INVALID/proposalAutoImplement：部件 A 开启要求 proposalSourceHold=true（交叉闸 fail-closed 拒启）')
  }
}

/** 处理部件 S/A 配置键；命中返回 true */
export function coerceProposalL4Key(cfg: ProposalL4ConfigTarget, key: string, value: unknown): boolean {
  if (key === 'proposalSourceHold') {
    cfg.proposalSourceHold = parseProposalSourceHold(value)
    return true
  }
  if (key === 'proposalAutoImplement') {
    cfg.proposalAutoImplement = parseProposalAutoImplementMode(value)
    return true
  }
  if (key === 'proposalProgram.autoImplementDailyCap') {
    try {
      cfg.proposalProgram.autoImplementDailyCap = intInRange(value, key, 0, 1)
    } catch {
      throw new Error(
        `CONFIG_INVALID/proposalProgram.autoImplementDailyCap：须为 0..1 的整数（实得 ${String(value)}）`,
      )
    }
    return true
  }
  return false
}
