/**
 * control/proposal-import/l4-wire —— 部件 A serve 装配（默认关零副作用）
 *
 * 依据：docs/quality/proposal-import-l4.md §4.1/§6.1。仅当交叉闸全部满足（proposalSourceHold
 * =true、program.enabled/l2/import.enabled、proposalAutoCreate∈{canary,on}、
 * proposalAutoImplement∈{canary,on}）时装配；否则 undefined（不读密钥/台账/文件/日志）。
 */
import type { Ledger } from '@studio-next/store'
import { createProposalL4Gate, type ProposalL4GateFace } from './l4-gate.ts'
import { resolveProposalImportApprovalKeys } from './approval-keys.ts'
import {
  PROPOSAL_AUTO_MODES,
  PROPOSAL_AUTO_IMPLEMENT_MODES,
  PROPOSAL_L4_ACTOR,
  type ProposalApprovalKey,
  type ProposalAutoCreateMode,
  type ProposalAutoImplementMode,
  type ProposalImportStore,
  type ProposalL3Config,
} from './types.ts'

function ledgerStore(ledger: Ledger): ProposalImportStore {
  return {
    kvGet: (key) => ledger.kvGet(key),
    kvSet: (key, value) => ledger.kvSet(key, value),
    kvDelete: (key) => { ledger.db.prepare('DELETE FROM daemon_kv WHERE key = ?').run(key) },
    appendEvent: (rec) => ledger.appendEvent(rec),
    listProposalEntries: () => {
      // 仅取 L2/L3/S 需要的索引族（每拍有界；不扫 events/PATROL，不返回 l4.*/auto.run.* 等累积键）。
      const rows = ledger.db
        .prepare("SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.seen.%' OR key LIKE 'proposal.PROP-%' OR key LIKE 'proposal.auto.pending.%'")
        .all() as unknown as Array<Record<string, unknown>>
      const out: Array<{ key: string; value: string }> = []
      for (const row of rows) {
        if (typeof row['key'] === 'string' && typeof row['value'] === 'string') out.push({ key: row['key'], value: row['value'] })
      }
      return out
    },
    listL4DispatchEntries: () => {
      // A 自身状态按精确族单独读取（不混入通用索引列表，不用 proposal.%
      // 或 proposal.l4.% 宽查）；release/violation/releaseConsumed 走精确单键 kvGet。
      const rows = ledger.db
        .prepare("SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.l4.dispatch.%'")
        .all() as unknown as Array<Record<string, unknown>>
      const out: Array<{ key: string; value: string }> = []
      for (const row of rows) {
        if (typeof row['key'] === 'string' && typeof row['value'] === 'string') out.push({ key: row['key'], value: row['value'] })
      }
      return out
    },
  }
}

export interface ServeProposalL4ConfigLike {
  rootDir: string
  company: string
  proposalSourceHold: boolean
  proposalAutoImplement: ProposalAutoImplementMode
  proposalProgram: { enabled: boolean; l2: boolean; autoImplementDailyCap: number }
  proposalImport: { enabled: boolean; approvalKeysFile?: string }
  proposalAutoCreate: ProposalAutoCreateMode
  proposalL3?: Pick<ProposalL3Config, 'timezone'>
}

export function wireProposalL4GateFromServe(p: {
  config: ServeProposalL4ConfigLike
  ledger: Ledger
  clock: () => number
  makeId: (ts: number) => string
  log: (line: string) => void
  approvalKeys?: readonly ProposalApprovalKey[]
  env?: Record<string, string | undefined>
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
}): ProposalL4GateFace | undefined {
  const c = p.config
  const mode = c.proposalAutoImplement
  if (!PROPOSAL_AUTO_IMPLEMENT_MODES.has(mode) || mode === 'false') return undefined
  const gates =
    c.proposalSourceHold === true && c.proposalProgram.enabled === true && c.proposalProgram.l2 === true &&
    c.proposalImport.enabled === true && PROPOSAL_AUTO_MODES.has(c.proposalAutoCreate) &&
    (c.proposalAutoCreate === 'canary' || c.proposalAutoCreate === 'on')
  if (!gates) return undefined
  const approvalKeys = resolveProposalImportApprovalKeys({
    enabled: true,
    rootDir: c.rootDir,
    log: p.log,
    ...(p.approvalKeys !== undefined ? { injected: p.approvalKeys } : {}),
    ...(c.proposalImport.approvalKeysFile !== undefined ? { configuredFile: c.proposalImport.approvalKeysFile } : {}),
    ...(p.env !== undefined ? { env: p.env } : {}),
  })
  const store = ledgerStore(p.ledger)
  return createProposalL4Gate({
    enabled: true,
    mode: mode === 'canary' ? 'canary' : 'on',
    dailyCap: c.proposalProgram.autoImplementDailyCap ?? 1,
    store,
    company: c.company,
    rootDir: c.rootDir,
    clock: p.clock,
    makeId: p.makeId,
    ...(c.proposalL3?.timezone !== undefined ? { timezone: c.proposalL3.timezone } : {}),
    approvalKeys: approvalKeys ?? [],
    log: p.log,
    ...(p.writeMode !== undefined ? { writeMode: p.writeMode } : {}),
    lookupDispatchFact: (ticket): boolean | undefined => {
      try {
        if (p.ledger.listWorkRecords({ issue: ticket }).length > 0) return true
        return p.ledger
          .queryEvents({ company: c.company, issue: ticket })
          .some((e) => e.event === 'DISPATCH')
      } catch { return undefined }
    },
    hasEscalate: (ticket, reason): boolean => {
      try {
        return p.ledger
          .queryEvents({ company: c.company, issue: ticket })
          .some((e) => e.event === 'ESCALATE' && e.actor === PROPOSAL_L4_ACTOR && typeof e.note === 'string' && e.note.includes('code=L4_AUTO_HOLD') && e.note.includes(`reason=${reason}`))
      } catch { return true }
    },
  })
}
