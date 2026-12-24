# L3 自动建单设计（提案→实现闭环 · 默认关）

> 依据：`docs/quality/proposal-to-implementation-program.md` §2 L3（`:62-71`）、§4 幂等（`:93-99`）、§5 配置（`:101-116`）、§6 回滚（`:118-124`）、§7 指标（`:125-140`）、§8 不做（`:142-149`）、§12 批复（`:176-185`）；`docs/quality/proposal-import-l2.md`（审批/建单契约）、`docs/quality/proposal-import-l2.impl-review.md`（复核结论与必改项）；
> 代码只读依据：`apps/daemon/src/control/proposal-import/{types,channel,validation,consumer,serve-wire,index}.ts`、`apps/daemon/src/assembly/serve/{config-types,config,run,runtime}.ts`；
> L1/L2 现场：`docs/sentinel-logs/triage-YYYY-MM-DD.json`、`docs/sentinel-logs/自由化-L2首单运行-2026-12-21.md`、`docs/sentinel-logs/自由化-日批次-2026-12-24.md`。
> 本单**只写设计文档**：不改代码/生产 yaml/台账，不建单、不 commit/push/部署，不使用宿主绝对路径。实施须另立实现单并经制作人批准。

## 0. 结论先行

- **L3 = L2 同一条建单路径的自动决策入口**：只处理「当日 L1 `triage-<date>.json` 中 `verdict=adopt` + 白名单全通过」的提案，**默认仅 P2、`risk_level=low`、显式安全域、验收完整、非高风险**；P0/P1、P2 非 low、缺字段、未知域一律**不自动**，留给 L2 人工确认。
- **自动决定不是人工审批**：不读取/不伪造 `approvals`，不伪造 LEAD-0/制作人签名，不写 `approved_at`/`key_id`；审计事件 actor=`daemon:auto-l3`，只记录自动决策与内容 hash；建单仍经既有 `wireGatedPlatform`/wkey 网关，初始态=`新单`、`type=task`、`level=0`、不自动 approve/assign/派发/合并/部署。
- **开关默认关、渐进放量**：`proposalAutoCreate=false|canary|on`（默认 `false`；兼容现有 bool `false`；bool `true` 视为非法配置 fail-closed）。canary 只放行 P2-low 且全系统自动建单 ≤1/日；on ≤3/日；L2 人工日帽独立。
- **关键缺口先说**：现行 L1 triage 项**没有 `domain` 字段**（`scripts/ops/proposal-review.mjs` 输出的 triage item 只有 priority/risk_level/source_role/scores/mechanical 等）。本设计**保守要求显式 `domain`**；字段缺失即 `white-list-domain-missing` 跳过并留痕。因此在 L1 补齐 `domain`（另立 L1 变更并获批）前，L3 即使打开也只会全量跳过、零建单——不拿关键词猜测代替白名单。
- **依赖同拍串行与共享幂等锁**：L3 与 L2 共用建单函数、`proposal.seen.<dedupe>`/`proposal.<proposal_id>` 索引、平台侧 `proposal_id` 整行二次校验与同一互斥锁；L2 人工请求与 L3 自动扫描同拍先后执行，互不重复建单。

## 1. 做什么 / 不做什么

### 1.1 做什么

1. 每日一次读取**当日** L1 triage 文件与配套 L0，筛选 `verdict=adopt` 且通过 §3 白名单/验收/去重/日帽的提案。
2. 对命中项复用 L2 同一建单函数（同一 `issues.create` payload 形状、同一网关、同一状态机），经平台网关建 1 张 `type=task`、初始态 `新单` 的单；不自动 approve/assign/派发。
3. 建单后写共享索引、落既有 `PATROL` 审计 note（actor 明确为自动）、写当日结果回执/日志；失败不写索引，可重试且有上限。
4. 受 `proposalAutoCreate` 三档、`proposalProgram.*`、`proposal.import.enabled`、`proposal.kill`、`proposalL3.*` 白名单与日帽共同约束；支持热停、降级、回滚到 L2。

### 1.2 不做什么（硬边界）

- 不自动建 P0/P1/P3，不自动建 `risk_level=medium|high`、缺处/跨部门/契约/权限/安全/生产配置/预算/组织/部署/凭据类提案；这些只能 L2 人工确认。
- 不自动 approve/assign/派单/改单/关单/合并/部署/重启；不绕 wkey/平台网关，不新增建单旁路；不改契约/schema/事件词/AGENTS/组织/预算。
- 不自动删除/归档已建单；不因回滚删索引或改历史事件。
- 不调用 LLM、不做黑盒评分；不把 triage 分数/自动决定当验收结论；不降低四要件/QA/独立 verifier。
- 不伪造人工审批签名、不把自动建单写成 LEAD-0/制作人审批；不把密钥、宿主路径、原始坏行写日志/票据/文档。
- 不在 L2 未开启时单独开 L3（见 §5 交叉开关）；不自动补跑历史日期（不回填）。

## 2. 输入与触发

### 2.1 文件发现与目录边界（只读）

- **固定目录**：仅 `<companyDir>/reports/proposals/`，不递归、不接受外部路径/环境变量改目录（v1 不提供目录覆盖键，减少路径面）。
  - triage：`<companyDir>/reports/proposals/triage-<YYYY-MM-DD>.json`
  - L0：`<companyDir>/reports/proposals/l0-<YYYY-MM-DD>.jsonl`（按生产 12-21 首单记录与 12-22 L1 对账日志，生产实际为按日期的 `l0-<date>.jsonl`；L2 请求仍显式携带 `l0_file`，兼容旧 `l0.jsonl` 仅限 L2，不由 L3 自动猜）。
  - 文档/日志一律用占位符 `<companyDir>`、`<rootDir>`；生产 `companyDir` 由 daemon.yaml 配置，不在仓内回显。
- **配对规则**：同一 `date` 必须同时存在 triage 与 L0；文件缺失/读失败/坏 JSON/坏 schema → **整日 fail-closed 不建任何单**（不处理半份 triage、不借其它日期的 L0 凑数）。
- **安全读取**：日期串先校验 `^\d{4}-\d{2}-\d{2}$` 且合法日历日；解析后路径 containment 在 `<companyDir>/reports/proposals/` 内（新增 `realpath` containment 或逐级 `lstat`/`O_NOFOLLOW`，覆盖复核 §4-① 的目录符号链接风险）；文件须为常规文件（非符号链接）、属主=daemon 运行用户、mode 禁组/其他写（`(mode & 0o022)===0`）、大小有界（≤4MiB）。triage/L0 为 L1/现有脚本产物，不要求走 `control/`。
- **不调用 LLM**：纯本地 JSONL/JSON 解析、校验、去重与网关调用；无模型/无网络读取（网关建单除外）。
- **三输入复用**：L3 仍调用 `validation.ts` 的 `parseTriage`、`parseL0`、`mergeAcceptance`、`approvedContentHash`（仅作 auto `content_hash`）与 L2 同一描述渲染器（自动版分支，见 §4）；不经过 `approvals` 校验/验签。

### 2.2 触发时机、时区日界与防半成品

- **触发**：daemon 主循环拍边界已有 `await proposalImport?.check()`（`apps/daemon/src/assembly/serve/run.ts:528`；`run.ts` 当前 599/600 行，实现时**不新增行**，由 `serve-wire.ts` 返回的组合 `check()` 内先跑 L2 人工再跑 L3 自动，或把 L3 调用并入现有 `check()`）。每个 tick 至多执行一次，有互斥锁（`inFlight` 与 L2 共享）。
- **何时跑**：配置 `proposalL3.runAfter`（本地时刻 `HH:MM`，默认 `09:00`）+ `proposalL3.timezone`（IANA 时区，默认 daemon 宿主本地时区；配置非法 `CONFIG_INVALID` 拒启）。本地日期/时刻由该时区计算；**处理日 = triage 文件内 `date` 字段，且必须等于当日该时区的本地日期**；过期/未来日期文件不自动处理（记 skip/告警；历史补建走 L2 人工）。
- **时区日界**：L3 的 `auto_day`（用于资格/日帽/幂等）统一取 triage 的 `date` 字段（`YYYY-MM-DD`，L1 报告日本地口径），不按 UTC 切日；与现有 L2 `countDailyPriority` 的 UTC `decided_at` 口径不同，文档明示，互不混算（L2 日帽仍算 P0/P1，L3 只算 P2 自动单）。
- **防半成品**：
  1. L1 侧应原子写（现有 `proposal-review.mjs` 已原子写）；L3 仍要求完整 JSON 可解析、`schema_version=proposal-review-v1`、`items` 为数组；
  2. 文件 `mtime` 须早于当前至少 `proposalL3.settleSeconds`（默认 60s）；太新则本拍跳过但不标完成，下拍再试（半成品窗口 fail-closed）；
  3. 任何 L0 非空行不是合法 JSON/合法 L0 记录、出现重复 `proposal_id`/`dedupe_key`、或与 triage 对应项 `title/source_report/dedupe_key` 不一致 → **整日 blocked**（`l0-invalid`/`triage-l0-mismatch`），不自动建单；单个 item 字段缺失/不合规则仅跳过该 item 并记原因。
- **每日一次与重试**：
  - `daemon_kv proposal.auto.run.<date>` 记录当日状态：缺省=未跑；`{status:'done', ...}` 后当日不再跑；`{status:'blocked', reason}` 后当日不再跑并告警；`{status:'running', ...}` 表示上拍中断。
  - 只有全部 item 判定完（建单/跳过/拒绝）才标 `done`；建单失败不写共享索引、不标 done，下拍从剩余项重试（同键幂等，已建项由索引跳过）；单 item 失败次数用 `proposal.auto.attempt.<proposal_id>`（`{auto_day, attempts}`）计数，达 3 次标该 item `retry-exhausted` 并告警，不再重试当日。
  - 到 `runAfter + proposalL3.graceMinutes`（默认 60 分钟）仍缺 triage 或文件不安全 → 标 `blocked` + 告警，当日不再等；daemon 整日停机错过窗口 → 次日不自动补跑，记告警，由 L2 人工处置。
- **无人值守失败留痕**：写 `<rootDir>/control/proposal-auto-<date>.result.json`（0600、原子写；仅日期/模式/计数/`created[{proposal_id,issue_id}]`/`skipped[{proposal_id,reason}]`/`alerts[]`，不含原文、密钥、宿主路径）+ 日志行 `[proposal-auto] ...` 与 `[proposal-auto][ALERT] ...`；Lead/PR-1 每日巡检读取；是否需要主动 IM 通知另议（§9）。结果写失败不吞错、不阻断已建单（与 L2 一致）。

## 3. 资格判定与优先级

### 3.1 硬门槛（全部满足才可自动建单；任一不满足=跳过并记 skip 原因）

1. **L1 结论**：triage `schema_version='proposal-review-v1'`、`mode` 非 `killed`、`killSwitch` 非真（由 `parseTriage` 校验）；item `verdict='adopt'`；`status='collected'`（`pending-info` 状态即使 reviewer 写 adopt 也不自动，交 L2/补料）；`mechanical.schema_ok===true`、`mechanical.acceptance_complete===true`、`mechanical.forced_verdict==null`、`mechanical.risk_keyword_flags` 为空数组；缺 `mechanical` 或字段缺失=不自动。
2. **优先级/风险**：`priority='P2'`（P0/P1/P3 一律不自动）；triage `risk_level='low'` **且** L0 记录 `risk_level='low'`（两者缺一/不一致/缺失都不自动）；L0 `priority` 亦须为 `P2` 且与 triage 一致。
3. **白名单域**：item 显式 `domain`（字符串）必须 ∈ `proposalL3.domainAllowlist`（默认 `docs,tests,readonly-ops,observability`），且不在硬禁止集 `cross-dept,contract,permission,security,production-config,budget,organization,deployment,credentials`。**缺 `domain`/未知值/禁止域一律跳过**；硬禁止集永不可通过配置放行（配置与禁止集有交集时 `CONFIG_INVALID` 拒启）。
4. **验收完整**：`mergeAcceptance(l0.acceptance_criteria, item.acceptance_criteria)` 无 problem 且合并结果非空；`item.acceptance_criteria` 必须存在（L3 要求 L1 已显式给出验收，不靠 L0 单方面兜底）；字段/长度/宿主路径规则沿用 L2 `validation.ts`。
5. **L0 一致**：L0 中存在且仅存在一条同 `proposal_id` 记录，`title/source_report/dedupe_key` 与 triage 完全一致且通过 L2 安全校验（相对 POSIX 路径、无宿主路径/绝对路径/`..`）；`source_report` 与实际产物的对应只读校验不在 L3（L2 亦只做字符串一致性）。
6. **去重未命中**：见 §3.3。
7. **开关/风控**：见 §5；`proposal.kill` 或 `proposal.auto.hold` 任一置位/未知态 → 不动作。

### 3.2 白名单字段从哪来 / 缺失处理

| 字段 | 来源 | 缺失/非法处理 |
|---|---|---|
| `priority` | triage item（L1 `proposal-review-v1`） | 缺失/非 P2 → `skip:not-p2` / `skip:invalid-priority` |
| `risk_level` | triage item + L0 record（两者都须 `low`） | 缺失/非 low/不一致 → `skip:risk-not-low` / `skip:risk-missing` |
| `domain` | **triage item 新增显式字段**（L1 输出；枚举见 §3.1） | 当前 L1 **无此字段** → 保守 `skip:white-list-domain-missing`；不得用关键词或分数推断 |
| `acceptance_criteria` | triage item（+ L0 合并）且 `mechanical.acceptance_complete=true` | 缺失/坏 → `skip:missing-acceptance-criteria` / `skip:invalid-acceptance-criteria` / `skip:acceptance-incomplete` |
| `mechanical.*` | L1 重算输出（`proposal-review.mjs` 的 `precheck`/mechanical） | 缺失/`acceptance_complete!=true`/`forced_verdict!=null`/`risk_keyword_flags` 非空 → `skip:mechanical-*` |

- `domain` 的建议枚举与默认允许/禁止集如上；`domain` 属 L1 triage schema 的增量（不新增事件词），需另立 L1 变更：加冻结枚举 + 校验 + 测试 + 制作人批准。**在 L1 未上线 `domain` 前，L3 开启即全量 skip，这是预期的 fail-closed，不是故障。**
- 另有保守加分项（任一不满足即 skip，均可从现有 triage/L0 读取）：`source_role` 缺省/非 `PLN|INT`；`scores` 非法；triage 与 L0 的 `priority`/`risk_level` 不一致；`rationale` 缺失（`parseTriage` 已要求）。

### 3.3 去重与已有索引

- 键沿用 program §4/L2：`dedupe_key` 已由 L1 归一并校验 64hex；`proposal_id` 映射同键。
- **索引命中即跳过**：`proposal.seen.<dedupe_key>` 或 `proposal.<proposal_id>` 任一非空（不区分既有状态 ticket-created/rejected/其它）→ `skip:already-indexed`，不覆盖/不改写旧索引。
- **批内重复**：同批 triage 中重复 `proposal_id`/`dedupe_key` 的后续项 → `skip:duplicate-in-batch`；L2/L3 建单前再用同一去重判定。
- **平台二次校验**：建单前用与 L2 同一函数按**整行精确匹配** `- proposal_id: <id>`（不使用子串 `includes`；修复复核 §3-必改 1 的 `PROP-...-2` 命中 `PROP-...-20` 风险），命中则写索引（如尚未写）并跳过 `already-created`，不建第二张。
- **竞态**：L2 人工与 L3 自动共享同一互斥锁与索引；同拍先 L2 后 L3，或跨拍先写索引者胜；崩溃窗口靠平台二次校验兜底。
- **跨报告重申同键**：沿用原键/原索引，只建一次。

### 3.4 日帽、排序与优先级

- **全局自动建单日帽**（按 `auto_day` 统计，统计对象=`proposal.*` 索引中 `created_by='l3-auto'` 且 `auto_day=<date>` 的唯一 `proposal_id` 数）：
  - `canary`：有效帽 = `min(1, proposalProgram.autoCreateDailyCap)`（默认 1，硬 ≤1）；
  - `on`：有效帽 = `min(3, proposalProgram.autoCreateDailyCap)`（默认 3，硬 ≤3）；
  - 配置 `autoCreateDailyCap`（int 0..3，默认 3；>3 或非法 `CONFIG_INVALID` 拒启），0=禁用。
- **与 L2 人工日帽独立**：L3 自动单只计自动帽；L2 的 P0≤1/P1≤2（`proposalImport.p0DailyCap/p1DailyCap`）与 `proposalAutoCreate` 档位无关，不因 L3 占用；L2 人工建的 P2 也不占 L3 自动帽（L3 帽是自动动作帽，不混人工单）。
- **排序与超帽**：按 triage `items` 顺序（L1 已按 `proposal_id`/`dedupe_key` 稳定排序）逐项判定；命中有效帽后其余合格项记 `skip:auto-daily-cap`，不排队到次日、不自动跨日补建。
- **P0/P1**：永不自动（无论帽/开关）；只可走 L2 人工签名审批与人工日帽。L3 不改变 L2 的 P0/P1 校验逻辑。

## 4. 审批/审计语义

### 4.1 自动决定 ≠ 人工审批

- L3 不读 `approvals` 文件、不要求/不验证 HMAC、不调用 `verifyApproval`；不产生任何人工签名。
- 自动决策对象：`{proposal_id, dedupe_key, priority:'P2', risk_level:'low', domain, triage_ref, l0_ref, auto_day, mode:'canary'|'on', content_hash, decided_at}`。`content_hash` = `approvedContentHash` 同公式（对 `{proposal_id,title,source_report,priority,dedupe_key,merged_acceptance_criteria}` 规范 JSON 取 sha256），仅作内容完整性/可追溯锚，**字段名不叫 `approved_content_hash`（或仅内部分开命名），不配 `approved_at`/`key_id`/`signature`**。
- 票据描述用自动版章节：`## 自动建单（L3）` 记录 `mode/auto_day/actor=daemon:auto-l3/decided_at/content_hash`，**不写** `## 人工确认`/人工 actor/签名/key_id；保留 `proposal_id`、`dedupe_key`、`source_report`、`priority=P2`、`risk_level=low`、验收 JSON 块与 `<!-- acceptance: ... -->` 标记块（`verification_mode=code`，`risk_level=low`）、评审摘要（reviewer/rationale/scores 原样，仅作上下文）。
- 任何字段/开关/白名单/验签/日帽不满足 → 停在 L2 人工待确认，不自动降格/不绕过。

### 4.2 审计、事件与索引

- **事件**：只复用既有 `PATROL`（`EventRecord`；不新增事件词/schema）。事件 `actor='daemon:auto-l3'`（不是 LEAD-0/制作人）；`note` 形态：
  `intent=proposal-auto-create;class=proposal;auto=l3;proposal=<id>;dedupe=<64hex>;triage_ref=<相对路径>;mode=canary|on;auto_day=<date>;content_hash=<64hex>;decided_at=<ISO>`
  （清洗分号/换行、长度有界；不含密钥/宿主路径/审批 actor）。
- **索引**（`daemon_kv`，沿用既有键，不新增表）：
  - `proposal.seen.<dedupe_key>` 与 `proposal.<proposal_id>` 同写一份 JSON，含 L2 已有字段 + L3 附加字段：`state:'ticket-created'`、`issue_id`、`triage_ref`、`decided_at`、`proposal_id`、`dedupe_key`、`priority:'P2'`、`risk_level:'low'`、`domain`、`created_by:'l3-auto'`、`auto_mode`、`auto_day`、`content_hash`；**不写** `approved_at`、`key_id`、`approved_content_hash`（可保留 `actor:'daemon:auto-l3'`）。
  - L2 人工路径索引字段保持不变（可加 `created_by:'l2-manual'` 可选，不破坏既有读取）。
- **回执/日志**：见 §2.2；拒绝/跳过只记原因码（不含原文）；建单成功写 `created` 结果与日志。
- **幂等与失败语义**：网关成功后才写索引；建单失败不写索引/不落 PATROL，下一拍同键重试；PATROL 落账失败不回滚已建单（与 L2 同，`consumer.ts:361-367`）；写索引失败时保持已建单事实，下一次由平台二次校验发现并补跳，不重复建单。

### 4.3 与 L2 共用建单函数与锁

- 把 `consumer.ts` 中「开关/kill → 读文件/校验 → 幂等索引 → 平台二次校验 → 日帽 → writeMode 闸 → `platform.issues.create` → 索引 → PATROL」拆为共享 `materialize` 函数（`control/proposal-import/materialize.ts`，新建、<600 行）；L2 传入手工 `approval` 上下文，L3 传入 `auto` 上下文，二者同一 `issues.create` 形状、同一 `level=0/初始态新单/不 assign 不 approve`。
- 同一互斥锁（`inFlight`）由组合面持有：`check()` 内先 L2 人工消费、再 L3 扫描；若 L2 已处理完请求并建单，索引即时生效，L3 同拍即跳过同键。`proposalAutoCreate` 变为枚举后，**L2 的人工消费不再要求 `===false`**（改为合法枚举且开关满足即可；L2 仍必须签名审批）；非法 `true` 在配置解析期 fail-closed。

## 5. 配置

| 键 | 类型/值域 | 默认 | 作用/说明 |
|---|---|---|---|
| `proposalAutoCreate` | `false\|canary\|on`（YAML 未引号写 `false`/`canary`/`on` 均可） | `false` | L3 三档开关。兼容现有 bool `false` => `false`；bool `true` / 字符串 `true` / 其它值 => `CONFIG_INVALID` 拒启（不猜、不当作 on） |
| `proposalProgram.enabled` | bool | `false` | 总闸；false 时 L2/L3 均不动作 |
| `proposalProgram.l2` | bool | `false` | L2 子闸；L3 要求为 true（L3 建立在 L2 同路径上） |
| `proposal.import.enabled` | bool | `false` | 通道闸；L3 要求为 true（L2 关闭时 L3 不独立运行；回 L2 = 关 `proposalAutoCreate`，不是关通道） |
| `proposalProgram.killSwitch` / `daemon_kv proposal.kill` | 现有语义（仅缺省/false 未置位；其它/未知态 fail-closed） | 未置位 | 停新 L2 建单 + 新 L3 自动建单；热生效；不杀在途、不删已建 |
| `daemon_kv proposal.auto.hold` | 新增 kv 状态（仅缺省/`false`/`0`/空串未置位；其余含未知态 fail-closed） | 未置位 | **仅停 L3 自动入口**，热生效，L2 人工继续；用于指标降级/临时停自动而不关 L2（无需重启） |
| `proposalProgram.autoCreateDailyCap` | int 0..3 | `3` | 全局自动建单日帽；`canary` 有效帽仍硬 ≤1；`on` ≤3 |
| `proposalImport.p0DailyCap` / `p1DailyCap` | int 0..100 | `1`/`2` | L2 人工日帽，独立于 L3 |
| `proposalL3.runAfter` | `HH:MM`（00:00–23:59） | `09:00` | 每日触发最早本地时刻 |
| `proposalL3.timezone` | IANA 时区（`Intl` 校验） | daemon 本地时区 | 触发/日界时区 |
| `proposalL3.settleSeconds` | int 0..3600 | `60` | 文件 mtime 稳定等待，防半成品 |
| `proposalL3.graceMinutes` | int 0..720 | `60` | runAfter 后等待 triage 的宽限；超时 blocked+告警 |
| `proposalL3.domainAllowlist` | 分号/逗号清单，token `^[a-z][a-z0-9-]{0,31}$`，不得含硬禁止域 | `docs,tests,readonly-ops,observability` | L3 显式安全域白名单；改动需重启/批准 |

- **交叉开关逻辑**：L2 人工面装配/动作条件 = `program.enabled && l2 && import.enabled`（+ 合法 `proposalAutoCreate` 枚举；Kill 未置位在消费时检查）；L3 自动面额外要求 `proposalAutoCreate ∈ {canary,on}` 且 `proposal.auto.hold` 未置位。缺省全关：`serve-wire.ts` 返回 `undefined`，零读取/零日志/零建单（保持现有 `wireProposalImportFace` 行为，仅开关判定放宽枚举）。
- **密钥/白名单不入 yaml**：L3 不需要审批密钥；L2 人工仍需既有受控审批密钥文件（实现复核必改 2 的生产注入链路须在 L3 启用前先修好，否则 L2 人工会 fail-closed；不属本设计新范围但列为启用前置）。
- **生产 yaml 变更流程（须单独批准单，不在本单）**：备份现有 `<rootDir>/daemon.yaml`（带时间戳）→ 改键 → 本地 `parseDaemonConfig` 解析+交叉校验通过（不重启先验）→ 选**无在途/获授权窗口**重启（不杀活 worker；L2 首日教训：先部署/健康再放请求）→ 启后核对 health、日志无密钥/宿主路径、`proposalImport` 开关与 L3 面状态 → 记录备份/回滚点。热停优先 `daemon_kv proposal.kill=1` 或 `proposal.auto.hold`；改 yaml 生效需重启。

## 6. 入口/出口与时间表

- **入口（全部满足才可立 L3 canary 启用申请）**：
  1. L2 人工确认建单已运行 ≥2 周（生产 2026-12-21 启用首单，至 2027-01-04 满 14 日；考虑 12-21 首日 L2 缺陷/3 张坏单的记档是否计事故由制作人裁定，保守可把稳定起点算在 12-24 批次后，对应批点 2027-01-06）；
  2. 连续 2 周人工建单零事故（重复 0/越权 0/坏单不再新增；首日 1896–1898 的受控清理须已有处置结论）；
  3. 幂等/去重/平台二次校验/失败不写索引/互斥锁/日帽测试通过；L2 复核必改 1/2 已完成；
  4. L1 已能输出可信 `domain` 字段（否则 L3 全 skip，无意义）并经独立复验；
  5. 制作人明确批准 `canary`（含首次开启与 caps/白名单/触发时点确认）；生产 yaml 按 §5 备份+校验+窗口重启。
- **L3 canary**：`proposalAutoCreate=canary`，仅 P2-low + 白名单域，≤1/日，观察 ≥7 个自然日（自有自动建单记录起算）。出口：自动建单成功且重复 0、垃圾单 0、制作人否决 0、无越权/事故；triage→建单延迟可观测；`新单` 可被现有流程正常消费（抽检至少 1 张走 DISPATCH/验收流程）→ 制作人批 `on`。
- **L3 on**：`proposalAutoCreate=on`，≤3/日；仍 P0/P1/非 P2/非 low/禁止域永不自动。稳定 ≥4 周后方可评估 L4（本设计不涉及 L4）。
- **时间表（建议，待批）**：L2 ≥2 周 → 2027-01-04/06 可提交 L3 canary 申请 → canary ≥7 日（最早约 2027-01-07 起跑，满 7 日至 01-14）→ 制作人批 `on`（最早约 2027-01-14/15）；任一步不达标顺延，不自动升级。
- **指标（每日由只读脚本从台账/索引/报告复算，canary 期每日、on 期每周复盘）**：

| 指标 | 定义 | 目标/越线动作 |
|---|---|---|
| 自动转单率 | `auto-created / 当日 eligible(P2-low 白名单通过)`；并单列 `auto-created / adopt` | 有效帽内应≈100%（失败需可见解释）；非帽因失败连续 2 日 >0 告警 |
| 重复建单 | 同 `proposal_id`/`dedupe_key`/内容重复建单数 | 硬门槛 0；出现即 `proposal.auto.hold`/kill + 告警 + 复核 |
| 垃圾单/否决率 | 建后 14 日内被退回/否决/认定无价值单占比；制作人否决率 | canary 出现 1 张即停 canary 复核；on 滚动 7 日 >10% 降 `canary`/hold |
| 新单消费率 | 自动建单中 7 日内进入 DISPATCH 比例、14 日内 CLOSE 比例 | 低于基线（建议 7 日进入 <50%）→ hold 降级并告警 |
| 事故数 | 重复/越权/错误关单/伪造审批/越界改动 | 硬门槛 0；任一 → kill/hold false + 制作人复核 |
| 失败与阻断 | `result` 中 blocked/failed/retry-exhausted、cap 触发、告警数 | 连续 2 日 blocked 或失败重试耗尽→告警；无人值守不可静默 |

- **自动降级规则**：
  - **机器即时硬降级**（L3 消费者自身可判定并落 kv）：检测到重复（二次校验/索引冲突异常）、日帽越界、索引读异常、平台重复命中且索引不一致、写态闸拒绝连续异常 → 写 `proposal.auto.hold`（value 含原因/时刻，只停 L3 自动；L2 人工不受影响），并在结果/日志 `[ALERT]`；恢复需制作人/Lead 授权清 hold。 
  - **指标越线降级**（每日只读复算脚本 `scripts/ops/proposal-auto-monitor.mjs` 产出报告；越线由授权操作写入 `proposal.auto.hold` 或经批准降配置）：`on` 否决率/垃圾单 >10% 或消费率低于基线 → 降为 `canary`（有效帽 1）；canary 出现任何否决/重复/事故 → 直接 `false`（关 `proposalAutoCreate`，重启生效）或 hold 热停，等制作人复核。任何自动降级只降不升；升级永远需制作人书面批准。

## 7. 实现清单（另立实现单；本单不写代码）

> 规模门禁：每文件 <600 行；`run.ts` 当前 599 行、`runtime.ts` 596 行——**不新增行**到这两文件，L3 调用并入现有 `proposalImport?.check()` 组合面（`run.ts:528`），接线继续走 `runtime.ts:315` 的 `wireProposalImportFromServe`。

| 文件/函数 | 改动 |
|---|---|
| `control/proposal-import/types.ts` | 新增 `ProposalAutoCreateMode='false'|'canary'|'on'`、`ProposalAutoDeps`/`Outcome`、`AUTO_ACTOR='daemon:auto-l3'`、`PROPOSAL_AUTO_HOLD_KV_KEY='proposal.auto.hold'`、`PROPOSAL_AUTO_RUN_PREFIX='proposal.auto.run.'`、默认白名单/禁止域常量；`ProposalImportSwitches.proposalAutoCreate` 改为枚举 + auto 开关 |
| `assembly/serve/config-types.ts` | `proposalAutoCreate` 类型改枚举（默认 `'false'`）；`proposalProgram.autoCreateDailyCap:3`；`proposalL3:{runAfter,timezone,settleSeconds,graceMinutes,domainAllowlist}` 缺省值 |
| `assembly/serve/config.ts` | 解析 `false`/`canary`/`on`，bool false 兼容归一、bool true/非法串 `CONFIG_INVALID`；解析 cap 0..3、runAfter/timezone/settle/grace/allowlist 并校验；禁止域交集拒启；`proposalAutoCreate` 缺省 `'false'`；新增测试覆盖解析/拒启 |
| `control/proposal-import/auto-rules.ts`（新） | 纯函数资格判定：`evaluateAutoEligibility({item,l0,merged,config})` → `{ok:true}` / `{ok:false, reason}`；硬门槛/白名单/mechanical/去重原因码；可单测无 IO |
| `control/proposal-import/materialize.ts`（新） | 从 `consumer.ts` 抽取共享建单函数：幂等索引、平台二次校验（整行精确 `proposal_id`）、writeMode、`issues.create`、索引写入、PATROL note；L2/L3 分上下文（L2 人工审批 vs L3 自动 `content_hash`/`auto_day`），不含密钥/签名生成 |
| `control/proposal-import/auto-consumer.ts`（新） | `createProposalAutoFace(deps)`：`check()` 拍边界；门控（§5 交叉开关 + kill + hold fail-closed）；读当日 triage/L0（`readSecureTextUnder` + mtime settle + 整日 fail-closed）；每日一次 kv `proposal.auto.run.<date>`；日帽统计（`created_by='l3-auto'` + `auto_day`）；逐项判定与重试计数；调用共享 `materialize`；结果文件/日志/告警；硬异常写 hold。`auto-day` 取 triage `date` |
| `control/proposal-import/channel.ts` / 新 `proposal-auto-io.ts` | L3 安全读/原子写 helper：`realpath` containment、非符号链接目录/文件、属主、禁组其他写、大小；日期文件名校验；结果文件原子写 0600（不改 L2 请求/审批通道契约） |
| `control/proposal-import/serve-wire.ts` | 装配组合面：`check()` 先 L2 人工后 L3 自动（共享锁）；默认关仍返回 `undefined`；`ServeProposalImportConfigLike` 增加新键；L3 不要求审批密钥（L2 仍按既有规则） |
| `control/proposal-import/consumer.ts` | 抽出建单共用段后保留 L2 人工语义；`switchesOn` 改为枚举闸（不再硬要 `===false`）；修正/补齐平台二次校验精确匹配与测试；L2 索引/note 不回归 |
| `control/proposal-import/index.ts` | 导出 auto 面/类型（维持边界） |
| `scripts/ops/proposal-auto.mjs`（新，只读 dry-run） | 给定 `--triage/--l0/--date/--mode` 重算资格、白名单、去重（可选 `--seen`）、帽，输出 would-create/skip 原因；不写平台/台账/kv/公司目录，不调 LLM；供 canary 演练 |
| 测试：`apps/daemon/test/v2/control/proposal-import-auto.test.ts`、`-wiring.test.ts`、config 测试、`scripts/ops/proposal-auto.test.mjs` | 单测/集成（fake platform + ledger）：配置兼容/非法；默认关零读写；全部门槛与缺字段 skip 原因；P0/P1/medium/high/禁止域/缺 domain/缺 mechanical/缺验收；去重索引/批内重复/平台重复（含 `-2` vs `-20` 整行边界）；canary=1/on=3/配置 0/3 上限；L2 人工与 L3 同拍不重复、L2 日帽独立；kill 未知态/hold 未知态 fail-closed；坏 JSON/缺文件/L0 坏行/路径越界/符号链接/权限过宽/日期不匹配/settle/grace；每日一次与崩溃重试/失败不写索引/重试上限；成功 payload（初始态新单/无 assign/无 approve/desc 自动版块/索引字段/PATROL actor=daemon:auto-l3/content_hash）；结果文件无宿主路径；既有 L2 28 例与 config/gateway/control 回归全绿；无 skip/only/空断言 |

- **不破坏 L2 人工路径**：L2 请求/审批/验签/回执/`proposal.import.lastSeenId`/P0-P1 日帽/`intent=proposal-import` note/索引形状保持；仅放宽 `proposalAutoCreate` 枚举闸与抽取共享函数；默认关行为零变化。实现单须引用本文章节号与 §1.2 不做边界，并跑 `bun run test` / `tsc --noEmit` / `node scripts/guards/boundaries.mjs` / `node scripts/ops/precommit-gate.mjs`（证据留档）。
- **canary 演练**：先 dry-run 历史 triage（当前无 domain 应全 skip）；构造 fixture 覆盖 P2-low 通过、超帽、重复、坏文件；staging/fake 正向建单 + 索引 + PATROL + 结果回执；演练 kill/hold 热停与重启后状态保持；确认无密钥/宿主路径泄露。

## 8. 回滚与演练

### 8.1 回滚路径（逐级可退回，不动代码/不删数据）

1. **只停 L3、保留 L2 人工（热，推荐日常降级）**：置 `daemon_kv proposal.auto.hold=1`（仅 L3 停，L2 人工继续；无需重启）。
2. **关回 L2（配置）**：`proposalAutoCreate=false`（或 `canary`），备份 yaml → 校验 → 受权窗口重启（配置启动装载，不热重载；重启另单批准）。
3. **全停新建单（热）**：`daemon_kv proposal.kill=1`（停 L2 人工与 L3 自动的新入口；未知态 fail-closed）；或 `proposal.import.enabled=false`（通道关，需重启）。
4. **总闸**：`proposalProgram.enabled=false`（需重启）；已建单/在途单按正常流程收口。
5. **已建单/索引/审计**：不删除、不关闭、不改写历史；保留 `proposal_id`、`proposal.*` 索引与 `PATROL`；在途单不杀，由人工/常规流程处置；索引保留使恢复后不会重复建单（同键仍跳过，需人工确认是否复用/作废）。
6. **回退后验证**：确认无新自动建单、L2 人工不被误停（hold 场景）、kill 场景两路均停、结果/日志显示停止原因。

### 8.2 演练清单（启用前/每次升档前）

- [ ] `proposalAutoCreate: false` 默认关启动：`proposalImport` 组合面 `undefined`，零读取/零建单/零索引。
- [ ] 非法配置（`true`/未知串/`autoCreateDailyCap=4`/时区坏/白名单含 `security`）→ `parseDaemonConfig` 拒启并明报，不静默降级。
- [ ] dry-run 历史 triage + L0：无 `domain` 全 skip 并给出 `white-list-domain-missing`；构造 fixture 下 P2-low 域通过、P0/P1/medium/high/禁止域不通过。
- [ ] fake/staging：canary 第 1 张建单成功（初始态新单、无 assign/approve、验收块、PATROL actor）；第 2 张同键/重复请求跳过不建；超日帽 skip。
- [ ] 失败演练：网关抛错不写索引、未标 done、下拍重试；连续失败达上限告警；坏 JSON/缺 L0 整日 blocked 零建单。
- [ ] 热停演练：`proposal.auto.hold=1` 仅停 L3、L2 人工请求仍可建；`proposal.kill=1` 两路均停；未知值 fail-closed；恢复需显式清位并获授权。
- [ ] 回退演练：`on → canary → false`（含重启窗口/备份还原/health）、确认已建单与在途单未被删/关/杀。
- [ ] 泄露检查：结果文件/日志/PATROL/描述无密钥、签名、宿主绝对路径、原始坏行；出站过密钥扫描。

## 9. 风险与未决问题（待制作人拍板）

1. **批准点与节奏**：是否确认「L2 满 2 周（2027-01-04/06）且零事故 → 制作人书面批 canary（≤1/日、仅 P2-low）→ canary ≥7 日达标 → 再书面批 on（≤3/日）」且每档不自动升级？12-21 首日 L2 缺陷/3 张坏单是否计入「零事故」窗口，请裁定。
2. **白名单与 `domain` 字段**：是否同意 L1 triage 增加冻结枚举 `domain`（默认允许 `docs/tests/readonly-ops/observability`，硬禁止跨部门/契约/权限/安全/生产配置/预算/组织/部署/凭据）；在 L1 上线 `domain` 前 L3 全量 skip、零建单是否接受？是否还需额外的保守条件（如仅 `readonly` 类、排除 `tests`/代码改动）？
3. **日帽与计数口径**：canary 1/日、on 3/日（全局自动建单，按 `auto_day` 计数、只计成功建单、不跨日补建）是否确认？L2 人工日帽独立、L3 不占人工帽是否确认？`autoCreateDailyCap` 是否允许调小至 0（禁自动）？
4. **触发时点/时区**：默认 `runAfter=09:00`、`timezone`=daemon 本地时区、`settleSeconds=60`、`graceMinutes=60`、只处理当日 `date` 且不补跑历史，是否确认？还是希望固定某一公司时区/更晚时点（如 L1 triage 稳定后 10:00）？
5. **无人值守失败告警渠道**：当前设计为结果文件 + 日志 `[ALERT]` + Lead/PR-1 每日巡检；是否需要在首期就接入现有通知/升级通道主动告警（不新增事件词的前提下另立单）？告警接收人/时限（如 blocked 30 分钟内）请指定。
6. **自动降级/恢复权限**：机器硬降级写 `proposal.auto.hold` 后，谁有权清除（制作人/Lead/授权 ops）；指标越线降级由每日只读脚本出报告、经授权写 hold，是否接受，还是要求 daemon 自动写 hold（需要把指标复算纳入 daemon）？阈值（否决率 >10%、新单消费率 <50%、canary 1 张即停）是否确认？
7. **L3 与 L2 交叉开关**：L3 要求 `proposalProgram.enabled && proposalProgram.l2 && proposal.import.enabled` 且 `proposalAutoCreate∈{canary,on}`；即 L2 通道关闭时 L3 自动也不独立运行（回 L2 只关 L3 开关），是否确认？L3 不要求审批密钥（L2 人工仍要求）是否确认？
8. **审计 actor 命名**：事件/索引 actor 用 `daemon:auto-l3`（与既有系统 actor 风格一致），不使用 LEAD-0/制作人/`SYSTEM`；如制作人希望固定 `SYSTEM`/`AUTO-L3` 请指定（仅命名，不改语义）。
