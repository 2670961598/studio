# L3 自动建单设计（提案→实现闭环 · 默认关）

> 依据：`docs/quality/proposal-to-implementation-program.md` §2 L3（`:62-71`）、§4 幂等（`:93-99`）、§5 配置（`:101-116`）、§6 回滚（`:118-124`）、§7 指标（`:125-140`）、§8 不做（`:142-149`）、§12 批复（`:176-185`）；`docs/quality/proposal-import-l2.md`（审批/建单契约）、`docs/quality/proposal-import-l2.impl-review.md`（复核结论与必改项）、`docs/quality/proposal-import-l3.review.md`（独立复验 M1-M8）；
> 代码只读依据：`apps/daemon/src/control/proposal-import/{types,channel,validation,consumer,serve-wire,index}.ts`、`apps/daemon/src/assembly/serve/{config-types,config,run,runtime}.ts`；
> L1/L2 现场：`docs/sentinel-logs/triage-YYYY-MM-DD.json`、`docs/sentinel-logs/自由化-L2首单运行-2026-12-21.md`、`docs/sentinel-logs/自由化-日批次-2026-12-24.md`。
> 本单**只写设计文档**：不改代码/生产 yaml/台账，不建单、不 commit/push/部署，不使用宿主绝对路径。实施须另立实现单并经制作人批准。
> 修订版：v3（2026-12-25，按 `proposal-import-l3.delta-review.md` D1-D3 修订 + 采纳 5 条非阻断澄清，见 §10）。

## 0. 结论先行

- **L3 = L2 同一条建单路径的自动决策入口**：只处理 `verdict=adopt` + 白名单全通过的提案，**默认仅 P2、L1 评审后 `risk_level=low`、显式安全域、验收完整、非高风险**；P0/P1、triage 非 low、L0 源 `high`、缺字段、未知域/禁止域一律**不自动**，留给 L2 人工确认。**风险权威以 L1 评审后的 triage `item.risk_level` 为准**：独立评审可在 L0 源为 `medium` 时下调为 `low`（须有 rationale/scores 佐证），但 L0 `high` 永不下调自动（`skip:risk-source-high`）。
- **自动决定不是人工审批**：不读取/不伪造 `approvals`，不伪造 LEAD-0/制作人签名，不写 `approved_at`/`key_id`；审计事件 actor=`daemon:auto-l3`，只记录自动决策与内容 hash；建单仍经既有 `wireGatedPlatform`/wkey 网关，初始态=`新单`、`type=task`、`level=0`、不自动 approve/assign/派发/合并/部署。
- **开关默认关、渐进放量**：`proposalAutoCreate=false|canary|on`（默认 `false`；兼容现有 bool `false`；bool `true` 视为非法配置 fail-closed）。canary 只放行 P2-low 且全系统自动建单 ≤1/日；on ≤3/日；L2 人工日帽独立。
- **触发模型（M1）**：不再做「处理日=当日+09:00 且当日未到即 blocked」的硬配对。每拍在 `runAfter` 之后扫描固定目录，选择**最新且未处理**的合法 `triage-<date>.json`（`date` 与文件名一致、`date <= 本地今日`、滞后 ≤ `maxLagDays`、配对 L0 存在且两文件 mtime 稳定、按 `proposal.auto.run.<date>` 幂等）；**无文件=常态，不 blocked、不告警**；坏 JSON/schema/缺配对/不安全才 blocked+告警；可配置 `trigger=posts|ready|manual`（默认 `posts`）。超出 `maxLagDays` 记 `stale` 交 L2 人工。
- **domain 最小字段契约（M2）**：L1 评审输入/输出增加冻结枚举 `domain`（仅 `adopt` 必填），L1 工具/文档/测试同步变更；`proposal-review-v1` 保持增量可选；历史无 `domain` 的 triage 全 skip 并记原因，不自动回填；L2 `approvedContentHash` 公式不含 `domain`，既有审批 hash 不受影响；L0 与 `proposal-format.md` 不改。
- **关键缺口先说**：现行 L1 triage 项**没有 `domain` 字段**（`scripts/ops/proposal-review.mjs` 输出的 triage item 只有 priority/risk_level/source_role/scores/mechanical 等）。本设计**保守要求显式 `domain`**；字段缺失即 `skip:white-list-domain-missing` 并留痕。因此在 L1 补齐 `domain`（另立 L1 变更并获批）前，L3 即使打开也只会全量跳过、零建单——不拿关键词/评分/路径猜测代替白名单。
- **依赖同拍串行与共享幂等锁**：L3 与 L2 共用建单函数、`proposal.seen.<dedupe>`/`proposal.<proposal_id>` 索引、平台侧 `proposal_id` 整行二次校验与同一互斥锁；L2 人工请求与 L3 自动扫描同拍先后执行，优先 L2；同提案在 L2 当前/待处理时 L3 本拍跳过。
- **v3 硬约束（D1-D3）**：严格解析/自动资格/自动描述拆入新 `l3-auto.ts`，扫描/触发/幂等拆入新 `l3-trigger.ts`，`validation.ts`（573 行）只做小幅增量；`proposal-import-l2.md` 列入同步文件表；建单后索引/PATROL 写失败按「本拍失败即停 + pending 计入日帽」双保险执行。

## 1. 做什么 / 不做什么

### 1.1 做什么

1. 每拍在 `runAfter` 之后读取**最新未处理** L1 triage 文件与配套 L0，筛选 `verdict=adopt` 且通过 §3 白名单/验收/去重/日帽的提案。
2. 对命中项复用 L2 同一建单函数（同一 `issues.create` payload 形状、同一网关、同一状态机），经平台网关建 1 张 `type=task`、初始态 `新单` 的单；不自动 approve/assign/派发。
3. 建单后写共享索引、落既有 `PATROL` 审计 note（actor 明确为自动）、写当日结果回执/日志；失败不写索引，可重试且有上限；建单成功但索引/审计写失败有补写与告警路径（§4.2）。
4. 受 `proposalAutoCreate` 三档、`proposalProgram.*`、`proposal.import.enabled`、`proposal.kill`、`proposal.auto.hold`、`proposalL3.*` 白名单与日帽共同约束；支持热停、降级、回滚到 L2。

### 1.2 不做什么（硬边界）

- 不自动建 P0/P1/P3，不自动建 triage `risk_level=medium|high`、L0 源 `high`、缺处/跨部门/契约/权限/安全/生产配置/预算/组织/部署/凭据类提案；这些只能 L2 人工确认。L0 源 `medium` 仅当 L1 独立评审显式下调 triage 为 `low` 且有 rationale/scores 佐证时可进入自动候选；L0 `high` 永不自动下调。
- 不自动 approve/assign/派单/改单/关单/合并/部署/重启；不绕 wkey/平台网关，不新增建单旁路；不改契约/schema/事件词/AGENTS/组织/预算。
- 不自动删除/归档已建单；不因回滚删索引或改历史事件。
- 不调用 LLM、不做黑盒评分；不把 triage 分数/自动决定当验收结论；不降低四要件/QA/独立 verifier。
- 不伪造人工审批签名、不把自动建单写成 LEAD-0/制作人审批；不把密钥、宿主路径、原始坏行写日志/票据/文档。
- 不在 L2 未开启时单独开 L3（见 §5 交叉开关）；**不批量补跑历史日期**（不回头把更早的 triage 一次性补建）；但允许处理 `maxLagDays` 内**最新**一份迟到的 triage（M1 定义，非历史回填）。
- 不把自动建单结果写成人工审批块；自动描述与人工描述分支分离（§4.1）。

## 2. 输入与触发

### 2.1 文件发现、目录边界与安全读取（只读）

- **固定目录**：仅 `<companyDir>/reports/proposals/`，不递归、不接受外部路径/环境变量改目录（v1 不提供目录覆盖键，减少路径面）。
  - triage：`<companyDir>/reports/proposals/triage-<YYYY-MM-DD>.json`
  - L0：`<companyDir>/reports/proposals/l0-<YYYY-MM-DD>.jsonl`（按生产 12-21 首单记录与 12-22 L1 对账日志，生产实际为按日期的 `l0-<date>.jsonl`；L2 请求仍显式携带 `l0_file`，兼容旧 `l0.jsonl` 仅限 L2，不由 L3 自动猜）。
  - 可选就绪/控制文件：`triage-<date>.ready`、`<rootDir>/control/proposal-auto-trigger-<date>.json`（仅 `trigger=ready|manual` 时读取，见 §2.2）。
  - 文档/日志一律用占位符 `<companyDir>`、`<rootDir>`；生产 `companyDir` 由 daemon.yaml 配置，不在仓内回显。
- **配对规则**：同一 `date` 必须同时存在 triage 与 L0，且 triage 的 `date` 字段=文件名日期、L0 文件名日期=该日期；缺一/不一致/读失败/坏 JSON/坏 schema → **整日 fail-closed 不建任何单**（不处理半份 triage、不借其它日期的 L0 凑数）。
- **安全读取**：日期串先校验 `^\d{4}-\d{2}-\d{2}$` 且为合法日历日；解析后路径 containment 在 `<companyDir>/reports/proposals/` 内；新增 `realpath`/逐级 `lstat` 或 `O_NOFOLLOW` containment（中间目录符号链接也拒绝）；目录与文件均须非符号链接、常规文件、属主=daemon 运行用户、mode 禁组/其他写（`(mode & 0o022)===0`）、大小有界（triage/L0 ≤4MiB；就绪/控制文件小且 bounded）；`.result.json` 原子写 0600，仅计数/原因/关联 id，不含原文、密钥、宿主路径。triage/L0 为 L1/现有脚本产物，不要求走 `control/`。
- **不调用 LLM**：纯本地 JSONL/JSON 解析、校验、去重与网关调用；无模型/无网络读取（网关建单除外）。
- **严格解析器（M3，禁止只用宽松函数宣称 fail-closed）**：
  1. 新增/扩展纯函数 `parseStrictTriageForAuto(text, expectedDate)`：校验整文件根为对象、`schema_version='proposal-review-v1'`、`date` 为合法日期且=`expectedDate`、`items` 为数组、根 `mode`/`killSwitch` 合法；逐项完整校验并**保留 `date`/`status`/`mechanical`/`domain`/`risk_level`/`priority`/`verdict`/`acceptance_criteria`/`proposal_id`/`dedupe_key`**；任何坏 JSON/坏字段/非对象项→整日 blocked；全量扫描批内重复 `proposal_id`/`dedupe_key`，重复项按 §3.3 处理（同键同内容后续项 skip；同键冲突→整日 blocked）。现有 `parseTriage`（单 proposal、根条件、丢弃字段）只保留给 L2，不得用于 L3 严格扫描。
  2. 新增/扩展纯函数 `parseStrictL0ForAuto(text, expectedDate)`：**每个非空行**必须为合法 JSON 对象且通过 L0 字段/安全校验，保留全部字段；任何非空坏 JSON 行、坏的非对象行、坏记录（含非目标 proposal 行）都不得静默跳过，一律→整日 blocked；全文件统计重复 `proposal_id`/`dedupe_key`，任何重复→整日 blocked；行数/大小有界。不得只调用现有宽松 `parseL0`（其静默跳过坏行）后宣称满足 fail-closed。
  3. 严格解析器放新文件 `control/proposal-import/l3-auto.ts`（不塞入 `validation.ts`，见 §7.1 行预算），与 L2 现有 `parseL0`/`parseTriage` 并存，L2 行为不回归；新增对应单测（§7 AC）。
- **三输入复用**：L3 可复用 `validation.ts` 的 `mergeAcceptance`、`approvedContentHash`（仅作 auto `content_hash`）与 L2 同一描述渲染器的自动分支（§4）；不经过 `approvals` 校验/验签；不复用 `parseApprovals`/`verifyApproval`。

### 2.2 触发模型（M1 修订核心）

- **触发挂点**：daemon 主循环拍边界已有 `await proposalImport?.check()`（`apps/daemon/src/assembly/serve/run.ts:528`；`run.ts` 当前 599/600 行，实现时**不新增行**，由 `serve-wire.ts` 返回的组合 `check()` 内先跑 L2 人工再跑 L3 自动）。每个 tick 至多执行一次，有互斥锁（`inFlight` 与 L2 共享）。
- **何时扫描**：配置 `proposalL3.runAfter`（本地时刻 `HH:MM`，默认 `09:00`）+ `proposalL3.timezone`（IANA 时区，默认 daemon 宿主本地时区；配置非法 `CONFIG_INVALID` 拒启）。**在 `runAfter` 之后的每个 daemon 拍都扫描**（不是只在 `runAfter` 整点扫一次），因此当日 10:17 才落盘的 triage 可在 10:17 之后的拍被处理。
- **触发模式 `proposalL3.trigger`**：
  - `posts`（默认）：纯扫描固定目录，选择最新且未处理的合法 triage；不依赖 L1 额外信号。
  - `ready`：L1 `--finalize` 成功后原子写 `reports/proposals/triage-<date>.ready`（内容含 `date` 与 triage 内容哈希）；L3 只考虑存在就绪文件的日期；无就绪文件=常态不 blocked/不告警；就绪文件存在但 triage 缺失/坏/哈希不符→blocked+告警。
  - `manual`：授权控制文件 `<rootDir>/control/proposal-auto-trigger-<date>.json`（含 `date/requested_by/requested_at`，权限/属主同安全读取）显式放行某日期；无控制文件=常态；坏控制文件→blocked+告警。
  - 三种模式都必须经过同一套安全读取、配对、严格解析、settle、per-date 幂等与 §3 资格判定；`ready/manual` 只是缩小候选集，不放宽任何校验。
- **选择算法（每拍、候选集内）**：
  1. 计算配置时区的本地今日 `today`；列出文件名日期合法且 `date <= today` 的 triage（`ready/manual` 模式再叠加对应就绪/控制文件）。
  2. 取其中**日期最大**的一份作为唯一候选；若不存在候选→**常态结束**：不写 blocked、不告警、不建单（可写正常心跳日志/结果，不产生 ALERT）。
  3. 若候选日期的 `proposal.auto.run.<date>` 已是 `done`→等待下一份 triage，**不回头批量补更早日期**；若已是 `blocked`→本日不再重复处理（已有告警）。**`blocked` 后文件被 L1 重跑改写**：记录/比较 `triage_sha256`，发现变化仅告警 `triage-rewritten-after-blocked` 并保持 blocked，不自动重评；需人工显式复位 `proposal.auto.run.<date>`（留痕）后才按新内容重新评估（含 `settle-timeout` 阻塞后放宽文件的情形）。
  4. 候选 `date` 与 `today` 的本地日历日差 > `maxLagDays`→记 `stale`（结果 skip 原因 `stale-exceeds-maxlag` + 告警），不自动建单，交 L2 人工；不回头处理更早日期。
  5. 候选在 `maxLagDays` 内→要求配对 `l0-<date>.jsonl` 存在；两文件 mtime 均须早于当前至少 `proposalL3.settleSeconds`（默认 60s）；太新则本拍跳过、不标完成、下拍重试（半成品窗口 fail-closed）。
  6. 文件已出现但超过 `proposalL3.graceMinutes`（默认 60 分钟，**自首次观测到该候选文件起算**）仍无法稳定/校验通过→标 `blocked`（`settle-timeout`/`file-invalid`）+ 告警，当日不再等；**无文件不启动 grace 计时、不 blocked、不告警**。首见时刻持久化在 `daemon_kv proposal.auto.firstSeen.<date>`（ISO 时刻，首次发现候选时先写再计时），重启/停机不重置；进入 `done`/`blocked` 后清除该键。
  7. 候选合法且稳定、`proposal.auto.run.<date>` 缺省或为 `running`（上拍中断）→进入 §3 逐项判定；同一 `date` 只消费一次（`proposal.auto.run.<date>` 幂等）。
- **幂等键与重跑**：`daemon_kv proposal.auto.run.<date>` 记录 `{status:'done'|'blocked'|'running', triage_sha256, auto_day, created_day, started_at, decided_at, reason?}`。`done/blocked` 后同日不再处理；`running` 表示上拍中断，下一拍从剩余项重试。若同日 triage 被 L1 重跑改写且 `triage_sha256` 与已 `done` 记录不同→**不静默漏单**：告警（`triage-rewritten-after-done`）并要求人工复位该日期键；不得自动二次建单。
- **时区/日界/DST**：`auto_day` 取 triage 的 `date` 字段（L1 报告日本地口径）；`created_day` 取实际建单时刻在配置时区的本地日历日；滞后按两个本地日历日的差值计算（非 24 小时差）。`runAfter` 按配置时区本地钟表判定；DST 跳变/回拨期间每拍扫描 + per-date 幂等保证不重复、不因固定整点漏掉；L2 现有 `countDailyPriority` 的 UTC 口径与本设计本地日口径不同，文档明示、互不混算。
- **停机多日**：daemon 重启后仅处理当前候选（最新合法且在 `maxLagDays` 内），更早未处理日期不批量补建（超出窗口记 stale/告警）；即使多日停机后同日出现多份候选，也只按最新一份与 `created_day` 日帽处理，不爆发。
- **每日状态与重试**：只有全部 item 判定完（建单/跳过/拒绝/retry-exhausted）才标 `done`；建单失败不写共享索引、不标 done，下拍从剩余项重试（同键幂等，已建项由索引/平台二次校验跳过）；单 item 失败次数用 `proposal.auto.attempt.<proposal_id>`（`{auto_day, attempts, last_reason}`）计数，达 3 次标该 item `retry-exhausted` 并告警，不再重试当日；`retry-exhausted` 计入 `done` 判定，防无限循环。
- **无人值守失败留痕**：写 `<rootDir>/control/proposal-auto-<date>.result.json`（0600、原子写；仅日期/模式/触发方式/计数/`created[{proposal_id,issue_id}]`/`skipped[{proposal_id,reason}]`/`alerts[]`/`triage_sha256`，不含原文、密钥、宿主路径）+ 日志行 `[proposal-auto] ...` 与 `[proposal-auto][ALERT] ...`；Lead/PR-1 每日巡检读取；是否需要主动 IM 通知另议（§9）。结果写失败不吞错、不阻断已建单（与 L2 一致）。

### 2.3 生产真实产出时间线（M1 证据）

| 槽位（报告日 `D`） | 报告/槽位产出 | triage 落盘（实测 mtime） | 旧设计（当日+09:00/10:00 blocked） | 新设计（`runAfter=09:00`、每拍扫描、迟到窗口） |
|---|---|---|---|---|
| 2026-12-20 | 12-21 21:53 | `triage-2026-12-20.json` 12-21 21:53 | 当日已过/未到不兼容 | 12-21 21:53 后的拍若在 `runAfter` 之后（或次日拍）可处理；滞后 0-1 |
| 2026-12-21 | 12-22 00:34 | `triage-2026-12-21.json` 12-22 15:05 | `date!=当日` 直接 skip，不补跑 | 12-22 15:05 后的拍选为最新未处理，滞后 1 日 ≤ maxLagDays，可建单 |
| 2026-12-22 | 12-22 15:19 | `triage-2026-12-22.json` 12-22 15:19 | 已过 10:00 被 blocked | 12-22 15:19 后的拍处理；与上一行同 `created_day`，受 created_day 帽共同约束 |
| 2026-12-23 | 12-23 10:17 | `triage-2026-12-23.json` 12-23 10:17 | 已过 10:00 被 blocked | 10:17 后的拍处理，无 blocked |
| 2026-12-24 | 12-24 09:36 | `triage-2026-12-24.json` 09:36（10:05 观测/消费窗口） | 仅此日恰在窗口内 | 09:36 后的拍处理；无需固定整点 |

> 结论：生产 triage 普遍在报告日次日或当日 10:00 后落盘；旧「当日+09:00+10:00 blocked」几乎每日全跳过/阻断。新模型按最新未处理 + `maxLagDays` 允许迟到 triage，且 `created_day` 日帽防同实际日多建。

## 3. 资格判定与优先级

### 3.1 硬门槛（全部满足才可自动建单；任一不满足=跳过并记 skip 原因）

1. **L1 结论**：严格 triage `schema_version='proposal-review-v1'`、`mode` 非 `killed`、`killSwitch` 非真；item `verdict='adopt'`；`status='collected'`（**评审后口径**：见 `proposal-review.md` §2.5，adopt 且合并验收完整时 L1 置 collected 并保留 `source_status`；`pending-info` 状态即使 reviewer 写 adopt 也不自动，交 L2/补料）；`mechanical.schema_ok===true`、`mechanical.acceptance_complete===true`、`mechanical.forced_verdict==null`、`mechanical.risk_keyword_flags` 为空数组；缺 `mechanical` 或字段缺失=不自动。
2. **优先级/风险**：`priority='P2'`（P0/P1/P3 一律不自动）；**风险权威 = L1 评审后的 triage `item.risk_level`**：triage 须为 `low`；L0 源 `risk_level` 须为 `low` 或 `medium`（独立评审可在 L0 为 `medium` 时下调为 `low`，但须 triage 有非空 `rationale` 或 `scores` 佐证，否则 `skip:risk-override-unsubstantiated`）；L0 `high` **永不**自动下调（`skip:risk-source-high`）；triage 非 `low`→`skip:risk-not-low`，缺失→`skip:risk-missing`；`mechanical.risk_keyword_flags` 非空仍 `skip:mechanical-risk-keyword`；L0 `priority` 亦须为 `P2` 且与 triage 一致。**L1 risk override 前置**：L1 `proposal-review.mjs` 须先支持仅 `adopt` 显式覆盖 `risk_level` 并记 `risk_level_source='review'|'l0'`（见 `proposal-review.md` §2.2），L3 才消费覆盖后的 triage 值。
3. **白名单域**：item 显式 `domain`（仅 `adopt` 必填）必须为 §3.2 冻结枚举值，且 ∈ `proposalL3.domainAllowlist`（默认 `docs,tests,readonly-ops,scripts,config-ops,observability`），且不在硬禁止集 `cross-dept,contract,permission,security,production-config,budget,organization,deployment,credentials`；`other` 默认拒绝且不得配置放行。**缺 `domain`/未知值/禁止域/`other` 一律跳过**；硬禁止集永不可通过配置放行（配置与禁止集有交集或含 `other` 时 `CONFIG_INVALID` 拒启）。
4. **验收完整（v3 口径）**：`item.acceptance_criteria` 键**必须存在且为非空数组**（`[]`/缺键/`null` 均不通过；不靠 L0 单方面兜底）；逐项字段/长度/宿主路径规则沿用 L2 `validation.ts`；再做 `mergeAcceptance(l0.acceptance_criteria, item.acceptance_criteria)`，须 `problems` 为空且 `merged` 非空。缺键/空数组→`skip:missing-acceptance-criteria`，字段非法→`skip:invalid-acceptance-criteria`，合并冲突/`problems` 非空→`skip:acceptance-incomplete`；`verdict=adopt` 不得以隐式失败表达。
5. **L0 一致**：严格 L0 中存在且仅存在一条同 `proposal_id` 记录，`title/source_report/dedupe_key` 与 triage 完全一致且通过 L2 安全校验（相对 POSIX 路径、无宿主路径/绝对路径/`..`）；`source_report` 与实际产物的对应只读校验不在 L3（L2 亦只做字符串一致性）。
6. **去重未命中**：见 §3.3。
7. **开关/风控**：见 §5；`proposal.kill` 或 `proposal.auto.hold` 任一置位/未知态 → 不动作（fail-closed）。

### 3.2 `domain` 最小字段契约（M2 冻结）

- **冻结枚举**（评审必须显式选择，脚本/Agent 不得按关键词、评分、来源路径推断）：
  - 允许域（默认 allowlist）：`docs`、`tests`、`readonly-ops`、`scripts`、`config-ops`、`observability`；
  - 硬禁止域（永不放行）：`cross-dept`、`contract`、`permission`、`security`、`production-config`、`budget`、`organization`、`deployment`、`credentials`；
  - 兜底拒绝域：`other`（默认拒绝、不得配置放行；评审必须改标为具体允许域或交 L2 人工）。
- **必填范围**：仅 `verdict='adopt'` 必填非空枚举；`pending-info`/`reject` 允许空/省略（若给出则仍须为合法 token/枚举）。长度/token 校验 `^[a-z][a-z0-9-]{0,31}$`；含宿主路径/换行/超长→拒绝。
- **L1 工具与文档改动清单（独立 L1 变更，须获批并作为 L3 启用前置）**：
  - `scripts/ops/proposal-review.mjs`：`--prepare` 的 worksheet 增加 `domain` 留空占位（不预填、不推断）；`--finalize` 校验枚举/token/宿主路径，**`adopt` 缺 `domain` 或非法枚举直接拒绝**；将 `domain` 写入 `triage-<date>.json` 的每个 item；原子写保持；`--finalize` 可在 `trigger=ready` 时原子写 `triage-<date>.ready`。
  - `docs/quality/proposal-review.md`：同步字段、枚举、校验、示例与测试说明；明确 `schema_version` 仍为 `proposal-review-v1`（增量可选字段）。
  - `scripts/ops/proposal-review.test.mjs`：覆盖旧 triage 无 `domain` 仍可读（L1 兼容）、新 triage 写 `domain`、`adopt` 缺/非法 `domain` 拒 finalize、`pending-info/reject` 可空、`other/禁止域` 不被推断放行。
  - `apps/daemon/src/control/proposal-import/validation.ts`：`TriageItem`/`parseTriage` 保留 `domain`（同时保留 `date/status/mechanical`，修 M3）；L3 严格解析器校验类型/枚举/宿主路径；L2 的 `parseTriage` 忽略未知字段，加 `domain` 不破坏 L2。
- **接口/契约影响评估**：
  - `schema_version` 保持 `proposal-review-v1`，`domain` 为增量可选字段；不新增 contract/schema/事件词/表。
  - L0 JSONL 与 `docs/quality/proposal-format.md` **不改**（`domain` 只属 L1 评审结论）。
  - **L2 approval hash 不受影响**：`approvedContentHash` 公式字段为 `{proposal_id,title,source_report,priority,dedupe_key,merged_acceptance_criteria}`，不含 `domain`；既有 L2 审批 hash 可复算一致。
  - L2 `parseTriage` 现忽略未知字段，`domain` 不破坏 L2；L3 自行严格校验。
- **历史无 `domain` 的 triage**：L3 所有 item 记 `skip:white-list-domain-missing`（结果/日志留痕），**不自动回填、不按关键词猜**；需要时重跑 L1（走批准/留痕）或交 L2 人工建单。L1 未上线 `domain` 前 L3 开启即全量 skip，是预期 fail-closed，不是故障。
- **白名单字段来源表**：

| 字段 | 来源 | 缺失/非法处理 |
|---|---|---|
| `priority` | triage item（L1 `proposal-review-v1`） | 缺失/非 P2 → `skip:not-p2` / `skip:invalid-priority` |
| `risk_level` | **权威：triage item（L1 评审后）**；L0 record 源风险仅允许 `low`/`medium` | triage 缺失→`risk-missing`；triage 非 low→`risk-not-low`；L0 high→`risk-source-high`；L0 medium→low 但无 rationale/scores→`risk-override-unsubstantiated`；`risk_keyword_flags` 非空→`mechanical-risk-keyword` |
| `domain` | **triage item 显式冻结枚举**（§3.2） | 缺失 → `skip:white-list-domain-missing`；未知 → `skip:white-list-domain-invalid`；禁止/`other`/不在 allowlist → `skip:white-list-domain-denied` |
| `acceptance_criteria` | triage item 必须显式非空数组（+ L0 合并）且 `mechanical.acceptance_complete=true` | 缺键/空数组 → `skip:missing-acceptance-criteria`；字段坏 → `skip:invalid-acceptance-criteria`；合并 problem/合并为空 → `skip:acceptance-incomplete` |
| `mechanical.*` | L1 重算输出（`proposal-review.mjs` 的 `precheck`/mechanical） | 缺失/`acceptance_complete!=true`/`forced_verdict!=null`/`risk_keyword_flags` 非空 → `skip:mechanical-*` |

### 3.3 去重与已有索引

- 键沿用 program §4/L2：`dedupe_key` 已由 L1 归一并校验 64hex；`proposal_id` 映射同键。
- **索引命中即跳过**：`proposal.seen.<dedupe_key>` 或 `proposal.<proposal_id>` 任一非空（不区分既有状态 ticket-created/rejected/其它）→ `skip:already-indexed`，不覆盖/不改写旧索引。
- **批内重复**：同一 triage 内重复 `proposal_id`/`dedupe_key` 的后续项 → `skip:duplicate-in-batch`；若同键却内容冲突→整日 blocked（`triage-duplicate-conflict`）；L2/L3 建单前再用同一去重判定。
- **平台二次校验**：建单前用与 L2 同一函数按**整行精确匹配** `- proposal_id: <id>`（抽取/保持整行匹配，不得回退为子串 `includes`；现 `consumer.ts:37-40` 已是整行匹配，回归用例覆盖 `PROP-...-2` 不命中 `PROP-...-20`），命中则写索引（如尚未写）并跳过 `already-created`，不建第二张。**平台二次校验不可用**（`issues.list` 不可用/抛错/超时）→ L3 自动路径 **fail-closed**：`skip:platform-double-check-unavailable`，不建单 + 告警，不退化为仅索引。
- **竞态**：L2 人工与 L3 自动共享同一互斥锁与索引；同拍先 L2 后 L3，或跨拍先写索引者胜；崩溃窗口靠平台二次校验兜底。
- **L2/L3 同拍同提案（M4）**：组合面 `check()` 的共享锁覆盖「L2 先、L3 后」整个组合过程；若 L2 当前请求/待处理请求指向同一 `proposal_id`（即使 L2 因验签/权限/字段失败而终止）→ L3 本拍跳过该提案，记 `l2-pending`/`l2-handled`，避免人工路径处理中被自动路径接手；下一拍若 L2 不再引用且符合条件，L3 才可按自动路径处理。
- **跨报告重申同键**：沿用原键/原索引，只建一次。

### 3.4 日帽、排序与优先级（M4 口径修订）

- **两个日期分开**：`auto_day` = triage `date` 字段（用于资格/幂等）；`created_day` = 实际建单时刻在配置时区的本地日历日（用于日帽）。迟到 triage 在同实际日处理时，不得因 `auto_day` 不同而绕过日帽。
- **统计键与过滤（v3 含 pending）**：统计两部分并按唯一 `proposal_id` 去重取并集：① 精确键 `proposal.<PROP-...>`（按 `^proposal\.PROP-` 精确匹配，排除 `proposal.seen.*`、`proposal.import.*`、`proposal.auto.*`、`proposal.auto.attempt.*`、`proposal.auto.pending.*`）且索引 `created_by='l3-auto'`；② 仍存在的 `proposal.auto.pending.<proposal_id>` 占位（建单已成功但索引未写，按其中的 `created_day`/`auto_day` 计入）。pending 在索引补写成功后清除，计数随之并入①不重复计。
- **有效日帽**：`canary` 有效帽 = `min(1, proposalProgram.autoCreateDailyCap)`；`on` 有效帽 = `min(3, proposalProgram.autoCreateDailyCap)`；`autoCreateDailyCap`（int 0..3，默认 3，>3/非法 `CONFIG_INVALID` 拒启，0=禁用）。**同时统计** `created_day=<本地今日>` 与 `auto_day=<triage date>` 的已建单数，两者都须 `< 有效帽`（取更严者）；`created_day` 是主口径，`auto_day` 作补充防迟到跨日重复占用。
- **与 L2 人工日帽独立**：L3 自动单只计自动帽；L2 的 P0≤1/P1≤2（`proposalImport.p0DailyCap/p1DailyCap`）与 `proposalAutoCreate` 档位无关，不因 L3 占用；L2 人工建的 P2 也不占 L3 自动帽（L3 帽是自动动作帽，不混人工单）。
- **排序与超帽**：按 triage `items` 顺序（L1 已按 `proposal_id`/`dedupe_key` 稳定排序）逐项判定；每次建单前重算含 pending 的有效帽，命中后其余合格项记 `skip:auto-daily-cap`，不排队到次日、不自动跨日补建。
- **P0/P1**：永不自动（无论帽/开关）；只可走 L2 人工签名审批与人工日帽。L3 不改变 L2 的 P0/P1 校验逻辑。

## 4. 审批/审计语义

### 4.1 自动决定 ≠ 人工审批（M5 拆分）

- **分析函数拆分**：`validation.ts` 保留 `analyzeManual`（原 `analyzeProposal` 改名/导出别名，保留 `parseApprovals`/`verifyApproval`/`approved_content_hash` 及 L2 既有行为）；`analyzeAuto` 放新 `l3-auto.ts`（**不读 approvals、不验签、不调用 `verifyApproval`**；只做字段/白名单/验收/L0 一致校验并产出自动上下文）。L3 不得把自动决策塞入人工上下文。
- **`buildDescription` 双分支**：强制拆 `buildManualDescription`（留 `validation.ts`，既有 `## 人工确认` 块不变）与 `buildAutoDescription`（放新 `l3-auto.ts` 自动分支）。自动分支只输出 `## 自动建单（L3）` 及 `mode/auto_day/actor=daemon:auto-l3/decided_at/content_hash`；**不得出现** `## 人工确认`、`approved_at`、`key_id`、`approved_content_hash`、`signature`。保留 `proposal_id`、`dedupe_key`、`source_report`、`priority=P2`、`risk_level=low`、验收 JSON 块、`<!-- acceptance: ... -->` 标记块（`verification_mode=code`，`risk_level=low`）与评审摘要（reviewer/rationale/scores 原样，仅作上下文）。
- **自动决策对象**：`{proposal_id, dedupe_key, priority:'P2', risk_level:'low', domain, triage_ref, l0_ref, auto_day, created_day, mode:'canary'|'on', content_hash, decided_at}`。`content_hash` = `approvedContentHash` 同公式（对 `{proposal_id,title,source_report,priority,dedupe_key,merged_acceptance_criteria}` 规范 JSON 取 sha256），仅作内容完整性/可追溯锚，**字段名不叫 `approved_content_hash`**，不配 `approved_at`/`key_id`/`signature`。
- 任何字段/开关/白名单/日帽/平台校验不满足 → 停在 L2 人工待确认，不自动降格/不绕过。

### 4.2 审计、事件、索引与失败恢复

- **事件**：只复用既有 `PATROL`（`EventRecord`；不新增事件词/schema）。事件 `actor='daemon:auto-l3'`（**显式写值**，不沿用 L2 的 `deps.auditActor`，不是 LEAD-0/制作人）；`note` 形态：
  `intent=proposal-auto-create;class=proposal;auto=l3;proposal=<id>;dedupe=<64hex>;triage_ref=<相对路径>;mode=canary|on;auto_day=<date>;created_day=<date>;content_hash=<64hex>;decided_at=<ISO>`
  （清洗分号/换行、长度有界；不含密钥/宿主路径/审批 actor）。`failed`/`skipped` 不落 `PATROL`。
- **索引**（`daemon_kv`，沿用既有键，不新增表）：`proposal.seen.<dedupe_key>` 与 `proposal.<proposal_id>` 同写一份 JSON，含 L2 已有字段 + L3 附加字段：`state:'ticket-created'`、`issue_id`、`triage_ref`、`decided_at`、`proposal_id`、`dedupe_key`、`priority:'P2'`、`risk_level:'low'`、`domain`、`created_by:'l3-auto'`、`actor:'daemon:auto-l3'`、`auto_mode`、`auto_day`、`created_day`、`content_hash`；**不写** `approved_at`、`key_id`、`approved_content_hash`。
- **索引写入与读取异常**：读取异常 fail-closed（不建单 + hold/告警）；写入异常按下方恢复路径处理。
- **建单成功但索引/PATROL 写失败（M4 + v3 D3）**：
  1. 网关 `issues.create` 成功并拿到 `issue_id` 后，立即尽力落 `proposal.auto.pending.<proposal_id>`（`{issue_id, index_written:false, patrol_written:false, auto_day, created_day, content_hash}`）；同时写结果文件/日志，缺一不可（若 kv 也失败，至少记录结果文件与 ALERT，并由平台二次校验兜底发现）。
  2. **本拍失败即停（fail-stop）**：任一索引/PATROL 落账失败（或 pending 占位写失败）时，当拍立即中止，**后续 item 不再处理**（不记 skip、不标 `done`）；`proposal.auto.run.<date>` 保持 `running`，下拍从 pending 恢复开始。
  3. **pending 计入日帽**：仍存在的 `proposal.auto.pending.<proposal_id>` 占位按 §3.4 计入 `created_day`/`auto_day` 帽统计（与索引取并集），因此下拍/重启恢复期间即使已建单未写索引也不能突破 canary 1/on 3 硬帽（本拍停 + pending 计帽双保险，取更严）。
  4. 索引写成功→置 `index_written=true`；否则保留 pending，**绝不重复建单**。下一拍先处理 pending：用平台二次校验/已知 `issue_id` 确认票据存在，补写索引（幂等，已存在不覆盖）并标记；不再调用 `issues.create`。
  5. `PATROL` 写成功→置 `patrol_written=true` 并清除 pending；写失败则告警并保留 pending，下拍仅补写一次审计（以 `patrol_written` 为准；若进程在写审计与置位之间崩溃，允许至多一次审计重复，换取**建单 at-most-once**；审计 at-least-once 可接受并记录）。
  6. 单 item 恢复失败同样计入 `proposal.auto.attempt.<proposal_id>` 重试上限（3 次）；达上限标 `retry-exhausted` + 告警并计入当日 `done`，防无限循环。失败路径不得把 `state` 写成成功索引；不得重复 `PATROL`/重复建单。
- **回执/日志**：见 §2.2；拒绝/跳过只记原因码（不含原文）；建单成功写 `created` 结果与日志。
- **幂等与失败语义**：网关成功后才写索引；建单失败不写索引/不落 PATROL，下一拍同键重试；PATROL 落账失败不回滚已建单（与 L2 同，`consumer.ts:361-367`）；写索引失败时保持已建单事实，下一次由平台二次校验发现并补跳，不重复建单。

### 4.3 与 L2 共用建单函数与锁

- 把 `consumer.ts` 中「开关/kill → 读文件/校验 → 幂等索引 → 平台二次校验 → 日帽（含 pending 占位）→ writeMode 闸 → `platform.issues.create` → 索引 → PATROL」拆为共享 `materialize` 函数（`control/proposal-import/materialize.ts`，新建、<600 行）；L2 传入手工 `approval` 上下文，L3 传入 `auto` 上下文，二者同一 `issues.create` 形状、同一 `level=0/初始态新单/不 assign 不 approve`、同一整行平台校验。
- 同一互斥锁（`inFlight`）由组合面持有：`check()` 内先 L2 人工消费、再 L3 扫描；若 L2 已处理完请求并建单，索引即时生效，L3 同拍即跳过同键；L2 当前/待处理包含但未成功的同 `proposal_id` 也跳过（§3.3）。`proposalAutoCreate` 变为枚举后，**L2 的人工消费不再要求 `===false`**（改为合法枚举且交叉开关满足即可；L2 仍必须签名审批）；非法 `true` 在配置解析期 fail-closed。

## 5. 配置（M6 修订）

| 键 | 类型/值域 | 默认 | 作用/说明 |
|---|---|---|---|
| `proposalAutoCreate` | `false\|canary\|on`（YAML 未引号写 `false`/`canary`/`on` 均可；建议加引号） | `false` | L3 三档开关。兼容现有 bool `false` 归一 `'false'`；裸 `false`（boolean）与字符串 `'false'` 均归一；`canary`/`on` 接受；bool `true` / 字符串 `'true'` / 其它值 => `CONFIG_INVALID` 拒启（不猜、不当作 on） |
| `proposalProgram.enabled` | bool | `false` | 总闸；false 时 L2/L3 均不动作 |
| `proposalProgram.l2` | bool | `false` | L2 子闸；L3 要求为 true（L3 建立在 L2 同路径上） |
| `proposal.import.enabled` | bool | `false` | 通道闸；L3 要求为 true（L2 关闭时 L3 不独立运行；回 L2 = 关 `proposalAutoCreate`，不是关通道） |
| `daemon_kv proposal.kill` | 仅缺省/空串/`false` 视为未置位；其余（含 `1`/`0`/未知态）fail-closed 已置位 | 未置位 | 停新 L2 建单 + 新 L3 自动建单；热生效；不杀在途、不删已建。**删除原 `proposalProgram.killSwitch` 配置键**：该键当前代码不存在，统一只保留 kv `proposal.kill`；文档口径与现有 `isProposalKillEngaged`（缺省/空串/false 未置位）对齐，不改既有 L2 语义 |
| `daemon_kv proposal.auto.hold` | 新增 kv 状态（仅缺省/空串/`false` 未置位；其余含 `1`/`0`/未知态 fail-closed） | 未置位 | **仅停 L3 自动入口**，热生效，L2 人工继续；用于指标降级/临时停自动而不关 L2（无需重启） |
| `proposalProgram.autoCreateDailyCap` | int 0..3 | `3` | 全局自动建单日帽；`canary` 有效帽仍硬 ≤1；`on` ≤3；0=禁用 |
| `proposalImport.p0DailyCap` / `p1DailyCap` | int 0..100 | `1`/`2` | L2 人工日帽，独立于 L3 |
| `proposalL3.trigger` | `posts\|ready\|manual` | `posts` | 触发模式（§2.2）；非法值 `CONFIG_INVALID` 拒启 |
| `proposalL3.runAfter` | `HH:MM`（00:00–23:59） | `09:00` | 每拍扫描的最早本地时刻（之后每拍均可触发） |
| `proposalL3.timezone` | IANA 时区（`Intl` 校验） | daemon 本地时区 | 触发/日界/`created_day` 时区；建议固定公司时区 |
| `proposalL3.settleSeconds` | int 0..3600 | `60` | 文件 mtime 稳定等待，防半成品 |
| `proposalL3.graceMinutes` | int 0..720 | `60` | **文件出现后**等待稳定的上限；无文件不启动计时、不 blocked |
| `proposalL3.maxLagDays` | int 0..30 | `3` | 允许迟到的最大本地日历日差；超出记 `stale`、不自动建单、交 L2 人工 |
| `proposalL3.domainAllowlist` | 分号/逗号清单，token `^[a-z][a-z0-9-]{0,31}$`，须 ∈ 允许枚举，不得含硬禁止域或 `other` | `docs,tests,readonly-ops,scripts,config-ops,observability` | L3 显式安全域白名单；改动需重启/批准 |

- **解析细节与既有代码变更**：`parseScalar` 会把裸 `false` 变 boolean、`canary`/`on` 留字符串；需在 `config.ts` 为 `proposalAutoCreate` 做归一/校验并覆盖裸写与引号写法、bool `true`、`'true'`、未知串；`config-types.ts` 类型改枚举、默认 `'false'`；同步更新所有 `=== false` 判断与 L2 既有测试（原 `proposalAutoCreate:true` 测试由「不动作」改为「启动拒启」，属有意变更，在文档/测试写明）。补 `proposalProgram.autoCreateDailyCap` 与 `proposalL3.*` 的缺省/解析/交叉校验（禁止域交集、`other`、时区 `Intl`、白名单 token 非法均 `CONFIG_INVALID`）。
- **交叉开关逻辑**：L2 人工面装配/动作条件 = `program.enabled && l2 && import.enabled`（+ 合法 `proposalAutoCreate` 枚举；Kill 未置位在消费时检查）。**关键**：`wireProposalImportFromServe`/`resolveProposalImportApprovalKeys` 的密钥装载/面启用条件改为该 **L2 面条件**，不再绑定 `proposalAutoCreate===false`（否则切 canary/on 后 L2 人工审批密钥不装载、人工路径恒 fail-closed）；L3 不要求审批密钥，但 L2 面仍按既有规则装载/拒启。L3 自动面额外要求 `proposalAutoCreate ∈ {canary,on}` 且 `proposal.auto.hold` 未置位。缺省全关：`serve-wire.ts` 返回 `undefined`，零读取/零日志/零建单；`canary/on` 且 L2 交叉闸关闭时不装配任何动作面。
- **密钥/白名单不入 yaml**：L3 不需要审批密钥；L2 人工仍需既有受控审批密钥文件（实现复核必改 2 的生产注入链路须在 L3 启用前先修好；不属本设计新范围但列为启用前置）。
- **生产 yaml 变更流程（须单独批准单，不在本单）**：备份现有 `<rootDir>/daemon.yaml`（带时间戳）→ 改键（建议所有枚举值加引号）→ 本地 `parseDaemonConfig` 解析+交叉校验通过（不重启先验）→ 选**无在途/获授权窗口**重启（不杀活 worker；L2 首日教训：先部署/健康再放请求）→ 启后核对 health、日志无密钥/宿主路径、`proposalImport` 开关与 L3 面状态 → 记录备份/回滚点。热停优先 `daemon_kv proposal.kill=1` 或 `proposal.auto.hold`；改 yaml 生效需重启。

## 6. 入口/出口、指标与监控

- **入口（全部满足才可立 L3 canary 启用申请）**：
  1. L2 人工确认建单已运行 ≥2 周（生产 2026-12-21 启用首单，至 2027-01-04 满 14 日；考虑 12-21 首日 L2 缺陷/3 张坏单的记档是否计事故由制作人裁定，保守可把稳定起点算在 12-24 批次后，对应批点 2027-01-06）；
  2. 连续 2 周人工建单零事故（重复 0/越权 0/坏单不再新增；首日 1896–1898 的受控清理须已有处置结论）；
  3. 幂等/去重/平台二次校验/失败不写索引/互斥锁/日帽/迟到触发测试通过；L2 复核必改 1/2 已完成；
  4. L1 已能输出可信 `domain` 字段（§3.2；否则 L3 全 skip，无意义）并经独立复验；
  5. 制作人明确批准 `canary`（含首次开启与 caps/白名单/触发模式/`maxLagDays` 确认）；生产 yaml 按 §5 备份+校验+窗口重启。
- **L3 canary**：`proposalAutoCreate=canary`，仅 P2-low + 白名单域，≤1/日，观察 ≥7 个自然日（自有自动建单记录起算）。出口：自动建单成功且重复 0、垃圾单 0、制作人否决 0、无越权/事故；triage→建单延迟可观测；`新单` 可被现有流程正常消费（抽检至少 1 张走 DISPATCH/验收流程）→ 制作人批 `on`。
- **L3 on**：`proposalAutoCreate=on`，≤3/日；仍 P0/P1/非 P2/非 low/禁止域永不自动。稳定 ≥4 周后方可评估 L4（本设计不涉及 L4）。
- **时间表（建议，待批）**：L2 ≥2 周 → 2027-01-04/06 可提交 L3 canary 申请 → canary ≥7 日（最早约 2027-01-07 起跑，满 7 日至 01-14）→ 制作人批 `on`（最早约 2027-01-14/15）；任一步不达标顺延，不自动升级。
- **监控脚本交付物（M8）**：`scripts/ops/proposal-auto-monitor.mjs`（**只读**：只读台账/索引/结果文件/日志，不写平台/kv/公司目录，不调 LLM，输出不含密钥/宿主路径；支持 `--company`/`--now`/`--json` 以便复算与确定性回放）。每日由只读脚本从台账/索引/报告复算，canary 期每日、on 期每周复盘：

| 指标 | 定义/可复算查询口径 | 目标/越线动作 |
|---|---|---|
| 自动建单数 | 按 `created_day` 与 `auto_day` 分别统计 `created_by='l3-auto'` 的唯一 `proposal_id`；分 mode | 与日帽对照；超帽即告警/停 |
| 跳过原因分布 | 结果/索引中 `skipped[].reason` 按原因码计数（含 `white-list-domain-missing`、`stale-exceeds-maxlag`、`auto-daily-cap`、`platform-double-check-unavailable` 等） | 非帽因失败连续 2 日 >0 告警 |
| 自动转单率/消费率/否决率 | 自动转单率=`auto-created/当日 eligible(P2-low 白名单通过)`，并单列 `auto-created/adopt`；消费率=自动建单 7 日内进入 DISPATCH 比例、14 日内 CLOSE 比例；否决率=14 日内退回/否决/认定无价值占比 | 消费率 7 日进入 <50% 或 on 否决率滚动 7 日 >10% → 降级并告警；canary 1 张否决即停 |
| 重复建单 | 同 `proposal_id`/`dedupe_key`/内容重复建单数（平台二次校验命中+索引状态对账） | 硬门槛 0；出现即 `proposal.auto.hold`/kill + 告警 + 复核 |
| 失败/阻断 | `result` 中 blocked/failed/retry-exhausted、日帽触发、索引/PATROL 写失败、告警数 | 连续 2 日 blocked 或失败重试耗尽→告警；无人值守不可静默 |
| kill/hold 状态 | `proposal.kill`、`proposal.auto.hold` 当前值/未知态、置位时刻与原因（只读展示） | 未知态 fail-closed 告警；清除需授权留痕 |
| 事故数 | 重复/越权/错误关单/伪造审批/越界改动 | 硬门槛 0；任一 → kill/hold false + 制作人复核 |

- **自动降级规则**：
  - **机器即时硬降级**（L3 消费者自身可判定并落 kv）：检测到重复（二次校验/索引冲突异常）、日帽越界、索引读异常、平台重复命中且索引不一致、写态闸拒绝连续异常 → 写 `proposal.auto.hold`（value 含原因/时刻，只停 L3 自动；L2 人工不受影响），并在结果/日志 `[ALERT]`；恢复需制作人/Lead 授权清 hold 并记审计字段（原因/授权人/时刻）。
  - **指标越线降级**（每日只读复算脚本产出报告；越线由授权操作写入 `proposal.auto.hold` 或经批准降配置）：`on` 否决率/垃圾单 >10% 或消费率低于基线 → 降为 `canary`（有效帽 1）；canary 出现任何否决/重复/事故 → 直接 `false`（关 `proposalAutoCreate`，重启生效）或 hold 热停，等制作人复核。任何自动降级只降不升；升级永远需制作人书面批准。

## 7. 实现清单与验收标准（另立实现单；本单不写代码）

> 规模门禁：每文件 <600 行；`run.ts` 当前 599 行、`runtime.ts` 596 行——**不新增行**到这两文件，L3 调用并入现有 `proposalImport?.check()` 组合面（`run.ts:528`），接线继续走 `runtime.ts:315` 的 `wireProposalImportFromServe`。

### 7.1 文件/函数改动清单（含 v3 D1 行预算）

> **行预算铁律**：每文件 <600 行（`BC-S2`，`validation.ts`/`proposal-review*.mjs` 不在基线）。**v3 硬拆**：`validation.ts` 现有 573 行，只允许 ≤+15 行的小幅增量，不再塞入严格解析器/`analyzeAuto`/`buildAutoDescription`；`proposal-review.mjs`（553 行）与 `proposal-review.test.mjs`（512 行）的新增逻辑/用例拆到新 helper/测试文件。下面每个新增/改动文件均标注预计行数与不过 600 的理由；AC-22 须附 `wc -l` / boundaries gate 证据。

| 文件/函数 | 预计行数（含理由/不过 600） | 改动 |
|---|---|---|
| `control/proposal-import/types.ts` | 127→约 175（仅常量/类型，无逻辑堆叠；<600） | 新增 `ProposalAutoCreateMode='false'|'canary'|'on'`、`ProposalAutoDeps`/`Outcome`、`AUTO_ACTOR='daemon:auto-l3'`、`PROPOSAL_AUTO_HOLD_KV_KEY='proposal.auto.hold'`、`PROPOSAL_AUTO_RUN_PREFIX='proposal.auto.run.'`、`PROPOSAL_AUTO_PENDING_PREFIX='proposal.auto.pending.'`、`PROPOSAL_AUTO_FIRST_SEEN_PREFIX='proposal.auto.firstSeen.'`、默认白名单/禁止域/枚举常量、`TriggerMode='posts'|'ready'|'manual'`；`ProposalImportSwitches.proposalAutoCreate` 改为枚举 + auto 开关 |
| `assembly/serve/config-types.ts` | 445→约 470（纯类型/缺省字段；<600） | `proposalAutoCreate` 类型改枚举（默认 `'false'`）；`proposalProgram.autoCreateDailyCap:3`；`proposalL3:{trigger,runAfter,timezone,settleSeconds,graceMinutes,maxLagDays,domainAllowlist}` 缺省值；**不新增** `proposalProgram.killSwitch` |
| `assembly/serve/config.ts` | 496→约 590（解析/拒启逻辑集中且只增必算分支；距 600 留 ≤10 行余量，若超则把 `proposalL3.*`/枚举解析抽 `config-proposal-l3.ts`） | 解析 `false`/`canary`/`on`：bool false 与字符串 `'false'` 归一、bool `true`/`'true'`/非法串 `CONFIG_INVALID`；解析 cap 0..3、trigger、runAfter、timezone（Intl）、settle、grace、maxLagDays、allowlist；禁止域交集/含 `other`/非法 token 拒启；新增解析/拒启测试（裸写与引号写法） |
| `control/proposal-import/l3-auto.ts`（新） | 约 380（解析约 140 + 资格/枚举约 100 + `analyzeAuto` 约 60 + `buildAutoDescription` 约 70 + 常量/导入；纯函数零 IO，天然可拆测试；<600） | **承载 D1 迁出的全部 L3 纯逻辑**：严格解析 `parseStrictTriageForAuto`/`parseStrictL0ForAuto`（全行严格、非对象/坏行不跳过、全量重复扫描、整日 blocked）；`evaluateAutoEligibility({item,l0,merged,config})` 硬门槛/白名单/mechanical/验收（v3 非空数组口径）/原因码；`analyzeAuto`（不读 approvals/不验签）；`buildAutoDescription`（仅 `## 自动建单（L3）`）；L1 `domain` 枚举/必填规则；复用 `validation.ts` 的 `mergeAcceptance`/`approvedContentHash`/`hasHostPath` |
| `control/proposal-import/validation.ts` | 573→≤588（仅 +≤15 行：`TriageItem`/`parseTriage` 保留 `domain/date/status/mechanical`；`analyzeProposal`→导出别名 `analyzeManual`；`buildDescription`→导出别名 `buildManualDescription`；**净新增近似 0，坚决不迁入 L3 严格解析/自动分支**，<600） | 保留 L2 原语与人工行为；`approvedContentHash` 公式不变；导出供 `l3-auto.ts` 复用的纯函数；L2 回归不变 |
| `control/proposal-import/materialize.ts`（新） | 约 300（从 `consumer.ts` 392 行抽建单共用段约 200 + pending 恢复/帽统计含 pending 约 60 + 类型约 40；<600） | 共享建单函数：索引读写、平台二次校验（整行精确 `proposal_id`、**不可用 fail-closed**）、writeMode、`issues.create`、索引写入、PATROL note（actor 显式 `daemon:auto-l3`）；L2/L3 分上下文；建单成功后 pending 恢复（索引/PATROL 补写、不重复建单、写失败 fail-stop 信号返回给调用方）；日帽统计含 pending 占位；不含密钥/签名生成 |
| `control/proposal-import/l3-trigger.ts`（新） | 约 420（门控/触发选择约 130 + settle/grace/firstSeen 约 70 + per-date 幂等约 50 + 逐项调度/retry/结果文件约 120 + 类型约 50；<600） | **承载 D1 的扫描/触发/幂等**：`createProposalAutoFace(deps)` 的 `check()`；门控（§5 交叉开关 + kill + hold fail-closed）；`posts/ready/manual` 最新未处理选择、`maxLagDays`/`stale`、settle/grace（无文件不 blocked；`proposal.auto.firstSeen.<date>` 持久化首见）；严格解析调用 `l3-auto`；`proposal.auto.run.<date>`（含 `triage_sha256`）幂等；日帽（委托 `materialize` 含 pending）；逐项判定与重试计数；L2 同拍同提案跳过；调用共享 `materialize`；写失败 fail-stop 本拍；结果文件/日志/告警；硬异常写 hold |
| `control/proposal-import/channel.ts` / 新 `proposal-auto-io.ts` | channel 118→约 125（<600）；新文件约 180（安全读/原子写/校验各自小函数；<600） | L3 安全读/原子写 helper：`realpath`/逐级 `lstat` containment、目录/文件非符号链接、属主、mode 禁组其他写、大小有界；文件名日期=`date`、triage/L0 日期一致；就绪/控制文件校验；结果文件原子写 0600（不改 L2 请求/审批通道契约） |
| `control/proposal-import/serve-wire.ts` | 136→约 155（组合面接线；<600） | 装配组合面：`check()` 先 L2 人工后 L3 自动（共享锁，覆盖同拍同提案）；默认 `false` 返回 `undefined` 零副作用；`canary/on` 且 L2 交叉闸关不装配动作面；**密钥装载/启用条件改为 L2 面条件** `program.enabled && l2 && import.enabled`，不绑定 `proposalAutoCreate===false`；L3 不要求审批密钥；`ServeProposalImportConfigLike` 增加新键 |
| `control/proposal-import/consumer.ts` | 392→约 330（抽出建单共用段后净减；<600） | 保留 L2 人工语义；`switchesOn` 改为合法枚举闸（不再硬要 `===false`）；调用 `materialize`；平台二次校验精确匹配回归；L2 索引/note 不回归；`isProposalKillEngaged` 口径与文档对齐 |
| `control/proposal-import/index.ts` | 7→约 15（导出 only；<600） | 导出 auto 面/类型/严格解析器（维持边界） |
| `scripts/ops/proposal-review.mjs` | 553→≤590（只加 `import` 与 `domain`/`ready` 接线 ≤+35 行；**校验/就绪写文件逻辑外移**；<600） | L1 `--prepare` worksheet 增加 `domain` 留空占位；`--finalize` 调用 helper 校验/写 `triage` 与可选 `.ready`；不承载枚举表/文件原子写实现 |
| `scripts/ops/proposal-review-domain.mjs`（新 helper） | 约 160（枚举/allowlist/token/宿主路径校验 + `.ready` 原子写 + 参数解析辅助；纯函数 + 小 IO；<600） | 承载 `proposal-review.mjs` 新增逻辑，避免 553 行主脚本逼近/超过 600；供 `proposal-review.test.mjs` 与新测试直接引用 |
| `scripts/ops/proposal-review.test.mjs` | 512→≤570（仅改既有用例对 `domain`/`ready` 的接线断言 ≤+58 行；<600） | 既有 L1 回归与基础 `domain`/ready 用例；新增细粒度枚举/拒启/旧 triage 兼容用例放独立文件 |
| `scripts/ops/proposal-review-domain.test.mjs`（新测试） | 约 220（独立覆盖 D2/L1 新契约；<600） | `adopt` 缺/非法 `domain` 拒 finalize、`pending-info/reject` 可空、`other`/禁止域不推断放行、`.ready` 内容哈希/原子写、旧 triage 兼容 |
| `docs/quality/proposal-import-l2.md` | 322→约 340（文档；<600） | **D2 同步**：§2.1.6（第6条，L2 动作条件=合法枚举 `false|canary|on`，不再绑定 `===false`；保留「默认 false；L2 人工路径不因 L3 开启而放宽」）；§8.2 配置表（`proposalAutoCreate` 改枚举 `false|canary|on`，默认 `false`，bool `false` 兼容，bool `true`/`'true'`/未知串拒启=有意变更）；§5 dry-run 输出/退出码口径同步枚举（`true` 从不动作改为非法/unsafe 拒绝）；§8.4/§8.5 启用与 canary 步骤同步（L2 启用默认保持 `false` 或合法枚举，L3 由 `canary/on` 另开；密钥装载按 L2 面条件） |
| `docs/quality/proposal-review.md` | 文档（<600） | L1 `domain` 冻结枚举、`adopt` 必填/校验、worksheet 留空、`--finalize` 拒绝缺失/非法、`triage` 写入、`ready` 文件说明；`schema_version` 仍 `proposal-review-v1` |
| `scripts/ops/proposal-auto.mjs`（新，只读 dry-run） | 约 260（只读回放；<600） | 给定 `--company/--triage/--l0/--date/--mode/--seen/--now` 重算资格、白名单、去重、帽，输出 would-create/skip 原因（仅 `proposal_kind='ops'` 可建：`feature`→`proposal-kind-feature`，缺失/未知→`proposal-kind-unrecognized`，对齐 `l3-auto.ts:297-300`）；不写平台/台账/kv/公司目录，不调 LLM；供 canary 演练 |
| `scripts/ops/proposal-auto-monitor.mjs`（新，只读） | 约 280（只读指标；<600） | 输出 §6 指标：自动建单数（按 created_day/auto_day）、跳过原因、重复、失败/blocked/retry-exhausted、日帽触发、索引/PATROL 写失败、kill/hold 状态；只读、无密钥/宿主路径 |
| 测试：`apps/daemon/test/v2/control/proposal-import-auto.test.ts`（约 430）、`-wiring.test.ts`（约 300）、`scripts/ops/proposal-auto.test.mjs`（约 240）、`proposal-auto-monitor.test.mjs`（约 220）、config/ops 相关新用例 | 各文件均 <600；按主题拆分，避免单测文件膨胀 | 按下方 AC 全量覆盖；无 skip/only/空断言；既有 L2 28 例与 config/gateway/control 回归全绿 |

### 7.2 验收标准（编号 AC + 证据，M8）

> 证据统一要求：命令/用例 → 预期 exit/断言 → 证据落点（实现单附测试/命令输出摘要；生产只读核验附脱敏摘要，不含宿主路径/密钥）。`T`=单测，`I`=集成/fake 平台，`D`=dry-run，`P`=生产只读核验。

| AC | 场景/要求 | 方法 → 预期 | 证据 |
|---|---|---|---|
| AC-01 | 默认关零副作用 | 配置缺省/`false` → `wireProposalImportFace` 返回 undefined；无文件读取/日志/建单/索引（T/I） | 单测断言零 IO + 集成日志空 |
| AC-02 | 配置解析与拒启 | 裸/引号 `false`/`canary`/`on` 通过；bool `true`/`'true'`/未知串/`cap=4`/坏时区/白名单含 `security` 或 `other`/禁止域交集 → `parseDaemonConfig` 拒启并明报（T） | 配置测试 exit=0；拒启用例断言抛错 |
| AC-03 | 迟到 triage（生产时间线 fixture） | 复现 12-20/21/22/23/24 时间线：`runAfter=09:00` 每拍扫描，12-22 15:05 处理 12-21（滞后 1）、12-23 10:17 处理 12-23、12-24 10:05 处理 12-24；`D` 当日无文件不 blocked/不告警（T/I） | fixture 测试 + 结果文件 |
| AC-04 | 无文件=常态 | 目录为空/仅旧 done 文件 → 无 blocked、无 `[ALERT]`、无结果告警、无建单；下一份 triage 出现即可处理（T/I） | 单测/集成断言 |
| AC-05 | `maxLagDays` 边界与 stale | `date相差=maxLagDays` 可处理；>`maxLagDays` 记 `stale-exceeds-maxlag`、不建单、告警、不回头补更早日期（T/I） | 单测 + dry-run 输出 |
| AC-06 | 跨零点/时区/DST/停机多日 | 配置时区与宿主不同、DST 跳变/回拨、跨日运行、连续多日停机重启：仅处理最新合法候选、不爆发、不重复、不因整点漏单；`proposal.auto.run.<date>` 幂等（T/I） | 时区/时钟注入测试 + 结果文件 |
| AC-07 | 触发模式 | `posts/ready/manual` 各自候选集；无 ready/控制文件常态；坏/哈希不符 ready、坏控制文件 blocked+告警（T/I） | 模式单测 |
| AC-08 | 半成品/settle/grace | mtime 太新等待不标 done；文件出现后超 `graceMinutes` 仍不稳定 → blocked+告警；无文件不计时；首见时刻 `proposal.auto.firstSeen.<date>` 持久化，重启/停机后计时不重置（T/I） | settle/重启测试 |
| AC-09 | `domain` L1 契约与旧 triage | 旧 triage 无 `domain` 全 skip（`white-list-domain-missing`）+ 留痕；新 triage `docs/tests/readonly-ops/scripts/config-ops/observability` 通过；`adopt` 缺/非法 `domain` 被 `proposal-review.mjs --finalize` 拒绝；`other`/禁止域拒；不得推断（T/I） | `proposal-review.test.mjs` + L3 单测 |
| AC-10 | L0/L2 hash 不受影响 | `proposal-format.md`/L0 无变更；`approvedContentHash` 用既有公式复算既有 L2 审批 hash 不变；L2 既有 28 例全绿（T/I） | hash fixture + 回归输出 |
| AC-11 | 严格 L0/triage 解析 | 任意非空坏 JSON/非对象/坏字段/缺配对/日期不一致/重复键 → 整日 blocked；坏 L0 行不静默跳过；批内重复按 skip/冲突 blocked；全量扫描（T） | 解析器单测 + 故障注入 |
| AC-12 | 文件安全与泄露 | 符号链接（含中间目录）、属主/mode 过宽、超长、日期文件名不匹配、缺 L0、L0 坏行、结果文件 0600 原子写；结果/日志/描述无密钥/宿主路径/原始坏行（T/I + P） | 故障注入 + scan 结果 |
| AC-13 | 去重/重复/整行边界 | 索引命中、批内重复、`PROP-...-2` vs `PROP-...-20` 整行精确不误命中、平台二次校验命中补跳不建第二张、跨报告同键只建一次（T/I） | 单测/集成 |
| AC-14 | 平台二次校验不可用 | `issues.list` 抛错/不可用 → `platform-double-check-unavailable` fail-closed，不建单 + 告警，不退化为仅索引（T/I） | 集成测试 |
| AC-15 | 日帽口径与 L2 独立 | canary=1/on=3/配置 0/3 上限；按 `created_day` 与 `auto_day` 取严统计；过滤 `proposal.auto.*`/`seen`/`import`；**仍存在的 `proposal.auto.pending.*` 占位计入帽**；唯一 `proposal_id` 去重；L2 人工日帽不混算（T/I） | 帽测试 + 查询 fixture |
| AC-16 | L2/L3 同拍同提案 | L2 当前/待处理同 `proposal_id`（含 L2 验签/权限失败终止）→ L3 本拍 skip（`l2-pending`/`l2-handled`）；L2 成功建单后 L3 索引跳过；L2 失败后下一拍按条件可接管（T/I） | 组合面集成测试 |
| AC-17 | 建单成功但索引/PATROL 写失败 | 索引写失败→pending 保留、**本拍 fail-stop（后续项不处理）**、下拍补写索引、不重复建单；PATROL 写失败→下拍补审计至多一次重复、不重复建单；达重试上限 `retry-exhausted` 计入 done + 告警（I） | 故障注入集成 + 结果/指标 |
| AC-18 | 重启中断/重试/幂等 | 建单前/后崩溃注入、`proposal.auto.run.<date>=running` 恢复、失败不写索引、装单成功不重复、triage 重跑改写 hash → 告警+需人工复位（T/I） | 崩溃注入 + 集成 |
| AC-19 | 描述/审计/索引自动语义 | 自动描述仅 `## 自动建单（L3）`，无 `## 人工确认`/`approved_at`/`key_id`/`approved_content_hash`/`signature`；保留必需字段与验收块；`PATROL` actor 显式 `daemon:auto-l3`（不沿用 `deps.auditActor`），failed/skipped 不落 PATROL；自动索引无 `approved_*`/`key_id`（T/I） | 逐字段断言测试 |
| AC-20 | kill/hold 与未知态 | kill/hold 缺省/空串/`false` 未置位；`1`/`0`/未知态 fail-closed；hold 仅停 L3、L2 人工仍建；kill 两路停；清除需授权留痕；默认关与 canary/on 下密钥装载条件正确（T/I） | 集成测试 + 配置测试 |
| AC-21 | dry-run 与监控只读 | `proposal-auto.mjs --company/--seen/--now` 历史 triage 只读回放（当前无 domain 全 skip）；`proposal-auto-monitor.mjs` 输出 §6 指标且只读零写入；输出无宿主路径/密钥（D/P） | dry-run 输出 + 只读核验 |
| AC-22 | 全量门禁 | `bun run test`、`bun run typecheck`、`node scripts/guards/boundaries.mjs`、`node scripts/ops/precommit-gate.mjs` 全 exit 0；无 skip/only/空断言；新增/改动文件 `wc -l` 均 <600（含 `proposal-import-l2.md` 同步已落盘）（T/I） | 命令输出留档 |
| AC-23 | D3 失败路径硬帽（补） | cap=1，首项建单成功但索引写失败→当拍立即停止、次项不得建单（不标 done/保持 running）；pending 计入帽；下拍/重启先补写索引（幂等不覆盖）并清 pending，平台票据仅 1 张、不重复建单、日帽不超 1；PATROL 写失败同样本拍停止（I + 重启注入） | 故障注入集成 + 结果/监控指标 |

### 7.3 不破坏 L2 人工路径

- L2 请求/审批/验签/回执/`proposal.import.lastSeenId`/P0-P1 日帽/`intent=proposal-import` note/索引形状保持；仅放宽 `proposalAutoCreate` 枚举闸、拆共享函数与拆分描述分支；默认关行为零变化。实现单须引用本文章节号与 §1.2 不做边界，并跑 §7.2 AC-22 全部门禁。
- **canary 演练**：先 dry-run 历史 triage（当前无 domain 应全 skip）；构造 fixture 覆盖迟到 triage 时间线、P2-low 通过、超帽、重复、坏文件、`maxLagDays`、时区/DST；staging/fake 正向建单 + 索引 + PATROL + 结果回执；演练 kill/hold 热停与重启后状态保持；确认无密钥/宿主路径泄露。

## 8. 回滚与演练

### 8.1 回滚路径（逐级可退回，不动代码/不删数据）

1. **只停 L3、保留 L2 人工（热，推荐日常降级）**：置 `daemon_kv proposal.auto.hold=1`（仅 L3 停，L2 人工继续；无需重启）。
2. **关回 L2（配置）**：`proposalAutoCreate=false`（或 `canary`），备份 yaml → 校验 → 受权窗口重启（配置启动装载，不热重载；重启另单批准）。
3. **全停新建单（热）**：`daemon_kv proposal.kill=1`（停 L2 人工与 L3 自动的新入口；未知态 fail-closed）；或 `proposal.import.enabled=false`（通道关，需重启）。
4. **总闸**：`proposalProgram.enabled=false`（需重启）；已建单/在途单按正常流程收口。
5. **已建单/索引/审计**：不删除、不关闭、不改写历史；保留 `proposal_id`、`proposal.*` 索引与 `PATROL`；在途单不杀，由人工/常规流程处置；索引保留使恢复后不会重复建单（同键仍跳过，需人工确认是否复用/作废）；`proposal.auto.run.<date>` 可留审计，重新启用同日期需人工复位并留痕。
6. **回退后验证**：确认无新自动建单、L2 人工不被误停（hold 场景）、kill 场景两路均停、结果/日志显示停止原因；已建单/索引/审计仍在。

### 8.2 演练清单（启用前/每次升档前）

- [ ] `proposalAutoCreate: false` 默认关启动：`proposalImport` 组合面 `undefined`，零读取/零建单/零索引。
- [ ] 非法配置（`true`/`'true'`/未知串/`autoCreateDailyCap=4`/时区坏/白名单含 `security` 或 `other`/`trigger` 非法）→ `parseDaemonConfig` 拒启并明报，不静默降级。
- [ ] dry-run 历史 triage + L0：无 `domain` 全 skip 并给出 `white-list-domain-missing`；构造 fixture 下 P2-low 域通过、P0/P1/medium/high/禁止域/`other` 不通过。
- [ ] 迟到 triage 演练：复现 12-21 15:05/12-23 10:17/12-24 10:05 时间线，`runAfter` 后每拍扫描可建；无文件常态不 blocked；`maxLagDays` 边界/stale；跨零点/DST/停机多日不爆发。
- [ ] fake/staging：canary 第 1 张建单成功（初始态新单、无 assign/approve、验收块、自动描述、PATROL actor）；第 2 张同键/重复请求跳过不建；迟到 triage 同 `created_day` 超帽 skip。
- [ ] 失败演练：网关抛错不写索引、未标 done、下拍重试；连续失败达上限告警；坏 JSON/缺 L0/坏 L0 整日 blocked 零建单；平台二次校验不可用 fail-closed；**建单成功但索引/PATROL 写失败**下拍补写且不重复建单；**cap=1 首项索引写失败→本拍 fail-stop 次项不建、pending 计入帽、重启补写后仍仅 1 张**；blocked 后文件改写仅告警不自动重评。
- [ ] 跨路径/同拍演练：L2 当前/待处理同提案（含 L2 失败）时 L3 跳过；L2 成功建单后同拍/跨拍不重复。
- [ ] 热停演练：`proposal.auto.hold=1` 仅停 L3、L2 人工请求仍可建；`proposal.kill=1` 两路均停；空串/`0`/未知值 fail-closed；恢复需显式清位并获授权留痕。
- [ ] 回退演练：`on → canary → false`（含重启窗口/备份还原/health）、确认已建单与在途单未被删/关/杀；triage 重跑改写已 done 日期触发告警并需人工复位。
- [ ] 泄露与监控检查：结果文件/日志/PATROL/描述无密钥、签名、宿主绝对路径、原始坏行；`proposal-auto-monitor.mjs` 只读输出指标正确、无宿主路径；出站过密钥扫描。

## 9. 风险与未决问题（待制作人拍板）

1. **批准点与节奏**：是否确认「L2 满 2 周（2027-01-04/06）且零事故 → 制作人书面批 canary（≤1/日、仅 P2-low）→ canary ≥7 日达标 → 再书面批 on（≤3/日）」且每档不自动升级？12-21 首日 L2 缺陷/3 张坏单是否计入「零事故」窗口，请裁定。
2. **`domain` 冻结枚举与历史回填（v3 白名单拍板点）**：是否同意 §3.2 枚举（允许 `docs/tests/readonly-ops/scripts/config-ops/observability`，硬禁止 `cross-dept/contract/permission/security/production-config/budget/organization/deployment/credentials`，`other` 默认拒绝）？**实施单前置确认**：制作人须在写代码前书面确认默认 allowlist，尤其 `scripts`/`config-ops` 是否保留；未获确认前实现默认收紧为 `docs,tests,readonly-ops,observability`。历史无 `domain` triage 是否确认全部 skip、不自动回填（需要时重跑 L1 或走 L2 人工）？是否还需排除 `tests`/`scripts`/`config-ops` 等更保守条件？
3. **日帽与计数口径**：canary 1/日、on 3/日（全局自动建单，按 `created_day` 与 `auto_day` 取严、只计成功建单、不跨日补建）是否确认？L2 人工日帽独立、L3 不占人工帽是否确认？`autoCreateDailyCap` 是否允许调小至 0（禁自动）？
4. **触发时点/迟到窗口**：默认 `trigger=posts`、`runAfter=09:00`、`timezone`=daemon 本地时区（建议固定公司时区）、`settleSeconds=60`、`graceMinutes=60`、`maxLagDays=3`、允许处理窗口内最新迟到 triage、不批量补历史，是否确认？是否需要默认启用 `ready` 信号或更晚/更早时点？
5. **无人值守失败告警渠道**：当前设计为结果文件 + 日志 `[ALERT]` + Lead/PR-1 每日巡检 + 只读监控脚本；是否需要在首期就接入现有通知/升级通道主动告警（不新增事件词的前提下另立单）？告警接收人/时限（如 blocked 30 分钟内）请指定。
6. **自动降级/恢复权限**：机器硬降级写 `proposal.auto.hold` 后，谁有权清除（制作人/Lead/授权 ops，需记授权字段）；指标越线降级由每日只读脚本出报告、经授权写 hold，是否接受，还是要求 daemon 自动写 hold（需要把指标复算纳入 daemon）？阈值（否决率 >10%、新单消费率 <50%、canary 1 张即停）是否确认？
7. **L3 与 L2 交叉开关与密钥**：L3 要求 `proposalProgram.enabled && proposalProgram.l2 && proposal.import.enabled` 且 `proposalAutoCreate∈{canary,on}`；即 L2 通道关闭时 L3 自动也不独立运行（回 L2 只关 L3 开关），是否确认？`serve-wire` 密钥装载改按 L2 面条件（不再绑定 `===false`），L3 不要求审批密钥（L2 人工仍要求）是否确认？
8. **审计 actor 命名**：事件/索引 actor 用 `daemon:auto-l3`（与既有系统 actor 风格一致），不使用 LEAD-0/制作人/`SYSTEM`；如制作人希望固定 `SYSTEM`/`AUTO-L3` 请指定（仅命名，不改语义）。
9. **`killSwitch` 配置键取舍**：本设计**删除**原 `proposalProgram.killSwitch`（当前代码不存在），统一只保留 kv `proposal.kill`；是否确认不再新增 yaml 配置键？

## 10. 修订记录（对 review M1-M8 逐项去留 + v3 delta-review D1-D3）

> 对应关系：任务 M1=review M1；任务 M2=review M2；任务 M3=review M3-M7 合并；任务 M4=review M8。所有 M 项均已在 v2 修订关闭（文档层），实现层待另立实现单按 §7 验收。

| review 项 | 去留 | 落点与处理说明 |
|---|---|---|
| M1（阻断）触发模型 | **已采纳并关闭（文档）** | §0、§1.1、§1.2、§2.2、§2.3、§9-Q4：删除「当日+09:00+10:00 blocked」硬配对；改为 `runAfter` 后每拍扫描最新未处理合法 triage（date=文件名、`date<=本地今日`、滞后≤`maxLagDays`、配对 L0、mtime settle、`proposal.auto.run.<date>` 幂等）；无文件常态不 blocked/不告警；坏 JSON/schema/缺配对才 blocked+告警；新增 `trigger=posts\|ready\|manual`（默认 posts）；超 `maxLagDays` 记 stale；补迟到时间线（12-20/21/22/23/24）、跨零点/时区/DST/停机多日测试（AC-03~AC-07） |
| M2（阻断）`domain` 最小字段契约 | **已采纳并关闭（文档）** | §0、§3.1、§3.2、§7.1、§9-Q2：冻结枚举（允许 docs/tests/readonly-ops/scripts/config-ops/observability，硬禁止 cross-dept/contract/permission/security/production-config/budget/organization/deployment/credentials，other 默认拒绝）；仅 adopt 必填、显式不推断；列出 `proposal-review.mjs`/`proposal-review.md`/`proposal-review.test.mjs`/`validation.ts` 改动；`schema_version` 保持 `proposal-review-v1` 增量可选；历史无 domain 全 skip 记原因不自动回填；评估 L2 `approvedContentHash` 不受影响、L0/`proposal-format.md` 不改；AC-09/AC-10 |
| M3（必改）`validation.ts` 复用边界/严格 L0 | **已采纳并关闭（文档）** | §2.1 严格解析器、§7.1：新增 `parseStrictTriageForAuto`/`parseStrictL0ForAuto`，保留 `date/status/mechanical/domain`，任何非空坏 L0 行/非对象/坏记录不静默跳过，全量重复扫描，整日 blocked；不冒充现有宽松 `parseL0/parseTriage`；AC-11 |
| M4（必改）日帽口径/索引过滤/同拍/平台校验/失败恢复 | **已采纳并关闭（文档）** | §3.3、§3.4、§4.2、§7.1：区分 `auto_day`/`created_day`，日帽按 `created_day` 为主且与 `auto_day` 取严；仅精确 `proposal.PROP-*` 键、`created_by='l3-auto'`、唯一 id；L2 当前/待处理同提案 L3 跳过（含 L2 失败）；平台二次校验不可用 fail-closed；建单成功索引/PATROL 写失败用 pending 补写、不重复建单、审计至多一次重复、`retry-exhausted` 计入 done；`run.<date>` 存 triage hash 并处理重跑改写；AC-13~AC-18 |
| M5（必改）审计/描述拆清 | **已采纳并关闭（文档）** | §4.1、§4.2、§7.1：拆 `analyzeManual`/`analyzeAuto`；`buildManualDescription`/`buildAutoDescription` 双分支，自动分支仅 `## 自动建单（L3）`，禁止人工审批字段/块；`PATROL` 与索引 actor 显式 `daemon:auto-l3`（不沿用 `deps.auditActor`）；自动索引无 `approved_*`/`key_id`；AC-19 |
| M6（必改）配置/开关/密钥装载 | **已采纳并关闭（文档）** | §5、§7.1、§9-Q7/Q9：`proposalAutoCreate` 裸/引号解析与 bool true 拒启；补 `autoCreateDailyCap`、`proposalL3.*` 缺省/解析/交叉校验；`serve-wire` 密钥装载/启用条件改为 L2 面条件（不再绑定 `===false`）；默认关零副作用；删除 `proposalProgram.killSwitch`（不存在）统一 kv `proposal.kill`，文档与 `isProposalKillEngaged` 空串口径对齐；hold 未知态 fail-closed；AC-01/02/20 |
| M7（必改）文件安全与配对校验 | **已采纳并关闭（文档）** | §2.1、§7.1、§8.2：`realpath`/逐级 `lstat` containment、目录/文件非符号链接、属主/mode/大小；文件名日期=`date`、triage/L0 日期一致；结果文件原子写 0600 且无原文/密钥/宿主路径；补坏 JSON、半截 mtime、符号链接、权限过宽、日期不匹配、缺 L0、L0 坏行、超长注入测试（AC-12） |
| M8（必改）AC/证据/监控/演练 | **已采纳并关闭（文档）** | §6、§7.2、§8.2：§7 测试转编号 AC-01~AC-22，逐条给命令/用例→预期→证据落点；新增只读 `scripts/ops/proposal-auto-monitor.mjs` 文件表/测试/指标口径（自动建单数、跳过原因、重复、失败、日帽、kill/hold、created_day）；补迟到 triage、索引/PATROL 写失败、时区/DST 故障注入与回滚/演练清单 |
| 建议项 1（ready 信号） | **已采纳** | `trigger=ready`（L1 `--finalize` 原子写 `.ready`）+ 纯扫描 `posts` 兜底（§2.2、§3.2） |
| 建议项 2（拍板点） | **已采纳** | §9 增加 `maxLagDays`、日帽口径、L1 枚举/历史回填、触发模式待拍板项 |
| 建议项 3（降级 hold/告警） | **已采纳** | §4.2、§6：硬降级/索引读异常/平台不一致写 hold，结果+日志告警；hold 清除需授权留痕 |
| 建议项 4（L2 UTC vs L3 本地日） | **已采纳** | §2.2、§3.4 明示口径差异，互不混算 |
| 建议项 5（yaml 引号/固定时区） | **已采纳** | §5 生产 yaml 流程建议枚举加引号、固定公司时区 |
| 建议项 6（dry-run 确定性） | **已采纳** | §7.1 dry-run 支持 `--company/--seen/--now`，只读不泄露宿主路径；AC-21 |
| 建议项 7（同日多份/缺验收原因码） | **已采纳** | §2.2 候选取最新日期且 per-date 幂等/hash 告警；§3.1/§3.2 明确 `skip:missing-acceptance-criteria` 等 skip 原因码 |

### 10.1 v3 修订（2026-12-25，按 `proposal-import-l3.delta-review.md`）

| 项 | 去留 | 落点与处理说明 |
|---|---|---|
| D1（阻断）文件行预算与 600 行门禁 | **已采纳并关闭（文档 v3）** | §2.1、§4.1、§7.1：`validation.ts`（573）只保留 L2 原语/人工分支（≤588）；严格解析/资格/`analyzeAuto`/`buildAutoDescription` 迁新 `l3-auto.ts`（约 380）；扫描/触发/幂等迁新 `l3-trigger.ts`（约 420）；共享建单 `materialize.ts`（约 300）；IO `proposal-auto-io.ts`（约 180）；`proposal-review.mjs`（553）只接线、新 helper `proposal-review-domain.mjs`（约 160）；`proposal-review.test.mjs`（512）只小改、新测试文件（约 220）；每个文件标注预计行数与不过 600 理由，AC-22 加 `wc -l`/boundaries 证据 |
| D2（阻断）L2 文档同步 | **已采纳并关闭（文档 v3）** | §7.1 新增 `docs/quality/proposal-import-l2.md` 行：明确同步 §2.1.6（第6条）、§8.2 配置表、§5 dry-run 口径、§8.4/§8.5 开关与密钥装载条件；`proposalAutoCreate` 枚举 `false|canary|on`、默认 `false`、bool `false` 兼容、bool `true`/`'true'` 拒启；保持「默认 false；L2 人工路径不因 L3 开启而放宽」、L2 文档与代码一致；`consumer`/`serve-wire` 不再绑 `===false` |
| D3（必须收口）失败路径硬帽 | **已采纳并关闭（文档 v3）** | §3.4、§4.2：索引/PATROL 写失败**本拍失败即停**（后续项不处理、不标 done、保持 running）；同时 **pending 计入日帽**（`proposal.auto.pending.*` 与索引并集按唯一 `proposal_id` 计，双保险取更严）；下拍/重启先补写索引并清 pending、不重复建单；新增 AC-23（cap=1 首项索引失败→次项不建，重启补写后不超帽不重复） |
| 澄清 1：验收字段口径 | **已采纳** | §3.1/§3.2：`item.acceptance_criteria` 必须存在且为非空数组（`[]`/缺键均 `skip:missing-acceptance-criteria`）；合并 problem/为空→`acceptance-incomplete`；字段坏→`invalid-acceptance-criteria`；L0 不单独兜底 |
| 澄清 2：`blocked` 后文件改写 | **已采纳** | §2.2：`triage_sha256` 变化仅告警 `triage-rewritten-after-blocked` 并保持 blocked，需人工复位 `proposal.auto.run.<date>` 留痕后才重评，不自动重评 |
| 澄清 3：平台整行匹配措辞 | **已采纳** | §3.3：改为「保持/抽取整行精确匹配，现 `consumer.ts:37-40` 已整行匹配，迁移不得回退子串」；回归覆盖 `PROP-...-2` vs `PROP-...-20` |
| 澄清 4：grace 首见时刻持久化 | **已采纳** | §2.2、§7.1：`daemon_kv proposal.auto.firstSeen.<date>` 持久化首见 ISO 时刻，首次发现先写再计时，重启不重置，done/blocked 后清除；AC-08 覆盖 |
| 澄清 5：默认白名单拍板点 | **已采纳** | §9-Q2：实施单前置确认默认 allowlist（尤其 `scripts`/`config-ops`），未确认前默认收紧为 `docs,tests,readonly-ops,observability`；与 D 冲突时以 D 为准 |

## 11. 实现注记（按实现单落盘；默认关，未改生产 yaml/台账/平台）

1. **代码落点（均在 `apps/daemon/src/control/proposal-import/` 与 `assembly/serve/`，每文件 <600 行）**：
   - `l3-auto.ts`：严格 `parseStrictTriageForAuto`/`parseStrictL0ForAuto`、`evaluateAutoEligibility`、
     `analyzeAuto`、`buildAutoDescription`/`autoTicketPayload`（纯函数；不读 approvals/不验签）。
   - `l3-trigger.ts`：`createProposalAutoFace(deps).check()`（`posts|ready|manual` 候选选择、`runAfter`/
     时区/日界、`maxLagDays`/stale、settle/grace/firstSeen、`proposal.auto.run.<date>` 幂等、逐项资格/
     重试/日帽、fail-stop、结果文件/日志/ALERT）；`l3-recovery.ts`：`pending` 补写恢复（不重复建单）。
   - `materialize.ts`：L3 共享索引/审计/日帽（含 pending）/整行平台二次校验/自动 actor 显式写值；
     `proposal-auto-io.ts`：固定目录安全读（realpath/逐级 lstat/属主/mode/大小）与结果文件 0600 原子写。
   - `validation.ts` 仅 +11 行（584）：保留 `domain/date/status/mechanical` 与 `analyzeManual`/
     `buildManualDescription` 别名；L2 原语与人工路径行为不变。
   - `assembly/serveconfig/proposal-l3.ts`：`proposalAutoCreate` 枚举归一/拒启与 `proposalL3.*` 校验；
     `config-types.ts`/`config.ts` 缺省与接线（`config.ts` 500 行）；`serve-wire.ts` 组合面共享互斥锁：
     先 L2 人工后 L3 自动、同拍同提案 L2 优先；默认关返回 `undefined` 零副作用；密钥装载改为 L2 面条件。
2. **实现偏差/口径注记**：
   - 默认 `domainAllowlist` 按 §5 表保留六域（`docs,tests,readonly-ops,scripts,config-ops,observability`）；
     若制作人按 §9-Q2 未确认 `scripts/config-ops`，生产启用前须在配置中收紧（不在代码静默改默认）。
   - `materialize.ts` 集中 L3 的共享建单辅助（索引值/日帽/pending/整行二次校验/审计 note/record）；
     L2 `consumer.ts` 保留既有调用路径与行为不变（同一索引键/payload/整行校验口径；未做行为重写），
     以避免触动已运行的 L2 人工路径。L3 与 L2 共享同一 `proposal.seen.*`/`proposal.*` 键与平台二次校验。
   - `trigger=ready` 的就绪文件格式为 `reports/proposals/triage-<date>.ready`：
     `{"date":"<date>","triage_sha256":"<sha256(triage 文件文本)>"}`（0600/禁组其他写）；
     `trigger=manual` 控制文件为 `<rootDir>/control/proposal-auto-trigger-<date>.json`：
     `{"date":"<date>","requested_by":"<actor>","requested_at":"<ISO 或 epochMs>"}`。
   - 结果文件固定 `<rootDir>/control/proposal-auto-<date>.result.json`（0600 原子写；
     `schema_version=proposal-auto-result-v1`，仅计数/原因/关联 id/`triage_sha256`，无原文/密钥/宿主路径）。
   - L3 不读取/不伪造 L2 审批密钥；但 L2 人工面仍按既有规则在 `program.enabled && l2 && import.enabled`
     且合法枚举下装载审批密钥（因此 L3 canary/on 与 L2 同面启用时仍需合法 L2 密钥配置）。
3. **脚本**：`scripts/ops/proposal-auto.mjs`（只读 dry-run）、`scripts/ops/proposal-auto-monitor.mjs`（只读指标）。
4. **测试**：`apps/daemon/test/v2/control/proposal-import-auto.test.ts`（11 例）、
   `proposal-import-auto-wiring.test.ts`（18 例），覆盖 AC-01..AC-23 的主要单测/集成面；
   施工记录与回滚演练见 `docs/quality/proposal-import-l3-runbook.md`。

5. **风险口径对齐注记（2026-12-25）**：`l3-auto.ts` `evaluateAutoEligibility` 与 `scripts/ops/proposal-auto.mjs` dry-run 同步：
   风险权威=L1 评审后的 triage `item.risk_level`；triage `low` 且 L0 源 `low|medium` 可进入（L0 `medium`→triage `low`
   覆盖须 triage 有非空 `rationale` 或 `scores`，否则 `skip:risk-override-unsubstantiated`）；L0 `high` 恒
   `skip:risk-source-high`；triage 非 `low` 仍 `skip:risk-not-low`；`mechanical.risk_keyword_flags` 非空仍
   `skip:mechanical-risk-keyword`；P0/P1、feature、非白名单域、domain/kind 缺失等门槛不变；候选/索引/描述仍固定
   `risk_level='low'`（L2/L4 口径不变）。不改 L0 源/历史 triage；默认关行为不变；L1 risk override 是消费前置。

- **L4 交叉引用**：部件 A（自动放行/白名单/日帽/release）见 `docs/quality/proposal-import-l4.md` §11.2 与 `proposal-import-l4-runbook.md` §4A；A 要求 L3 索引/描述显式 `proposal_kind='ops'`（缺失/未知一律 hold，不自动回填）。L3 建单显式读取 L1 triage `proposal_kind`：仅 `ops` 可建单（缺失/未知=`proposal-kind-unrecognized`、`feature`=`proposal-kind-feature` 走既有 skip），索引/pending/描述写入 `proposal_kind`，旧无字段 triage 全 skip 不回填。
