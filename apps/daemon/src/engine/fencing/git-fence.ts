/**
 * engine/fencing/git-fence —— 公司 git 写口（company-commit / reports-commit）围栏适配器
 *
 * 将 `@studio-next/store` 的 `WriterFenceVerifier` 适配为 `engine/company-commit/types.ts` 的
 * 零外部依赖 `CommitFenceGuard` 接口，保持 `engine/company-commit/` 的静态 import 封闭边界。
 */
import type { WriterFenceVerifier } from '@studio-next/store'
import type { CommitFenceGrant, CommitFenceGuard } from '../company-commit/types.ts'

export function createGitCommitFence(
  verifier: WriterFenceVerifier,
  opts?: { readonly afterCommitHook?: (commit: string) => void },
): CommitFenceGuard {
  return {
    assertCurrent(op: string): CommitFenceGrant {
      const g = verifier.assertCurrent(op)
      return { token: g.token, leaseId: g.leaseId, owner: g.owner }
    },
    ...(opts?.afterCommitHook !== undefined ? { afterCommitHook: opts.afterCommitHook } : {}),
  }
}
