# L4 部件 S 性能修复独立复验

> 复验对象：`HEAD = dd1b3380`（含修复 commit `df6e5d20`；核验范围 `df6e5d20` 及当前 HEAD 文档）。
> 角色：独立 verifier（只读、本地测试；只写本文件；不改代码/生产/台账，不 commit/push/部署）。

## 0. 结论

**verdict: 需修订**

S 自身的 PATROL 全表扫描已消除，S 行为与文档基本符合修复目标；但 **A 侧 `l4-wire.ts` 仍保留 `proposal.%` 宽查询**，而事故时 A canary 与 S/L3 同开，故当前不足以直接重开 **S/L3/A 三开关 canary**。S/L3 可先开；A 重开前须收窄该查询并补回归断言。另：性能测试未锁定索引族 SQL/返回键上限，现有测试对 `proposal.%` 回退无拦截力。

## 1. 剩余 must-fix

1. **A 侧仍有每拍宽查（阻断三开关 canary）**：`apps/daemon/src/control/proposal-import/l4-wire.ts:28-35` 的 `listProposalEntries` 仍执行 `SELECT key, value FROM daemon_kv WHERE key LIKE 'proposal.%'`，且 `l4-gate.ts:418,423` 在 A 开启时每拍调用 `entryMap()` 两次（正常路径 `em0` + `em`）。事故时 18:25 三开关均开，重开 A canary 会重新进入该路径，读取全部 `proposal.auto.run.*`/`attempt`/`firstSeen`/`l4.*` 累积键。修法：按 A 实际所需显式列出键族（`proposal.seen.%`/`proposal.PROP-%`/`proposal.auto.pending.%`，以及 A 自身 `proposal.l4.dispatch.%`/`proposal.l4.release.%`/`proposal.l4.releaseConsumed.%`/`proposal.l4.violation.%`）；若暂不收窄，则明确保持 A off，仅重开 S/L3。
2. **性能回归测试未锁“读取键上限/SQL 键族”**：`proposal-import-source-hold.test.ts:196-235` 只断言 `listCalls=1`、`kvGet=0`、3000 无关键耗时 <500ms；`proposal-source-hold-engine.test.ts:226-244` 只断言 `prepare` 1 次、无 `events`/`PATROL` SQL、计时 <500ms。两者均未断言 SQL 含三条限定族、未断言返回行不含 `proposal.l4.*`/`proposal.auto.run.*`，故把 `serve-wire.ts:64` 改回 `WHERE key LIKE 'proposal.%'` 测试仍会通过。补断言：捕获 SQL 校验三族条件/无宽 `proposal.%`，并在真实台账测试断言返回/处理键数有界或非索引键被排除。

## 2. 逐项核验

### 2.1 根因与读取量

- `l4-source-hold.ts`：`listPatrolL3Issues` 依赖与调用已删除；仅读 `listProposalEntries()` 返回的 `proposal.seen.*`/`proposal.PROP-*`/`proposal.auto.pending.*` 及票据描述；不再碰 `events`/PATROL。**PASS**。
- `serve-wire.ts`：`listPatrolL3Issues` 的 `SELECT DISTINCT issue FROM events ... event='PATROL' ...` 已删除；`serve-wire.ts:63-65` 的 store 查询已收窄为 `proposal.seen.% OR proposal.PROP-% OR proposal.auto.pending.%`。**PASS（S/L2/L3 所用 store）**。
- 键族不误伤：L2 日帽只读 `proposal.PROP-*`（`consumer.ts:85-86`）；L3 pending/日帽只读 `proposal.auto.pending.*`/`proposal.PROP-*`（`l3-trigger.ts:331`、`materialize.ts:192-193,210-213`）；S 读上述三族；`proposal.import.lastSeenId`、`proposal.auto.run.*`、`proposal.auto.attempt.*`、`proposal.auto.firstSeen.*` 全部走 `kvGet`，不在列表依赖内。**PASS**。
- A 偏移：A 使用独立的 `l4-wire.ts` store（非 `serve-wire.ts`），其宽查询未消除；见 must-fix 1。
- 每拍读取量：S 每拍 1 次 `listProposalEntries` 查询 + 0 次 `kvGet`（除首次 hold 时 `hasEscalate` 事件查询）；实际 SQL 只返回三族，行数随提案数增长、不随 events 增长。**PASS（S）**，但测试未锁键上限（must-fix 2）。

### 2.2 行为变化

- 移除 PATROL 兜底仅影响「无索引、无 pending、且无 `## 自动建单（L3）` 描述」的历史/异常单；仍有 L3 描述则降为 `provenance-suspect` 继续 hold，仍有 `- proposal_id:` 则按 `provenance-unknown` hold。文档已明确历史单需人工/一次性核验，未隐瞒行为变化。**PASS**。
- 新 L3 单恒有描述与索引：`l3-auto.ts:418` 自动描述固定含 `## 自动建单（L3）`；`l3-trigger.ts:515-554` 写 pending/双索引（`proposal.seen.*`/`proposal.PROP-*`），失败窗口仍留 pending 或描述供 S hold；L3 单测断言描述含该标题及索引 `created_by='l3-auto'`（`proposal-import-auto.test.ts:159-160,214-240`）。**PASS**。
- 描述-only 仍 suspect hold；L2 人工单/普通单不 hold；无 L3 来源零事件零日志。**PASS**（单测覆盖）。
- 默认关零副作用：`serve-wire.ts:244` 在构造 store 前返回 `undefined`；默认关单测断言 0 读取/0 写。**PASS**。
- hold 语义：`state-diff.ts:285-310` 在 `decideWorkCandidate` 后、配额/acquire/队列前 `continue`（不占泳道/动作槽/attempt、不写 decision 事件）；引擎测试断言 L3 无 `DISPATCH`、无 `work_record`、无 `proposal.seen.*`、票态仍 `新单`，L2/普通单同拍正常派发；`kill`/`auto.hold`/`l4.hold` 置位仍 hold 且不清开关。**PASS**。

### 2.3 文档与行预算

- `docs/quality/proposal-import-l4.md` 与 `proposal-import-l4-runbook.md` 已同步 PATROL 移除、三族查询、历史 PATROL-only 兜底与性能回归说明。**PASS**（但 A 侧宽查询未在文档中说明，随 must-fix 1 一并处理）。
- 本次 commit 文件行数：`l4-source-hold.ts` 254、`serve-wire.ts` 261、两个测试 249/247、`l4.md` 371、runbook 77，均 <600。`margin-watch` 默认 exit 0，但 WARN `run.ts` 598、`runtime.ts` 598、`dsh.ts` 584；`--strict` 因此 exit 1，均为既有 WARN、非本 commit 新增。

## 3. 独立复跑

| 命令 | exit | 结果 |
|---|---|---|
| `node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-import-source-hold.test.ts apps/daemon/test/v2/control/proposal-source-hold-engine.test.ts apps/daemon/test/v2/control/proposal-implement-l4.test.ts apps/daemon/test/v2/control/proposal-implement-l4-fix.test.ts apps/daemon/test/v2/control/proposal-import-auto.test.ts apps/daemon/test/v2/control/proposal-import-auto-wiring.test.ts apps/daemon/test/v2/control/proposal-import.test.ts apps/daemon/test/v2/control/proposal-import-wiring.test.ts apps/daemon/test/v2/engine/dispatch-selection.test.ts` | 0 | 9 files / 107 tests passed |
| `node_modules/.bin/vitest run apps/daemon/test/assembly/serve-config.test.ts apps/daemon/test/v2/control/` | 0 | 13 files / 175 tests passed |
| `node_modules/.bin/tsc --noEmit` | 0 | PASS |
| `node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | 0 | PASS |
| `node scripts/guards/boundaries.mjs` | 0 | PASS 1513 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（secrets newHits=0；v0-doc-check 6/6） |
| `node scripts/scan-repo-secrets.mjs --json` | 0 | `ok:true`，`newHits=[]` |
| `node scripts/guards/margin-watch.mjs` | 0 | WARN `run.ts`/`runtime.ts`/`dsh.ts`（既有；`--strict` exit 1） |

## 4. 重开建议与残留风险

1. 先以 S+L3（A 保持 off）重开 canary，观察 loop-lag/health ≥10 分钟；A 须先完成 must-fix 1/2 或明确继续 off。
2. 历史无索引/无 pending/无描述 L3 单不再每拍 hold：若生产存在此类存量，按 runbook 人工/一次性只读脚本核验；不自动补派。
3. 三族查询行数仍随提案数线性增长；建议在重新开启前记录一次 `daemon_kv` 中三族键数/查询计划，作为生产基线。
4. `hasEscalate` 首次 hold 仍按 ticket 查一次 `events`（按票索引，非全表）；held 单多时建议纳入观测，确认查询计划命中索引。
