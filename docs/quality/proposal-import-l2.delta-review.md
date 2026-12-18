# L2 建单桥（dry-run）增量复验报告（commit d1166254）

- 对象：`docs/quality/proposal-import-l2.md`（182 行）、`scripts/ops/proposal-import.mjs`（595 行）、
  `scripts/ops/proposal-import.test.mjs`（500 行）；对照 `proposal-import-l2.review.md` 4 项必改。
- 方式：只读对照 + 实跑测试/闸门/12-18 回放 + 定向泄漏探针；只写本文件，未改代码、未 commit/push。
- **判定：未闭环**（MF-1/MF-3/MF-4 已闭环；**MF-2 有残留泄漏**，须修复后复验）。

## 1. MF-1 审批签名契约 v2 —— 已闭环

- 契约成立：doc §2.1.4（`:48-75`）固定审批路径 `<companyDir>/control/proposal-import.approvals.json`；
  顶层 `schema_version=proposal-import-approvals-v2`、`domain=studio-next/proposal-import/approval`、
  `signing_version=1`、非空 `signers[{actor,role,key_id}]`；规范串 = 域/v1 前缀 +
  canonical JSON 五字段（`proposal_id + approved_content_hash + actor(trim) + role + approved_at`），
  HMAC-SHA256、`key_id ^k-[0-9a-f]{16}$`、多 active key 轮换/宽限/未知 key fail-closed、
  密钥仅 daemon 运行时注入且**不复用** API hooks `signingSecret`、`timingSafeEqual`、不落日志。
- 实现一致：`proposal-import.mjs:27-29,81-89,224-253,445-465` 校域/版本/名单/角色/keyId/alg/时刻/hash；
  `readApprovalsFile` 做 lstat（常规文件/非符号链接/禁组其他写/属主/大小有界）；
  dry-run 明示 `signature_verified=false`/`deferred-to-daemon`（`doc :70-72`），不伪称验签。
- 测试：`test.mjs:379-434` 覆盖规范串五字段绑定/域版本/名单角色绑定/坏 keyId/lstat 权限/符号链接/错域；
  另有 hash 失配/缺签名/坏角色/坏时刻/重复审批（`:291-310`）。未实现 daemon 验签属实现单范围，已如实声明。

## 2. MF-2 全字段宿主路径拒绝+长度有界 —— 未闭环（残留）

- 已修部分：`classifyUnsafe`（`mjs:73-79`）覆盖 `approval.actor`、`triage.reviewer`、`scores[].reason`、
  `source_role`、`title/background/expected/rationale/status/date/source_report` 等；
  `HOST_PATH_RE`（`:25`）无词边界，CJK 紧邻路径（如 `评审<host>/...`、`见<host>/...`）可命中；
  测试 `test.mjs:436-468` 覆盖 actor/reviewer/scores.reason/source_role/background/超长 title/actor。
- **残留缺口（实测）**：`rejected[].detail` 仍原样回显两个未校验字段——
  ① `item.verdict`（`mjs:403`）：非 adopt 时 `detail: item.verdict`；
  ② `item.priority`（`mjs:406`）：非法 priority 时 `detail: item.priority`。
  定向探针（真实 12-18 条目改写）分别输出
  `{"reason":"not-adopt","detail":"<host>/secret/evil"}` 与
  `{"reason":"invalid-priority","detail":"<host>/secret/p0"}`，宿主绝对路径进入 stdout，且无长度上界。
  违反 doc `:46-47`「进入输出/description 的全部字段全部拒绝宿主路径并长度有界」与 MF-2 原文「等」。
- 修复方向：detail 不回显原始值（改用固定枚举/白名单或经 `classifyUnsafe` 后脱敏），并补 verdict/priority
  的宿主路径与超长用例。

## 3. MF-3 日帽与未知 kill 态 —— 已闭环

- doc §2.1.8（`:85-87`）写入 P0≤1/P1≤2 日帽及 daemon 计数/拒排口径；§2.1.7（`:81-84`）明确 kill 未知/真值 fail-closed。
- 实现：`mjs:361` 对 `triage.killSwitch !== undefined && !== false` 一律 killed（覆盖 `yes/1/'false'/"1"` 等未知真值）；
  `:567-573` `PROPOSAL_KILL` 非空且非 `0`/`false` 即停、不写 `--out`；`:325-339,551-553` 输出 `dailyCaps`
  与 `counts.candidatesByPriority`（恒含 P0/P1/P2 零值）。
- 测试：`test.mjs:470-499` 覆盖未知/真值 kill（含环境变量）与日帽/按优先级计数；与原 kill 测试 `:329-345` 不冲突。

## 4. MF-4 文档引用 —— 已闭环

- 实测 `apps/daemon/src/control/stop-channel.ts:37`（`.consume` 常量）、`:43`（`stop.lastSeenId`）、`:107-113`
  （消费改名说明+函数）均存在且语义对应，doc `:33,103-105` 已改正路径。
- doc `:34` 已将 `serveconfig/signature.ts:6-8,104-108` 明确为署名三值 person/control/system、非 HMAC；
  `packages/api/src/signature.ts:1-17,105` 明确为 API 入站 hooks HMAC（`source.signingSecret`），两者不再混称「签名先例」。

## 5. 实跑与回放

- `node --test scripts/ops/proposal-import.test.mjs` → **15 pass / 0 fail / 0 skip / 0 todo**（9.3s）。
- `node scripts/ops/precommit-gate.mjs` → **PASS 2/2，exit 0**（未启可选 typecheck/boundaries，输出已明示）。
- 12-18 回放（真实 `triage-2026-12-18.json`，L0 由 triage 元数据+原 `acceptance_criteria` 重构，同前次限制）：
  - 无 approvals：`candidates=0`，`rejected=5`（02/03 `unconfirmed`，01/04/05 `not-adopt`），`skipped=0`，无宿主路径。
  - 仅批 02/03：`candidates=2`，仅 `PROP-20261218-02/03` `would-create`，验收 5/4 条，其余三条 `not-adopt`，
    `skipped=0`，stdout 无 `<host>/`/`<mount>/`/`<home>/` 模式。
- 测试文件无 `.skip/.only/.todo`；未发现空断言。

## 6. 结论

- MF-1、MF-3、MF-4 已闭环；MF-2 因 `verdict`/非法 `priority` 仍经 `rejected[].detail` 原样回显（宿主路径+无长度界）
  而**未闭环**。须修复该两处 detail 回显并补测试，再复验 MF-2；其余无需返工。
