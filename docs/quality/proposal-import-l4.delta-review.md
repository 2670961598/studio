# L4 低风险自动实现设计 v2 独立 Delta 复验（proposal-import-l4.delta-review）

> 角色：独立复验 verifier（非设计作者；只读文档/代码/台账 + 只写本文件；未改代码/生产/台账，未 commit/push）。
> 对象：`docs/quality/proposal-import-l4.md` v2（2026-12-25 修订版），驳 `docs/quality/proposal-import-l4.review.md` B1-B6（兼核 S1-S6）与 `proposal-to-implementation-program.md`、`proposal-import-l3.md` v3 及现引擎实现。
> 方法：逐条核对 v2 修订落点、程序 L4 原文/红线、L3 现存实现与代码只读事实；未运行实现（设计稿复验），门禁结果见 §4。
> 时间盒：15 分钟。

## 0. 判定

**verdict：通过。** review 的 B1-B6 均已在 v2 采纳并落到可施工条款/AC；未发现新阻断。S1-S6 亦已处理。留 2 条非阻断备注（§3），不影响进入实现单。

## 1. B1-B6 关闭证据

| 项 | 关闭结论 | v2 证据 |
|---|---|---|
| B1 默认关/来源闸自相矛盾 | 已关闭 | §0/§1.3/§4.1 拆部件 S（`proposalSourceHold` 独立开关默认关、不装配零读取）与 A（`proposalAutoImplement=false` 不装配）；`proposalSourceHold=true` 时仅 L3 来源 hold（`hold:provenance-l3/suspect/unknown`），无 L3 来源零写零日志；L4 关时 L3 单仍由 S hold 不静默放行；上线序写死（S 默认关部署→L2 回归→开 S→L3 canary/on≥4 周→L4 canary）；AC-L4-01a/b/c 与 AC-L4-12 重写可测（零 IO/零写/无 lane/attempt/seen/不伪造 decision）。 |
| B2 人工放行通道与停闸优先 | 已关闭 | §4.3 唯一通道 `<rootDir>/control/proposal-import.release.json`：一次性 HMAC 签名（`approval-keys.ts` Lead/制作人密钥体系，实测 `APPROVER_ROLES={lead,producer}`、`verifyHmac`、`control/channel` 消费 `.consume`），字段/`expires_at`/`nonce`/`content_hash`/防重放 `proposal.l4.releaseConsumed.<nonce_hash>`；daemon 校验后写 `proposal.l4.release.<ticket>`+`PATROL`，禁人手直写 kv；§4.1 停闸优先级表（kill/l4.hold/false/auto.hold/硬禁止/验收无效永远优先，release 不可覆盖）；release 仅白名单内解除 S hold；AC-L4-15 覆盖伪造/无签/非授权/缺字段/重放/过期/非 L3/停闸置位。 |
| B3 日帽时机与四闸冲突 | 已关闭 | §4.2/§5.3 占帽后移到 `decide` 返回 `action.type==='dispatch'` 后、`lanes.acquire`/入队前（实测 `state-diff.ts:341` 决策即占泳道），同拍串行先写后派发；四闸 hold（泳道/人/断路/每拍/在途）不写授权不占帽；状态 `authorized/dispatched/dispatch-failed` 齐备，失败/崩溃/跨日终态与对账定义清楚；AC-L4-08/09 覆盖。 |
| B4 `proposal_kind` 缺省冲突 | 已关闭 | §8.1 方案 (a)：L1 显式 `proposal_kind: 'ops'|'feature'` 为 L3 canary 前置（另立 L1 批准），缺失/未知=`unrecognized` 非 feature、L3/L4 只认显式 `ops`、历史不回填；feature 范围/试点/路线图拆出本单；§3 门槛表与 §9-10 同步。 |
| B5 白名单/硬禁止可判定 | 已关闭 | §2.3 改为表驱动：`docs` 仅新增非规范文件+明确禁止前缀与 `sentinel-logs` 历史禁改；`tests`/`readonly-ops`/`observability` v1 仅新增；全部既有 `scripts/**` 修改 hold（含 `scripts/ops/proposal-auto-monitor.mjs`）；新增只读脚本静态规则（禁写 API/子进程/网络/动态加载）；base→分支完整 diff 清单判定，不可枚举/`D`/`R`/二进制/子模块→hold；AC-L4-04/05 表驱动正反例。 |
| B6 hold 语义/自动选人/兼容 | 已关闭 | §5.1 拍内本地 hold（不占泳道/动作槽/`intentKey`/attempt、不伪造 decision/不写 `proposal.seen.*`、仅去重 ESCALATE）；`execute.ts` 显式前置：L4 来源无合法具名 assignee fail-closed 且不调用 `resolveDispatchPerson`（实测 `execute.ts:140` 现存自动选人为默认路径），不写回平台；`proposal.l4.*` 零误计（实测 `materialize.ts` `countAutoCreatedWithPending` 仅认 `proposal.PROP-*`/pending，`proposal-auto-monitor.mjs` 正则仅 `proposal.PROP-*`/`proposal.auto.pending.*`，当前不误计，仍需回归锁定 AC-L4-16）。 |

## 2. 回归与一致性核对

- 程序 L4 原文/红线/节奏：v2 仅作白名单+治理层，不新建派发器、不自动合并/部署/approve/assign/关单/验收、不改契约/schema/事件词，≥1 日帽/≤1 与 L3 `on` ≥4 周、canary ≥14 日（≥2 周）、制作人书面批准均与 `proposal-to-implementation-program.md` §L4/§5/§6/§7/§8/§12 一致。
- 现状事实复核成立：`flows.ts` L0 主干无待批、`decide.ts` L0 新单走 5c 过四闸、`l3-auto.ts` 建单形状 `type:task/initialState:新单/level:0`、`execute.ts:124-140` 验收门+自动选人；代码中确无 `proposalAutoImplement`/`autoImplementDailyCap`/`proposal.l4.*`（仅 L3 既有 `proposalAutoCreate`/`proposal.auto.*`），L3 现生产默认关（12-24 日志 `proposalAutoCreate=false`）。
- L3 调用面/事实一致：L3 域默认 allowlist 含 `docs,tests,readonly-ops,scripts,config-ops,observability` 与硬禁止域清单和 §2.2/§2.3 一致（L4 取其子集）；`proposal.auto.pending.<pid>` 确含 `issue_id`（`l3-trigger.ts`）可作 S 正向信号；`l3-auto.ts` 描述含 `## 自动建单（L3）`/`- domain`/`- risk_level`，L2 `## 人工确认` 分支隔离成立；`run.ts:528` 触发点、`serve-wire.ts` `inFlight` 互斥面与引用一致；`acceptance/index.ts:69-116,241-268`、`push-gate.ts:98-151` 未降低。
- 实现范围/门槛自洽：§6 文件行预算与实测一致（`run.ts 599`、`execute.ts 598`、`state-diff.ts 475`、`intake.ts 379`、`config.ts 500`、`config-types.ts 456`、`validation.ts 584`、`types.ts 199`），不净增超 600 行件；§9 待拍板点完整（release 通道/密钥来源、`proposal_kind` 前置、S 联动、白名单/帽/回滚）。
- 未发现越权：本 v2 不改代码/生产配置，未新增表/schema/契约/事件词；`docs/quality/proposal-import-l4.md` 内无宿主绝对路径/IP/密钥字面量。

## 3. 非阻断备注（供实现单/后续修订留意）

1. §8.1 要求「L3 一律 skip 非显式 `ops` 的 `proposal-kind-unrecognized`」，但现 L3 实现不含 `proposal_kind` 校验（仅 `domain`）；该差异已作为 L1/L3 另立变更与 L3 canary 前置写进 §3/§8.1/§9-10，实现单须显式覆盖相应 L1/L3 改动与测试，避免 L3 先开时漏校验。
2. §4.3 对「非白名单 L3 单的 release 请求」只写「不自动派发、走普通人工通道」，未明确该请求是拒收还是受理留痕后不派发；建议实现单统一为「验签通过但不在白名单→拒收并 ESCALATE（或记账 skip）」并写入 AC-L4-15 断言，语义更无歧义。

## 4. 只读核验与门禁

- 只读核对：`docs/quality/proposal-import-l4.md`（v2 全文）、`proposal-import-l4.review.md`、`proposal-to-implementation-program.md`（§L4/§5/§6/§7/§8/§12）、`proposal-import-l3.md`、`proposal-import-l3.impl-delta-review.md`；代码事实：`packages/core/src/{flows,decide}.ts`、`apps/daemon/src/engine/{dispatch/execute,acceptance/index,merge/push-gate,tick/state-diff,work/intake}.ts`、`apps/daemon/src/control/proposal-import/{types,validation,approval-keys,l3-auto,l3-trigger,materialize,consumer,serve-wire}.ts`、`apps/daemon/src/control/channel/{protocol,paths}.ts`、`apps/daemon/src/assembly/serve/{config,config-types,run}.ts`、`scripts/ops/proposal-auto-monitor.mjs`。
- 门禁执行（本复验后重跑）：`node scripts/ops/precommit-gate.mjs` → **PASS 2/2**（`scan-repo-secrets` ok/newHits=0、`v0-doc-check` 6/6），exit 0；未跑可选 `--with-typecheck --with-boundaries`（未改代码）。
- 未改代码/生产/台账，未 commit/push；本文件为唯一新增/写入文件。
