/**
 * panel/write-mode —— 面板侧写态只读解析器（ARCH-02 I6；不反向依赖 daemon）
 *
 * 读取 SQLite daemon_kv `runtime.write_mode`（daemon WriteModeController 持久化单源）：
 *   - 缺失/空 → read-write
 *   - 合法 JSON → 原样返回
 *   - 损坏/不可读 → fail-closed read-only(host_unreachable)
 */
import type { Ledger } from '@studio-next/store'

export type PanelReadOnlyReason = 'host_unreachable' | 'fenced' | 'takeover_reconcile'

export type PanelWriteMode =
  | { readonly mode: 'read-write' }
  | {
      readonly mode: 'read-only'
      readonly reason: PanelReadOnlyReason
      readonly since: number
      readonly detail: string
    }

export const PANEL_WRITE_MODE_KV_KEY = 'runtime.write_mode'

export function readPanelWriteMode(ledger: Pick<Ledger, 'kvGet'>): PanelWriteMode {
  let raw: string | null
  try {
    raw = ledger.kvGet(PANEL_WRITE_MODE_KV_KEY)
  } catch {
    return { mode: 'read-only', reason: 'host_unreachable', since: 0, detail: '台账写态读取失败（fail-closed）' }
  }
  if (raw === null || raw.trim() === '') return { mode: 'read-write' }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { mode: 'read-only', reason: 'host_unreachable', since: 0, detail: '台账写态格式非法（fail-closed）' }
    }
    const o = parsed as Record<string, unknown>
    if (o['mode'] === 'read-write') return { mode: 'read-write' }
    if (o['mode'] === 'read-only') {
      const reason = o['reason']
      if (reason === 'host_unreachable' || reason === 'fenced' || reason === 'takeover_reconcile') {
        return {
          mode: 'read-only',
          reason,
          since: typeof o['since'] === 'number' && Number.isFinite(o['since']) ? o['since'] : 0,
          detail: typeof o['detail'] === 'string' ? o['detail'] : '',
        }
      }
    }
  } catch {
    // fall through to fail-closed
  }
  return { mode: 'read-only', reason: 'host_unreachable', since: 0, detail: '台账写态损坏（fail-closed）' }
}
