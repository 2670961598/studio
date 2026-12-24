/**
 * serve/config-proposal-l3 —— L3 配置解析/交叉校验（从 config.ts 拆件，守住 600 行阈）
 *
 * 依据：docs/quality/proposal-import-l3.md §5。proposalAutoCreate 枚举 false|canary|on：
 * 裸 false/串 false 归一 false；canary/on 接受；bool true/'true'/未知串/非法值 CONFIG_INVALID 拒启。
 * proposalL3.* 校验 trigger/runAfter/timezone/settle/grace/maxLagDays/domainAllowlist；
 * 白名单只允许默认允许枚举，禁止集/other/未知 token/空清单 CONFIG_INVALID。不新增 killSwitch。
 */
import { intInRange, oneOf, str } from './coerce.ts'
import {
  PROPOSAL_AUTO_DEFAULT_ALLOWLIST,
  PROPOSAL_AUTO_DOMAIN_OTHER,
  PROPOSAL_AUTO_DOMAIN_TOKEN_RE,
  PROPOSAL_AUTO_HARD_DENIED_DOMAINS,
  type ProposalAutoCreateMode,
  type ProposalL3Config,
} from '../../control/proposal-import/types.ts'

export interface ProposalL3ConfigTarget {
  proposalAutoCreate: ProposalAutoCreateMode
  proposalProgram: { enabled: boolean; l2: boolean; autoCreateDailyCap: number }
  proposalL3: ProposalL3Config
}

const ALLOWED_DOMAIN_SET = new Set<string>(PROPOSAL_AUTO_DEFAULT_ALLOWLIST)
const DENIED_DOMAIN_SET = new Set<string>(PROPOSAL_AUTO_HARD_DENIED_DOMAINS)

export function parseProposalAutoCreateMode(value: unknown): ProposalAutoCreateMode {
  if (value === false || value === 'false') return 'false'
  if (value === 'canary' || value === 'on') return value
  throw new Error(
    `CONFIG_INVALID/proposalAutoCreate：须为 false|canary|on（实得 ${String(value)}；bool true/'true'/未知值拒启）`,
  )
}

export function parseProposalDomainAllowlist(value: unknown, key: string): string[] {
  const raw = str(value, key)
  const tokens = raw.split(/[;,]/).map((t) => t.trim()).filter((t) => t !== '')
  if (tokens.length === 0) throw new Error(`CONFIG_INVALID/${key}：白名单不能为空`)
  const out: string[] = []
  for (const token of tokens) {
    if (!PROPOSAL_AUTO_DOMAIN_TOKEN_RE.test(token)) {
      throw new Error(`CONFIG_INVALID/${key}：非法 domain token（实得 ${token}）`)
    }
    if (token === PROPOSAL_AUTO_DOMAIN_OTHER || DENIED_DOMAIN_SET.has(token)) {
      throw new Error(`CONFIG_INVALID/${key}：禁止域/other 不可配置放行（实得 ${token}）`)
    }
    if (!ALLOWED_DOMAIN_SET.has(token)) {
      throw new Error(`CONFIG_INVALID/${key}：未知/不可配置 domain（实得 ${token}）`)
    }
    if (!out.includes(token)) out.push(token)
  }
  return out
}

function parseRunAfter(value: unknown, key: string): string {
  const raw = str(value, key)
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw)) throw new Error(`CONFIG_INVALID/${key}：须为 HH:MM 00:00-23:59（实得 ${raw}）`)
  return raw
}

function parseTimezone(value: unknown, key: string): string {
  const raw = str(value, key)
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw })
  } catch {
    throw new Error(`CONFIG_INVALID/${key}：非法 IANA 时区（实得 ${raw}）`)
  }
  return raw
}

/** 处理 L3 相关扁平键；命中返回 true */
export function coerceProposalL3Key(cfg: ProposalL3ConfigTarget, key: string, value: unknown): boolean {
  switch (key) {
    case 'proposalAutoCreate':
      cfg.proposalAutoCreate = parseProposalAutoCreateMode(value)
      return true
    case 'proposalProgram.autoCreateDailyCap':
      cfg.proposalProgram.autoCreateDailyCap = intInRange(value, key, 0, 3)
      return true
    case 'proposalL3.trigger':
      cfg.proposalL3.trigger = oneOf(value, key, 'posts', 'ready', 'manual')
      return true
    case 'proposalL3.runAfter':
      cfg.proposalL3.runAfter = parseRunAfter(value, key)
      return true
    case 'proposalL3.timezone':
      cfg.proposalL3.timezone = parseTimezone(value, key)
      return true
    case 'proposalL3.settleSeconds':
      cfg.proposalL3.settleSeconds = intInRange(value, key, 0, 3600)
      return true
    case 'proposalL3.graceMinutes':
      cfg.proposalL3.graceMinutes = intInRange(value, key, 0, 720)
      return true
    case 'proposalL3.maxLagDays':
      cfg.proposalL3.maxLagDays = intInRange(value, key, 0, 30)
      return true
    case 'proposalL3.domainAllowlist':
      cfg.proposalL3.domainAllowlist = parseProposalDomainAllowlist(value, key)
      return true
    default:
      return false
  }
}
