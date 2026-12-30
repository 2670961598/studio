# L4 A 孤儿重派审计失败修复 增量复验（HEAD 73aebd6a）

- 复验日期：2026-12-29（独立 verifier，只读+跑测试；未改代码/生产，未 commit/push）
- 前次结论：`docs/quality/proposal-import-l4.orphan-redispatch-review.md` verdict=需修订，唯一 must-fix 为孤儿重派 PATROL 审计失败误删既有 dispatched 记录。
- 范围：`36af7d59..73aebd6a` 仅 3 文件（`l4-gate.ts` +10/-2、`proposal-implement-l4-orphan.test.ts` +52、前次 review 文档 +47）。

## verdict：通过

唯一 must-fix 已修复且有测试锁定；无新增删除路径/放宽；孤儿条件、日帽、S/A/L3/集成无回归。

## 必查项

1. **孤儿审计失败保留/恢复原记录（`l4-gate.ts:561-583`）**
   - 覆写前记录 `dkey` 原值 `prevRaw = kvGet(dkey) ?? JSON.stringify(existing)`；PATROL 失败时 `orphan !== undefined` 分支以 `kvSet(dkey, prevRaw)` 恢复原 dispatched 记录（含原 `status/assignee/authorization_ref/at/created_day` 等原字段）。
   - 恢复写失败 `catch` 仅记 ALERT，不执行 `kvDelete`；无论恢复成败均 `engageAutoHold('audit-write-failed')` 并返回 `{ok:false,reason:'audit-write-failed'}`，不进入派发、不置 `reserved`。
   - 首次派发（`orphan === undefined`）PATROL 失败仍 `kvDelete` 新占帽键；`kvDelete` 路径未新增、仅保留原首次回滚分支。
2. **不回归**
   - `orphanEligibility`（:164-179）条件未改：新单 ∧ 原 dispatched ∧ 非空 `assignee/authorization_ref` ∧ 合法 `proposal_id` ∧ 白名单 `domain` ∧ `mode∈{canary,on}`。
   - 日帽扣自身 `selfToday`、授权复用、不新建 release/不自动选人、S/A 装配与 default-off 行为均未改；diff 仅触及上述审计失败分支。
3. **新增 3 条测试（`proposal-implement-l4-orphan.test.ts:215-265`）**
   - 孤儿 PATROL 失败：键仍在且内容逐字节等于原 raw，`status=dispatched/assignee/authorization_ref` 保留，hold=`audit-write-failed`。
   - 孤儿审计失败且恢复写失败：键未删、原字段仍在、仍 hold=`audit-write-failed`、不派发。
   - 首次派发 PATROL 失败：新键被删、`audit-write-failed` hold、不派发。
4. **测试/门禁实测**
   - `proposal-implement-l4-orphan.test.ts`：8/8 通过（原 5 + 新 3）。
   - 相关 3 套件（`l4`/`l4-fix`/`source-hold`）：34/34 通过；合计 4 套件 42/42。
   - 双 tsc：`tsc --noEmit` exit 0；`tsc --noEmit -p tsconfig.v2.json` exit 0。
   - 边界：`node scripts/guards/boundaries.mjs` PASS（1514 文件 / 1348 范围面，0 违例）。
   - precommit：`node scripts/ops/precommit-gate.mjs --with-typecheck --with-boundaries` PASS 4/4（密钥扫描 `ok:true,newHits=0`、V0 6/6、typecheck、boundaries）。
   - 行数：`l4-gate.ts` 598/600 行（余量 2 行）；测试 279 行；delta review 37 行。
   - 未改生产/台账/平台；仅新增本 delta review 文件，未 commit/push。

## 残留/建议（非阻塞）

- `prevRaw` 读取在 `try` 外；若 `kvGet` 在该点抛错会向上冒泡（键不会被删，但未必落 `audit-write-failed` hold）。当前与早先 entryMap 读路径同源，风险低，建议后续纳入 try 或统一存储失败兜底，并补一条 `kvGet` 失败用例。
- 恢复失败时键内保留的是本次写入的 `status=authorized`（原字段在）而非原 `dispatched`；因已 hold `audit-write-failed` 且未删键，符合本次硬约束，长期可考虑恢复失败也保留可判定原状态标记。
- `l4-gate.ts` 598/600 余量仅 2 行，后续改动极易触边界门禁，建议先做拆件。
