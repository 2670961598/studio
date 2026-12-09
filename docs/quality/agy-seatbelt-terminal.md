# agy seatbelt 端子（sandbox-exec 包装）——验收标准 · 取舍 · 证据边界

> 状态：施工依据页（文档先行）。实现＝`AgyAdapter` 补 seatbelt 端子，照 `KimiAdapter`（task-104）
> 现成机制，**不新造机制**。契约 / 能力声明 / 成本镜像零漂移；登记不启用口径不变
> （`docs/quality/agy-adapter.md`）。
>
> 依据：docs/43-§五②（派发权限圈：seatbelt profile 落盘，可写白名单＝员工文件夹）、docs/20-§十五
> （BC-S2 尺寸阈「先拆后加」）、docs/91（撞阈拆件纪律：行数只降于代码搬出，禁注释折行）、
> v2/15 §一 SEC-FC-05（缺省最严；实际拦截未探＝按不支持处理，PRB-04 仍是机制面权威）、
> `packages/adapters/src/seatbelt.ts` 头注（嵌套 sandbox_apply 被拒 EPERM exit 71；网域 host 仅
> `*` / `localhost` 可表达）。

## 一、为什么要补

agy 子进程是**全权**（`--dangerously-skip-permissions`）。task-140 落仓时 agy 无 seatbelt 端子：
`BUILTIN_FACTORIES.agy` 用 `assertSeatbeltTerminal` 只做「显式放宽即拒收」，read-only 缺省照过——
但适配器拿不到 plan，`launch` **实际不包线**。即「缺省最严」对 agy 只是注册面名义：拒收了
workspace-write，read-only 的进程照样裸跑（PRB-04 前置登记的「实际圈定缺失」）。dsh / kimi 已有
端子，agy 补齐后五家中只剩 claude / codex 无端子（拒收放宽照旧）。

## 二、验收标准（逐条可机械断言；测试名见 §五）

| # | 标准 | 断言落点 |
| --- | --- | --- |
| 1 | `launch` 在 plan 在场时以 `/usr/bin/sandbox-exec -f <profile> -- <agy argv…>` 包装（`argv[0]`＝`SEATBELT_BIN`，路径写死防 PATH 劫持） | `agy-seatbelt.test.ts` ①：`agySeatbeltInvocation` 纯构造——`argv[0]` / `-f` / profilePath / `--` / 尾部逐项＝子 argv；与 kimi 端子同 plan 同文（仅多 agy 固定的 bind/inbound 两行＋段注，§四-7） |
| 2 | profile 落 `workspace/.seatbelt/`（`plan.profileDir` 可覆盖）；流尾 / kill / spawn 失败三条路径都清理，不留孤儿 | 同上 ①（profileDir、清理幂等）＋ `agy-seatbelt-wrap.test.ts`（①② 流尾、③ kill 两形、④ spawn 失败 / 落盘失败） |
| 3 | 写域＝daemon 传入的 `SeatbeltPlan.writeRoots`（read-only ⇒ 零 `(allow file-write*` 放行行）；网域按 `plan.outboundTcp`；`rpcEndpoints` 透传（照 kimi） | `agy-seatbelt.test.ts` ②：profile 文本断言（写根 subpath 逐根、`localhost:<port>` 回环放行、通配出口行、非回环 host 渲染期拒收；read-only 零放行）＋ `agy-seatbelt-wrap.test.ts` ①②（包线后落盘的 profile 全文快照） |
| 4 | 域内可写 / 域外被拒 | 环境自适应：宿主（可 apply）→ 真实 sandbox-exec 冒烟（`/bin/sh` 域内写成功、域外写非零退出且文件不落；read-only 包线下假 agy 跑完但报告写不进）；嵌套沙箱会话（apply EPERM exit 71）→ 证 fail-closed 面：子进程未起、无报告、终态 `进程退出码 71（…sandbox_apply: Operation not permitted）`、profile 已清理。**不 skip / todo / only / retry** |
| 5 | `BUILTIN_FACTORIES.agy` 不再调 `assertSeatbeltTerminal`；read-only / workspace-write 两档都绑 plan（照 kimi）；非法档 / 未授权放宽仍由 `seatbelt.ts` 的 `resolveSeatbeltGrant` 在**解析期**拒收 | `agy-seatbelt.test.ts` ③：`builtinResolver('agy', grant)` 可解析、产物是 `AgyAdapter`、经 `wireRegistry` 可注册；`tier:'off'`、无根、无 authorization、read-only 带根、相对根逐条拒收（subcause 精确）；claude / codex 同 grant 照拒；`agy-registry.test.ts` 同口径 |
| 6 | `detect()` 在 plan 在场时**先**跑 `detectSeatbeltBackend()`（先于 `--version` 探测，比 kimi 更前置：后端不可用不再起 CLI 探测进程），失败 gaps 明报 | `agy-seatbelt.test.ts` ④：嵌套 → `gaps=['seatbelt-nested-sandbox']` 且 CLI 未被探测（可达标的假 CLI 也被先拦）；宿主 → 版本面照常 |
| 7 | `model` / `printTimeoutSec` 经包装后原样到达子进程（`--model <名>`、`--print-timeout <n>s`），`ResultStats.model` 照回填 | `agy-seatbelt-wrap.test.ts`：`builtinResolver('agy')` 工厂产物（已包线）落 `agy-fake-report.json` 直证 argv |
| 8 | 两参构造（无 plan）＝不包线、不探测——既有 `agy-adapter.test.ts` 零改动语义 | 既有套件全绿 |
| 9 | 零回归：dsh / kimi / seatbelt 既有测试全绿；`tsc --noEmit`；`guard:boundaries`；文件 <600 行（拆后 ≤550） | §六 命令 |

## 三、设计（推荐实现）

- **构造**：`AgyAdapter(cmd, opts, seatbelt?: SeatbeltPlan)` 第三参（与 `KimiAdapter` 同位）。
  省略＝无 plan＝不包线不探测（直接构造不属注册面，dsh 判例）；注册面一律绑定
  `seatbelt ?? DEFAULT_SEATBELT_PLAN`（read-only 最严）。
- **launch**：子 argv（`[binary, ...buildAgyArgv(...)]`）与 env 先行构造——注入键拒收等结构错误发生在
  spawn 之前、profile 落盘之前；随后 `agySeatbeltInvocation(plan, childArgv, workspace, ticket, attempt)`
  生成 profile 并包装 argv；spawn 失败（未取得 pid）随手清理 profile。
- **detect**：plan 在场 → `detectSeatbeltBackend()` 不 ok 即 `{ok:false, gaps}` 返回（圈不住就不派）。
- **清理**：`stream()` 以 `try/finally` 收口（含消费方提前收流 / 异常路径）；`kill()` 在已落定分支与
  整组回收后各收一次（流未被消费时 kill 是唯一清理点）。
- **拆件**（BC-S2 / docs/91）：`agy.ts` 原已在阈边——
  - 新 `agy-seatbelt.ts`：`agySeatbeltInvocation` / `removeAgySeatbeltProfile`（照 kimi 的 `kimiSeatbeltInvocation`
    ＋ `cleanupProfile` 形）；
  - 终态合成三件（`terminalEvents` / `captureResultMeta` / `lastTurnEndUsage`）**原样搬出**到
    `agy-terminal.ts`（只搬不改：注释逐行保留，行为零漂移）；
  - `versionAtLeast` 原样搬到 `agy-argv.ts` 并改导出名 `agyVersionAtLeast`（与同文件 `AGY_MIN_VERSION` 同处；
    函数体逐字不变，`agy-argv.test.ts` 直证）。
  三件都不进 `index.ts`（agy-argv.ts / agy-json.ts / kimi-wire.ts 同例）；行数只降于代码搬出、零注释折行。
- **不做的**：不给 sandbox-exec 路径开注入口 / env 覆盖（PATH 劫持纪律）；不扩写域（agy 运行面
  HOME 写入见 §四）；不改 `assertSeatbeltTerminal` 报文（claude / codex 仍用它）。

## 四、证据边界与未证面（如实记）

1. **施工会话自身在 seatbelt 内**：`/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)'
   /usr/bin/true` → exit 71、`sandbox_apply: Operation not permitted`。真实 apply 面在本会话
   **不可验证**——验收 4 的宿主分支（域内可写 / 域外被拒）只能在未沙箱宿主上跑，本单施工时未跑，
   测试以环境自适应断言覆盖两种环境（嵌套分支＝fail-closed 面），不伪造绿。
2. **agy 运行面写根——派发侧已决定纳入（2026-12-09 制作人指示）**。
   - **原记录（2026-12-08）**：OAuth 凭据落 HOME 下（agy-adapter.md §三），令牌刷新 / 会话落盘要写 HOME——
     read-only 与 workspace-write（写根只含 workspace）都**不**放行 HOME 写；CLI 在写被拒时是降级运行还是失败，
     当时未证；端子不擅自把 HOME 加进写域（写域＝daemon 传入的 `writeRoots`），需真机探针后由派发侧决定。
   - **真机探针结论**（LEAD 宿主；任务单转述，builder 会话未复跑）：agy home＝用户主目录 `~/.gemini`
     （含 `antigravity-cli/`、`config/`）；本机**无** `~/.cache/antigravity*`；生产 daemon 以该用户运行。
     生产 agy 已跑通 6 单——写根不含 `~/.gemini` 时 turn 成功，但登录态 / 会话 / 摘要写入**非致命失败**。
   - **落法**：787 白名单唯一源 `workerDataRoots()` 追加 `~/.gemini`（canonicalize；与 `~/.dsh`、`~/.kimi-code`
     同列），现居 `apps/daemon/src/assembly/serveconfig/seatbelt-roots.ts`（原 serve/config.ts「787 F1/F2」整段原样
     搬出——config.ts 恰 600 行零余量，docs/91 撞阈拆件；导入面零改行）。**不设 env 口**：agy 是否读 home 覆盖 env
     （如 `AGY_HOME`）**未证**——仓内零依据，且子进程 env 是封闭允许集（`filterAgyEnv`），加即伪配置，故固定 HOME 下。
   - **授权**：制作人指示（2026-12-09）＝允许 worker 写**本用户** agy 登录态 / 缓存（本单目的）。白名单只管
     「daemon.yaml 能不能配」：实际写域仍须 daemon.yaml `seatbeltWriteRoots` 显式列 `~/.gemini`＋
     `seatbeltAuthorization` 留痕（787 fail-closed 不变）。**不得泛化**到 `~` 根或其它 ad-hoc 目录（`~/`、
     `~/.gemini-*` 同级名、随机目录、兄弟公司内同名 `.gemini` 一律拒——`seatbelt-company-roots.test.ts` 直证）。
   - **未改生产件**：本单不动 daemon.yaml / 契约 / 事件词——**纳入白名单≠已生效**，生效须运维侧在 daemon.yaml
     加根后重启（不属本单）。**回滚**：删去 `workerDataRoots()` 的 `~/.gemini` 一行即恢复拒启；已配该根的
     daemon.yaml 会 `not-whitelisted` 拒启，回滚须同步摘根。
   - **仍未证**：read-only 档零写根下 agy 的行为、内核面实际拦截（§四-4）。
3. **网域**：`outboundTcp` 缺省＝禁远程出口、`rpcEndpoints` 缺省＝dsh 宿主回环端点。agy 必须经代理
   （Google 域直连被拦）——派发侧须在 plan 里显式放行代理回环端口（`rpcEndpoints`，归一为
   `localhost:<port>`）与出口档（`outboundTcp`，如 `host:'*'` 通配——通配档语义由派发方自担），
   否则包线后的 agy 无网络＝auth 失败面。域名收口在 sandbox-exec 面不可表达（seatbelt.ts 头注）。
4. **机制面权威不变**：本单证明的是「profile 文本按档位收口＋包装 argv 到位＋清理不漏」；实际拦截
   能力仍以 PRB-04 为准（未执行前不得以本单宣称「已封死」）。
5. **宿主分支补证尝试（补测试轮；独立核证 `agy-seatbelt-terminal.review.md` 必改 3）**：本会话
   `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` → **exit 71**
   `sandbox_apply: Operation not permitted`——会话仍在 seatbelt 内。照跑
   `node node_modules/vitest/vitest.mjs run packages/adapters/test/v2/agy-seatbelt.test.ts` 只能走嵌套分支
   （⑤ 断言「退出码 71＋sandbox_apply＋profile 已清」如实成立），**宿主分支（域内可写 / 域外被拒、假 agy
   跑完但报告写不进）本轮仍不可证**——验收 4「未证」口径不改；须在未沙箱宿主实跑 §七 命令后回填 ⑤ 输出。
6. **补测试轮补证面（必改 1 / 2）**：`agy-seatbelt.test.ts` ② 增「`rpcEndpoints` 与渲染器缺省可分辨」
   （非缺省端点 → 仅 `localhost:7891` 行、无 13800；空数组 → 零回环行）；`agy-seatbelt-wrap.test.ts` ⑤ 增
   (a) 已退出未消费再 `kill()` → profile 已删、(b1) `for await … break` / (b2) 消费中抛错 → profile 已删，
   均以 `readdir(.seatbelt)` 为空断言。顺带如实记一条**既有、与本单无关**的观察（未固化为断言）：进程
   自然退出后才首次消费 `stream()` → stdout 为空、终态 bad-json（两参构造不包线同样复现）——不属端子
   清理面，是否立单另议。
7. **本地回环 bind/inbound（agy 起本地监听所需；profile 生成器 opt-in 参数 `allowLocalBind`）**：
   - **真机实证（LEAD 宿主，2026-12-08 20:19；任务单转述，builder 会话未复跑）**：直连 `agy -p … --output-format
     json` → SUCCESS「可用」（账号已登录，写 `~/.gemini/antigravity-cli`）；普通 profile（writeRoots＝workspace＋
     `~/.gemini`＋`~/.dsh`、`outboundTcp=*:443`）下 → `Failed to start: listen tcp 127.0.0.1:0: bind: operation not
     permitted`；追加 `(allow network-bind (local ip "localhost:*"))` → `listen: operation not permitted`；再追加
     `(allow network-inbound (local ip "localhost:*"))` → **SUCCESS「可用」（exit 0，tokens 9,285）**。即 `(deny
     network*)` 下 agy 起不来＝缺 bind **与** inbound 两面，缺一不可。
   - **落法**：`buildWorkerSeatbeltProfile` 增 `allowLocalBind?: boolean`——缺省 false，**不传者 profile 逐字节不变**
     （dsh / kimi / 派发回执 `dispatchSeatbeltProfile` 零回归）；true＝网域收口段末追加恰两行（＋一条 `;;` 段注），
     `(deny network*)` 基线与 `outboundTcp` 出口不动。`agySeatbeltInvocation` 渲染时**固定传 true**（端子内钉死、
     不进 `SeatbeltPlan`——不是派工授权面；read-only 档同样带）。仅 `localhost:*` 回环、**非对外监听**。写域不扩
     （端子只取 plan 的 `writeRoots`；agy 运行面 `~/.gemini` 进 787 白名单的口径见 §四-2）。
   - **builder 会话 smoke（2026-12-08；会话自身在 seatbelt 内）——「生成 profile → sandbox-exec → agy 单回合」
     未执行**：`/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` → exit 71 `sandbox_apply:
     Operation not permitted`；照下方命令实跑，`sandbox-exec -f <profile> -- agy …` 同样止于 exit 71（子进程未起，
     agy 未被调用）。**本会话只证到编译面**：同一 profile 跑 `sandbox-exec -f <profile> /usr/bin/true` → status 71、
     无 signal、**非 65**（编译过＋嵌套 apply 被拒；同环境坏 profile＝65，可分辨）。内核面「bind/inbound 实际
     放行」在本仓测试内**未证**，现仅凭上条宿主实证；§四-4「机制面权威不变」照旧。
   - **待宿主（未沙箱）补跑**（仓根执行；预期 exit 0＋`"status":"SUCCESS"`；写域照宿主实证形）：

     ```sh
     WS="$(mktemp -d)"
     node --input-type=module -e '
       import { writeFileSync } from "node:fs"; import { homedir } from "node:os"; import { join } from "node:path";
       import { buildWorkerSeatbeltProfile } from "./packages/adapters/src/seatbelt.ts";
       const ws = process.argv[1];
       writeFileSync(join(ws, "worker-agy.sbpl"), buildWorkerSeatbeltProfile({
         writeRoots: [ws, join(homedir(), ".gemini"), join(homedir(), ".dsh")],
         outboundTcp: [{ host: "*", port: 443 }], allowLocalBind: true, label: "smoke/agy-local-bind" }), "utf8");
     ' "$WS"
     /usr/bin/sandbox-exec -f "$WS/worker-agy.sbpl" -- agy -p "只回复两个字：可用" --output-format json; echo "exit=$?"
     ```

## 五、关键文件索引

| 文件 | 角色 |
| --- | --- |
| `packages/adapters/src/agy.ts` | 适配器本体：第三参 plan、launch 包装、detect 前置探测、流尾 / kill 清理 |
| `packages/adapters/src/agy-seatbelt.ts` | 端子纯构造（profile 落盘＋argv 包装）与 profile 清理；渲染固定传 `allowLocalBind: true`（§四-7） |
| `packages/adapters/src/agy-terminal.ts` | 终态事件合成（自 agy.ts 原样搬出） |
| `packages/adapters/src/agy-argv.ts` | 既有纯函数件；本单只接收 `agyVersionAtLeast`（自 agy.ts 原样迁出） |
| `packages/adapters/src/agentconfig.ts` | `BUILTIN_FACTORIES.agy` 绑 plan；claude / codex 仍 `seatbelt-unenforceable` |
| `packages/adapters/src/seatbelt.ts` | 既有机制：`buildWorkerSeatbeltProfile` / `seatbeltArgv` / `resolveSeatbeltGrant`；后增 opt-in 参数 `allowLocalBind`（缺省不改文，§四-7） |
| `packages/adapters/src/dsh/basics.ts` | 既有 `detectSeatbeltBackend()`（不改） |
| `packages/adapters/test/v2/agy-seatbelt.test.ts` | ① 纯构造 / ② profile 文本 / ③ 注册面 / ④ detect 顺序 / ⑤ 真实 sandbox-exec 环境自适应（零 mock） |
| `packages/adapters/test/v2/agy-seatbelt-wrap.test.ts` | 包线后的端到端：①② 旗标透传与流尾清理 / ③ kill 两形 / ④ 失败路径（`seatbeltArgv` 的 `argv[0]` 换成直通假件） |
| `packages/adapters/test/fake-cli/fake-sandbox-exec.mjs` | 直通假 sandbox-exec：核对 `-f <profile> --` 形状、落 profile 全文快照、原样拉起子进程、继承 stdio、随子进程退出码退出 |
| `packages/adapters/test/v2/agy-registry.test.ts`、`agy-adapter.test.ts`、`agy-argv.test.ts` | 既有断言随行为更新（见 §二 5 / 8；`agy-adapter` 的 patches → argv 用例改走两参直构，工厂产物的包线版归 wrap 件） |

测试 seam 说明：真实二进制路径写死、无注入口，故「包线后的端到端」用 vitest `vi.mock` 只换
`seatbeltArgv` 返回数组的 `argv[0]`（其余位原样），且只在该测试文件内——真实 sandbox-exec 用例
所在文件零 mock。

测试强度核对（施工时逐项变异后跑新两件，均已复原）：去掉流尾清理 → 3 件红；去掉 kill 路径清理 →
③ 无消费方红（有消费方形仍绿＝流尾 finally 独立兜住）；去掉 detect 前探 → ④ 红；工厂不绑 plan →
6 件红。即每条清理路径、探测顺序、plan 绑定都有独立能红的断言。

## 六、备选方案（均不推荐）

- **A. 保留 `assertSeatbeltTerminal`，只包 read-only**：workspace-write 继续拒收，read-only 才包线。
  不推荐——agy 是改文件的执行体（全权＋`--add-dir workspace`），零写域下只能问答；端子做一半，
  注册面仍对合法授权的放宽报 `seatbelt-unenforceable`（有端子却拒收＝假缺口），与 dsh / kimi 不一致。
- **B. 临时降级为 read-only 旁路**（用户明确不推荐）：维持现状——read-only 名义放行、实际不包线，
  workspace-write 拒收。不推荐——「临时」旁路没有回收点，全权进程继续裸跑，PRB-04 登记的
  实际圈定缺口不收敛；且 detect 不探测后端，圈不住也照派。
- **推荐：本实现**——两档都绑 plan（照 kimi），写域 / 网域全部来自 daemon 传入的 plan，后端不可用
  fail-closed；不新造机制、不改契约。

## 七、验证命令

```
node node_modules/vitest/vitest.mjs run packages/adapters/test/v2/agy-adapter.test.ts packages/adapters/test/v2/agy-registry.test.ts packages/adapters/test/v2/seatbelt.test.ts
node node_modules/vitest/vitest.mjs run packages/adapters/test/v2/agy-seatbelt.test.ts packages/adapters/test/v2/agy-seatbelt-wrap.test.ts
node node_modules/typescript/bin/tsc --noEmit
node scripts/guards/boundaries.mjs
```

结果（退出码、用例数、环境分支）随施工报告记录，本页不固化易变计数。
