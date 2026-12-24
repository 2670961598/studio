#!/usr/bin/env node
/**
 * proposal-review-domain.mjs —— L1 评审 domain 字段契约 helper（纯函数；无 IO）
 *
 * 规则唯一源 = docs/quality/proposal-review.md §2.3（上游设计
 * docs/quality/proposal-import-l3.md §3.2）：冻结枚举、仅 adopt 必填、
 * 不得推断/预填默认、禁宿主路径/换行/超长；硬禁止域与 other 永不放行。
 */
export const ALLOWED_DOMAINS = ['docs', 'tests', 'readonly-ops', 'scripts', 'config-ops', 'observability']
export const DENIED_DOMAINS = [
  'cross-dept',
  'contract',
  'permission',
  'security',
  'production-config',
  'budget',
  'organization',
  'deployment',
  'credentials',
]
export const DOMAIN_OTHER = 'other'
export const DOMAIN_TOKEN_RE = /^[a-z][a-z0-9-]{0,31}$/
export const DOMAIN_MAX_LEN = 32

/** 检测宿主路径/换行/控制字符（明确拒绝，不把输入原样回显）。 */
export function hasHostPathLike(value) {
  if (typeof value !== 'string') return false
  return /[\\/]/.test(value) || /^[A-Za-z]:/.test(value) || /\.\./.test(value) || /[\r\n\t\0]/.test(value)
}

/**
 * 校验 review item 的 domain。
 * 返回 { ok, value, reason? }；value 为写入 triage 的字符串（pending/reject 缺省为 ''）。
 * @param {unknown} raw
 * @param {{ verdict?: string, label?: string }} [opts]
 */
export function validateDomain(raw, { verdict = '', label = 'item' } = {}) {
  const adopt = verdict === 'adopt'
  if (raw === undefined || raw === null || raw === '') {
    if (adopt) {
      return { ok: false, value: '', reason: `${label}: adopt requires non-empty domain (allowed: ${ALLOWED_DOMAINS.join('|')})` }
    }
    return { ok: true, value: '' }
  }
  if (typeof raw !== 'string') {
    return { ok: false, value: '', reason: `${label}: domain must be a string` }
  }
  if (hasHostPathLike(raw)) {
    return { ok: false, value: '', reason: `${label}: domain must not contain host path, newline or control chars` }
  }
  if (raw.length > DOMAIN_MAX_LEN) {
    return { ok: false, value: '', reason: `${label}: domain too long (max ${DOMAIN_MAX_LEN} chars)` }
  }
  if (!DOMAIN_TOKEN_RE.test(raw)) {
    return { ok: false, value: '', reason: `${label}: invalid domain token (must match ${DOMAIN_TOKEN_RE})` }
  }
  if (DENIED_DOMAINS.includes(raw)) {
    return { ok: false, value: '', reason: `${label}: domain "${raw}" is hard-denied and never allowed` }
  }
  if (raw === DOMAIN_OTHER) {
    return { ok: false, value: '', reason: `${label}: domain "other" is denied; choose a concrete allowed domain or route to L2` }
  }
  if (!ALLOWED_DOMAINS.includes(raw)) {
    return { ok: false, value: '', reason: `${label}: unknown domain "${raw}" (allowed: ${ALLOWED_DOMAINS.join('|')})` }
  }
  return { ok: true, value: raw }
}
