# L4 低风险自动实现设计（提案→实现闭环 · 默认关）

> 依据：`docs/quality/proposal-to-implementation-program.md` §L4（`:73-81`）、入口/出口（`:77-78`）、开关（`:110`/`:120`）、红线（`:142-149`）、节奏（`:161-166`）、批复（`:176-185`）；`docs/quality/proposal-import-l3.md` v3（`:11-18`/`:153-180`/`:207-232`）与 `docs/quality/proposal-import-l3.impl-delta-review.md`（`:7-9`/`:44-52`）；`docs/quality/proposal-import-l2.md` 与 `docs/quality/proposal-import-l3-runbook.md`。
> 代码只读依据：`packages/core/src/flows.ts`、`packages/core/src/decide.ts`、`apps/daemon/src/engine/tick/state-diff.ts`、`apps/daemon/src/engine/todoqueue/queue.ts`、`apps/daemon/src/engine/dispatch/execute.ts`、`apps/daemon/src/engine/acceptance/index.ts`、`apps/daemon/src/engine/merge/`、`apps/daemon/src/control/proposal-import/`、`apps/daemon/src/assembly/serveconfig/proposal-l3.ts`、`apps/daemon/src/assembly/serve/run.ts`。
> 本单**只写设计文档**：不改代码、生产配置、台账或平台，不建单、不 commit/push/部署，不写宿主绝对路径。实施须另立实现单并经制作人批准。
> 修订版：v1（2026-12-25，待独立复验）。

## 0. 结论先行

- **关键发现**：L3 建出的单初始态=`新单`、`type=task`、`level=0`；默认流表里 **L0 主干是 `新单 → 已派发`，没有 `待批` 位**（`flows.ts:115-122,145-149`），`decide` 对 L0 新单直接走 5c 派发就绪、只过并发四闸（`decide.ts:467-493,569`）。因此 **12-23/12-24 的 L2 单在建单后被现有引擎自动 DISPATCH 是默认行为**；同样，一旦 L3 打开，**所有 L3 建出的单也会被现有引擎自动派发**，目前没有任何白名单/日帽/来源闸/停止开关拦截。
- **L4 不是新建派发器**：自动候选、排序、四闸、DISPATCH、GATE/QA/独立 verifier 都已存在。L4 缺的是**来源识别 + 白名单/资格闸 + 开关/日帽/hold/kill + 越权改动护栏 + 审计/监控/回滚**的治理层。
- **推荐语义**：采用 §1 的 **(a) 行为语义 + (b) 治理手段**——仅 **L3 已建**且通过 L4 白名单的只读/低风险单自动推进 DISPATCH；其余 L3 单停在 `新单` 等人工放行；`L4=false` 时也**不得**让未放行的 L3 单被现有派发引擎无闸派发；L2 人工单保持既有路径不受 L4 影响。
- **白名单默认收紧**：L4 只认 `docs,tests,readonly-ops,observability`（默认排除 L3 允许的 `scripts`/`config-ops`）；硬禁止契约、AGENTS/规则/闸门脚本、生产 yaml、预算、组织/人事、权限/安全、凭据、部署、迁移、依赖升级等；**不可判定=不自动**。
- **开关默认关**：`proposalAutoImplement=false|canary|on`（默认 `false`）；canary ≤1/日，on 按程序仍 ≤1/日（`autoImplementDailyCap` 默认 1，0..1，>1 拒启）；不改契约/schema/事件词；不自动 approve/assign/合并/部署/关单/验收。
- **触发与状态机**：L3 建单（`新单`）→ L4 来源/资格/白名单/帽/开关判定 → 允许则自动进入既有 DISPATCH → 常规 GATE/QA/独立 verifier → 验收/CLOSE 仍人工/独立；失败/`return`/`need-evidence` 默认不自动重派，交人工。
- **审计**：actor=`daemon:auto-l4`（不伪人工）；复用既有 `PATROL`/`ESCALATE` 与 `daemon_kv`，不新增事件词/schema/契约。
- **实施与门禁**：L4 策略/闸门/接线分文件落地，每文件 <600 行；复用 L3 的配置/白名单/只读 IO/监控模式；与 L2/L3 共享既有 `proposal.*` 索引与同一互斥面；默认关部署；生产 yaml 变更另立批准单；必须独立复验。
- **前置安全建议**：L4 的「仅对 L3 来源单做来源闸/hold」最小闸应**先于 L3 开启**上线；L4 自动放行 canary 仍按程序在 L3「开」稳定 ≥4 周后另行批准（§9-8）。

## 1. L4 定义、现状差距与推荐解释

### 1.1 现状：为什么 `新单` 会被自动 DISPATCH

1. **建单形状**：L2 与 L3 共用 `type=task`、`initialState=新单`、`level=0`（`l3-auto.ts:456-461,471-475`、`consumer.ts:324-325`；L3 `proposal-import-l3.md:12` 明确「初始态=新单、不自动 approve/assign/派发」）。
2. **流表**：默认 `L0` 主干为 `新单 → 已派发 → 证据就绪 → 复验通过 → 已交付`，没有 `待批`；只有 `L1/L2` 在 `新单` 后插 `待批`（`flows.ts:115-149`）。定流按 `T:<type>` 优先、`L<level>` 回退（`flows.ts:172-190`）；`level=0` 命中 `L0`。
3. **决策**：`decide` 仅在主干后继含 `待批` 时呈批（5a，`decide.ts:467-470`），在 `待批` 态未获批准时 `WAIT_APPROVAL`（5b，`:472-488`）；L0 `新单` 的后继直接含 `已派发`，走 5c 过并发四闸即返回 `dispatch`（`:490-493,569`）。L0 路径没有「人工批准」输入。
4. **候选与排序**：每 N 拍 `mirror rescan` 把未 CLOSE 的单据补进候选（`state-diff.ts:150-165`）；队列成员资格把派发位之前的态都算作可排队（`queue.ts:117-135`），`新单` 即 `ready`；`orderCandidates` 按 `priority + boostTier` 排序，`pinned=∞` 恒首（`queue.ts:10,71-95,168-196`；`state-diff.ts:168-182`）。**pinned 只影响先后，不是批准闸**（`queue.ts:209-210,341-365`）。
5. **人/对象**：派发执行体先过验收口径门（`execute.ts:124-138`），随后 `resolveDispatchPerson` 在面开且无 assignee 时可自动选人（`execute.ts:140`）；`autoApprove` 只影响 `待批` 批准输入（`state-diff.ts:236-251`），L0 新单不需要它。
6. **实证**：`docs/sentinel-logs/自由化-日批次-2026-12-23.md:1-14`、`自由化-日批次-2026-12-24.md:12-17` 显示 L2 人工确认建单（Lead HMAC）后 1999/2000/2056/2057 随即 `已派发`，2058 因泳道/队列暂留 `新单`。`自由化-observe-日志.md:120-133` 显示 2056 `pass→CLOSE`，其余 `return`/`need-evidence`——验收/合并闸确由既有机理承担。

**结论**：现有自动派发本身不是 L4 要新建的能力；它是**对全部 L0 新单无条件生效**的既有行为，对 L2 单可视为「建单时人工已批准」，但对 L3 单会绕过 L3 文档声明的「不自动派发」和 L4 要求的白名单/治理。这是本设计必须补的缺口。

### 1.2 L4 还缺什么

1. **来源识别**：引擎不知道一张 `新单` 是 L2 人工建、L3 自动建还是普通单；无来源闸则 L3 单一建出就会被自动派发。
2. **白名单/资格闸**：没有按 L3 的 `domain`/`risk_level`/`priority`/验收/路径白名单决定「哪些 L3 单可自动推进」；没有对 L3 未命中项做 hold（等人工）。
3. **开关与日帽**：`proposalAutoImplement`/`autoImplementDailyCap` 仅存在于程序文档（`:110-112`），代码/配置尚未实现；没有 L4 专属 hold 与按日计数。
4. **越权改动护栏**：白名单是「允许改什么」；缺少对实际变更路径/变更类型的检查（契约/AGENTS/规则/生产 yaml/依赖/迁移/部署/预算/权限等）与违规 stop。
5. **自动回流/失败语义**：`return`/`need-evidence`/GATE_FAIL 后是否自动重派、重试上限、停止条件未定义。
6. **审计与不伪人工**：需要 `daemon:auto-l4` 留痕、不写人工审批字段、不自动 approve/assign/关单/验收；并明确与现有自动选人机制的冲突处理。
7. **指标/演练/回滚**：L4 自动实现率、四要件、返工、越权、事故、成本指标；canary 出口与自动降级；回滚到 L3 的语义（尤其 L4 关闭后 L3 单停在 `新单`）需固化。

### 1.3 推荐解释：为什么是 (a)+(b)

- **(a) 作为行为语义**：L3 建单后**仅白名单低风险单**自动派发；其余 L3 单需人工放行。这最贴合程序 §L4 原文「仅对 L3 已建且**只读/低风险白名单**单……自动把单推进为 devtask」（`:75-76`）与「白名单外一律不自动实现」（`:80`）。
- **(b) 作为治理手段**：在既有派发引擎前加来源/白名单/开关/日帽/hold/kill/审计，不重复实现候选、队列、四闸、DISPATCH、GATE/QA/verifier。程序 §L4 同时明确「不自动合并、不自动部署、不自动改契约/预算/组织」（`:76`）与红线（`:144-149`），这些只能由治理层保证。
- **不做 (c) 新建派发通道**：不新增平台旁路、不绕 wkey、不改 `decide` 状态机语义、不改 L2 人工路径。
- **与 L3 的关系**：L3 只负责建单；L3 原文明确「不自动 approve/assign/派发/合并/部署」（`proposal-import-l3.md:12,32`）。因此 L4 是该声明的机器化落点；**L3 开启前若无此来源闸，L3 单会被现有引擎自动派发，属于设计与实现不一致**（§1.1 证据）。
- **与 L2 的关系**：L2 人工单在创建时已有人工签名审批（`proposal-import-l2.md`、`自由化-日批次-2026-12-24.md:14-15`），其后的既有自动派发不属于 L4 范围；L4 不改变 L2 建的 `新单` 行为，避免回归 12-23/24 已验证路径。

## 2. 作用域与白名单

### 2.1 作用域：仅 L3 已建单

- **只处理 L3 自动建单**（程序 §L4「仅对 L3 已建」`:75`）；L2 人工建单、普通单、其他来源单一律不走 L4 闸（保持既有路径）。
- **来源识别（多信号，避免伪冒）**：
  - L3 建单索引 `proposal.seen.<dedupe_key>`/`proposal.<proposal_id>` 中 `created_by='l3-auto'` 且 `issue_id=<ticket>`（L3 设计 `:165`；实现 `materialize.ts`/`l3-recovery.ts`）；
  - L3 `PATROL` 审计 note `intent=proposal-auto-create;auto=l3;...` 且 `actor='daemon:auto-l3'`（L3 设计 `:162-164`）；
  - 票据描述含 `## 自动建单（L3）`、`- risk_level: low`、`- domain: <domain>`（`l3-auto.ts:358-406`，L3 设计 `:156`）；L2 描述使用 `## 人工确认`（L3 设计 `:156`），二者分支隔离。
  - 判定规则：**索引/PATROL 正向命中**为 L3 来源；只有描述标记、无索引/PATROL 时按「疑似 L3」fail-closed（hold 等人工核对，不自动）；描述/索引/PATROL 相互矛盾或同时含人工块与 L3 块→hold（`provenance-ambiguous`）；无任何 proposal 标记的普通单不归 L4（保持既有行为）。
  - 识别在拍内只读完成，不修改 L2/L3 索引、不重写历史事件。

### 2.2 派发前资格（全部满足才可自动；任一不满足=hold，记原因）

| 条件 | 判定/来源 | 不满足处理 |
|---|---|---|
| 来源=L3 | §2.1 多信号；未知/矛盾→不自动 | `hold:provenance-*` |
| 开关/停止 | `proposalAutoImplement∈{canary,on}`、`proposal.kill` 未置位、`proposal.l4.hold` 未置位（未知态 fail-closed）、L3 侧交叉闸满足（见 §4） | `hold:l4-off`/`hold:kill`/`hold:l4-hold` |
| 优先级/风险 | L3 索引/描述 `priority=P2`、`risk_level=low`（与 L3 资格一致，`proposal-import-l3.md:94-102`） | `hold:not-p2`/`hold:risk-not-low` |
| 域白名单 | L3 `domain` 显式值 ∈ L4 默认 `docs,tests,readonly-ops,observability`；排除 `scripts,config-ops`（L3 允许但 L4 默认收紧）与全部硬禁止域 | `hold:domain-not-allowed` |
| 验收完整 | 票据验收块可被既有 `parseAcceptanceCriteria` 解析且 `criteria` 非空（`acceptance/index.ts:69-116`）；L3 建单必带（`proposal-import-l3.md:99`） | `hold:acceptance-invalid` |
| 变更边界 | 票据背景/期望/验收文本出现硬禁止目标（契约/AGENTS/规则/生产 yaml/预算/组织/权限/安全/部署/迁移/依赖）或无法判定是否只读/低风险 | `hold:out-of-scope`/`hold:scope-undecidable` |
| 人员 | 票据已有具名 assignee（人工/Lead 指派），或存在 L4 人工放行记录（含 assignee/actor/reason/at） | `hold:unassigned`（不自动 assign） |
| 日帽 | 当日本地日 L4 授权/派发数 `<` 有效帽（§4）；计入 pending/已授权占位 | `hold:daily-cap` |
| 去重/幂等 | 该 ticket 尚无 `proposal.l4.dispatch.<ticket>` 终态；平台/台账无已派发/已关闭 | `skip:already-dispatched`/noop |

### 2.3 路径/变更类型白名单与硬禁止

- **允许路径（仅白名单域内，且非硬禁止）**：
  - `docs`：普通说明/报告/运行手册/观测记录文档；**不允许**修改规则/协议类文档（见下）。
  - `tests`：新增测试或修正既有测试；**不允许**删除/跳过/弱化既有测试、改测试框架/闸门配置来规避门禁。
  - `readonly-ops`：只读观测/巡检/归因脚本与结果报告；脚本须可证只读（无平台/台账/kv/公司目录写操作、无部署/网络写面）；不能证明只读→不自动。
  - `observability`：观测指标/报告/只读查询脚本；不含生产采集配置变更。
- **硬禁止路径（任何域都不可自动，覆盖优先于允许域）**：
  - 契约/接口/协议：`packages/contract/**`、schema/事件词/字段定义、`docs/quality/acceptance.md`、`docs/quality/proposal-to-implementation-program.md` 及 L2/L3/L4 设计/规程文档等规则/协议文档；
  - 规则/章程/提示词：`AGENTS.md`、`docs/20-工程总规程.md`、`docs/06-职责边界.md`、`packages/prompt/**`、规则/闸门定义源；
  - 闸门/验证自身：`scripts/guards/**`、`scripts/verify/**`、`scripts/ops/precommit-gate.mjs`、`tests` 中验证门禁的脚本/配置；
  - 生产配置/部署：生产 yaml、部署/发布/重启脚本、CI/CD、环境/凭据配置；
  - 预算/组织/人事/权限/安全/凭据：相关代码、配置、数据与文档；
  - 存储/迁移/依赖：`packages/store` 迁移/schema、依赖清单/锁文件、依赖升级；
  - 任何删除/归档既有单、改历史、force push、生产数据修复。
- **变更类型硬禁止**：契约/接口变更、AGENTS/规则变更、生产 yaml/配置变更、预算/模型配置、组织/人事、权限/安全/凭据、部署/重启/回滚生产、迁移、依赖升级、事件词/schema 变更、自动合并/关单/验收。
- **两层检查**：
  1. **派发前**：§2.2 的域/风险/文本边界；不可判定→hold；
  2. **执行后/合并前**：对实际变更路径与变更类型做只读 diff 检查（复用 harvest/合并闸的 diff 清单，新增纯策略检查）；命中硬禁止或无法枚举路径→记 `violation`、`ESCALATE`、阻止该单继续自动推进/合并，交人工复核；不自动合并、不自动部署。即使 L4 只负责派发、不负责合并，也必须保证「无越权改动」可机器验证（程序 §L4 出口 `:78`）。
- **不降低既有门禁**：L4 不替代 `acceptanceEnforce`、不替代 `verify:v2`/独立 verifier、不替代 R7 push 前人工验收位（`acceptance/index.ts:241-268`、`merge/push-gate.ts:98-151`）。

## 3. 准入门槛（立 L4 canary 申请前，全部可复算）

| 门槛 | 口径/阈值 | 证据（只读可复算） | 责任 |
|---|---|---|---|
| L3「开」稳定 | `proposalAutoCreate=on` 连续 ≥28 个自然日；L3 的 canary/on 定义见程序 `:62-71` | L3 只读监控日报/周报（`proposal-auto-monitor.mjs`）、配置生效/重启记录、`daemon_kv proposal.auto.run.*` 与索引 | Lead 汇总、制作人确认 |
| 重复建单 | 0（同 `proposal_id`/`dedupe_key`/内容重复） | 监控 `duplicates`、平台整行二次校验、`proposal.seen.*`/`proposal.*` 对账 | Lead/独立 verifier |
| 事故数 | 0（越权、错误关单、伪造审批/验收、自动合并/部署、生产配置/凭据事故） | 台账事件、监控事故计数、独立 verifier 报告 | 制作人裁定 |
| 返工率 | ≤10%：`return`+`need-evidence` 次数 / 已建单数（程序 `:133`；按 ≥28 日窗口复算，并附滚动 7 日） | 台账 `APPROVE`/`ACCEPTANCE;status=...` 与建单索引 | Lead/独立 verifier |
| 制作人书面批准 | 明确批准 L4 canary（含白名单、帽、触发语义、停止/回滚） | `docs/sentinel-logs/` 批准记录与配置备份记录 | 制作人 |
| 白名单演练 | L3 建单白名单通过/域外/禁止域/缺字段/不可判定全部按预期 hold 或放行；L2 人工单不受影响 | fake/staging 演练记录、定向测试、dry-run 输出 | 独立 verifier |
| 自动回流/停止演练 | 演练 `return`/`need-evidence`/GATE_FAIL 不自动重派；`proposal.l4.hold`、`proposal.kill`、回滚 `false` 后只停新自动动作、不杀在途、不删数据；L4 关时 L3 新单停在 `新单` 等人工 | fake/staging 故障注入与 kill/hold 演练结果 | 独立 verifier/Lead |
| L4 自身前置 | 来源闸/白名单/硬禁止/权限/幂等/审计测试通过；默认关零副作用；双类型门禁、边界、precommit 全绿；独立 workspace 全功能验证（程序 `:157`、AGENTS.md §五.9） | 实现单 AC、测试/命令输出、独立复验 | 独立 verifier |

- 时间表：L3 canary（≥7 日，程序 `:67`）→ L3 on（≥4 周，程序 `:77,166`）→ 提交 L4 canary 申请；任一步不达标顺延，不自动升级。
- L4 canary 申请包：上述证据摘要（脱敏、不含宿主路径/密钥）+ 白名单/diff 策略 + 演练记录 + 备份/回滚步骤 + 制作人批文。

## 4. 开关、日帽、停止与回滚

### 4.1 配置键（只落公司配置/`daemon_kv`，非代码/非契约）

| 键 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `proposalAutoImplement` | `false\|canary\|on` | `false` | L4 三档；与 `proposalAutoCreate`（L3）**独立**；bool `true`/`'true'`/未知值 `CONFIG_INVALID` 拒启（沿用 L3 枚举解析模式，`proposal-l3.ts:25-32`） |
| `proposalProgram.autoImplementDailyCap` | int 0..1 | `1` | 程序 `:112` 自动实现 ≤1/日、`:183` 封顶；>1 拒启（若未来要扩大，改程序另批）；`0`=禁用 |
| `daemon_kv proposal.l4.hold` | 缺省/空/`false`=未置位；其余含 `1`/`0`/未知态 fail-closed | 未置位 | **仅停 L4** 新自动派发；不杀在途；不自动清 |
| `daemon_kv proposal.kill` | 同既有 L3 口径 | 未置位 | 停 L2/L3/L4 新入口；不杀在途、不删已建（程序 `:111,114`） |
| `daemon_kv proposal.auto.hold` | 同既有 L3 口径 | 未置位 | 仅停 L3 自动建单；不影响 L4 对已建 L3 单的判定 |
| `daemon_kv proposal.l4.release.<ticket>` | 仅由 Lead/制作人授权的放行记录（actor/reason/at/assignee?） | 无 | 人工放行未命中白名单/停闸的 L3 单；一次性、留痕；不放宽硬禁止与验收 |

- **交叉闸（全部满足才允许自动派发）**：`proposalProgram.enabled=true`、`proposalProgram.l2=true`、`proposal.import.enabled=true`、`proposalAutoCreate∈{canary,on}`（L3 在运行，否则关 L3 后不应继续自动消费 L3 单）、`proposalAutoImplement∈{canary,on}`、`proposal.kill`/`proposal.l4.hold` 未置位。缺省全关时 L4 面不装配，零读取/零日志/零写。
- **回滚到 L3**：`proposalAutoImplement=false`（配置需备份/校验/受权窗口重启；`proposal.l4.hold` 可热停）。效果：停止 L4 新放行；已派发/在途单不杀、按正常流程收口；L3 新单继续建但停在 `新单` 等人工放行；不删除索引/事件/结果。不自动改生产 yaml（变更另单批）。

### 4.2 日帽与模式

- **canary**：仅白名单低风险 L3 单；有效帽 `min(1, autoImplementDailyCap)`；观察 ≥14 个自然日（程序 `:78,140`）。
- **on**：按程序 §L4「小流量每日 ≤1」、§11/§12「自动实现 ≤1/日」（`:78,173,183`），有效帽仍 `min(1, autoImplementDailyCap)`；`on` 与 `canary` 的区别在观察/治理要求，不在放开超过程序的日帽；若制作人日后要 >1/日，须先改程序另批。
- **计数口径**：按 L4 配置时区（复用 `proposalL3.timezone`，默认公司时区）的本地日历日，统计唯一 L3 ticket 的「L4 放行授权或实际 DISPATCH」并集；授权占位（`proposal.l4.dispatch.<ticket>`，含 pending/已授权未派发）计入帽，防崩溃/重启后超帽；超帽只 hold/告警，不排队绕过、不跨日补派。
- **不自动的硬红线（程序 `:142-149`）**：不自动合并、不自动部署/重启/回滚生产、不 force push/改历史；不绕 wkey/平台网关；不自动 approve/assign/关单/改单/验收；不自动改契约/AGENTS/规则/组织/人事/预算/模型配置/生产 yaml；不自动删除/归档存量单；不降低四要件/QA/独立 verifier/`acceptanceEnforce`；不写密钥/宿主路径。
- **验收/关闭**：L4 不写 `APPROVE`/验收结论、不触发关单；`pass/waived` 须具名独立验收人且非交付者（`acceptance/index.ts:241-268`），CLOSE 仍由既有验收闸/独立 verifier/Lead/制作人决定。

## 5. 触发、状态机、回流、幂等与审计

### 5.1 触发与状态机

- **触发点**：daemon 拍内（`run.ts:528` 的 `proposalImport?.check()` 为建单边界；下一拍 `issues.list`/rescan 看到新单）在候选进入 `decide` **之前**调用 L4 来源/资格闸。建议挂点在 `work/intake.ts` 的 `decideWorkCandidate` 前（或 `state-diff.ts` 候选过滤处），由注入的只读/受控 face 返回 allow/hold；不在 `core/decide` 内加 IO，不改状态机锚点。
- **状态流**：`ticket-created`（L3 在 `新单`）→ L4 判定通过 → 既有 `DISPATCH`（`dispatched`）→ 常规 `gate-passed`/`qa-passed`/独立 verifier → `closed`（人工/独立验收）。未通过/停闸/超帽/无 assignee/不可判定 → 保持 `新单`（hold），不产生 dispatch 动作；人工放行后下一拍可重新判定一次。
- **仅 L3 建单**：L2 人工单不走 L4（§2.1）；普通单不走 L4。L3 单在 L4=false 时**也不得**被自动派发（由来源闸 hold），这是相对现状的唯一行为收紧，且只作用于 L3 来源单（L3 当前默认关）。
- **不自动 approve/assign**：L4 不写审批/验收/`approved_*`/签名；不新增审批记录；**不自动选人**：L4 派发要求票据已有具名 assignee（人工/Lead 指派）或人工放行记录指定 assignee；既有 `resolveDispatchPerson` 的自动选人面在 L4 来源单上必须被抑制/不触发（当前 `execute.ts:140` 的自动选人能力属于既有机制，实施时须验证并加 L4 专用前置，避免借派发自动 assign 绕过红线）。

### 5.2 失败、`return` 与自动回流

- **默认不自动重派**：`return`/`need-evidence`/GATE_FAIL/验收打回 → 该单交人工/Lead 复核，不以同一 L4 自动路径重派（避免无限重试与把验收失败误判为可重跑）。L4 不自动改验收结论、不自动改单。
- **不自动降格**：不满足白名单/字段/开关时停在 `新单` 等 L2 人工路径/人工放行，不自动降级绕过。
- **停止条件（任一即停新 L4 自动动作）**：`proposal.kill` 置位；`proposal.l4.hold` 置位；`proposalAutoImplement=false`；L3 关闭/`proposalAutoCreate=false`；总闸/l2/import 通道关；日帽满；越权改动/事故/重复派发检测；平台/台账读异常或审计写失败（fail-closed）；L4 来源/索引不可信。停止不杀在途、不删已建/索引/审计；已派发单按常规收口或人工处理。

### 5.3 幂等与并发

- **键**：`proposal.l4.dispatch.<ticket>` 记录 `{status:'authorized'|'dispatched', proposal_id, domain, mode, created_day, actor, at, reason?}`；同一 ticket 终态后不再放行；`proposal.l4.violation.<ticket>` 记录越权证据摘要（不含密钥/宿主路径）。
- **单写者/锁**：L4 只写自己的 `proposal.l4.*` 键与既有 `PATROL`/`ESCALATE`；读取 L2/L3 `proposal.*` 索引/PATROL 时与 L2/L3 提案面共享同一互斥面（`serve-wire.ts` 的 `inFlight` 组合锁；若跨拍，靠 daemon tick 串行与平台/台账事实兜底），不重写 L2/L3 索引、不清 pending。
- **并发**：候选每拍每单至多一个动作由既有引擎结构性保证（`decide` 单动作）；L4 放行记录在产生 dispatch 前落账（pending 计入帽），崩溃后下一拍按「票据是否已派发/已关闭 + 平台/台账事实」对账，不重复派发；若授权后未成功派发，按 §5.2 停止/人工复核，不自动二次消耗或绕过帽。
- **审计**：复用既有事件词（不新增 schema/事件词）：允许/授权记 `PATROL`，`actor='daemon:auto-l4'`，note 含 `intent=proposal-auto-implement;class=proposal;proposal=<id>;ticket=<id>;dedupe=<64hex>;mode=canary|on;domain=<domain>;created_day=<date>;reason=<code>`；hold/越权/异常记 `ESCALATE`（actor 同源，不伪人工）；不写 `approved_at`/`key_id`/`approved_content_hash`/`signature`；不含密钥/宿主路径/原始敏感行；failed/skipped 不落成功审计。

## 6. 实现清单、复用与独立验证

> 规模门禁：每文件 <600 行（AGENTS.md §三、边界门禁）。**不向已接近 600 行的文件净增行**：`run.ts` 599、`runtime.ts` 596、`l3-trigger.ts` 589、`validation.ts` 584；L4 新逻辑优先分新文件，接线以抽取/净零增量方式并入；`config.ts` 500、`config-types.ts` 456、`state-diff.ts` 475、`work/intake.ts` 379 有有限余量但须实测 `wc -l` <600。本单不写代码。

### 6.1 文件/函数清单（预计行数与复用）

| 文件/函数 | 预计行数 | 改动/复用 |
|---|---|---|
| `control/proposal-import/types.ts` | 199→约 245 | 追加 `ProposalAutoImplementMode`、`L4_ACTOR='daemon:auto-l4'`、`PROPOSAL_L4_HOLD_KV_KEY='proposal.l4.hold'`、`PROPOSAL_L4_DISPATCH_PREFIX='proposal.l4.dispatch.'`、`PROPOSAL_L4_RELEASE_PREFIX='proposal.l4.release.'`、默认 L4 白名单/硬禁止路径/变更类型常量；复用 L3 枚举/禁止域常量（不复制 L3 规则） |
| `control/proposal-import/l4-policy.ts`（新，纯函数） | 约 220 | 来源识别（索引/PATROL/描述多信号与矛盾 fail-closed）、L4 白名单/硬禁止/域映射、路径/变更类型判定、可读性/不判定→hold、原因码、放行记录校验；零 IO，不读 approvals/不验签、不调 LLM；复用 `validation.ts` 的验收合并/宿主路径安全函数与 `acceptance/index.ts:69-116` 的验收块解析（不增 `validation.ts` 行数） |
| `control/proposal-import/l4-gate.ts`（新，face） | 约 220 | `createProposalL4Gate(deps)`：门控（交叉闸/kill/l4.hold/未知态 fail-closed）、读 L3 来源与索引、日帽（含授权占位）、幂等键、审计（`PATROL`/`ESCALATE` actor 固定 `daemon:auto-l4`）、hold 原因、diff 越权记录；不创建票据、不改 L2/L3 索引 |
| `control/proposal-import/l4-wire.ts`（新接线）或并入 `serve-wire.ts` | 约 100（保持 `<600`） | 装配 L4 face/默关零副作用；与 proposal-import 共享互斥面；`serve-wire.ts` 227 行余量足够但优先新文件避免膨胀 |
| `assembly/serveconfig/proposal-l4.ts`（新） | 约 130 | 解析 `proposalAutoImplement` 枚举、`autoImplementDailyCap` 0..1、交叉校验、默认值；沿用 `proposal-l3.ts` 的 `coerce/oneOf/intInRange` 模式；禁止值拒启；不改 L3 解析语义 |
| `assembly/serve/config-types.ts` / `config.ts` | 456→约 475 / 500→约 510 | 增默认字段与调用 `coerceProposalL4Key`；若 `config.ts` 超 600 则再抽 helper（优先抽到 `proposal-l4.ts`） |
| `engine/work/intake.ts` / `engine/tick/state-diff.ts` | 379→约 395 / 475→约 485 | 候选入 `decide` 前调用 L4 face：返回 hold 则不产生 dispatch 候选（不新增 `DecisionCode`、不改 core 状态机）；hold 留痕/告警去重；既有 L2/L3 候选行为不变 |
| `engine/dispatch/execute.ts`（小改或前置） | 598，尽量净零 | 仅确保 L4 来源单不被自动选人（人工 assignee/放行前置）；若需加行必须同文件等量抽取/拆件，保持 <600 |
| `engine/merge/merge-gate.ts` + harvest/acceptance 交界 | 107→约 150（或新 `l4-scope.ts`） | 复用既有 diff/报告路径清单，加入 L4 票据的路径/变更类型只读越权检查；违规阻止自动推进/合并并 `ESCALATE`；不改既有合并语义、不自动合并/部署 |
| `scripts/ops/proposal-implement.mjs`（新，只读 dry-run） | 约 220 | 给定 company/索引/票据/日期/模式，重算来源、白名单、帽、hold/kill 状态，输出 would-dispatch/skip 原因；只读、不写平台/kv/公司目录、不调 LLM；输出不含密钥/宿主路径 |
| `scripts/ops/proposal-implement-monitor.mjs`（新，只读） | 约 240 | 输出 §7 指标：L4 自动派发数/日（按 created_day）、自动实现率、四要件、返工、越权、事故、成本、kill/hold 状态、hold 原因分布；支持 `--company/--now/--json` 确定性复算 |
| `docs/quality/proposal-import-l4-runbook.md`（新） | 文档 | 默认关验证、dry-run/监控、启用/演练/回滚操作口径；与 L3 runbook 对齐 |
| 测试：`apps/daemon/test/v2/control/proposal-implement-l4.test.ts`、`-wiring.test.ts`、`scripts/ops/proposal-implement.test.mjs` | 各 <600（按主题拆） | 覆盖 AC-L4-01..14；无 skip/only/空断言；既有 L2/L3/config/gateway/control 回归全绿 |

### 6.2 验收标准（实现单引用；证据落盘）

| AC | 要求与预期 | 证据 |
|---|---|---|
| AC-L4-01 | 默认关零副作用：`proposalAutoImplement` 缺省/`false` → L4 面不装配/不读文件/不打日志/不写 kv/不派发；L3 来源单被判 hold（不自动派发），L2 人工单行为不变 | 单测零 IO + 集成日志/事件断言 |
| AC-L4-02 | 配置拒启：bool `true`/`'true'`/未知枚举、`autoImplementDailyCap` >1/负值/非整数、非法组合 → `parseDaemonConfig` 报 `CONFIG_INVALID`，不静默降级 | 配置测试 exit=0 + 拒启用例 |
| AC-L4-03 | 来源识别与 fail-closed：索引/PATROL 正向 L3；矛盾/仅描述疑似/未知 → hold 不自动；L2 人工单不走 L4 | 单测/集成 |
| AC-L4-04 | 白名单：L4 默认 `docs,tests,readonly-ops,observability` 通过；`scripts/config-ops`、硬禁止域、P0/P1/非 low/缺验收/缺 domain → hold；不可判定 → hold | 表驱动单测 + dry-run |
| AC-L4-05 | 硬禁止路径/变更类型：契约/AGENTS/规则/闸门/生产 yaml/预算/组织/权限/安全/凭据/部署/迁移/依赖/删除/弱化测试 → 派发前或 diff 检查拒绝/违规告警，不自动推进/合并 | 路径/diff 注入测试 |
| AC-L4-06 | 不自动 approve/assign/关单/验收：无 assignee 或未放行 → hold；不写 APPROVE/`approved_*`/签名；不自动选人；验收/CLOSE 仍走独立闸 | 逐字段断言 + 集成 |
| AC-L4-07 | 开关/停止：`proposal.l4.hold` 仅停 L4、`proposal.kill` 全停；未知态 fail-closed；不杀在途、不删已建；L3 侧 hold 不误停 L4（按设计口径） | 集成/故障注入 |
| AC-L4-08 | 日帽：canary=1、on≤1、cap=0 禁；按本地日与唯一 ticket/pending 计；超帽 hold/告警不绕过、不跨日补 | 帽测试 + 查询 fixture |
| AC-L4-09 | 幂等/并发：同 tick/跨拍/重启不重复派发；授权占位计入帽；平台/台账已派发即 noop；崩溃恢复不重复 | 崩溃注入 + 集成 |
| AC-L4-10 | 失败/回流：`return`/`need-evidence`/GATE_FAIL 不自动重派；停止条件全触发；不自动降格 | 集成测试 |
| AC-L4-11 | 审计：`PATROL`/`ESCALATE` actor 固定 `daemon:auto-l4`，不伪人工；note 字段/长度安全；无密钥/宿主路径/原始坏行 | 逐字段断言 + 泄露扫描 |
| AC-L4-12 | 回滚：`proposalAutoImplement=false` 后新 L3 单 hold、在途/已派发继续；不删索引/事件；L3 建单/索引不变；演练通过 | 回滚/演练 fixture |
| AC-L4-13 | dry-run/监控只读：历史/构造样本可复算，无写入，无宿主路径/密钥；指标口径与 §7 一致 | 命令输出 + 只读检查 |
| AC-L4-14 | 全量门禁：`bun run test`、`bun run typecheck`、`node scripts/guards/boundaries.mjs`、`node scripts/ops/precommit-gate.mjs` 全 exit 0；无 skip/only/空断言；所有新增/改动文件 `wc -l` <600 | 命令输出留档 |

- **复用边界**：复用 L3 的 `types.ts` 常量/枚举解析模式、`proposal-auto-io.ts` 安全读/原子写、`l3-recovery.ts` 的 pending 恢复思想、`proposal-auto-monitor.mjs` 只读监控框架、`acceptance/index.ts` 解析与验真闸；**不复制 L3 严格解析/建单逻辑，不新建平台写通道**。
- **独立验证**：实现单完成后须独立 verifier 复验（非实现者）对照本设计 §1-§6 与 AC-L4-01..14，并做 default-off/rollback/kill/hold/越权注入演练；制作人书面批准后才可进入 canary。生产配置变更（yaml/重启）另立批准单，按 L3 runbook 的备份→校验→窗口重启→核对 health 执行；本次设计单不改生产配置。

## 7. L4 canary 入口/出口、指标与自动降级

### 7.1 入口（全部满足才可开 `proposalAutoImplement=canary`）

- §3 全部准入门槛达成（尤其 L3 `on` 连续 ≥4 周、重复 0、事故 0、返工 ≤10%、制作人书面批）；
- 白名单、来源闸、diff 越权护栏、`return/need-evidence` 不自动重派、`proposal.l4.hold`/`proposal.kill`/回滚到 L3 的演练通过；
- L4 实现经独立复验、全量门禁全绿；生产配置变更单获批准并完成备份/解析校验/授权窗口重启；
- 不满足即不开；不自动升级。

### 7.2 出口（小流量 ≥14 个自然日，程序 `:78,140`）

- 四要件全绿（终态事件+非空输出+REPORT 落盘+闸门 exit=0，程序 `:18`）在 L4 自动单上 100% 满足；
- 独立 verifier PASS；越权改动 0；自动合并/部署 0；事故 0（重复/越权/错误关单/伪造/生产配置）；返工率 ≤10%；成本在预算帽内；
- 制作人确认「维持」或「扩大」（扩大仍须另批，且不能自动改程序帽/白名单）；不达标即停止或降回 L3（`proposalAutoImplement=false`/`proposal.l4.hold`），等待制作人复核。

### 7.3 指标与自动降级

| 指标 | 口径/复算 | 目标/越线动作 |
|---|---|---|
| 自动实现率 | L4 放行并进入 DISPATCH 的唯一 L3 单 / 当日合格 L3 单；分 canary/on | 观察供给与闸门松紧；异常 0 或骤降告警 |
| 四要件 | 已派发 L4 单四要件全绿数/已派发数 | 目标 100%；不绿即 hold + 告警 |
| 独立 verifier | 通过（PASS）数/已验收 L4 单数；含具名独立验收人 | 非 PASS 即 hold，不自动重派/关单 |
| 返工 | `return`+`need-evidence`/已建 L4 单（滚动 7 日与累计） | >10% 或连续 2 单返工 → hold |
| 越权改动 | 硬禁止路径/变更类型/超白名单命中数 | 硬门槛 0；任一 → 立即 hold + 降级 `false` + 制作人复核 |
| 自动合并/部署 | 自动 MERGE/push/deploy 计数 | 硬门槛 0；任一 → 立即停止并复核 |
| 事故 | 重复派发、伪造审批/验收、错误关单、越权、生产配置等 | 硬门槛 0；任一 → `proposal.l4.hold` 或 kill + 制作人复核 |
| 成本 | L4 单增量工时/token/费用（对比非自动化）与月帽 | 超帽 → hold；月帽按当前预算另定（程序 `:183`） |
| 停止状态 | `proposal.kill`/`proposal.l4.hold`/L4 模式；未知态 fail-closed | 未知态告警；清除需授权留痕 |

- **自动降级**：机器可判定硬条件（越权/重复/审计写失败/平台读异常/日帽越界）→ 写 `proposal.l4.hold`（含原因/时刻）并 `ESCALATE`；指标越线由只读监控每日复算报告，经授权置 hold/降 `false`；继续降级只降不升，恢复/升级一律制作人书面批准并留痕。L4 降级不影响 L2 人工路径；`proposal.kill` 才全停新入口。

## 8. 最终形态：新功能自派发/自实现

### 8.1 分类：ops 提案 vs feature 提案

- **L3/L4 只覆盖 ops/公司改进类低风险提案**（程序 `:73-81,147,157`：L4 仅白名单低风险；框架本体重大改动仍按 docs/20-§十三六步走）。**feature（真实新功能）永不进入 L4 白名单**，不自动实现；即使未来 L4 on，也不改变这一边界。
- **分类字段**：建议 L0/L1 增加增量、可选的 `proposal_kind: 'ops' | 'feature'`（或在 L1 triage item 中增加；不新增契约/schema/事件词，需另立 L1 变更并获批，保持 `schema_version` 兼容）。**未知/缺省按 feature fail-closed**，不得进入 L3 自动建单或 L4 自动实现；只有显式 `ops` 且满足 L3/L4 白名单才可自动。
- **feature 策划范围/输入**：PNL/INT 在现有公司改进之外，增加产品路线（roadmap）、用户需求/反馈、技术债与前置依赖、事故/观测洞察作为输入；输出 feature 提案须含问题/用户价值、范围与非目标、可测验收、依赖/风险、目标指标与验证方式；由产品/制作人指定 sponsor，重大/跨部门 feature 走人工确认。
- **feature 不自动的环节**：L0/L1 仍可机读/triage（独立评审含产品、技术、契约/安全/预算评估），但 **L2 人工确认 → 六步提案流（提案→探索→前沿对比→方案含「不做什么」→独立 workspace 全功能验证 spike→制作人过审）→ 实现单 → 独立 verifier → 人工合并/部署**；重大 feature、契约/接口/schema、安全/权限/凭据、预算、组织/人事、生产配置/部署、合并/关单/验收**必须保留人工**（AGENTS.md §五.9、docs/20-§十三、程序 `:157`）。

### 8.2 2027 路线建议（每步独立批准，不自动升级）

1. **2027 Q1（1-2 月）**：先让 L3 按程序 canary→on（L3 需先补 `domain` 等前置，见 L3 §6）；**在 L3 开启前上线 L4 最小来源闸（默认 hold L3 来源单，防无闸自动派发）**。
2. **Q1-Q2**：L3 `on` 稳定 ≥4 周且满足 §3 → L4 canary（≥14 日、≤1/日、白名单 `docs,tests,readonly-ops,observability`）→ 达标后 L4 `on`（仍 ≤1/日、白名单不变）；期间完成越权/停止/回滚演练与只读监控。
3. **Q2-Q3**：feature 提案 **试点**（不自动实现）：先在 L0/L1 增 `proposal_kind` 与产品路线/用户需求输入，选 1-2 个低争议、非契约/安全/预算/组织的真实新功能；流程=L2 人工确认→六步→独立 workspace 验证 spike→制作人批→人工实现/合并/部署/验收；每 2 周复盘，制作人确认是否扩量。
4. **Q3-Q4**：评估 feature 试点质量与成本；是否扩大、是否允许任何 feature 自动化，均须另立程序修订与制作人批准；契约/安全/预算/组织/合并/部署始终人工。

## 9. 待制作人拍板点

1. **L4 语义与触发（§1.3）**：确认采用 (a)+(b)——仅 L3 已建且白名单低风险单自动推进 DISPATCH，其余 L3 单 hold 等人工；`L4=false` 时也 hold 未放行的 L3 单；L2 人工单不受 L4 影响；不新建派发器。是否接受？
2. **先修来源闸再开 L3（§1.2/§9-8）**：是否同意 L4 最小来源闸（默认 hold L3 来源单）先于 L3 开启上线，避免 L3 单被现有引擎无条件自动派发？L4 自动放行 canary 仍按程序等 L3 `on` 稳定 ≥4 周后批准。
3. **准入门槛与指标（§3）**：L3 `on` 连续 ≥28 日、重复 0、事故 0、返工率 ≤10%（`return`+`need-evidence`/已建单，≥28 日窗口并附滚动 7 日）、制作人书面批、演练通过——口径与阈值是否确认？12-21 首日 L2 缺陷/3 张坏单是否计入事故/稳定起点，请裁定。
4. **白名单（§2.2/§2.3）**：默认 L4 域 `docs,tests,readonly-ops,observability`（排除 `scripts`,`config-ops`）；硬禁止路径/变更类型与「测试不可弱化/删除」规则；不可判定=不自动——是否确认？是否还要更保守（例如 `observability` 也先排除）？
5. **日帽与模式（§4.2）**：canary ≤1/日；on 按程序仍 ≤1/日（`autoImplementDailyCap` 0..1，>1 拒启）；按本地日唯一 ticket+pending 计帽；未来扩大需改程序另批——是否确认？
6. **assignee/approve（§5.1）**：L4 不自动 approve/assign；要求票据已有具名 assignee 或人工放行记录（Lead/制作人授权，含 assignee/原因/时刻），并抑制 L4 来源单的自动选人——是否确认？人工放行通道的授权人/格式请指定。
7. **失败/回流（§5.2）**：L4 v1 不自动重派；`return`/`need-evidence`/GATE_FAIL 交人工复核；不自动降格——是否确认？未来是否允许有限自动重试（另批）。
8. **开关命名/停止/回滚（§4.1）**：新增 `proposal.l4.hold`（仅停 L4），沿用 `proposal.kill`（全停新入口）与 `proposal.auto.hold`（仅 L3）；回滚到 L3=`proposalAutoImplement=false`，不删不杀在途——是否确认？
9. **feature 试点（§8）**：是否同意新增 `proposal_kind`（默认 unknown=feature 不自动）并开展 Q2-Q3 真实新功能提案试点（L2 人工确认→六步/独立验证→人工实现/合并/部署）；试点范围/数量（建议 1-2 个、2 周复盘）与人工保留环节请指定。
10. **实施节奏**：是否按「先 L4 最小来源闸→L3 canary/on→L4 canary（≥14 日）→L4 on→feature 试点」；L4 实现单是否独立于 L3 实施单、由独立 verifier 复验后才可提生产配置批准单？L4 canary/on 是否继续坚持每档制作人书面确认？

## 10. 引用与一致性检查

- 程序原文：`docs/quality/proposal-to-implementation-program.md:73-81`（L4）、`:109-112`（开关/帽）、`:120-123`（回滚/失败回退）、`:125-140`（指标）、`:142-149`（红线）、`:161-166`（节奏）、`:176-185`（制作人批复）。
- L3 原文：`docs/quality/proposal-import-l3.md:11-18`（结论/默认关/缺口）、`:24-37`（做/不做）、`:94-102`（资格）、`:153-180`（审计/共用）、`:207-232`（入口/出口/监控）、`:373-403`（实现注记）；L3 复验：`proposal-import-l3.impl-delta-review.md:7-9,44-52`。
- 现有引擎：`packages/core/src/flows.ts:115-149`；`packages/core/src/decide.ts:467-493,569`；`apps/daemon/src/engine/tick/state-diff.ts:150-182,236-251`；`apps/daemon/src/engine/todoqueue/queue.ts:117-135,168-196`；`apps/daemon/src/engine/dispatch/execute.ts:124-140`；`apps/daemon/src/engine/acceptance/index.ts:69-116,241-268`；`apps/daemon/src/engine/merge/push-gate.ts:98-151`；`apps/daemon/src/control/proposal-import/l3-auto.ts:358-406,456-475`；`apps/daemon/src/control/proposal-import/consumer.ts:324-325`；`apps/daemon/src/assembly/serve/run.ts:520-528`；`scripts/ops/` 只读脚本与 `scripts/ops/precommit-gate.mjs`。
- 现场证据：`docs/sentinel-logs/自由化-日批次-2026-12-23.md:1-14`、`自由化-日批次-2026-12-24.md:12-17`、`自由化-L2首单运行-2026-12-21.md:6-21`、`自由化-observe-日志.md:107-133`。

> 一致性声明：本设计不修改程序规则；不降低 L3/L2 与验收/合并/独立 verifier 口径；不新增表/schema/契约/事件词；不在 L3 未启用前放开 L3/L4 自动动作；本文件为设计稿，实施与生产启用均须另立实现/批准单并经独立复验与制作人拍板。
