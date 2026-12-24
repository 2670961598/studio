/**
 * control/proposal-import/l4-source-hold —— 部件 S：L3 来源 hold 闸（默认关）
 *
 * 依据：docs/quality/proposal-import-l4.md v2 §1.3/§2.1/§4.1/§5.1、AC-L4-01a/b/c/03/07。
 * 范围：仅识别 L3 自动建单并在派发决策处本地 hold；L2 人工单/普通单一律放行（行为不变）。
 * 默认关：enabled!==true 时 create 返回 undefined（调用方不装配、零读取/零日志/零写）。
 * 开启时：每拍 beginTick 只读构建一次 issue→provenance 映射（daemon_kv proposal.* /
 * proposal.auto.pending.* / PATROL / 描述标记）；check(issue) 纯判定；仅首次 hold 追加
 * 一条 ESCALATE（actor=daemon:auto-l4，按 ticket+reason 去重；不写业务键/不写 seen）。
 */
import type { EventRecord, IssueRecord } from '@studio-next/contract'
import {
  AUTO_ACTOR,
  PROPOSAL_AUTO_PENDING_PREFIX,
  PROPOSAL_L4_ACTOR,
  PROPOSAL_SEEN_PREFIX,
  type ProposalImportStore,
} from './types.ts'

export type SourceHoldReason = 'provenance-l3' | 'provenance-suspect' | 'provenance-unknown' | 'provenance-ambiguous'

export type SourceHoldVerdict =
  | { readonly hold: false }
  | { readonly hold: true; readonly reason: SourceHoldReason; readonly escalate: boolean }

export interface ProposalSourceHoldTick {
  /** 非副作用判定（不写 ESCALATE；供部件 A 协调后统一审计） */
  inspect(issue: IssueRecord): SourceHoldVerdict
  check(issue: IssueRecord): SourceHoldVerdict
}

export interface ProposalSourceHoldFace {
  beginTick(): ProposalSourceHoldTick
}

export interface ProposalSourceHoldDeps {
  enabled?: boolean
  store: ProposalImportStore
  company: string
  clock: () => number
  makeId: (ts: number) => string
  deptFallback?: string
  log?: (line: string) => void
  /** PATROL 只读来源（L3 actor/note 已过滤）；null=读取不可用（按无 PATROL 信号处理） */
  listPatrolL3Issues?: () => readonly string[] | null
  /** 已存在同 ticket+reason 的 S hold ESCALATE（跨重启去重；缺省仅进程内去重） */
  hasEscalate?: (ticket: string, reason: SourceHoldReason) => boolean
  writeMode?: { assertWritable(op: string): unknown; assertEventAllowed(name: string): void }
}

const PROP_PID_RE = /^PROP-\d{8}-\d{2,}$/

interface TicketSignals {
  l3: boolean
  l2: boolean
  unknown: boolean
  ambiguous: boolean
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function signalsFor(map: Map<string, TicketSignals>, issueId: string): TicketSignals {
  let s = map.get(issueId)
  if (s === undefined) {
    s = { l3: false, l2: false, unknown: false, ambiguous: false }
    map.set(issueId, s)
  }
  return s
}

function parseDescription(issue: IssueRecord): {
  l3Banner: boolean
  manualBanner: boolean
  proposalId?: string
} {
  const desc = typeof issue.description === 'string' ? issue.description : ''
  let l3Banner = false
  let manualBanner = false
  let proposalId: string | undefined
  for (const raw of desc.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('## 自动建单（L3）')) l3Banner = true
    if (line.startsWith('## 人工确认')) manualBanner = true
    const m = /^- proposal_id:\s*(PROP-\d{8}-\d{2,})$/.exec(line)
    if (m?.[1] !== undefined) proposalId = m[1]
  }
  return { l3Banner, manualBanner, ...(proposalId !== undefined ? { proposalId } : {}) }
}

/** 纯读出判定（供单测与 face 共用）：given signals + description decides fail-closed hold */
export function classifySourceHold(input: {
  signals?: TicketSignals
  corruptPid?: boolean
  indexUnavailable?: boolean
  issue: IssueRecord
}): { hold: true; reason: SourceHoldReason } | { hold: false } {
  const sig = input.signals
  const d = parseDescription(input.issue)
  const confirmedL3 = sig?.l3 === true
  const confirmedL2 = sig?.l2 === true
  const ambiguity =
    sig?.ambiguous === true ||
    (confirmedL3 && confirmedL2) ||
    (confirmedL3 && d.manualBanner) ||
    (confirmedL2 && d.l3Banner) ||
    (d.l3Banner && d.manualBanner)
  if (ambiguity) return { hold: true, reason: 'provenance-ambiguous' }
  if (confirmedL3) return { hold: true, reason: 'provenance-l3' }
  if (d.l3Banner) return { hold: true, reason: 'provenance-suspect' }
  if (confirmedL2 || d.manualBanner) return { hold: false }
  const corruptOrUnresolvedPid =
    d.proposalId !== undefined && (input.corruptPid === true || input.indexUnavailable === true)
  if (sig?.unknown === true || corruptOrUnresolvedPid) return { hold: true, reason: 'provenance-unknown' }
  if (d.proposalId !== undefined) return { hold: true, reason: 'provenance-unknown' }
  return { hold: false }
}

function escalateNote(ticket: string, reason: SourceHoldReason): string {
  return `intent=proposal-source-hold;class=proposal;ticket=${ticket};code=L3_SOURCE_HOLD;reason=${reason};actor=${PROPOSAL_L4_ACTOR}（L3 来源 fail-closed hold；不自动派发）`
}

export function createProposalSourceHold(deps: ProposalSourceHoldDeps): ProposalSourceHoldFace | undefined {
  if (deps.enabled !== true) return undefined
  const escalated = new Set<string>()

  const appendEscalateOnce = (issue: IssueRecord, reason: SourceHoldReason): boolean => {
    const key = `${issue.id}|${reason}`
    if (escalated.has(key)) return false
    try {
      if (deps.hasEscalate?.(issue.id, reason) === true) {
        escalated.add(key)
        return false
      }
    } catch {
      // 查询失败不阻断 hold；保守按未写过处理，最多补一条审计
    }
    try {
      deps.writeMode?.assertEventAllowed('ESCALATE')
      deps.writeMode?.assertWritable('proposal-source-hold:escalate')
      if (typeof deps.store.appendEvent !== 'function') {
        escalated.add(key)
        return false
      }
      const ts = deps.clock()
      const rec: EventRecord = {
        id: deps.makeId(ts),
        ts,
        company: deps.company,
        issue: issue.id,
        event: 'ESCALATE',
        actor: PROPOSAL_L4_ACTOR,
        attempt: 1,
        level: Math.min(9, Math.max(1, issue.level ?? 1)),
        dept: issue.dept ?? deps.deptFallback ?? 'HQ',
        tokens: { input: 0 },
        note: escalateNote(issue.id, reason),
      }
      deps.store.appendEvent(rec)
      escalated.add(key)
      return true
    } catch (err) {
      // 写失败仍 hold（fail-closed）；同一 ticket+reason 进程内只尝试一次，避免刷屏
      escalated.add(key)
      try {
        deps.log?.(`[proposal-source-hold] ESCALATE 写入失败（仍 hold）：ticket=${issue.id} reason=${reason} err=${err instanceof Error ? err.name : 'Error'}`)
      } catch { /* 日志出口故障不改变 hold */ }
      return false
    }
  }

  return {
    beginTick(): ProposalSourceHoldTick {
      const byIssue = new Map<string, TicketSignals>()
      const corruptPids = new Set<string>()
      let indexUnavailable = false
      try {
        const entries = typeof deps.store.listProposalEntries === 'function' ? deps.store.listProposalEntries() : null
        if (entries === null) {
          indexUnavailable = true
        } else {
          for (const entry of entries) {
            const { key, value } = entry
            const isSeen = key.startsWith(PROPOSAL_SEEN_PREFIX)
            const idMatch = /^proposal\.(PROP-\d{8}-\d{2,})$/.exec(key)
            if (!isSeen && idMatch === null) {
              if (key.startsWith(PROPOSAL_AUTO_PENDING_PREFIX) && value !== '') {
                const pid = key.slice(PROPOSAL_AUTO_PENDING_PREFIX.length)
                if (!PROP_PID_RE.test(pid)) continue
                let o: unknown
                try { o = JSON.parse(value) } catch { corruptPids.add(pid); continue }
                if (!isObj(o) || typeof o['issue_id'] !== 'string' || o['issue_id'].trim() === '') {
                  corruptPids.add(pid)
                  continue
                }
                signalsFor(byIssue, o['issue_id']).l3 = true
              }
              continue
            }
            if (isSeen || idMatch !== null) {
              const keyPid = idMatch?.[1]
              let o: unknown
              try { o = JSON.parse(value) } catch {
                if (keyPid !== undefined) corruptPids.add(keyPid)
                continue
              }
              if (!isObj(o) || typeof o['issue_id'] !== 'string' || o['issue_id'].trim() === '') {
                if (keyPid !== undefined) corruptPids.add(keyPid)
                continue
              }
              const issueId = o['issue_id']
              const recPid = typeof o['proposal_id'] === 'string' ? o['proposal_id'] : keyPid
              const recActor = typeof o['actor'] === 'string' ? o['actor'] : undefined
              const approvedAt = typeof o['approved_at'] === 'string'
              const keyRef = typeof o['key_id'] === 'string'
              const isL3 = o['created_by'] === 'l3-auto' || recActor === AUTO_ACTOR
              const sig = signalsFor(byIssue, issueId)
              if (isL3) {
                sig.l3 = true
                if (approvedAt || keyRef) sig.ambiguous = true
              } else if (approvedAt || keyRef) {
                sig.l2 = true
              } else {
                sig.unknown = true
              }
              if (recPid !== undefined && !PROP_PID_RE.test(recPid)) sig.unknown = true
            }
          }
        }
      } catch {
        indexUnavailable = true
      }
      if (deps.listPatrolL3Issues !== undefined) {
        try {
          const patrol = deps.listPatrolL3Issues()
          if (Array.isArray(patrol)) {
            for (const ticket of patrol) {
              if (typeof ticket === 'string' && ticket !== '') signalsFor(byIssue, ticket).l3 = true
            }
          }
        } catch { /* PATROL 读失败不影响索引/描述面判定；confirmed L3 仍由各自信号 hold */ }
      }
      const inspect = (issue: IssueRecord): SourceHoldVerdict => {
        const desc = parseDescription(issue)
        const sig = byIssue.get(issue.id)
        const verdict = classifySourceHold({
          ...(sig !== undefined ? { signals: sig } : {}),
          ...(desc.proposalId !== undefined && corruptPids.has(desc.proposalId) ? { corruptPid: true } : {}),
          ...(indexUnavailable ? { indexUnavailable: true } : {}),
          issue,
        })
        if (!verdict.hold) return { hold: false }
        return { hold: true, reason: verdict.reason, escalate: false }
      }
      return {
        inspect,
        check(issue: IssueRecord): SourceHoldVerdict {
          const verdict = inspect(issue)
          if (!verdict.hold) return { hold: false }
          return { hold: true, reason: verdict.reason, escalate: appendEscalateOnce(issue, verdict.reason) }
        },
      }
    },
  }
}
