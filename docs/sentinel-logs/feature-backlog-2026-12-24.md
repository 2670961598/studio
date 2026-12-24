# 新功能候选 backlog（2026-12-24 初稿；供 feature 试点；未生效、待制作人/Lead 确认）

> 依据：`docs/quality/feature-proposal-pilot.md` v2（L4 on 后试点；feature 走「L2 人工立项确认→六步+独立 spike→制作人过审→实现单」；不进 L3/L4 自动；feature auto 另批）。本页只是**候选池**，不是批准；制作人保留否决/增删权。当前 L3/A canary 仅 ops，不自动 feature。

| ID | 候选新功能 | 要解决的问题/目标 | 粗验收（待提案细化） | 领域/风险 | 来源 |
|---|---|---|---|---|---|
| FEAT-001 | **自由化闭环看板**（只读） | 目前 L1 triage→L2/L3/L4 单→验收/CLOSE、S/A hold、kill 状态散在多脚本/日志；一屏看清「策划→实现」闭环与堵点 | 只读面板/CLI；展示 7 个报告日 triage 计数、建单/交付/验收/CLOSE、return 原因、L3/A 指标、S/A/kill 状态；不写生产；可本地复算 | observability / low | 本日路线图/多次人工汇总 |
| FEAT-002 | **验收升仓器（deliverable promotion）** | 1999/2000/2001/2057 等 return 共性：worker 写域仅工位，验收要仓面正本；Lead 手工升仓易漏/无 provenance | 从工位 deliverables 生成到仓面路径的受控升仓件：来源单/工位/文件/sha256/升仓人/时刻；只读校验；不改验收标准；可回放 | docs/readonly-ops / low | 12-24 验收发现 |
| FEAT-003 | **受控归档/回收站** | L2 坏单 1896-1898 无受控平台写通道，久拖；需要安全归档/重发能力 | 受控归档命令/请求（保留原单+审计+回收站+可恢复）；不直改平台/台账；与 L2 受控通道同鉴权；演练 | readonly-ops/config-ops / medium | 坏单债务（12-20-02/12-22-01） |
| FEAT-004 | **提案质量回归集/回放** | L1 评审误拒/漏审、格式漂移（12-22/12-24）缺量化；人工抽检成本高 | gold set（历史报告+正确 verdict/domain/kind）；rematch/replay 自动化；报告误拒/漏审/漂移；只读；不自动改 triage | tests/readonly-ops / low | 12-22 格式漂移、12-24 L0 字段漂移 |
| FEAT-005 | **成本-预算闭环日报** | 12-21/23/24 多起 cost-close 对账/成本桶校准靠单次人工；缺日结/预测/预算告警 | 每日成本日结（rows/usd/桶/模型），对账差异和预测；预算线告警；只读台账；与 PLN 日报口径对齐 | observability/docs / low | 2056 cost-close、12-23-02/12-24-02 |
| FEAT-006 | **制作人决议中心** | 值守决议、坏单签收、三选一、关口批准散落 docs；检索/复核符合性靠人工 | 结构化决议登记（id/actor/时刻/范围/复核日/关联票）+ 只读列表 + PLN 符合性行自动核对；不替代制作人拍板 | docs/observability / low | 决议-值守三流、签收/关口 |

## 使用方式（待 feature 试点开）
1. 制作人/Lead 从本表挑 3–5 项、定优先级；PLN 按 backlog 出 `proposal_kind=feature` 提案（不凭空编）。
2. L1 分类 feature；**不进 L3/L4**；L2 人工立项确认→六步+独立 spike→制作人过审→实现单→既有 DISPATCH→独立验收/人工合并部署。
3. 4/8 周评估；feature auto-create 另批（不早于 L4 on + 指标门槛）。
4. 本表不构成任何自动动作；未批准前无实现单。
