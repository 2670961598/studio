# L4 部件 S（L3 来源 hold 闸）实现复验

> 复验对象：`HEAD` = `144c481c`（feat(proposal): L4部件S—L3来源hold闸；仅该 commit 范围）。
> 依据：`docs/quality/proposal-import-l4.md` §1.3/§2.1/§4.1/§5.1/B1/B6/§11、`proposal-import-l4-runbook.md`、L3 实现与既有 dispatch/state-diff/queue/execute/config。
> 角色：独立 verifier（只读、本地测试、只写本文件；不改代码/生产/台账，不 commit/push/部署）。

## 0. 结论

**verdict: 通过**

未发现阻断性缺陷；默认关零副作用、L3 来源识别 fail-closed、拍内本地 hold、接线位置、范围红线均符合设计。下方为合并前可选建议，不构成拒收。

## 1. 必改项

**无。**

## 2. 逐项复验结论

1. **默认关零副作用**：`config-types.ts:405` 缺省 `false`；`config.ts:407` 调 `coerceProposalL4Key`；`serve-wire.ts:242` 先判 `!== true` 即返回 `undefined`，位于 `ledgerStore()`/PATROL 闭包构造之前；`runtime.ts:326` 仅 face 存在时注入；`state-diff.ts:285` 仅在注入时 `beginTick()`。坏值（`'true'/'false'/数字/yes/on`）抛 `CONFIG_INVALID/proposalSourceHold`；独立于 `proposalProgram.*`/`proposal.import.enabled`/`proposalAutoCreate`（单测已断）。默认关 L3 仍照常派发、无 `ESCALATE`（引擎集成）。
2. **来源识别**：L3 正向 = `proposal.<PROP>`/`proposal.seen.*` 的 `created_by=l3-auto` 或 `actor=daemon:auto-l3`、`proposal.auto.pending.<PROP>.issue_id`、PATROL（`actor=daemon:auto-l3` 且 note 含 `intent=proposal-auto-create`，与 `materialize.ts:125-151` 实际写入一致）；描述 `## 自动建单（L3）`→suspect；矛盾/人工+L3→ambiguous；含 `- proposal_id:`/坏索引/未知索引→unknown。L2 索引实际字段（`consumer.ts:342-351` 的 `approved_at/key_id`）被正确识别为 L2；L2 描述 `## 人工确认`（`validation.ts:487`）放行；普通单无标记放行。坏行/缺键/多索引不扩大 hold 面（仅按索引 `issue_id` 或描述标记关联）。每拍仅 1 次 kv 列表查询 + 1 次 PATROL 查询，不逐单扫平台（`serve-wire.ts:54-65,246-254`）。
3. **hold 语义**：`state-diff.ts:289-303` 在 `decideWorkCandidate` 后、配额闸/`decidedActions.push`/`lanes.acquire`/`dispatchQ.push` 之前 `continue`；仅本地 `code=L3_SOURCE_HOLD`，不写 DISPATCH/decision 事件/`proposal.seen.*`、不写工作记录、不改票态、不自动 assign（`executeDispatch` 不可达）；已派发/在途 L3 不进入该分支；`proposal.kill`/`proposal.auto.hold`/`proposal.l4.hold` 置位仍 hold 且不自动清；ESCALATE 仅 hold 时按 `ticket+reason` 去重，`actor=daemon:auto-l4`（非人工）；L2/普通单同拍正常派发。
4. **接线正确性**：全仓 `dispatchQ.push` 仅 `state-diff.ts:357` 一处，`lanes.acquire` 仅决策循环内（`state-diff.ts:356`）与 `execute.ts:514` 二次 acquire；孤儿/回收/rescan/`pinned` 候选均走同一循环，无旁路。`execute.ts` 自动选人抑制本单不需要（L3 单到不了 dispatchQ；`autoAssignPickOf` 仅只读投影，不写平台/游标）。并发同拍 L3+L2 集成已覆盖；重启去重 SQL 条件与 ESCALATE note 同源（`serve-wire.ts:260-266` 对 `l4-source-hold.ts:117-119`），`queryEvents` 无默认 limit。
5. **测试真实覆盖**：独立复跑见 §4。断言实况：默认关零读取在 `createProposalSourceHold` 层计数断言，wire 层由 `serve-wire.ts:242` 前置返回保证（代码核验）；L2/普通单不受影响为引擎集成真断言；不占动作/attempt 由「无 DISPATCH/无 work record/无 seen/票态仍新单」+ 同拍 L2/普通单均派发（同默认泳道，若 L3 占道则 L2 被挡）间接验证；在途不回收、kill/auto.hold/l4.hold 不解除、识别异常/矛盾/坏索引、ESCALATE 跨重启去重（mock `hasEscalate`）均有断言，无 skip/only。
6. **行预算/边界/文档**：`run.ts` 598（原 599）、`runtime.ts` 598（原 596）、`state-diff.ts` 490、`serve-wire.ts` 268、`l4-source-hold.ts` 257，均 <600；`guard:boundaries` PASS 1506 文件 0 违例；文档/密钥 gate PASS；runbook 启用序（默认关部署→L2/普通单回归→开 S→L3 canary→L4 另批）清楚，含回滚/演练/只读验证命令。
7. **范围/红线**：未实现部件 A/白名单/日帽/release；未自动 approve/assign/合并/部署/关单；未新增契约/schema/事件词/表（仅新增 daemon 本地决策码 `L3_SOURCE_HOLD`）；`actor=daemon:auto-l4` 不伪人工；无宿主路径/密钥；生产 yaml 未改，工作树干净。

## 3. 建议（非阻断）

1. `runtime.ts` 596→598（净 +2，余量 2）：虽 <600 且门禁 PASS，但设计 §6 要求临近 600 文件「不净增行」；后续接线建议抽件/净零并入，避免触碰 600。
2. 测试补强：`proposal-source-hold-engine.test.ts` 可显式断言 L3 票泳道未占/队列行/attempt 计数；补 `autoAssign=true` 下 L3 hold 不写 assignee/游标；补 `return`/`need-evidence` L3 仍 hold；补真实 ledger 重启（新 face 同库）ESCALATE 不重写；补 wire 层 ledger spy 断默认关零读。
3. `serve-wire.ts:265` `hasEscalate` 查询异常返回 `true`（跳过审计），与 `l4-source-hold.ts:134` 注释「保守按未写过，最多补一条审计」语义相反；建议统一并注释，hold 语义不受影响。
4. S 开启时每拍均执行 PATROL `LIKE '%...%'` 扫描（即使无候选）；当前符合设计，若 events 增长建议后续加索引/缓存评估。

## 4. 独立复跑命令与结果（均为本机只读执行）

| 命令 | exit | 结果 |
|---|---|---|
| `node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-import-source-hold.test.ts apps/daemon/test/v2/control/proposal-source-hold-engine.test.ts` | 0 | 2 files / **12 passed** |
| `node_modules/.bin/vitest run apps/daemon/test/v2/control/` | 0 | 10 files / **123 passed**（含 L3/L2/wiring） |
| `node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-import-wiring.test.ts apps/daemon/test/v2/control/proposal-import-auto-wiring.test.ts apps/daemon/test/v2/control/proposal-import.test.ts apps/daemon/test/v2/control/proposal-import-auto.test.ts apps/daemon/test/assembly/serve-config.test.ts` | 0 | 5 files / **89 passed** |
| `node_modules/.bin/vitest run apps/daemon/test/v2/e2e/serve-lifecycle.e2e.test.ts apps/daemon/test/v2/e2e/company-commit.e2e.test.ts apps/daemon/test/v2/serve/seatbelt-company-roots.test.ts apps/daemon/test/v2/engine/dispatch-selection.test.ts apps/daemon/test/v2/engine/lane-capacity.test.ts` | 1 | **66 passed / 2 failed**（均为 `seatbelt-company-roots.test.ts` 在仓父目录 `mkdtemp` 遭 EPERM；2 个 e2e 文件及 dispatch/lane 全 pass） |
| `node --test scripts/ops/proposal-auto.test.mjs` | 0 | **6 passed** |
| `node_modules/.bin/tsc --noEmit` | 0 | PASS |
| `node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | 0 | PASS |
| `node scripts/guards/boundaries.mjs` | 0 | PASS 1506 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（secrets newHits=0、v0-doc-check 6/6） |

**2 项基线失败与本单无关的证据**：失败点为 `seatbelt-company-roots.test.ts:19` 的 `mkdtempSync(path.join(REPO_PARENT,...))` 抛 `EPERM`，发生在被测代码之前；该文件不在 `git diff --name-only HEAD~1 HEAD` 中；`docs/quality/proposal-import-l3.impl-delta-review.md:54` 已记录同样 2 项为本机沙箱环境限制的既有失败。两个 e2e 测试文件复跑全过。

## 5. 未跑/原因

- 本机无 `bun`（`command -v bun` 无输出），故未跑 `bun run test`/`verify:v2` 整链；以 `tsc` 双门禁、定向/目录 vitest、ops node:test、boundaries、precommit-gate 等价覆盖。
- 时间盒内未跑全量 v2 全部分片；改动仅限 commit 所列 17 文件，已覆盖 S 单测/引擎集成/L3·L2·wiring/config/dispatch/lane/e2e 回归。
- 未做生产/平台/台账任何写入或部署；未 commit/push。
