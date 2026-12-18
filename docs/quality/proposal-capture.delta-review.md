# 增量复验：L0 提案机读段 MF-1（commit `17497d68`）

- 角色：独立 verifier（LEAD，只读核证；仅写本 delta-review；不改代码、不 commit/push/部署）
- 对象：`17497d68`（`proposal-format.md`、`proposal-capture.mjs`、`proposal-capture.test.mjs`）
- 依据：`proposal-capture.review.md` MF-1；`proposal-to-implementation-program.md` §2 L0（`:28-36`）
- 时间盒：12 分钟；结论：**MF-1 已闭环（通过）**

## 1. MF-1 闭环核查

| 核查点 | 结论 | 证据 |
|---|---|---|
| `source_role` 补齐（program `:29`） | 通过 | 规范 `:25,39-44`（派生规则+程序对应）；实现 `:249-258,354,358`；测试 `:326-334` |
| `risk_level(low\|medium\|high)`（program `:30`） | 通过 | 规范 `:31,46-55`；实现 `:268-280`；测试 `:334-341` |
| `priority(P0\|P1\|P2\|P3)`，P3 不并入 P2（program `:30`） | 通过 | 规范 `:30,81`；实现 `:260-266`；测试 `:341-347`（P3→P3、P3+高风险词→high） |
| state 映射与 program `:36` 对应 | 通过 | 规范 `:57-66`：raw/collected/pending-info/parse-error 逐项映射并说明留痕（`skipped_details`+`status`） |
| 非“以 program 为准”空转 | 通过 | 规范 `:6-8` 明写 v1.1 按 MF-1 选项 a 收敛；字段表、规则、实现、测试四处一致；`proposal_id` 兼容现状（program 建议项） |
| 实现与规范一致 | 通过 | 11 键固定序：`proposal-capture.mjs:511-523` ↔ 规范 `:22-34`；去重键 `:48-55` 未变 |

## 2. 实跑证据

- 单测：`node --test scripts/ops/proposal-capture.test.mjs scripts/ops/proposal-pool.test.mjs`
  → `tests 22 / pass 22 / fail 0 / skipped 0 / todo 0`；测试文件无 `skip/only/todo` 调用（仅 `skipped` 断言字段）。
- 门禁：`node scripts/ops/precommit-gate.mjs` → `scan-repo-secrets PASS（newHits=0）`、
  `v0-doc-check PASS 6/6`、`precommit-gate PASS 2/2`，exit=0。
- LOCAL-1705 回放（`--root /Volumes/BigDisk/companies/studio-dev --report …/LOCAL-1705/att1/deliverables/plan.md`）：
  - `--json`：`found=5, parsed=5, pending=5, skipped=0`；5 条均 `pending-info`、`reason=missing-acceptance-criteria`。
  - 样例含新字段：`source_role=PLN`、`priority=P2`、`risk_level=medium`，11 键序固定。
  - 两次运行 `cmp` 逐字节一致；源 `sha256`、`mtime/size` 前后不变；stdout/stderr/JSON 中宿主路径命中 0。
- `--report` 公司目录外（`…/StudioNext/README.md`）：exit=0，`found=0,parsed=0,pending=0,skipped=1`，
  `skipped_details[0]={file:"（公司目录外）",reason:"报告不在公司目录内"}`；stdout/stderr 无宿主路径。
- 范围：commit 仅 3 文件；行数 551/136/356（均 <600）；`git status --short` 空白。

## 3. 回归与边界

- 只读/确定性/无宿主路径：由测试 `:168-212`（两次输出同字节、源快照不变、字段键序、无绝对路径）
  与本次 LOCAL-1705 实跑复核，无回归。
- 未变项：`proposal-pool.mjs` 语义、契约/schema/事件词/生产 yaml 未改；无新增平台/台账写入路径。
- 非阻断建议仍保留：规范内表格行/另外 3 种验收形态/原子写失败清理等分支测试后续可补（不属 MF-1）。

## 4. 判定

MF-1 必改项按 review 选项 (a) 完整闭环：规范、实现、测试三方一致，program §2 L0 字段与
state 映射已书面收敛并留痕；实跑 22 tests PASS、gate exit=0、LOCAL-1705 5/5 pending-info、
越界 `--report` 拒绝且不泄漏路径。**判：MF-1 已闭环。**
