#!/usr/bin/env node
/**
 * proposal-review-kind.mjs —— L1 评审 proposal_kind 字段契约 helper（纯函数；无 IO）
 *
 * 规则唯一源 = docs/quality/proposal-review.md §2.4（上游设计
 * docs/quality/proposal-import-l4.md §8.1/B4）：冻结枚举 ops|feature、仅 adopt 必填、
 * 不得推断/预填默认；缺失/未知读取语义为 unrecognized（不是 feature，L3/L4 保守 skip），
 * 历史 triage 不回填；禁非法值/宿主路径/换行/超长。
 */
import { hasHostPathLike } from './proposal-review-domain.mjs'

export const PROPOSAL_KINDS = ['ops', 'feature']
export const PROPOSAL_KIND_UNRECOGNIZED = 'unrecognized'
export const PROPOSAL_KIND_MAX_LEN = 32

/** 读取语义：只认显式 ops|feature；缺失/未知/空串一律 unrecognized（不默认 feature）。 */
export function classifyProposalKind(value) {
  return PROPOSAL_KINDS.includes(value) ? value : PROPOSAL_KIND_UNRECOGNIZED
}

/**
 * 校验 review item 的 proposal_kind。
 * 返回 { ok, value, reason? }；value 为写入 triage 的字符串（pending/reject 缺省为 ''）。
 * @param {unknown} raw
 * @param {{ verdict?: string, label?: string }} [opts]
 */
export function validateProposalKind(raw, { verdict = '', label = 'item' } = {}) {
  const adopt = verdict === 'adopt'
  if (raw === undefined || raw === null || raw === '') {
    if (adopt) {
      return { ok: false, value: '', reason: `${label}: adopt requires non-empty proposal_kind (allowed: ${PROPOSAL_KINDS.join('|')})` }
    }
    return { ok: true, value: '' }
  }
  if (typeof raw !== 'string') {
    return { ok: false, value: '', reason: `${label}: proposal_kind must be a string` }
  }
  if (hasHostPathLike(raw)) {
    return { ok: false, value: '', reason: `${label}: proposal_kind must not contain host path, newline or control chars` }
  }
  if (raw.length > PROPOSAL_KIND_MAX_LEN) {
    return { ok: false, value: '', reason: `${label}: proposal_kind too long (max ${PROPOSAL_KIND_MAX_LEN} chars)` }
  }
  if (!PROPOSAL_KINDS.includes(raw)) {
    return { ok: false, value: '', reason: `${label}: invalid proposal_kind "${raw}" (allowed: ${PROPOSAL_KINDS.join('|')})` }
  }
  return { ok: true, value: raw }
}
