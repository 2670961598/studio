# L3 canary 就绪清单（2026-12-24 晚；待制作人批）

> 目标：2027-01-04/06 开 L3 canary（`proposalAutoCreate=canary`，≤1/日、仅 P2-low、ops、domain 白名单）。**当前全部默认关**：L3/S/A 均未启用；生产零自动动作。

## 一、已就绪（代码/部署/复验）
- L1：`domain` + `proposal_kind`（仅 adopt 必填；不默认 feature；旧 triage 保守 skip）。
- L3：自动建单实现+复验+默认关部署（`548e99e8`→`d3fce15f`→`325a2edb`）；仅 P2/low/domain/ops/验收有效/mechanical 通过；≤1/日 canary、≤3/日 on；`daemon:auto-l3` 审计不伪人工；索引/幂等；索引失败本拍停+pending 计帽；Kill/hold；P0/P1 永不自动。
- S（L3 来源 hold）：实现+复验+默认关部署（`88b794cb`）；默认关零副作用；开 S 后 L3 单停 `新单`（不占泳道/attempt）。
- A（L4 放行）：实现+复验+默认关部署（`c25aeaa4`）；L3 canary 阶段保持关，L3 单由 S hold。
- 生产：pid 80026；`proposalAutoCreate=false`、`proposalAutoImplement=false`、`proposalSourceHold` 缺省 false；无 `proposal.auto.*`/`proposal.l4.*` 键；L2 正常。
- 版本：`stable-2026-12-24c`=`c25aeaa4`；回滚 `stable-2026-12-24b`=`88b794cb`。

## 二、canary 干跑证据（只读，不改生产）
- 合成 triage（3 条 P2-low/ops/docs，deps 完整；实际 L0 12-24 回放 `--mode canary --date 2026-12-24`）：
  - `wouldCreate=[PROP-20261224-01]`（1 条，cap=1）；其余 2 条：1 条 `auto-daily-cap`、1 条（feature）`proposal-kind-feature`。
  - 单条 feature（P2-low/docs/ops 白名单）：`wouldCreate=[]`，skip `proposal-kind-feature`（修复 dry-run 与 L3 实现不一致：`proposal-auto.mjs` 补 `proposal_kind` 校验；commit HEAD 已修；7 tests）。
  - 生产 12-24 真实 triage（无 domain/kind）：`wouldCreate=[]`（旧 triage 保守 skip；符合预期）。
- 说明：干跑用合成字段（domain/ops/P2-low/acceptance/mechanical）证明资格链；真实 12-25 起 triage 需带 domain+proposal_kind 才会产生候选（prompt 已更新）。

## 三、开 canary 前还需（制作人/Lead）
1. **制作人书面批准**：开 S（`proposalSourceHold=true`）+ L3 canary（`proposalAutoCreate=canary`）；确认 canary 语义：L3 仅自动建单、S 使新单停 `新单`（A 关），不自动派发/实现；验收/CLOSE 仍人工+独立 verifier。
2. 配置变更：备份 daemon.yaml → 写 `proposalSourceHold: true`、`proposalAutoCreate: canary`（保留 L2/密钥/日帽） → `parseDaemonConfig` 校验 → 在途=0 + 无重型任务窗口重启（600s 健康窗）→ 验证 S 生效、L3 候选仅 P2-low/ops、monitor 自动建单计数。
3. 12-25 起 triage 带 domain+proposal_kind（L1 工具硬校验）；旧 triage 不自动回填。
4. 观察 ≥7 日：自动建单数 ≤1/日、重复 0、skip 原因正确、无事故；kill/hold 演练；再批 `on`（≤3/日）。
5. 回滚：`proposalAutoCreate=false`（可同时 `proposalSourceHold=false` 或保留 S）、`proposal.kill`/`proposal.auto.hold`；不杀在途；已建单不删（L2/人工处置）。

## 四、风险/注意
- S 开启后 L3 单会被 hold（A 未开）；L3 canary 的「成功」指标=自动建单正确（不是自动实现）；「公司自己给自己派发/实现」需 L4 A 后续 canary（L3 on 稳定 ≥4 周后）。
- 部署健康窗：177 万行链启动复核需 ~50-110s（重负载可 >300s）；务必在途=0、无重型测试并发、`--health-timeout-ms 600000`。
- 12-25 批（人工）P1 12-24-01/P2 12-24-02/P2 12-21-02 已备；与 L3 canary 不冲突（L3 只读 triage，人工 L2 仍走审批、日帽独立）。
