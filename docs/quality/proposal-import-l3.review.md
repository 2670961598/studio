# L3 自动建单设计独立复验（`proposal-import-l3.md`）

> 复核者：独立 verifier（只读代码/文档 + 只写本 review；未改代码/生产/台账，未 commit/push/部署）。
> 时间盒：20 分钟。依据：`docs/quality/proposal-to-implementation-program.md`、`proposal-import-l2.md`、
> `proposal-import-l2.impl-review.md`、`apps/daemon/src/control/proposal-import/*`、`assembly/serve/config*.ts`、
> `docs/sentinel-logs/triage-2026-12-{20,21,22,23,24}.json` 及 `自由化-observe-日志.md` / `自由化-L2首单运行-2026-12-21.md`。

## 0. 结论

**verdict: 需修订**

设计在**边界/审批语义/默认关**方向基本正确，但仍有两个阻断性缺口，且均无法靠实现阶段「顺手修」解决：
1. **触发模型与真实 L1 产出节奏不兼容**：现有生产 triage 多在报告日次日或当日 10:00 后落盘，按「处理日必须等于当日 + 09:00 触发 + 10:00 blocked」几乎每日全跳过/阻断，L3 开启后长期空转。
2. **白名单域无字段可依**：现有 triage/L0 均没有 `domain`（或等价安全域）字段；设计仅写「另立 L1 变更」，未给出可施工的最小字段契约及其对 L1 工具/校验/L2 hash 的连带改动。
另有若干实现清单欠项（`validation.ts` 复用、严格 L0 校验、配置与密钥装载条件、日帽口径与同拍跨路径冲突）需一并补齐。

## 1. 必查项逐项判定

| # | 检查项 | 判定 | 核验与结论 |
|---|---|---|---|
| 1 | 白名单可达性 | **必改** | triage item 有 `priority`/`risk_level`/`status`/`mechanical`/`acceptance_criteria`，但**没有 `domain` 或安全域字段**；L0 冻结字段（`docs/quality/proposal-format.md` §2）同样无 `domain`。设计「缺失即全 skip」虽诚实，却意味着按现有 L1 上线 L3 永远零建单，且未给最小字段方案。见 M2。 |
| 2 | 触发与发现 | **必改** | 生产时间线（`自由化-observe-日志.md` 及 triage mtime）：12-20 槽 12-21 21:53 产出；12-21 槽报告 12-22 00:34 产出、triage 12-22 15:05 落盘；12-22 槽 triage 12-22 15:19；12-23 槽 triage 12-23 10:17；12-24 槽 triage 12-24 09:36。设计 `date==当日`+`runAfter=09:00`+`grace=60` 下，12-21/12-22 跨日即 stale skip，12-23 于 10:17 已过 10:00 被 blocked，仅 12-24 恰在窗口内；**硬伤，设计未覆盖**。`L1 完成后才跑` 只停留在文字，未接到任何完成信号。见 M1。 |
| 3 | 自动决定审计 | **通过（有实现必改细节）** | 不读 `approvals`/不验 HMAC、不伪造 `approved_at`/`key_id`/`signature`；事件复用 `PATROL`、`actor=daemon:auto-l3` 符合 `EventRecord.actor` 非空约束（先例 `daemon:micro-judge`）；索引不写 `approved_*`、`content_hash` 沿用 `approvedContentHash` 公式但不冒名；复用同一网关 `issues.create` 与 `writeMode`。须注意：`analysisProposal` 现绑定审批上下文，`buildDescription` 硬编码「人工确认」块，L3 必须拆出 auto 分支且不得走 `parseApprovals`（M5）。 |
| 4 | 日帽/幂等/互斥 | **必改** | canary≤1/on≤3、L2 人工日帽独立、共享索引/锁、平台整行二次校验、kill/hold fail-closed 方向正确；但日帽按 `auto_day`（triage 日期）而非实际建单日，迟到 triage 可能同日处理多个 `auto_day`，使「每日≤1」失真；且 `proposal.auto.*` 自身会落入 `proposal.%` 扫描面。需明确统计键过滤/计数日口径、L2 同提案待处理时跳过、平台二次校验不可用时 fail-closed、索引/PATROL 失败恢复审计（M4）。`proposalProgram.killSwitch` 配置键在当前 `config*.ts` 中**不存在**，需新增或从设计删除（M6）。 |
| 5 | 配置与实现边界 | **必改** | 现有 `proposalAutoCreate` 为 `bool`，`parseScalar` 把裸 `false` 变 boolean、`canary`/`on` 留字符串；设计需明确 `bool false` 与字符串 `'false'` 兼容、`bool true`/字符串 `'true'`/其他值 `CONFIG_INVALID`，并改 `oneOf`/自定义解析（M6）。`proposalProgram.autoCreateDailyCap` 与 `proposalL3.*` 当前均无缺省/解析，需补 config-types/config。**`wireProposalImportFromServe` 当前密钥装载条件绑定 `proposalAutoCreate===false`**；改枚举后若不改为「L2 面条件」就会在 canary/on 下不装载 L2 审批密钥（L2 人工恒 fail-closed）。默认关返回 undefined 的零读写/零日志须保持；配置仅启动装载、重启生效，回滚文档与 L2 路径不回归要求正确。 |
| 6 | 与程序一致性 | **通过（注意）** | 仅 P2-low、P0/P1 永不自动、非 low/缺字段/禁止域不自动；不自动 approve/assign/派发/合并/部署；L3 入口受 L2≥2 周、canary≥7 日→on 约束；未越权进入 L4 自动实现；不新增事件词/表/契约。注意：程序「不自动补跑历史」需与 M1 的迟到 triage 处理口径统一；`scripts/ops/proposal-auto-monitor.mjs` 在 §6 提到却未列入 §7 实施清单。 |
| 7 | 可测试性/验收标准 | **必改** | §7 测试清单覆盖面广，但仍是「测试点罗列」，缺可验收条目（编号 AC + 单测/集成/dry-run/生产只读核验/证据）；尤其缺：真实迟到 triage 时间线、时区日界/DST、L1 重跑改写已 done 日期、平台二次校验不可用、建单成功但索引/PATROL 写失败、L2/L3 同提案同拍与 L2 失败后自动接管、`domain` 字段 L1 校验、严格 L0 全行校验。见 M8。 |

## 2. 必改项（编号 + 文件/章节 + 具体改法）

### M1（阻断）重写触发与发现：允许迟到 triage，别再把「当日未到」标 blocked
- 文件：`docs/quality/proposal-import-l3.md` §2.2、§2.1、§3.4、§6、§9-Q4。
- **改法**：删除「处理日 = triage `date` 且必须等于当日本地日期」与「runAfter+grace 仍缺 triage 即 blocked、次日不补跑」的硬配对。改为：
  - 每拍边界 `runAfter` 之后，扫描固定目录 `reports/proposals/`，选**最新且未完成**的合法 `triage-<date>.json`：`date` 字段与文件名一致、`date <= 本地今日`、滞后不超过 `proposalL3.maxLagDays`（建议默认 2–3）、同日配对 `l0-<date>.jsonl` 存在且两文件 mtime 均已稳定 `settleSeconds`；`proposal.auto.run.<date>` 缺省或非 `done/blocked` 才处理。
  - **无文件是常态，不标 blocked、不告警**；仅「文件已存在但坏 JSON/坏 schema/缺配对/不安全」才 `blocked`+告警。`graceMinutes` 改为「文件出现后等待稳定的上限」或删除，避免每日误报。
  - 同一 `date` 只消费一次（`proposal.auto.run.<date>` 幂等）；若最新日期已 `done`，等下一份 triage，不回头批量补更早日期；超出 `maxLagDays` 的只记 stale/告警，交 L2 人工。可选加「L1 完成后写 ready 标记（如 `reports/proposals/triage-<date>.ready`）」的事件式触发，但即使无标记，扫描最新未处理也必须能跑通。
  - 可执行备选：`proposalL3.trigger=posts|ready|manual`，默认 `posts`（扫描最新未处理），`ready` 由 L1 `--finalize` 原子写就绪文件，`manual` 由授权控制文件触发；无论哪种都要保留 per-date 幂等键与 settle 防半成品。
  - 补测试：复现「报告日 D、triage 在 D+1 15:xx 产出」→ 在 D+1 `runAfter` 后的 daemon 拍可建单；D 当日无文件不 blocked；跨零点/时区/DST/连续多日停机只处理最新日期且不爆发；`maxLagDays` 边界。

### M2（阻断）补齐 `domain` 最小字段契约与 L1 连带改动
- 文件：§3.1/§3.2/§5/§6/§7；另需同步 `docs/quality/proposal-review.md`、`scripts/ops/proposal-review.mjs`、`scripts/ops/proposal-review.test.mjs`。
- **最小字段方案（推荐，不新增契约/事件词/表）**：
  1. L1 评审输入（`review` JSON）新增必填 `domain`（仅对 `adopt` 必填；`pending-info`/`reject` 可空），定义为**冻结枚举**，至少覆盖：`docs`、`tests`、`readonly-ops`、`observability`（默认可放行），以及硬禁止域 `cross-dept`、`contract`、`permission`、`security`、`production-config`、`budget`、`organization`、`deployment`、`credentials`，另加 `other`（默认拒绝）；评审必须显式选择，**不得由脚本按关键词/评分/来源路径推断**。
  2. `proposal-review.mjs --prepare` worksheet 留空占位；`--finalize` 校验枚举、长度与宿主路径，`adopt` 缺 `domain` 直接拒绝（或按设计允许为空但 L3 跳过——建议对 adopt 强校验，否则 L1 仍会持续产生不可用 triage）；将 `domain` 写入 `triage-<date>.json` 的每个 item。
  3. `triage-<date>.json` 的 `schema_version` 仍为 `proposal-review-v1`（增量可选字段）；`docs/quality/proposal-review.md` 同步字段/校验/测试。历史无 `domain` 的 triage 保持全 skip，不自动回填；需要回填时重跑 L1（走批准/留痕），或由 L2 人工建单。
  4. **连带影响评估**：L0 JSONL 与 `proposal-format.md` 无需改（domain 只属 L1 评审结论）；不新增 contract/schema/事件词。`validation.ts` 的 `TriageItem`/`parseTriageItem` 需保留 `domain`（当前类型无此字段，且会丢弃 `status`/`mechanical`/`date`，见 M3）；L2 的 `approvedContentHash` 公式字段不含 `domain`，**既有 L2 审批 hash 不受影响**；L2 `parseTriage` 目前忽略未知字段，加 `domain` 不破坏 L2，但需在 L3 侧校验类型/枚举/宿主路径。L1 工具属独立变更，必须作为 L3 启用前置（§6 第 4 条已列，需补具体字段/测试验收）。
  5. 在 §7 实现清单明确列出 `scripts/ops/proposal-review.mjs`、`docs/quality/proposal-review.md`、`proposal-review.test.mjs` 的对应变更，并加「旧 triage 全 skip / 新 triage 通过 / 缺 domain 拒 adopt」用例。

### M3（必改）说明 `validation.ts` 复用边界，补严格 L0/triage 解析器清单
- 文件：§2.1、§2.2、§7。
- 现状：`parseTriage` 只针对单个 `proposal_id`、要求根 `proposalAutoCreate===false`，返回的 `TriageItem` 不含 `date`/`status`/`mechanical`/`domain`；`parseL0` 对**非空坏 JSON 行、坏的非对象行、非目标 proposal 的坏记录静默跳过**，与设计「任意 L0 非空坏行/重复键→整日 blocked」不符。
- **改法**：在 §7 明确新增/扩展纯函数（或严格模式）：L3 自用严格 triage 解析（校验整文件 `schema_version`/`date`/`items` 数组、根 `mode`/`killSwitch`、提取 `mechanical`/`status`/`domain`/`risk_level`，批内重复 `proposal_id`/`dedupe_key` 全量扫描）；严格 L0 解析（**每一非空行**必须合法 JSON/对象且通过字段校验，全文件统计重复 `proposal_id`/`dedupe_key`，任何坏行→整日 blocked）。不能只调用现有 `parseL0` 后宣称满足 fail-closed。补对应单测。

### M4（必改）统一日帽口径、索引过滤、同拍跨路径冲突与失败恢复
- 文件：§3.3、§3.4、§4.2、§5、§7。
- **改法**：
  - 明确区分 `auto_day`（triage 日期，用于资格/幂等）与 `created_day`（实际建单本地日历日）；**日帽按 `created_day` 统计**（或两者取更严者），避免处理迟到 triage 时同一实际日建出多张 canary 单；统计键仅取 `proposal.<PROP-...>` 精确键（排除 `proposal.seen.*`、`proposal.import.*`、`proposal.auto.*`、`proposal.auto.attempt.*`），按 `created_by='l3-auto'`/`auto_day`/`created_day` 过滤并以唯一 `proposal_id` 去重。
  - L2/L3 同拍：共享锁需覆盖「L2 先、L3 后」整个组合 `check()`；**若 L2 当前请求/待处理请求指向同一 `proposal_id`（即便 L2 因验签/权限失败而终止），L3 本拍应跳过该提案**（记 `l2-pending`/`l2-handled`），避免人工路径处理中被自动路径接手。
  - 平台二次校验：`issues.list` 不可用/抛错时 L3 自动路径应 fail-closed（`platform-double-check-unavailable`，不建单+告警），不要退化到仅索引；保留整行精确匹配（当前 `consumer.ts` 已是整行匹配，迁移到 `materialize` 时不得回退子串）。
  - 建单成功但索引或 PATROL 写失败：定义下次重试如何补写索引并补落/标记审计（至少结果文件+日志告警，并避免重复 PATROL/重复建单）；`retry-exhausted` 项纳入当日 `done` 判定，防无限循环。
  - `proposal.auto.run.<date>` 记录建议存 triage 文件内容哈希；同日 triage 被 L1 重跑改写时按「已 done 不重复/告警并需人工复位」明示，不静默漏单。

### M5（必改）审计与描述渲染拆清，禁止复用人工审批上下文
- 文件：§4.1、§4.2、§7（`consumer.ts`/`materialize.ts`/`validation.ts`）。
- **改法**：将 `analyzeProposal` 明确拆为 `analyzeManual`（保留 `parseApprovals`/`verifyApproval`/`approved_content_hash`）与 `analyzeAuto`（不读 approvals、不验签、不调用 `verifyApproval`）；`buildDescription` 拆人工/自动两分支，自动分支只输出 `## 自动建单（L3）` 及 `mode/auto_day/actor=daemon:auto-l3/decided_at/content_hash`，**不得出现 `## 人工确认`、`approved_at`、`key_id`、`approved_content_hash`、`signature`**；保留 `proposal_id`/`dedupe_key`/`source_report`/`priority=P2`/`risk_level=low`/验收 JSON/`<!-- acceptance: ... -->`/评审摘要。`PATROL` 记录 `actor` 必须显式写 `daemon:auto-l3`（不能沿用 L2 的 `deps.auditActor`），索引 `actor` 同值；自动索引不得带 `approved_*`/`key_id`。补测试逐字段断言（含 failed/skipped 不落 PATROL、描述不含人工块）。

### M6（必改）配置、开关与密钥装载条件
- 文件：§5、§7（`config-types.ts`/`config.ts`/`serve-wire.ts`/`consumer.ts`）。
- **改法**：
  - `proposalAutoCreate` 解析：`boolean false` 与字符串 `'false'` 归一为 `'false'`；`'canary'`/`'on'` 接受；`boolean true`、字符串 `'true'`、其他值一律 `CONFIG_INVALID`。注意现有 `parseScalar` 裸 `false`→boolean、裸 `canary`/`on`→字符串，测试覆盖三种写法及带引号写法；`config-types.ts` 默认改 `'false'`，同步更新所有 `=== false` 判断与 L2 既有测试（原 `proposalAutoCreate:true` 语义由「不动作」改为启动拒启，属有意变更，需在文档/测试写明）。
  - 补 `proposalProgram.autoCreateDailyCap`（0..3，默认 3）与 `proposalL3.{runAfter,timezone,settleSeconds,graceMinutes,maxLagDays?,domainAllowlist}` 的缺省/解析/交叉校验（含禁止域交集拒启、时区 `Intl` 校验、白名单 token 校验）。
  - **关键**：`wireProposalImportFromServe`/`resolveProposalImportApprovalKeys` 的 `enabled` 条件改为 L2 面条件（`program.enabled && l2 && import.enabled`），不再绑定 `proposalAutoCreate===false`；否则切到 canary/on 后 L2 人工密钥不装载、人工路径恒失败。L3 不要求审批密钥，但 L2 面仍须按既有规则装载/拒启。`wireProposalImportFace` 在默认 `false` 时仍须返回 `undefined`（零读取/零日志/零建单），在 `canary/on` 且 L2 交叉闸关闭时不装配任何动作面。
  - `proposalProgram.killSwitch`：当前代码无此配置键；要么在 config-types/config 补齐 bool 解析与语义（并说明 yaml 需重启、`daemon_kv proposal.kill` 热生效），要么从 §5/§8 删除该键，统一只写 `proposal.kill`。同时统一 `isProposalKillEngaged('')` 与文档「仅缺省/false 未置位」的口径（当前空串被当未置位），并测未知态/空串/hold 未知态 fail-closed。

### M7（必改）文件安全与配对校验落到实施清单
- 文件：§2.1、§2.2、§7。
- **改法**：明确 `readSecureText` 现有实现已校验常规文件/属主/禁组其他写/大小，L3 还需补：`realpath`/逐级目录 containment（防中间目录符号链接）、文件名日期与 `date` 字段一致、triage/L0 日期一致、目录与文件均非符号链接、L0 全行严格校验；`.result.json` 仅日期/模式/计数/创建与跳过原因/告警，原子写 0600，不含原文/密钥/宿主路径。补对应故障注入测试（坏 JSON、半截文件 mtime 太新、符号链接、权限过宽、日期不匹配、缺 L0、L0 坏行、文件过大）。

### M8（必改）可执行验收标准与测试/监控交付
- 文件：§6 指标、§7 清单、§8.2 演练。
- **改法**：把 §7 的测试清单编号为可核验 AC（每条给「命令/用例→预期 exit/断言→证据落点」），至少覆盖 M1–M7 新增场景，并加入：`runAfter` 时区日界/DST、迟到 triage（用生产时间线 fixture）、`domain` L1 校验与旧 triage 全 skip、严格 L0 全行、批内重复、`PROP-...-2` vs `PROP-...-20` 整行边界、平台 `issues.list` 不可用、create 成功但索引/PATROL 写失败、L2/L3 同提案同拍、kill/hold 未知态与空串、默认关零 IO、配置 `true` 拒启、无宿主路径/密钥泄露、重启中断后重试不重复、dry-run 历史 triage 只读核验。另把 `scripts/ops/proposal-auto-monitor.mjs` 补入 §7 文件表与测试/验收（否则 §6 指标无交付物）；指标定义补「实际建单日」「自动转单率/消费率/否决率」的可复算查询口径与基线。

## 3. 建议项（非阻断，建议一并处理）

1. 在 §2.2 明确「L1 完成」信号的可选实现（ready 文件或控制面触发），减少 09:00 固定时刻与 L1 人工批次脱节；同时保留纯扫描方案作为兜底。
2. 在 `proposal-import-l3.md` §9 增加制作人拍板点：迟到 triage 的处理窗口 `maxLagDays`、日帽按实际建单日还是 triage 日、L1 `domain` 枚举最终清单、L1 历史 triage 是否重跑回填。
3. 索引写入/读取异常、平台二次校验命中但索引不一致等降级路径，建议在自动消费者中同时写结果文件告警与 `proposal.auto.hold`，并补「hold 清除需授权」的审计字段。
4. `consumer.ts` 的 `countDailyPriority` 当前按 UTC 切日；L3 文档已声明与 L2 不混算，建议同时注明 L2 现有 UTC 口径与 L3 本地日口径的差异，避免运维误读（并考虑后续单统一）。
5. 生产配置示例建议强调 `proposalAutoCreate` 值加引号（防未来换真 YAML 解析器把裸 `on` 当布尔）；固定公司时区而非依赖宿主本地时区，减少跨机迁移漂移。
6. `proposal-auto.mjs` dry-run 需支持 `--company`/`--seen` 只读注入及 `--now`（或固定时钟）以便确定性回放；输出与生产路径占位符不泄露宿主路径。
7. 建议为 L3 增加「单日多份/重复 triage 文件名不同但 `date` 相同」处理（拒绝或取最新并告警），以及「triage 内 `verdict=adopt` 但 item 缺 `acceptance_criteria`」的明确 skip 原因码（当前仅靠 `parseTriage`/合并隐式表达）。

## 4. 可执行的最小修订清单（按序）

1. **M1** 重写 §2.2 触发/发现/时区/日界与 §9-Q4：改为扫描最新未处理 triage + `maxLagDays` + per-date 幂等；缺文件不 blocked；补生产迟到时间线测试。
2. **M2** 在 §3.2/§7 落定 L1 `domain` 冻结枚举与 `proposal-review.mjs`/`proposal-review.md`/测试变更；明确 L0、L2 `approvedContentHash` 不受影响；承认旧 triage 全 skip 不回填。
3. **M3** 在 §7 增列 `validation.ts` 严格 triage/L0 解析改动与测试（不得只复用现有宽松 `parseL0`/`parseTriage`）。
4. **M4** 修正日帽按 `created_day`（或更严）统计、精确键过滤、L2 同提案待处理跳过、平台检查 fail-closed、失败补写索引/PATROL、`done` 与重跑口径。
5. **M5** 拆 `analyzeAuto`/`buildDescription` auto 分支，`PATROL`/索引 `actor=daemon:auto-l3` 且无人工审批字段；补逐字段断言。
6. **M6** 补配置枚举/数值/时区/白名单解析与拒启、`proposalL3.*`/`autoCreateDailyCap`、`killSwitch` 键取舍、`serve-wire` 密钥装载条件与默认关零副作用；更新既有 L2 测试。
7. **M7** 在实施清单写入路径/属主/符号链接/日期文件名/配对/严格 L0 校验及对应故障注入。
8. **M8** 将 §7 测试转成编号 AC 与证据要求，补 `proposal-auto-monitor.mjs` 交付/测试；§8.2 演练补迟到 triage、索引失败、跨路径同提案场景。
9. 修订后重新跑本复验（只读文档复核 + 实现单阶段再跑单测/类型/边界/闸门）。

## 5. 文档闸门结果

- 已执行 `node scripts/ops/precommit-gate.mjs`（仅默认两步：scan-repo-secrets + v0-doc-check；可选 typecheck/boundaries 未启用，不等同于已过）：
  - `scan-repo-secrets`：PASS（`ok:true`，`newHits=[]`，未新增本机绝对路径/密钥/凭据命中）；
  - `v0-doc-check`：PASS（V0 六项 6/6，真悬空 0）；
  - 总结：**precommit-gate PASS 2/2，exit 0**。
- 本 review 共 107 行（≤200 行）；未改代码/生产/台账，未 commit/push。
