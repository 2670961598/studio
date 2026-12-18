/**
 * control/proposal-import/serve-wire —— L2 建单桥 serve 装配辅助（把 Ledger 适配成最小 store 面）
 *
 * 依赖方向：assembly → control 合法；本件只做 ledger/kv/事件适配与开关短路，默认关=undefined。
 */
import type { FlowPlatform } from '@studio-next/contract'
import type { Ledger } from '@studio-next/store'
import { createProposalImportFace } from './consumer.ts'
import { resolveProposalImportApprovalKeys } from './approval-keys.ts'
import type { ProposalApprovalKey, ProposalImportFace, ProposalImportStore, ProposalImportSwitches } from './types.ts'

export interface WireProposalImportParams {
  switches: ProposalImportSwitches
  rootDir: string
  companyDir?: string
  company: string
  platform: FlowPlatform
  ledger: Ledger
  clock: () => number
  makeId: (ts: number) => string
  log: (line: string) => void
  approvalKeys?: readonly ProposalApprovalKey[]
  people: () => ReadonlyArray<{ id: string }>
  auditActor: string
  auditDeptFallback: string
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
  requestFile?: string
  approvalsFile?: string
  p0DailyCap?: number
  p1DailyCap?: number
}

function ledgerStore(ledger: Ledger): ProposalImportStore {
  return {
    kvGet: (key) => ledger.kvGet(key),
    kvSet: (key, value) => ledger.kvSet(key, value),
    appendEvent: (rec) => ledger.appendEvent(rec),
    listProposalEntries: () => {
      const rows = ledger.db.prepare("SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.%'").all() as unknown as Array<Record<string, unknown>>
      const out: Array<{ key: string; value: string }> = []
      for (const row of rows) {
        if (typeof row['key'] === 'string' && typeof row['value'] === 'string') {
          out.push({ key: row['key'], value: row['value'] })
        }
      }
      return out
    },
  }
}

/** 四重开关全满足（且 proposalAutoCreate 严格 false）+ companyDir 存在才装配；否则 undefined=面关 */
export function wireProposalImportFace(p: WireProposalImportParams): ProposalImportFace | undefined {
  const on = p.switches.programEnabled && p.switches.l2 && p.switches.importEnabled && p.switches.proposalAutoCreate === false
  if (!on || p.companyDir === undefined || p.companyDir.trim() === '') return undefined
  return createProposalImportFace({
    switches: p.switches,
    rootDir: p.rootDir,
    companyDir: p.companyDir,
    company: p.company,
    platform: p.platform,
    store: ledgerStore(p.ledger),
    clock: p.clock,
    makeId: p.makeId,
    log: p.log,
    approvalKeys: p.approvalKeys ?? [],
    people: p.people,
    auditActor: p.auditActor,
    auditDeptFallback: p.auditDeptFallback,
    ...(p.writeMode !== undefined ? { writeMode: p.writeMode } : {}),
    ...(p.requestFile !== undefined ? { requestFile: p.requestFile } : {}),
    ...(p.approvalsFile !== undefined ? { approvalsFile: p.approvalsFile } : {}),
    ...(p.p0DailyCap !== undefined ? { p0DailyCap: p.p0DailyCap } : {}),
    ...(p.p1DailyCap !== undefined ? { p1DailyCap: p.p1DailyCap } : {}),
  })
}

export interface ServeProposalImportConfigLike {
  rootDir: string
  companyDir?: string
  company: string
  proposalProgram: { enabled: boolean; l2: boolean }
  proposalImport: { enabled: boolean; p0DailyCap: number; p1DailyCap: number; requestFile: string; approvalsFile: string; approvalKeysFile?: string }
  proposalAutoCreate: boolean
}

/** runtime.ts 一行接线入口：config 形状结构化匹配（control 不反向 import assembly） */
export function wireProposalImportFromServe(p: {
  config: ServeProposalImportConfigLike
  ledger: Ledger
  platform: FlowPlatform
  clock: () => number
  makeId: (ts: number) => string
  log: (line: string) => void
  approvalKeys?: readonly ProposalApprovalKey[]
  env?: Record<string, string | undefined>
  people: () => ReadonlyArray<{ id: string }>
  auditActor: string
  auditDeptFallback: string
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
}): ProposalImportFace | undefined {
  const c = p.config
  const enabled = c.proposalProgram.enabled && c.proposalProgram.l2 && c.proposalImport.enabled && c.proposalAutoCreate === false
  const approvalKeys = resolveProposalImportApprovalKeys({
    enabled,
    rootDir: c.rootDir,
    log: p.log,
    ...(p.approvalKeys !== undefined ? { injected: p.approvalKeys } : {}),
    ...(c.proposalImport.approvalKeysFile !== undefined ? { configuredFile: c.proposalImport.approvalKeysFile } : {}),
    ...(p.env !== undefined ? { env: p.env } : {}),
  })
  return wireProposalImportFace({
    switches: {
      programEnabled: c.proposalProgram.enabled,
      l2: c.proposalProgram.l2,
      importEnabled: c.proposalImport.enabled,
      proposalAutoCreate: c.proposalAutoCreate,
    },
    rootDir: c.rootDir,
    ...(c.companyDir !== undefined ? { companyDir: c.companyDir } : {}),
    company: c.company,
    platform: p.platform,
    ledger: p.ledger,
    clock: p.clock,
    makeId: p.makeId,
    log: p.log,
    ...(approvalKeys !== undefined ? { approvalKeys } : {}),
    people: p.people,
    auditActor: p.auditActor,
    auditDeptFallback: p.auditDeptFallback,
    ...(p.writeMode !== undefined ? { writeMode: p.writeMode } : {}),
    requestFile: c.proposalImport.requestFile,
    approvalsFile: c.proposalImport.approvalsFile,
    p0DailyCap: c.proposalImport.p0DailyCap,
    p1DailyCap: c.proposalImport.p1DailyCap,
  })
}
