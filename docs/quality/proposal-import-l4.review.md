# L4 低风险自动实现设计独立复验（proposal-import-l4.review）

> 角色：独立复验 verifier（非 L4 设计作者；只读文档/代码/台账日志 + 只写本文件；未改代码/生产/台账，未 commit/push）。
> 对象：`docs/quality/proposal-import-l4.md` v1（2026-12-25 稿），对照 `proposal-to-implementation-program.md`（L4、入口/出口、开关、红线、节奏）、`proposal-import-l3.md` v3、`proposal-import-l3.impl-delta-review.md` 及现引擎实现。
> 方法：逐条核对 L4 必查项与程序原文/现有代码事实；未运行实现（本单仅设计稿）；文末附只读核验命令。
> 时间盒：20 分钟。

## 0. 判定

**verdict：需修订。** 设计对「新单→自动派发是既有默认行为」的现状判断正确，L4 定位为「来源闸+白名单+治理层」而非新建派发器，与程序 L4 原文/红线一致，方向可批；但存在 **6 项必改**（默认关语义自相矛盾、人工放行通道与停闸优先级未定、日帽授权时机会被四闸 hold 吞掉、`proposal_kind` 时间表自相矛盾、白名单/硬禁止不可判定且存在可绕过路径、接线与 hold 语义落点不足）。改完并补 AC 后可进入实现单。

## 1. 必改项（含文件章节与可执行改法）

### B1（阻断）默认关/来源闸自相矛盾，且「L4 关时 L3 单 hold」缺独立生效部件与迁移方案
- 位置：§0（L12）、§1.3、§4.1（L127「缺省全关时 L4 面不装配，零读取/零日志/零写」）、§5.1（L144）、AC-L4-01（L186）。
- 冲突：一边要求 `L4=false` 时 L3 来源单被来源闸 hold、不自动派发；一边要求默认关时 L4 面不装配、不读文件、零写。识别 L3 来源必须读索引/PATROL/描述，二者不能同时成立；且若来源闸随 L4 开关装配，关 L4 就等于放行 L3 单自动派发（比现状更危险）。
- 事实核对：`flows.ts` L0 主干 `新单→已派发`（无待批）；`decide.ts` 5c 对 L0 新单直接 `passGates`；L3 建单形状 `type=task/新单/level=0`（`l3-auto.ts:456-475`）；12-23/24 日志 1999/2000/2056/2057 立即已派发，2001 与 2058 随后也被派发（2058 后转 need-evidence），证明只是队列延迟而非 hold。`proposalAutoImplement/autoImplementDailyCap/proposal.l4.*` 代码中确不存在（仅程序文档）。
- 改法（最小可施工）：
  1. 拆两个部件并写进 §1/§4/§6：**部件 S（L3 来源 hold 闸）**——不依赖 `proposalAutoImplement`、不依赖 `proposalAutoCreate`，仅凭 L3 来源事实对派发动作 fail-closed hold，无写、仅在 hold 时去重 ESCALATE；**部件 A（L4 自动放行闸）**——仅 `proposalAutoImplement∈{canary,on}` 且 §4.1 交叉闸全满足时装配。默认关语义改为「部件 A 不装配；部件 S 对无 L3 来源单零动作、零写、零日志」。
  2. §4.1/§5.1 明确：`proposalAutoImplement=false`、`proposal.l4.hold`、`proposal.kill`、L3 关停后，已建 L3 单均停在 `新单` 等人工，不静默放行；L2 人工单/普通单保持既有自动派发。
  3. 迁移/上线序写死：现生产 L3 默认关且无 L3 单 → 先实现并默认关部署「部件 S」→ 回归验证 L2 1999 式路径不受影响 → 才允许 L3 canary 开；L4 canary 按程序另行批准。回滚 `proposalAutoImplement=false` 后部件 S 仍在、L3 单仍 hold，不杀在途。
  4. 重写 AC-L4-01：拆为「无 L3 来源时零写零日志、L2/普通单行为不变」「有 L3 来源且 L4 关/停闸时 hold 且无 lane/attempt 消耗」「L4 开时仅白名单+放行通过者派发」。

### B2（阻断）人工放行通道未落地，且 release 可绕停闸/白名单
- 位置：§4.1 表（L125「人工放行未命中白名单/停闸的 L3 单」）、§5.1、§9-6。
- 问题：`proposal.l4.release.<ticket>` 在 `daemon_kv`，但 daemon 是唯一写入者，设计未定义人类如何写入、如何鉴权、如何防伪/防重放；若允许人手改 SQLite 即违反单写者。另「未命中白名单/**停闸**」可被放行，将绕过 `proposal.kill`/`proposal.l4.hold`/`proposalAutoImplement=false`，违反程序 §5（kill 立即停新自动动作）与 §6（关 L4 即停止）红线。
- 改法：
  1. 指定唯一通道（二选一，建议前者）：复用 L2 受控请求面——在 `<rootDir>/control/` 放一次性签名放行请求（沿用 `approval-keys.ts` 的 Lead/制作人 HMAC 密钥，具名 actor+role+reason+at+ticket+assignee，验签失败/过期/重放/非 Lead/制作人拒收），daemon 校验后消费并写 `proposal.l4.release.<ticket>`（含 authorization_ref）与 PATROL 审计；或在平台侧由人类显式 assign（具名 assignee 即视为人工放行，仅对白名单内单有效）。两种入口须写清优先级与审计字段，禁止人手直写 kv。
  2. 优先级表写死（停闸永远优先）：`proposal.kill`/`proposal.l4.hold`/`proposalAutoImplement=false`/硬禁止路径或变更类型/验收无效 → 一律 hold，release 不可覆盖；release 只解除「L3 来源 hold」，是否允许非白名单单由人工明确选择走普通人工派发通道（不计 L4 自动实现指标，仍受既有验收/R7/diff 护栏），且必须留痕。建议 v1 更保守：release 仅对 L4 白名单内单提供 assignee/放行，非白名单单不自动派发，走人工。
  3. 新增 AC：伪造/无签名/非授权人/重放/过期 release 必须拒收；停闸置位时即使有合法 release 也不派发；release 一次性、防重复消费。

### B3（阻断）日帽授权落账时机与既有四闸冲突，会导致 canary 帽被普通 hold 吃掉

- 位置：§2.2「日帽」/§5.3（L155-157「放行记录在产生 dispatch 前落账（pending 计入帽）」）、§4.2、AC-L4-08/09。
- 问题：L4 判定在候选进入 `decide` 前；而既有四闸（泳道/人/断路/每拍/在途，`decide.ts:569`）在 `decide` 内，`state-diff.ts:341` 只在 `dispatch` 动作时占泳道。若在 `decide` 前就写 `proposal.l4.dispatch.<ticket>` 计帽，普通 `HOLD_LANE_BUSY`/`HOLD_PERSON_BUSY`/`HOLD_TICK_LIMIT` 也会消耗当日唯一授权；按 §5.3「授权后未成功派发不再自动二次消耗」该单永久卡住，canary 1/日很可能整日空转。另 §2.2 以「尚无 proposal.l4.dispatch.<ticket> 终态」为幂等，但未定义授权成功、执行失败（验收门/人员解析/launch 失败）的终态与恢复。
- 改法：
  1. 部件 A 判定（来源/资格/白名单/人员/release）可前置于 `decide`；但**帽占位与 `proposal.l4.dispatch.<ticket>` 写入必须后移到 `decide` 返回 `action.type==='dispatch'` 之后、`lanes.acquire`/入队之前**（同拍串行、先写后派发）。四闸 hold 不写授权、不计帽，下一拍重新判定。
  2. 记录状态明确：`authorized`（已占位未执行）/`dispatched`（执行成功）/`dispatch-failed`（执行失败）；`dispatch-failed` 落 ESCALATE、不自动重派（交人工 release/复核），当日帽仍计入（防重试超帽），跨日不自动再放行（同 ticket 已有终态记录）。
  3. L4 闸应覆盖该 L3 来源单的**所有 dispatch 动作**（不只 `新单`），防 `return`/`need-evidence` 后状态回派发就绪被既有引擎自动重派；同时确认 hold 不占泳道、不消耗 intentKey/attempt、不写 seen 键（仿 `HOLD_QUOTA_WAIT`，不入 core 状态机、不造新 DecisionCode）。
  4. 更新 AC-L4-08/09：补「四闸 hold 不消耗帽」「执行失败终态」「return 后不自动重派」「同 tick/跨拍/重启不重复占帽/派发」。

### B4（阻断）`proposal_kind` 缺省=feature fail-closed 与 L3/L4 时间表冲突
- 位置：§8.1（L240「未知/缺省按 feature fail-closed，不得进入 L3 自动建单或 L4 自动实现」）、§8.2（L246-248：L3 Q1、`proposal_kind` Q2-Q3）、§9-9。
- 问题：现行 L1 triage 无 `proposal_kind` 字段（L3 文档明确 L1 目前连 `domain` 都缺，需先补）。若缺省即 feature 且 L3 也拒，则 `proposal_kind` 不先落地，L3 canary 会全量跳过，与 Q1 开 L3 计划矛盾；若只在 L4 拒，则 L3 会为 feature 建单并永远卡在 hold。另 §8.1 把 PNL/INT 新增路线图/用户需求输入写进本设计，超出 L4 范围。
- 改法：
  1. 明确二选一并改时间表：(a) 把 L1 输出显式 `proposal_kind: 'ops'|'feature'` 列为 **L3 canary 前置**（改 L1 评审模板/脚本，另立批准；对历史缺字段 triage 保守 skip 或明确不回填），L3/L4 都只认显式 `ops`；(b) 若 `proposal_kind` 不能先于 L3，则 v1 只在 L4 层执行「未知/缺省不自动实现」，L3 仍按现有 P2-low+domain 白名单建单，并在 §3/§7 写明该过渡口径与退出条件。推荐 (a)，与 fail-closed 一致。
  2. 把 feature 策划范围/新输入/P&L 路线图拆到独立提案或程序修订（本 L4 单只保留「feature 永不进 L4 白名单、重大功能人工/六步/合并部署人工」边界声明），避免越权夹带。
  3. 同步更新 §3 准入门槛、§7.1 入口、§9 待拍板点与「L3 需先补 domain 等前置」清单。

### B5（必须）白名单/硬禁止可判定性不足，且 `scripts/ops/**` 等既有运营脚本可被自动改
- 位置：§2.3（L79-95）、§6.1、AC-L4-04/05。
- 问题：①「普通文档 vs 规则/协议文档」「测试不删除/跳过/弱化」「脚本须可证只读」没有可机器执行的路径/静态规则，实施会退化为人工判断；②`readonly-ops`/`observability` 只按硬禁止清单排除了 `scripts/guards/**`、`scripts/verify/**`、`scripts/ops/precommit-gate.mjs`，但 `scripts/ops/` 下还有提案 dry-run/monitor/auto 等既有生产/观测脚本，L4 自动改动它们风险不低于闸门（可改监控指标/提案入口）；③`docs` 域可能改写 `docs/sentinel-logs/` 历史证据（违反「不改历史」）。
- 改法（写进 §2.3 表格，供实现直接表驱动）：
  1. `docs`：仅允许新增非规范类文件（报告/运行手册/观测记录，给出明确允许前缀/目录）及对本人产物的追加；硬禁止清单扩展为全部规范/规程/设计/质量闸文档前缀（至少 `AGENTS.md`、`docs/01`–`07`、`docs/16`–`20`、`docs/quality/` 下设计/程序/验收/复验文档、模板规则文件），并明确禁止改写/删除 `docs/sentinel-logs/` 既有条目。
  2. `tests`：v1 保守为「仅新增测试文件」；修改/删除既有测试文件、`vitest*.config.*`、`tsconfig*.json`、测试 fixture/辅助脚本 → hold 人工复核（避免「弱化」不可判定）。
  3. `readonly-ops`/`observability`：v1 保守为「仅新增只读脚本与结果报告」；所有既有 `scripts/**`（尤其 `scripts/ops/**`）修改 → hold；新增脚本做静态检查（禁 `node:fs` 写 API/`child_process`/网络写/ledger/kv/公司目录写/平台写调用；引用不清或动态执行 → hold）。
  4. 变更边界 diff 检查：必须能枚举实际变更路径（base→工作分支 diff）；无法枚举、重命名、删除、二进制/子模块、超白名单 → hold + ESCALATE；命中硬禁止 → `violation` 并阻断后续自动推进/合并。
  5. AC-L4-04/05 增加上述正反例表驱动断言（含 `scripts/ops/proposal-auto-monitor.mjs` 修改被拒、`docs/sentinel-logs` 历史改写被拒、无 diff 清单被拒）。

### B6（必须）实现落点/hold 语义/自动选人抑制未落到可施工细节
- 位置：§5.1（L142/L145）、§6.1（L174-175）、AC-L4-06。
- 问题：①「候选入 decide 前调用 L4 face，返回 hold 则不产生 dispatch 候选」未说明如何与引擎 hold 观测/去重/不消耗动作槽衔接，易被实现成伪造 decision 或写 intentKey 导致永不重判；②`execute.ts`（实测 598 行）自动选人 `resolveDispatchPerson` 在派发执行体，L4「要求具名 assignee」只靠前置资格门不足以防绕过（若执行面仍可自动选人，则 L4 来源单可能被自动 assign，违反不自动 assign 红线）；③L4 新增 `proposal.l4.*` kv 键需确认不被 L3 `countAutoCreatedWithPending`/monitor/consumer 误计（现有正则按 `proposal.PROP-*`/`proposal.auto.*` 过滤，当前兼容，但需回归测试锁定）。
- 改法：
  1. 明确 hold 采用「拍内本地 hold」：在 `intake`/`state-diff` 层返回与 `HOLD_QUOTA_WAIT` 同类的本地 hold 观测（无 lane 占用、无 intentKey/attempt 消耗、无 `decisions` 伪造核心动作、仅去重 ESCALATE）；每拍最多一次 L4 来源映射构建（从 ledger 读 `proposal.*` 建 issue→provenance 映射，不逐单扫平台）。
  2. `execute.ts` 侧加 L4 来源显式前置：L4 来源单必须已有平台具名 assignee（或合法 release 指定 assignee），否则 fail-closed 拒派且不触发自动选人；不允许仅靠 `resolveDispatchPerson` 失败兜底。若需改行，按设计承诺等量抽取/拆件保持 <600 行并补单测。
  3. AC 增：hold 不占 lane/动作槽/attempt；L4 来源无 assignee 时 `resolveDispatchPerson` 不被调用/不写回平台；L3 监控/日帽/索引扫描对 `proposal.l4.*` 零误计。

## 2. 核对通过/方向正确项（非阻断，保留）

- **L4 定义与现状**：`flows.ts` L0 主干无待批、`decide` 5c 对 L0 新单直接派发、`execute.ts` 自动选人/验收门，均与设计 §1.1 一致；12-23/24 证据支持「建单后自动 DISPATCH 是既有默认行为」。推荐 (a)+(b)（行为语义+治理层，不新建派发器、不改 core 状态机、不改 L2 路径）符合程序 L4 原文与红线；「L4 到底增加什么」回答清楚。
- **来源/白名单**：L2/L3 描述块可区分（`## 人工确认` vs `## 自动建单（L3）`），L3 索引 `created_by='l3-auto'`、PATROL `auto=l3`、`domain/priority/risk_level` 字段与 L3 代码/文档一致；L4 默认域收紧排除 `scripts/config-ops` 合理；不可判定=不自动、L2 不走 L4 方向正确。
- **门槛/开关/帽/红线**：L3 on ≥4 周、重复 0、事故 0、返工 ≤10%、书面批、演练、独立 workspace 验证与程序 L4/§12 一致；`proposalAutoImplement` 默认 false、canary/on 均 ≤1/日、cap 0..1、>1 拒启、kill/`proposal.l4.hold`/回滚语义与程序 §5/§6/§12 一致；不自动 approve/assign/合并/部署/关单/验收、不自动重派、不降低四要件/R7 人工验收位（`push-gate.ts:98-151`）与 `acceptanceEnforce` 一致。
- **审计/幂等**：`daemon:auto-l4` 不伪人工、复用 `PATROL`/`ESCALATE`/`daemon_kv`、不写审批/签名/approved_*、不新增事件词/schema，方向与 L3 一致；与 L2/L3 共享互斥面、不重写 L2/L3 索引正确。
- **实现清单/预算/测试**：抽查行数 `run.ts 599`、`runtime.ts 596`、`l3-trigger.ts 589`、`validation.ts 584`、`execute.ts 598`、`config.ts 500`、`config-types.ts 456`、`serve-wire.ts 227`、`proposal-l3.ts 105`（括号内为设计引用值）与实测一致；分文件新策略、dry-run/monitor 只读、AC-L4-01..14 覆盖面、独立 verifier/演练要求基本完整。
- **最终形态**：feature 不进 L4 白名单、重大功能人工/六步/合并部署人工、2027 路线与「先来源闸再 L3」窗口合理（除 B4 时间表冲突）。

## 3. 建议项（非阻断）

- S1 来源识别补 `proposal.auto.pending.<proposal_id>`（含 `issue_id`）作为正向信号：L3 建单成功但索引/PATROL 写失败窗口内，票据描述可能被转义/未写全，仅靠描述会误判「疑似」；同时建议「带 proposal 标记但来源未知/矛盾→hold」而非按普通单放行（现状 §2.1 仅对疑似 L3 fail-closed，普通单放行；建议把「含 `proposal_id` 但无法判定 L2/L3」也纳入 hold），避免伪造/写失败单被当普通单自动派发。
- S2 `proposal.auto.hold`（仅停 L3）是否应联动 hold L4：若 L3 因事故/降级被 hold，仍放行 L4 消费旧 L3 单风险不自洽；建议交叉闸写明「`proposal.auto.hold` 置位时 L4 默认也 hold（或至少告警并需人工确认）」，或明确不改的理由并加入待拍板点。
- S3 监控口径：`proposal-implement-monitor` 需分列 `authorized/dispatched/dispatch-failed/stuck-pending`、release 来源与授权人、hold 原因分布；补「release 后未派发」「授权后执行失败」可复算指标；与 L3 monitor 一样只读、去重、`--json` 确定性回放。
- S4 术语对齐：程序 L4 出口「小流量 ≥2 周」与设计「≥14 自然日」一致，可在文中显式括注；「自动实现率」分母建议定义为「当日通过来源/资格/白名单/帽前检查的 L3 单」并同时给「/全部当日 L3 单」，避免口径歧义。
- S5 当前证据可补 2001（12-23 暂留新单→12-24 已派发）与 2058（后交付→need-evidence），进一步证明「新单只是队列暂留、不是 hold」；§1.1 引用的 12-23 日志「1999/2000/2056/2057 随即已派发」与原文一致。
- S6 待拍板点补两项：B2 放行通道选型与授权人/密钥来源；B4 `proposal_kind` 是否先于 L3 落地；另把 S2 列入第 8 条（停闸联动）。

## 4. 只读核验证据（本复验执行）

- 只读检查：`docs/quality/proposal-import-l4.md` 全文、`proposal-to-implementation-program.md` 全文、`proposal-import-l3.md` §0/§1/§3/§4/§5/§6、`proposal-import-l3.impl-delta-review.md`、`proposal-import-l3.impl-review.md` 摘要。
- 代码只读：`packages/core/src/flows.ts`（L0/L1/L2 主干）、`decide.ts` 5a-5f/`passGates`、`state-diff.ts` 候选定序/决定/占泳道（L286/L341）、`intake.ts`、`execute.ts` 验收门/自动选人、`merge/merge-gate.ts`/`push-gate.ts`、`acceptance/index.ts`（CLOSE 验收/独立性）、`control/proposal-import/{l3-auto,materialize,serve-wire,types,validation}.ts`、`assembly/serve/config.ts`、`config-types.ts`、`serveconfig/proposal-l3.ts`、`scripts/ops/proposal-auto-monitor.mjs`。
- 事实核验：`grep` 确认代码中无 `proposalAutoImplement`/`autoImplementDailyCap`/`proposal.l4.*`；行数与设计引用一致；`precommit-gate` 结果见交付报告。
