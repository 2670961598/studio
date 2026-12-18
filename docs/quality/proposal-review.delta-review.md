# L1 评审闸 4 项必改增量复验（commit 0bc2c66d）

- 核证对象：`docs/quality/proposal-review.review.md` §5 的 MF-1~MF-4；方式：只读源码/文档对照 + 测试/闸门/回放复跑。
- 边界：未改代码、未 commit/push；仅写本 delta-review 文件。
- 总结：**4 项全部闭环**。

## MF-1：adopt 继承 L0 完整验收 — 闭环

- 源码 `scripts/ops/proposal-review.mjs:335-347`：L0 完整验收（`baseAcc`）与 review 补全按 `id` 合并
  （review 优先、L0 不覆盖同 id），`adopt` 仍硬校验合并后非空；review 非空非法项在 `:329-334` 仍拒。
- 场景核对：L0 完整 + review 只填 adopt（不抄验收）→ 继承 L0 通过；L0 缺 + review 不补 → 仍拒
  `adopt requires completed valid acceptance_criteria`；review 补缺按 id 合并。
- 测试覆盖：`scripts/ops/proposal-review.test.mjs:364-408` 三场景断言（继承/合并/仍拒 exit 1 无 stdout）。
- 文档一致：`docs/quality/proposal-review.md:60-62,83` 明确「review 补全 ∪ L0 完整验收，按 id 合并」。

## MF-2：`--in` 时 mechanical/forced 由 L0 重算 — 闭环

- 源码 `scripts/ops/proposal-review.mjs:369-393`：`base` 存在时一律用 `precheck(base)` 重建 `mechanical`；
  无 `--in` 时由 item 输入字段重算；全程不读取 review 的 `mechanical/forced` 字段。
- 测试覆盖：`scripts/ops/proposal-review.test.mjs:410-470` 注入伪造 `mechanical`（假 true/假 false），
  断言输出为 L0 重算值、伪造无法绕过 adopt 验收闸（exit 1 无输出）。
- 文档一致：`docs/quality/proposal-review.md:66-67` 明示忽略 review 的 mechanical/forced。

## MF-3：`--seen` 兼容裸 64hex 与 `proposal.seen.<key>` — 闭环

- 源码 `scripts/ops/proposal-review.mjs:60-65` `seenKeyOf` 同时识别裸 64hex 与 `proposal.seen.<64hex>`（大小写归一）；
  `:241-266` 解析逐行/JSON 数组/对象（含 `seen`/`keys` 数组及对象键），命中跳 `duplicate-key-seen`。
- 测试覆盖：`scripts/ops/proposal-review.test.mjs:472-491` 覆盖对象前缀键、裸键、`seen` 数组前缀三类格式，
  断言 0 输出条目 + `skipped=1` + reason。
- 文档一致：`docs/quality/proposal-review.md:68-69`。

## MF-4：kill switch L1/L2 分工一致 — 闭环

- L1 文档：`docs/quality/proposal-review.md:104-107` 明确 L1 脚本用 `--kill-switch` 或 `PROPOSAL_KILL=1`
  fail-closed，不读写 `daemon_kv`；`daemon_kv proposal.kill=1` 由 L2 daemon 消费后生效；`:142-143` 给命令示例。
- L2/program 文档：`docs/quality/proposal-to-implementation-program.md:115` 新增同一 L1/L2 接线表述；
  `:111,114` kill 行为与 L2 消费语义一致，无两头含糊。
- 实现：`scripts/ops/proposal-review.mjs:59,520-523` 既认 `--kill-switch` 也认 `PROPOSAL_KILL=1`，先于读写输入 fail-closed。
- 测试覆盖：`scripts/ops/proposal-review.test.mjs:493-512` 环境变量下 prepare/finalize 均 `mode=killed`、exit 0、
  目录快照零写（`--out-dir` 不落文件）；`:329-346` 保留 `--kill-switch` 覆盖。

## 实跑证据

- `node --test scripts/ops/proposal-review.test.mjs scripts/ops/proposal-capture.test.mjs`
  → tests 26 / pass 26 / fail 0 / skipped 0 / todo 0；无 `.skip/.only/.todo`。
- `node scripts/ops/precommit-gate.mjs` → `precommit-gate PASS 2/2`，exit 0（可选 typecheck/boundaries 未启用）。
- 12-18 回放（由 triage 反构 L0+review 输入，`--finalize --in --out-dir` 于临时目录）：
  输出与 `docs/sentinel-logs/triage-2026-12-18.{json,md}` 经 `cmp` **逐字节一致**；
  `counts={total:5, adopt:2, pending-info:3, reject:0, skipped:0}`（02/03 adopt，01/04/05 pending-info）。
- 五文件（mjs/test/md/程序文档/review）无宿主绝对路径；`git status --short` 干净（仅本文件新增）。

## 判定

- MF-1 已闭环｜MF-2 已闭环｜MF-3 已闭环｜MF-4 已闭环。
