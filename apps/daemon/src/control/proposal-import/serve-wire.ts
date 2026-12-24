/**
 * control/proposal-import/serve-wire —— L2/L3 建单桥 serve 装配（Ledger→最小 store 面；默认关）
 *
 * 依赖方向：assembly → control 合法；默认 false 且交叉闸关=undefined 零副作用。
 * 组合面 check() 共享互斥锁：先 L2 人工后 L3 自动（同拍同提案 L2 优先）。
 * 密钥装载按 L2 面条件（program.enabled && l2 && import.enabled + 合法枚举），不再绑定 &&===false。
 */
import type { FlowPlatform } from '@studio-next/contract'
import type { Ledger } from '@studio-next/store'
import { createProposalImportFace } from './consumer.ts'
import { createProposalAutoFace } from './l3-trigger.ts'
import { resolveProposalImportApprovalKeys } from './approval-keys.ts'
import { createProposalSourceHold, type ProposalSourceHoldFace } from './l4-source-hold.ts'
import { readControlSecure } from './proposal-auto-io.ts'
import {
  AUTO_ACTOR,
  PROPOSAL_AUTO_DEFAULT_ALLOWLIST,
  PROPOSAL_AUTO_MODES,
  PROPOSAL_L4_ACTOR,
  PROPOSAL_SOURCE_HOLD_KEY,
  type ProposalApprovalKey,
  type ProposalAutoFace,
  type ProposalImportFace,
  type ProposalImportOutcome,
  type ProposalImportStore,
  type ProposalImportSwitches,
  type ProposalL3Config,
} from './types.ts'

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
  l3?: ProposalL3Config
  autoDailyCap?: number
  l2RequestFile?: string
}

function ledgerStore(ledger: Ledger): ProposalImportStore {
  return {
    kvGet: (key) => ledger.kvGet(key),
    kvSet: (key, value) => ledger.kvSet(key, value),
    kvDelete: (key) => {
      ledger.db.prepare('DELETE FROM daemon_kv WHERE key = ?').run(key)
    },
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

const DEFAULT_L3: ProposalL3Config = {
  trigger: 'posts', runAfter: '09:00', settleSeconds: 60, graceMinutes: 60, maxLagDays: 3,
  domainAllowlist: [...PROPOSAL_AUTO_DEFAULT_ALLOWLIST],
}

function combinedFace(l2: ProposalImportFace | undefined, auto: ProposalAutoFace | undefined, rootDir: string, requestFile: string): ProposalImportFace | undefined {
  if (l2 === undefined && auto === undefined) return undefined
  if (l2 === undefined) {
    return { check: async () => (await auto!.check()) as unknown as ProposalImportOutcome }
  }
  if (auto === undefined) return l2
  let inFlight = false
  return {
    check: async (): Promise<ProposalImportOutcome> => {
      if (inFlight) return { kind: 'busy' }
      inFlight = true
      try {
        const pendingIds = new Set<string>()
        const handledIds = new Set<string>()
        const pre = readControlSecure(rootDir, requestFile)
        let prePid: string | undefined
        if (pre.ok) {
          try {
            const o: unknown = JSON.parse(pre.text)
            if (typeof o === 'object' && o !== null && !Array.isArray(o)) {
              const pid = (o as Record<string, unknown>)['proposal_id']
              if (typeof pid === 'string') prePid = pid
            }
          } catch { /* 坏请求由 L2 拒绝 */ }
        }
        const l2Out = await l2.check()
        if (l2Out.kind === 'busy') return l2Out
        if (l2Out.kind !== 'created' && l2Out.kind !== 'skipped') {
          if (prePid !== undefined) pendingIds.add(prePid)
          if (l2Out.kind === 'rejected' || l2Out.kind === 'failed' || l2Out.kind === 'duplicate') handledIds.add(l2Out.kind === 'duplicate' ? l2Out.id : (l2Out.proposalId ?? prePid ?? ''))
          handledIds.delete('')
        }
        const autoOut = await auto.check({ l2PendingIds: pendingIds, l2HandledIds: handledIds })
        return autoOut as unknown as ProposalImportOutcome
      } finally {
        inFlight = false
      }
    },
  }
}

/** 装配 L2 人工面 + L3 自动面（按开关/交叉闸）；默认关=undefined 零读取零日志 */
export function wireProposalImportFace(p: WireProposalImportParams): ProposalImportFace | undefined {
  const modeOk = PROPOSAL_AUTO_MODES.has(p.switches.proposalAutoCreate)
  const l2Gates = p.switches.programEnabled && p.switches.l2 && p.switches.importEnabled && modeOk
  if (!l2Gates || p.companyDir === undefined || p.companyDir.trim() === '') return undefined
  const l2 = createProposalImportFace({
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
  const mode = p.switches.proposalAutoCreate
  const auto = mode === 'canary' || mode === 'on'
    ? createProposalAutoFace({
      switches: p.switches,
      rootDir: p.rootDir,
      companyDir: p.companyDir,
      company: p.company,
      platform: p.platform,
      store: ledgerStore(p.ledger),
      clock: p.clock,
      makeId: p.makeId,
      log: p.log,
      l3: p.l3 ?? DEFAULT_L3,
      ...(p.autoDailyCap !== undefined ? { autoDailyCap: p.autoDailyCap } : {}),
      ...(p.l2RequestFile !== undefined ? { l2RequestFile: p.l2RequestFile } : {}),
      ...(p.writeMode !== undefined ? { writeMode: p.writeMode } : {}),
    })
    : undefined
  return combinedFace(l2, auto, p.rootDir, p.requestFile ?? 'proposal-import.request.json')
}

export interface ServeProposalImportConfigLike {
  rootDir: string
  companyDir?: string
  company: string
  proposalProgram: { enabled: boolean; l2: boolean; autoCreateDailyCap?: number }
  proposalImport: { enabled: boolean; p0DailyCap: number; p1DailyCap: number; requestFile: string; approvalsFile: string; approvalKeysFile?: string }
  proposalAutoCreate: ProposalImportSwitches['proposalAutoCreate']
  proposalL3: ProposalL3Config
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
  const modeOk = PROPOSAL_AUTO_MODES.has(c.proposalAutoCreate)
  const l2Gates = c.proposalProgram.enabled && c.proposalProgram.l2 && c.proposalImport.enabled && modeOk
  const approvalKeys = resolveProposalImportApprovalKeys({
    enabled: l2Gates,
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
    l3: c.proposalL3,
    autoDailyCap: c.proposalProgram.autoCreateDailyCap ?? 3,
    l2RequestFile: c.proposalImport.requestFile,
  })
}

/** 部件 S：L3 来源 hold 闸装配（默认关零副作用；独立于 L2/L3/L4 业务开关） */
export function wireProposalSourceHoldFromServe(p: {
  config: { company: string; [PROPOSAL_SOURCE_HOLD_KEY]?: boolean }
  ledger: Ledger
  clock: () => number
  makeId: (ts: number) => string
  log?: (line: string) => void
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
}): ProposalSourceHoldFace | undefined {
  if (p.config.proposalSourceHold !== true) return undefined
  const store = ledgerStore(p.ledger)
  return createProposalSourceHold({
    enabled: true,
    store,
    company: p.config.company,
    clock: p.clock,
    makeId: p.makeId,
    ...(p.log !== undefined ? { log: p.log } : {}),
    ...(p.writeMode !== undefined ? { writeMode: p.writeMode } : {}),
    listPatrolL3Issues: (): readonly string[] | null => {
      try {
        const rows = p.ledger.db
          .prepare("SELECT DISTINCT issue FROM events WHERE company = ? AND event = 'PATROL' AND actor = ? AND note LIKE '%intent=proposal-auto-create%'")
          .all(p.config.company, AUTO_ACTOR) as unknown as Array<Record<string, unknown>>
        return rows.map((r) => r['issue']).filter((v): v is string => typeof v === 'string' && v !== '')
      } catch { return null }
    },
    hasEscalate: (ticket, reason): boolean => {
      try {
        return p.ledger
          .queryEvents({ company: p.config.company, issue: ticket })
          .some((e) => e.event === 'ESCALATE' && e.actor === PROPOSAL_L4_ACTOR && typeof e.note === 'string' && e.note.includes('code=L3_SOURCE_HOLD') && e.note.includes(`reason=${reason}`))
      } catch { return true }
    },
  })
}
