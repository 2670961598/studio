# 提案独立评审闸（L1 observe，只读 triage）规范（task-221）

> 依据：`docs/quality/proposal-to-implementation-program.md` §2 L1（`:39-50`）、§4、§5、§8、§12（制作人 2026-12-19 批）；
> `docs/sentinel-logs/提案-策划产出评审闸-2026-11-16.md` 两段式评审岗设计；
> `docs/sentinel-logs/提案闭环基线-2026-12-18.md` §四（12-18 五条 dry-run）。
> 输入：L0 机读段（`docs/quality/proposal-format.md`、`scripts/ops/proposal-capture.mjs`）。
> 实现：`scripts/ops/proposal-review.mjs` + `scripts/ops/proposal-review-domain.mjs`（domain 契约 helper）+ `scripts/ops/proposal-review-kind.mjs`（proposal_kind 契约 helper）；自测：`scripts/ops/proposal-review.test.mjs`、`scripts/ops/proposal-review-domain.test.mjs`、`scripts/ops/proposal-review-kind.test.mjs`、`scripts/ops/proposal-review-risk.test.mjs`。
> `domain` 字段依据：`docs/quality/proposal-import-l3.md` §3.2 / §7.1；`proposal_kind` 字段依据：`docs/quality/proposal-import-l4.md` §8.1/B4（L3 canary 前置）。
> 本规范只定义 L1 observe 的只读 triage；不建单、不改单、不写平台/台账/公司仓。

## 0. 历史资产复核（不可取 → 按 11-16 提案重建）

- Lead 已查 `git log --all`：无 task-37/47 评审闸代码，仅有 docs/提案；task-49 已过期归档（`宰相处置台账-2026-11-03.md:1379`）。
- 本单复核 `git log --all --name-only` 与 `--grep='task-37\|task-47\|task-49\|评审闸'`：仍只命中 11-16 提案与归档记录，
  无可用评审闸实现；不冒充旧 task-37/49 PASS。
- 结论：**不可取 → 按 11-16 两段式提案重建最小只读 triage**（prepare 机械预检 + finalize 评审结论落盘），
  L0 输入沿用 task-220 冻结 JSONL。

## 1. 输入、输出与不变量

- **输入**：L0 JSONL（`--in <jsonl>` 或 stdin）；每条含 `proposal_id`/`source_role`/`title`/`background`/`expected`/
  `acceptance_criteria`/`priority`/`risk_level`/`source_report`/`dedupe_key`/`status`（冻结口径见 `proposal-format.md` §2）。
- **输出**：`triage-<date>.json` + `triage-<date>.md`；每条含三档结论、6 项评分（0–2+理由）、总分（仅参考，不自动定档）、
  `domain` 与 `proposal_kind`（与 `priority`/`risk_level` 同级）、验收标准补全、去重键、机械预检留痕。
- **独立评审（PR-1）**：评审方不得是提案方或实现方；工具只做机械校验与版面，不替评审下 `adopt/reject` 结论；
  评审者填写结论并逐项给理由，评审记录具名（缺省 `PR-1`，可显式写 `reviewer`）。
- **只读**：不建单/不改单/不关单/不派单/不 approve/assign；不写平台、台账、`daemon_kv`、公司目录或源报告；
  不改 schema/事件词/契约/生产 yaml；无网络、无模型调用、无密钥/凭据。
- **默认关/硬编码**：`proposalAutoCreate=false` 在脚本与输出中硬编码；review 文件若写 `true` 直接拒绝（exit 1）。
- **确定性**：无时间戳、无 cwd、无宿主绝对路径；item 按 `proposal_id`/`dedupe_key` 排序；同输入重跑逐字节一致。
- **可追溯**：保留 `source_report`（相对公司目录 POSIX 路径）、`dedupe_key`、机械预检标志与跳过留痕。

## 2. 两段式工具流程

### 2.1 `--prepare`：机械预检 + worksheet

读 L0 JSONL → 逐行校验并输出 worksheet（JSON 默认，`--format md` 可读版；默认 stdout，`--out` 才原子写文件）：

1. **schema**：字段缺失/类型错/非法 `proposal_id`/`priority`/`risk_level`/`source_role`/`dedupe_key`/`status` → 该行跳过并留痕；
   `source_report` 为宿主绝对路径或含 `..` → 跳过并留痕（防本机路径入仓）。
2. **缺验收强制 `pending-info`**：`acceptance_criteria` 为空、非法或 `status=pending-info` → 机械字段
   `mechanical.forced_verdict="pending-info"` 并记原因；不丢弃、不伪造验收标准。
3. **重复键**：同 `dedupe_key` 或同 `proposal_id` 仅保留首条，后续跳过并留痕（`duplicate-dedupe-key`/`duplicate-proposal-id`）。
4. **风险关键词**：扫描标题/背景/期望中的高危词（契约/权限/凭据/密钥/合同/部署/发布/上线/预算及英文对应词），
   记入 `mechanical.risk_keyword_flags`，供评审参考；不自动改 `risk_level`、不自动否决。
5. **验收完整度**：每项须 `id`/`check`/`evidence` 均非空；给出 `acceptance_complete` 与原因。
6. **优先级/来源/去重键**：保留 L0 的 `P0–P3`、`source_role`、64 位 hex `dedupe_key`；缺省值不臆造。
7. **坏输入跳过留痕**：坏 JSON 行记 `invalid-json`；schema 错记 `schema:<字段>`；不输出原始行内容（防泄漏）。
8. **评审占位**：`review` 提供 `verdict:""`、`domain:""`、`proposal_kind:""`（每条均留空占位，不预填、不推断、不从标题/关键词/来源/L0 夹带字段猜测）、
   6 项 `{score:null,reason:""}`、`priority`（可改）、`acceptance_criteria:[]`、
   `acceptance_suggestion:""`、`rationale:""`，由独立评审填写。

### 2.2 `--finalize --review <worksheet.json>`：校验 + triage

读取评审填写后的 worksheet（支持 `review` 嵌套或扁平字段）→ 校验 → 默认 stdout 输出 JSON（`--format md` 输出 MD）；
仅 `--out-dir <dir>` 才原子写 `triage-<date>.json` + `triage-<date>.md`。可选 `--in <l0.jsonl>` 交叉校验元数据与去重键。

- **6 项评分校验**：`mission`/`acceptance`/`value_cost`/`duplication`/`dependency`/`contract_security`
  六项必须齐全；每项 `score` 为整数 `0|1|2` 且 `reason` 非空；否则拒绝（exit 1、无输出、不落文件）。
- **三档结论**：`verdict` 只能是 `adopt|pending-info|reject`；必须有非空 `rationale`（一句话理由）。
- **`domain` 校验**（§2.3）：`adopt` 必填非空合法枚举；`pending-info`/`reject` 可空/省略（显式给出仍须合法）；
  缺失/非法枚举/硬禁止域/`other`/宿主路径/换行/超长一律拒绝（exit 1、无输出、不落文件），报错含 item 与原因。
- **`proposal_kind` 校验**（§2.4）：`adopt` 必填显式 `ops|feature` 之一；`pending-info`/`reject` 可空/省略（显式给出仍须合法）；
  缺失/非法值/宿主路径/换行/超长/非字符串一律拒绝（exit 1、无输出、不落文件），报错含 item 与原因；不得推断或默认 `feature`。
- **验收补全校验**：
  - `adopt`：必须有非空且合法的 `acceptance_criteria`（`id`/`check`/`evidence` 非空）；最终验收 = review 补全 ∪ L0 已有完整验收
    （review 可省略或仅补缺，按 `id` 合并；L0 已有完整验收可被继承；review 写了非法项仍拒绝；缺 L0 且 review 未补仍拒绝）；
    优先级只能 `P0–P2`（`P3` 拒绝 adopt）；
  - `pending-info`：必须写非空 `acceptance_suggestion`（退回补料方向）；`acceptance_criteria` 可为空；
  - `reject`：必须有非空 `rationale`；`acceptance_suggestion` 可选。
- **去重键校验**：`dedupe_key` 必须 64 位 hex；给 `--in` 时须与 L0 同 `proposal_id` 的键一致，否则拒绝。
- **机械预检重算**：给 `--in` 时 `mechanical`/`forced_verdict` 一律由 L0 记录重算（`precheck`），忽略 review 文件里的
  `mechanical`/`forced` 字段（防伪造/篡改留痕）；未给 `--in` 时由 review 条目的输入字段重算。
- **`risk_level` 覆盖（可选，仅 adopt）**：review 项可显式给 `risk_level: low|medium|high`；缺省/空串沿用 L0。
  仅 `verdict=adopt` 允许覆盖（`pending-info`/`reject` 显式给出即拒绝，exit 1）；非法值/非字符串/大小写变体拒绝；
  工具**不默认 low、不自动降档**，覆盖理由须写在必填 `rationale` 中（或 review JSON 已有理由）。
  写入 triage item 的 `risk_level`，并记 `risk_level_source: 'review'|'l0'`；`mechanical.risk_keyword_flags` 原样保留，
  不因风险覆盖而清除/改写（关键词命中仍由 L3/L4 独立 gate 判定）。
- **评审后 `status=collected` 语义**：`verdict=adopt` 且合并后验收完整（`review.acceptance_criteria` ∪ L0 已有完整验收）
  时，triage item `status` 置 `'collected'`（评审补全验收后视为 collected）；`pending-info`/`reject` 仍沿用 L0 原状态。
  item 另记 `source_status`（L0 原状态）；adopt 的 `mechanical` 同步为**评审后**口径：`acceptance_complete=true`、
  `forced_verdict=null`、`forced_verdict_reason=null`，同时以 `mechanical.source_acceptance_complete`/
  `mechanical.source_forced_verdict_reason` 保留 L0 原预检留痕（不伪造/不改写 L0 输入）。
- **同键只评一次**：进程内重复键跳过并留痕 `duplicate-key-seen`；`--seen <file>`（每行一键 / JSON 数组 / 对象可读，
  对象键兼容裸 64hex 与 `proposal.seen.<key>`）命中同样跳过并留痕；工具不写 `--seen` 文件。
- **坏 L0 输入**：finalize 的 `--in` 坏行仍跳过并留痕（`l0:invalid-json` 等），不崩溃、不静默吞掉。
- **日期**：`review.date` 或 `--date YYYY-MM-DD` 必填且一致；输出文件名用该日期；无运行时钟。

### 2.3 `domain` 字段契约（L3 白名单前置，冻结）

- **冻结枚举**（评审显式选择；脚本/Agent 不得按关键词、评分、来源路径推断或填默认）：
  - 允许域：`docs`、`tests`、`readonly-ops`、`scripts`、`config-ops`、`observability`；
  - 硬禁止域（永不放行）：`cross-dept`、`contract`、`permission`、`security`、`production-config`、
    `budget`、`organization`、`deployment`、`credentials`；
  - 兜底拒绝域：`other`（默认拒绝，评审须改标具体允许域或交 L2 人工）。
- **必填范围**：仅 `verdict=adopt` 必填非空枚举；`pending-info`/`reject` 可省略/空串（写入 triage 为 `""`），
  若显式给出仍须为允许域枚举值（`other`/硬禁止域/未知值同样拒绝）。
- **校验**：token `^[a-z][a-z0-9-]{0,31}$`、最大 32 字符；含宿主路径（`/`、`\\`、盘符、`..`）、换行/制表/控制字符、
  超长或非字符串 → 拒绝；错误信息不回显宿主路径。
- **落盘与兼容**：`--prepare` worksheet 每条留空占位（不预填）；`--finalize` 将校验后的 `domain` 写入
  `triage-<date>.json` 每个 item（`triage md` 表与逐条理由同步显示），`schema_version` 保持 `proposal-review-v1`
  （增量可选字段，不升版）。历史无 `domain` 的 triage 仍合法可读，不强制、不自动回填；L3 对其全量
  `skip:white-list-domain-missing`。L0 JSONL 与 `docs/quality/proposal-format.md` 不改。
- **L2 hash 影响**：按设计 §3.2，`approvedContentHash` 公式字段为
  `{proposal_id,title,source_report,priority,dedupe_key,merged_acceptance_criteria}`，不含 `domain`；
  L2 既有审批 hash 可复算一致，L3 白名单直接使用 triage item 的 `domain`。`docs/quality/proposal-import-l2.md` 不改。

### 2.4 `proposal_kind` 字段契约（L4/feature 边界前置，冻结）

- **冻结枚举**（评审显式选择；脚本/Agent 不得按关键词、评分、来源、L0 字段推断或填默认）：`ops`、`feature`。
- **必填范围**：仅 `verdict=adopt` 必填非空枚举；`pending-info`/`reject` 可省略（写入 triage 为 `""`），
  若显式给出仍须为 `ops|feature` 之一。
- **校验**：非字符串、非法值（含 `other`/`unrecognized`/大小写变体/未知 token）、含宿主路径（`/`、`\\`、盘符、`..`）、
  换行/制表/控制字符、超长（最大 32 字符）→ 拒绝；错误信息不回显宿主路径。
- **读取语义与不回填**：L1 显式输出 `ops|feature`；**缺失/未知/空串不是 `feature`，而是 `unrecognized`（不识别）**，
  L3 一律 `skip:proposal-kind-unrecognized`、L4 不自动；只有显式 `ops` 且满足 L3/L4 白名单才可自动。
  历史无 `proposal_kind` 的 triage 读取兼容（视为 `unrecognized`，保守 skip），**不强制、不自动回填**；需要时重跑 L1。
- **与 `domain` 的关系**：两者独立且并列，均为 `adopt` 必填；adopt 必须同时具备合法 `domain` 与 `proposal_kind`，缺一即拒绝。
  `proposal_kind` 表示提案类别（`ops` 可进入 L3/L4 白名单评估；`feature` 永不进入 L3/L4 自动白名单，走 L2 人工确认 + 六步提案流，feature 试点另立提案）。
- **落盘与兼容**：`--prepare` worksheet 每条留空占位（不预填）；`--finalize` 将校验后的 `proposal_kind` 写入
  `triage-<date>.json` 每个 item（`triage md` 表与逐条理由同步显示），`schema_version` 保持 `proposal-review-v1`（增量可选字段，不升版）；
  L0 JSONL 与 `docs/quality/proposal-format.md` 不改；不新增契约/schema/事件词/表。
- **L4 前置**：L1 显式 `proposal_kind` 列为 L3 canary 前置（与 `domain` 同批或更早，另立批准）；未落地前 L3 全量 skip、零建单为预期 fail-closed；
  feature 边界与试点不在 L3/L4 设计内夹带，`docs/quality/proposal-import-l3.md`、`proposal-import-l4.md` 不改。

### 2.5 `risk_level` 覆盖与评审后 `status`（L3 canary 读取影响）

- **风险口径**：L0 的 `risk_level` 是机械采集值（常见 medium）；L1 独立评审判定低风险时可对 `adopt` 显式覆盖为 `low`，
  必须保留原 rationale 中的低风险理由，不改 L0 JSONL 与 `proposal-format.md`。`pending-info`/`reject` 不得覆盖。
- **状态口径**：`status=collected` 是**评审后**口径（adopt 且合并验收完整）；L0 原 `pending-info` 记在 `source_status`。
  L2 既有 `parseTriage` 忽略未知字段且按 `verdict=adopt`/验收块读取，不回归；历史 triage 无 `risk_level_source`/
  `source_status`/`source_*` 字段仍可读。
- **L3/L4 读取影响**：L3 既有严格读取仍独立检查 triage `risk_level=low`、`status=collected`、
  `mechanical.acceptance_complete=true`/`forced_verdict=null`/`risk_keyword_flags=[]`、`domain`/`proposal_kind`，并**另行**
  要求 L0 记录 `risk_level=low`（`docs/quality/proposal-import-l3.md` §3.1）；L1 覆盖只改 triage 侧，不改 L3 代码、
  不改 L0，故 L0 为 medium 的提案是否可自动仍以 L3 自身门控为准（不伪造 L0）。L4 读 triage/索引的
  `priority=P2`、`risk_level=low`、`proposal_kind='ops'` 语义不变。

## 3. 评分卡、三档与去重键

- **6 项评分卡（每项 0–2 + 一句理由）**：
  ① 使命/战役一致性（2=直击当前头号风险/战役；1=间接相关；0=无关）；
  ② 可验收性（2=已有可测 `check`+`evidence`；1=可精确定义但需补全；0=方向/范围不可测）；
  ③ 收益 vs 成本（2=高收益低成本/已实证；1=收益真实但成本/范围待评估；0=不划算）；
  ④ 重复度（2=首次/非重复；1=历史重申但可收敛；0=与既有提案/单重复）；
  ⑤ 依赖/前置（2=无依赖可立即做；1=需审批/会签/配置备份；0=强阻塞/无 owner）；
  ⑥ 契约/权限/安全（2=完全只读无影响；1=影响生产配置/成本需授权；0=触契约/权限/凭据/安全红线）。
- **三档结论**：
  `adopt`（P0–P2；验收标准已补全或已有可测标准——L0 已有完整验收可直接继承，review 可仅补缺，可交 L2 人工确认）；
  `pending-info`（缺信息/缺可测标准/范围未收窄，退回补料；同键续评，不丢弃）；
  `reject`（不做，写明理由并登记去重键防重复；`reject` 不等于删除）。
- **去重键**：沿用 L0 公式 `sha256(company | normalized(source_report) | proposal_id | normalized(title))`；
  同键只评一次，`adopt`/`pending-info`/`reject` 均留档；`pending-info` 同键续评沿用原键。
- **验收补全建议**：按 `docs/quality/acceptance.md` 的 `{id,check,evidence}` 写法逐条给出可复测动作与落盘证据；
  评审补齐后写入 `acceptance_criteria` 的才可作为 `adopt` 依据；建议不等于验收结论。

### 3.1 机械校验 vs 人工/LLM 评分边界

- **工具只做机械校验**：字段/schema、重复键、风险关键词标记、验收完整度、优先级/来源/去重键合法性与版式。
- **工具不做黑盒判断**：不自动给分、不自动定 `adopt/reject`、不做模型调用、不替策划想点子；
  总分只作汇总展示，不按阈值自动转档；`adopt` 与优先级由独立评审填写并逐项给理由。
- **人工/LLM 评审**：可由人工或独立评审岗（LLM 辅助但需具名负责）填写；必须独立于 PLN/INT/实现方；
  争议/P0 由制作人一票否决或翻案；评审结论不等于验收结论，后续仍走四要件/QA/独立 verifier。
- **防伪/防泄漏**：不输出宿主绝对路径、不出站密钥；跳过留痕不回显原始坏行内容；不把评审文件当平台写指令。

## 4. 开关、kill switch 与只读边界

- `proposalAutoCreate=false` **硬编码/默认关**：工具不读不写自动建单开关；输出恒为 `false`；review 试图设为 `true` 即拒。
- `l1=observe`：本工具只产出 triage 供人工复核；不自动进入 L2/L3/L4。
- **kill switch 语义**（与 program §5 一致）：L1 只读脚本用 `--kill-switch` 或环境变量 `PROPOSAL_KILL=1` 立即 fail-closed——
  不产出 worksheet/triage、不写 `--out-dir`，stdout 输出 `mode="killed"` 摘要（exit 0）；不停 daemon、不杀 worker、不动在途单；
  **本脚本不读写 `daemon_kv`**；`daemon_kv proposal.kill=1` 由 L2 daemon 消费后才生效（热生效、不重启 daemon），
  L2 入口须同时检查该键；恢复后重新跑批，已落盘 triage 不改写。
- **零写面**：默认只写 stdout；仅显式 `--out`（prepare）或 `--out-dir`（finalize）原子写指定路径；
  不写平台/台账/公司仓/源报告；不新增 schema/事件词/契约；不触碰生产 yaml。

## 5. 观察期（L1 observe ≥7 自然日）指标

每日按批观察并只读复算；越线/争议上报制作人，不自动升级：

- **误拒**：人工复核发现应 `adopt` 但被判 `pending-info/reject` 的条数/占比（目标 0，漏拒率趋于 0）；
- **漏审**：L0 `collected` 条未被 triage 覆盖的条数（目标 0，按 `dedupe_key` 对账）；
- **重复**：同键重复评/重复入 triage 的条数（目标 0，工具侧已跳过留痕）；
- **成本**：每批判 triage 的评审工时/模型 token/费用增量（设日/月帽，按实际记录）；
- **批复率**：`adopt` 中经 L2 人工确认/驳回的比例，及制作人否决率（用于校准评分卡）；
- 观察出口：≥7 日、抽检人工复核一致率 ≥90%、`pending-info` 有退回补料闭环、零自动建单、零平台/台账写，
  制作人书面确认后才可进入 L2。

## 6. 12-18 五条 triage 回放（observe dry-run）

- 路径：L0 采集 `LOCAL-1705` 5 条 → `--prepare` → 独立评审 PR-1 填写 → `--finalize`；产出
  `docs/sentinel-logs/triage-2026-12-18.json` 与 `.md`；不建单、不改单、未写平台/台账。
- 结果：**adopt 2（`PROP-20261218-02` P1、`PROP-20261218-03` P2）；pending-info 3（01、04、05）；reject 0**。
  五条 L0 均缺结构化验收标准，机械预检全部强制 `pending-info`；02/03 由评审补全验收标准（02：A1–A5；03：A1–A4）后 `adopt`；
  01/04/05 保留 `pending-info` 并给出补全建议/退回补料方向。
- 独立评分（0–2，各项理由见 triage `.md`）：
  01=2/1/1/1/1/2（8）；02=2/2/2/1/1/1（9）；03=2/1/1/2/1/2（9）；04=2/0/1/1/1/1（6）；05=2/1/1/2/1/2（9）。
- 与基线 §四结论一致（adopt 2/pending 3），无结论分歧；本回放按独立评审重新给分与理由，02/03 的验收条目已补全为可测格式，
  可交 L2 人工确认但本单不建单。实现/验收记录见 `docs/sentinel-logs/triage-2026-12-18.md`。

## 7. 命令行、回归与验收

```sh
# prepare：读 L0 或 stdin；默认 stdout JSON（--format md 为可读表）
node scripts/ops/proposal-review.mjs --prepare --in <l0.jsonl>
# finalize：默认 stdout JSON；--out-dir 才写 triage-<date>.json|md
node scripts/ops/proposal-review.mjs --finalize --review <worksheet.json> --in <l0.jsonl> --out-dir <dir>
# L1 热停：命令行 --kill-switch 或 PROPOSAL_KILL=1（不读 daemon_kv；L2 由 daemon 消费 proposal.kill=1）
PROPOSAL_KILL=1 node scripts/ops/proposal-review.mjs --finalize --review <worksheet.json>
# 自测与提交闸
node --test scripts/ops/proposal-review.test.mjs scripts/ops/proposal-review-risk.test.mjs scripts/ops/proposal-review-domain.test.mjs scripts/ops/proposal-review-kind.test.mjs scripts/ops/proposal-capture.test.mjs
node scripts/ops/precommit-gate.mjs
```

- 退出码：`0`=成功（含坏输入跳过留痕）；`1`=校验/运行失败；`2`=用法错误。
- 验收：A1 prepare/finalize 正常、缺验收强制 `pending-info`、坏分数/坏结论拒绝；A2 重复键与 `--seen` 只评一次；
  A3 同输入同字节、只读（无 `--out`/`--out-dir` 零写）、坏输入跳过留痕、无宿主路径；A4 12-18 五条回放落盘且不建单/不改单；
  A5 `domain`：adopt 合法枚举通过、缺/非法/硬禁止/`other`/宿主路径拒绝并指明 item、pending/reject 可空、
  worksheet 不预填/不推断、历史无 `domain` triage 可读兼容、`schema_version` 保持 `proposal-review-v1`；
  A6 `proposal_kind`：adopt 合法 `ops|feature` 通过、缺/非法/宿主路径/超长拒绝并指明 item、pending/reject 可省略且不默认 feature、
  worksheet 不预填/不推断、历史无字段视为 `unrecognized` 且不回填、与 `domain` 同时必填、`schema_version` 保持 `proposal-review-v1`；
  A7 `risk_level`/status：adopt 显式覆盖生效并记 `risk_level_source`、缺省沿用 L0、非法/非 adopt 覆盖拒绝、
  adopt 且验收补全后 `status='collected'` 且保留 `source_status`/`source_forced_verdict_reason`、pending/reject 不误置。

## 8. 不做什么（硬边界）

- 不自动建单/不改单/不关单/不派单/不 approve/assign；不写平台、台账、`daemon_kv`、公司仓；不自动进入 L2–L4。
- 不新增 schema/事件词/契约/生产 yaml；不触碰预算/权限/凭据/部署面；不输出宿主绝对路径或密钥。
- 不自动给分/自动定档/黑盒模型打分；不替策划想点子；不把评审结论当验收结论；不降低四要件/QA/独立 verifier。
- 不丢弃 `pending-info`、不伪造验收标准、不静默跳过坏输入；不冒充旧 task-37/49 PASS；不 commit/push/部署。
