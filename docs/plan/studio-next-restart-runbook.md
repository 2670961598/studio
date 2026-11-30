# StudioNext 重启 Runbook（v2 施工后）

> 2026-10-30｜性质：**启动/停机/回滚操作单**；不是生产就绪声明。当前 F8 已过；seatbelt 增量待 DSF；PB-3/PB-5 未过；API 只读面不齐。

## 一、启动前置

1. `node --version` ≥ v24（入口 fail-fast）；`bun --version` 1.4.x。
2. `bun install --frozen-lockfile`。
3. 公司目录已通过 `company validate`；`platform` 与 org-config 一致。
4. `daemon.yaml` 至少：`db`、`platform`、`company`、`companyDir`、`rootDir`。
5. 网关 secret：`STUDIO_GATEWAY_SECRET` ≥32B（或公司目录 demo 临时源）；不写进 yaml。
6. 无残留 `<db>.writer.lock`；有锁按 pid 判活，活锁拒启。
7. seatbelt 缺省 read-only。要真实派工写 workspace，显式加：
   ```yaml
   seatbeltTier: workspace-write
   seatbeltWriteRoots: '["/abs/ticket-root","/abs/dsh-home"]'
   seatbeltAuthorization: '谁/何单/何策略'
   ```
   必须绝对路径＋授权留痕；缺一项拒启。写根不得为 `/`、不得含控制字符；authorization 避免 ` #`（会被 YAML 行内注释截断）。

## 二、启动

```bash
# 真入口
bun run daemon -- --config var/daemon.yaml

# 或 CLI 同实现
mise exec -- node apps/daemon/src/cli/main.ts serve --config var/daemon.yaml

# 版本/用法
node apps/daemon/src/index.ts --help
```

预期：
- 启动行打印 executor 注册、读面缺口（issues/finance/reports/agentCard 503）、seatbelt 档位；
- API 缺省 `apiPort: 0`（临时端口）；要固定写 `apiPort: 8788`；
- 无 `--config` 只打印 usage 并 exit 1，不假装常驻。

## 三、健康检查与部署门禁

> 依据：`docs/quality/writer-fencing.md` §7（TTL／soak）、§9（冷启动归因／去阻塞／guardian 对齐，task-177）。

### 3.1 部署前慢启动验证（writer-fence TTL 门禁，task-174；guardian 监听场景，task-177）
```bash
# 模拟初始化耗时 >2×TTL（pre-fence 与 post-fence 两阶段）＋ guardian 监护慢启动 daemon（宽限足够／宽限 0 对照），
# 须 ok=true 且 exit 0；只跑 guardian 场景加 --only guardian
node scripts/ops/verify-writer-fence-slow-boot.mjs --json
```
- 场景 `guardian-watching`：真实 guardian 子进程监护真 `runServe` 慢启动 daemon（隔离临时目录／环回临时端口），
  宽限覆盖慢启动 → 全程恰 1 次 `daemon-start`、停机请求之前零 `health-fail*`／`daemon-stop`、越过宽限末仍被
  持续探活无失败、最后控制面优雅收口，daemon 日志零 `STALL/writer-fence-*`；
- 场景 `guardian-too-short`（事故机理对照）：宽限 0 → `health-fail-restart ≥ 1`、`daemon-stop reason=health-fail:*`、
  重启 ≥ 2 次、无一进程曾健康（证明模拟对宽限敏感，不是恒真断言）。

### 3.2 部署成功判据（三条同时成立；`deploy.mjs deploy` 缺省强制）
1. **新 pid health 等待上限 ≥240s**（`--health-timeout-ms` 硬下限 240000，**缺省 300000**——task-182 对齐实测
   288s「复核超时→退避→重试成功」整路径；writer-fencing §9.8）：只管「等到 healthz `200 ∧ ok=true ∧
   pid ≠ 旧 pid`」，soak 另计——117 万行台账冷启动实测 ≈79–160s（复核超时时 288s），旧语义（soak 挤占同一预算）下冷启动 >150s 必败；
2. **存活 soak ≥90s**（`--health-soak-ms`，缺省 90000）：**同一新 pid** 连续健康满 90s（≈2 个续期周期，task-178
   TTL 120s）；期间掉线、503 或换 pid 均重置观察窗。覆盖完整 TTL 窗可选 `--health-soak-ms 240000`；
3. **部署窗口内无写者围栏失效行**：`--daemon-log <文件|none>`（缺省自动探测
   `~/Library/Logs/studio-next/daemon.log`）自重启前的文件偏移扫描**新增**日志，命中
   `STALL/writer-fence-(expired|stale|rejected|corrupt|missing)` 即判失败（回滚，exit 4）；`STALL/writer-lease-held`
   过渡态只记 `transients`（guardian 退避自愈，不判败）。缺省路径不存在或 `none` → `fenceLog=unchecked`（不宣
   clean）；显式路径缺失 → `daemon-log-missing` 判失败。多 label 部署须逐 label 显式传入。

- 低于下限的演练/测试须显式 `--relax-gate <原因>`（原因写入 deploy 日志与 `state.gate.relaxedReason`）；
  生产部署**不得**带该参数。
- 手工/独立探活校验等价命令（同一组下限校验）：
```bash
node scripts/ops/deploy-health.mjs --wait \
  --url http://127.0.0.1:<port>/healthz \
  --previous-pid <oldpid|none> \
  --soak-ms 90000 --timeout-ms 240000 [--daemon-log <daemon.log>] --json
```
exit 0＝三条全过；2＝等待上限内新 pid 未健康（`phase=acquire`）；3＝soak 未满/中断（`phase=soak`）或 daemon 日志
命中写者围栏失效；1＝用法/下限错误。`state.gate`（`healthTimeoutMs/soakMs/relaxedReason?`）与
`state.health.fenceLog`（`unchecked` 或 `{file, clean, hits, transients, scannedBytes}`）落盘可核。
- **两种 not-ready 必须分得清**（task-179；`docs/quality/event-loop-stall-bound.md` §7）：`observations[]` 每探落
  `http`／`reasons`（healthz `reasons` 原文）／`lagMs`（`loop.lagMs`），`summary` 的 `transitions` 把 `not-ready` 细分为
  `503[chain-verifying]`（**进程在应答**、后台链复核在飞——等待上限内的预期态，不是失败；但要看 `loop-lag-max`）
  与 `unreachable`（**无应答**：事件循环被冻或进程挂死——15:11 事故 soak 探活的形态）。判据不变：soak 窗内出现任一
  not-ready（含 `unreachable`）仍重置观察窗、过了等待上限即硬回滚；`loop-lag-max`／`unreachable` 计数只是观测，不放宽门禁。
  落盘：`deploy-health --json` 与 deploy 成功态 `state.health` 多带 `loopLagMaxMs`／`unreachableProbes`，失败回滚的 deploy
  日志 `summary` 同口径——复盘时先看 `transitions` 里有没有 `unreachable`，再对照同窗 `[loop-lag]`。

### 3.3 API 读面检查
```bash
curl -s http://127.0.0.1:<port>/api/v1/company
curl -s http://127.0.0.1:<port>/api/v1/org
curl -s http://127.0.0.1:<port>/api/v1/people
curl -s http://127.0.0.1:<port>/api/v1/projects
```
- 以上 4 面应有投影；issues/finance/reports/agentCard 当前 **503**（不得补 0/空冒充）。
- 触发面 partner/signed 凭据未装配时 **401**；LAN 缺省未开。

### 3.4 guardian 启动宽限（与门禁同一组数字）
- 规则：`startupGraceMs + (failuresBeforeRestart − 1) × intervalMs ≥ 300s`（guardian 最早杀死慢启动 daemon 的时刻
  不得早于部署门禁的 health 等待**缺省**上限；硬下限 240s 只在 `--relax-gate` 演练下出现）；`guardian-start` 日志的
  `startupRestartDeadlineMs` 可直接核对。对齐的是「预算＋退避＋重试」**整路径**（120＋120＋24s＋启动段），不只是单次复核。
- 核心缺省 `startupGraceMs=300000`（300s＋2×15s＝330s）；生产外部配置（`guardian.json`）现 240000／10000／5 → 280s
  （≥240s 硬下限，**<300s 缺省**：2026-11-30 第 4 次重部署 health ok 288s 时 guardian 已计 4 败、距重启≈6–10s）
  → **建议调 300000**（→340s）：
  `jq '.health.startupGraceMs = 300000' <guardian.json> > <guardian.json>.new && mv <guardian.json>.new <guardian.json>`
  （改后按 runbook §3 重启 guardian 生效；`guardian-start` 的 `startupRestartDeadlineMs` 应为 340000）。
  台账增长只调大不调小；调整后按上式核对。guardian 启动时若算得 earliest-restart < 300s，`guardian.jsonl` 追加
  **warn** `guardian-startup-grace-short`（带 `startupRestartDeadlineMs`／`floorMs`）——guardian 照常监护，但须立即
  校正外部配置（宽限不足时部署门禁与 guardian 口径不一致）。`stack run` 的 `readyTimeoutMs` 同为 300000。
- **计数口径**（`chain-verifying` 期间的 503）：宽限内**不探测**（不计败，也无 `health-fail` 行）；宽限满后每次 503 各计 1 连败，
  连败达 `failuresBeforeRestart` 即重启。所以「宽限」必须盖住整条至健康路径，而不是只盖单次复核耗时。
- 宽限只是最后一道容忍：新 daemon 在链全量后台复核完成前 `/healthz` 如实 503 `chain-verifying`（不宣 ok），
  排障先看 daemon.log 的 `[boot-timing]` 行（阶段归因，§9.1），不要靠继续调大宽限掩盖。

### 3.5 冷启动耗时归因（排障入口；基线表见 writer-fencing.md §9.1）
- daemon.log 每次启动打一组 `[boot-timing]` 行（ms 级）：`config`／`restart-face`／`company`／`taiga`／`anchors`／
  `ledger`／`takeover`／`runtime`／`chain-kick`／`api`／`post-fence` 各一行（耗时自上一阶段起算、末尾累计），
  `summary` 行给出「至可服务=<累计>ms」；`ledger` 行括号内并入 store 开库子项 `writer-lease`／`ledger-open`／
  `ledger-migrate`／`chain-verify` 与 `mode=full|delta`。**不含**进程启动到进入 runServe 的模块装载（本机 ≈2s）。
  后台全量复核收尾另打 `[boot-timing] chain-reverify=<ms>ms` 独行（在汇总行之后）。
- 判读：`ledger` 行 `mode=delta` 且 `chain-verify` 为毫秒级 → 检查点路径生效；`mode=full` → 检查点缺失/失效
  （或 delta 判负回落）走了同步全量，查 `kv` 检查点为何为空；`summary` 大而 `ledger` 小 → 看各阶段行与括号内子项。
- 只量台账开库（不起 daemon）：`node scripts/ops/measure-boot-chain.mjs --db <ledger.sqlite> [--json] [--read-src]`
  ——源库只读、经 SQLite backup API 复制到临时隔离副本后测量（生产库可直接传入），输出缺省开库／checkpoint-first／
  全量／delta／异步分批五行计时与事件数；exit 2＝检查点路径未走 delta（结论不成立，不得据此宣称去阻塞）。
- 基线表（§9.1）里旧构建冷启动 79–160s 尚有 `X`（取围栏前）／`Y`（开库后至 API 监听）两段未分段：**首次部署含
  本改动的构建后**，取该次 daemon.log 的 `[boot-timing]` 行回填，不得凭推测填数。
- **事件循环停顿观测**（task-179；机理与实测见 `docs/quality/event-loop-stall-bound.md`）：
  - `[loop-lag] lagMs=<ms> seq=<n>`：60s 滑窗内最大循环漂移，仅 >1000ms 才打一行。boot 期出现**多秒级**＝有同步全表
    物化冻住循环（15:11 事故的 28.7s／44s 即此类：哨兵事件索引冷重建与首拍落位对账全量重建，现已改分批流式）；修后
    预期 boot 窗不再出现该行，出现即按 §3.5 调用面清单归因，**不要靠调 TTL／宽限掩盖**。
  - `[event-index] 全量重建 events=<n> tipSeq=<s> yields=<y> 耗时=<ms>ms（分批让出）`／`[harvest-recon] 索引全量重建 …`：
    两个派生索引的全量重建收尾行；`yields>0` 证明走了流式面，`耗时` 是含让出的墙钟（不等于停顿）。
  - `chain-reverify=…（boot-reverify=timed-out）`：后台链复核撞 120s 墙钟预算。复核本体单批 ≤40ms（实测），超时几乎
    总是**循环被别处冻住**的受害者——先查同窗 `[loop-lag]` 与 `[event-index] 全量重建 … 耗时`，不要把超时当成链校验本身慢。
    task-182 起大库（≥5 万行链）复核走 worker 线程（writer-fencing §9.8），与首拍索引重建不再交织；
    若仍出现本行，先看 `[serve] 链全量校验 worker 不可用，回退主线程…`（基础设施失败回退）还是外置盘 I/O 慢。
  - 重试收尾行 `chain-reverify=<ms>ms（verified；累计 <ms>ms）`：`累计` 自进程启动起算，包含前次超时的预算与退避——
    判读至健康时刻用 `累计`，判读复核本体快慢用前一个数。

## 四、停机/回滚

- `SIGINT`/`SIGTERM`：先关 API → stopAll → 在途 drain → 关台账；writer lease 释放。
- 台账异常：不得手工删 `*.writer.lock` 除非确认 pid 已死；用 `ledger rebuild`（writer 围栏）重建投影。
- 代码回滚：checkout tag `v2-f8-passed` 或 `v2-seatbelt-delta`（后者含 seatbelt 增量）。

## 五、当前已知限制（不得当生产就绪）

- API 只读 4 面；finance/issues/reports/agentCard 无源 503。
- OPS：REC-WORK-18 只落记录，不执行停注入/杀树/吊销。
- PB-3/PB-5 未通过；PRB-23/PRB-13 not-executed；PRB-04 实际拦截未证。
- seatbelt 配置通道已落，但实际内核拦截未证；符号链接/绝对路径边界按不支持处理。
- V2 版本轴仍 draft；final 待制作人明示。

## 六、最小启动结论

本地/demo：可启动。
生产派工：需 seatbelt 写根授权、API 凭据/读源、PB 与 OPS 面收口；当前不能称生产就绪。
