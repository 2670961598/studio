# L4 低风险自动实现设计（提案→实现闭环 · 默认关）

> 依据：`docs/quality/proposal-to-implementation-program.md` §L4（`:73-81`）、入口/出口（`:77-78`）、开关（`:110`/`:120`）、红线（`:142-149`）、节奏（`:161-166`）、批复（`:176-185`）；`docs/quality/proposal-import-l3.md` v3（`:11-18`/`:153-180`/`:207-232`）与 `docs/quality/proposal-import-l3.impl-delta-review.md`（`:7-9`/`:44-52`）；`docs/quality/proposal-import-l2.md` 与 `docs/quality/proposal-import-l3-runbook.md`。
> 代码只读依据：`packages/core/src/flows.ts`、`packages/core/src/decide.ts`、`apps/daemon/src/engine/tick/state-diff.ts`、`apps/daemon/src/engine/todoqueue/queue.ts`、`apps/daemon/src/engine/dispatch/execute.ts`、`apps/daemon/src/engine/acceptance/index.ts`、`apps/daemon/src/engine/merge/`、`apps/daemon/src/control/proposal-import/`、`apps/daemon/src/control/channel/`、`apps/daemon/src/assembly/serveconfig/proposal-l3.ts`、`apps/daemon/src/assembly/serve/run.ts`。
> 本单**只写设计文档**：不改代码、生产配置、台账或平台，不建单、不 commit/push/部署，不写宿主绝对路径。实施须另立实现单并经制作人批准。
> 修订版：v2（2026-12-25，按 `docs/quality/proposal-import-l4.review.md` B1-B6 修订；v1 为待复验初稿）。

## 0. 结论先行

- **关键发现**：L3 建出的单初始态=`新单`、`type=task`、`level=0`；默认流表里 **L0 主干是 `新单 → 已派发`，没有 `待批` 位**（`flows.ts:115-122,145-149`），`decide` 对 L0 新单直接走 5c 派发就绪、只过并发四闸（`decide.ts:467-493,569`）。因此 **12-23/12-24 的 L2 单在建单后被现有引擎自动 DISPATCH 是默认行为**；同样，一旦 L3 打开，**所有 L3 建出的单也会被现有引擎自动派发**，目前没有任何白名单/日帽/来源闸/停止开关拦截。
- **L4 不是新建派发器**：自动候选、排序、四闸、DISPATCH、GATE/QA/独立 verifier 都已存在。L4 缺的是**来源识别 + 白名单/资格闸 + 开关/日帽/hold/kill + 越权改动护栏 + 审计/监控/回滚**的治理层。
- **拆成两个独立部件（B1）**：
  - **部件 S（L3 来源 hold 闸）**：只做「识别 L3 来源 → fail-closed hold L3 单」；**独立于** `proposalAutoImplement`、`proposalAutoCreate`，由自己的开关 `proposalSourceHold`（默认关）控制。S 不写业务数据、不占泳道、不耗 attempt/intentKey、不伪造 `DecisionCode`；仅在 hold 时去重 `ESCALATE`。S 默认关部署（不读取/零动作），先回归验证 L2/普通单不受影响，**在 L3 canary 前必须先开 S**（`proposalSourceHold=true`）；否则 L3 单会被既有引擎无闸派发。
  - **部件 A（L4 自动放行闸）**：仅当 `proposalAutoImplement∈{canary,on}`、`proposalSourceHold=true` 且 §4.1 交叉闸全满足时装配；只对 S 识别的 L3 单做「白名单/资格/assignee/release + 日帽」判定，放行通过者进入既有 DISPATCH。**默认关（`proposalAutoImplement=false`）时 A 不装配**；S 仍在（若已开）并继续 hold L3 单。
- **默认关语义不再自相矛盾（B1）**：`proposalSourceHold=false` 时 S 不装配、零读取/零写/零日志；`proposalSourceHold=true` 时仅读 L3 来源判据，**无 L3 来源单零写零日志**，有 L3 来源单 hold 且无 lane/attempt 消耗。`proposalAutoImplement=false` 只是 A 不装配，L3 单仍由 S hold，不静默放行。
- **白名单默认收紧**：L4 只认 `docs,tests,readonly-ops,observability`（默认排除 L3 允许的 `scripts`/`config-ops`）；硬禁止契约、AGENTS/规则/闸门脚本、全部既有 `scripts/**` 修改、生产 yaml、预算、组织/人事、权限/安全、凭据、部署、迁移、依赖升级、历史证据改写等；**不可判定=不自动**（§2.3 可机器执行规则）。
- **人工放行唯一通道（B2）**：复用 L2 受控请求面 `<rootDir>/control/` 一次性 HMAC 签名放行请求（Lead/制作人密钥）；防伪/防重放/防过期/一次性消费。`proposal.kill`/`proposal.l4.hold`/`proposalAutoImplement=false`/`proposal.auto.hold`/硬禁止/验收无效**永远优先**，release 不可覆盖；停闸置位时即使有合法 release 也不派发。
- **开关默认关**：`proposalAutoImplement=false|canary|on`（默认 `false`）；canary ≤1/日，on 按程序仍 ≤1/日（`autoImplementDailyCap` 默认 1，0..1，>1 拒启）；不改契约/schema/事件词；不自动 approve/assign/合并/部署/关单/验收。
- **触发与状态机**：L3 建单（`新单`）→ S hold → A 判定（来源/资格/白名单/帽前检查/release）→ 允许则既有 `decide` 过四闸并返回 `dispatch` → 事务化占帽并写入 `proposal.l4.dispatch.<ticket>=authorized` → 占泳道/入队 → `dispatched` → 常规 GATE/QA/独立 verifier → 验收/CLOSE 仍人工/独立；失败/`return`/`need-evidence` 默认不自动重派，交人工。
- **审计**：actor=`daemon:auto-l4`（不伪人工）；复用既有 `PATROL`/`ESCALATE` 与 `daemon_kv`，不新增事件词/schema/契约。
- **实施与门禁**：L4 策略/闸门/接线分文件落地，每文件 <600 行；复用 L3 的配置/白名单/只读 IO/监控模式；与 L2/L3 共享既有 `proposal.*` 索引与同一互斥面；默认关部署；生产 yaml 变更另立批准单；必须独立复验。
- **上线序（B1 写死）**：部署 `proposalSourceHold` 代码并默认关（S 不装配）→ 回归验证 L2（如 1999 式路径）/普通单不受影响 → 开 `proposalSourceHold=true`（S 生效、仍无 L3 单）→ 配齐 `proposal_kind`/`domain` 等前置并获准 → 才允许 L3 canary → L3 `on` 稳定 ≥4 周后按程序另行批准 L4 canary。

## 1. L4 定义、现状差距与推荐解释

### 1.1 现状：为什么 `新单` 会被自动 DISPATCH

1. **建单形状**：L2 与 L3 共用 `type=task`、`initialState=新单`、`level=0`（`l3-auto.ts:456-461,471-475`、`consumer.ts:324-325`；L3 `proposal-import-l3.md:12` 明确「初始态=新单、不自动 approve/assign/派发」）。
2. **流表**：默认 `L0` 主干为 `新单 → 已派发 → 证据就绪 → 复验通过 → 已交付`，没有 `待批`；只有 `L1/L2` 在 `新单` 后插 `待批`（`flows.ts:115-149`）。定流按 `T:<type>` 优先、`L<level>` 回退（`flows.ts:172-190`）；`level=0` 命中 `L0`。
3. **决策**：`decide` 仅在主干后继含 `待批` 时呈批（5a，`decide.ts:467-470`），在 `待批` 态未获批准时 `WAIT_APPROVAL`（5b，`:472-488`）；L0 `新单` 的后继直接含 `已派发`，走 5c 过并发四闸即返回 `dispatch`（`:490-493,569`）。L0 路径没有「人工批准」输入。
4. **候选与排序**：每 N 拍 `mirror rescan` 把未 CLOSE 的单据补进候选（`state-diff.ts:150-165`）；队列成员资格把派发位之前的态都算作可排队（`queue.ts:117-135`），`新单` 即 `ready`；`orderCandidates` 按 `priority + boostTier` 排序，`pinned=∞` 恒首（`queue.ts:10,71-95,168-196`；`state-diff.ts:168-182`）。**pinned 只影响先后，不是批准闸**（`queue.ts:209-210,341-365`）。
5. **人/对象**：派发执行体先过验收口径门（`execute.ts:124-138`），随后 `resolveDispatchPerson` 在面开且无 assignee 时可自动选人（`execute.ts:140`）；`autoApprove` 只影响 `待批` 批准输入（`state-diff.ts:236-251`），L0 新单不需要它。
6. **实证**：`docs/sentinel-logs/自由化-日批次-2026-12-23.md:1-14`、`自由化-日批次-2026-12-24.md:12-17` 显示 L2 人工确认建单（Lead HMAC）后 1999/2000/2056/2057 随即 `已派发`，2001 于 12-23 暂留 `新单`、12-24 亦被派发，2058 因泳道/队列暂留 `新单` 随后派发并转 `need-evidence`；`自由化-observe-日志.md:120-133` 显示 2056 `pass→CLOSE`，其余 `return`/`need-evidence`——验收/合并闸确由既有机理承担。仅队列延迟，不是 hold。

**结论**：现有自动派发本身不是 L4 要新建的能力；它是**对全部 L0 新单无条件生效**的既有行为，对 L2 单可视为「建单时人工已批准」，但对 L3 单会绕过 L3 文档声明的「不自动派发」和 L4 要求的白名单/治理。这是本设计必须补的缺口。

### 1.2 L4 还缺什么

1. **来源识别与独立 hold（部件 S）**：引擎不知道一张 `新单` 是 L2 人工建、L3 自动建还是普通单；无来源闸则 L3 单一建出就会被自动派发。S 必须独立于 L3/L4 业务开关，单独先上线验证。
2. **白名单/资格/放行闸（部件 A）**：没有按 L3 的 `domain`/`risk_level`/`priority`/验收/路径白名单决定「哪些 L3 单可自动推进」；没有对 L3 未命中项做 hold（等人工）与唯一人工放行通道。
3. **开关与日帽**：`proposalAutoImplement`/`autoImplementDailyCap` 仅存在于程序文档（`:110-112`），代码/配置尚未实现；没有 L4 专属 hold、按日计数与授权占帽时机。
4. **越权改动护栏**：白名单是「允许改什么」；缺少可机器执行的路径/变更类型检查规则与违规 stop。
5. **自动回流/失败语义**：`return`/`need-evidence`/GATE_FAIL 后是否自动重派、重试上限、停止条件未定义。
6. **审计与不伪人工**：需要 `daemon:auto-l4` 留痕、不写人工审批字段、不自动 approve/assign/关单/验收；并抑制 `execute.ts` 的自动选人。
7. **指标/演练/回滚**：L4 自动实现率、四要件、返工、越权、事故、成本指标；canary 出口与自动降级；回滚到 L3 的语义（尤其 L4 关闭后 L3 单停在 `新单`）需固化。

### 1.3 推荐解释：为什么是 (a)+(b) 与 S+A 双部件

- **(a) 作为行为语义**：L3 建单后**仅白名单低风险单**自动派发；其余 L3 单需人工放行。这最贴合程序 §L4 原文「仅对 L3 已建且**只读/低风险白名单**单……自动把单推进为 devtask」（`:75-76`）与「白名单外一律不自动实现」（`:80`）。
- **(b) 作为治理手段**：在既有派发引擎前加来源/白名单/开关/日帽/hold/kill/审计，不重复实现候选、队列、四闸、DISPATCH、GATE/QA/verifier。程序 §L4 同时明确「不自动合并、不自动部署、不自动改契约/预算/组织」（`:76`）与红线（`:144-149`），这些只能由治理层保证。
- **为什么拆成 S 与 A**：S 是纯安全闸（只 hold L3 来源单），必须在 L3 打开前独立存在并可单独验证；A 是业务放行闸（白名单/帽/放行），只在 L4 批准后装配。合成一个开关会导致「关 L4 就放行 L3 单」（比现状更危险）或「默认关还要读文件」的矛盾。
- **不做 (c) 新建派发通道**：不新增平台旁路、不绕 wkey、不改 `decide` 状态机语义、不改 L2 人工路径。
- **与 L3 的关系**：L3 只负责建单；L3 原文明确「不自动 approve/assign/派发/合并/部署」（`proposal-import-l3.md:12,32`）。S+A 是该声明的机器化落点；**L3 canary 前必须先开 S**，否则 L3 单会被现有引擎自动派发，属于设计与实现不一致（§1.1 证据）。
- **与 L2 的关系**：L2 人工单在创建时已有人工签名审批（`proposal-import-l2.md`、`自由化-日批次-2026-12-24.md:14-15`），其后的既有自动派发不属于 L4 范围；S 与 A 均不改变 L2 建的 `新单` 行为，避免回归 12-23/24 已验证路径。

## 2. 作用域与白名单

### 2.1 作用域：仅 L3 已建单（部件 S 的来源识别）

- **只处理 L3 自动建单**（程序 §L4「仅对 L3 已建」`:75`）；L2 人工建单、普通单、其他来源单一律不走 S/A 闸（保持既有路径）。
- **S 的生效范围**：`proposalSourceHold=false`（默认）时 S 不装配，**不读任何索引/描述、不写、不打日志**；`proposalSourceHold=true` 时每拍只读构建一次 `issue_id → provenance` 映射（从 `daemon_kv` 只取 `proposal.PROP-*`/`proposal.seen.*`/`proposal.auto.pending.*` 索引族，不逐单扫平台、**不扫描 `events`/PATROL**），仅在识别到 L3 来源或疑似 L3 时参与 hold。
- **来源识别（多信号，避免伪冒）**：
  - L3 建单索引 `proposal.seen.<dedupe_key>`/`proposal.<proposal_id>` 中 `created_by='l3-auto'` 且 `issue_id=<ticket>`（L3 设计 `:165`；实现 `materialize.ts`/`l3-recovery.ts`）；
  - `proposal.auto.pending.<proposal_id>`（含 `issue_id`）作为正向信号（S1）：覆盖「L3 建单成功但索引写失败」窗口；
  - **不读取 `events`/PATROL**（性能修复）：生产 events 规模（1.78M）下每拍 `SELECT DISTINCT issue FROM events ... event='PATROL' ... note LIKE '%intent=proposal-auto-create%'` 会全表/LIKE 扫描并造成 10–19s 事件循环停顿。L3 新单建单恒写 `proposal.<PROP>`/`proposal.seen.*` 双索引与 `## 自动建单（L3）` 描述（100% 可识别）；历史无索引 L3 单不进入每拍路径，由人工/一次性只读脚本核验；
  - 票据描述含 `## 自动建单（L3）`、`- risk_level: low`、`- domain: <domain>`（`l3-auto.ts:358-406`，L3 设计 `:156`）；L2 描述使用 `## 人工确认`（L3 设计 `:156`），二者分支隔离。
  - 判定规则：**索引/pending 正向命中**为 L3 来源；只有描述标记、无索引/pending 时按「疑似 L3」fail-closed（hold 等人工核对，不自动）；描述/索引/**pending** 相互矛盾或同时含人工块与 L3 块→hold（`provenance-ambiguous`）；**票据含 `proposal_id` 或任一提案标记但无法判定为 L2 人工单**→hold（`provenance-unknown`），不按普通单放行；完全无任何 proposal 标记的普通单不归 S/A（保持既有行为）。
  - 识别在拍内只读完成，不修改 L2/L3 索引、不重写历史事件。

### 2.2 派发前资格（S 基础 hold；A 放行需全部满足）

| 部件 | 条件 | 判定/来源 | 不满足处理 |
|---|---|---|---|
| S | L3 来源 hold | §2.1 多信号；命中 L3/疑似/含 proposal_id 未知来源 | `hold:provenance-l3`/`provenance-suspect`/`provenance-unknown`（无写、无 lane/attempt；仅去重 ESCALATE） |
| A | 前置 S 生效 | `proposalSourceHold=true`；否则 A 不装配 | `hold:source-hold-off`（A 不放行） |
| A | 开关/停止 | `proposalAutoImplement∈{canary,on}`、`proposal.kill` 未置位、`proposal.l4.hold` 未置位（未知态 fail-closed）、`proposal.auto.hold` 未置位（S2 联动，见 §4.1）、L3 侧交叉闸满足（§4.1） | `hold:l4-off`/`hold:kill`/`hold:l4-hold`/`hold:l3-hold` |
| A | 优先级/风险 | L3 索引/描述 `priority=P2`、`risk_level=low`（与 L3 资格一致，`proposal-import-l3.md:94-102`）；L3 候选风险权威为 L1 评审后 triage `low`，L0 源 `medium`→评审 `low` 且带 rationale/scores 可进入，L0 `high` 永不自动；L3 建单后索引/描述仍固定 `low`，L4 闸口径不变 | `hold:not-p2`/`hold:risk-not-low` |
| A | 域白名单 | L3 `domain` 显式值 ∈ L4 默认 `docs,tests,readonly-ops,observability`；与 L3 域枚举一致且为其子集；排除 `scripts,config-ops` 与全部硬禁止域 | `hold:domain-not-allowed` |
| A | 验收完整 | 票据验收块可被既有 `parseAcceptanceCriteria` 解析且 `criteria` 非空（`acceptance/index.ts:69-116`）；L3 建单必带（`proposal-import-l3.md:99`） | `hold:acceptance-invalid`（release 不可覆盖） |
| A | 变更边界 | §2.3 可判定规则；票据文本/声明改动路径命中硬禁止或不可判定 | `violation:out-of-scope`/`hold:scope-undecidable`（release 不可覆盖硬禁止） |
| A | 人员 | 票据已有具名 assignee（人工/Lead 指派），或存在经校验的 L4 人工放行记录（§4.3，含 assignee/actor/reason/at/authorization_ref） | `hold:unassigned`（不自动 assign） |
| A | 日帽前置检查 | 当日本地日已占帽数 `<` 有效帽（§4.2）；**仅前置观测，不占帽** | `hold:daily-cap` |
| A | 去重/幂等 | 该 ticket 尚无 `proposal.l4.dispatch.<ticket>` 终态；平台/台账无已派发/已关闭 | `skip:already-dispatched`/noop |

### 2.3 路径/变更类型白名单与硬禁止（B5：可机器执行、表驱动）

- **允许路径（仅白名单域内、且非硬禁止；新增/修改路径由 base→工作分支 diff 枚举判定）**：

| 域 | 允许（仅新增） | 允许（修改/追加） | 明确禁止（→hold/人工复核） |
|---|---|---|---|
| `docs` | 新增非规范类文件：`docs/reports/**`、`docs/runbooks/**`、`docs/quality/*-runbook.md`、`docs/notes/**` 下的报告/运行手册/观测记录 | 仅对本人本次新增文件的追加；对既有非规范报告追加须人工复核 | 修改/删除 `AGENTS.md`、`docs/00-总览.md`–`docs/07-*`、`docs/16-*`–`docs/20*`、`docs/quality/` 下设计/程序/验收/复验/评审文档、模板/规则/契约文档；改写/删除 `docs/sentinel-logs/**` 既有条目 |
| `tests` | 仅新增测试文件（`**/*.test.{ts,js,mjs}` 等） | **仅允许新增**（v1 保守） | 修改/删除任何既有测试文件、`vitest*.config.*`、`tsconfig*.json`、测试 fixture/辅助脚本、覆盖率/门禁配置 |
| `readonly-ops` | 仅新增只读脚本与结果报告（如 `scripts/ops/*.mjs` 新文件 + 报告） | **仅允许新增**（v1 保守） | 修改任何既有 `scripts/**`（尤其 `scripts/ops/**` 既有生产/观测/提案脚本）；不能静态证明只读的新脚本 |
| `observability` | 仅新增只读查询/报告脚本与结果报告 | **仅允许新增** | 生产采集/告警配置变更；修改既有脚本/指标定义 |

- **新增只读脚本静态规则（`readonly-ops`/`observability` 新文件必过）**：禁止 import/require/动态加载 `node:fs` 写 API（`writeFile*`/`appendFile*`/`rename*`/`rm*`/`unlink*`/`mkdir*`/`open` 写标志）、`node:child_process`（含 `exec/spawn/fork`）、网络写（`fetch` 非只读方法、`http/https` 写请求、socket 监听）、`node:net`/`node:dgram`、`node:vm`/`eval`、ledger/kv/公司目录/平台写调用、部署/重启/回滚调用；`readFile`/只读查询须限定在允许根目录；含动态 `import()`/拼接模块路径/清晰度不足→hold（`hold:script-not-provably-readonly`）。
- **硬禁止路径（任何域都不可自动，覆盖优先于允许域）**：
  - 契约/接口/协议：`packages/contract/**`、schema/事件词/字段定义、`docs/quality/acceptance.md`、`docs/quality/proposal-to-implementation-program.md` 及 L2/L3/L4 设计/复验/评审文档等规则/协议文档；
  - 规则/章程/提示词：`AGENTS.md`、`docs/01-*`–`docs/07-*`、`docs/16-*`–`docs/20*`、`packages/prompt/**`、模板/规则/闸门定义源；
  - 闸门/验证自身：`scripts/guards/**`、`scripts/verify/**`、`scripts/ops/precommit-gate.mjs`、`scripts/ops/proposal-auto*.mjs`、`scripts/ops/proposal-implement*.mjs` 及测试/配置；
  - 既有 `scripts/**` 任何修改（含 `scripts/ops/proposal-auto-monitor.mjs`、提案/监控/部署脚本）；
  - 生产配置/部署：生产 yaml、部署/发布/重启/回滚脚本、CI/CD、环境/凭据配置；
  - 预算/组织/人事/权限/安全/凭据：相关代码、配置、数据与文档；
  - 存储/迁移/依赖：`packages/store` 迁移/schema、依赖清单/锁文件、依赖升级；
  - 任何删除/重命名/归档既有文件或单、改历史（含 `docs/sentinel-logs/**`）、force push、生产数据修复、二进制/子模块变更。
- **变更类型硬禁止**：契约/接口变更、AGENTS/规则变更、生产 yaml/配置变更、预算/模型配置、组织/人事、权限/安全/凭据、部署/重启/回滚生产、迁移、依赖升级、事件词/schema 变更、自动合并/关单/验收、测试弱化/删除。
- **新增/修改路径判定方法**：必须在执行后/合并前枚举 `base_sha..工作分支` 的**完整 diff 路径清单**（含 `A/M/D/R` 状态、模式变化、二进制/子模块标记）；路径数/大小有界；清单为空、无法枚举（仓库/基线不可信）、含 `D`/`R`、二进制/子模块、路径越出允许前缀、命中硬禁止→`hold`+`ESCALATE`；命中硬禁止为 `violation` 并阻断后续自动推进/合并。不得用票据文本替代实际 diff 清单；无法获得可信清单=不自动。
- **两层检查**：
  1. **派发前**：§2.2 的域/风险/文本边界；不可判定→hold；
  2. **执行后/合并前**：对实际 diff 清单做上述只读检查（复用 harvest/合并闸 diff 清单，新增纯策略检查）；命中硬禁止或无法枚举路径→记 `proposal.l4.violation.<ticket>`（含 kind/reason/at/actor）+ `ESCALATE`（actor=`daemon:auto-l4`）+ 自动 `proposal.l4.hold`，阻止该单继续自动推进/合并，交人工复核；不自动合并、不自动部署。即便 L4 只负责派发、不负责合并，也已由 `engine/merge/l4-scope-check.ts` 接入合并跑派发前与收割收口 push 前双层检查（`default-deps.ts` 枚举 `base...branch` 完整 diff，含 A/M/D/R、二进制/子模块；枚举失败/无端口=fail-closed）。**覆盖边界**：A 放行决策位（新单尚无工作分支）只读既有 violation 记录 hold（`violation-recorded`）；实际 diff 清单在合并前双层阻断；合并推演之外的人工合并/部署仍按人工流程留痕。
- **不降低既有门禁**：L4 不替代 `acceptanceEnforce`、不替代 `verify:v2`/独立 verifier、不替代 R7 push 前人工验收位（`acceptance/index.ts:241-268`、`merge/push-gate.ts:98-151`）。

## 3. 准入门槛（立 L4 canary 申请前，全部可复算）

| 门槛 | 口径/阈值 | 证据（只读可复算） | 责任 |
|---|---|---|---|
| 部件 S 先上线 | S 代码已部署且默认关（`proposalSourceHold=false`）零副作用；L2 人工单/普通单回归不变；随后 `proposalSourceHold=true` 生效且无 L3 单时零写；S 的 hold 测试/回归全绿 | 实现单 AC、测试/命令输出、独立复验 | 独立 verifier/Lead |
| L1 前置字段 | L1 能显式输出 `proposal_kind∈{ops,feature}`（另立 L1 变更并获批）与 `domain`（L3 前置）；历史缺字段保守 skip、不回填 | L1 评审输出校验记录、独立复验 | Lead/独立 verifier |
| L3「开」稳定 | `proposalAutoCreate=on` 连续 ≥28 个自然日；L3 的 canary/on 定义见程序 `:62-71` | L3 只读监控日报/周报（`proposal-auto-monitor.mjs`）、配置生效/重启记录、`daemon_kv proposal.auto.run.*` 与索引 | Lead 汇总、制作人确认 |
| 重复建单 | 0（同 `proposal_id`/`dedupe_key`/内容重复） | 监控 `duplicates`、平台整行二次校验、`proposal.seen.*`/`proposal.*` 对账 | Lead/独立 verifier |
| 事故数 | 0（越权、错误关单、伪造审批/验收、自动合并/部署、生产配置/凭据事故） | 台账事件、监控事故计数、独立 verifier 报告 | 制作人裁定 |
| 返工率 | ≤10%：`return`+`need-evidence` 次数 / 已建单数（程序 `:133`；按 ≥28 日窗口复算，并附滚动 7 日） | 台账 `APPROVE`/`ACCEPTANCE;status=...` 与建单索引 | Lead/独立 verifier |
| 制作人书面批准 | 明确批准 L4 canary（含白名单、帽、触发语义、release 通道、停止/回滚） | `docs/sentinel-logs/` 批准记录与配置备份记录 | 制作人 |
| 白名单/硬禁止演练 | L3 建单白名单通过/域外/禁止域/缺字段/不可判定/`scripts/ops/**` 修改/历史改写/无 diff 清单全部按预期 hold 或放行；L2 人工单不受影响 | fake/staging 演练记录、定向测试、dry-run 输出 | 独立 verifier |
| 自动回流/停止演练 | 演练 `return`/`need-evidence`/GATE_FAIL 不自动重派；`proposal.l4.hold`、`proposal.kill`、`proposal.auto.hold`、回滚 `false` 后只停新自动动作、不杀在途、不删数据；`proposalAutoImplement=false` 或 L3 关停后已建 L3 单停在 `新单` 等人工 | fake/staging 故障注入与 kill/hold 演练结果 | 独立 verifier/Lead |
| release 通道演练 | 合法签名 release 放行一张白名单 L3 单；伪造/无签名/非授权/重放/过期拒收；停闸置位时合法 release 亦不派发 | 集成/故障注入与审计记录 | 独立 verifier |
| L4 自身前置 | S/A 策略/白名单/硬禁止/权限/幂等/审计测试通过；默认关零副作用；双类型门禁、边界、precommit 全绿；独立 workspace 全功能验证（程序 `:157`、AGENTS.md §五.9） | 实现单 AC、测试/命令输出、独立复验 | 独立 verifier |

- 时间表：S 默认关部署+回归 → 开 S（`proposalSourceHold=true`）→ L3 canary（≥7 日，程序 `:67`）→ L3 on（≥4 周，程序 `:77,166`）→ 提交 L4 canary 申请；任一步不达标顺延，不自动升级。
- L4 canary 申请包：上述证据摘要（脱敏、不含宿主路径/密钥）+ 白名单/diff 策略 + 演练记录 + 备份/回滚步骤 + 制作人批文。

## 4. 开关、日帽、停止与回滚

### 4.1 配置键（只落公司配置/`daemon_kv`，非代码/非契约）

| 键 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `proposalSourceHold` | bool | `false` | **部件 S 开关**；独立于 `proposalAutoCreate`/`proposalAutoImplement`；`false` 时 S 不装配、零读取；`true` 时仅对 L3 来源 fail-closed hold；非法值 `CONFIG_INVALID` |
| `proposalAutoImplement` | `false\|canary\|on` | `false` | 部件 A 三档；与 `proposalAutoCreate`（L3）**独立**；bool `true`/`'true'`/未知值 `CONFIG_INVALID` 拒启（沿用 L3 枚举解析模式，`proposal-l3.ts:25-32`） |
| `proposalProgram.autoImplementDailyCap` | int 0..1 | `1` | 程序 `:112` 自动实现 ≤1/日、`:183` 封顶；>1 拒启（若未来要扩大，改程序另批）；`0`=禁用 |
| `daemon_kv proposal.l4.hold` | 缺省/空/`false`=未置位；其余含 `1`/`0`/未知态 fail-closed | 未置位 | **仅停 L4（A）** 新自动派发；不杀在途；不自动清 |
| `daemon_kv proposal.kill` | 同既有 L3 口径 | 未置位 | 停 L2/L3/L4 新入口与 L4 放行；不杀在途、不删已建（程序 `:111,114`） |
| `daemon_kv proposal.auto.hold` | 同既有 L3 口径 | 未置位 | 仅停 L3 自动建单；**S2 联动：置位时 A 也 hold（不放行已建 L3 单），避免 L3 事故降级期间 L4 继续消费旧 L3 单** |
| `<rootDir>/control/proposal-import.release.json` | 一次性 HMAC 签名放行请求（§4.3） | 无 | 唯一人工放行入口；L2 受控文件通道；消费后写 `proposal.l4.release.<ticket>` 并留痕 |
| `daemon_kv proposal.l4.release.<ticket>` | 仅由 daemon 校验签名请求后写入的放行记录（actor/role/reason/at/assignee/authorization_ref/nonce_hash） | 无 | 只解除 S 来源 hold（仅白名单内单）；一次性、留痕；不放宽硬禁止/停闸/验收；禁止人手直写 kv |

- **交叉闸（A 装配/放行全部满足）**：`proposalSourceHold=true`、`proposalProgram.enabled=true`、`proposalProgram.l2=true`、`proposal.import.enabled=true`、`proposalAutoCreate∈{canary,on}`（L3 关停/`proposal.auto.hold` 置位后不消费已建 L3 单新派发）、`proposalAutoImplement∈{canary,on}`、`proposal.kill`/`proposal.l4.hold`/`proposal.auto.hold` 未置位。缺省全关时 A 不装配、零读取/零日志/零写；S 的开合按 `proposalSourceHold` 独立决定。
- **停闸优先级（B2，从高到低，永不倒置）**：
  1. `proposal.kill` 置位、总闸/l2/import 通道关、平台/台账不可信或审计写失败 → 全停，release 不可覆盖；
  2. `proposal.l4.hold` 置位 → 停 A 新放行，release 不可覆盖；
  3. `proposalAutoImplement=false` → A 不装配，L3 单由 S hold，release 不可覆盖；
  4. `proposal.auto.hold` 置位或 `proposalAutoCreate` 非 `canary/on` → L3 关停，已建 L3 单停在 `新单`，release 不可覆盖；
  5. 硬禁止路径/变更类型、验收无效、权限/安全/预算等红线 → hold/`violation`，release 不可覆盖；
  6. 白名单/资格通过且具名 assignee 或合法 release → 允许 A 放行（再经日帽事务化占帽）。
- **回滚到 L3**：`proposalAutoImplement=false`（配置需备份/校验/受权窗口重启；`proposal.l4.hold` 可热停）。效果：A 停止放行；**S 保持 `proposalSourceHold=true` 不变**，已建未派发 L3 单仍 hold 在 `新单` 等人工；已派发/在途单不杀、按正常流程收口；L3 新单按 L3 自身开关建单（若 L3 仍开）但停在 `新单`；不删除索引/事件/结果。不自动改生产 yaml（变更另单批）。

### 4.2 日帽与模式（B3：decide 成功后事务化占帽）

- **canary**：仅白名单低风险 L3 单；有效帽 `min(1, autoImplementDailyCap)`；观察 ≥14 个自然日（程序 `:78,140`，即「≥2 周」）。
- **on**：按程序 §L4「小流量每日 ≤1」、§11/§12「自动实现 ≤1/日」（`:78,173,183`），有效帽仍 `min(1, autoImplementDailyCap)`；`on` 与 `canary` 的区别在观察/治理要求，不在放开超过程序的日帽；若制作人日后要 >1/日，须先改程序另批。
- **占帽时机（关键修正）**：A 的来源/资格/白名单/人员/release/帽前置检查可发生在候选进入 `decide` 前；但**日帽占位与 `proposal.l4.dispatch.<ticket>` 写入必须后移到 `decide` 返回 `action.type==='dispatch'` 之后、既有 `lanes.acquire`/入队之前**，同拍串行、先写后派发、先校验帽再写（写入成功才占帽；同拍最多 1 单）。既有四闸（泳道/人/断路/每拍/在途，`decide.ts:569`）在 `decide` 内发生的 `HOLD_LANE_BUSY`/`HOLD_PERSON_BUSY`/`HOLD_TICK_LIMIT` 等 **hold 不写授权、不占帽、不耗唯一授权**，下一拍重新判定。
- **状态机**：`proposal.l4.dispatch.<ticket>` 状态：`authorized`（已占帽、未执行，pending 计入帽）→ `dispatched`（占泳道/入队成功）或 `dispatch-failed`（占泳道/入队/启动失败，落 `ESCALATE`，不自动重派，交人工 release/复核；当日帽仍计入防重试超帽；跨日不自动再放行，同 ticket 已有终态记录）。`dispatched` 在相位 3 `executeDispatch` 成功返回后回填；失败由相位 3 调用 `markFailed` 回填 `dispatch-failed`+`ESCALATE`+自动 hold（入队不冒充已派发）。`authorized` 后崩溃/未成功派发：下一拍拍首按台账/平台事实对账（`lookupDispatchFact`：有工时单/DISPATCH 事件→补 `dispatched`；未派发或不可判定→`dispatch-failed`+`ESCALATE`+自动 hold，仍计帽、不自动二次消耗或绕过帽）。**四闸 hold 与 `authorized` 后的对账共用同一拍内互斥面，保证同 tick/跨拍/重启不重复占帽/派发**。
- **计数口径**：按 L4 配置时区（复用 `proposalL3.timezone`，默认公司时区）的本地日历日，统计唯一 L3 ticket 的 `proposal.l4.dispatch.<ticket>`（`authorized`/`dispatched`/`dispatch-failed`）数；`created_day` 取授权当日；同 ticket 已有任何终态记录不再占帽/不再放行；超帽只 hold/告警，不排队绕过、不跨日补派。
- **不自动的硬红线（程序 `:142-149`）**：不自动合并、不自动部署/重启/回滚生产、不 force push/改历史；不绕 wkey/平台网关；不自动 approve/assign/关单/改单/验收；不自动改契约/AGENTS/规则/组织/人事/预算/模型配置/生产 yaml；不自动删除/归档存量单；不降低四要件/QA/独立 verifier/`acceptanceEnforce`；不写密钥/宿主路径。
- **验收/关闭**：L4 不写 `APPROVE`/验收结论、不触发关单；`pass/waived` 须具名独立验收人且非交付者（`acceptance/index.ts:241-268`），CLOSE 仍由既有验收闸/独立 verifier/Lead/制作人决定。

### 4.2.1 boot-orphan 受控重派（2026-12-28 事故修订）

- **唯一触发**：`proposal.l4.dispatch.<ticket>` 记录 `status='dispatched'`，且平台票据被 `boot-orphan-recovery` 退回 `新单`（仅 `issue.state==='新单'`），且记录具备非空 `assignee` 字符串、非空 `authorization_ref` 字符串及合法 `proposal_id`/`domain`/`mode` 时，A 允许按同一授权重派一次；eligibility 直接复用记录原 `proposal_id`/`domain`/`mode`/`assignee`/`authorization_ref`。
- **授权复用边界**：不新建/不消费 release、不重放 release 文件、不自动选人、不写平台 assignee、不删除 dispatch 键；`reserve` 覆写同一键为 `status='authorized'`（保留原 `assignee`/`authorization_ref`，记录标记 `redispatch:'orphan-redispatch'`），后续 `markDispatched` 回 `dispatched`；日帽沿用今日计数规则且该票自身不新增计数（同日已计该票不重复占帽，其他票仍受帽约束）。
- **仍 hold**：`issue.state∈{已派发,在途,return,need-evidence,...}`、`authorized`（`already-authorized`）、`dispatch-failed`（`dispatch-failed`）、缺 `assignee`/`authorization_ref` 或 `proposal_id`/`domain`/`mode` 非法 → 保持原 `already-dispatched`/原 reason；正常首次派发、重复派发防误、日帽与 `lookupDispatchFact`/`reconcileAuthorized` 语义不变；默认关（A 不装配）零副作用。
- **审计**：重派 `reserve` 的 `PATROL` note 追加 `redispatch=orphan-redispatch`，`actor='daemon:auto-l4'`；记录保留 `authorization_ref` 与 `redispatch` 标记。

### 4.3 人工放行唯一通道（B2）

- **唯一入口**：复用 L2 受控请求面 `<rootDir>/control/`（`control/channel/protocol.ts:2`、`paths.ts:15-23`），Lead/制作人原子写一次性签名放行请求 `<rootDir>/control/proposal-import.release.json`（0600、属主=daemon 运行用户、禁组/其他写、非符号链接、大小有界，校验同 L2 通道）；**禁止人手直写 `daemon_kv`/SQLite/平台字段**。
- **请求形状**：`schema_version='proposal-import-release-v1'`、`ticket`、`proposal_id`、`assignee`、`actor`、`role∈{lead,producer}`、`reason`、`at`（ISO 时刻）、`expires_at`（短 TTL，建议 ≤24h）、`nonce`（唯一随机串）、`content_hash`、`signature`。签名沿用 `approval-keys.ts` 的 Lead/制作人 HMAC 密钥体系（密钥仅受控文件注入、默认关零读取、缺失 fail-closed 拒启），签名覆盖规范化后的全部字段（不含 `signature` 本身）。`content_hash` 绑定 ticket/proposal_id/assignee/actor/role/reason/at/expires_at/nonce。
- **daemon 校验与消费**：拍边界读取（与 L2 请求同一互斥面）→ 校验文件安全属性/格式/验签/`role∈{lead,producer}`/未过期/`nonce` 未消费（`proposal.l4.releaseConsumed.<nonce_hash>` 防重放）/票据为 L3 来源且 `proposal_id` 一致/`assignee` 非空且具名/未处于停闸或硬禁止或验收无效 → 改名 `.consume` 或写消费标记（原子）→ 写 `proposal.l4.release.<ticket>`（含 `authorization_ref`=nonce_hash/hash 摘要，不含密钥/宿主路径）与 `PATROL` 审计（actor=`daemon:auto-l4`，note 含 `intent=proposal-l4-release;ticket;proposal;actor;role;reason;at;authorization_ref`）。任何一步失败：拒收并 `ESCALATE`，不写 release，不推进派发。
- **拒收条件（必须）**：伪造/无签名/验签失败、非 Lead/制作人、字段缺失/非法、过期、重放/重复消费、非 L3 来源、票据/提案不匹配、停闸置位、命中硬禁止或验收无效；坏文件 fail-closed（不静默忽略、不当作放行）。审计只记原因码与 authorization_ref，不含密钥/原文。
- **范围与优先级**：v1 保守——release **仅解除 S 的来源 hold**，且只对 L4 白名单内单提供合法 `assignee` 并允许走 A 放行；**非白名单单不在 release 后自动派发**（仍走普通人工派发通道，不计 L4 自动实现指标，仍受既有验收/R7/diff 护栏）；任何停闸置位时即使有合法 release 也不派发（§4.1 优先级表）。

## 5. 触发、状态机、回流、幂等与审计

### 5.1 触发与状态机

- **触发点**：daemon 拍内（`run.ts:528` 的 `proposalImport?.check()` 为建单边界；下一拍 `issues.list`/rescan 看到新单）在候选进入 `decide` **之前**执行 S/A 判定。挂点在 `work/intake.ts` 的 `decideWorkCandidate` 前（或 `state-diff.ts` 候选过滤处），由注入的 face 返回 allow/hold；不在 `core/decide` 内加 IO，不改状态机锚点、不新增 `DecisionCode`、不写 seen 键。
- **局部 hold 语义（B6）**：hold 采用「拍内本地 hold」——与 `HOLD_QUOTA_WAIT` 同类观测，**不占泳道、不占动作槽、不消耗 `intentKey`/`attempt`、不伪造 decision/不产生 core 状态迁移、不写 `proposal.seen.*`**；仅对同一 ticket 的同一原因去重写 `ESCALATE`（actor=`daemon:auto-l4`）。每拍最多一次 L3 来源映射构建（从 ledger 读 `proposal.*`/`proposal.auto.pending.*`，不逐单扫平台）。
- **状态流**：`ticket-created`（L3 在 `新单`）→ S hold → A 判定通过 → 既有 `decide` → 四闸通过返回 `dispatch` → 事务化写 `authorized`（占帽）→ 占泳道/入队 → `dispatched` → 常规 `gate-passed`/`qa-passed`/独立 verifier → `closed`（人工/独立验收）。未通过/停闸/超帽/无 assignee/不可判定 → 保持 `新单`（hold），不产生 dispatch 动作；人工放行后下一拍可重新判定一次。
- **L4 闸覆盖该票所有 dispatch 动作**：不只 `新单`；`return`/`need-evidence` 等状态回到派发就绪时，S/A 仍对该 L3 来源票做 hold（已有 `dispatch` 终态或 `violation` 的票直接 noop/hold，不自动重派）。
- **不自动 approve/assign**：L4 不写审批/验收/`approved_*`/签名；不新增审批记录；**不自动选人**：A 要求票据已有具名 assignee（人工/Lead 指派）或合法 release 指定 assignee。`execute.ts` 侧必须加显式前置：L4 来源单无合法具名 assignee 时 fail-closed 拒派，**不触发 `resolveDispatchPerson` 自动选人、不写回平台 assignee**；不允许仅靠 `resolveDispatchPerson` 失败兜底。若需加行，按 §6 等量抽取/拆件保持 `<600` 并补单测。
- **仅 L3 建单**：L2 人工单不走 S/A（§2.1）；普通单不走 S/A。L3 单在 L4=false 时**也不得**被自动派发（由 S hold），这是相对现状的唯一行为收紧，且只作用于 L3 来源单。

### 5.2 失败、`return` 与自动回流

- **默认不自动重派**：`return`/`need-evidence`/GATE_FAIL/验收打回 → 该单交人工/Lead 复核，不以同一 L4 自动路径重派（避免无限重试与把验收失败误判为可重跑）。已存在 `proposal.l4.dispatch.<ticket>` 终态的不再放行；`dispatch-failed` 为终态（§4.2）。L4 不自动改验收结论、不自动改单。唯一例外是 §4.2.1 的 boot-orphan 受控重派（已派发记录被平台退回 `新单`、记录含完整授权字段时复用原授权）。
- **不自动降格**：不满足白名单/字段/开关时停在 `新单` 等 L2 人工路径/人工放行，不自动降级绕过。
- **停止条件（任一即停新 L4 自动动作）**：`proposal.kill` 置位；`proposal.l4.hold` 置位；`proposalAutoImplement=false`；`proposal.auto.hold` 置位或 L3 关闭/`proposalAutoCreate=false`（已建 L3 单停新派发、留在 `新单`）；总闸/l2/import 通道关；日帽满；越权改动/事故/重复派发检测；平台/台账读异常或审计写失败（fail-closed）；L4 来源/索引不可信。停止不杀在途、不删已建/索引/审计；已派发单按常规收口或人工处理。

### 5.3 幂等与并发

- **键**：`proposal.l4.dispatch.<ticket>` 记录 `{status:'authorized'|'dispatched'|'dispatch-failed', proposal_id, domain, mode, created_day, actor, at, authorization_ref?, reason?}`；同一 ticket 终态后不再放行；`proposal.l4.violation.<ticket>` 记录越权证据摘要（不含密钥/宿主路径）；`proposal.l4.release.<ticket>` 与 `proposal.l4.releaseConsumed.<nonce_hash>` 仅在合法签名请求消费后由 daemon 写。
- **单写者/锁**：L4 只写自己的 `proposal.l4.*` 键与既有 `PATROL`/`ESCALATE`；读取 L2/L3 `proposal.*` 索引/pending 时与 L2/L3 提案面共享同一互斥面（`serve-wire.ts` 的 `inFlight` 组合锁；跨拍靠 daemon tick 串行与平台/台账事实兜底），不重写 L2/L3 索引、不清 pending。**读取边界/每拍有界**：A 的每拍读=1 次限定三族索引列表（`proposal.seen.%`/`proposal.PROP-%`/`proposal.auto.pending.%`）+1 次 `proposal.l4.dispatch.%` 精确族（A 自身日帽/对账状态）+按候选单/闸态的精确单键 `kvGet`（release/consumed/violation/hold）；`proposal.l4.*`/`auto.run.*`/`attempt`/`firstSeen` 不进入通用索引列表，不用 `proposal.%`/`proposal.l4.%` 宽查；同拍 `entryMap` 复用一次构建结果。
- **并发与事务**：候选每拍每单至多一个动作由既有引擎结构性保证（`decide` 单动作）；四闸 hold 不占帽；`decide` 返回 `dispatch` 后在同一拍互斥面内先复核帽→写 `authorized`→再占泳道/入队；写入失败则不派发并 hold。崩溃后下一拍按「票据是否已派发/已关闭 + 平台/台账事实」对账，不重复派发；`authorized` 未派发按 §4.2 人工复核，不自动二次消耗。
- **与 L3/L2 兼容**：`proposal.l4.*` 键不得被 L3 `countAutoCreatedWithPending`/索引扫描/`proposal-auto-monitor.mjs` 等按 `proposal.` 宽匹配误计；须以回归测试锁定（现有过滤按 `proposal.PROP-*`/`proposal.auto.*`，本设计新增前缀须显式排除）。
- **审计**：复用既有事件词（不新增 schema/事件词）：允许/授权/release 消费记 `PATROL`，`actor='daemon:auto-l4'`，note 含 `intent=proposal-auto-implement;class=proposal;proposal=<id>;ticket=<id>;dedupe=<64hex>;mode=canary|on;domain=<domain>;created_day=<date>;reason=<code>`（release 追加 `authorization_ref=<hash>`）；hold/越权/异常/release 拒收记 `ESCALATE`（actor 同源，不伪人工）；不写 `approved_at`/`key_id`/`approved_content_hash`/`signature`；不含密钥/宿主路径/原始敏感行；failed/skipped 不落成功审计。

## 6. 实现清单、复用与独立验证

> 规模门禁：每文件 <600 行（AGENTS.md §三、边界门禁）。**不向已接近 600 行的文件净增行**：`run.ts` 599、`runtime.ts` 596、`l3-trigger.ts` 589、`validation.ts` 584、`execute.ts` 598；L4/S 新逻辑优先分新文件，接线以抽取/净零增量方式并入；`config.ts` 500、`config-types.ts` 456、`state-diff.ts` 475、`work/intake.ts` 379 有有限余量但须实测 `wc -l` <600。本单不写代码。

### 6.1 文件/函数清单（预计行数与复用）

| 文件/函数 | 预计行数 | 改动/复用 |
|---|---|---|
| `control/proposal-import/types.ts` | 199→约 260 | 追加 `ProposalAutoImplementMode`、`L4_ACTOR='daemon:auto-l4'`、`PROPOSAL_L4_HOLD_KV_KEY='proposal.l4.hold'`、`PROPOSAL_L4_DISPATCH_PREFIX='proposal.l4.dispatch.'`、`PROPOSAL_L4_RELEASE_PREFIX='proposal.l4.release.'`、`PROPOSAL_L4_RELEASE_CONSUMED_PREFIX`、`PROPOSAL_L4_VIOLATION_PREFIX`、`PROPOSAL_SOURCE_HOLD_KEY`、默认 L4 白名单/硬禁止路径/变更类型常量、release 请求 schema 常量；复用 L3 枚举/禁止域常量（不复制 L3 规则） |
| `control/proposal-import/l4-source-hold.ts`（新，部件 S） | 约 180 | `createProposalL3SourceHold(deps)`：按 `proposalSourceHold` 默认关返回 undefined（零副作用）；开时拍内只读建 `issue_id→provenance` 映射（索引/`proposal.auto.pending.*`/描述多信号、含 proposal_id 未知→hold；不扫 events/PATROL）；只读、无写业务键、仅 hold 时去重 `ESCALATE` |
| `control/proposal-import/l4-policy.ts`（新，纯函数） | 约 260 | 来源判定、L4 白名单/硬禁止/域映射、路径/变更类型判定（含允许前缀/只读脚本静态规则/diff 清单校验）、不判定→hold、原因码、release 请求校验（字段/枚举/TTL/nonce 形状，验签在 gate/validation 复用）；零 IO，不调 LLM；复用 `validation.ts` 验收合并/宿主路径安全函数与 `acceptance/index.ts:69-116` 验收块解析 |
| `control/proposal-import/l4-gate.ts`（新，部件 A face） | 约 260 | `createProposalL4Gate(deps)`：A 装配门（交叉闸/kill/l4.hold/auto.hold/未知态 fail-closed）、读 L3 来源与索引、release 验签/消费/写 record、帽前置与 `decide` 后事务化占帽（authorized/dispatched/dispatch-failed）、幂等键、审计、hold 原因、diff 越权记录；不创建票据、不改 L2/L3 索引 |
| `control/proposal-import/l4-wire.ts`（新接线）或并入 `serve-wire.ts` | 约 110（保持 `<600`） | 装配 S/A face、默认关零副作用、共享互斥面、release 请求拍边界消费；`serve-wire.ts` 227 行余量足够但优先新文件避免膨胀 |
| `assembly/serveconfig/proposal-l4.ts`（新） | 约 160 | 解析 `proposalSourceHold` bool、`proposalAutoImplement` 枚举、`autoImplementDailyCap` 0..1、交叉校验（含 A 需 S=true）、默认值；沿用 `proposal-l3.ts` 的 `coerce/oneOf/intInRange` 模式；禁止值拒启；不改 L3 解析语义 |
| `assembly/serve/config-types.ts` / `config.ts` | 456→约 480 / 500→约 515 | 增默认字段与调用 `coerceProposalL4Key`；若 `config.ts` 超 600 则再抽 helper（优先抽到 `proposal-l4.ts`） |
| `engine/work/intake.ts` / `engine/tick/state-diff.ts` | 379→约 400 / 475→约 495 | 候选入 `decide` 前调用 S/A face：hold 则不产生 dispatch 候选（局部 hold、不新增 `DecisionCode`、不改 core 状态机、不写 seen/不耗 attempt）；`decide` 返回 `dispatch` 后事务化占帽再占泳道；hold 留痕/告警去重；既有 L2/L3 候选行为不变 |
| `engine/dispatch/execute.ts`（小改或前置抽取） | 598，保持 `<600` | 加 L4 来源显式前置：无合法具名 assignee（含 release assignee）→ fail-closed 拒派且不调用 `resolveDispatchPerson`、不写回平台；若需加行必须同文件等量抽取/拆件并补单测 |
| `engine/merge/merge-gate.ts` + harvest/acceptance 交界 | 107→约 160（或新 `l4-scope.ts`） | 复用既有 diff/报告路径清单，加入 L4 票据的路径/变更类型只读越权检查（含 diff 清单完整性与新增/修改判定）；违规阻止自动推进/合并并 `ESCALATE`；不改既有合并语义、不自动合并/部署 |
| `scripts/ops/proposal-implement.mjs`（新，只读 dry-run） | 约 230 | 给定 company/索引/票据/日期/模式，重算 S 来源、A 白名单、帽、hold/kill/release 状态，输出 would-dispatch/skip 原因；只读、不写平台/kv/公司目录、不调 LLM；输出不含密钥/宿主路径 |
| `scripts/ops/proposal-implement-monitor.mjs`（新，只读） | 约 260 | 输出 §7 指标：按 `authorized/dispatched/dispatch-failed/stuck-pending` 分列、release 来源与授权人、hold 原因分布、L4 自动派发数/日、自动实现率双分母、四要件、返工、越权、事故、成本、kill/hold 状态；支持 `--company/--now/--json` 确定性复算 |
| `docs/quality/proposal-import-l4-runbook.md`（新） | 文档 | 默认关验证、S 上线序、release 签名请求/受理、dry-run/监控、启用/演练/回滚操作口径；与 L3 runbook 对齐 |
| 测试：`apps/daemon/test/v2/control/proposal-implement-l4.test.ts`、`-source-hold.test.ts`、`-release.test.ts`、`-wiring.test.ts`、`scripts/ops/proposal-implement.test.mjs` | 各 <600（按主题拆） | 覆盖 AC-L4-01..16；无 skip/only/空断言；既有 L2/L3/config/gateway/control 回归全绿 |

### 6.2 验收标准（实现单引用；证据落盘）

| AC | 要求与预期 | 证据 |
|---|---|---|
| AC-L4-01a | 默认关/无 L3 来源零副作用：`proposalSourceHold=false` 的 S 不装配零读取；S 开且票据无 proposal/L3 来源时零写零日志；`proposalAutoImplement=false` 的 A 不装配；L2 人工单/普通单行为与既有完全一致 | 单测零 IO + 集成日志/事件断言 |
| AC-L4-01b | 有 L3 来源且 L4 关或任一停闸（`proposalAutoImplement=false`/`proposal.kill`/`proposal.l4.hold`/`proposal.auto.hold`/L3 关停）时 hold 停在 `新单`，**无 lane 占用、无 attempt/intentKey 消耗、不伪造 decision、不写 seen**；仅去重 `ESCALATE` | 集成/故障注入 + 四闸/队列/attempt 计数断言 |
| AC-L4-01c | L4 开时仅「白名单+资格+具名 assignee/release+帽」通过者进入 dispatch；其余 hold；不自动降格 | 表驱动单测 + dry-run + 集成 |
| AC-L4-02 | 配置拒启：bool `true`/`'true'`/未知枚举、`autoImplementDailyCap` >1/负值/非整数、非法 `proposalSourceHold`/交叉组合（A 开 S 关）→ `CONFIG_INVALID`，不静默降级 | 配置测试 exit=0 + 拒启用例 |
| AC-L4-03 | 来源识别 fail-closed：索引/`proposal.auto.pending` 正向 L3（不读 events/PATROL；历史无索引 L3 单人工/一次性核验）；矛盾/仅描述疑似/含 `proposal_id` 未知来源/未知 → hold 不自动；L2 人工单不走 L4 | 单测/集成 |
| AC-L4-04 | 白名单与路径/变更类型表驱动：`docs,tests,readonly-ops,observability` 允许新增通过；`scripts/config-ops`、硬禁止域、P0/P1/非 low/缺验收/缺 domain → hold；修改既有 `scripts/ops/proposal-auto-monitor.mjs` 等 `scripts/**`、修改既有测试/配置/fixture、越出允许前缀、只读脚本静态检查失败/不可判定 → hold；L4 域白名单与 L3 域枚举一致且为其子集 | 表驱动单测 + dry-run |
| AC-L4-05 | 硬禁止与 diff 判定：契约/AGENTS/规则/闸门/生产 yaml/预算/组织/权限/安全/凭据/部署/迁移/依赖/删除/重命名/弱化测试/改写 `docs/sentinel-logs` 历史 → 派发前或 diff 检查拒绝/`violation`+`ESCALATE`，不自动推进/合并；无 diff 清单/无法枚举/二进制/子模块 → hold | 路径/diff 注入测试（正反例表） |
| AC-L4-06 | 不自动 approve/assign/关单/验收：无 assignee 或未放行 → hold；不写 APPROVE/`approved_*`/签名；`execute.ts` 对 L4 来源无合法 assignee 时 fail-closed 拒派且 **`resolveDispatchPerson` 不被调用、不写回平台**；验收/CLOSE 仍走独立闸 | 逐字段断言 + 集成 + 调用桩断言 |
| AC-L4-07 | 开关/停止：`proposal.l4.hold` 仅停 L4、`proposal.kill` 全停、`proposal.auto.hold` 同时 hold L4；未知态 fail-closed；S 独立于 L3/L4 开关并默认关；不杀在途、不删已建；L3 关停后已建 L3 单停新派发留 `新单` | 集成/故障注入 |
| AC-L4-08 | 日帽 B3：canary=1、on≤1、cap=0 禁；四闸（泳道/人/断路/每拍/在途）hold **不写授权、不占帽**；仅在 `decide` 返回 `dispatch` 后、占泳道前事务化占帽（先写后派发）；按本地日与唯一 ticket 计；超帽 hold/告警不绕过、不跨日补 | 帽测试 + 四闸 fixture + 查询断言 |
| AC-L4-09 | 幂等/并发/失败终态：同 tick/跨拍/重启不重复占帽/派发；`authorized→dispatched/dispatch-failed` 状态齐全；`dispatch-failed` 落 `ESCALATE`、不自动重派、仍计帽、跨日不再自动放行；崩溃恢复对账不重复；平台/台账已派发即 noop | 崩溃注入 + 集成 |
| AC-L4-10 | 失败/回流：`return`/`need-evidence`/GATE_FAIL 不自动重派；该票所有 dispatch 动作受闸；全部停止条件触发；不自动降格 | 集成测试 |
| AC-L4-11 | 审计：`PATROL`/`ESCALATE` actor 固定 `daemon:auto-l4`，不伪人工；note 字段/长度安全；release 记录含 `authorization_ref`；无密钥/宿主路径/原始坏行 | 逐字段断言 + 泄露扫描 |
| AC-L4-12 | 回滚：`proposalAutoImplement=false` 后 A 停、S 仍在并 hold L3 单在 `新单`；在途/已派发继续；不删索引/事件；L3 建单/索引不变；演练通过 | 回滚/演练 fixture |
| AC-L4-13 | dry-run/监控只读：历史/构造样本可复算，无写入，无宿主路径/密钥；指标口径与 §7 一致（含 authorized/dispatched/dispatch-failed/stuck-pending、release 来源、hold 分布、自动实现率双分母） | 命令输出 + 只读检查 |
| AC-L4-14 | 全量门禁：`bun run test`、`bun run typecheck`、`node scripts/guards/boundaries.mjs`、`node scripts/ops/precommit-gate.mjs` 全 exit 0；无 skip/only/空断言；所有新增/改动文件 `wc -l` <600 | 命令输出留档 |
| AC-L4-15 | release 通道安全：合法签名 Lead/制作人 release 仅对白名单 L3 单生效并留痕；伪造/无签名/非授权人/缺字段/重放/重复消费/过期/非 L3 来源/mismatch 全部拒收并 `ESCALATE`；停闸置位时合法 release 也不派发；人手直写 kv 不产生放行；一次性消费原子 | 安全对照测试 + 故障注入 |
| AC-L4-16 | `proposal.l4.*` 兼容：L3 索引扫描/`countAutoCreatedWithPending`/日帽/监控对 `proposal.l4.*` 零误计；L2/L3 既有测试全绿 | 回归测试 + fixture |

- **复用边界**：复用 L3 的 `types.ts` 常量/枚举解析模式、`proposal-auto-io.ts` 安全读/原子写、`l3-recovery.ts` 的 pending 恢复思想、`proposal-auto-monitor.mjs` 只读监控框架、`acceptance/index.ts` 解析与验真闸、`control/channel/` 受控文件通道与 `approval-keys.ts` HMAC 密钥体系；**不复制 L3 严格解析/建单逻辑，不新建平台写通道**。
- **独立验证**：实现单完成后须独立 verifier 复验（非实现者）对照本设计 §1-§6 与 AC-L4-01..16，并做 default-off/rollback/kill/hold/release/越权注入演练；制作人书面批准后才可进入 canary。生产配置变更（yaml/重启）另立批准单，按 L3 runbook 的备份→校验→窗口重启→核对 health 执行；本次设计单不改生产配置。

## 7. L4 canary 入口/出口、指标与自动降级

### 7.1 入口（全部满足才可开 `proposalAutoImplement=canary`）

- §3 全部准入门槛达成（尤其 S 已默认关部署并验证、`proposalSourceHold=true` 已生效、L1 显式 `proposal_kind`/`domain` 已获批上线、L3 `on` 连续 ≥4 周、重复 0、事故 0、返工 ≤10%、制作人书面批）；
- 白名单/硬禁止表驱动、来源闸 S、release 通道、diff 越权护栏、`return/need-evidence` 不自动重派、`proposal.l4.hold`/`proposal.kill`/`proposal.auto.hold`/回滚到 L3 的演练通过；
- L4 实现经独立复验、全量门禁全绿；生产配置变更单获批准并完成备份/解析校验/授权窗口重启；
- 不满足即不开；不自动升级。

### 7.2 出口（小流量 ≥14 个自然日，即程序「≥2 周」，程序 `:78,140`）

- 四要件全绿（终态事件+非空输出+REPORT 落盘+闸门 exit=0，程序 `:18`）在 L4 自动单上 100% 满足；
- 独立 verifier PASS；越权改动 0；自动合并/部署 0；事故 0（重复/越权/错误关单/伪造/生产配置）；返工率 ≤10%；成本在预算帽内；
- 制作人确认「维持」或「扩大」（扩大仍须另批，且不能自动改程序帽/白名单）；不达标即停止或降回 L3（`proposalAutoImplement=false`/`proposal.l4.hold`），等待制作人复核。

### 7.3 指标与自动降级

| 指标 | 口径/复算 | 目标/越线动作 |
|---|---|---|
| 自动实现率 | L4 放行并进入 DISPATCH 的唯一 L3 单 / 当日**通过来源/资格/白名单/帽前检查的 L3 单**（同时给 `/全部当日 L3 单` 分母）；分 canary/on | 观察供给与闸门松紧；异常 0 或骤降告警 |
| 派发状态 | `authorized`/`dispatched`/`dispatch-failed`/`stuck-pending`（`authorized` 超时未派发）分列计数 | `stuck-pending`>0 或 `dispatch-failed`>0 → 告警并人工复核 |
| release 审计 | 合法 release 数、按来源/授权人分列；release 后未派发数 | 异常/未派发 → 告警 |
| hold 原因分布 | 各 `hold:*`/`violation:*` 原因码按日计数，按 S/A 分列 | 某原因突增/异常 → 告警 |
| 四要件 | 已派发 L4 单四要件全绿数/已派发数 | 目标 100%；不绿即 hold + 告警 |
| 独立 verifier | 通过（PASS）数/已验收 L4 单数；含具名独立验收人 | 非 PASS 即 hold，不自动重派/关单 |
| 返工 | `return`+`need-evidence`/已建 L4 单（滚动 7 日与累计） | >10% 或连续 2 单返工 → hold |
| 越权改动 | 硬禁止路径/变更类型/超白名单命中数 | 硬门槛 0；任一 → 立即 hold + 降级 `false` + 制作人复核 |
| 自动合并/部署 | 自动 MERGE/push/deploy 计数 | 硬门槛 0；任一 → 立即停止并复核 |
| 事故 | 重复派发、伪造审批/验收、错误关单、越权、生产配置、release 伪造/重放等 | 硬门槛 0；任一 → `proposal.l4.hold` 或 kill + 制作人复核 |
| 成本 | L4 单增量工时/token/费用（对比非自动化）与月帽 | 超帽 → hold；月帽按当前预算另定（程序 `:183`） |
| 停止状态 | `proposal.kill`/`proposal.l4.hold`/`proposal.auto.hold`/`proposalSourceHold`/L4 模式；未知态 fail-closed | 未知态告警；清除需授权留痕 |

- **自动降级**：机器可判定硬条件（越权/不可判定 diff/重复占帽/审计写失败/平台台账读异常/日帽越界/`dispatch-failed`/authorized 对账不可判定）→ gate 写 `proposal.l4.hold`（含 reason/at/actor，不自动清）+ `ESCALATE` + `[proposal-l4][ALERT]` 日志；指标越线由只读监控 `proposal-l4-monitor.mjs` 每日复算输出 `alerts`/`degradationAdvice`/`hold` 状态（只读不写），经授权置 hold/降 `false`；继续降级只降不升，恢复/升级一律制作人书面批准并留痕。L4 降级不影响 L2 人工路径；`proposal.kill` 才全停新入口。

## 8. 最终形态：ops 提案与 feature 边界

### 8.1 分类：ops 提案 vs feature 提案（B4）

- **L3/L4 只覆盖 ops/公司改进类低风险提案**（程序 `:73-81,147,157`：L4 仅白名单低风险；框架本体重大改动仍按 docs/20-§十三六步走）。**feature（真实新功能）永不进入 L3/L4 白名单，不自动建单/不自动实现**；即使未来 L4 on 也不改变这一边界。
- **分类字段**：L1 评审结论显式输出 `proposal_kind: 'ops' | 'feature'`（不新增契约/schema/事件词/表，需另立 L1 变更并获批，保持 `schema_version` 兼容）；**缺失/未知/非法值不是 `feature`，而是 `unrecognized`（不识别）**：L1 仅按原流程记录，L3 一律 skip（`skip:proposal-kind-unrecognized`），L4 不自动；只有显式 `ops` 且满足 L3/L4 白名单才可自动。历史无该字段的 triage 保守 skip，**不自动回填**。
- **时间表（消除冲突）**：`proposal_kind` 的 L1 输出列为 **L3 canary 前置**（与 `domain` 同批或更早，另立批准）；未落地前 L3 全量 skip、零建单，这是预期 fail-closed，不是故障；feature 试点另立提案/程序修订，不夹带在本 L4 设计内。
- **feature 边界**：feature 仍可由 L0/L1 机读/triage，但 **L2 人工确认 → 六步提案流（提案→探索→前沿对比→方案含「不做什么」→独立 workspace 全功能验证 spike→制作人过审）→ 实现单 → 独立 verifier → 人工合并/部署**；重大 feature、契约/接口/schema、安全/权限/凭据、预算、组织/人事、生产配置/部署、合并/关单/验收**必须保留人工**（AGENTS.md §五.9、docs/20-§十三、程序 `:157`）。feature 策划范围/新输入/P&L 路线图等拆到独立提案或程序修订，不在本单夹带。

### 8.2 2027 路线建议（每步独立批准，不自动升级）

1. **2027 Q1（1-2 月）**：先上线**部件 S 最小来源闸**（代码默认关部署 → 回归验证 L2/普通单不受影响 → 开 `proposalSourceHold=true`）；同时补 L1 显式 `proposal_kind`/`domain` 前置（另立批准）；再按程序 L3 canary→on。
2. **Q1-Q2**：L3 `on` 稳定 ≥4 周且满足 §3 → L4 canary（≥14 日、≤1/日、白名单 `docs,tests,readonly-ops,observability`、release 唯一通道）→ 达标后 L4 `on`（仍 ≤1/日、白名单不变）；期间完成越权/停止/回滚/release 演练与只读监控。
3. **Q2-Q3**：feature 提案 **试点另立提案**（不自动实现）：如获批，选 1-2 个低争议、非契约/安全/预算/组织的真实新功能，流程=L2 人工确认→六步→独立 workspace 验证 spike→制作人批→人工实现/合并/部署/验收；每 2 周复盘，制作人确认是否扩量。
4. **Q3-Q4**：评估 feature 试点质量与成本；是否扩大、是否允许任何 feature 自动化，均须另立程序修订与制作人批准；契约/安全/预算/组织/合并/部署始终人工。

## 9. 待制作人拍板点

1. **双部件语义与触发（§1.3）**：确认拆 S（L3 来源 hold，独立开关默认关，先于 L3 上线）与 A（L4 白名单放行，默认关）；仅 L3 已建且白名单低风险单自动推进 DISPATCH，其余 L3 单 hold；L4=false 时 L3 单仍由 S hold；L2 人工单不受影响；不新建派发器。是否接受？
2. **上线序与 S 独立开关（§1.2/§3/§8.2）**：是否同意 `proposalSourceHold` 默认关部署、回归验证 L2 后先开 S，再开 L3 canary；L4 自动放行 canary 仍按程序等 L3 `on` 稳定 ≥4 周后批准？
3. **release 通道（B2/§4.3）**：采用 L2 受控请求面 `<rootDir>/control/proposal-import.release.json` 一次性 HMAC 签名（Lead/制作人密钥，独立密钥或沿用审批密钥请指定）；release 仅对白名单内单解除 S hold 并提供 assignee，非白名单单不自动派发；停闸/硬禁止/验收无效永远优先。是否确认？
4. **准入门槛与指标（§3）**：L3 `on` 连续 ≥28 日、重复 0、事故 0、返工率 ≤10%（`return`+`need-evidence`/已建单，≥28 日窗口并附滚动 7 日）、制作人书面批、演练通过——口径与阈值是否确认？12-21 首日 L2 缺陷/3 张坏单是否计入事故/稳定起点，请裁定。
5. **白名单与硬禁止（§2.2/§2.3）**：默认 L4 域 `docs,tests,readonly-ops,observability`（排除 `scripts`,`config-ops`）；`docs` 仅新增非规范文件（允许前缀与禁止清单）；`tests` 仅新增；所有既有 `scripts/**` 修改 hold；新增只读脚本静态规则；无 diff 清单/不可枚举 hold；不可判定=不自动——是否确认？是否还要更保守（例如 `observability` 也先排除）？
6. **日帽与模式（§4.2）**：canary ≤1/日；on 按程序仍 ≤1/日（`autoImplementDailyCap` 0..1，>1 拒启）；四闸 hold 不占帽，仅在 `decide` 成功产 dispatch 后事务化占帽；按本地日唯一 ticket 计帽；未来扩大需改程序另批——是否确认？
7. **assignee/approve（§5.1）**：L4 不自动 approve/assign；要求票据已有具名 assignee 或合法 release 指定 assignee；`execute.ts` 对 L4 来源单抑制自动选人——是否确认？
8. **失败/回流（§5.2）**：L4 v1 不自动重派；`return`/`need-evidence`/GATE_FAIL 交人工复核；`dispatch-failed` 为终态；不自动降格——是否确认？未来是否允许有限自动重试（另批）。
9. **开关命名/停止/回滚（§4.1）**：新增 `proposalSourceHold`（部件 S）、`proposal.l4.hold`（仅停 L4）、`proposal.auto.hold` 同时联动 hold L4；沿用 `proposal.kill`（全停新入口）；回滚到 L3=`proposalAutoImplement=false` 且保留 S 生效，不删不杀在途——是否确认？
10. **`proposal_kind` 与 feature（§8）**：是否同意 L1 显式输出 `proposal_kind∈{ops,feature}` 并列为 L3 canary 前置（缺失=`unrecognized`，不等于 feature 且不自动，历史不回填）；feature 试点另立提案，范围/数量（建议 1-2 个、2 周复盘）与人工保留环节请指定。
11. **实施节奏**：是否按「S 默认关部署+回归→开 S→L3 canary/on→L4 canary（≥14 日）→L4 on→feature 试点（另立）」；L4 实现单是否独立于 L3 实施单、由独立 verifier 复验后才可提生产配置批准单？L4 canary/on 是否继续坚持每档制作人书面确认？

## 10. 引用与一致性检查

- 程序原文：`docs/quality/proposal-to-implementation-program.md:73-81`（L4）、`:109-112`（开关/帽）、`:120-123`（回滚/失败回退）、`:125-140`（指标）、`:142-149`（红线）、`:161-166`（节奏）、`:176-185`（制作人批复）。
- L3 原文：`docs/quality/proposal-import-l3.md:11-18`（结论/默认关/缺口）、`:24-37`（做/不做）、`:94-102`（资格）、`:153-180`（审计/共用）、`:207-232`（入口/出口/监控）、`:373-403`（实现注记）；L3 复验：`proposal-import-l3.impl-delta-review.md:7-9,44-52`。
- 现有引擎：`packages/core/src/flows.ts:115-149`；`packages/core/src/decide.ts:467-493,569`；`apps/daemon/src/engine/tick/state-diff.ts:150-182,236-251,341`；`apps/daemon/src/engine/todoqueue/queue.ts:117-135,168-196`；`apps/daemon/src/engine/dispatch/execute.ts:124-140`；`apps/daemon/src/engine/acceptance/index.ts:69-116,241-268`；`apps/daemon/src/engine/merge/push-gate.ts:98-151`；`apps/daemon/src/control/proposal-import/l3-auto.ts:358-406,456-475`；`apps/daemon/src/control/proposal-import/consumer.ts:324-325`；`apps/daemon/src/control/proposal-import/approval-keys.ts`；`apps/daemon/src/control/channel/protocol.ts:2`、`paths.ts:15-23`；`apps/daemon/src/assembly/serve/run.ts:520-528`；`scripts/ops/` 只读脚本与 `scripts/ops/precommit-gate.mjs`。
- 现场证据：`docs/sentinel-logs/自由化-日批次-2026-12-23.md:1-14`、`自由化-日批次-2026-12-24.md:12-17`、`自由化-L2首单运行-2026-12-21.md:6-21`、`自由化-observe-日志.md:107-133`。
- 复验依据：`docs/quality/proposal-import-l4.review.md` B1-B6/S1-S6。

## 11. S/A 实现注记（部件 S · L3 来源 hold 闸；部件 A · L4 自动放行闸）

### 11.1 部件 S

- **状态**：已实现部件 S；A 另按下节实现（默认关，生产 yaml 未改、无 commit/push/部署/重启）。
- **开关与默认**：`proposalSourceHold` 为裸布尔（缺省/未配=`false`；`true` 生效）；字符串/数字/未知值 `CONFIG_INVALID/proposalSourceHold` 拒启（`assembly/serveconfig/proposal-l4.ts`，独立于 `proposalProgram.*`/`proposal.import.enabled`/`proposalAutoCreate`）。
- **默认关零副作用**：`wireProposalSourceHoldFromServe` 在 `proposalSourceHold !== true` 时返回 `undefined`；engine 不注入 face → 不读 kv/不读描述/不写/不打日志。
- **来源识别**（`control/proposal-import/l4-source-hold.ts`，拍内 `beginTick()` 只读一次）：
  - L3 正向：`proposal.<PROP>`/`proposal.seen.*` 索引 `created_by='l3-auto'` 或 `actor='daemon:auto-l3'`；`proposal.auto.pending.<PROP>` 的 `issue_id`；→ `provenance-l3`。不读取 `events`/PATROL。
  - 描述：`## 自动建单（L3）` 且无正向信号 → `provenance-suspect`；`## 人工确认` + L3 块/索引矛盾或索引自相矛盾 → `provenance-ambiguous`；含 `- proposal_id:` 或索引坏/未知来源且无法判定 L2 → `provenance-unknown`；`## 人工确认` 或无任何提案标记的普通单 → 放行（L2/普通单不误 hold）。
  - 索引读取失败时仅对已确认 L3/疑似 L3/proposal_id 未知来源 fail-closed；普通单与带人工确认块的 L2 单不放行面不变。
- **hold 语义**：`engine/tick/state-diff.ts` 在 `decideWorkCandidate` 之后、配额闸/泳道 acquire/`decidedActions.push` 之前拦截（`action.type==='dispatch'` 或派发前并发/断路/任职闸 hold），落本地决策 `code=L3_SOURCE_HOLD`（`tick-report/types.ts` 本地码，不加 core `DecisionCode`）；不占泳道、不占动作槽、不耗 attempt/intentKey、不写 DISPATCH/decision/`proposal.seen.*`、不自动 assign；已派发/在途单不进入该分支（不被回收/改态）。L2/普通单路径零改。
- **观测与审计**：仅 hold 时首次写一条 `ESCALATE`（`actor='daemon:auto-l4'`，note 含 `code=L3_SOURCE_HOLD;reason=<reason>`；进程内+既有事件查询跨重启去重；写失败仍 hold）；`assembly/render/tick.ts` 的 `sourceHoldLinesOf` 按 `ticket|reason` 签名去重输出 `[serve] tick#N hold：<ticket> code=L3_SOURCE_HOLD reason=...`（同因持续不刷屏）。无 L3 单时零写/零日志。`proposal.kill`/`proposal.auto.hold`/`proposal.l4.hold` 置位不解除 S hold，不自动清。
- **未实现/后续**：部件 A（`proposalAutoImplement`/白名单/diff/日帽/release）按本设计另单实现；`execute.ts` 自动选人在 S 下不可达（L3 单在 state-diff 已被 hold，无 dispatchQ/DISPATCH 事件），A 落地时仍按 §5.1/AC-L4-06 补显式前置。
- **性能修复（2026-12-24，含 A 侧收窄）**：删除 S `beginTick` 的全局 PATROL 来源与 `listPatrolL3Issues` 依赖；`serve-wire` 与 `l4-wire` 的通用索引列表查询都收窄到 `proposal.seen.%`/`proposal.PROP-%`/`proposal.auto.pending.%`，不返回 `proposal.l4.*`/`proposal.auto.run.*`/`attempt`/`firstSeen` 等累积键；S 每拍 1 次有界索引读、0 次 `events` 查询。**A 读取边界**：每拍只构建 1 次 `entryMap`（同拍 `evaluate`/`reserve` 复用，跨日边界才按新日期重读）；`proposal.l4.dispatch.*` 通过 `listL4DispatchEntries()` 仅按 `proposal.l4.dispatch.%` 精确族单独读取（不混入通用列表、不用 `proposal.%`/`proposal.l4.%` 宽查），`proposal.l4.release.*`/`releaseConsumed.*`/`violation.*`/`hold` 与 `proposal.kill`/`auto.hold` 全部走精确单键 `kvGet`；A 每拍查询数有界（1 次三族索引列表 + 1 次 l4.dispatch 精确族 + 候选单/闸态的定长精确键读，0 次 `events` 全表扫描）。测试 `proposal-import-source-hold.test.ts` 断 1 次列表读/0 次 kvGet/计时/排除键不进映射，`proposal-source-hold-engine.test.ts` 真实台账断 SQL 仅含三族/无 `proposal.%` 宽查/无 `events`/PATROL/计时 <500ms，`proposal-implement-l4.test.ts` 断 A SQL 三族 + `proposal.l4.dispatch.%` 精确族/无宽查/每拍 `listProposalEntries` 与 `listL4DispatchEntries` 各 ≤1 次/`l4.*`/`auto.run.*` 不进 A 映射。
- **测试**：`apps/daemon/test/v2/control/proposal-import-source-hold.test.ts`（配置/零读取/来源识别/ESCALATE 去重/日志去重/性能回归）、`proposal-source-hold-engine.test.ts`（L3 hold 无派发/无占槽/无 attempt/无 seen；L2 与普通单派发；重复拍稳定；已派发在途不回收；默认关 L3 行为不变；真实台账性能回归）。
- **启用序（不变）**：部署默认关并回归 L2/普通单 → 开 `proposalSourceHold=true`（无 L3 单零写）→ 满足 L3 前置并获准 → L3 canary/on → 按程序另批 L4。操作口径见 `proposal-import-l4-runbook.md`。


### 11.2 部件 A（本次增量，全部默认关）

- **配置**（`assembly/serveconfig/proposal-l4.ts`）：`proposalSourceHold`（裸 bool，缺省 false）；`proposalAutoImplement`（`false|canary|on`，缺省 `false`；裸 `false` 归一 false，bool `true`/`'true'`/未知值 `CONFIG_INVALID`）；`proposalProgram.autoImplementDailyCap`（0..1 整数，缺省 1；>1/负值/非整数 `CONFIG_INVALID`）；交叉校验：`proposalAutoImplement!=false` 且 `proposalSourceHold!=true` → `CONFIG_INVALID` 拒启。缺省配置 A 不装配、零读取/零写/零日志（`wireProposalL4GateFromServe` 在交叉闸不满足时返回 `undefined`，不读密钥/台账/文件）。
- **放行闸与 S 协调**（`control/proposal-import/l4-gate.ts` + `l4-source-hold.ts`）：S 新增非副作用 `inspect`；A 激活时 S 只判定来源不单独写 ESCALATE，由 A 对 `provenance-l3` 单统一判定/审计；A 关时走原 S `check`（继续 hold）。仅 `provenance-l3` 可进入 A 判定；`provenance-suspect/ambiguous/unknown` 一律 hold。A 通过才允许进入既有 `decide`，否则本地 `L3_SOURCE_HOLD`（reason=`l4` 原因码），不占泳道/动作槽/attempt、不写 decision/seen、不自动 assign。覆盖 `新单` 及 `return/need-evidence` 回到派发就绪的所有 dispatch 动作（已有 `proposal.l4.dispatch.*` 终态即 hold/noop）。
- **白名单/硬禁止/不可判定**（`control/proposal-import/l4-policy.ts`，纯函数）：L4 域 `docs,tests,readonly-ops,observability`（复用 L3 域枚举/硬禁止集，排除 `scripts,config-ops`）；要求显式 `proposal_kind='ops'`（缺省/未知 `proposal-kind-unrecognized`，`feature` → `proposal-kind-feature` 永不自动）；`priority=P2`、`risk_level=low`、验收块可解析且 criteria 非空；票据已有具名 assignee 或合法 release；冲突/缺字段/索引不可用 fail-closed hold。`evaluateL4Diff` 表驱动检查实际 diff 路径/状态（`docs` 仅新增允许前缀、`tests` 仅新增测试文件、`readonly-ops/observability` 仅新增只读脚本+结果报告；既有 `scripts/**` 修改、`docs/sentinel-logs/**`、契约/AGENTS/规则/闸门/生产 yaml/依赖/删除重命名/弱化测试违反；只读脚本静态规则禁止 fs 写/child_process/net/vm/eval/动态 import/写 API；无 diff/二进制/子模块/不可枚举 hold）。**已接线**：`engine/merge/l4-scope-check.ts` 在合并跑派发前与收割收口 push 前枚举 `base...branch` 完整 diff 并交 `gate.checkMergeDiff`→`evaluateL4Diff`；违规/不可判定写 `proposal.l4.violation.<ticket>`+`ESCALATE`(auto-l4)+自动 `proposal.l4.hold`，阻断合并/推送/后续放行。**冲突 fail-closed**：描述与索引的 `priority/risk_level/domain/proposal_kind` 任一双源均存在且不等即 `provenance-ambiguous`，仅两者皆 P2/low/ops（或单源无冲突）才放行。**L3 字段**：L3 从 L1 triage 显式读取 `proposal_kind`，仅 `ops` 建单并写入索引/pending/描述 `- proposal_kind: ops`；缺失/未知=`proposal-kind-unrecognized`、`feature`=`proposal-kind-feature` 走既有 skip，旧 triage 全 skip 不回填。
- **release 唯一通道**（`<rootDir>/control/proposal-import.release.json`）：请求字段 `schema_version='proposal-import-release-v1'`、`ticket`、`proposal_id`、`assignee`、`actor`、`role∈{lead,producer}`、`reason`、`at`、`expires_at`、`nonce`（≥16 字符）、`content_hash`、`key_id`、`signature`；`content_hash`/`signature` 规范化覆盖全部字段（不含 `signature`，见 `l4-policy.ts` 的 `l4ReleaseContentHash`/`l4ReleaseSigningString`）；复用 `approval-keys.ts` 的 Lead/制作人 HMAC 密钥（缺失/坏密钥 fail-closed 拒启，默认关不读）。拍边界 `beginTick` 安全读文件（regular/non-symlink/owner/mode 禁组其他写/大小有界）→ 验签/角色/AT/过期/TTL≤24h/nonce 重放（`proposal.l4.releaseConsumed.<nonce_hash>`）/票据与提案匹配/非 L3/停闸/非白名单拒绝并 `ESCALATE`（actor=`daemon:auto-l4`）→ 写 consumed+`proposal.l4.release.<ticket>`（含 actor/role/reason/at/assignee/authorization_ref/nonce_hash/content_hash/key_id/`record_signature`，再次 HMAC 绑定防人手直写 kv）→ `PATROL`（`intent=proposal-l4-release;...`）→ 文件原子改名 `.consume`。停闸置位时合法 release 亦拒收。
- **日帽/事务化占帽**（`l4-gate.ts` + `engine/tick/state-diff.ts` + `phases.ts`）：canary/on 有效帽 `min(1, autoImplementDailyCap)`；计数按 `proposalL3.timezone` 本地日 `created_day` 对 `proposal.l4.dispatch.<ticket>` 唯一 ticket（`authorized/dispatched/dispatch-failed` 均计，pending 计入）。前置检查 `evaluate` 只观测不占帽；四闸 hold（泳道/人/断路/每拍/在途）不写授权不占帽；仅在 `decide` 返回 `dispatch` 后、`lanes.acquire`/入队前 `reserve`：复核停闸/帽/无终态 → 写 `authorized` → `PATROL`（`intent=proposal-auto-implement;...;reason=authorized`，actor=`daemon:auto-l4`）；写失败/审计失败 fail-closed 不派发不占帽（审计失败写自动 hold）；相位 3 `executeDispatch` 成功→`markDispatched` 写 `dispatched`、失败→`markFailed` 写 `dispatch-failed`+`ESCALATE`+自动 hold（仍计帽不自动重派）；拍首对账 `authorized`（事实/不可判定→`dispatched` 或 `dispatch-failed`+`ESCALATE`+hold，不自动二次占帽）。
- **执行位显式前置**（`engine/dispatch/l4-dispatch-guard.ts` + `execute.ts` 净零接线）：L4 来源单无合法具名 assignee（票据已有或合法 release 提供）→ fail-closed 拒派，不调用 `resolveDispatchPerson`、不写回平台 assignee；release assignee 仅在内存中用于本次派发。
- **审计/回流/兼容**：`PATROL`/`ESCALATE` actor 固定 `daemon:auto-l4`；不写 `APPROVE`/`approved_*`/`key_id`/签名、不自动 assign/合并/部署/关单/验收；`return`/`need-evidence`/GATE_FAIL 不自动重派（终态记录锁定）；`proposal.l4.*` 前缀在 L3 `countAutoCreatedWithPending`/L2 日帽/索引扫描中不误计；L2 人工单/普通单路径零改。
- **dry-run/监控**：`scripts/ops/proposal-implement.mjs`（只读 dry-run：按索引/模式/时刻/停闸/日帽/release 记录重算 would-dispatch/skip，不验证 HMAC 标 present-unverified）；`scripts/ops/proposal-l4-monitor.mjs`（只读指标：authorized/dispatched/dispatch-failed/stuck-pending、release 来源/授权人/release 后未派发、hold 原因分布、自动实现率双分母、停闸状态，并输出 `alerts`（stuck-pending/dispatch-failed/violations>0/停闸/release未派发）与 `degradationAdvice` 降级建议、`hold` 状态）。均不写任何事实源、不调 LLM、输出不含密钥/宿主绝对路径。
- **测试**：`apps/daemon/test/v2/control/proposal-implement-l4.test.ts`（配置/默认关/白名单硬禁止/diff 策略/release 验签与重放停闸/手写 kv 无效/日帽占帽与失败恢复/引擎集成：A 关 S 联动、A 开放行+日帽、L2/普通单不受影响、无 assignee 不自动选人、feature 不自动、合法 release 放行不写回 assignee、伪造/停闸 release 拒收）。
- **AC 映射**：AC-L4-01a/b/c（默认关零副作用/S hold/放行闸）、02（配置拒启）、03（来源 fail-closed 复用 S）、04/05（白名单/硬禁止/不可判定/diff 纯策略；合并闸接线待后续）、06（不自动 assign/approve；execute 前置）、07（kill/l4.hold/auto.hold/S 联动/回滚 false）、08/09（日帽四闸不耗/decide 后占帽/终态幂等/失败恢复）、10（失败回流不重派）、11（actor 不伪人工/审计字段）、12（回滚）、13（dry-run/监控只读）、15（release 安全）、16（`proposal.l4.*` 零误计）。
- **本次增量已补（原未做①-④）**：①diff 清单接线（`l4-scope-check.ts` + `default-deps.ts` diff 端口 + `gate.checkMergeDiff`，违规写 `proposal.l4.violation.<ticket>`+ESCALATE+hold；合并跑派发前/收割收口 push 前双层阻断）；②L3 写 `proposal_kind`（`l3-auto.ts`/`materialize.ts`/`l3-trigger.ts`/`l3-recovery.ts` 全链路，仅 ops 可建，索引/pending/描述三处落字段）；③`dispatch-failed`/`authorized` 对账（相位 3 失败回填 + 拍首对账，不重复占帽/不超帽）；④自动降级（gate `engageAutoHold` 在越权/审计写失败/状态读异常/重复占帽/日帽越界/`dispatch-failed`/对账不可判定时写 `proposal.l4.hold`（reason/at/actor，不自动清）+ ALERT 日志 + ESCALATE；`proposal-l4-monitor.mjs` 输出 `alerts`/`degradationAdvice`/`hold` 状态；只读监控不自动写、人工指标越线仍需授权路径）。覆盖边界：A 放行位仅读既有 violation；diff 在合并前双层检查；人工合并/部署不自动。

## 修订记录（B1-B6 去留）

| 编号 | 去留 | 处理与落点 |
|---|---|---|
| B1 来源闸/默认关一致 | **采纳** | 拆部件 S（`proposalSourceHold` 独立默认关，仅 L3 来源 fail-closed hold，零写/不占泳道；上线序写死先 S 后 L3 canary）与部件 A（L4 放行，默认关）；重写默认关/停闸/回滚语义（§0、§1.3、§2.1-2.2、§4.1、§5.1、§6.2 AC-L4-01a/b/c、AC-L4-12） |
| B2 人工放行通道 | **采纳** | 唯一通道 `<rootDir>/control/proposal-import.release.json` 一次性 HMAC 签名（Lead/制作人密钥、TTL/nonce/防重放/一次性消费）；停闸/硬禁止/验收无效永远优先、release 不可覆盖；release 仅白名单内解除 S hold 并提供 assignee；新增 §4.3、§4.1 优先级表、AC-L4-15 |
| B3 日帽/四闸 | **采纳** | 占帽后移到 `decide` 返回 dispatch 后、占泳道前，同拍串行事务化；四闸 hold 不写授权不占帽；`authorized/dispatched/dispatch-failed` 终态与恢复；更新 §2.2、§4.2、§5.3、AC-L4-08/09 |
| B4 `proposal_kind` 缺省 | **采纳（方案 a）** | L1 显式 `ops|feature` 列为 L3 canary 前置；缺失/未知=`unrecognized`（非 feature、不自动、历史不回填）；L3/L4 只认显式 `ops`；feature 范围/试点移出本单另立提案；更新 §3、§8.1、§8.2、§9-10 |
| B5 白名单/硬禁止可判定 | **采纳** | §2.3 改为表驱动路径/变更类型规则：`docs` 仅新增非规范文件、`tests` 仅新增、`readonly-ops/observability` 仅新增只读脚本+静态检查、所有既有 `scripts/**` 修改 hold、`docs/sentinel-logs` 历史禁改；diff 清单枚举与不可判定=不自动；AC-L4-04/05 正反例表驱动 |
| B6 来源 hold 语义/自动选人/兼容 | **采纳** | 局部 hold 不占 lane/动作槽/attempt/intentKey、不伪造 decision/不写 seen；`execute.ts` L4 来源显式前置、无合法 assignee 拒派且不触发 `resolveDispatchPerson`；`proposal.l4.*` 与 L3/L2 零误计回归；AC-L4-01b/06/16 |
| S1 pending 信号/未知来源 hold | **采纳** | §2.1 增加 `proposal.auto.pending.<proposal_id>` 正向信号；含 `proposal_id` 但无法判定 L2/L3 → hold（`provenance-unknown`）；AC-L4-03 |
| S2 `proposal.auto.hold` 联动 | **采纳** | §4.1 交叉闸加入 `proposal.auto.hold` 置位时 A 也 hold；§5.2 停止条件、AC-L4-07/09（待拍板点 9） |
| S3 监控口径 | **采纳** | §7.3 分列 `authorized/dispatched/dispatch-failed/stuck-pending`、release 来源与授权人、hold 原因分布、release 后未派发指标；§6.1 监控脚本 |
| S4 术语/口径 | **采纳** | §4.2/§7.2 明确「≥2 周=≥14 自然日」；§7.3 自动实现率双分母（合格 L3 单/全部 L3 单） |
| S5 证据补充 | **采纳** | §1.1 补 2001（暂留→已派发）与 2058（暂留→need-evidence） |
| S6 拍板点补全 | **采纳** | §9 补 release 通道/授权人/密钥来源（第 3 条）、`proposal_kind` 时点（第 10 条）、`proposal.auto.hold` 联动（第 9 条） |

> 一致性声明：本设计不修改程序规则；不降低 L3/L2 与验收/合并/独立 verifier 口径；不新增表/schema/契约/事件词；不在 L3 未启用前放开 L3/L4 自动动作；本文件为设计稿，实施与生产启用均须另立实现/批准单并经独立复验与制作人拍板。
