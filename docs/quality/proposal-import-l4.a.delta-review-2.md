# L4 部件 A M1-M3 delta 复验（第二轮）

> 复验对象：`HEAD` = `f19ecaed`（fix(proposal): L4部件A delta M1-M3……）。角色：独立 verifier（只读＋本地测试＋仅写本文件；未改代码/生产/台账，未 commit/push/部署）。
> 依据：`docs/quality/proposal-import-l4.a.delta-review.md` 剩余 M1-M3、`proposal-import-l4.md` v2；环境 Node v26.13.1、无 bun、工作树起始干净。

## 0. 结论

**verdict: 通过**（M1/M2/M3 均已关闭；未发现新阻断）。默认关零副作用、普通/L2/L3 路径、双 tsc、边界、密钥扫描与行预算均通过；合并 e2e 仍为**既有** 1 例失败（非 HEAD 引入，见 §3）。

## 1. 逐项证据

1. **M1 合并前/收口 diff 闸：通过**
   - 合并前：`merge-run.ts:275` 仍以 `targetBranch...reviewTip`（`l4-scope-check.ts:35-37`，仅工作分支改动）检查；真实 git 用例中越权提交合并前不派发（`proposal-implement-l4-fix.test.ts:423-456`）。
   - 收口：`merge-run.ts:461-470` 改为 `runMergeGate` 核验后取 `gate.mergeSha`，`firstParent(repoDir, mergeTip)` 取首父，`checkL4MergeScope(mergeBase, mergeTip)`；`diffEntries` 三点 diff 等价 `mergeTip^1..mergeTip`。真实 git 用例：正常合并 `dev...reviewTip` 为空但 `mergeTip^1...mergeTip` 仅白名单 `docs/reports/l4.md` → 收口 `completed`、无 violation/hold；夹带 `AGENTS.md` 修改 → `violation(out-of-scope)`+`hold`+`GATE_FAIL`、无 `MERGE`（`:400-456`，8 例全过）。
   - fail-closed：`host.proposalL4Gate` 缺失时短路 `{ok:true}` 且**不读台账/不调 diffEntries**（实测 kvReads=0/diffCalls=0）；`mergeSha` 未核验或 `firstParent` 缺省/失败→base/branch=undefined→`diffEntries` 不调用、传 `undefined`→`evaluateL4Diff` 空清单=`hold scope-undecidable` 阻断（实测；`default-deps.ts:112-119` 仅未核验/缺位时返回 undefined）。
   - 默认关不调用 `firstParent`：唯一调用点在 `merge-run.ts:468`，被 `proposalL4Gate !== undefined && mergeTip !== undefined` 双重守卫；HEAD 仅新增可选接口，无默认迁移行为。

2. **M2 测试入 HEAD、工作树干净：通过**
   - `git ls-files` 确认 `proposal-implement-l4-fix.test.ts` 已跟踪；`git status --porcelain` 空，无 untracked 测试（本轮起始状态）；新测试无 skip/only/todo。

3. **M3 写失败自动 hold + ALERT + ESCALATE：通过**
   - `release-audit-failed`：`l4-gate.ts:396-403` `engageAutoHold('release-audit-failed')`＋reject ESCALATE；注入用例断言 hold(reason/actor)、日志 `[ALERT]`、ESCALATE（`:319-331`）。
   - release 状态读异常：`:363-366` readError→`engageAutoHold('state-unavailable')`＋reject；注入用例通过（`:333-343`）。release 消费异常：`:400-404` catch→`engageAutoHold('release-consume-failed')`。（该 catch 无独立注入用例，见 §3 非阻断建议。）
   - `markDispatched` PATROL/状态写失败：`:185-196` 状态写失败→ALERT＋hold(`dispatched-state-write-failed`)+return；PATROL=false→hold(`audit-write-failed`)；两例注入通过（`:346-374`）。
   - `reconcile` 状态/审计写失败：`:231-250` fact=true 写失败→ALERT＋hold(`reconcile-write-failed`)；PATROL 失败→hold(`audit-write-failed`)；两例注入通过（`:375-398`）。fact=false/不可判定写失败仍 `engageAutoHold(why)`。
   - `reserve` 写失败：`:511-515` 日志 `[ALERT]`＋`engageAutoHold('state-unavailable')`＋`{ok:false,reason:'state-unavailable'}`，不落 dispatch 键；既有用例（`proposal-implement-l4.test.ts:299-306`）通过。
   - `engageAutoHold`（`:165-182`）：仅当既有 hold 为空/`false` 时写，不覆盖；日志含 `[ALERT] 自动降级 hold 已置位（不自动清）`；`escalateOnce` 写 `ESCALATE`；全仓无自动清除 `proposal.l4.hold` 代码，已有 hold 保留用例（fix test `:250-252`）通过。

4. **回归/红线：通过**
   - 默认关零副作用：`proposal-implement-l4.test.ts:117`（交叉闸/false 缺省不读密钥/台账）通过；`l4-scope-check` 面关直接返回。
   - 普通/L2/L3/S 路径：相关定向 21 文件 241 例中 240 过，唯一失败为既有 `merge-run.e2e.test.ts:495` epoch 断言（HEAD 未触碰相关文件/断言）。
   - 无新增契约/事件词/表：`git diff d6de5b4e..HEAD -- packages/contract` 为空；HEAD 仅改 6 个 src/test 文件；新增事件写仍为既有 `PATROL`/`ESCALATE`；`l4-gate.ts` 无 `APPROVE`/`approved_*`/human actor（actor 恒 `daemon:auto-l4`），不伪人工。
   - 行预算：`merge-run.ts` 559 行、`l4-gate.ts` 537 行（均 ≤559/537 且 <600 阈值）；`default-deps.ts` 215、`l4-policy.ts` 441。
   - 密钥/宿主路径：precommit-gate `scan-repo-secrets ok:true,newHits=0`；无新增 host path。

## 2. 独立命令与结果

| 命令（仓根；只读） | exit | 结果 |
|---|---|---|
| `node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-implement-l4.test.ts apps/daemon/test/v2/control/proposal-implement-l4-fix.test.ts` | 0 | 2 files / **21 passed**（13+8） |
| `node_modules/.bin/vitest run apps/daemon/test/v2/control apps/daemon/test/engine/merge apps/daemon/test/v2/engine/arch02-r7-merge-push-gate.test.ts apps/daemon/test/assembly/serve-config.test.ts apps/daemon/test/v2/dispatch apps/daemon/test/v2/engine/dispatch-selection.test.ts apps/daemon/test/engine/typeflows/proposal-typeflow.test.ts` | 1 | 21 files / 241 tests：**240 passed, 1 failed**（既有 `merge-run.e2e.test.ts:495` epoch） |
| `node --test scripts/ops/proposal-implement.test.mjs` | 0 | **3 passed** |
| `node_modules/.bin/tsc --noEmit` | 0 | PASS |
| `node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | 0 | PASS |
| `node scripts/guards/boundaries.mjs` | 0 | PASS 1513 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（secrets newHits=0；v0-doc-check 6/6） |
| 内联 `checkL4MergeScope`（面关/缺基线/非 L4） | 0 | 面关 `{"ok":true}` 且 kvReads=0/diffCalls=0；缺基线 `{"ok":false,"reason":"scope-undecidable"}` 且 diffCalls=0；非 L4 `{"ok":true}` |
| 临时 git 仓真实合并（`--no-ff`，白名单+夹带） | 0 | `dev...reviewTip` 0 文件；`mergeTip^1...mergeTip` 仅 `docs/reports/l4.md`；夹带仓 diff 含 `AGENTS.md` |

## 3. 剩余 must-fix / 非阻断观察

- **must-fix：无。**
- 非阻断建议：① `release-consume-failed` catch 已有 `engageAutoHold` 但缺独立故障注入用例，后续可补；② `firstParent` 缺位/合并未核验的 fail-closed 已由实现+内联实测确认，但缺端到端 `closeOutMergeHarvest` 注入用例；③ `merge-run.e2e.test.ts:495` 既有 epoch 基线失败非本轮修复面。
