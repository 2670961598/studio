# L4 A 孤儿重派独立复验（HEAD 36af7d59）

- 复验日期：2026-12-29（独立 verifier，只读+跑测试；未改代码/生产/台账/平台，未 commit/push）
- 范围：`36af7d59` 仅 4 文件（`l4-gate.ts` +39/-7、`proposal-implement-l4-orphan.test.ts` +227、l4/runbook 文档）
- **verdict：需修订**（核心判定/重派/审计/集成均通过测试，但审计写失败路径违反“不删 dispatch 键/保留原授权”硬约束，见必改 1）

## 证据：必查项

### 1. 触发条件与复用边界（`l4-gate.ts`）
- 严格触发：`orphanEligibility`（:164-179）要求 `issue.state==='新单'` ∧ `existing.status==='dispatched'` ∧ 非空字符串 `assignee`/`authorization_ref` ∧ `PROP_ID_RE` 合法 `proposal_id` ∧ 白名单 `domain`（含 `deps.allowedDomains`）∧ `mode∈{canary,on}`；缺一返回 `undefined` 保持 `already-dispatched`。
- 授权复用：`dispatchAllowed`（:466-476）与 `reserve`（:546-578）直接复用记录原 `proposal_id/domain/mode/assignee/authorization_ref`；不读/不消费 release 文件、不调用自动选人、不写平台 assignee（`l4-dispatch-guard` 仅赋内存 `fresh.assignee`；集成测试断言平台 `assignee===undefined`）。
- 覆写与状态：`reserve` 用 `kvSet` 覆写同一键为 `status='authorized'`，保留 `assignee/authorization_ref` 并加 `redispatch:'orphan-redispatch'`（:553-563）；`PATROL` note 带 `redispatch=orphan-redispatch` 与 `authorization_ref`（:569-570）；`markDispatched` 回 `status='dispatched'` 且保留上述字段（:202-212）。
- 日帽：孤儿评估/占位均扣除自身当日计数（`selfToday`，:473-474、:549-552），当日他票仍受帽约束；测试覆盖同票不重复占帽及另一票被 `daily-cap` 拦。
- 负例：已派发/`return`、authorized、dispatch-failed、空/缺 `assignee`、空/缺 `authorization_ref`、坏 `proposal_id`、非白名单 `domain`、非法 `mode` 均保持原 hold（测试 :149-196）；正常首次/重复派发行为不变。
- 集成：orphan 新单 → S `inspect` hold → A `evaluate` allow → state-diff 重派成功、平台变已派发、无 `L3_SOURCE_HOLD`、记录/PATROL 留痕（:198-213）；default off 时 A 不装配、记录字节不变、S 仍 hold 新单（:215-226）。
- 范围：diff 未改 S/L3/L2/普通单代码；既有 S/A/L3 相关 6 套件 64/64 通过。

### 2. LOCAL-2296 当前事实（只读生产台账/平台核验）
- 平台 `LOCAL-2296`：仅 3 条记录（created 新单 → transitioned 已派发 2026-12-28T03:39:29Z → transitioned 新单 2026-12-28T04:32:43Z），无 assignee 字段；当前满足 `state==='新单'`。
- 台账 `proposal.l4.dispatch.LOCAL-2296`：`status='dispatched'`、`proposal_id='PROP-20261227-01'`、`domain='readonly-ops'`、`mode='canary'`、`created_day='2026-12-28'`、`assignee='OPS-1'`、`authorization_ref=8c34476c…`，全部非空/合法。
- `proposal.l4.release.LOCAL-2296` 在、`releaseConsumed.8c34476c…` 在；release `expires_at=2026-12-28T15:39:17Z` 已过期——孤儿路径按设计不重验/不消费 release，直接复用 dispatch 记录原授权。
- `proposal.l4.hold`/`proposal.auto.hold`/`proposal.kill` 均不存在；daemon.yaml 为 `proposalSourceHold=true`、`proposalAutoImplement=canary`；auto-opt 已暂停。
- 部署后预期：下一拍 S `provenance-l3` → A allow（12-29 `todayCount=0`、`selfToday=0`）→ `reserve` 覆写 authorized+`redispatch=orphan-redispatch`+PATROL → 派 OPS-1（新 attempt=2；旧 work attempt=1 已 `interrupted`）→ 平台已派发、记录回 `dispatched`+PATROL `reason=dispatched`；`created_day` 改 12-29，当日帽计 1 票且不重复。
- 部署残留：线上部署态仍为 `c1c40d36`（12-25），须部署并重启后 fix 才生效；2296 旧 release 过期不影响复用，但审计应注明是事故恢复授权而非新放行；重派日帽占用 12-29 一张，若当日恢复 auto-opt 其它 L4 单会 `daily-cap` hold（不破帽）；“重派一次”靠成功→dispatched/失败→dispatch-failed 状态闭环，无持久化重派计数，若平台再次被外部退回新单仍会再触发，需监控确认。

### 3. 测试/门禁实测
- 新增孤儿测试 `proposal-implement-l4-orphan.test.ts`：5/5 通过；关联 L4/S/L3 6 套件：64/64 通过。
- 双 tsc：`tsc --noEmit` exit 0；`tsc --noEmit -p tsconfig.v2.json` exit 0。
- 边界：`node scripts/guards/boundaries.mjs` PASS（1514 文件/1348 范围面，0 违例）。
- precommit：`node scripts/ops/precommit-gate.mjs --with-typecheck --with-boundaries` PASS 4/4（密钥扫描 `ok:true,newHits=0`、V0 文档 6/6、typecheck、boundaries）。
- 行预算：`l4-gate.ts` 590 行（阈值 600，余量仅 10 行）；测试 227 行；文档 378/86 行。
- 未改生产/台账/平台：commit 仅上述 4 文件；复验前工作树干净。

## 必改（阻塞通过）

1. **审计写失败时删除了既有 dispatch 键（`l4-gate.ts:571-575`）**
   - 孤儿重派进入 `reserve` 后，若 `patrol(...)` 失败，仍执行 `kvDelete('proposal.l4.dispatch.<ticket>')`。该键在孤儿场景是**重派前已存在的 dispatched 记录**（携带原 `assignee`/`authorization_ref`），不是本拍新建的占帽键。
   - 后果：违反 §4.2.1 与任务硬约束“不删 dispatch 键”“保留原字段/授权审计可追溯”；原授权凭据被删后，若 release 已过期（2296 当前即已过期），下一拍走正常路径会 `release-invalid`/缺元数据而再次卡死，且丢失事故恢复审计链。当前无测试覆盖此分支。
   - 修法：仅 `orphan === undefined`（首次占帽）时才有权回滚删除；孤儿分支审计失败须保留/恢复原 dispatched 记录（至少不 `kvDelete`，原 `status/assignee/authorization_ref` 仍在），保持 `audit-write-failed` 自动 hold。补一条 `appendEvent` 抛错/失败的负例测试，断言键仍在且原字段保留。

## 残留/建议（非阻塞）

- 无显式“已重派一次”标记/计数（仅靠状态闭环）；建议在记录保留 `redispatch` 同时评估是否需要 `redispatch_at/attempt` 便于审计统计。
- `orphanEligibility` 仅要求记录 `mode∈{canary,on}`，不要求与当前 gate `mode` 一致（可接受，建议文档明确）。
- 负例未显式覆盖：缺 `proposal_id` 字段（仅测坏值）、孤儿遇到他票占满日帽、`appendEvent` 失败；建议补齐。
- `l4-gate.ts` 590/600 行余量偏小，后续改动易触边界门禁。
- 重派后的 PATROL 审计为 `reason=dispatched`（未重复带 `redispatch` 标记）；记录与首条 authorized PATROL 已带标记，追溯可接受，但排障时需看前一条。
