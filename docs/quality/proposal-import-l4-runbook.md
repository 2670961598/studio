# L4 部件 S（L3 来源 hold 闸）运行/启用/回滚说明（默认关）

> 依据：`docs/quality/proposal-import-l4.md` v2 §1.3/§2.1/§4.1/§5.1/§11、AC-L4-01a/b/c/03/07。
> 本文件只给操作口径；**不修改生产 yaml/台账/平台，不 commit/push/部署/重启**。生产启用变更须另立批准单；
> 所有命令/示例不含宿主绝对路径、密钥或真实凭证。

## 1. 配置与默认关验证

- 配置键：`proposalSourceHold`（裸布尔）。缺省或 `false` = 部件 S 不装配，**不读 daemon_kv/PATROL/描述、不写、不打日志**；`true` = S 生效。
- 独立于 `proposalProgram.enabled` / `proposalProgram.l2` / `proposal.import.enabled` / `proposalAutoCreate`；不新增 `proposalProgram.killSwitch`。
- 非法值（字符串 `'true'`/`'false'`、数字、未知串）→ `CONFIG_INVALID/proposalSourceHold` 拒启（不静默转换）。
- 本地只读验证：
  - `parseDaemonConfig` 对缺省/`false` 返回 `proposalSourceHold=false`，对 `true` 返回 `true`；坏值抛 `CONFIG_INVALID`。
  - 定向测试：`node_modules/.bin/vitest run apps/daemon/test/v2/control/proposal-import-source-hold.test.ts apps/daemon/test/v2/control/proposal-source-hold-engine.test.ts`
  - 断言默认关 wire 返回 `undefined` 且零读取；L3 单默认关行为与现状逐字一致。

## 2. 来源识别与 hold 语义（只读判定 + 本地 hold）

- 正向 L3 信号：`proposal.<PROP>`/`proposal.seen.<64hex>` 索引 `created_by='l3-auto'` 或 `actor='daemon:auto-l3'`；
  `proposal.auto.pending.<PROP>` 指向 `issue_id`；`PATROL`（actor=`daemon:auto-l3`，note 含 `intent=proposal-auto-create`）→ `provenance-l3`。
- 描述信号：`## 自动建单（L3）` 无正向索引/PATROL = `provenance-suspect`（fail-closed）；
  人工确认块与 L3 信号/索引矛盾 = `provenance-ambiguous`；含 `- proposal_id:`/坏索引/未知索引 = `provenance-unknown`。
- L2 人工单（`## 人工确认` 或有效 L2 索引）与无提案标记普通单：**不 hold**，路径与行为不变。
- 索引/PATROL 读失败：仅已确认/疑似 L3 与 proposal_id 未知来源 hold；不误 hold L2/普通单。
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

## 5. 演练清单（fake/staging，另批后执行）

- [ ] 默认关：wire 返回 `undefined`，零读取/零写/零日志；L3/L2/普通单与现状一致。
- [ ] 坏配置：`'true'`/`'false'`/数字/未知值 → `CONFIG_INVALID` 拒启。
- [ ] 开 S + L3 新单：`L3_SOURCE_HOLD`，无 DISPATCH、无占泳道/动作槽、无 attempt、无 `proposal.seen.*` 写入、无自动 assign；ESCALATE 恰一条（actor=`daemon:auto-l4`）。
- [ ] 开 S + L2 人工单/普通单：正常派发（1999 式回归）。
- [ ] 重复拍/重启：同因不重复 ESCALATE、不重复刷观测行；索引/PATROL/pending/描述各正向与矛盾/缺失/坏索引场景按上表 hold/放行。
- [ ] 在途/已派发 L3：不被 hold 分支拦截、不改态、不回收。
- [ ] kill/auto.hold/l4.hold 置位：L3 仍 hold；开关不被自动清。
- [ ] 日志/事件/索引扫描：无密钥、无宿主绝对路径、无原始敏感行。
