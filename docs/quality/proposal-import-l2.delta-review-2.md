# L2 建单桥 MF-2 残留泄漏增量复验（commit 4eaacb1e）

- 对象：`scripts/ops/proposal-import.mjs`（597 行）、`scripts/ops/proposal-import.test.mjs`（539 行）；
  对照 `proposal-import-l2.delta-review.md` §2 残留缺口与 `proposal-import-l2.md:46-47` 输出约束。
- 方式：只读审阅 + 实跑 16 测/闸门/12-18 回放 + 定向泄漏探针；仅写本文件，未改代码、未 commit/push。
- **判定：MF-2 已闭环**（无残留泄漏，fail-closed 保持）。

## 1. 代码核查（rejected 全部字段与 detail 安全化）

- `LIMITS.detail=120`、`VERDICT_DETAILS={'pending-info','reject'}`（`:30-31`）；
  `safeDetail`（`:82`）对非串→`missing`、宿主路径→`host-path-detected`、超 120→截 117 + `...`（恒 ≤120）。
- 全部 4 处 `detail` 输出均经 `safeDetail`：`invalid-approval-entry`（`:380`）、
  `not-adopt`（`:405`）、`invalid-priority`（`:408`）、`invalid-acceptance-criteria`（`:470`）。
- `not-adopt`：空/非串→`missing-verdict`；`pending-info`/`reject` 走白名单枚举；其余经 `classifyUnsafe`
  （宿主路径→`host-path-detected`、>128→`field-too-long`）否则 `invalid-verdict`，原文永不回显。
- `invalid-priority`：先 `classifyUnsafe`，否则字符串→`invalid-priority`、非串→`missing`，不回显原值。
- `invalid-acceptance-criteria`：`mergeAcceptance` 的 problems 仅含 `source:index:固定码`（无原值），
  再经 `safeDetail` 上界。
- 其余 reject/skip 字段仅 `reason` 固定枚举、`proposal_id`（正则校验或 null）、`dedupe_key`（`HEX64_RE`），
  无未校验原值进入 stdout；`l0Problem` 为固定枚举。所有分支 fail-closed（拒绝/无候选）。

## 2. 定向探针（临时夹具，不改仓）

- verdict=`<host>/secret/evil`→`detail=host-path-detected`；verdict=长 300 字→`field-too-long`；
  verdict=`reject`/`pending-info`→白名单枚举；verdict=null→`missing-verdict`；120 字串→`invalid-verdict`。
- priority=`<host>/secret/p0`→`host-path-detected`；priority=长 300 字→`field-too-long`；
  `P3`→`invalid-priority`；数字→`missing`。
- 非法验收含宿主路径→`review:0:host-path`；非法 approval 项含宿主路径→`index=11`。
- 断言：status=0、candidates=0、stdout 不含 `<host>/`、不含超长原文、`detail` 最大长度 18（≤120）。

## 3. 测试覆盖与实跑

- 新增测试（`test.mjs:470-507`）覆盖 verdict/priority 宿主路径与超长、非法验收 detail、非法 approval
  项 detail、stdout 无宿主/无长原文、所有 detail ≤120，仍断言 candidates=0 fail-closed。
- `node --test scripts/ops/proposal-import.test.mjs` → **16 pass / 0 fail / 0 skip / 0 todo**（10.8s）；
  无 `.skip/.only/.todo`，未发现空断言。
- `node scripts/ops/precommit-gate.mjs` → **PASS 2/2，exit 0**（可选 typecheck/boundaries 未启用）。
- 12-18 回放（triage 原件 + L0 由元数据重构，同前次口径）：
  - 无 approvals：`candidates=0`，02/03 `unconfirmed`，01/04/05 `not-adopt/pending-info`，无宿主路径。
  - 仅批 02/03：`candidates=2`，仅 `PROP-20261218-02/03` `would-create`（验收 5/4 条），其余三条
    `not-adopt`，stdout 无宿主路径模式。

## 4. 结论

- MF-2 残留两处（verdict / 非法 priority 回显）已改为白名单+安全化+120 上界，全 reject 分支 detail
  不再原样回显未校验字段；定向探针、16 项测试、闸门与 12-18 回放均通过，**MF-2 已闭环**。
