# L4 部件 A 必改修复 delta 复验

> 复验对象：`HEAD` = `d6de5b4e`（fix(proposal): L4部件A 6必改……）。角色：独立 verifier（只读、本地测试、只写本文件；未改代码/生产/台账，未 commit/push/部署）。
> 依据：`docs/quality/proposal-import-l4.a-impl-review.md` 必改 1-6、`proposal-import-l4.md` v2、`proposal-import-l4-runbook.md`；环境 Node v26.13.1，本机无 `bun`。

## 0. 结论

**verdict: 需再修订**

必改 1/2/4/5 已关闭；必改 3 已接线但存在**收口 diff 必空→误阻断**的实质缺陷；必改 6 主路径已实现但审计/状态写失败触发覆盖不完整；另 HEAD 未包含新补的 4 例测试（工作树 untracked）。默认关零副作用、行预算、双 tsc/边界/门禁通过。当前仍须保持 `proposalAutoImplement=false`，修完下列 M1-M3 后再复验。

## 1. 逐项结论与证据

1. **双源冲突 fail-closed**：通过。`l4-policy.ts:151-163` 对 `priority/risk_level/proposal_kind/domain` 双源均存在且不等一律 `provenance-ambiguous`；原 review 复现命令现输出 `{"allow":false,"reason":"provenance-ambiguous"}`；单源/两源一致仍 allow；测试 `proposal-implement-l4.test.ts:154` 覆盖 4 字段双向与单源。
2. **cap CONFIG_INVALID**：通过。`assembly/serveconfig/proposal-l4.ts:51-58` 捕获后抛 `CONFIG_INVALID/proposalProgram.autoImplementDailyCap：须为 0..1 的整数（实得 2）`；`proposal-implement-l4.test.ts:111` 用精确正则覆盖 `2/-1/'1'/1.5`，且与 `proposalSourceHold`/`proposalAutoImplement` 的 `CONFIG_INVALID/<key>` 口径一致。
3. **diff 闸接线**：**需修（M1/M2）**。已接线：`merge-run.ts:275`（合并跑派发前）与 `:464`（收割收口 push 前）→ `l4-scope-check.ts:16-35` → `gate.checkMergeDiff`（`l4-gate.ts:214-226`）→ `evaluateL4Diff`；违规/不可判定写 `proposal.l4.violation.<ticket>`+`ESCALATE`(actor=`daemon:auto-l4`)+`proposal.l4.hold` 并阻断；A 放行位 `dispatchAllowed` 读 `em.violations` hold；`default-deps.ts:117-172` 用 `git diff --raw -z/--numstat -z` 枚举 A/M/D/R、二进制、子模块，失败/超界返回 `undefined`→`[]`→`scope-undecidable` hold；非 L4 无 dispatch 记录 `checked:false`，默认关 gate=undefined 直接 `{ok:true}` 零读取；无自动合并/部署行为。**但收口路径见 M1**。
4. **L3 写 proposal_kind**：通过。`l3-auto.ts:112-120,296-300,398,454` 显式解析 triage `proposal_kind`，仅 `ops` 可建，缺失/未知=`proposal-kind-unrecognized`、`feature`=`proposal-kind-feature`；索引/pending/描述均写 `proposal_kind:'ops'`，`l3-recovery.ts:58,132` 旧 pending 缺字段 `pending-metadata-missing` 不回填；与 A 的 `parseL4Description`/`parseL4IndexValue` 读取字段一致；`proposal-import-auto.test.ts:122-165` 覆盖旧 triage 全 skip/不回填、feature skip、ops 三处落字段。符合 B4。L2/普通单回归通过。
5. **dispatch-failed/authorized 对账**：通过（测试未入 HEAD，见 M2）。`phases.ts:73-75` 在 `executeDispatch` 成功/失败后调 `markDispatched`/`markFailed`；`l4-gate.ts:228-249,400-407` 拍首 `reconcileAuthorized` 按 `lookupDispatchFact` 补 `dispatched` 或 `dispatch-failed`+`ESCALATE`+hold，`authorized` 仍计入 `todayCount`、终态不重派；`l4-wire.ts:90-98` 以工时单/DISPATCH 事件为事实（execute 先 launch 后落工时单，见 `execute.ts:491-517`）；提交内故障注入 `proposal-implement-l4.test.ts:482` 通过。
6. **自动降级/监控**：**部分（M3）**。`l4-gate.ts:169-184` `engageAutoHold` 写 `proposal.l4.hold`（reason/at/actor，不覆盖已有 hold、不自动清）+ ALERT 日志 + ESCALATE；越权/diff 不可判定（`:204-226`）、reserve 审计写失败（`:505-507`）、状态读异常（`:417,423,474,488,497`）、dispatch-failed（`:193-200`）已触发；`proposal-l4-monitor.mjs:95-126` 输出 `alerts`/`degradationAdvice`/`hold` 状态，只读（import 仅 fs existsSync/只读 ledger，ops 测试断言 `readOnly:true`、无宿主路径）。**缺口见 M3**。
7. **默认关/回归/门禁/预算/红线**：默认关通过（`config-types.ts:410` 缺省 false，`l4-wire.ts:58-67` 交叉闸不满足先返回 undefined；`runtime.ts:316` 默认关不读密钥/台账/文件；`create-runtime.ts` 仅定义时注入；`state-diff/phases/merge-run` 均以 undefined 零行为）。双 tsc、boundaries（1513 文件/0 违例）、precommit-gate 2/2、密钥扫描 newHits=0 通过；行预算最大 `runtime.ts`/`execute.ts` 598、`l4-gate.ts` 520、`state-diff.ts` 513、`config.ts` 503，均 <600。HEAD 未改 `packages/contract`/事件词/表/生产 yaml，无宿主路径。但合并 e2e 基线非全绿（见 §3）。

## 2. 剩余 must-fix

- **M1（阻断 L4 canary 合并）收口 diff 检查必空，误阻断全部 L4 合并** — `merge-run.ts:464` 调 `checkL4MergeScope(..., ctx.targetBranch, ctx.reviewTip)`；合并跑 worker 已把 `reviewTip` 合入 `targetBranch`（`runMergeGate` 正是校验 target tip 为合并提交且 `reviewTip` 为其祖先），此时 `git diff targetBranch...reviewTip` 的 merge-base 即 `reviewTip`，结果为**空清单**。已用临时 git 仓库实测：合并后 `createSpawnMergeGitPort().diffEntries(repo,'dev',reviewTip)` 返回 `[]`。随后 `evaluateL4Diff(domain, [])` 返回 `{kind:'hold',reason:'scope-undecidable'}`，`checkMergeDiff` 写 violation(hold)+hold+ESCALATE，`closeOutMergeHarvest` 走 `failMergeHarvest`，所有已正确合并的 L4 单均在收口被误阻断并留越权记录。**最小修复**：派发时记录合并前目标分支 SHA（或收口用合并提交首父/旧 base），收口检查实际合并结果（如 `preMergeBase..targetBranch tip` 或 `mergeTip^1..mergeTip`），不得用已含 `reviewTip` 的移动分支名做 `...reviewTip`；补“worker 正常合并→收口放行白名单 diff；冲突解决/越权改动→hold”用例。
- **M2（交付）新测试未纳入 HEAD，工作树不干净** — `git status --porcelain` 仅 `?? apps/daemon/test/v2/control/proposal-implement-l4-fix.test.ts`。该文件 4 例（authorized 对账、auto-hold、真实 git diffEntries、checkMergeDiff 违规）本地全过（4 passed，exit 0），但**不在 HEAD**；HEAD 仅有 99 例相关提交测试（L4/S/L3 5 文件 59 + 接线 4 文件 40），缺 diff 真实枚举/对账/降级的落库回归。**最小修复**：将该文件（并补 D/子模块/枚举失败与 M1 收口用例）纳入提交，保证 HEAD 工作树干净、测试可复跑。
- **M3（必改 6 触发缺口）审计/状态写失败路径未自动 hold** — `consumeReleaseFile` 的 `release-audit-failed`（`l4-gate.ts:310-315`）仅 reject+ESCALATE，不写 `proposal.l4.hold`；`markDispatchedShared:185-191` `patrol` 返回 false/抛错被忽略，无 hold/ESCALATE/ALERT 关键字；`reconcileAuthorized:236` 事实=true 时写/审计失败仅 `[ALERT]` 日志、不 ESCALATE/hold；release 的 `readGateState` 读异常同样只拒收不 hold。至少覆盖“审计写失败+状态写失败”的上述路径（`engageAutoHold` + `escalateOnce`）并补注入用例，保持“不自动清”。另建议补重复占帽/帽越界/状态读异常的显式触发测试。

## 3. 非本次阻断/既有问题

- **merge e2e 基线失败（非 HEAD 引入）**：`apps/daemon/test/engine/merge/merge-run.e2e.test.ts:495` 期望队列 `lease` 无 `epoch`，实得含 `epoch:0`；`git blame` 该断言在 `c39a63c7`，`epoch` 字段由 `0fd7fc54` 加入 `merge-lease.ts` 的 `state()`，HEAD 未改该断言/字段。属既有基线问题，不是本次 6 必改回归；若验收要求合并 e2e 全绿需另行修订。
- **文档一致性**：HEAD 改了 `docs/quality/proposal-import-l4.md` §2.3/§7.3/§11.2 为“已接线”，但同文件 `:350` AC 映射仍写“04/05……合并闸接线待后续”，自相矛盾；且实现提交修改设计文档现状建议走文档修订/复验留痕，至少把该行对齐。
- **配置解析边界**：`assembly/serve/config.ts:125` 把列表正则从 `/^\s*-/` 改为 `/^\s*-\s/` 以让 `-1` 进入 `CONFIG_INVALID` 校验，但也让孤立 `key: -` 被当作标量 `"-"`；建议收窄为负数字面量判断。现有 serve-config 28 例通过，无新失败。

## 4. 独立复跑命令与结果

| 命令（仓根，只读；临时 git 仓库在 /tmp） | exit | 结果 |
|---|---|---|
| `node --input-type=module -e "…evaluateL4Eligibility(P2/low/ops vs 索引 P1/medium/ops)…"` | 0 | `{"allow":false,"reason":"provenance-ambiguous"}`（原缺陷已闭） |
| `node --input-type=module -e "…parseDaemonConfig('…autoImplementDailyCap: 2')…"` | 0 | `CONFIG_INVALID/proposalProgram.autoImplementDailyCap：须为 0..1 的整数（实得 2）` |
| `grep -rn "evaluateL4Diff(" apps/daemon/src scripts \| grep -v l4-policy.ts \| grep -v '\.test\.'` | 0 | `l4-gate.ts:221`（经 `l4-scope-check.ts` 接入 merge-run 两处） |
| `grep -rn "markFailed\|markDispatched" apps/daemon/src \| grep -v '\.test\.'` | 0 | `phases.ts:73,75` 调用；gate face 实现 |
| `node_modules/.bin/vitest run` 5 个 L4/S/L3 定向文件 | 0 | 5 files / **59 passed** |
| `node_modules/.bin/vitest run` 4 个 proposal 接线文件 | 0 | 4 files / **40 passed** |
| `node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-implement-l4-fix.test.ts` | 0 | 1 file / **4 passed**（文件 untracked，不在 HEAD） |
| `node_modules/.bin/vitest run apps/daemon/test/v2/control apps/daemon/test/engine/merge apps/daemon/test/v2/engine/arch02-r7-merge-push-gate.test.ts apps/daemon/test/assembly/serve-config.test.ts apps/daemon/test/v2/dispatch apps/daemon/test/v2/engine/dispatch-selection.test.ts apps/daemon/test/engine/typeflows/proposal-typeflow.test.ts` | 1 | 21 files / 237 tests：**236 passed，1 failed**（merge-run.e2e epoch，既有） |
| `node --test scripts/ops/proposal-implement.test.mjs` | 0 | **3 passed**（monitor alerts/降级建议/只读无宿主路径） |
| `node_modules/.bin/tsc --noEmit` | 0 | PASS |
| `node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | 0 | PASS |
| `node scripts/guards/boundaries.mjs` | 0 | PASS，1513 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（scan-repo-secrets ok:true/newHits=0；v0-doc-check 6/6） |
| 临时 git 仓：merge 后 `diffEntries(repo,'dev',reviewTip)` | 0 | 返回 `[]`（证 M1 收口空 diff 阻断） |

## 5. 未跑 / 限制

- 本机无 `bun`，未跑 `bun run test`/`verify:v2` 整链；以双 tsc、定向/接线/ops vitest、node:test、boundaries、precommit-gate 覆盖。
- 时间盒内未跑全量 v2 测试；已覆盖 proposal/L3/A/S、merge、dispatch、config、typeflow 相关面。
- Node 为 v26.13.1（非生产 24+/25.6.1）；未做任何生产/平台/台账写入、未 commit/push/部署，仓库仅新增本复验文件。
