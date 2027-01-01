# 独立复验报告 · LOCAL-2406 A3（部署双通道对齐，方案 A）

- 复验人：独立 verifier（非实现者）｜模型：opencode-go/dsflash｜复核时刻：2027-01-01T16:10Z
- 对象：HEAD `1fa9f35a`（父 `d2a26057`）；依据：`LOCAL-2406/att1/deliverables/deploy-dual-channel-spec.md` §3/§4/§7、`docs/quality/deploy-dual-channel.md`
- 纪律：只读核验＋跑测试；仅落盘本文件；未改代码/生产/双通道；未 commit/push/部署。

## 一、结论

**verdict：通过（实现面）；A3 生产实测待下次授权部署后按 §7 取数。**

- 无必须修项；代码实现满足 §3 方案 A、§4.1–§4.11、§7 的可执行判据。
- A3 判据 ①–⑤ 当前仍未在生产成立：只读观测现网 state 为 `84eb0e2f`／`deployedAt=2027-01-01T15:50:38.792Z`／`health.pid=73453`，新 `<部署树>.deploy.log` 尚不存在；本复验不伪造新部署或对齐行。

## 二、逐条核验（对照 §4）

- §4.2 一运一终态：默认路径下成功写 `deploy-done`（`run.terminal` 置位），被拒/步骤失败由 `cmdDeploy` catch 写恰 1 行 `deploy-failed`（含 code/stage/targetCommit/previousCommit/rollback），健康失败写恰 1 行 `health-failed-rollback` 后 `run.terminal=true` 不重写。✓
- §4.3 默认开启与路径：`logPathOf` 省略 `--log` 返回 `${deploy}.deploy.log`（与 state 同级、部署树外）；`--log none` 返回 null；显式路径 `path.resolve` 兼容。✓
- §4.4 终态字段：`deploy-done` 为 `{ts, ...state}` 全量镜像，含 `deployedAt`/`targetCommit`/`health.pid`/`health.previousPid`/`health.ok`/`soakMs`/`gate.soakMs`；`--skip-restart` 的 pid/soak 为 null 且字段不缺失。✓
- §4.5 一致性判据：成功路径 ①–④ 由新测逐项断言（含 `0 ≤ ts-deployedAt ≤ 5000ms`）；失败路径 ⑤ `rollback.commit==state.targetCommit`、`log.ts>state.deployedAt` 由回滚测试断言。✓
- §4.6 写失败可见：`createDeployLog.append` 捕获异常、stderr 打 `[deploy:log] 写失败 <路径>：<原因>`、`--json` payload/错误对象带 `log:{path,error}`，部署仍 exit 0 且 state active（实测用例通过）。✓
- §4.7 调用面：`release.mjs` execute/rollback 本就不传 `--log`，现走默认；`ops/launchd`、`ops/multicompany`、`ops/release` README 与 USAGE/示例已同步；全仓无旧 `--log` 依赖调用。✓
- §4.8 读取入口：`deploy.mjs status` 只读输出 `log:{path,lastEvent:{event,ts,targetCommit,pid}}` 与 `live:{healthUrl,pid,pidStale}`；不写 state；healthz 不可达或 pid 一致时 `pidStale=false`，不一致=true。✓
- §4.9 历史不补录：旧 `~/Library/Logs/studio-next/deploy.log` 仅只读哈希用于首行 `channel-reopened` 声明（含旧路径、sha256、28 次未入流说明），无迁移/回填写入。✓
- §4.10 拆件：`deploy.mjs` 554 行（≤600）；新增 `deploy-events.mjs`(117)/`deploy-status.mjs`(120)/`deploy-runtime.mjs`(198)，职责为事件流/只读命令面/CLI 原语，非凑数；§4.10 指定的 `deploy-events.mjs` 已建。✓
- §4.11 语义/安全：`deploy-state.mjs` schema、state-first、health 门禁与回滚路径未改；diff 无主机绝对路径/密钥（precommit newHits=0）；旧部署日志不被改写。

## 三、验证证据（全部实跑）

- 回归：`node --test scripts/ops/deploy-log.test.mjs scripts/ops/deploy-multilabel.test.mjs scripts/ops/release.test.mjs` → **18 pass / 0 fail**（新增 6＋多 label 2＋release 10；含默认路径、none、显式、写失败、被拒、回滚、status/pidStale、channel-reopened）。
- v2 部署窗口：`vitest run --config vitest.v2.config.ts apps/daemon/test/v2/ops/deploy-window.test.ts` → **10 pass / 0 fail**（含 state-first、回滚、门禁、fence、check 只读）。
- 门禁：双 tsc（`tsc --noEmit`、`tsc --noEmit -p tsconfig.v2.json`）均 exit 0；`node scripts/guards/boundaries.mjs` PASS 0 违例；`node scripts/ops/precommit-gate.mjs` PASS 2/2（newHits=0，文档 6/6）。

## 四、A3 实测可执行性与残留

- `deploy.mjs status --deploy <部署树> --json` 可同时取 state、`log.path/lastEvent`、`live.pidStale`；新脚本首部署会创建 `<部署树>.deploy.log`（首行声明）并写 `deploy-done`，按 §7 取数步骤可执行；无 state/log 结构性不一致风险（`deploy-done` 在 state 写后落盘，回滚恢复旧 state 后写终态）。
- 回滚路径未被破坏：`--ref <旧 commit>` 仍走原逻辑，健康失败自动回滚部署树+state，新终态不重复。
- **残留（非阻断，操作注意）**：部署脚本自身升级须由**新工作区脚本**发起（`node <主仓>/scripts/ops/deploy.mjs deploy ...`，release CLI 亦调工作区同目录脚本）。若误用部署树内旧脚本部署新代码，该次运行不会产生新 log；需再用新脚本部署一次才能完成 A3 首次实测。runbook 示例已是主仓新脚本，本次未改生产。
- 轻微测试覆盖建议：deps/restart/多 label 失败终态仅由共享 catch 间接覆盖；`--deploy` 不存在等用法错误在日志创建前退出，不写终态（属用法错误，非部署运行）。
