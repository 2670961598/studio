# 部署事故：ARCH-01 writer-fence 启动 TTL 竞态导致部署失败并回滚（2026-11-29 23:45）

## 结论
**部署失败，已回滚，生产恢复。** 23:45 部署 `53db0e6c`（ARCH-01 写者 fencing + R3）后新 daemon 在启动阶段因 **writer-fence 租约 TTL 过期** 自杀退出；guardian 重试仍失败；23:48 回滚部署树到 `db42eef1`（上一构建），23:50:26 新 daemon（旧代码）健康，tick/chain 正常。**停机窗口约 23:45:0x–23:50:26（~5 分钟）**，期间无派发/收割（00:00 批未受影响）。

## 时间线（本地）
- 23:45:0x 预检通过（在途 0），部署树 `db42eef1`→`53db0e6c`（skip-restart），state 更新；
- 23:45:36 发送 TERM 旧 pid 95390，guardian 观察到 child-exited；
- 23:46:37 guardian 拉起新 pid 16446（attempt 6）；
- 新进程启动日志：`[serve] 停机（error：STALL/writer-fence-expired：写者租约 TTL 已过期（token=1 expiresAt=… now=… op=renew），fail-closed 拒绝写入）` → 优雅退出；
- 23:48:07 guardian 再次 restart-scheduled；23:48:11 人工回滚部署树到 `db42eef1`（`deploy.mjs deploy --ref db42eef1… --skip-restart`）；
- 23:49:07 guardian daemon-start pid 16843（旧构建）；23:50:26 healthz ok、chain events 1,171,272、tick advancing；生产恢复。

## 根因
ARCH-01 新增 writer-fence：daemon 启动时先取得租约（token=1，TTL 30s），随后初始化（装载/热载/源启动等）耗时 > TTL 且续期循环尚未开始/未能及时跑 → 续期时发现已过期 → 按设计 fail-closed 退出。属**启动时序竞态**，非数据/契约问题；旧构建无此机制故回滚后正常。

## 影响/无损失
- 部署树/state 已回滚：target=`db42eef1`、prev=`53db0e6c`；
- 生产数据无迁移（ARCH-01 未涉及 schema/数据），无数据丢失；00:00 批未受影响（恢复于 23:50）；
- 当前 daemon pid 16843（旧构建），health ok。

## 回滚命令（已执行）
`node scripts/ops/deploy.mjs deploy --repo <主仓> --deploy <部署树> --ref db42eef15c782788acf959f4027196831510e4bf --node /opt/homebrew/bin/node --skip-restart` 后由 guardian 拉起。

## 根因修复要求（P0，task-174）
1) 启动期不得因初始化阻塞导致 fence 过期：初始化完成后再取租约/首写前取、或启动期优先启动续期、或启动期更长 TTL（不靠单纯调大掩盖）；
2) 部署 runbook 加「慢启动 >TTL」模拟 + 新进程持续存活 ≥2 续期周期（≥90s）才宣告成功；
3) 修复后独立 verifier + 观察窗口再部署 ARCH-01+R3。

## 证据
- guardian.jsonl：`daemon-start pid=16446 attempt=6` → `restart-scheduled attempt=7` → `daemon-start pid=16843`；
- daemon.log：`STALL/writer-fence-expired` 停机行、恢复后 tick#1164749；
- deploy-state：target 回滚 `db42eef1`。

## task-174 P0 修复说明与验证证据要求（未部署，待独立 verifier 与窗口）
### 1. 根因修复（保持默认 30s TTL 与 fail-closed，不靠调大 TTL 掩盖）
1. **非台账慢初始化前移**（`apps/daemon/src/assembly/serve/run.ts`）：将 `loadCompanyAtBoot`（公司目录校验+资产/插件同步）、Taiga 启动探针与 `loadRootGrantFromAnchors` 移至 `openLedgerWriter` 之前；任一失败仍 fail-closed 拒启且零持锁，慢初始化不消耗 fence TTL。
2. **开库阶段锁保护**（`packages/store/src/writer-lease.ts`）：`openLedgerWriter` 在执行 `openLedger`（大库迁移与 `events_chain` 全量校验）期间先以存活 pid 排他占锁（不预先写入可过期 `expiresAt`），待开库完成并提交 `claimWriterFence` 后再以完成时刻起算 `expiresAt` 原子刷新锁文件（刷新失败即回滚释放并 fail-closed 拒启）。
3. **后台续期心跳提前启动**（`packages/store/src/fencing/heartbeat.ts` + `apps/daemon/src/assembly/serve/run.ts`）：`openLedgerWriter` 返回后立即启动 `startWriterFenceHeartbeat`（每 `TTL/3` 续期，默认 10s），覆盖 `api.start` 等异步启动等待及长拍；一旦续期失败（`writer-fence-stale`/`writer-fence-expired`）立即停表并置 `stopReason='error'` fail-closed 停机。
4. **部署门禁加固**（`scripts/ops/deploy-health.mjs`、`scripts/ops/deploy.mjs`、`scripts/ops/verify-writer-fence-slow-boot.mjs`）：
   - `deploy.mjs` 新增 `--health-soak-ms`（默认 `90000`，即 ≥2 续期周期），要求同一新 pid 连续 `/healthz` 200+`ok=true` 满 90s（期间掉线或换 pid 均重置窗）方宣告成功；
   - 新增部署前慢启动模拟脚本 `node scripts/ops/verify-writer-fence-slow-boot.mjs --json`。

### 2. 重部署前必须具备的验证证据
- 定向单测/集成：`writer-fence.test.ts`（含慢开库与心跳 fail-closed）、`writer-fencing.test.ts`、`writer-fence-boot.test.ts`（pre-fence/post-fence >2×TTL 慢启动与启动期失权）、`deploy-health.test.ts`（`--soak-ms` 门禁）全绿；
- 变异验证：去掉启动期心跳/保护时慢启动用例必须转红（`STALL/writer-fence-expired`）；
- 部署前慢启动脚本：`node scripts/ops/verify-writer-fence-slow-boot.mjs --json` 返回 `ok=true`、exit 0；
- 部署窗口实测：新 daemon 同一 pid 连续存活 ≥90s 且 `/healthz` `ok=true`、`chain.ok=true`、`tick` 前进，独立 verifier 留证后方可宣告成功。

## 补充：2026-11-30 02:30 第二次重部署尝试（失败，已回滚；根因不同）
- **门禁全过**：checkpoint seq=1,174,089=events、mode=delta；`verify-writer-fence-slow-boot.mjs` exit 0；在途 0。
- 部署树 `db42eef1`→`ada0f69e`（含 ARCH-01+R3+S6+TTL 修复）后重启：新 daemon 启动数分钟内未开始在 8788 服务（日志停在 boot/资产/插件/anchor 段，**无 STALL/writer-fence 行**）；guardian 在 startupGrace 60s + 5 次探活失败（≈100s）后判定 health-fail 并杀死，连续重试仍失败。
- **根因**：新/旧构建**冷启动约 81–160s**（实测：手动旧构建 health 81s；guardian 拉起旧构建约 160s 后健康），超过 guardian 启动宽限；非 TTL 修复失效（本次无 STALL 行）。
- 处置：02:35 回滚部署树到 `db42eef1`；02:39 停 guardian 手动诊断（旧构建 81s 起服务）；02:41 将 `guardian.json health.startupGraceMs` 60s→**240s** 并重启 guardian；02:44 新 guardian 拉起 daemon pid **63057**，health ok、tick 前进、chain events 1,174,101；生产恢复。
- 停机窗口：02:30:31–02:44:01（~13.5 分钟；02:00 批已完成、03:00 批在恢复后正常）。
- 跟进：**task-177**（冷启动耗时归因/优化、guardian 宽限策略、部署 runbook 等待 health ≥240s、慢启动门禁覆盖 guardian 场景）；重部署需按新门禁再执行，并通过 ≥90s soak 后再宣告。
- 注意：guardian 配置为外部文件（`~/.config/studio-next/guardian.json`，600），本次变更已留档；launchd 守护核仍未恢复（P2）。

## 补注：task-178 运行期处置（2026-11-30）——与上文「保持默认 30s」的关系
- **证据**：workbench 常驻 daemon 同一代次内 19 次 `STALL/writer-fence-expired`（`op=renew`），同期 loop-lag 尖峰 59.7s/20.4s/14.2s；另有停机 drain 挂起（无超时）。根因是**运行期**事件循环被同步阻塞（外部盘 I/O/阻塞作业）→ 心跳停摆 → TTL 过期，与本文**启动期**竞态（task-174，已由时序修复根治）不同类。
- **处置**（设计见 `docs/quality/writer-fencing.md` §7）：默认 TTL 30s→**120s**（周期 40s，容忍约 80s 停顿；env `STUDIO_WRITER_LEASE_TTL_MS` 30_000..600_000，非法/越界拒启）；续期**瞬时类**失败短退避重试 1 次（裁决类仍立即 fail-closed）；停机 `stop()` 加总超时 15s（env `STUDIO_SHUTDOWN_TIMEOUT_MS` 5_000..120_000）超时 `exit(3)` 强退。
- **上文结论修正**：task-174 P0 修复说明第 1 条「保持默认 30s TTL」仅对**启动期**成立——时序修复不回退；运行期默认 TTL 由本单调为 120s，过期 fail-closed 语义不变。
- **残余风险**：拍内（tick 自身）挂死不在停机超时范围；guardian `stopGraceMs` 15s 与停机超时竞速（托管下通常 SIGKILL 先到）；deploy soak 90s 在 120s TTL 下仅覆盖 2 个续期周期（完整窗需 ≥240s，归 task-177）。
