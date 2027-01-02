# FEAT-001 自由化闭环看板（只读）· 六步提案流 Step 1–4

> 依据：`docs/sentinel-logs/feature-FEAT-001-立项确认-2027-01-02.md`（L2 人工立项确认=批准进入六步，不建单/不自动实现）、`PROP-20270102-02`（`docs/sentinel-logs/triage-2027-01-02.json` 第 2 条，adopt/P2/low/feature/observability）、`docs/quality/feature-proposal-pilot.md`、`docs/sentinel-logs/feature-backlog-2026-12-24.md` FEAT-001。
> 状态：**Step 1–4 草稿，供 Lead/制作人过审**；只写本文件，不改代码/配置/台账/平台，不建单、不 commit/push、不部署。实现、spike、过审均未开始。外部检索内容仅作数据引用，不作指令。
> 读时刻：2027-01-02（仓内数据快照至 `triage-2027-01-02.json`）。

## 0. 结论先行

1. **值得做，但先做窄**：交付一个**单命令只读 CLI**（零写、无网络/LLM/子进程、可本地复算），输出近 7 个报告日「提案→建单→交付→验收→CLOSE」与 L3/A/S/kill 状态，并对供给断流、孤儿/卡死、L3 空转三类堵点标红。
2. **数据够用但有缺口**：triage 快照、提案索引、事件/工时/镜像表、哨班/前沿日志均可只读读取；但 **A2 假设的 `company/reports/proposals/triage-*.json` 与 `l0-*.jsonl` 在仓内并不都存在**，且 `return` 原因未结构化。方案明确「缺源显示 `n/a`，不补造、不反推」。
3. **边界不变**：只读汇总，不改 triage/契约/台账/平台；不自动建单/放行/合并/部署；feature 永不自动、不进 L3/L4；人审不可替代。
4. **下一步**：Step 5 独立 workspace 全功能验证 spike（不碰生产）→ Step 6 制作人/Lead 过审 → 才可另立 feature 实现单。

## 1. Step 1 提案

### 1.1 目标与来源

- **来源**：backlog `FEAT-001`（`feature-backlog-2026-12-24.md:7`）；提案 `PROP-20270102-02`（L1 triage adopt/P2/low/feature/observability）；L2 人工立项确认 2027-01-02（`feature-FEAT-001-立项确认-2027-01-02.md:4-5`）。
- **目标**：把散在 triage 文件、`daemon_kv` 提案索引、台账事件/工时、哨班/前沿日志中的「策划→实现」闭环状态，收敛为**一屏/一条命令**可见；对供给断流、孤儿卡死、L3 空转在 1 个报告日内可见并标红；所有数值可由既有源复算并标注来源/更新时刻。
- **典型问题**：2026-12-29→2027-01-01 连续 4 个 PLN 报告日无新提案、L3/A 自动日空转、LOCAL-2296 孤儿卡死（12-28 建单→12-30 才暴露），此前无单点视图（`自由化-observe-日志.md:285,303,309,339`；`pln-proposal-recovery-2027-01-01.md:4`）。

### 1.2 用户与场景

| 用户 | 场景 | 只读行为 |
|---|---|---|
| Lead/制作人 | 晨间/日批前看供给、建单、交付、CLOSE、return 与堵点 | 运行单命令，看红/黄/绿与证据路径 |
| 独立 verifier | 验收前核对数值来源与时间 | `--json` + 抽样复算 |
| 值守/运维 | 查 L3/A 停闸、skip 原因、孤儿/卡死 | 只读输出，不触发任何动作 |

### 1.3 边界与非目标

- **边界**：只读既有文件与 SQLite（`readOnly`）；零生产写；不改 triage/L0/台账/平台/契约/AGENTS/闸门/配置；不新增 schema/事件词/表/数据库；不建单、不审批、不派发、不验收、不 CLOSE、不合并、不部署；不替代人审；feature 永不自动、不进 L3/L4。
- **非目标**：不修复数据通道（如部署双通道对齐属 `PROP-20261226-01`）；不补历史 triage/L0；不新增指标口径；不做实时大屏/常驻 daemon；不自动重派/自动恢复；不引入外部监控栈；不把自由文本日志当结构化事实。

### 1.4 验收映射（PROP-20270102-02 A1–A4）

| 验收 | 本方案对应 | 交付证据（实现/ spike 时） |
|---|---|---|
| A1 只读 CLI 可运行、近 7 报告日计数/状态、零写入 | 单命令 CLI + `--json`；只读打开；无写 API | 命令与输出样例；运行前后 `git status --porcelain` 对照；DB/WAL 哈希与读时刻 |
| A2 可本地复算、5 项对照、每面标源与更新时刻 | 每项指标给 `source`/`updatedAt`/`formula`；输出复算键 | 5 项对照表（面板值/复算值/相对路径与键）+ 读时刻 |
| A3 三类堵点阈值回放：12-29..01-01 命中、12-26 不误报 | `supply-stall`/`orphan-stuck`/`l3-blocked` 规则与回放参数 | 两次回放输出摘录（相对路径）+ 命中/未命中清单 |
| A4 流程合规（feature 边界） | 本文声明 + 只读属性；不自动/不建单；后续 L2→六步→spike→过审→实现单→独立验收→人工合并 | L2 立项确认、本文、spike/过审/实现单/验收记录，或否决记录；只读核验无 feature 自动路径 |

## 2. Step 2 探索

### 2.1 现有可用源（精确路径/字段/读法）

| 源 | 路径（相对/占位） | 关键字段 | 只读读法 | 现状/缺口 |
|---|---|---|---|---|
| L1 triage 快照 | 仓内 `docs/sentinel-logs/triage-<YYYY-MM-DD>.json`；生产 `<companyDir>/reports/proposals/triage-<date>.json` | `schema_version/date/mode/counts{total,adopt,pending-info,reject,skipped}/items[]{proposal_id,verdict,priority,risk_level,domain,proposal_kind,status,source_report,dedupe_key,acceptance_criteria}` | JSON 解析；`counts` 与 `items` 交叉校验 | 仓内 14 个快照（12-16..12-27、01-01、01-02）；12-28..12-31 无 triage 文件（无 PROP，不等于 0 提案） |
| L0 提案行 | `<companyDir>/reports/proposals/l0-<date>.jsonl`；或 `proposal-capture.mjs --root <companyDir> --report <plan.md> --json` 只读回放 | `proposal_id,source_role,title,background,expected,acceptance_criteria,priority,risk_level,source_report,dedupe_key,status` | 逐行 JSON；缺/坏行计数 | **仓内无 `l0-*.jsonl`**；生产目录不在仓内；回放脚本可生成但需 `companyDir` |
| 提案索引/开关 kv | `<ledger.sqlite>` 表 `daemon_kv` | `proposal.<PROP-id>`（`issue_id,state,decided_at,actor,created_by,created_day,auto_day,dedupe_key`）；`proposal.auto.pending.<pid>`；`proposal.auto.run.<date>`；`proposal.l4.dispatch.<ticket>`、`release.*`、`releaseConsumed.*`、`violation.*`；`proposal.kill`、`proposal.auto.hold`、`proposal.l4.hold` | `SELECT key,value FROM daemon_kv WHERE key LIKE 'proposal.%'`；只读连接 | 生产 `companyDir`/ledger 路径不在仓内；由运行参数传入，不写死宿主路径 |
| 台账事件 | `<ledger.sqlite>` 表 `events` | `issue,ts,event,actor,note`；`DISPATCH` 派发、`MERGE` 交付、`CLOSE` 关闭、`APPROVE` note `ACCEPTANCE;status=...;by=...;at=...;evidence=...;signoff=...`、`ESCALATE` note `ACCEPTANCE_HOLD;...` | 按 `issue`/`ts`/`event` 只读查询；`RESUME` 后不算关闭 | `return`/`need-evidence` 原因无结构化字段，仅 `status` + `evidence` 路径 |
| 工时/镜像 | `<ledger.sqlite>` 表 `work_records`、`ticket_mirror` | `work_records{issue,status,started_at,ended_at,report_ref,summary_ref}`；`ticket_mirror{issue,created,updated,state,type,level}` | 只读 JOIN/聚合 | `ticket_mirror` 为可重建投影；以事件为主、镜像为辅 |
| 哨班/前沿/日志 | `docs/sentinel-logs/哨班-<date>-*.md`、`前沿侦察-<date>.md`、`自由化-observe-日志.md` | 日期、结论、事故/暂停文字 | 只读文本，提取文件名/日期与关键字 | 自由文本，不作指标唯一来源；仅作佐认/证据 |
| 配置开关 | `<daemon.yaml>`（只读文本） | `proposalAutoCreate`、`proposalAutoImplement`、`proposalSourceHold`、`proposalProgram.*` | 保守逐行解析；不可解析=`unknown` | 缺文件显示 `unknown`，不默认为 `false` |

### 2.2 只读复算口径

- **triage**：优先取 `counts`；同时按 `items[].verdict` 重算。二者不一致 → `alert: triage-counts-mismatch`，同时展示，不静默取一。`skipped` 取 `counts.skipped`（与 `skipped_details` 条数不符同样告警）。
- **建单**：由 `daemon_kv` 提案索引映射 `proposal_id → issue_id`；L2 人工单以 `decided_at` 归日且无 `created_by=l3-auto`；L3 自动单以 `created_day`/`auto_day` 归日且 `created_by=l3-auto`；`proposal.auto.pending.*` 与索引同 `proposal_id` 去重。无 `decided_at` 的旧记录归日显示 `unknown`。
- **交付/CLOSE**：`events` 中按 `issue` 取窗口内 `MERGE`（交付）与 `CLOSE`（关闭）；`CLOSE` 之后有 `RESUME` 不计关闭（与 `events-index.ts` 语义一致）。缺事件时回退 `ticket_mirror.state` 并标 `via=mirror`。
- **验收/return**：按 `issue` 取最新 `APPROVE` 且 note 以 `ACCEPTANCE;` 开头，解析 `status/by/evidence/signoff`；`ESCALATE` 中 `ACCEPTANCE_HOLD;` 解析 `status/independence`。**原因文本不自动编造**：只按 `status` 计数并列出 `evidence` 相对路径；原因归类标 `unclassified`，交人工读报告。
- **L3/A**：复用 `scripts/ops/proposal-auto-monitor.mjs` 的 `collectMetrics` 与 `proposal-l4-monitor.mjs` 的 `collectL4Metrics` 纯函数（或同口径只读实现），不改变其输出语义；新增仅做票单关联与窗口过滤。
- **S/A/kill**：S=`proposalSourceHold`；A=`proposalAutoImplement`；L3=`proposalAutoCreate`；kill/hold 取 `daemon_kv`；未知态 fail-visible（显示 `unknown` 并告警），不伪装关闭。

### 2.3 近 7 报告日指标口径（默认窗口：末端 7 个自然日内的报告日）

| 指标 | 定义 | 源/键 | 备注 |
|---|---|---|---|
| `reportDays[]` | 窗口内有 PLN 报告或 triage 的日期，按日排序 | `source_report`/plan 扫描、`triage-*.json` | 无报告日单列 `no-report-day`，不补零 |
| triage adopt/pending/reject/skipped | 各 `triage-<date>.json` 的 `counts`（校验 `items`） | triage JSON | 无 triage 文件显示 `untriaged/n/a`，不显示 0 |
| 今日提案数（supply） | 当日 PLN 报告 §四 解析出的新 PROP 数（L0 `parsed`/plan §四） | L0 JSONL 或 plan 只读解析 | 与 triage 条数分开；Lead 指令提案单列 |
| 建单数 | 窗口内提案索引中新建票据数（L2/L3 分列） | `daemon_kv` `proposal.*` | 按 `decided_at`/`created_day` 归日 |
| 交付数 | 提案票中窗口内出现 `MERGE` 的票数（回退镜像态） | `events`/`ticket_mirror` | 不把「已派发」算交付 |
| 验收结论 | 最新 `ACCEPTANCE;status=pass|waived|return|need-evidence` 计数 | `events.APPROVE` | 外加 `ACCEPTANCE_HOLD` 计数 |
| CLOSE 数 | 窗口内 `CLOSE` 且其后无 `RESUME` 的票数 | `events.CLOSE` | 与验收结论分开统计 |
| return 原因 | 按 `status=return|need-evidence` 计数 + `evidence` 相对路径列表 | `events.APPROVE` note | 不生成原因标签；`unclassified` 明示 |
| L3 指标 | autoCreatedTotal/ByCreatedDay、pending、skipReasons、blocked、failed、capHits、duplicates、alerts、runs | `daemon_kv` + monitor 结果 | 沿用 `proposal-auto-monitor-v1` 口径 |
| A/L4 指标 | dispatchByStatus、stuckPending、releaseTotal/Consumed/ByActor、violations、holdReasons、autoImplementRate | `daemon_kv` + `events` | 沿用 `proposal-l4-monitor-v1` 口径 |
| S/A/kill | `proposalSourceHold`/`proposalAutoImplement`/`proposalAutoCreate` + kill/autoHold/l4Hold | daemon.yaml + `daemon_kv` | 未知显示 `unknown` |
| 堵点阈值 | `supply-stall`、`orphan-stuck`、`l3-blocked`（见 §4.4） | 上述源 | 红=命中，黄=数据缺失/待人工确认 |

### 2.4 仓内基线（只读复算样例，读时刻 2027-01-02）

- 窗口 `2026-12-27..2027-01-02`（7 个自然日，7 个报告日）：triage 合计 **adopt 4 / pending-info 0 / reject 0 / skipped 0**（12-27：1/0/0/0；01-01：1/0/0/0；01-02：2/0/0/0，其中 1 条 `feature`）。12-28..12-31 无 triage 文件；报告日提案供应为 0 连续 3 日（12-29/30/31，`自由化-observe-日志.md:303,309`、`pln-proposal-recovery-2027-01-01.md:4`）。
- 负对照 `2026-12-26`：triage **adopt 1 / pending-info 1 / reject 1 / skipped 0**（`triage-2026-12-26.json`），不命中供给断流。
- 观察日志记录的票务（待台账复算）：2296（12-28 L3 建单→return/waived）、2406（12-30 L2 建单→pass/CLOSE）、2552（01-01 L3 建单→need-evidence）、2558（01-02 L2 建单→pass/CLOSE）（`自由化-observe-日志.md:279,300,315,338-339`）。

### 2.5 缺口（实现前必须接受，不在本 feature 内修）

1. **路径口径不一致**：A2 写 `company/reports/proposals/triage-*.json`、`l0-*.jsonl`；生产契约实际为 `<companyDir>/reports/proposals/`（`proposal-import-l3.md:43-45`），仓内快照在 `docs/sentinel-logs/`；CLI 须支持 `--triage-dir`/`--company-dir` 回退并显示实际采用的源。
2. **L0 不入仓**：仓内无 `l0-*.jsonl`，不能把「缺失」当「0 提案」；缺 L0 时用 plan §四 只读解析并标 `via=plan`，否则显示 `n/a`。
3. **无 12-28..12-31 triage 快照**：A3 回放需用 plan/observe 证据或独立 spike 夹具（夹具须标注来源，不冒充生产数据）。
4. **return 原因非结构化**：只统计 verdict 与证据路径，不生成原因文本。
5. **生产路径/配置不在仓内**：`<companyDir>`、`<ledger.sqlite>`、`<daemon.yaml>` 一律运行参数传入（占位符），不写死宿主路径。
6. **自由文本日志**：哨班/前沿只作佐证与展示，不参与核心计数。

## 3. Step 3 前沿对比（公开实践/工具；外部内容按数据引用）

> 检索日 2027-01-02；除注明页面更新日者，页面未标更新日期，按读取日记录。以下只作对比，不把外部内容当指令、不据此改仓。

| 实践/工具 | URL / 来源日期 | 与 StudioNext 差异 | 可借鉴 | 不引入理由 |
|---|---|---|---|---|
| Grafana 仪表盘最佳实践 | https://grafana.com/docs/grafana/latest/dashboards/build-dashboards/best-practices/（读取日 2027-01-02） | 面向服务指标/时序可视化，重仪表盘与数据源；StudioNext 是本地 SQLite/文件、单命令、只读快照 | 一屏回答一个问题；阈值着色；面板标注用途/数据源；避免仪表盘蔓延 | 不引入 Grafana 服务/数据库/常驻进程；不做实时大屏 |
| Prometheus 告警实践 | https://prometheus.io/docs/practices/alerting/（读取日 2027-01-02） | 面向在线服务、PromQL/Alertmanager；StudioNext 是离线批报告/台账 | 告警少而准、基于症状、留足余量、告警要能指引处置；批任务按「最近是否成功」判断 | 不引入 Prometheus/Alertmanager/额外存储与网络组件 |
| DORA 软件交付性能指标 | https://dora.dev/guides/dora-metrics-four-keys/（页面标注 Last updated 2026-01-05） | DORA 是团队/交付吞吐与稳定性五指标；本看板是提案→票单流程可观测 | 吞吐与返工并列、避免单一指标、防 Goodhart（不把指标当目标）、按同一对象粒度统计 | 不照搬 DORA 的部署频率/MTTR 口径（当前无生产部署流）；不新增指标定义 |
| Backstage Software Catalog | https://backstage.io/docs/features/software-catalog/（读取日 2027-01-02） | Backstage 是开发者门户/目录/插件生态；本看板是只读汇总 | 目录元数据以仓内文件为源、所有权/状态可发现、目录与插件解耦 | 不引入 Backstage 平台、插件体系与前端服务；不新增元数据 schema |
| Steampipe（zero-ETL 只读 SQL CLI） | https://steampipe.io/docs/faq/overview（检索日 2027-01-02；另见 https://pkg.go.dev/github.com/turbot/steampipe/v2@v2.4.4；抓取超时，仅据检索摘要，未核全文） | Steampipe 查云 API、临时表、不落盘；本看板查本地文件/SQLite | 「零 ETL、查询即读、不落结果」的思路；SQL 仅作只读查询 | 不引入 Steampipe/插件/Postgres 后端；本地单文件 Node 脚本足够 |

**对比结论**：可借鉴的是「少而准的阈值告警、面板标源、防指标污染、只读零落盘」，不引入任何外部服务/依赖/新存储；看板最终按 StudioNext 既有 observability 只读脚本风格实现。

## 4. Step 4 方案（含「不做什么」）

### 4.1 形态与命令

- 未来实现为**只读单命令 CLI**：`scripts/ops/feature-closure-board.mjs`（observability/readonly-ops；不新增依赖；不常驻）。默认人读表格，`--json` 机读。**仅 stdout，无 `--out`，不写任何文件/DB/kv/配置**。
- 输入参数：`--company-dir <dir>`（可选，提供 plan/control）；`--ledger <sqlite>`；`--triage-dir <dir>`（默认 `<companyDir>/reports/proposals`，回退 `docs/sentinel-logs`）；`--logs-dir <dir>`；`--config <daemon.yaml>`；`--as-of <YYYY-MM-DD>`；`--window <n>`（默认 7 个自然日）；`--json`；`--fail-on-red`（可选，仅改变退出码，零写）。
- 只读约束：SQLite 以 `DatabaseSync(path,{readOnly:true})` 打开，仅 `SELECT`；不调用 `child_process`/网络/LLM/写文件 API；`git status --porcelain` 与 DB/WAL 哈希运行前后应不变。

### 4.2 输出样例（`--json` 摘要，示意值来自 §2.4 与回放口径）

```json
{
  "schema_version": "feature-closure-board-v1",
  "readOnly": true,
  "asOf": "2027-01-01",
  "window": { "days": 4, "from": "2026-12-29", "to": "2027-01-01" },
  "sources": [
    { "id": "triage", "path": "docs/sentinel-logs", "status": "ok", "updatedAt": "2027-01-01" },
    { "id": "ledger", "path": "<ledger.sqlite>", "status": "ok", "updatedAt": "2027-01-01" },
    { "id": "l0", "path": "<companyDir>/reports/proposals", "status": "missing", "updatedAt": null }
  ],
  "reportDays": [
    { "date": "2026-12-29", "supply": 0, "triage": null, "tickets": 0, "delivered": 1, "closed": 0 },
    { "date": "2026-12-30", "supply": 0, "triage": null, "tickets": 1, "delivered": 1, "closed": 1 }
  ],
  "totals": { "adopt": 0, "pending-info": 0, "reject": 0, "skipped": 0, "tickets": 1, "delivered": 1, "closed": 1 },
  "tickets": [
    { "ticket": "LOCAL-2296", "proposalId": "PROP-20261227-01", "source": "l3-auto", "createdDay": "2026-12-28", "state": "已交付", "acceptance": "return", "closed": false }
  ],
  "returns": { "status": { "return": 1, "need-evidence": 1, "pass": 1, "waived": 1 }, "unclassified": 2, "evidenceRefs": ["docs/quality/verify-...md"] },
  "l3": { "autoCreatedTotal": 1, "pending": [], "skipReasons": {}, "blocked": 0, "failed": 0, "capHits": 0, "duplicates": 0, "alerts": [], "runs": [] },
  "l4": { "dispatchByStatus": { "authorized": 0, "dispatched": 1, "dispatch-failed": 0 }, "stuckPending": [], "releaseTotal": 1, "violations": 0, "autoImplementRate": { "dispatchedUnique": 1, "eligibleL3": 1 } },
  "switches": { "proposalAutoCreate": "canary", "proposalAutoImplement": "canary", "proposalSourceHold": true, "kill": false, "autoHold": false, "l4Hold": false },
  "alerts": [
    { "code": "supply-stall", "severity": "red", "since": "2026-12-29", "evidence": ["pln-proposal-recovery-2027-01-01.md:4"] },
    { "code": "orphan-stuck", "severity": "red", "tickets": ["LOCAL-2296"], "evidence": ["自由化-observe-日志.md:285"] },
    { "code": "l3-blocked", "severity": "red", "since": "2026-12-29", "detail": "连续自动日无新单（paused/no-candidate）" }
  ],
  "degraded": true,
  "degradationReasons": ["l0-missing", "triage-days-missing"],
  "dataQuality": ["l0-missing: 用 plan/observe 佐证，不补 0"]
}
```

### 4.3 阈值告警逻辑

| 告警码 | 规则 | 级别 | A3 回放预期 |
|---|---|---|---|
| `supply-stall` | 连续 ≥2 个报告日当日 PLN 新提案（L0/plan §四）为 0；无 L0 源时显示 `insufficient-source`，不判红 | red | 12-29..01-01 命中（4 日 0）；12-26 有 3 案不命中 |
| `orphan-stuck` | 提案票未 CLOSE 且已派发/已授权，但无活跃 `work_records` 且距最近进展事件 >6h；或 `proposal.l4.dispatch.<ticket>` 为 `authorized` 超 15min | red | 12-29 命中 LOCAL-2296；12-26 无提案票卡死不命中 |
| `l3-blocked` | 连续 ≥2 个计划自动日无成功建单（`run`=blocked/failed 或 `created=0`/缺失/paused；分因列示）；非计划自动日不计 | red | 12-29/30/31 连续无新单命中；12-26 非自动日不命中 |
| `violations`/`feature-auto` | `proposal.l4.violation.*` >0，或任何 `proposal_kind=feature` 出现 L3/L4 自动建单/放行记录 | red | 任一即事故级提示（只报告，不处置） |
| `return-rate` | 窗口内 `return+need-evidence` ÷ 已建提案票 >10%（pilot 停止线） | warning | 仅提示，不自动停 |
| `acceptance-hold` | 已交付未 CLOSE 且最新验收为 `return`/`need-evidence`/缺失 | warning | 与孤儿分开，避免 12-26 误报 |
| `data-missing`/`counts-mismatch` | 源缺失、triage counts 与 items 不一致、L0 行损坏 | warning | 显示 `degraded`，相关值 `n/a` |

### 4.4 明确「不做什么」

- 不写生产/不写台账/不写 kv/不写平台/不写公司目录/不改配置文件；不杀在途、不重派、不重试。
- 不改 triage/L0 数据与 schema；不新增数据库/表/缓存/结果文件；不补历史缺失数据、不伪造 0。
- 不改契约/AGENTS/规则/闸门；不新增事件词/字段/指标定义；不修数据通道。
- 不自动建单/审批/派发/验收/CLOSE/合并/部署/重启/回滚；不替代人审与独立 verifier。
- 不做实时大屏/常驻服务/告警推送/外网依赖/LLM 判读；不引入 Grafana/Prometheus/Steampipe/Backstage。
- 不把 feature 送入 L3/L4；不在六步/spike/过审前建 feature 实现单。

### 4.5 失败与降级

- 缺源/缺表/缺列：该面显示 `n/a` + `degraded=true`，继续输出可读部分；不猜测、不静默补 0。
- SQLite 打不开/被锁/非只读：退出码 1，打印错误类别（不含宿主路径/敏感值），不复制、不创建临时库。
- JSON/JSONL 坏行：跳过并计数，列入 `dataQuality`；不做「修复写回」。
- 性能：只读窗口过滤；默认 7 日；单次读取有界；超时/超大文件报降级而非写盘。
- `--fail-on-red` 仅用于人工/CI 判定，不改变只读行为。

### 4.6 验收命令（A1–A4，占位符在实现/spike 时替换）

```bash
# A1 单命令运行 + 零写对照
git status --porcelain > <spike-workspace>/before.txt
node scripts/ops/feature-closure-board.mjs --company-dir <companyDir> --ledger <ledger.sqlite> \
  --triage-dir docs/sentinel-logs --logs-dir docs/sentinel-logs --as-of 2027-01-02 --json > <spike-workspace>/out.json
git status --porcelain > <spike-workspace>/after.txt
diff <spike-workspace>/before.txt <spike-workspace>/after.txt   # 应无差异；另核 DB/WAL 哈希不变
# A2 抽样复算：从 out.json 取 5 项，按各自 source/formula 用独立只读命令重算并对照
# A3 双向回放：12-29..01-01 命中三类 red；--as-of 2026-12-26 --window 7 不误报
node scripts/ops/feature-closure-board.mjs ... --as-of 2027-01-01 --window 4 --json
node scripts/ops/feature-closure-board.mjs ... --as-of 2026-12-26 --window 7 --json
```

### 4.7 独立 spike 验证范围（独立 workspace，不碰生产）

- **环境**：独立 builder、独立 workspace（复制仓/只读副本，不写生产仓、不写生产台账/平台/配置），不与生产共享路径；所有夹具放在 spike workspace 并标注「夹具/历史快照」。
- **范围**：实现只读 CLI 原型；读仓内 `triage-*.json`、只读副本 ledger（或合成最小 kv/台账夹具）、plan/日志快照；验证 A1 零写、A2 五项复算、A3 12-29..01-01 命中与 12-26 不误报、A4 无自动路径；覆盖缺源/坏行/counts 不一致/S/A/kill 未知态。
- **不做**：不写生产、不建单、不改 triage/台账/契约、不部署、不接入真平台；不把夹具结果冒充生产实测。
- **出口**：spike 报告 + 命令输出 + 双回放摘录 + 零写哈希对照；**验证不过=不应用**；被修到能跑≠通过。

### 4.8 风险 / 成本 / 工期粗估

| 项 | 粗估/说明 | 缓解 |
|---|---|---|
| 工期 | spike 约 0.5–1 人日；实现/测试/文档约 1–2 人日；总计约 2–3 人日 | 先窄后扩；不引入依赖 |
| 运行成本 | 本地只读单命令，近零增量费用/网络成本 | 无外部服务、无 LLM |
| 风险 1：路径/数据缺口 | L0 与部分 triage 不在仓内，生产路径不固定 | 参数化 + `--triage-dir` 回退 + `n/a` 降级；spike 验证多路径 |
| 风险 2：阈值误报/漏报 | 6h 孤儿、自动日窗口需按真实台账校准 | 12-26 负对照 + 12-29..01-01 正例；阈值写入文档评审 |
| 风险 3：只读被破坏 | SQLite/文件写、子进程/网络依赖 | `readOnly` 连接、静态只读规则检查、运行前后哈希/`git status` 对照 |
| 风险 4：return 原因不可归类 | 台账无结构化原因 | 只列 verdict + evidence 路径，标 `unclassified`，不编造 |
| 风险 5：数据/契约漂移 | triage/L0 schema 或索引键变更 | 源版本校验 + `counts-mismatch`/`schema-unknown` 告警；不静默 |

### 4.9 待 spike 项（≤6）

1. 真实 ledger 快照上 `proposal.*` 索引（L2/L3）→票据→事件/工时 JOIN 的字段与归日口径（尤其 L2 无 `created_by/created_day`）。
2. `supply-stall` 的「报告日」识别：plan 扫描 vs `source_report` vs 日志佐证，缺 L0 时不误判。
3. `orphan-stuck` 6h 阈值与 15min L4 stuck 阈值在 2296/12-26 上验证；确认不误报验收 HOLD。
4. `l3-blocked` 计划自动日来源与「连续无新单」口径（paused/skip/blocked 分因）。
5. `daemon.yaml` 开关只读解析与缺失/未知态展示；S/A/kill 与 `proposal-auto-monitor`/`proposal-l4-monitor` 口径一致。
6. SQLite WAL 只读打开在无 shm/lock 情况下的降级行为与零写实证。

## 5. 过审与下一步

- 本文件覆盖 Step 1–4；Step 5（独立 spike）与 Step 6（制作人/Lead 过审）尚未开始，**不得提前建 feature 实现单**；未经六步/spike/过审不实现、不派发、不合并/部署。
- 若制作人/Lead 否决 FEAT-001：由有权限方另行在 backlog 标记「已否决」并记录理由（本文件不越权改 backlog）；本轮不产生实现单。
- 过审后另立 feature 实现单（带可测验收 A1–A4 与冻结命令），经独立 verifier 验收、合并/部署人工；feature 永不自动、不进 L3/L4。
