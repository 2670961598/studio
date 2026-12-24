# L4 部件 A 性能修复增量复验（A 侧 must-fix）

> 复验对象：`HEAD = 54696998`（修复 commit；基线 `dd1b3380`）。
> 角色：独立 verifier（只读代码/本地复跑；只写本文件；不改代码/生产/台账，不 commit/push/部署）。
> 对照：`docs/quality/proposal-import-l4.s-perf-review.md` 的 2 项 must-fix。

## 0. 结论

**verdict: 通过**

前次 2 项 must-fix（A 侧 `proposal.%` 宽查 + 每拍 `entryMap` 两次；性能回归测试未锁键族/SQL/排除键）在 HEAD 均已关闭。
A 开启时每拍读 = 1 次三族索引列表 + 1 次 `proposal.l4.dispatch.%` 精确族 + 候选单/闸态定长单键
`kvGet`（release/consumed/violation/hold/kill/auto.hold），无宽查、无 events 全表扫描；S 侧仍固定有界。
具备部署后按序重开 S/L3/A canary 的条件（见 §4 残留风险）。

## 1. must-fix 逐项核验

1. **A 键族收窄 + 每拍一次 entryMap：PASS**
   - `l4-wire.ts:28-38` `listProposalEntries` 仅 `proposal.seen.%` / `proposal.PROP-%` / `proposal.auto.pending.%`，
     无 `proposal.%`、无 `proposal.l4.%` 宽查；`l4-wire.ts:39-50` 新增 `listL4DispatchEntries` 单独精确读
     `proposal.l4.dispatch.%`；`types.ts:169-170` 增可选方法（内部接口，非契约包）。
   - `l4-gate.ts:258-323` 仅消费上述三族 + dispatch 精确族；`proposal.l4.*`/`auto.run.*`/`attempt`/`firstSeen`
     不进入通用列表与 A 映射（`l4-gate.ts:306-307` 仅 `seen.`/`PROP-`；测试断言排除键 `isL3Source=false`）。
   - `l4-gate.ts:421-425` 每拍只 `entryMap(today)` 一次；`l4-gate.ts:519-520` 同拍 `reserve` 复用 `em`，
     仅跨日（`today2 !== today`）按新日期 `entryMap(today2)` 重读；`reconcileAuthorized` 写后同步更新
     `em.dispatchByTicket`（`:237,250`）；release/consumed/violation 改为精确单键 `kvGet`（`:359,441,461,473`）。
   - 不误伤 A 所需键：对照 `l4-gate`/`l4-policy`/`l3-trigger`/`consumer`/`materialize` 实际键族，L2/L3 的
     `proposal.PROP-*`、`proposal.seen.*`、`proposal.auto.pending.*` 均在；`idKey=proposal.PROP-*`。
     `proposal.l4.dispatch.*` 单独族；`release.*`/`releaseConsumed.*`/`violation.*`/`hold` 单键。
2. **性能回归测试真实、可拦回退：PASS**
   - `proposal-implement-l4.test.ts` 新增 2 例：真实台账捕获 SQL，断三族 LIKE、`l4.dispatch.%` 精确族、
     无 `proposal.%`/`proposal.l4.%` 宽查、SQL 数=2、排除键不进映射；假 store 计数断 `listCalls=1`/
     `l4ListCalls=1`、同拍 evaluate+reserve 不重读、下一拍各 1 次。把 `l4-wire` 改回 `proposal.%` 会使
     `listSqls` 长度 0/断言失败（静态核对；S 真实台账测试亦要求三族 LIKE 且禁止宽查）。
   - `proposal-import-source-hold.test.ts` 新增排除键用例；`proposal-source-hold-engine.test.ts` 真实台账
     增 `attempt`/`firstSeen` 噪声键并断言 SQL 三族、无 `events`/PATROL、计时 <500ms。S 原有性能测试
     （`listCalls=1`、`kvGet=0`、3000 无关键 `<500ms`、400 PATROL 事件）全部保留。

## 2. 行为/默认关/范围核验

- S hold、A allow/hold、日帽（`effectiveCap ≤1`）、authorized 对账（dispatched/dispatch-failed）、
  release 一次性消费/重放拒绝、自动 hold、S/L3/L2/普通单：由 110+178 用例覆盖，未见回归。
- 默认关：`l4-wire.ts:77-82` 在构造 store/读密钥前返回 `undefined`（未改），零副作用。
- 范围：`git diff dd1b3380..54696998 --stat` 仅 8 个文件 + 前次 review 文档；未改生产配置、契约包、
  事件词、表/迁移、脚本；`l4-gate.ts` 561 行、`l4-wire.ts` 121 行、相关测试 593/272/255 行均 <600；
  `margin-watch` WARN 为既有 `run.ts`/`runtime.ts` 598、`dsh.ts` 584。
- 文档：`l4.md:195,335`、runbook:25 已同步 A 读取边界/每拍一次 entryMap/测试口径。

## 3. 独立复跑

| 命令 | exit | 结果 |
|---|---|---|
| `node_modules/.bin/vitest run`（9 个 proposal-import/l4/dispatch 测试文件） | 0 | 9 files / 110 tests passed |
| `node_modules/.bin/vitest run apps/daemon/test/assembly/serve-config.test.ts apps/daemon/test/v2/control/` | 0 | 13 files / 178 tests passed |
| `node_modules/.bin/tsc --noEmit` | 0 | PASS |
| `node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | 0 | PASS |
| `node scripts/guards/boundaries.mjs` | 0 | PASS 1513 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（secrets newHits=0；v0-doc-check 6/6） |
| `node scripts/scan-repo-secrets.mjs --json` | 0 | `ok:true`，`newHits=[]` |
| `node scripts/guards/margin-watch.mjs` | 0 | WARN `run.ts`/`runtime.ts` 598、`dsh.ts` 584（既有，非本 commit 新增） |

## 4. 重开条件与残留风险

1. **可重开**：部署默认关回归 L2/普通单 → 开 S（`proposalSourceHold=true`，无 L3 单零写）→ 获准开
   L3 canary/on → 按程序开 A canary；观察 loop-lag/health 与 `daemon_kv` 三族/dispatch 族键数 ≥10 分钟。
   建议重开前记录一次三族键数与 `proposal.l4.dispatch.*` 键数作为生产基线。
2. **残留（非阻断）**：`entryMap` 行数仍随提案/授权单线性增长（不随 events）；A 对每个 L3 待决候选
   有定长 `kvGet`（随候选数线性、非全表）；`hasEscalate`/对账 `lookupDispatchFact` 仍按票查 events
   （索引面，非全表）；跨日 `reserve` 重读分支为静态正确但无专门单测；`scripts/ops/proposal-*-monitor.mjs`/
   `proposal-implement.mjs` 仍有 `proposal.%` 宽查（独立运维脚本，不在 daemon 每拍热路径，量大时自身慢）。
3. 历史无索引/无 pending/无描述 L3 单按前次 review/runbook 一次性人工核验，不自动补派。
