/**
 * serve/reports-commit —— 报表产出挂单 commit 面（studio-dev-705；docs/17-§2 / docs/43-§十一）
 *
 * 缺口（实测）：output-account（engine/jobs/output-account.ts）与 harvest-recon 把收割产物复制/补收到
 * `<companyDir>/reports/…`，但**运行期从未触发挂单 commit**——公司 git 目录 198 件报表长期未跟踪。
 *
 * 本件（拍边界 commit face，范围收敛）：
 *   - 只处理 `reports/` 前缀的脏路径（新增/修改/删除），**不触碰**其它路径（org-config 等）；
 *   - 写前审计：工作树根校验（assertCompanyWorkTreeRoot）＋索引既有暂存必须为空（防把他人暂存带入）；
 *   - 暂存后复检：staged 必须 ⊆ reports/（否则回滚索引并 blocked）；
 *   - commit 失败＝回滚索引（unstage）并如实返回 error（不吞、不重试写历史）；成功返回 commit hash；
 *   - 幂等/低噪：无 reports 脏路径=clean；同一状态只在状态切换时打日志（由调用方负责节流）。
 *
 * 边界：本件不产生报表、不改输出路径、不碰公司目录其它文件；companyDir 缺省（demo）=disabled 零行为。
 */
import {
  assertCompanyWorkTreeRoot,
  createCommit,
  headCommit,
  isWorktreeNoise,
  readLog,
  stagePaths,
  stagedPaths,
  statusEntries,
  unstagePaths,
} from '../../engine/company-commit/git.ts'
import { maxCommittedFenceToken, ORDER_TRAILERS } from '../../engine/company-commit/index.ts'
import type { CommitFenceGrant, CommitFenceGuard } from '../../engine/company-commit/types.ts'

/** 报表产出目录前缀（docs/04-§三 落点约定） */
const REPORTS_PREFIX = 'reports/'

export interface ReportsCommitDeps {
  /** 公司目录（git 工作树根）；undefined=demo/无公司面=disabled */
  readonly companyDir?: string
  readonly log: (line: string) => void
  /** 时钟（commit message 时间锚；缺省 Date.now） */
  readonly now?: () => number
  /** 跨进程写者围栏（ARCH-01 / P0-07）：暂存前与提交前双校验 + 历史高水位检查 */
  readonly fence?: CommitFenceGuard
}

export interface ReportsCommitResult {
  readonly status: 'committed' | 'clean' | 'disabled' | 'blocked' | 'error'
  /** 本次 commit hash（status=committed；回执未知且 HEAD 已推进时亦如实返回探测到的 hash） */
  readonly commit?: string
  /** 本次纳入的 reports 脏路径数 */
  readonly staged: number
  /** 非 reports 脏路径数（只观测，不提交） */
  readonly otherDirty: number
  readonly reason?: string
}

/** 构造报表挂单 commit 面（幂等；调用方应 fire-and-forget + 自身节流/日志切换） */
export function createReportsCommitFace(deps: ReportsCommitDeps): { commitPending(): Promise<ReportsCommitResult> } {
  const now = deps.now ?? ((): number => Date.now())
  let inFlight = false
  return {
    async commitPending(): Promise<ReportsCommitResult> {
      if (deps.companyDir === undefined) return { status: 'disabled', staged: 0, otherDirty: 0 }
      if (inFlight) return { status: 'clean', staged: 0, otherDirty: 0, reason: 'in-flight' }
      inFlight = true
      const dir = deps.companyDir
      let reportPaths: string[] = []
      let headBefore: string | null = null
      let fenceGrant: CommitFenceGrant | undefined
      try {
        // ① 围栏前置校验（旧代次/过期写者在触碰 git 索引前即被阻断）
        if (deps.fence !== undefined) {
          try {
            fenceGrant = deps.fence.assertCurrent('reports-commit:pre-stage')
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            return { status: 'blocked', staged: 0, otherDirty: 0, reason: `writer-fence-rejected(${reason})` }
          }
        }
        await assertCompanyWorkTreeRoot(dir)
        if (fenceGrant !== undefined) {
          const highWater = maxCommittedFenceToken(await readLog(dir))
          if (fenceGrant.token < highWater) {
            return {
              status: 'blocked',
              staged: 0,
              otherDirty: 0,
              reason: `writer-fence-stale(token=${fenceGrant.token}<highWater=${highWater})`,
            }
          }
        }
        // 索引既有暂存必须为空（daemon 唯一写者；有暂存=别的流程半途，交由人工/对应流程处置）
        const preStaged = await stagedPaths(dir)
        if (preStaged.length > 0) {
          return { status: 'blocked', staged: 0, otherDirty: 0, reason: `index-not-empty(${String(preStaged.length)})` }
        }
        const entries = (await statusEntries(dir)).filter((entry) => !isWorktreeNoise(entry.path))
        reportPaths = [...new Set(entries.filter((entry) => entry.path.startsWith(REPORTS_PREFIX)).map((entry) => entry.path))]
        const otherDirty = entries.filter((entry) => !entry.path.startsWith(REPORTS_PREFIX)).length
        if (reportPaths.length === 0) return { status: 'clean', staged: 0, otherDirty }
        await stagePaths(dir, reportPaths)
        const staged = await stagedPaths(dir)
        const outside = staged.filter((p) => !p.startsWith(REPORTS_PREFIX))
        if (outside.length > 0) {
          await unstagePaths(dir, reportPaths)
          return { status: 'blocked', staged: 0, otherDirty, reason: `staged-outside-reports(${String(outside.length)})` }
        }
        // ② 提交前二次围栏校验（防暂存后代次失权；失权即撤销暂存，不产 commit）
        if (deps.fence !== undefined && fenceGrant !== undefined) {
          try {
            const preCommitGrant = deps.fence.assertCurrent('reports-commit:pre-commit')
            if (preCommitGrant.token !== fenceGrant.token || preCommitGrant.leaseId !== fenceGrant.leaseId) {
              await unstagePaths(dir, reportPaths)
              return {
                status: 'blocked',
                staged: 0,
                otherDirty,
                reason: `writer-fence-stale(pre=${fenceGrant.token},now=${preCommitGrant.token})`,
              }
            }
          } catch (err) {
            await unstagePaths(dir, reportPaths)
            const reason = err instanceof Error ? err.message : String(err)
            return { status: 'blocked', staged: 0, otherDirty, reason: `writer-fence-rejected(${reason})` }
          }
        }
        headBefore = await headCommit(dir)
        const baseMsg = `reports: 收敛报表产出（${String(reportPaths.length)} 件；${new Date(now()).toISOString()}）`
        const commitMsg =
          fenceGrant === undefined ? baseMsg : `${baseMsg}\n\n${ORDER_TRAILERS.fenceToken}: ${String(fenceGrant.token)}`
        const commit = await createCommit(dir, commitMsg)
        deps.fence?.afterCommitHook?.(commit)
        deps.log(`[serve] 公司目录报表挂单 commit：${commit.slice(0, 12)}（${String(reportPaths.length)} 件；其它脏路径 ${String(otherDirty)} 未纳入）`)
        return { status: 'committed', commit, staged: reportPaths.length, otherDirty }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        // 回执未知检测：若 HEAD 已推进，绝不 unstage/改写历史，留明确 RECEIPT_UNKNOWN 审计
        const headAfter = await headCommit(dir).catch(() => null)
        if (headBefore !== null && headAfter !== null && headAfter !== headBefore) {
          deps.log(
            `[serve] 公司目录报表挂单 commit 回执未知（RECEIPT_UNKNOWN；HEAD=${headAfter.slice(0, 12)}；fence=${fenceGrant?.token ?? 'none'}；不回滚历史）：${reason}`,
          )
          return {
            status: 'error',
            commit: headAfter,
            staged: 0,
            otherDirty: 0,
            reason: `receipt-unknown:commit=${headAfter};${reason}`,
          }
        }
        // commit 前置/提交失败且 HEAD 未变：尽力回滚本次暂存（不把半成品索引留给后续流程）
        if (reportPaths.length > 0) {
          try {
            await unstagePaths(dir, reportPaths)
          } catch {
            /* 回滚失败由 blocked/error 如实上报，不掩盖原错误 */
          }
        }
        deps.log(`[serve] 公司目录报表挂单 commit 失败（不重试、不回滚已成立历史）：${reason}`)
        return { status: 'error', staged: 0, otherDirty: 0, reason }
      } finally {
        inFlight = false
      }
    },
  }
}
