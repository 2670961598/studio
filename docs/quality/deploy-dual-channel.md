# 部署双通道留痕对齐（LOCAL-2406 方案 A 实施说明）

> 依据：LOCAL-2406 `deliverables/deploy-dual-channel-spec.md`（§3 推荐 A；§4.1–§4.11；§7 A3 实测）。
> 本件只记录实施口径与验证入口；生产部署/留痕回填/守护核配置不在实施范围。
> 旧 `~/Library/Logs/studio-next/deploy.log` 保留为只读历史，**不自动迁移、不回填**。

## 一、通道与默认路径

- **state**（当前态权威）：`<部署树>.deploy-state.json`，guardian preflight 与 `deploy.mjs check` 只读它。
- **log**（历史事件流）：缺省 `<部署树>.deploy.log`（与 state 同级、部署树之外）；省略 `--log` 即默认开启。
  - `--log none` 显式关闭；
  - `--log <path>` 显式路径兼容；
  - 新文件首行写 `channel-reopened` 声明（旧路径 + sha256 + 停更期 28 次部署未入流声明，非补录）。
- 每次 `deploy.mjs deploy` 恰有 1 行终态：`deploy-done`（exit 0，全量镜像 state）／
  `health-failed-rollback`（exit 4）／`deploy-failed`（其余失败，含 code/stage/targetCommit/previousCommit/rollback）。
- 写失败不改部署结果，但 stderr 打印 `[deploy:log] 写失败 <路径>：<原因>`，`--json` payload 带 `log:{path,error}`。

## 二、读取入口

`node scripts/ops/deploy.mjs status --deploy <部署树> --json` 额外输出：

- `log:{path,lastEvent:{event,ts,targetCommit,pid}}`（默认读 `<部署树>.deploy.log`，可用 `--log` 指定）；
- `live:{healthUrl,pid,pidStale}`（实时 healthz 与 `state.health.pid` 不一致时 `pidStale=true`，只观测不写 state）。

## 三、A3 下次部署后实测（只读）

下次部署完成后按规格 §7 取数并对照：

1. `deploy-done.deployedAt == state.deployedAt`；
2. `deploy-done.targetCommit == state.targetCommit`；
3. `deploy-done.health.pid == state.health.pid`；
4. `0 ≤ deploy-done.ts − state.deployedAt ≤ 5000ms`；
5. 失败路径看终态为 `health-failed-rollback`／`deploy-failed`，回滚成功时 `rollback.commit == state.targetCommit` 且 `log.ts > state.deployedAt`。

## 四、测试与拆件

- 拆件：`scripts/ops/deploy-events.mjs`（日志路径/写入/末条读取）、`deploy-status.mjs`（check/status 只读面）、
  `deploy-runtime.mjs`（CLI/git 原语）；`deploy.mjs` 保持 ≤600 行。
- 回归：`node --test scripts/ops/deploy-log.test.mjs scripts/ops/deploy-multilabel.test.mjs scripts/ops/release.test.mjs`；
  v2 部署窗口测试：`apps/daemon/test/v2/ops/deploy-window.test.ts`。
