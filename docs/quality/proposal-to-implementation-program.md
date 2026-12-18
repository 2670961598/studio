# 提案→实现闭环分阶段启用程序（L0–L4，task-219）

> 依据：制作人 2026-12-18 令「也不追求立刻生效吧，但是这部分要慢慢启用，后续开展起来，这是我们自由化很重要的一环」。
> 定位：把 `pln-daily-review` / `int-frontier-patrol` 的提案经「机读→独立评审→人工确认→自动建单→低风险自动实现」逐级接通；每级独立开关、独立验收、独立回滚，默认 fail-closed。
> 本文是**程序规则唯一源**；与既有提案流/验收口径冲突时以 docs/20-§十三、docs/quality/acceptance.md 为准，本文只叠加不替换。
> 只读事实源；不新增表/schema/契约/事件词（若需新增另走提案批）。

## 0. 结论先行

当前断点是「策划在产、提案不入账、审批通道停摆、建单/实现链未接」（见 `提案闭环基线-2026-12-18.md`）。
建议按 **L0 机读 → L1 评审 observe → L2 人工确认建单 → L3 自动建单（默关→小流量→开）→ L4 低风险自动实现** 分五级推进；
每级只增加一个动作面，**L1 前不建单、L3 前不自动建单、任何阶段不自动合并/部署**；制作人保留开关、封顶、一票否决与随时降级权。

## 1. 总体不变量（所有阶段共同遵守）

1. **单一写入者**：PLN/INT 只产提案文本；评审岗只写 triage 文件；daemon 是公司目录/平台/台账唯一写入者。建单只走现有平台网关/wkey（`wireGatedPlatform`/dsh 同路），不直连平台、不绕 wkey、不改契约/AGENTS/组织/预算。
2. **验收口径前置**：每条提案必须有可测 `acceptance_criteria`（`check`+`evidence`，对齐 `提案-单子验收口径标准化-2026-11-16.md:31-48`、`docs/quality/acceptance.md:9-25`）；缺失即 `pending-info`，不建单、不静默丢弃。
3. **四要件/QA/verify 不变**：建出的单仍走 DISPATCH→GATE_PASS（四要件 exit=0）→QA_PASS→CLOSE；不降低 `verify:v2`/独立 verifier/验收闸（`acceptanceEnforce` 语义、`docs/quality/acceptance.md:28-49`）。
4. **独立评审与独立验收**：评审方不得是提案方或实现方；验收 `pass/waived` 须具名且非交付者（`docs/quality/acceptance.md:44-49`）；verifier 独立于实现。
5. **默认关**：L0 只读、L1 observe；建单/自动实现默认 `false`。任何未知状态=不动作（fail-closed）。
6. **幂等**：同一提案键跨运行/跨报告只评一次、只建一次；失败不写索引、可重试不重复（见 §4）。
7. **不杀活 worker、不动在途单**：开关关闭/回滚只停新入口与新自动动作，在途单按其正常流程收口或人工处理。

## 2. 五阶段定义（入口/出口/角色/开关）

### L0 · 结构化提案机读段（只读）

- **做什么**：PLN/INT 报告同级新增 `proposals.jsonl`（append-only）或 plan.md 固定 fenced JSON；每条含
  `proposal_id`（全局唯一，建议 `PROP-YYYYMMDD-<来源>-<序号>`）、`source_role`、`title`、`background`、`expected`、
  `acceptance_criteria[]`、`priority(P0|P1|P2|P3)`、`risk_level(low|medium|high)`、`source_report`、`dedupe_key?`。
  只读提取器（扩展 `scripts/ops/proposal-pool.mjs`，保持只读/原子写/指纹判重/不触碰平台与台账）把提案汇入候选池或 JSON。
- **入口**：提案流已批（docs/20-§十三）；字段规范与去重键冻结；样例回放通过。
- **出口**：连续 7 日 ≥95% 当日提案可解析（含缺字段伪提案被正确标 `pending-info`）；重复运行同输入输出一致；零平台/台账写入；旧 `P-n` 格式兼容或显式降级。
- **角色**：PLN/INT 提；Lead 验收只读解析器；ENG 不改提案方权限。
- **开关**：`proposalProgram.l0=true`（默认开可只读跑，失败不影响主循环）。
- **状态**：`raw` → `collected` / `parse-error`（留痕，不丢弃）。

### L1 · 独立评审闸 observe（只读）

- **做什么**：评审岗（PR/RV-1，独立于 PLN/INT/ENG 实现）每日批量读取 L0 机读段，输出
  `triage-<date>.json|md`：三档 `adopt`（P0–P2）/`pending-info`/`reject` + 6 项评分卡（每项 0–2+一句理由：
  ①使命/战役一致性 ②可验收性 ③收益 vs 成本 ④重复度 ⑤依赖/前置 ⑥契约/权限/安全）+ 验收标准补全建议 + 去重键。
  只读平台/台账；不建单、不改单、不关单、不派单；同输入同结论（可复现脚本，非黑盒）。
- **入口**：L0 出口达成；评审岗名册/只读权限就位；triage 模板冻结（`提案-策划产出评审闸-2026-11-16.md:29-39`）。
- **出口**：observe ≥7 个自然日；统计误拒/漏审/重复/成本；抽检人工复核一致率 ≥90%；`pending-info` 有退回补料闭环；零自动建单；制作人书面确认进入 L2。
- **角色**：PR-1 评审；Lead 汇总；制作人对争议/P0 有一票否决；ENG 仅在被咨询时只读会签。
- **开关**：`proposalProgram.l1=observe`（默认关闭，开=只出 triage）；`proposalAutoCreate=false` 强制。
- **状态**：`collected` → `triaged(adopt|pending-info|reject)`；`pending-info` 同键续评，`reject` 登记去重键防重复。

### L2 · 人工确认建单（Lead/制作人批）

- **做什么**：仅在 L1 `triage=adopt` 且人工批准后，由 daemon 经平台网关建 1 张单：
  标题带提案 ID/原文标题；描述内嵌 `proposal_id`、来源报告链接、三档结论与 `acceptance_criteria` 固定 JSON 块；
  初始态=`新单`（不自动 approve/assign/派发；若用平台 `proposal` 类型流则落 `待批` 不进派发，`workflows`/typeflow 既有声明不擅改）。
  建单前显示 dry-run 清单；可逐条勾选/改标题/退 `pending-info`。建单后回写候选池状态与 `daemon_kv` 索引。
- **入口**：L1 出口达成（≥7 日 observe + 制作人确认）；建单 dry-run 与幂等键验证通过；网关路径复验。
- **出口**：累计人工确认建单 ≥10 张（或 2 周）；零重复建单；缺验收标准 0 建单；建出的单可被现有候选/审批/派发流程正常消费；抽检 100% 提案 ID 可回溯到来源报告与 triage。
- **角色**：Lead/制作人批（P0/高风险升级制作人）；daemon 建单；PR-1 只读反馈；ENG 不代批。
- **开关**：`proposalProgram.l2=true`、`proposalAutoCreate=false`；P0/P1 日上限硬编码/配置（见 §5）。
- **状态**：`triaged(adopt)` → `approved` → `ticket-created`；`rejected` 留档。

### L3 · 自动建单（默认关 → 小流量 → 开）

- **做什么**：对 L1 `adopt` + 满足白名单（默认仅 P2、`risk_level=low`、无跨部门/契约/权限/安全面）的提案自动走 L2 同一条网关路径建单；
  P0/P1 与高风险提案永不自动建单（只能 L2 人工确认）；建单初始态同上（不自动 approve/assign）。
- **入口**：L2 出口达成；连续 2 周人工建单零事故；幂等/去重/二次校验/失败重试验证通过；制作人明确批准开启。
- **出口**：三档渐进——**默认关**（0 建单）→**小流量**（每日 ≤1 张 or 仅 P2-low，观察 ≥7 天）→**开**（≤3 张/日，仍受 P0/P1 禁自动与全局日帽约束）。
  观察期内重复建单 0、垃圾单 0（被否决/退回率 ≤10%）、triage→建单延迟可观测；达标后制作人确认才可扩大。
- **角色**：PR-1 评；daemon 自动建单；Lead 值守抽检；制作人可随时关回 L2；ENG 不参与评审。
- **开关**：`proposalAutoCreate=false|canary|on`（默认 false）+ `proposalProgram.killSwitch`；canary 只放行 `P2+low` 且每日 ≤1。
- **状态**：`triaged(adopt)` → `auto-approved` → `ticket-created`；任何字段/权限/开关不满足 → 停在 L2 待人工确认。

### L4 · 低风险自动实现（默认关）

- **做什么**：仅对 L3 已建且**只读/低风险白名单**单（如仅改文档/测试/只读观测脚本；不含 `packages/contract`、AGENTS、AGENTS 相关规则、生产 yaml、预算/权限/凭据/部署面）
  自动把单推进为 devtask（DISPATCH）并进入常规 GATE/QA/独立 verifier；**不自动合并、不自动部署、不自动改契约/预算/组织**。
- **入口**：L3「开」稳定 ≥4 周，重复建单 0、事故 0、返工率 ≤10%、制作人书面批准；白名单与自动回流/停止开关演练通过。
- **出口**：小流量（每日 ≤1 低风险单）≥2 周：四要件全绿、独立 verifier PASS、无越权改动、无自动合并/部署；制作人确认后维持或扩大，不达标即降回 L3。
- **角色**：ENG 实现；独立 verifier 验收；QA/Lead 抽检；制作人保留否决/停闸；PR-1 与实现方隔离。
- **开关**：`proposalAutoImplement=false|canary|on`（默认 false）；白名单外一律不自动实现。
- **状态**：`ticket-created` → `dispatched`（devtask）→ `gate-passed` → `qa-passed` → `closed`（或 `returned`/`blocked`）。

## 3. 状态机（提案 ID 全程可追溯）

`raw`（报告/plan.md）→ `collected`（L0 机读）→ `triaged(adopt|pending-info|reject)`（L1）
→ `approved|rejected`（L2 人工 / L3 自动仅 P2-low）→ `ticket-created`（issue id + 提案 id 入票据）
→ `dispatched`（devtask/任务书携提案 id）→ `gate-passed`（四要件）→ `qa-passed`（QA/独立 verifier）
→ `closed`。旁路终态：`parse-error`、`superseded`（被新提案取代）、`killed`（kill switch 停止自动动作，未建单终止、已建单留人工处置）。
- 每次迁移写既有事件/报告或 `daemon_kv`（不新增 schema/事件词；如需新事件词另批）。
- **回流**：`return`/`need-evidence` 回 `dispatched` 或人工；`reject` 不回 raw，登记键防重复。
- **P0/P1 caps**：P0/P1 不自动建单/不自动实现；人工建单每日 P0≤1、P1≤2（可调小，默认值写入配置）；全局自动建单 ≤3/日、自动实现 ≤1/日；超限仅排队/告警不自动绕过。

## 4. 幂等与去重

- **去重键**：`key = sha256(company | source_report_normalized | proposal_id | normalized_title)`（上游可给 `dedupe_key`，实现仍需归一空白/大小写/标点）；同一 `proposal_id` 跨报告重申视为同一条，沿用原键。
- **持久化**：`daemon_kv`：`proposal.seen.<key>` → `{state, issue_id?, triage_ref, decided_at, actor}`；`proposal.<proposal_id>` 映射；triage 报告记录键；候选池保留指纹（`docs/quality/proposal-pool.md:60-75`）。
- **幂等动作**：评审同键只评一次（同输入可重放、输出不重复）；`reject`/`pending-info` 也登记键；建单前查 `daemon_kv` + 票据描述中的 `proposal_id` 二次校验；网关建单成功后才写索引；崩溃重放靠「建单幂等键/提案 ID 查重」兜底，半成功不写索引、下次重试。
- **票据与任务书**：issue 描述固定块含 `proposal_id`/`dedupe_key`/`source_report`/`acceptance_criteria`；派发任务书与 REPORT 摘要带同一 `proposal_id`，实现「提案→triaged→ticket→devtask→GATE/QA→CLOSE」全链可反查。
- **防重复建单**：L2/L3 建单入口同一函数；人工与自动互斥锁/幂等键；已有 issue 同键命中即返回既有 id（不新建）。

## 5. 开关、kill switch 与配置

| 键 | 取值 | 默认 | 作用 |
|---|---|---|---|
| `proposalProgram.enabled` | bool | `false` | 总闸；false 时 L0 只读可关、其余全停 |
| `proposalProgram.l0` | bool | `true`（只读） | 机读提取 |
| `proposalProgram.l1` | `off|observe` | `off` | 独立评审闸 |
| `proposalProgram.l2` | bool | `false` | 人工确认建单 |
| `proposalAutoCreate` | `false|canary|on` | `false` | L3 自动建单；`canary`=仅 P2-low、≤1/日 |
| `proposalAutoImplement` | `false|canary|on` | `false` | L4 低风险自动实现；`canary`=白名单、≤1/日 |
| `proposalProgram.killSwitch` | bool / daemon_kv `proposal.kill=1` | `false` | 立即停新评审/新建单/新自动实现；在途单不杀 |
| `proposalProgram.p0DailyCap` / `p1DailyCap` / `autoCreateDailyCap` / `autoImplementDailyCap` | int | 1/2/3/1 | 封顶，超限告警不绕过 |

- **kill switch 行为**：不停 daemon、不杀 worker、不动在途单；只把新入口置 `killed`/等待人工；建单请求在网关前 fail-closed；已建单由现有人工/常规流程处置；留痕 `proposal.kill` 时间/操作者/原因。
- **L1/L2 接线**：L1 只读评审脚本用 `--kill-switch`/`PROPOSAL_KILL=1` 热停（不读 `daemon_kv`）；`daemon_kv proposal.kill=1` 由 L2 daemon 消费后才生效。
- 配置只落公司配置/`daemon_kv`（非代码/非契约），变更留痕；无凭据/本机路径入仓。

## 6. 回滚

- **按级回退**：L4→L3（关 `proposalAutoImplement`）；L3→L2（`proposalAutoCreate=false`）；L2→L1（关 `proposalProgram.l2`）；L1→L0（`l1=off`）；总闸 `enabled=false`。每级均可热改配置或 daemon_kv，**无需改代码/不删数据**。
- **已建单/在途单**：不自动删除/关闭；保留提案 ID 与键；人工决定继续/归档；回滚不改写既有事件与报告。
- **失败回退**：网关失败=不建单不写索引；指标越线（重复/垃圾单/事故/否决率超阈）=自动降一级并告警，等待制作人复核。
- **部署回退**：L0–L3 若为独立脚本/只读扩展，可停跑/回旧版本；不触事实源；不重启生产 daemon（需重启的变更另立单并走制作人批）。

## 7. 指标（每日/每周观测，越线即降级）

| 指标 | 定义/公式 | 用途（目标） |
|---|---|---|
| 提案数 | 当日 L0 `collected` 条数（按来源/优先级分列） | 供给量；异常为 0 告警 |
| adopt 率 | `adopt / triaged` | 评审闸有效性；观察基线± |
| 转单率 | `ticket-created / adopt(批准)` | L2/L3 执行率；应≈1（失败需可见） |
| 交付周期 | `closed_at - proposal_collected_at` 中位/P90（分提案/建单/开发段） | 摩擦点定位 |
| 返工率 | `return/need-evidence 次数 / 已建单数` | 验收标准质量；目标 ≤10% |
| 事故数 | 重复建单、越权、错误关单、越界改动等（按性质计数） | 硬门槛=0（重复/越权） |
| 成本 | 评审/建单/实现增量工时+token/费用（分阶段） | 对比收益；设日/月帽 |
| 制作人否决率 | `producer_rejected / 人工确认`（及自动建单被叫停率） | 校准评审闸；超线降级 |
| 新单消费率 | 新建提案单中进入 DISPATCH 且完成的比例（7/14 日） | 防「建单即积压」；低于基线即停 L3 |
| 闭环占比 | 已 CLOSE 的提案单 / 已建单 | 自由化核心读数；按阶段跟踪 |

- 观测最低要求：L1 observe ≥7 日；L3 canary ≥7 日；L4 canary ≥14 日；所有数字可从台账/报告只读复算。

## 8. 不做什么（硬边界）

- 不自动合并、不自动部署、不自动重启、不自动回滚生产、不 force push/改历史。
- 不绕 wkey/平台网关，不直连平台写面，不新增建单旁路；不自动 approve/assign/关单/改单。
- 不自动改契约/AGENTS/组织/人事/预算/模型配置/生产 yaml；不自动删除/归档存量单。
- **L1 前不建单**；L3 前不自动建单；L4 仅白名单低风险；P0/P1 不自动建单/实现且设日帽。
- 不把凭据、密钥、本机绝对路径、真实个人信息写入文档/仓库/提案/票据；出站前过密钥扫描。
- 不做黑盒打分/自动替策划想点子；不把评审结论当验收结论；不降低四要件/QA/独立 verifier。

## 9. 与既有机制的相容性

- **单写者**：提案/评审文件是输入产物；建单与索引回写由 daemon 唯一写者经网关完成，与 `writer-fencing`/wkey/审计一致。
- **四要件**：建出的单仍是普通单，DISPATCH→收割四要件→QA→CLOSE 原样；程序只增加「入口搬运」。
- **验收闸**：`docs/quality/acceptance.md:9-49` 的 `acceptance_criteria` 强制/独立验收/CLOSE 前闸叠加适用；提案类走 `verification_mode=proposal`，建出的功能 devtask 必带可测标准；缺标准不建单（L2/L3 前置校验）。
- **独立 verifier**：评审独立、验收独立、verifier 不参与实现；`pass/waived` 具名非交付者（D0）不变。
- **提案流**：符合 docs/20-§十三「提案→探索→前沿对比→方案→验证→过审」；L0–L4 只承接「策划提案」这一入口，框架本体重大改动仍按六步走。
- **平台类型流**：既有 `proposal` 类型流（待批=部长收件箱，`apps/daemon/test/engine/typeflows/proposal-typeflow.test.ts:1-15` 声明）可复用；建单不得自动 approve/派发，避免绕过人工/验收。
- **现有资产**：`scripts/ops/proposal-pool.mjs` 只读提取/指纹可扩展为 L0；task-37 评审闸（task-49 过期归档）须先 rebase+独立复验再作为 L1 基座（见基线 §四）。

## 10. 交付节奏（建议，待制作人拍板）

- 第 1 步（现在）：只读 dry-run（本基线报告）+ 制作人拍板 → L0 实现单（1–2 张）→ L0 上线。
- 第 2 步：L1 评审岗 observe 7 天 → 复盘指标 → 批 L2。
- 第 3 步：L2 人工确认建单 ≥2 周 → 批 L3 canary → on。
- 第 4 步：L3 稳定 ≥4 周 → 批 L4 canary → on；每步都保留 kill switch 与降级路径。

## 11. 需制作人拍板点（≤5 条）

1. **节奏**：是否按「L0 立即只读 → L1 observe 7 天 → L2 人工 2 周 → L3 canary → L4 canary」推进？是否接受每步单独确认才升一级？
2. **开关与默认值**：是否同意默认 `proposalProgram.enabled=false`、`proposalAutoCreate=false`、`proposalAutoImplement=false`，只有书面批准才开；kill switch 走 `daemon_kv proposal.kill=1`（热生效、不重启 daemon）？
3. **权限边界**：评审岗 PR-1 只读 triage、Lead/制作人批 L2、daemon 经 wkey 建单、ENG 仅实现、独立 verifier 验收；P0/P1 永不自动建单/实现，是否认可？
4. **封顶与预算**：人工 P0≤1/日、P1≤2/日；自动建单 ≤3/日（canary ≤1/日）、自动实现 ≤1/日；评审/实现月成本帽是否按当前预算另定？
5. **豁免/高风险清单**：是否确认 L4 白名单仅文档/测试/只读观测，明确排除契约/AGENTS/生产 yaml/预算/权限/凭据/部署；以及制作人一票否决/随时降级为硬规则？

## 12. 制作人批复（2026-12-19）

制作人令：「直接全部按照你推荐的即可」——§11 五条拍板点**全部按推荐默认执行**：

1. **节奏**：L0 立即只读 → L1 observe 7 天 → L2 人工确认 ≥2 周 → L3 canary → L4 canary；每级单独确认后才升一级。
2. **开关与默认值**：`proposalProgram.enabled=false`、`proposalAutoCreate=false`、`proposalAutoImplement=false`；kill switch 走 `daemon_kv proposal.kill=1`（热生效、不重启）。
3. **权限边界**：独立评审岗 PR-1 只读 triage；Lead/制作人批 L2；daemon 经 wkey 建单；ENG 仅实现；独立 verifier 验收；P0/P1 永不自动建单/实现。
4. **封顶与预算**：人工 P0≤1/日、P1≤2/日；自动建单 ≤3/日（canary ≤1/日）；自动实现 ≤1/日；月成本帽另按当前预算定。
5. **L4 白名单**：仅文档/测试/只读观测；排除契约/AGENTS/生产 yaml/预算/权限/凭据/部署；制作人一票否决/随时降级为硬规则。

> 生效方式：L0 先立实现单（只读、最小）；L1 评审闸须先 rebase+独立复验+observe 才可升；未过审不实现。
