# L4 部件 S/A（L3 来源 hold 闸 + 自动放行闸）运行/启用/放行/回滚说明（默认关）

> 依据：`docs/quality/proposal-import-l4.md` v2 §1.3/§2/§4/§5/§11、AC-L4-01..16。
> 本文件只给操作口径；**不修改生产 yaml/台账/平台，不 commit/push/部署/重启**。生产启用变更须另立批准单；
> 所有命令/示例不含宿主绝对路径、密钥或真实凭证。

## 1. 配置与默认关验证

- 配置键：`proposalSourceHold`（裸布尔，缺省 false）；`proposalAutoImplement`（`false|canary|on`，缺省 `false`）；`proposalProgram.autoImplementDailyCap`（0..1 整数，缺省 1）。部件 S 缺省不装配（不读 daemon_kv/描述、不写、不打日志）；部件 A 缺省不装配（不读密钥/台账/控制面文件、不写、不打日志）。
- 独立于 `proposalProgram.enabled` / `proposalProgram.l2` / `proposal.import.enabled` / `proposalAutoCreate`；不新增 `proposalProgram.killSwitch`。
- 非法值：`proposalSourceHold` 非裸 bool → `CONFIG_INVALID/proposalSourceHold`；`proposalAutoImplement` bool `true`/`'true'`/未知值 → `CONFIG_INVALID/proposalAutoImplement`；`autoImplementDailyCap` >1/负/非整数 → `CONFIG_INVALID/proposalProgram.autoImplementDailyCap`；`proposalAutoImplement!=false` 且 `proposalSourceHold!=true` → `CONFIG_INVALID/proposalAutoImplement` 拒启（不静默降级）。
- 本地只读验证：
  - `parseDaemonConfig` 对缺省/`false` 返回 `proposalSourceHold=false`，对 `true` 返回 `true`；坏值抛 `CONFIG_INVALID`。
  - 定向测试：`node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-implement-l4.test.ts apps/daemon/test/v2/control/proposal-import-source-hold.test.ts apps/daemon/test/v2/control/proposal-source-hold-engine.test.ts`
  - 断言 S/A 默认关 wire 返回 `undefined` 且零读取；A 关时 S 仍 hold L3；L2/普通单与现状一致。

## 2. 来源识别与 hold 语义（只读判定 + 本地 hold）

- 正向 L3 信号：`proposal.<PROP>`/`proposal.seen.<64hex>` 索引 `created_by='l3-auto'` 或 `actor='daemon:auto-l3'`；
  `proposal.auto.pending.<PROP>` 指向 `issue_id` → `provenance-l3`。**不读取 events/PATROL**（避免每拍全表扫描；L3 新单恒有双索引与描述）。
- 描述信号：`## 自动建单（L3）` 无正向索引/pending = `provenance-suspect`（fail-closed）；
  人工确认块与 L3 信号/索引矛盾 = `provenance-ambiguous`；含 `- proposal_id:`/坏索引/未知索引 = `provenance-unknown`。
- L2 人工单（`## 人工确认` 或有效 L2 索引）与无提案标记普通单：**不 hold**，路径与行为不变。
- 索引读失败：仅已确认/疑似 L3 与 proposal_id 未知来源 hold；不误 hold L2/普通单。
- 性能/历史：S 每拍仅 1 次有界 daemon_kv 索引读（`proposal.seen.%`/`proposal.PROP-%`/`proposal.auto.pending.%`），0 次 events 查询，无 PATROL 快照/缓存。A 读取边界：每拍 1 次三族索引列表（`entryMap` 只建一次）+1 次 `proposal.l4.dispatch.%` 精确族（A 自身日帽/对账）+候选单/闸态精确单键（release/consumed/violation/hold）；`proposal.l4.*`/`auto.run.*`/`attempt`/`firstSeen` 不进通用列表，不用 `proposal.%`/`proposal.l4.%` 宽查，0 次 events 全表扫描；每拍读取量有界，随提案/授权单增长但不随 events 增长。历史无索引 L3 单（早于本修复建单）不在每拍 hold 面，需人工或一次性只读脚本按 PATROL note 核验后另行处置。
- 命中后：本地决策 `L3_SOURCE_HOLD`；不占泳道、不占动作槽、不耗 attempt、不写 DISPATCH/decision 事件、不写
  `proposal.seen.*`、不自动 assign；已派发/在途 L3 单不回收、不改态。`proposal.kill`/`proposal.auto.hold`/`proposal.l4.hold`
  置位时 S 仍 hold（不放行），且 S 不自动清任何开关；后续部件 A/release 另单实现。
- 审计/观测：仅 hold 时按 `ticket+reason` 去重写一条 `ESCALATE`（actor=`daemon:auto-l4`）；serve 日志按签名去重输出
  `[serve] tick#N hold：<ticket> code=L3_SOURCE_HOLD reason=<reason>`，同因持续不刷屏；无 L3 单时零写/零日志。

## 3. 启用序（写死，不自动升级）

1. 部署含 S 代码的版本，保持 `proposalSourceHold=false`（缺省）；验证 L2 人工单/普通单回归（1999 式路径）与现状一致。
2. 回归通过后，另批改生产 yaml：备份 → 增 `proposalSourceHold: true` → 本地 `parseDaemonConfig` 校验 → 授权窗口重启。
3. 开 S 且无 L3 单期间：零写/零 hold 日志；确认 health/心跳正常。
4. 满足 L3 全部前置（L1 显式 `domain` 等）并获制作人批准后，才允许 L3 canary/on；L4（部件 A）在 L3 on 稳定 ≥4 周后另批。
5. 回滚到 L3：保留 `proposalSourceHold=true`（已建未派发 L3 单仍停在 `新单`），关闭 L4 另按 §4.1；不杀在途、不删索引/事件。

## 4. 热停/降级与回滚

- S 本身无独立热停键（它只 hold）；`proposal.kill` / `proposal.auto.hold` / `proposal.l4.hold` 置位时 S 仍 hold（不放行、不自动清）。
- 关闭 S 需改配置 `proposalSourceHold=false`（备份→校验→授权窗口重启）；关闭后恢复默认关零行为（L3 单不再被 S 拦，故生产应在无 L3 自动单或 L3 已关时执行）。
- 不删除 `proposal.*` 索引/事件；不杀在途；不自动清 kill/hold；不自动改平台单状态。

## 4A. 部件 A 启用/放行/停闸/回滚（L3 on 稳定 ≥4 周并获制作人书面批准后另批）

1. 前置：`proposalSourceHold=true` 已生效且 S 零异常；`proposalAutoCreate∈{canary,on}`；`proposalProgram.enabled/l2`、`proposal.import.enabled` 全开；审批密钥路径已按 L2 配好且权限合规；L3 单索引带显式 `proposal_kind=ops`。
2. 配置：备份 → 加 `proposalAutoImplement: canary`（或 `on`）与 `proposalProgram.autoImplementDailyCap: 1`（0=禁用）→ 本地 `parseDaemonConfig` 校验 → 授权窗口重启。缺省/关闭不动 yaml 即零装配。
3. 放行：白名单低风险（域 `docs|tests|readonly-ops|observability`、P2、low、`ops`、验收块有效）且票据已有具名 assignee 的 L3 单经既有 decide 四闸后自动占帽派发（≤1/日）。无 assignee 则 hold 等人工。
4. release（唯一人工放行通道）：由 Lead/制作人用受控审批 HMAC 密钥对规范化请求签名，原子写 `<rootDir>/control/proposal-import.release.json`（0600、非符号链接、属主=daemon 运行用户）。请求字段：`schema_version='proposal-import-release-v1'`、`ticket`、`proposal_id`、`assignee`、`actor`、`role∈{lead,producer}`、`reason`、`at`、`expires_at`（TTL≤24h）、`nonce`（≥16 字符唯一随机串）、`content_hash`、`key_id`、`signature`。签名串/内容 hash 见 `apps/daemon/src/control/proposal-import/l4-policy.ts`（`l4ReleaseSigningString`/`l4ReleaseContentHash`）；**禁止手写 daemon_kv/SQLite/平台字段**（手写无合法 `record_signature` 不产生放行）。消费后写 `proposal.l4.release.<ticket>` + `releaseConsumed.<nonce_hash>` + PATROL，文件改名 `.consume`；重放/伪造/过期/非授权/非 L3/不匹配/停闸/非白名单全部拒收 ESCALATE。
5. 热停/回滚：`proposal.l4.hold`（任意非空非 `false`）= 仅停 A 新放行（含 release）；`proposal.auto.hold` = 停 L3 并联动停 A；`proposal.kill` = 全停新入口与 A；未知态 fail-closed；`proposalAutoImplement=false`（需配置备份/校验/授权窗口重启）= A 不装配，**S 仍 hold L3 在 `新单`**；已派发/在途不杀、不删索引/事件、不自动清开关。
6. 失败/回流：`return`/`need-evidence`/GATE_FAIL 不自动重派；**唯一例外是 boot-orphan 受控重派**——仅当 `proposal.l4.dispatch.<ticket>` 为 `dispatched`、平台票据被 boot-orphan 退回 `新单` 且记录含具名 `assignee`/`authorization_ref` 与合法 `proposal_id`/`domain`/`mode` 时，A 复用原授权重派一次（不重放 release、不自动选人、不写平台 assignee；记录与 `PATROL` 标 `redispatch=orphan-redispatch`，日帽不额外计票），其余重复派发仍 hold `already-dispatched`；相位 3 派发成功回填 `dispatched`、失败回填 `dispatch-failed`+`ESCALATE`+自动 `proposal.l4.hold`；`authorized` 后崩溃/未派发由下一拍拍首按台账/平台事实对账为 `dispatched` 或 `dispatch-failed`（不可判定 fail-closed），仍计帽、不自动二次占帽/不跨日补派；自动降级写 `proposal.l4.hold`（reason/at/actor，不自动清）覆盖越权/审计写失败/重复/状态读异常/`dispatch-failed`/对账不可判定，监控只读输出 `alerts`/`degradationAdvice`/`hold` 状态。
7. 只读 dry-run / 监控（不写任何事实源、无宿主路径/密钥）：
   - `node scripts/ops/proposal-implement.mjs --ledger <sqlite> --company <slug> --now <ISO> --mode canary --json`
   - `node scripts/ops/proposal-l4-monitor.mjs --ledger <sqlite> --company <slug> --now <ISO> --json`
   - `proposal.l4.*` 不被 L3 索引/日帽扫描误计；真实只读回放当前生产无 L3 单时应输出零自动动作。

## 4B. Lead/制作人 release 代签命令（定时自动优化放行用）

- 固化入口：`scripts/ops/proposal-release.mjs`（替代 12-25 一次性 helper；逻辑复用 `apps/daemon/src/control/proposal-import/l4-policy.ts` 的 `l4ReleaseContentHash`/`l4ReleaseSigningString`/`parseL4ReleaseRequest`/`verifyL4ReleaseRequest`）。
- 用法：
  `node scripts/ops/proposal-release.mjs --root <rootDir> --ticket <LOCAL-...> --proposal <PROP-...> --assignee <具名> --reason <原因> [--hours 12] [--keys <approval-keys.json>] [--actor LEAD-0] [--check]`
- 参数/缺省：`--root` 必填或取 env `STUDIO_ROOT`；`--keys` 缺省 `<root>/control/proposal-import.approval-keys.json`；`--hours` 缺省 12，须 `0<n≤24`；`--actor` 缺省 `LEAD-0`，按 keys 中 `actor` 匹配唯一 Lead/制作人并用其 `keyId`/`role`/`secret` 签名；`--check` 只做 parse+verify 自检不写文件。
- 输出：`<root>/control/proposal-import.release.json`（0600，原子写；JSON 含 `schema_version='proposal-import-release-v1'`、`ticket`、`proposal_id`、`assignee`、`actor`、`role`、`reason`、`at`、`expires_at`、`nonce`、`content_hash`、`key_id`、`signature`）；自检通过才写。输出摘要 JSON 不含 secret/签名原文。
- 安全：密钥文件须为常规文件（非符号链接）、属主=当前用户、禁组/其他写（0600）、≤64KiB；`assignee`/`reason` 非空、无控制符、无宿主路径且有长度上限；脚本无硬编码宿主路径；错误清晰且 exit≠0（2=参数/输入，1=密钥/IO/自检失败）；不打印密钥。生产执行前先用 `--check` 自检，再按 §4A-4 由 daemon 消费。

## 5. 演练清单（fake/staging，另批后执行）

- [ ] 默认关：wire 返回 `undefined`，零读取/零写/零日志；L3/L2/普通单与现状一致。
- [ ] 坏配置：`'true'`/`'false'`/数字/未知值 → `CONFIG_INVALID` 拒启。
- [ ] 开 S + L3 新单：`L3_SOURCE_HOLD`，无 DISPATCH、无占泳道/动作槽、无 attempt、无 `proposal.seen.*` 写入、无自动 assign；ESCALATE 恰一条（actor=`daemon:auto-l4`）。
- [ ] 开 S + L2 人工单/普通单：正常派发（1999 式回归）。
- [ ] 重复拍/重启：同因不重复 ESCALATE、不重复刷观测行；索引/pending/描述各正向与矛盾/缺失/坏索引场景按上表 hold/放行；PATROL-only 历史单不 hold 且 beginTick 无 events/PATROL 查询。
- [ ] 在途/已派发 L3：不被 hold 分支拦截、不改态、不回收。
- [ ] kill/auto.hold/l4.hold 置位：L3 仍 hold；开关不被自动清。
- [ ] 日志/事件/索引扫描：无密钥、无宿主绝对路径、无原始敏感行。
- [ ] A 默认关：`wireProposalL4GateFromServe` 返回 `undefined` 且零读取；A 关 + S 开仍 hold L3。
- [ ] A 开白名单：docs/tests/readonly-ops/observability 新增通过；scripts/config-ops/禁止域/feature/缺 kind/缺验收/P1/medium/无 assignee hold；`scripts/**` 修改/`docs/sentinel-logs` 改/既有测试改/diff 不可判定 hold 或 violation；索引/描述任一 `priority/risk_level/proposal_kind/domain` 冲突→`provenance-ambiguous` hold。
- [ ] L3 写 `proposal_kind`：仅显式 `ops` 建单并写索引/pending/描述；缺失/未知/`feature` 走 skip 记原因；旧 triage 无 kind 全 skip 不回填。
- [ ] 合并前 diff 接线：L4 授权单 `base...branch` 完整 diff 交 `evaluateL4Diff`（A/M/D/R、二进制/子模块、枚举失败 fail-closed）；违规写 `proposal.l4.violation.<ticket>`+`ESCALATE`(auto-l4)+hold，不合并/不推送；非 L4 单零行为。
- [ ] 崩溃/失败对账：`execute` 启动失败→`dispatch-failed`；`authorized` 崩溃后拍首对账为 `dispatched`/`dispatch-failed`（不重复占帽/不超帽）；审计失败/重复/越权触发自动 hold 且不自动清。
- [ ] 日帽：四闸 hold 不写 `proposal.l4.dispatch.*`；decide 后写 `authorized` → 入队后 `dispatched`；同票/超帽/跨日/失败恢复不重复占帽；写失败/审计失败不派发。
- [ ] 停闸：kill / l4.hold / auto.hold 置位时合法 release 亦拒收；不杀在途、不删数据、不自动清。
- [ ] release：合法 Lead/制作人签名放行一张白名单 L3（不写回平台 assignee、不自动选人）；伪造/无签名/非授权/缺字段/重放/过期/非 L3/不匹配全部拒收 ESCALATE；手写 kv 不生效。
- [ ] L2 人工单/普通单回归：A 开关前后行为不变；审计 actor 恒 `daemon:auto-l4`，不出现人工审批/验收字段。
