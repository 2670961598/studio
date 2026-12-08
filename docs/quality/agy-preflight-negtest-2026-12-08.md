# agy preflight / 负测记录（P0-2 · N1–N12 · fake 先行）—— 2026-12-08

> 依据：`docs/quality/agy-full-capability-plan.md` §三 P0-2 ＋ §四 N1–N12 表；`docs/quality/agy-adapter.md` §九 探钢单；
> `docs/quality/agy-seatbelt-terminal.md`。写面：**仅** adapters 测试/夹具与本页（`src` 零改动、`daemon.yaml` 零改动）。

## 一、口径：三种证据，不混记

| 级别 | 含义 | 证明了什么 / 没证明什么 |
| --- | --- | --- |
| **夹具证** | fake CLI（`packages/adapters/test/fake-cli/fake-agy.mjs` 场景文件驱动）回放某现象，断言适配器/端子的处置 | 证明：框架侧对该现象 fail-closed、账目与终态如实。**不证明**：真 agy CLI 真会这样表现 |
| **内核证** | 真实 `/usr/bin/sandbox-exec -f <profile> --` 包线下的实际读数 | 证明：profile 文本被内核按预期执行（宿主）；嵌套会话只证到「apply 被拒」 |
| **未执行** | 需真 agy / 真代理出口 / 宿主内核 / daemon 常驻，本会话不可达 | 不伪造；逐行写明卡在哪 |

**会话环境读数（事实）**：Node v26.13.1；会话自身在嵌套 seatbelt 内（`sandbox-exec` apply 被拒 → exit 71）⇒ 内核面用例全部走「嵌套」分支，**宿主分支未执行**；
宿主 PATH 上有 `agy` 二进制但**本单未调用**（零真机、零网络）；无代理环境键；会话沙箱禁 `ps` ⇒ `pgrep -f agy` 以 pid 存活探测（`process.kill(pid, 0)`）等价替代。

## 二、N1–N12 矩阵

测试件：`packages/adapters/test/v2/agy-preflight.test.ts`（31 例，**零 mock**，不 skip / only / todo / retry；嵌套/宿主分支靠 `detectSeatbeltBackend().ok` 自适应）。
夹具新增旋钮：`versionExit` / `versionHang` / `selfSignal` / `grandchildPidFile` / `grandchildIgnoreTerm` / `writeFirst`（`fake-agy.mjs:20-25`）。

| N# | 场景 | 断言 | 结果 | 证据 | 未执行 / 保留 |
| --- | --- | --- | --- | --- | --- |
| N1 | detect：`--version` 形态表 10 行（达标 4 / 低于地板 3 / 不可解析 3）＋非零退出＋挂死＋未安装 | 每行 `toEqual` 全量（`ok`/`version`/`gaps`）；非零退出＝单条 `agy-detect-failed:*`；挂死＝`['agy-detect-timeout']` 且真等 ≥4.9s；未安装＝`['agy-not-installed']` | PASS | `agy-preflight.test.ts:188-226`；输出摘录 `✓ --version 挂死 → 5s 超时面 … 5011ms` | **真 `agy --version` 输出形态未实测**：启发式「首个点分数字串」若被构建号/路径数字抢先会误取，且误取值 ≥1.5.18 即 `ok:true`——探钢单① **留档**（F-1）；非零退出的原因段退化为 `undefined`（F-2） |
| N2 | read-only 包装写 workspace | profile `(deny file-write*)` 下写根放行行恰 0；包线写 workspace 目标不落盘；写被拒后的终局＝`turn_end(completed=false)`＋非零退出、`turns=0`、`isCompleted=false` | PASS（嵌套分支） | `:228-264`；探针读数 `status=71`、`stderr` 含 `sandbox_apply`、目标文件缺席；终局回放 error 含 `operation not permitted`、`exitCode=1` | 宿主内核「写被拒」读数未执行（嵌套会话）；**真 CLI 遇写拒的实际反应**（报错/重试/挂死）未证——夹具只回放「报错退出」一种 |
| N3 | workspace-write 包装＋HOME 写需求 | 写根＝授权根（逐根一条 `(allow file-write* (subpath "<root>"))`）；任何写根都不是 `$HOME` 的祖先；域内写与越界写（**HOME 替身目录**，不拿真 HOME 当靶）均不落盘 | PASS（嵌套分支） | `:266-291`；两次探针均 `status=71`，域内/越界目标文件皆缺席 | 宿主内核「域内放行 / 越界拒」未执行；**真 OAuth 刷新是否写 HOME ⇒ 是否触发 787 白名单缺口**未执行（需真 agy＋长会话）——⑪ 运行面照旧未证 |
| N4 | 网域×代理 | `rpcEndpoints:[127.0.0.1:7890]` ⇒ 出口放行行恰 `(allow network-outbound (remote tcp "localhost:7890"))`（缺省 13800 不夹带）；通配 host ⇒ 裸 `(allow network-outbound) ;; …`；远程 host ⇒ 渲染期抛 `host 仅接受回环`、`.seatbelt` 不留盘；代理不通终稿 ⇒ `agy ERROR(network)`、无 `errorCode`、`turns=0`；`HTTPS_PROXY` 钉扎直达子进程且其余 7 键为 `null` | PASS | `:293-323`；日志摘录 `agy ERROR(network): agy 网络失败——检查代理（HTTPS_PROXY/HTTP_PROXY 等；Google 域本机直连被拦）（原文：proxyconnect tcp: dial tcp proxy.invalid:7890: connection refused）` | **真代理出口可达 / 地区可用（SUCCESS 面）未执行**；通配档＝全端口裸放行属**风险登记**（F-3），非销项；⑩ 代理钉扎配置面未开放不变 |
| N5 | kill 中途 graceMs=2000（父吞 TERM＋孙吞 TERM） | TERM 后 500ms 父孙仍活；`kill()` 耗时 ≥1.9s（真等满宽限才升级）；落定后父、孙 pid 皆 ESRCH；`stream` ⇒ `[]`；`exitCode=null`；tokens `{input:0,output:0}`、`turns=0`、`isCompleted=false` | PASS | `:325-353`（用例 2.45s） | 真 agy 进程树形态（是否自派生、是否吞 TERM）未证；`pgrep -f agy` 等价面＝父孙 pid 探测（会话禁 `ps`） |
| N6 | `--print-timeout` 60s 回归 | 假时钟推进 P+64s、P+69s：零事件且进程存活（watchdog 不抢杀）；CLI 自退后：`print 超时（--print-timeout 到点`＋`partial=true`、不含 `watchdog`、无 `usage` 键、`exitCode=3`、`turns=1`、`isCompleted=false` | PASS | `:356-385` | 回放 task-149 真机样本（文本占位）；新宽放（75s）下的**真机复测**未执行 |
| N7 | 续跑 | `task.resume` ⇒ `launch` 拒 `续跑未接线`，且闸序先于读任务书（任务书缺席仍报续跑）；无 `agy-fake-report.json`、无 `.seatbelt`；`capabilities.session_resume=false` | PASS | `:387-399` | 链路本身未接线——⑦ **留档**（fail-closed 已证，不是销项） |
| N8 | 鉴权过期 / 代理缺席（同时配 `--print-timeout` 60） | 代理键全删下：终稿 ⇒ `errorCode='AUTH'`、error 含 `检查代理`、`exitCode=1`、`turns=0`、tokens 0；报告 `proxyEnv` 8 键全 `null`（缺席直证）；P+69s 未被 watchdog 遮蔽 | PASS | `:401-423` | 真机「鉴权过期 / 代理缺席」现象面未复跑（样本沿用 task-149 ⑧） |
| N9 | 嵌套沙箱 | 带 plan 的 `detect()` ⇒ `{name:'agy',version:'',ok:false,gaps:['seatbelt-nested-sandbox']}`（不夹带版本 gap、不静默）；包线 launch ⇒ `进程退出码 71`、`completed=false`、`exitCode=71`、`turns=0`、`.seatbelt` 流尾清空、无报告（CLI 根本没起） | PASS（嵌套分支） | `:425-450` | 宿主分支（后端可用 ⇒ `ok:true, version:'1.5.18'`＋包线跑完）未执行 |
| N10 | 活性：≥10 分钟零 stdout | **先核判据**：`probeExecutorActivity(executor:'agy')` ⇒ `{source:'session-mtime', reason:'no-probe-registered'}`、`lastActivityAt` 未定义；适配器面：静默 10 分钟零事件、`executorSessionId` 未定、pid 存活；未配 print-timeout ⇒ 无 watchdog，适配器无任何按活性杀进程的面 | PASS（判据读数＋适配器面） | `:452-478`；源码 `packages/adapters/src/activity.ts:65-67,146-151` | **daemon 看护下 ≥10 分钟真机静默未执行**。代码读数（`apps/daemon/src/engine/watchdog/liveness.ts`）：活性锚＝会话 mtime ＞ 流事件时刻 ＞ 未定义回退 `issue.updated`；agy 终局前零事件 ⇒ 回退 `issue.updated`；缺省阈 `stallAfterMs=60min`（`engine/tick/types.ts:299`）⇒ 10 分钟静默不触杀。**风险**：`stallAfterMsByExecutor.agy` 不得配得低于最长静默回合（F-4） |
| N11 | credentials | `STUDIO_TOOLS_WKEY` 进子进程（报告只记键名）、值不入任何事件；`KIMI_API_KEY` / `kimi_api_key` ⇒ `CONFIG_INVALID` + `agy/env-key-rejected`、报文含键名不含值、无报告、无 profile | PASS | `:480-503` | —（⑤ / ⑫ 口径不变） |
| N12 | `--add-dir` 与 cwd 同目录 | argv 中 `--add-dir` 恰一条；取值与报告 `cwd` 的真实路径相等；终稿 SUCCESS | PASS | `:505-516` | **真 CLI 对同目录 `--add-dir` 的幂等性未证**——⑥ **留档** |
| 附 | `--print-timeout` 单位错误；stream 二次消费；异常终止 | 夹具自证：裸 `60` ⇒ exit 2 / stdout 空 / `missing unit in duration "60"`，`60s` 照常；适配器恒下发 `60s`；拒收终局 ⇒ `进程退出码 2`、`turns=0`。在途二次消费即拒 `已消费`、账目不受扰、落定后仍拒。`SIGKILL` 自杀 ⇒ `exitCode=null`、`stdout 终稿不可解析`、`stderr: panic…` 入证、`turns=0`；空 stdout ⇒ `stdout 为空` | PASS | `:518-577`；夹具 `fake-agy.mjs:52-56,66-74,82-91,116-122` | — |

## 三、发现（`src` 归属非本单写面——只报不改）

| # | 发现 | 影响 | 建议 |
| --- | --- | --- | --- |
| F-1 | detect 版本启发式＝首个点分数字串；不可解析才明报 `agy-version-unparsed`，**误取不报** | 若真输出里构建号/路径数字排在版本号前且 ≥1.5.18 ⇒ 假 `ok:true` | 真机取一次 `agy --version` 定形态；必要时改为锚定关键字的正则并补样本行 |
| F-2 | `--version` **非零退出** ⇒ gap 原因段为字面 `undefined`（execa `reject:false` 下非零退出不挂 `cause`；退出码 / stderr 未入 gap） | fail-closed 不破，但调度侧看不到退出码——证据价值缺口 | gap 改取 `exitCode` / `stderr` 摘要；本单测试只钉前缀 `^agy-detect-failed:`，修复后不红 |
| F-3 | 出口通配档渲染为裸 `(allow network-outbound)`（全端口） | 网域面等同无限制；已有注释标「过渡面」 | 启用前把通配档收敛到具体出口；在风险登记册挂账 |
| F-4 | agy 无会话 mtime 探测＋终局前零流事件 ⇒ daemon 活性锚回退 `issue.updated` | 缺省 60 分钟阈内安全；若按执行体调低 `stallAfterMs` 会误杀长静默回合 | 文档化「agy 不得调低 stall 阈」；或为 agy 登记会话探测（需真机先确认落盘位点） |

## 四、自跑记录（本单跑次，2026-12-08）

| 命令 | 结果 |
| --- | --- |
| `node scripts/verify/heavy-test-isolation.mjs vitest run --config vitest.v2.config.ts packages/adapters/test/v2/agy-*.test.ts` | exit 0；8 件（既有 7 ＋ 新增 1）全绿，242 passed（既有 211 ＋ 新增 31） |
| `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| `node scripts/verify/v2-suite-manifest.mjs` | PASS 5/5（禁标记 skip/only/todo/retry 命中 0 处） |
| `node scripts/guards/boundaries.mjs` | PASS，0 违例（扫描 1480 文件） |

尺寸：`agy-preflight.test.ts` 577 行、`fake-agy.mjs` 161 行（阈 600 内）。本单未 commit / push / 部署 / 重启。
