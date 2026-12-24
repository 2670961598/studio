# L4 部件 A（L4 自动放行闸）实现复验

> 复验对象：`HEAD` = `0aa5a318`（feat(proposal): L4部件A(默认关)—proposalAutoImplement=false|canary|on;白名单/硬禁止/ops-only;HMAC一次性release;日帽事务化;daemon:auto-l4；仅该 commit 范围）。
> 依据：`docs/quality/proposal-import-l4.md` v2 §2/§4/§5/§6/§7/§11、`proposal-import-l4-runbook.md`、L3/L2/S 既有实现与 AC-L4-01..16。
> 角色：独立 verifier（只读、本地测试、只写本文件；不改代码/生产/台账，不 commit/push/部署）。

## 0. 结论

**verdict: 需修订**

默认关零副作用、S/A 协调、白名单/硬禁止纯策略、release 通道、日帽事务化、执行位不自动选人、审计与兼容大部分符合设计；双 typecheck、boundaries、precommit（含密钥扫描）、定向测试全绿。但存在 1 个 fail-closed 元数据冲突漏洞、1 个配置错误口径偏差，以及 builder 自列的 4 项未做导致 AC-L4-05/09 与 canary 准入未闭环。A 可保持默认关（生产 yaml 不改、`proposalAutoImplement=false`）；**在任何 canary/on 启用前必须完成必改项 1-6**。

## 1. 必改项

1. **[fail-closed 漏洞] 描述与索引的 `priority`/`risk_level`/`proposal_kind` 矛盾未被 hold** — `apps/daemon/src/control/proposal-import/l4-policy.ts:151-169`。
   现实现用 `desc.priority ?? idx.priority`、`desc.risk_level ?? idx.riskLevel`、`idx.proposalKind ?? desc.proposalKind`，仅对 `domain`/`proposal_id` 做了双源一致性检查（:146-148,:157-159）；索引 `P1/medium` 与描述 `P2/low` 冲突时仍 `allow:true`，违反 §2.1「相互矛盾→hold」与 §11.2「冲突 fail-closed」。
   复现命令：
   ```bash
   node --input-type=module -e "import('./apps/daemon/src/control/proposal-import/l4-policy.ts').then(m=>{const d=['## 提案','- proposal_id: PROP-20261225-01','- priority: P2','- risk_level: low','- domain: docs','- proposal_kind: ops','','## 自动建单（L3）','- actor: daemon:auto-l3','','<!-- acceptance: {\"criteria\":[{\"id\":\"A1\",\"check\":\"c\",\"evidence\":\"e\"}]} -->'].join('\n'); console.log(JSON.stringify(m.evaluateL4Eligibility({sourceReason:'provenance-l3',issue:{id:'T-1',assignee:'AGENT-1',description:d},index:{priority:'P1',riskLevel:'medium',domain:'docs',proposalKind:'ops',createdBy:'l3-auto'},mode:'canary'})))})"
   # 实得 {"allow":true,...}；期望 hold（provenance-ambiguous）
   ```
   最小修复：`priority/risk/kind` 双源均存在且不等时返回 `provenance-ambiguous`；建议索引与描述取交集/更保守值（P2 仅两者皆 P2 或单源 P2；`ops` 仅显式 `ops`）。

2. **[配置口径/AC-L4-02] `autoImplementDailyCap` 非法值错误不含 `CONFIG_INVALID`** — `apps/daemon/src/assembly/serveconfig/proposal-l4.ts:51-53`。
   `intInRange` 抛 `daemon.yaml：...`，与 §4.1/AC-L4-02 要求 `CONFIG_INVALID` 不一致；定向测试仅 `.toThrow()` 未锁定文案。
   复现命令：
   ```bash
   node --input-type=module -e "import('./apps/daemon/src/assembly/serve/config.ts').then(m=>{try{m.parseDaemonConfig('company: demo\nproposalProgram.autoImplementDailyCap: 2')}catch(e){console.log(e.message)}})"
   # 实得 daemon.yaml：proposalProgram.autoImplementDailyCap 须为 0..1 的整数（实得 2）
   ```
   最小修复：对该键捕获并抛 `CONFIG_INVALID/proposalProgram.autoImplementDailyCap：...`（或改用带前缀的专用校验），补精确正则断言。

3. **[未做①/AC-L4-05、§2.3 两层检查] diff 清单未接入合并/收割/越权检测** — `apps/daemon/src/control/proposal-import/l4-policy.ts:409` 已有 `evaluateL4Diff`，但仅测试调用；生产无调用者，无 `proposal.l4.violation.<ticket>` 写入者（`l4-gate.ts:176` 只读）。
   复现命令：`grep -rn "evaluateL4Diff(" apps/daemon/src scripts | grep -v "l4-policy.ts" | grep -v "\.test\."`（无输出）。
   最小修复：在收割/合并前枚举 `base..branch` 完整 diff（A/M/D/R、二进制/子模块），调 `evaluateL4Diff(domain, entries)`；违规写 `proposal.l4.violation.<ticket>` + `ESCALATE` 并阻断该单自动推进/合并；无法枚举→hold。**阻断 L4 canary，不阻断 A 默认关接线**。

4. **[未做②/前置字段] L3 建单链路未写 `proposal_kind`** — `apps/daemon/src/control/proposal-import/materialize.ts:24-38,95-118`、`l3-auto.ts:375-406` 无 `proposal_kind`；`l4-policy.ts:162-165` 对缺字段一律 `proposal-kind-unrecognized` hold。
   复现命令：`grep -rn "proposal_kind" apps/daemon/src/control/proposal-import/materialize.ts apps/daemon/src/control/proposal-import/l3-auto.ts`（无输出）。
   最小修复：L3 从 L1 triage 显式读取 `proposal_kind`；仅 `ops` 可建单，缺失/feature 走既有 skip/hold；将 `proposal_kind:'ops'` 写入索引/pending 与描述 `- proposal_kind: ops`；历史缺失保持 hold/不回填。**阻断 L4 canary（当前真实 L3 单全部会被 kind-unrecognized hold，canary 零派发），不阻断 A 接线**。

5. **[未做③/AC-L4-09] `dispatch-failed` 与 `authorized` 崩溃对账未接线** — `l4-gate.ts:420` 的 `markFailed` 仅测试调用；`state-diff.ts:382` 入队即 `markDispatched`，`phases.ts:66` 执行失败只 `errors.push`，无回填/对账。
   复现命令：`grep -rn "markFailed" apps/daemon/src | grep -v "\.test\."`（仅接口/实现定义，无调用）。
   最小修复：派发相位在 `executeDispatch` 失败/启动失败/入队后异常时调用 `markFailed(ticket, reason)` 写 `dispatch-failed` + `ESCALATE`；下拍对 `authorized` 记录按平台/台账事实补 `dispatched` 或保持终态 + `ESCALATE`，不自动二次占帽。**阻断 L4 canary（AC-L4-09/失败恢复演练），不阻断 A 默认关接线**。

6. **[未做④/§7.3] 自动降级写 `proposal.l4.hold` 与监控告警联动未实现** — 全仓无生产写入 `proposal.l4.hold`（`l4-gate.ts:218` 仅读；`proposal-l4-monitor.mjs` 仅输出指标）。
   复现命令：`grep -rn "proposal\.l4\.hold" apps/daemon/src scripts | grep -v "\.test\."`（仅读/类型定义/监控展示）。
   最小修复：gate 内提供 `engageAutoHold(reason)` 写 `proposal.l4.hold`（含 reason/at/actor，不自动清）并 `ESCALATE`；在越权、重复、审计写失败、平台/台账读异常、日帽越界、`dispatch-failed` 触发；监控脚本输出 `alerts`（含 stuck-pending/dispatch-failed/violations>0/停闸态）供告警。**阻断 L4 canary 的自动降级准入，不阻断 A 默认关接线**。

## 2. 逐项复验结论

1. **默认关零副作用**：`config-types.ts:405` 缺省 `proposalAutoImplement='false'`；`proposal-l4.ts` 仅裸 `false`/`'false'`/`canary`/`on`，bool `true`/`'true'`/未知值、cap>1/负/非整数、A 开 S 关均拒启；`l4-wire.ts:62-67` 在交叉闸不满足时先返回 `undefined`，不读密钥/台账/文件；默认关 runner/S 开关与 L2/普通单行为未改。通过（必改 2 仅错误文案）。
2. **A 放行/白名单与 S 协同**：`state-diff.ts:286-315` A 开用 S 非副作用 `inspect`，仅 `provenance-l3` 进 A；其余 S 来源仍 hold；A 关走 S `check` 全 hold；未放行仍本地 `L3_SOURCE_HOLD`，不占泳道/attempt、不写 decision/seen、不自动 assign；`return/need-evidence` 回派发就绪仍经本次判定，已有 dispatch 记录/`violation` 记录即 hold/noop；L2/普通单同拍正常派发（集成测试实断）。覆盖新单及 dispatchGateHold；`execute.ts:140` + `l4-dispatch-guard.ts` 对无 assignee L3 拒派且不触发 `resolveDispatchPerson`、不写回平台；合法 release 提供 assignee 时平台 assignee 保持空（集成断言）。**未达点见必改 1（元数据矛盾）**。
3. **release 通道**：`l4-gate.ts:227-287` 拍边界安全读（`readControlSecure` 校验常规文件/非软链/属主/禁组其他写/大小/目录安全）→ 字段/角色/时间/TTL≤24h/nonce≥16/content_hash 规范化/验签/actor-role-key 绑定/过期/未生效 key/重放（consumed nonce set）/停闸/票据与提案匹配/非 L3/白名单/P2/low/ops 校验→写 consumed+`proposal.l4.release.<ticket>`（含 `record_signature` 防手写 kv）→ `PATROL`（actor=`daemon:auto-l4`，含 `authorization_ref`）→ rename `.consume`；失败拒收并 `ESCALATE`（仅原因码/hash，无密钥/原文）。停闸时合法 release 拒收、手写 kv 无签名拒放行、重放拒收均有测试。通过。
4. **日帽占帽**：`l4-gate.ts:104-107,143-213,352,374-411` 有效帽 `min(1,cap)`；`created_day` 按 `proposalL3.timezone` 本地日统计唯一 ticket 的 `authorized/dispatched/dispatch-failed`；`evaluate` 只观测不占帽；`state-diff.ts:338-345` 仅在 `decide` 返回 `dispatch` 后、`lanes.acquire`/入队前 `reserve`：复核停闸/帽/无终态→先写 `authorized`→`PATROL`，写/审计失败删键并 hold 不派发；入队后 `dispatched`；四闸 hold 不调用 `reserve`；跨日旧票仍已有终态 hold；`proposal.l4.*` 不被 L2/L3 日帽/索引扫描误计（regex/前缀过滤）。代码路径通过；**测试缺“四闸 hold 实际不调用 reserve/不写授权”和崩溃恢复用例**（见建议 1、必改 5）。
5. **白名单/硬禁止可判定**：`l4-policy.ts` 表驱动域（`docs,tests,readonly-ops,observability`）、`PROPOSAL_AUTO_HARD_DENIED_DOMAINS` 复用、docs 允许前缀、tests 仅新增测试文件、readonly-ops/observability 仅新增只读脚本+报告；HARD_PATH_RES 覆盖契约/AGENTS/规则/闸门/生产 yaml/依赖/迁移/敏感文件、`scripts/**` 既有修改、`docs/sentinel-logs`、删除/重命名/二进制/子模块/空 diff/超 200 条/越界路径；只读脚本静态规则禁 fs 写/child_process/net/vm/eval/dynamic import/写 API/秘密 env；不可判定 hold。纯策略本身符合；**diff 清单未接生产合并/收割/越权检测（必改 3），对 L4 canary 阻断**。
6. **未做项**：见 §3。
7. **审计/监控/测试/行预算**：事件仅既有 `PATROL`/`ESCALATE`，actor 恒 `daemon:auto-l4`，不写 `APPROVE`/`approved_*`/签名；release PATROL 含 human actor/role/reason/authorization_ref 但不改 Event.actor；监控输出状态分列/停闸/release/hold 原因/双分母，dry-run/monitor 只读且输出无宿主路径。行预算实测：`runtime.ts` 598、`execute.ts` 598、`state-diff.ts` 515、`config.ts` 503、`config-types.ts` 464、`l4-gate.ts` 430、`l4-policy.ts` 437、`l4-wire.ts` 98、`l4-source-hold.ts` 265、`types.ts` 218、ops 脚本 121/168，均 <600。无新增契约/事件词/表/人工审批，无宿主路径，未改生产 yaml，工作树干净；56 例定向测试与 2 例 ops 测试无 skip/only/空断言。通过（监控口径缺口见建议 3）。
8. **越权/红线**：不自动 approve/assign/关单/验收/合并/部署；feature 在 A 侧被 `proposal-kind-feature` hold（缺 kind 也 hold）；无平台写回 assignee；release 不放宽硬禁止/停闸/验收。通过。

## 3. 未做项判定

| 项 | 判定 | 最小修复 |
|---|---|---|
| ① diff 清单接合并/收割 + `proposal.l4.violation.*` | **阻断 L4 canary**；不阻断 A 默认关接线 | 见必改 3；接收割/合并前 diff 枚举→`evaluateL4Diff`→违规记录/阻断/`ESCALATE`，无法枚举 hold |
| ② L3 写 `proposal_kind` 与索引补齐 | **阻断 L4 canary**；不阻断 A 接线 | 见必改 4；L1→L3 透传显式 `ops`，仅 ops 建单，索引/pending/描述三处落字段，缺失/feature skip/hold，历史不回填 |
| ③ 启动失败全量回填 `dispatch-failed` | **阻断 L4 canary**；不阻断 A 默认关接线 | 见必改 5；派发相位失败回调 `markFailed` + `authorized` 对账 |
| ④ 自动降级写 `proposal.l4.hold` + 监控告警联动 | **阻断 L4 canary 的自动降级准入**；不阻断 A 默认关接线 | 见必改 6；硬条件触发写 hold（含原因/时刻，不自动清）+ ESCALATE；monitor 输出 alerts |

结论：4 项均不阻断“A 代码默认关部署/接线”，但均阻断 `proposalAutoImplement=canary/on` 启用；在完成前生产必须保持 `proposalAutoImplement=false`（S 仍 hold 全部 L3 于 `新单`）。

## 4. 建议（非阻断，可后补）

1. 补测试：四闸（lane/person/breaker/tick/inflight）hold 时断言无 `proposal.l4.dispatch.*`、cap 仍可用；索引/描述 priority/risk/kind 冲突；停闸 release 拒收后文件 `.consume` 与无残留；真实 ledger 重启后 `authorized` 对账。
2. `l4-dispatch-guard.ts:25` 依赖 `gate.isL3Source(ticket)`（来自本轮 index/pending 映射）；仅 PATROL/描述正向、无 index/pending 的 L3 单会漏过执行位守卫，建议对 `gate.assigneeFor(ticket)`/来源判定补强或在无 index 时 fail-closed。
3. `proposal-l4-monitor.mjs` 自动实现率是当前聚合双分母，§7.3 要求“当日”双分母；另缺四要件、返工、独立 verifier、成本/自动合并部署等 §7.3 指标项，建议补齐/按日分列并输出 alerts。
4. `proposal-implement.mjs` 停闸优先级把 `l4-off` 放在 `kill` 前，建议与 §4.1（kill 最高）文案对齐；dry-run 无法读平台 assignee，只能以 release 记录判定 `unassigned`，建议在输出/runbook 注明该限制。
5. `runtime.ts`/`execute.ts` 均 598 行紧贴阈值，后续必改 3-6 接线请继续净零或拆件，勿触碰 600；`runtime.ts:316` 双语句同行建议拆分以利审查（需保持行数不增）。
6. `state-diff.ts:295` 仅当 `sourceHold !== undefined` 才走 S/A 判定；当前 serve 配置交叉门保证 A 必有 S，但 engine 程序化注入 `proposalL4Gate` 而缺 `proposalSourceHold` 时会绕过 L4。建议在 state-diff 入口对“有 A 无 S”fail-closed hold。
7. release 消费未接入 `serve-wire` 的 `inFlight` 组合锁（当前靠 tick 串行与同步写保证）；若未来 L4 判定移出 tick 或并发调用，需共享互斥面。

## 5. 独立复跑命令与结果

| 命令（相对仓根，只读） | exit | 结果 |
|---|---|---|
| `node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-implement-l4.test.ts apps/daemon/test/v2/control/proposal-import-source-hold.test.ts apps/daemon/test/v2/control/proposal-source-hold-engine.test.ts apps/daemon/test/v2/control/proposal-import-auto.test.ts apps/daemon/test/v2/control/proposal-import.test.ts` | 0 | 5 files / **56 passed** |
| `node --test scripts/ops/proposal-implement.test.mjs` | 0 | 2 tests / **2 passed**（含 CLI 只读无宿主路径断言） |
| `node_modules/.bin/tsc --noEmit` | 0 | PASS |
| `node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | 0 | PASS |
| `node scripts/guards/boundaries.mjs` | 0 | PASS，扫描 1511 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2：`scan-repo-secrets` ok:true/newHits=0；`v0-doc-check` 6/6 |
| `node --input-type=module -e "import('./apps/daemon/src/control/proposal-import/l4-policy.ts')..."`（必改 1） | 0 | 输出 `allow:true`（复现缺陷） |
| `grep -rn "evaluateL4Diff(" apps/daemon/src scripts \| grep -v "l4-policy.ts" \| grep -v "\.test\."` | 1 | 无输出（复现未接线） |
| `grep -rn "proposal_kind" apps/daemon/src/control/proposal-import/materialize.ts apps/daemon/src/control/proposal-import/l3-auto.ts` | 1 | 无输出（复现 L3 未写 kind） |

## 6. 未跑 / 原因

- 本机无 `bun`（`command -v bun` 无输出），未跑 `bun run test`/`verify:v2` 整链；以双 `tsc`、定向 vitest、ops node:test、boundaries、precommit-gate 等价覆盖。
- 时间盒内未跑全量 v2 测试分片；改动限本 commit 23 文件，已覆盖 A/S/L3/L2 定向集与门禁。
- 本地 Node 版本为 v26.13.1（基线/生产为 Node 24+/25.6.1，未做跨版本复跑）。
- 未做任何生产/平台/台账写入、未部署/重启/commit/push；仓库仅新增本复验文件。
