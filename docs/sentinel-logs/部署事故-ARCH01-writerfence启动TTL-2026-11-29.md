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

## 补注：task-177 落地（2026-11-30；代码与文档在工作区，**未部署、未重启生产**）
设计见 `docs/quality/writer-fencing.md` §9，部署口径见 `docs/plan/studio-next-restart-runbook.md` §三。
- **归因（隔离副本实测，生产库只读经 SQLite backup API 复制；`node scripts/ops/measure-boot-chain.mjs --db …`）**：
  台账 687MB／1,178,216 事件／v17。`openLedger` 缺省 **22.58s**＝open 4ms＋migrate 2.5ms＋**同步全量链校验
  22,570.9ms（19µs/行）**；`checkpoint-first` **45.4ms**（delta 40ms，`mode=delta`）≈500×；异步分批全量 22.3s，
  最大事件循环停顿 36ms。旧构建冷启动 79–81s（一次 ≈160s）扣掉开库 ≈22s 后仍有 **36–56s 未归因**（取围栏前的 X 段、
  开库后的 Y 段）——本单加的 `[boot-timing]` 逐阶段日志要**新构建首次部署**才有实测行，届时回填 §9.1 基线表，
  不得推测填数。
- **去阻塞（§9.3）**：serve 启动开库走 `chainVerification: 'checkpoint-first'`——检查点有效 → delta 毫秒级开库、
  **不做同步全量**；随后后台全量复核（复用 task-175 读取器），复核完成前 `/healthz` 如实 **503 `chain-verifying`**，
  完成后 200；复核判负 → `chain-invalid`＋作废检查点＋下次启动**拒开**（fail-closed 跨重启）。检查点缺失／损坏／delta
  判负 → 回落**同步全量**（旧语义）并写回检查点。CLI 与其他 `openLedger` 调用方缺省 `full` 不变。诚实口径：
  「可服务」提前 ≈ 同步全量耗时（本机 22s），「健康」提前有限（复核与启动段共用事件循环；worker 线程复核记 §9.7 后续）。
- **门禁对齐（§9.4）**：`startupGraceMs + (failuresBeforeRestart−1)×intervalMs ≥ 240s`。核心缺省 240000（270s）；生产
  外部配置 240000／10000／5 → 280s，由「临时值」转**长期值**（台账增长只调大不调小）；不足记 warn
  `guardian-startup-grace-short`。deploy-health 下限：新 pid 等待上限 240000（soak 另计，不再挤占同一预算）＋soak
  90000（缺省维持 90s，§7 task-177 裁定；覆盖完整 TTL 窗可显式 `--health-soak-ms 240000`）＋部署窗口 daemon 日志
  扫描（`STALL/writer-fence-*` 命中即回滚，`writer-lease-held` 只记 transients）；低于下限须 `--relax-gate <原因>`
  （生产禁用）。`stack run` readyTimeoutMs 240000。
- **慢启动 × guardian 模拟（§9.5）**：`verify-writer-fence-slow-boot.mjs` 新增两场景（真 guardian 子进程监护真
  `runServe`）：宽限覆盖慢启动 → 全程恰 1 次 daemon-start、停机前零 health-fail、越过宽限末仍被探活、控制面优雅收口；
  宽限 0（事故机理）→ health-fail-restart、杀、退避重启、无一进程曾健康。
- **验证**：定向＋邻接 vitest 26 文件／210 用例（本单用例全绿；`writer-fence-boot` pre-fence 1 条为既有负载敏感用例，
  A/B 证明与本单无关、单跑稳定通过，见 §9.7-6）；全量 `test:v2` 301 文件／3484 用例：3480 过，4 败均在本单未改文件
  （同上 pre-fence 1 条、`kimi-token-injection` ageMs 边界 1 条——并行满载敏感，单跑过；`seatbelt-company-roots` 2 条——
  本会话文件沙箱拒写仓外临时目录 EPERM，环境因素）。变异 9 项（改回同步全量／复核期间宣 ok／跳过复核／判负不作废
  检查点／宽限缺省回 60s／guardian 不认宽限／soak 挤占上限／去门禁下限／run.ts 去计时标记）全部转红后复原；
  typecheck／typecheck:v2／boundaries／v0-doc-check／spec-admission／`node --check` 全过。
- **重部署**：按 runbook §三执行——部署前 `verify-writer-fence-slow-boot.mjs --json` ok；部署后门禁三条件同时成立
  （新 pid ≤240s 健康、同一 pid soak ≥90s、窗口内无围栏失效行）才宣告成功；用该次 `[boot-timing]` 行回填 X／Y。

## 补充：2026-11-30 15:11 第三次重部署尝试（失败回滚；根因＝后台链复核阻塞事件循环）
- 目标 `fc7a3c4b`（含 ARCH-01/R3/S6/TTL/链异步/boot 优化）；门禁全过（checkpoint seq=1,187,156=events/mode=delta；慢启动脚本 exit 0；in-flight=0）。
- **启动已大幅优化**：`[boot-timing]` 累计 **1.245s**（ledger 64ms，chain-verify=41ms delta；runtime=332ms；api=221ms），验证 checkpoint-first 生效；healthz 200 在 98s（含后台复核期 503）。
- **失败**：后台全量复核 `chain-reverify=77068ms`（1,187,184 事件，外置盘）期间 `[loop-lag] lagMs=28701`（事件循环阻塞 28.7s）→ 15:13:55 一次 soak 探活 curl -m3 无响应 → 门禁判 SOAK_FAIL → 部署脚本回滚部署树到 `db42eef1`；15:14:50 TERM 新 pid 49082，guardian 启动旧构建 pid **50197**，15:18:04 health ok（chain 1,187,200、tick 前进）。
- **可用性**：health 端点 15:13:55–15:18:04 不可用（约 4 分钟）+ 新构建启动期 98s；15:00 批已完成（687/688 CLOSE）、16:00 批未受影响；无数据丢失。
- **根因**：task-175 异步校验（1000 行/批 + setImmediate）在 1.18M 事件/外置盘下仍出现单次 28.7s 阻塞（具体阻塞源待 task-179 定位：批查询/哈希/GC/checkpoint/锁竞争）。
- **处置**：P0 **task-179** 已开工（定位+停顿上界修复+大链 loop-lag 测试+runbook 观测）；修复+独立验证前不再部署；生产保持 `db42eef1`（旧构建）。
- **门禁复盘**：soak 探活失败硬回滚判定正确；需区分 healthz `chain-verifying`(503) 与「无响应挂死」，并在部署冒烟采集 `[loop-lag]`（纳入 task-179）。

### 补遗（task-179，2026-11-30）：根因更正、修复与验证
- **根因更正**：上条把 28.7s 归给 task-175 异步链复核，定位结论相反——**复核是被饿死的受害者，不是阻塞源**：隔离副本
  （1,187,644 行）CPU profile 与分批计时显示 `verifyEventsChainAsync` 自身最大同步段 40.3ms（外置盘 35.3ms）、>100ms 批 0 个。
  28.7s 是**首拍哨兵事件索引重建的同步全表 `queryEvents`＋GC**；日志里紧随的 ≈33s 窗（`seq=1180601`／`1180627`）是
  **首个对账拍的同类全量重建**。生产那次复核其实在 77.1s 以 `verified` 收尾（`boot-reverify=verified`）——打断 soak 的是
  第二次停顿；`timed-out` 只出现在隔离复现（重载）里。
- **修复**（设计与证据：`docs/quality/event-loop-stall-bound.md`；不改契约／yaml／事件词，不调 TTL／宽限／拍龄判据）：
  store 新增 `streamEvents` 分批流式读面（与 `queryEvents` 同集同序，每条语句后让出），哨兵／对账两个索引的全量重建改走它。
  修复后隔离实测又暴露两处残余，一并处理：① 首个对账拍**内联等**流式重建 31.8–41.9s，超过 healthz 拍龄判据
  （`tick-stalled` 503 持续 11–16s，正落在健康转绿后的 soak 窗内）→ 全量重建移出拍：首拍 collect 后由拍入口起**后台预热**（只建不提交），
  预热在飞则该拍跳过本轮；② 对账**扫描段**逐锚点同步读盘／哈希 5–8s（重载；生产未过载 1.2–3.9s，每 30 拍一次）→
  25ms／400 锚点时间片让出。
- **门禁观测**：`deploy-health --json` 与部署成功态 `state.health` 多带 `loopLagMaxMs`／`unreachableProbes`；healthz
  `503 chain-verifying`＝预期（有响应、复核在飞），`unreachable`＝挂死；soak 探活失败仍硬回滚（判据不变）。runbook
  §3.2／§3.5 已记「chain-verifying 不是失败，但要观测」及复盘顺序（先看 `transitions` 有无 `unreachable`，再对照同窗
  `[loop-lag]`）。
