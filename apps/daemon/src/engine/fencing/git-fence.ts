/**
 * engine/fencing/git-fence —— 公司 git 写口（company-commit / reports-commit）围栏适配器
 *
 * 将 `@studio-next/store` 的 `WriterFenceVerifier` 与 ARCH-02 `WriteModeController` 适配为
 * `engine/company-commit/types.ts` 的零外部依赖 `CommitFenceGuard` 接口，保持 `engine/company-commit/` 封闭边界。
 */
import type { WriterFenceVerifier } from '@studio-next/store'
import type { CommitFenceGrant, CommitFenceGuard } from '../company-commit/types.ts'
import type { WriteModeController } from './write-mode.ts'

export function createGitCommitFence(
  verifier: WriterFenceVerifier,
  opts?: {
    readonly afterCommitHook?: (commit: string) => void
    readonly writeMode?: WriteModeController
  },
): CommitFenceGuard {
  return {
    assertCurrent(op: string): CommitFenceGrant {
      opts?.writeMode?.assertWritable(op)
      const g = verifier.assertCurrent(op)
      return { token: g.token, leaseId: g.leaseId, owner: g.owner }
    },
    ...(opts?.afterCommitHook !== undefined ? { afterCommitHook: opts.afterCommitHook } : {}),
  }
}

export function createWriteModeGitGuard(
  writeMode: WriteModeController,
  inner?: CommitFenceGuard,
): CommitFenceGuard {
  return writeMode.asGitCommitFence(inner)
}
