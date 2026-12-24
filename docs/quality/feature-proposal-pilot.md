# 新功能（feature）试点方案（待制作人拍板）

> 依据：`docs/quality/proposal-import-l3.md`（L3 仅 P2-low ops）、`docs/quality/proposal-import-l4.md`（L4 仅低风险 ops，feature 永不自动）、`docs/quality/proposal-to-implementation-program.md`（L0–L4 程序）、`docs/quality/proposal-review.md` §2.3/§2.4（L1 显式 `domain` 与 `proposal_kind=ops|feature`；`feature` 走 L2 人工确认 + 六步提案流）、`docs/sentinel-logs/自由化-路线图-2026-12-24.md`、`docs/sentinel-logs/自由化-日批次-2026-12-23.md`。
> 定位：**不改既有六步口径**——feature 严格沿 `proposal-review.md` §2.4 与 `proposal-import-l4.md` §8.1/§10 的既有边界：**L2 人工确认 → 六步提案流（含独立 workspace 全功能验证 spike）→ 制作人过审 → 实现单 → 独立 verifier → 人工合并/部署**。本方案只试点「真实 feature backlog → PLN 提案 → L1 显式分类 → L2 人工立项确认 → 六步/独立 spike → 制作人过审」，不把 L2 立项当作可自动 DISPATCH 的实现单，不把 feature 送入 L3/L4。
> 状态：**设计/试点提案（待制作人拍板）**。本方案不写代码、不改配置/契约/AGENTS/规则/生产、不 commit/push；不修改既有 L2/L3/L4 程序与实现口径，也不申请轻量 feature 豁免流。
> 时间基线：L1 `proposal_kind` 与 `domain` 已实现（`adopt` 必填、不推断、历史 `unrecognized`）；L3/L4 及其前置部件当前均为默认关；L2 人工审批/建单已跑通，建出的 `type=task/level=0/新单` 由既有引擎自动 DISPATCH。

## 0. 结论先行

1. **目标**：验证策划（PLN）能否基于制作人/Lead 给的 feature backlog 产出「真实产品/能力新功能」提案，并跑通 L1 显式分类 → L2 人工立项确认 → 六步提案流 + 独立 workspace 全功能验证 spike → 制作人过审 → 实现单 → 既有 DISPATCH → GATE/QA/独立 verifier → 独立验收/CLOSE → 人工合并/部署。
2. **输入有源**：feature 提案只能来自制作人/Lead 维护的 feature backlog（附产品目标、用户反馈或文档缺口）；**backlog 为空不产 feature**，PLN 不黑盒替制作人想点子。
3. **阶段 A（本次试点，仅人工）**：feature 走 **L2 人工立项确认**（Lead/制作人；**仅确认进入六步，不建实现单/不生成 `新单`**）→ **六步提案流 + 独立 spike** → **制作人过审** → 才立实现单 → 既有引擎对实现单 DISPATCH；独立验收/CLOSE；合并/部署人工。feature **不进 L3/L4**。
4. **阶段 B（未来，另批）**：是否允许 P2-low feature 进入自动建单（L3 canary 或 feature auto-create）须另立程序修订/实现单、独立复验与制作人书面批准；**不早于 L4 on 稳定 ≥2 周（连续 ≥14 自然日）**，且需阶段 A 六步试点达标。
5. **硬边界不变**：不自动 feature 建单、不自动放行/实现（L4 白名单外）、不自动合并/部署、不自动改契约/AGENTS/安全/生产配置/预算/组织；重大/红线 feature 仍走完整六步与人工专项。
6. **可停可回**：feature backlog 枯竭、提案质量低、越权或事故即暂停/停止试点；回滚只停 feature 试点，不影响 L2/L3/L4 ops 各自开关与在途单。

## 1. 目标与边界

### 1.1 试点要验证什么

- **供给真实性**：PLN 从 backlog 每周产出 1 条 feature 提案，是否能被独立 L1 评审判为 `adopt` 并转成 feature 提案/立项，而非包装成 feature 的 ops 工作。
- **人工门有效**：L1 显式 `proposal_kind=feature` 被正确记录；L2 人工立项确认（Lead/制作人）能拒绝/放行；不绕过审批。
- **六步有效**：feature 进入实现前必须完成六步（提案→探索→前沿对比→方案含「不做什么」→独立 workspace 全功能验证 spike→制作人过审）；**不得**以「试点」名义跳步、先建单后补或把 L2 立项单直接派发。
- **交付闭环**：制作人过审后所立实现单由既有自动 DISPATCH 进入实现，四要件/GATE/QA 全绿，经独立 verifier 验收，CLOSE 具名非交付者。
- **产品价值**：拿到至少 3 条 feature 提案走完六步/独立 spike + 至少 1 张实现单「可测功能验收 + 独立验收 pass + 人工合并」证据；评估收益/成本/返工。
- **边界可控**：零自动 feature 建单、零自动 feature 放行、零越权改动、零自动合并/部署、零绕过独立验收、零六步前建实现单。
- **决策依据**：4 周评估 + 8 周复评，决定继续/暂停/停止，及是否另批申请 feature auto-create canary。

### 1.2 不自动事项（硬边界）

| 事项 | 试点口径 |
|---|---|
| feature 自动建单 | 不自动；L2 仅人工立项确认，不建单 |
| L2 立项即建单/即 DISPATCH | 不采用；六步与独立 spike 过审前不得产生 feature 实现单/`新单` |
| feature 自动实现/自动放行 | 不进 L3/L4 白名单；L4 设计 `feature` 永不自动；不新增 feature 自动放行通道 |
| 自动合并/部署/重启/回滚生产 | 一律人工 |
| 契约/AGENTS/规则/闸门 | 不自动改；触及则转六步提案/人工批 |
| 安全/权限/凭据/生产配置 | 不自动改；触及则走人工专项与制作人批 |
| 预算/成本帽/组织/人事/模型配置 | 不自动改；不在 feature 单内夹带 |
| 平台/台账/公司目录写面 | 仅沿用既有网关/wkey 与 daemon 单写者；不新建旁路 |
| 黑盒点子/替制作人定产品方向 | 不做；只消费 backlog |
| 跳过六步/独立 spike 的实现单 | 禁止；六步未过审不立实现单 |

> 说明：既有引擎对 `type=task/level=0/新单` 自动 DISPATCH 是现状（`proposal-import-l4.md` §1.1）。本试点**不在六步前创建任何 feature `新单`**，因此该自动 DISPATCH 只作用于「六步+独立 spike+制作人已过审」的实现单；不新建 feature 专用 hold 闸、不改代码。若误建 feature `新单` 即按事故停止处置（见 §6.2）。

### 1.3 与「公司自己给自己派发、自己给自己实现」的关系

- **阶段 A（本方案，先做）**：制作人提供 backlog → PLN 产 feature 提案 → L1 独立评审（显式 `proposal_kind=feature`）→ L2 人工立项确认 → 六步/独立 spike → 制作人过审 → 实现单进入既有派发/实现 → 独立验收 → 人工合并/部署。选题、建单前置与过审保留人工闸，不把「公司自己派发」扩展到 feature 实现前。
- **阶段 B（后续，另批）**：在阶段 A 达标且 **L4 on 稳定 ≥2 周**后，另批评估是否允许 **P2-low feature** 进入自动建单 canary；即使获批，feature **仍不进 L4 自动放行白名单**，合并/部署仍人工。是否动摇「L4 永不自动 feature」须单独修订程序并独立复验，本方案不预设。
- 因此「公司自己给自己派发、自己给自己实现」是分阶段目标：A 先证明输入真实、六步/人工门可靠、交付可验收；B 再谈把建单环节有限自动化。

## 2. 输入源：feature backlog（不凭空编）

### 2.1 位置、维护者与读取规则

- **唯一输入文件（建议）**：`docs/quality/feature-backlog.md`（仓内相对 POSIX 路径；无宿主路径），或制作人指定的 issue 列表并同步到该文件；两者冲突时以该文件为准。
- **维护者**：制作人（产品目标最终 owner）提供 3–5 项初始 backlog；Lead 负责格式整理、状态更新（`open|in-pilot|done|dropped`）与台账式映射 `backlog_id → proposal_id → ticket`；PLN 只读，不修改该文件。
- **变更留痕**：backlog 的增删改由制作人/Lead 记录日期与原因；已 `in-pilot/done` 项不重复产提案；`dropped` 项不再读取。
- **输入形态**：产品目标/能力方向、用户反馈、文档缺口、明确的产品验收目标；**不得只给「优化一下」这类无范围口号**。不足时退回补料，不靠 PLN 猜。

### 2.2 最小格式（每项一条，必填）

| 字段 | 要求 |
|---|---|
| `backlog_id` | 稳定唯一（如 `FB-001`），跨批次不变；**非 L0/L1 schema 字段**，记录于提案正文与 Lead 映射表 |
| `title` | 具体产品/能力名（不是内部对账/观测任务） |
| `goal` | 要解决的 product/capability 问题与目标行为 |
| `beneficiary` | 受益者/使用场景（用户、角色或产品面） |
| `outcome_metric` | 可测产品结果（功能行为、接口、面板、流程等） |
| `acceptance_hint` | 至少 1 条可复测的用户可见验收方向（最终由 L1 补全为标准 `check+evidence`） |
| `priority` | `P1\|P2`（试点默认仅 P2；P1 逐条书面批准，见 §7） |
| `risk` | `low\|medium\|high`（触及红线即 high，见 §4.2） |
| `source` | 反馈/目标/文档缺口来源（相对路径或 issue 引用） |
| `status` | `open\|in-pilot\|done\|dropped` |

### 2.3 PLN 产出规则

- **频率**：默认每周 1 条 feature 提案（制作人可拍 1–2 条/周）；只从 `status=open` 项中取，每次至少 1 条、不批量清空 backlog。
- **1 项 1 案**：每条 feature 提案必须引用 `backlog_id`，标题/正文显式写 `类别：feature`、`backlog_id`、`source`；提案文本说明产品目标与可测验收方向。**沿用既有 L0 JSONL 字段，不新增字段/契约**；`backlog_id` 保留在提案正文与 Lead 映射表，**不是 L0/L1 字段**；`proposal_kind` 仍由 L1 评审显式填写（工具不推断、不默认 feature）。
- **可追溯**：提案 `proposal_id` 沿用 `PROP-YYYYMMDD-NN`；Lead 记录 `backlog_id → proposal_id → ticket` 映射，避免同一 backlog 项重复建单。`backlog_id` 是否存在于 backlog 文件、`status=open`、未重复建单，由 L1/Lead **人工/映射核验**（现有 L1 校验器不校验 `backlog_id`）；如需机器校验须另立小变更并获批，本试点不假定已有。
- **不扩题**：PLN 不得把 backlog 项扩展为未列明的新产品方向；范围不清/缺验收方向时在报告中说明缺口并退回 Lead/制作人，不自行编造产品目标。
- **与 ops 流并存**：feature 提案不替代既有 ops 提案流；PLN 报告中按既有格式产出，L1 显式分类。
- **`domain` 口径**：`domain` 是 L1 **既有冻结枚举**（面向 ops 分类：`docs/tests/readonly-ops/scripts/config-ops/observability`；硬禁 `cross-dept/contract/permission/security/production-config/budget/organization/deployment/credentials`，`other` 拒绝），**无 feature 专用域**。feature 提案只按既有枚举**显式**填写供分类记录，**不作为 feature 授权或 L3/L4 白名单依据**；无匹配允许域时 L1 判 `pending-info`/转人工（不虚填），也不在本试点内改枚举（如需 feature 域须另立 L1 契约变更并获批）。

### 2.4 backlog 为空/质量低

- 无 `open` 项：当周**不产 feature 提案**，报告记 `backlog-empty`；不得用 ops 或自创点子补位。
- 有效 open 项 < 1 或连续 2 周无合格提案：Lead 标记试点暂停，请制作人补 backlog；补足后再续。

## 3. L1/L2/L3/L4 流向

### 3.1 L1（独立评审，observe）

- 输入 L0 提案；评审按既有流程独立给分与三档结论，并在 `adopt` 时**显式**填 `domain` 与 `proposal_kind`（两者均为 `adopt` 必填，缺一拒绝；工具不得推断/默认）。
- feature 提案须同时满足：引用有效 `backlog_id`（存在且 `status=open`、未重复建单；**人工/映射核验**）、有可测 `acceptance_criteria`（`id/check/evidence`）、产品目标/受益者/结果明确；缺项判 `pending-info` 退回补料。评审不得因 backlog 存在而放宽；feature 提案同样受评分卡/去重/风险关键词约束。
- `domain` 按 §2.3 既有枚举显式填写；**合法 feature 找不到匹配允许域时判 `pending-info`/转人工，不得为通过而虚填**；`domain` 仅作分类记录，不授权 feature、不使其进入 L3/L4 白名单。
- 分类判定：只有明确改变产品/能力行为、面向用户/产品面且可功能验收的才可标 `feature`；对账/观测/纪律/坏单/纯运维归 `ops`；无法判定时不标 feature（按 ops 或 `pending-info` 处理）。
- 工具/脚本不得按标题/关键词/来源推断 `proposal_kind`；缺失/未知保持 `unrecognized`（保守 skip，不作为 feature）。
- 历史 triage 无 `proposal_kind` 兼容为 `unrecognized`，不自动回填；需要时重跑 L1。

### 3.2 L2（人工确认）与建单后路径

1. L1 `adopt` 且 `proposal_kind=feature` 后，进入 **L2 人工立项确认**（Lead/制作人；P0/高风险升级制作人，P0 不进试点）。审批沿用既有 HMAC/请求留痕方式与人工把关，**不新增 feature 自动建单通道**。
2. **当前 L2 字段事实（不得假定）**：`validation.ts` 的 `TriageItem`/`parseTriageItem` 仅保留既有字段（含 `domain`），**无 `proposal_kind`/`backlog_id`**；`buildDescription` 只写 `## 提案`（`proposal_id/dedupe_key/source_report/priority/risk_level/triage`）+ 验收块 + 评审摘要 + `## 人工确认`，**不写 `proposal_kind`/`backlog_id`**；`consumer.ts` 固定建 `type=task`、初始态 `新单`、`level=0` 的单，**不按 kind 过滤**。既有 L0 `新单` 会被引擎自动 DISPATCH。
3. **L2 现状帽**：现有 L2 日帽仅 P0/P1 相关；本试点 feature 的 ≤1/日、≤3/周是**人工约束**，由 Lead 审批时把关并记录，**无代码执行**；P0/P1 仍按既有 L2 人工日帽执行。
4. **本试点实际可执行流向（不改代码）**：
   - L2 人工确认只做「立项确认/允许进入六步」：确认结果落 Lead 映射表/制作人记录（含 HMAC 审批留痕如适用），**不生成 L2 consumer 会消费并建 `新单` 的建单请求/审批文件**，因此**不产生 `新单`、无需新增 hold 闸、无需新代码**。
   - 若要求票据面显式携带 `proposal_kind`/`backlog_id`、或 L2 按 kind 过滤/提供 feature 专用帽，须另立实现单（`validation.ts`/描述渲染/`consumer.ts`/测试，不新增 schema）并经制作人书面批；本方案不假定已有、不夹带。
   - **禁止**用既有 L2 consumer 在六步/独立 spike/制作人过审前创建 feature `新单`（会被既有引擎自动派发，构成绕六步事故）。
5. **六步提案流（必做）**：按 AGENTS §五.9 / `docs/20-工程总规程.md` §十三：提案 → 探索 → 前沿对比 → 方案（含「不做什么」）→ 独立 workspace 全功能验证 spike → 制作人过审。spike 结论与证据落盘；「验证不过 = 不应用」「被修到能跑 ≠ 验证通过」；不得以特判/跳断言/收缩行为冒充通过。缺任一步不立实现单。
6. **实现单（仅在六步+独立 spike+制作人过审后）**：由既有实现单/人工建单流程立单；如经既有 L2 人工建单通道创建，此时建出的 `新单` 被既有引擎自动 DISPATCH 属于**过审后的既有正常派发**，不是绕过（实现单必须带可测验收标准，并保留下游四要件→GATE_PASS→QA_PASS→独立 verifier→独立验收/CLOSE 全部闸门）。实现单描述按现状不含 `proposal_kind/backlog_id`，追溯依赖 L1 triage 的 `proposal_kind` 与 Lead 映射表。
7. 验收 `pass/waived` 须具名且非交付者；CLOSE 由既有验收闸/独立 verifier/Lead/制作人决定。`return`/`need-evidence` 按人工/常规流程返工，不自动重派（不新增自动重试）。

### 3.3 L3/L4（当前均不接 feature）

- **L3**：仅 `proposal_kind=ops` 且 `P2-low`、domain 白名单、验收完整、去重/平台二次校验/日帽通过才可能自动建单。feature（及缺失/未知）一律 skip；现行 skip 原因为 `proposal-kind-feature` / `proposal-kind-unrecognized`（展示可带 `skip:` 前缀）。本试点不修改 L3 过滤逻辑。
- **L4**：仅低风险 `ops` 白名单（`docs,tests,readonly-ops,observability`）可被自动放行；feature 永不进入 L4 白名单/自动放行。L4 部件 S/A 的默认关、交叉闸、release 通道均不用于 feature。
- 阶段 A 中，六步过审后的 feature 实现单是人工/既有实现单路径（非 L3 来源），既不走 S/A 治理，也不进入 L4 指标；其建单后 DISPATCH 属于既有路径。**若未来把 feature 纳入自动路径，必须先修订程序与实现，不得在配置上私自放宽。**

### 3.4 feature auto-create 未来门槛（仅预留，需另批）

任何「feature 自动建单」或「P2-low feature 进 L3 canary」均须同时满足，缺一不批：

1. **程序修订**：修订 `proposal-to-implementation-program.md` 与 L3/L4 相关文档，明确 feature 自动边界；独立评审/复验通过；制作人书面批准（含开关、白名单、日帽、停闸）。
2. **前置成熟**：**L4 on 已生效并稳定 ≥2 周（连续 ≥14 自然日）**；L4 canary 已通过（canary 通过只是 L4 on 的前置，不等同于本门槛）；部件 S/A、`proposal_kind`、监控/降级/回滚均已上线并经实测。
3. **试点达标**：feature 六步/独立 spike 试点累计 ≥8 周；≥6 条 feature 提案完成 L1 triage；≥3 条 feature 走完六步+独立 spike 并获制作人过审；≥3 张 feature 实现单建单并交付；≥3 张经独立验收 `pass` 并 CLOSE；至少 1 张完成**人工合并**（部署仍人工，如涉部署另留记录）。
4. **质量指标**：返工率（return/need-evidence 次数 ÷ 已建 feature 实现单）≤10%；事故（重复建单/越权/错误关单/绕过验收/绕六步/自动合并部署）0；制作人否决率 ≤20%；成本在批准预算帽内；所有 feature 单无契约/AGENTS/安全/生产配置越权改动。
5. **范围限制**：首批只可评估 `P2`、`risk_level=low`、验收完整、不触及红线面的 feature；`domain` 仅作 L1 分类记录，**不作为 feature 自动放行依据**（若未来要以 domain 作过滤条件，须另立程序/实现变更并获批）；**P0/P1、high、红线域永不自动**；feature 合并/部署仍人工。
6. **时间**：最早不早于 L4 on 稳定 ≥2 周；按当前路线图 L4 on 最早 2027-03，feature 试点 2027-03 起（待批）；具体以届时证据与制作人拍板为准，不预设更早日期。

### 3.5 feature 与 ops 分类边界（防「换皮 ops」）

| 判为 feature | 判为 ops |
|---|---|
| 新增/改变产品能力、用户可见行为、接口、面板、工作流功能 | 对账、观测、纪律、坏单处置、巡检、配额/成本核对、验收挂起清理 |
| 有明确受益者与功能验收（可复测行为） | 以只读核对/报告行/流程规范为主，无产品行为变化 |
| 需要功能实现/测试/文档，可能跨多个仓内非红线文件 | 仅补报告/规程/只读脚本或现有流程修正 |

混合提案：拆成 feature 与 ops 两条，或整条按 ops 走；**不得把 ops 包装成 feature 以获取额外预算/优先级**。

## 4. 验收与发行门

### 4.1 acceptance 必须可测（功能验收）

- 每条 adopted feature 提案必带至少 1 条非空 `acceptance_criteria`，格式沿用 `{id,check,evidence}`（`docs/quality/acceptance.md`）；缺/坏即 `pending-info`，不建单、不伪造。
- feature 验收应覆盖**用户可见功能行为**：可复测操作/输入/输出、边界、回归面、证据路径（文件/命令输出/报告行）；不接受「文档已写」「已提交」替代功能验证。若功能仅文档/规则类，须明确其可检验产物。
- 验收标准在实现单建立前随单冻结；实现中变更须走 `pending-info`/人工批示，不擅自改验收。GATE/QA/独立 verifier/CLOSE 仍按既有 `acceptanceEnforce` 语义执行，不因 feature 降低。

### 4.2 红线域与六步提案

- 若 feature 涉及 `contract`、`permission`、`security`、`production-config`、`deployment`、`budget`、`organization`、`credentials`、`cross-dept`，或修改 `packages/contract/**`、`AGENTS.md`、规则/闸门脚本、生产 yaml、预算/权限/凭据/部署面：**不进普通 feature 试点单**，按重大改动六步提案流（含独立 spike/验证与制作人过审）另行处理。
- `domain` 为 L1 既有枚举的分类结果（与 `proposal_kind` 并列、独立），**不作为 feature 授权或 L3/L4 白名单依据**；feature 不因任何 `domain` 值被放行，L4 白名单永不含 feature。红线域只可走人工专项，禁止在普通 feature 单中夹带；无匹配 `domain` 枚举时 L1 判 `pending-info`/人工，不虚填、不改枚举（需 feature 域另立 L1 契约变更）。

### 4.3 独立验收与 CLOSE

- 每张 feature 实现单必须由独立 verifier 验收（非实现者/非交付者）；验收结论具名，`pass/waived` 非交付者，证据落盘到报告/台账。
- CLOSE 需独立验收通过且既有闸门满足；制作人对争议/否决保留一票否决；不得由实现方或策划方代签验收。
- `return`/`need-evidence` 如实分类上报；返工次数照实计入指标，不通过跳断言/补假证据收口。

### 4.4 合并/部署人工

- 代码合并、发布/部署、生产配置变更、重启/回滚生产一律人工；制作人/Lead 按既有流程审批并留痕。feature 试点不新增任何自动合并/部署能力或旁路。
- 合并前仍须通过既有 `verify:v2`、独立 verifier、合并闸/差异审查；实际部署按生产变更程序另批（含备份/健康窗/回滚点），不得因 feature 试点跳过。

### 4.5 试点本身的前置验证（无验证不过审）

- 本方案须经独立评审/制作人书面批准；正式开跑前做一次 dry-run（在 fake/staging 或只读演练环境，证据落盘到指定目录/报告，指定验收人，不用口头演练代替）：
  - backlog 至少 3 项有效条目（`open`、字段齐、目标具体、`backlog_id` 人工核验通过）；
  - 选取 1 条 backlog 走完 PLN → L0 → L1（显式 `proposal_kind=feature` 与合法 `domain`）→ L2 人工立项确认演练（验证**不触发 consumer 建单/无 `新单` 产生**）；验证 L1 能拒绝缺 `proposal_kind`/缺 `domain`/非法 `backlog_id` 的提案；
  - 验证六步提案流与独立 workspace 全功能验证 spike 的入口、证据与制作人过审记录；验证未过审时不能产生实现单；
  - 过审后验证既有实现单→DISPATCH→GATE/QA→独立验收路径正常，feature 不进 L3/L4；
  - 验证停止/回滚操作（停 feature 产出与审批）不影响 L2/L3/L4 ops。
- PLN 每周读取 backlog 并产出 feature 提案需要任务书/提示词或人工指令支持；若需改提示词/任务配置，另立小变更单并经制作人批（回滚须同时停用/恢复该配置且不触碰 ops），**本方案不改 AGENTS/契约/生产**。在此之前可由 Lead 每周人工附 backlog 指令做受控试跑。

## 5. 排期与试点节奏

| 时间（待批） | 动作 | 出口/证据 |
|---|---|---|
| 启动前（L4 on 获批后） | 制作人提供 3–5 项 feature backlog；Lead 定格式/映射；确认 L1 `proposal_kind`/`domain` 与 L2 人工立项通道；完成 dry-run | backlog 文件、映射表、dry-run 记录、独立评审意见 |
| 阶段 A 启动：不早于 L4 on；按路线图 2027-03 起（待批） | PLN 每周 1 条 feature 提案；L1 人工评审；L2 人工立项确认（不建单）；六步 + 独立 spike；制作人过审后立实现单 → 既有派发 → GATE/QA → 独立验收；合并/部署人工 | 提案/triage/立项/六步/spike/过审/实现单/验收/CLOSE/合并记录；每单证据 |
| 第 4 周 | 中期评估（4 周滚动指标）：是否继续、调整频率/backlog、暂停 | 4 周评估报告（Lead，独立复核） |
| 第 8 周 | 复评：是否具备申请 feature auto-create canary 的条件（仍需 L4 on 稳定 ≥2 周） | 8 周报告＋是否提交另批申请 |
| 阶段 B（另批） | 不早于 L4 on 稳定 ≥2 周且阶段 A 达标；另立程序修订/实现单/独立复验/制作人书面批 | 批准记录与复验报告 |

- **与 L4/路线图的关系**：按 `自由化-路线图-2026-12-24.md`，**feature 试点在 L4 on 后，2027-03 起（待批）**；L4 on 最早 2027-03，L4 canary 通过只是 L4 on 的前置。阶段 A 默认不早于 L4 on；**若确有提前并行需求，须单列为「申请修订路线图/关口顺序」的制作人书面拍板项**，未获书面批准前不得开跑。
- 频率可调但只降不升：默认 1 条/周；制作人批 1–2 条/周仍受人工日/周帽约束；L2 feature 立项 ≤1/日、≤3/周（人工约束，Lead 记录核对）。

### 4 周评估指标（试点）

| 指标 | 口径 | 目标/停止线 |
|---|---|---|
| feature 提案数 | 当周 PLN 产出且 L0 可解析条数 | 默认每周 1；0 条查 backlog/输入 |
| adopt 率 | adopt ÷ triaged | 观察值；连续 2 周 0 adopt→暂停复盘 |
| 立项率 | L2 人工立项确认数 ÷ adopt 数 | 应=人工批准数；失败可见、不静默 |
| 六步/独立 spike 完成 | 走完六步+独立 spike 并获制作人过审数 ÷ L2 立项数 | 至少 1 条跑通；未过审不得立实现单 |
| 交付/验收 pass | 已交付且独立验收 pass 数 ÷ 已建 feature 实现单 | 4 周内至少 1 张跑通全链；用于 8 周门槛 |
| 返工率 | return/need-evidence 次数 ÷ 已建 feature 实现单 | ≤10%（超线暂停复盘） |
| 制作人否决 | 制作人否决/人工确认 | ≤20%；连续 2 条否决→暂停 |
| 成本 | feature 提案/实现增量工时+token/费用 | 制作人拍板给出基线与月帽；超帽停新增 |
| 事故 | 重复建单/越权/绕过验收/绕六步/自动合并部署/红线改动 | **0**；任一即停并上报 |

## 6. 指标、停止条件与回滚

### 6.1 日常观测（只读复算，周报）

- 上述 4 周指标 + feature backlog 消耗速度（open 数）、每条 backlog 项从提案到 CLOSE 的周期、feature 单 vs ops 单占比（防 feature 被 ops 淹没或反之）、独立验收 pass/return 明细。
- 数据源：既有 triage/建单/验收/台账/报告；只读汇总，不改台账/平台；不含密钥/宿主路径。周报由 Lead 记录并从既有台账只读复算（人工约束的 feature 日/周帽在此核验）。

### 6.2 暂停/停止条件（任一触发）

- **输入枯竭**：backlog 无 `open` 项 → 当周停产 feature；连续 2 周无有效 open 项 → 暂停试点，待制作人补 backlog。
- **提案质量低**：连续 2 周 feature 提案全部 `pending-info/reject`；或连续 2 周无提案可 adopt；或制作人连续否决 2 条 → 暂停 2 周复盘，不放宽标准。
- **交付质量**：返工率 >10%（滚动 4 周）；或连续 2 张 feature 实现单独立验收 return/need-evidence 且非个别实现问题 → 暂停，重新校准 acceptance/backlog。
- **事故红线**：发生重复建单、越权改动契约/AGENTS/安全/生产配置/预算/权限/凭据/部署、伪造证据、绕过 L2 人工或独立验收、**六步/独立 spike/制作人过审前建 feature `新单` 或跳过六步**、任何自动 feature 建单/自动放行/自动合并部署 → **立即停试点**并上报制作人；已建单交人工处置。
- **成本**：超批准月成本帽 → 停新增 feature 提案/立项，直至制作人调整。
- **外部关口**：L2/L3/L4 任一发生事故或程序修订导致试点前提变化 → 暂停 feature 试点，优先保 ops 主线。

### 6.3 回滚（只停 feature 试点）

- 回滚动作：制作人/Lead 宣布停止；PLN 停止从 backlog 产 feature 提案；Lead 停止新的 feature 立项确认与过审排期；保留 backlog 与映射供审计。**不删除数据、不改写历史、不改代码/配置/契约**。
- 在途 feature 单不杀 worker、不强行关单：按既有流程正常收口，或由制作人/Lead 决定归档/人工接管；回滚不改既有事件与报告。
- 不影响 L2/L3/L4 ops 各自的开关、在途单、索引与监控；恢复需制作人重新拍板（初始 backlog 仍有效前提下）。

## 7. 待制作人拍板（≤6 条）

1. **是否开启 feature 试点**（阶段 A 仅人工 + 六步/独立 spike）：是否同意按路线图在 **L4 on 后、2027-03 起（待批）** 启动（不早于 L4 on）？若要求提前并行，是否另行书面批准修订路线图/关口顺序？
2. **初始 feature backlog**：请提供 3–5 项具体产品/能力目标（按 §2.2 字段：title/goal/beneficiary/outcome_metric/acceptance_hint/priority/risk/source）；并确认由谁维护/更新、`backlog_id` 映射责任人。
3. **频率与帽**：默认 PLN 每周 1 条 feature 提案（可选 1–2 条/周）；L2 feature 立项 ≤1/日、≤3/周为**人工约束**（无代码执行）是否同意？
4. **feature 范围与红线**：是否确认默认仅 `P2`、P1 逐条书面批准；P0/high/红线域不进普通试点、只走六步/专项；feature 合并/部署始终人工？是否确认 `domain` 仅按既有 L1 枚举分类、不设 feature 专用域、也不作为放行依据？
5. **feature auto-create 未来门槛与 L2 字段**：是否同意 §3.4 另批门槛（程序修订 + L4 on 稳定 ≥2 周 + 试点 ≥8 周达标 + 独立复验 + 制作人书面批）；当前是否明确**不**允许任何 feature 自动建单/自动放行？是否确认本试点**不**要求 L2 票据面显式携带 `proposal_kind/backlog_id`（若需要，另立 L2 小变更批）？
6. **提示词/任务配置支持**：是否批准为 PLN 增加读取 feature backlog 的受控配置变更（另立小单，含停用/恢复回滚），或在变更前采用 Lead 每周人工指令试跑？

## 8. 与程序一致性

- L3 仍仅 `P2-low ops`（白名单域+显式 `proposal_kind=ops`）；L4 仍仅低风险 `ops` 白名单；**feature 不在 L3/L4 白名单**；本方案不修改 L3/L4 现有过滤/交叉闸/停闸/回滚语义。
- **feature 既有口径不变**：严格沿 `proposal-review.md` §2.4 与 `proposal-import-l4.md` §8.1/§10 的「L2 人工确认 → 六步提案流（含独立 spike）→ 制作人过审 → 实现单 → 独立 verifier → 人工合并/部署」；本方案不是轻量 feature 豁免流，不修改任何既有 feature 程序口径。
- 任何 feature 自动建单/自动实现扩展均属程序变更：须另立提案/实现单、独立复验、制作人书面批准，并先改文档再改代码（顺序铁律：抽象→文档→过审→代码→测试→合并→发布）。
- 不擅自改契约/AGENTS/规则/闸门/生产配置/预算/权限/组织；不绕过 wkey/平台网关；不新增 schema/事件词/表；feature 提案沿用 L0/L1 既有字段与 `proposal_kind=feature`（已有字段）；`backlog_id` 仅正文/映射记录，L1 不校验。
- 不把评审结论当验收结论；不因 feature 试点降低四要件、QA、独立 verifier、独立验收与人工合并/部署。
- **排期与 `自由化-路线图-2026-12-24.md` 对齐**：feature 试点在 **L4 on 后，2027-03 起（待批）**，不早于 L4 on；阶段 B 不早于 L4 on 稳定 ≥2 周。若制作人另批提前并行，须同时书面批准修订路线图/关口顺序，不以「并存」表述默认提前。

## 9. 修订记录

> 依据 `docs/quality/feature-proposal-pilot.review.md` B1–B4 修订；本文件仍为待拍板设计稿，未改代码/生产，未 commit/push。

- **B1（六步口径冲突）**：明确采用「L2 人工确认 + 六步/独立 spike → 实现」，不是 L2 建单即自动派发；L2 人工确认仅立项、不触发 consumer 建 `新单`，不新增 hold 闸/代码；六步+独立 spike+制作人过审后才立实现单，之后既有 DISPATCH 属正常派发。删除「不改既有口径却直接送既有 DISPATCH」的表述（§0、§1.2、§1.3、§3.2、§4.2、§4.5、§6、§7、§8）。
- **B2（L2 现状字段/帽）**：修正现状为 `validation.ts`/`consumer.ts` 不携带 `proposal_kind`/`backlog_id`、描述无此二项、不按 kind 过滤；feature ≤1/日 ≤3/周仅人工约束、无代码执行；要求票据面显式写 kind/backlog 或按 kind 过滤须另立实现单并经制作人批（§2.3、§3.2、§7）。
- **B3（排期/门槛冲突）**：统一到路线图「feature 试点在 L4 on 后、2027-03 起（待批）」；删去无依据的 2027-01/2027-02/2027-04 排期；统一阶段 B 门槛为「L4 on 稳定 ≥2 周」，区分 L4 canary 通过只是 L4 on 前置；提前并行须单列「申请修订路线图/关口顺序」书面批（§3.4、§5、§7、§8）。
- **B4（domain/backlog_id 校验口径）**：`domain` 为 ops 冻结枚举、无 feature 专用域，仅分类记录、不作授权/白名单依据；无匹配域判 `pending-info`/人工、不虚填、不改枚举；`backlog_id` 非 L0/L1 字段、L1 不校验，改为人工/映射核验（存在、`status=open`、未重复建单），机器校验需另立小变更（§2.2、§2.3、§3.1、§3.4、§4.2、§7、§8）。
