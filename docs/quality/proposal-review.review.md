# L1 评审闸（observe）独立核证报告（task-221 / commit 8a1df1d7）

- 核证对象：`docs/quality/proposal-review.md`、`scripts/ops/proposal-review.mjs`、`scripts/ops/proposal-review.test.mjs`、`docs/sentinel-logs/triage-2026-12-18.{json,md}`
- 方式：只读源码/文档对照 + 命令复跑 + 真实 L0 回放；本报告只写评审意见，未改代码、未 commit/push。
- 判定：**有条件通过（observe 可继续）＋必改 4 项**（见 §5；均不阻断只读 observe，但须在升 L2 前修复/收口）。

## 1. 机械规则与最终结论一致性（重点 1）

- 源码 `scripts/ops/proposal-review.mjs:316-325`：`acceptanceCompleteness(reviewFields.acceptance_criteria ?? [])`；
  `verdict==='adopt'` 时强制要求补全后的验收标准非空且每项 `id/check/evidence` 非空，否则抛错 exit 1。
- 提交的 triage 中 02/03 为 `verdict=adopt`，但 `mechanical.acceptance_complete=false`、`forced_verdict=pending-info`
  （`docs/sentinel-logs/triage-2026-12-18.json:132-139`、`:202-208`；`.md:33`、`:52`）；两条在 `acceptance_criteria`
  中已分别写入 A1–A5/A1–A4 完整结构化条目（`:103-129`、`:178-199`）。
- 判定：**最终态不违反「缺 acceptance_criteria 不得 adopt/建单」**——adopt 前工具硬校验补全后的验收标准完整；
  机械 `forced_verdict` 是源 L0 预检留痕，不是最终结论。公开规范 `docs/quality/proposal-review.md:60-61,80,86,124-125`
  与基线 §四均明示「评审补全后可 adopt」。但两点须改：
  1. **反向缺口（MF-1）**：文档 `:80` 写 adopt 可用「已有可测标准」，但源码只看 `review.*`，不继承 L0 已有的完整
     `acceptance_criteria`；实测 L0 完整验收 + review 仅填 adopt（不重复抄验收）被拒
     `adopt requires completed valid acceptance_criteria`。须让 adopt 回退/合并 L0 完整验收并加测试，或改文档。
  2. **覆盖留痕**：mechanical 仍为 pending-info 但无「评审覆盖」显式字段；建议 triage 增 `overridden`/原因，避免下游误读。

## 2. 只读/不建单与开关（重点 2）

- `proposalAutoCreate=false` 硬编码：prepare `:202`、finalize `:404`、kill 输出 `:480`；review 传 `true` 在 `:277-279`
  直接拒绝（exit 1）。源码无平台/台账/公司仓/`daemon_kv` 客户端，仅 `node:fs`、`node:crypto`、`path`、`process`、`url`
  （`:19-23`）；无网络/模型调用（grep 无 `fetch/http/spawn/exec`）。
- 写面仅：`--out`（prepare `:505`）或 `--out-dir`（finalize `:515-518`）原子写；默认 stdout。测试 `:111,193-209,345`
  用目录快照证明零写。实测 kill switch `--out-dir` 后目标目录 0 文件。
- kill switch：`--kill-switch` 在 `:496-499` fail-closed 输出 `mode=killed`、exit 0，单元测试 `:329-346`。但**不读**
  `daemon_kv proposal.kill=1`（规范 `proposal-review.md:101-103` 自承「本只读脚本不读写 daemon_kv」）。与程序 §5
  「`daemon_kv proposal.kill=1` 热生效、立即停新评审」存在接线缺口；L1 只读无副作用尚可，升 L2 前须接 daemon 读取或
  明确写为 L1 观测脚本不承担热开关（MF-4 文档/接线收口）。

## 3. 确定性/幂等/坏输入（重点 3）

- 同输入同字节：纯函数构造 + 固定键序 + `proposal_id/dedupe_key` 排序 `:390`；无时钟、无 cwd、输出不含宿主路径。
  复跑：用真实 L0 反构 review 输入执行 finalize，输出与 committed JSON/MD `cmp` 均逐字节一致。
  小风险：`:390` 用 `localeCompare`（受运行时 ICU/locale 影响），建议固定 `'en'` 或简单码点比较。
- 重复键：prepare 跳过重复 `dedupe_key`/`proposal_id`（`:154-155`，测试 `:282-309`）；finalize 进程内 + `--seen`
  跳过并记 `duplicate-key-seen`（`:307-310`）。**MF-3**：`--seen` 对象格式只认裸 64hex 键（`:239-243`），若传
  program §4 的 `proposal.seen.<key>` 键（program §4 `:96`）会静默 0 命中，实测未跳过；须支持前缀或显式拒绝并加测试。
- 坏输入/坏分数/坏结论/坏去重键/`proposalAutoCreate:true` 均拒绝 exit 1 且 stdout 空（测试 `:242-280`）；坏 L0 行跳过
  留痕 `l0:*`（`:288`、测试 `:311-327`）。`--out-dir` 仅写指定目录（测试 `:209`）。

## 4. 回放、历史资产、测试真实性（重点 4–6）

- 真实 12-18 L0（公司目录只读 capture）5 条全 `pending-info`、`P2/medium/PLN`、去重键与 triage 五键一致；
  prepare 计数 `found=5 parsed=5 forced_pending_info=5 skipped=0`。
- triage 结果 `adopt 2（02 P1、03 P2）/pending-info 3（01/04/05）/reject 0`，六项评分逐项与基线 §四表格完全一致
  （01 2/1/1/1/1/2=8；02 2/2/2/1/1/1=9；03 2/1/1/2/1/2=9；04 2/0/1/1/1/1=6；05 2/1/1/2/1/2=9），理由可解释。
  02 的 A1–A5、03 的 A1–A4 均 `id/check/evidence` 齐且可复测（回滚≤5min、24h 降本≥60%、4 例逐例归因等）。
- 历史资产：`git log --all --grep='task-37|task-47|task-49|评审闸'` 仅命中 11-16 三份提案与归档/主线文档提交，
  无评审闸实现；规范 §0 如实写「不可取→按 11-16 重建，不冒充旧 PASS」，与核证一致。
- 测试真实性：`node --test scripts/ops/proposal-review.test.mjs scripts/ops/proposal-capture.test.mjs` → 10+12=22 tests，
  pass 22 / skip 0 / todo 0；无 `.skip/.only/.todo`，断言均实质（快照/字节/退出码/正则）。`node scripts/ops/precommit-gate.mjs`
  → PASS 2/2、exit 0（未跑可选 typecheck/boundaries，脚本已明示）。五文件均 <600 行（最大 mjs 529 行）；仓扫描无宿主路径。
- 抽 4 处源码对照：① `:316-325` adopt 验收硬闸；② `:348-366` mechanical 来源（见 MF-2）；③ `:233-246` seen 解析（见 MF-3）；
  ④ `:496-518` kill/写面。**MF-2**：带 `--in` 时若 review 自带 `mechanical` 则直接信任（`:348-356`），不重算 L0，
  实测可把缺失验收源伪标成 `acceptance_complete=true/forced_verdict=null`；应按 L0 重算并拒绝不一致，补测试。

## 5. 必改清单与无法核项

必改（MF）：
1. MF-1：adopt 对 L0 已有完整验收不继承（规范 `:80` vs 源码 `:316-325`），修代码或改规范并补测试。
2. MF-2：`--in` 下 mechanical 应重算，不得信任 review 可写字段（`:348-356`），防伪造留痕。
3. MF-3：`--seen` 对象须兼容 `proposal.seen.<key>` 或显式报格式错（`:233-246`），补对象格式测试。
4. MF-4：kill switch 与 `daemon_kv proposal.kill=1` 的接线缺口须明确收口（文档/测试/daemon 读取），避免与 program §5 语义不一致。

无法核项：
- 原始 review worksheet 未入库；本次回放由 triage 反构 review 输入（可验证渲染/校验/元数据一致，不能证明当时评审输入未被改）。
- PR-1 是否独立于 PLN/实现方、是否具名真人/独立评审岗，仓内仅见 `reviewer=PR-1`，无法核实。
- `daemon_kv proposal.kill=1` 热开关实际行为、L2 对 triage 的消费/建单接线不在本 commit，无法核。
