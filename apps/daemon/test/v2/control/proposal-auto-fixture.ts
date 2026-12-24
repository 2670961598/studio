/** L3 自动建单测试 fixture（临时目录 + fake platform + 内存 kv/事件；路径运行时拼接） */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { EventRecord, FlowPlatform, IssueCreate, IssueRecord } from '@studio-next/contract'
import { PROPOSAL_AUTO_DEFAULT_ALLOWLIST } from '../../../src/control/proposal-import/types.ts'
import {
  createProposalAutoFace,
  type ProposalAutoDeps,
  type ProposalAutoFace,
  type ProposalImportSwitches,
  type ProposalImportStore,
  type ProposalL3Config,
} from '../../../src/control/proposal-import/index.ts'

export const AUTO_TMP: string[] = []
export function cleanupAutoTmp(): void {
  for (const d of AUTO_TMP.splice(0)) rmSync(d, { recursive: true, force: true })
}

export const DEFAULT_PID = 'PROP-20261222-01'
export const DEFAULT_DEDUPE = 'a'.repeat(64)
export const DEFAULT_TITLE = '只读 healthz 增加缓存头'
export const DEFAULT_SOURCE = 'reports/proposals/plan.md'

export function makeItem(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    proposal_id: DEFAULT_PID,
    source_role: 'PLN',
    title: DEFAULT_TITLE,
    priority: 'P2',
    risk_level: 'low',
    source_report: DEFAULT_SOURCE,
    dedupe_key: DEFAULT_DEDUPE,
    status: 'collected',
    verdict: 'adopt',
    total_score: 9,
    rationale: '只读改动且验收可测',
    domain: 'docs',
    proposal_kind: 'ops',
    mechanical: {
      schema_ok: true, acceptance_complete: true, forced_verdict: null, risk_keyword_flags: [],
    },
    acceptance_criteria: [
      { id: 'A1', check: 'healthz 返回缓存头', evidence: '只读 healthz 输出' },
    ],
    ...over,
  }
}

export function makeL0(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    proposal_id: DEFAULT_PID,
    source_role: 'PLN',
    title: DEFAULT_TITLE,
    background: '背景：只读可观测性增强',
    expected: '期望：healthz 出缓存头',
    acceptance_criteria: [],
    priority: 'P2',
    risk_level: 'low',
    source_report: DEFAULT_SOURCE,
    dedupe_key: DEFAULT_DEDUPE,
    status: 'collected',
    ...over,
  }
}

export interface AutoFixtureOver {
  date?: string
  now?: number
  mode?: 'canary' | 'on'
  l3?: Partial<ProposalL3Config>
  autoDailyCap?: number
  switches?: Partial<ProposalImportSwitches>
  kv?: Record<string, string>
  items?: Record<string, unknown>[]
  l0Records?: Record<string, unknown>[]
  triageRoot?: Record<string, unknown>
  triageText?: string
  l0Text?: string
  fileDate?: string
  noL0?: boolean
  freshFiles?: boolean
  triageMtimeMs?: number
  l0MtimeMs?: number
  listThrows?: boolean
  listIssues?: IssueRecord[]
  noList?: boolean
  createThrows?: boolean
  createHandler?: (input: IssueCreate) => Promise<IssueRecord>
  appendEventFailTimes?: number
  kvSetThrows?: (key: string, value: string) => boolean
  kvGetThrows?: (key: string) => boolean
  requestFile?: string
  l2Request?: { proposal_id: string; id: string }
}

function writeOld(file: string, content: string, mtimeMs: number): void {
  writeFileSync(file, content)
  const sec = mtimeMs / 1000
  utimesSync(file, sec, sec)
}

export function makeAutoFixture(over: AutoFixtureOver = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-auto-'))
  AUTO_TMP.push(dir)
  const rootDir = path.join(dir, 'root')
  const companyDir = path.join(dir, 'company')
  const proposalsDir = path.join(companyDir, 'reports', 'proposals')
  mkdirSync(path.join(rootDir, 'control'), { recursive: true })
  mkdirSync(path.join(companyDir, 'control'), { recursive: true })
  mkdirSync(proposalsDir, { recursive: true })
  const date = over.date ?? '2026-12-22'
  let now = over.now ?? Date.parse(`${date}T15:30:00Z`)
  const mode = over.mode ?? 'canary'
  const items = over.items ?? [makeItem()]
  const l0Records = over.l0Records ?? [makeL0()]
  const triageRoot = over.triageRoot ?? {
    schema_version: 'proposal-review-v1', date, mode: 'observe', reviewer: 'PR-1',
    proposalAutoCreate: false, killSwitch: false, items,
  }
  const triageText = over.triageText ?? JSON.stringify(triageRoot, null, 2)
  const l0Text = over.l0Text ?? l0Records.map((r) => JSON.stringify(r)).join('\n') + '\n'
  const triageName = `triage-${over.fileDate ?? date}.json`
  const l0Name = `l0-${date}.jsonl`
  const baseMtime = now - 120_000
  const triageMtime = over.triageMtimeMs ?? (over.freshFiles === true ? now : baseMtime)
  const l0Mtime = over.l0MtimeMs ?? (over.freshFiles === true ? now : baseMtime)
  writeOld(path.join(proposalsDir, triageName), triageText, triageMtime)
  if (over.noL0 !== true) writeOld(path.join(proposalsDir, l0Name), l0Text, l0Mtime)
  const kv = new Map<string, string>(Object.entries(over.kv ?? {}))
  const events: EventRecord[] = []
  const created: IssueCreate[] = []
  const logs: string[] = []
  const issues: IssueRecord[] = [...(over.listIssues ?? [])]
  let appendFailLeft = over.appendEventFailTimes ?? 0
  let createImpl = over.createHandler ?? (async (input: IssueCreate): Promise<IssueRecord> => {
    if (over.createThrows === true) throw new Error('gateway rejected')
    created.push(input)
    const rec: IssueRecord = {
      id: `T-${created.length}`, title: input.title, state: input.initialState ?? '新单',
      ...(input.description !== undefined ? { description: input.description } : {}),
      type: input.type ?? 'task', updated: new Date(now).toISOString(),
    }
    issues.push(rec)
    return rec
  })
  const platform = {
    issues: {
      create: (input: IssueCreate) => createImpl(input),
      ...(over.noList === true ? {} : {
        list: async (): Promise<IssueRecord[]> => {
          if (over.listThrows === true) throw new Error('issues.list unavailable')
          if (over.listIssues !== undefined) return over.listIssues
          return issues
        },
      }),
    },
  } as unknown as FlowPlatform
  const store: ProposalImportStore = {
    kvGet: (key) => {
      if (over.kvGetThrows?.(key) === true) throw new Error('kv get failed')
      return kv.get(key) ?? null
    },
    kvSet: (key, value) => {
      if (over.kvSetThrows?.(key, value) === true) throw new Error('kv set failed')
      kv.set(key, value)
    },
    kvDelete: (key) => { kv.delete(key) },
    appendEvent: (rec) => {
      if (appendFailLeft > 0) { appendFailLeft -= 1; throw new Error('event write failed') }
      events.push(rec)
    },
    listProposalEntries: () => [...kv.entries()].map(([key, value]) => ({ key, value })),
  }
  const switches: ProposalImportSwitches = {
    programEnabled: true, l2: true, importEnabled: true, proposalAutoCreate: mode,
    ...over.switches,
  }
  const l3: ProposalL3Config = {
    trigger: 'posts', runAfter: '09:00', timezone: 'UTC', settleSeconds: 60,
    graceMinutes: 60, maxLagDays: 3, domainAllowlist: [...PROPOSAL_AUTO_DEFAULT_ALLOWLIST],
    ...over.l3,
  }
  const deps: ProposalAutoDeps = {
    switches, rootDir, companyDir, company: 'demo', platform, store,
    clock: () => now, makeId: () => '01J00000000000000000000000', log: (line) => logs.push(line),
    l3, autoDailyCap: over.autoDailyCap ?? 3,
    ...(over.requestFile !== undefined ? { l2RequestFile: over.requestFile } : {}),
  }
  if (over.l2Request !== undefined) {
    writeFileSync(path.join(rootDir, 'control', over.requestFile ?? 'proposal-import.request.json'),
      JSON.stringify({ id: over.l2Request.id, proposal_id: over.l2Request.proposal_id, triage_file: `reports/proposals/${triageName}`, l0_file: `reports/proposals/${l0Name}` }),
      { mode: 0o600 })
  }
  const face: ProposalAutoFace = createProposalAutoFace(deps)
  return {
    dir, rootDir, companyDir, proposalsDir, date, mode, kv, events, created, logs, issues, deps, face,
    triageName, l0Name,
    setNow: (v: number) => { now = v },
    setCreateHandler: (fn: (input: IssueCreate) => Promise<IssueRecord>) => { createImpl = fn },
    setListThrows: (v: boolean) => { over.listThrows = v },
    writeL0: (text: string, mtimeMs?: number) => writeOld(path.join(proposalsDir, l0Name), text, mtimeMs ?? now - 120_000),
    writeTriage: (text: string, mtimeMs?: number) => writeOld(path.join(proposalsDir, triageName), text, mtimeMs ?? now - 120_000),
    setFilesMtime: (ms: number) => {
      const sec = ms / 1000
      utimesSync(path.join(proposalsDir, triageName), sec, sec)
      if (existsSync(path.join(proposalsDir, l0Name))) utimesSync(path.join(proposalsDir, l0Name), sec, sec)
    },
    alerts: () => logs.filter((l) => l.includes('[ALERT]')),
  }
}
