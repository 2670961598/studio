# agy 适配器（Antigravity CLI / Gemini 源）——登记不启用（team task-140；task-147 落仓前置已落）

> **状态：登记不启用。** 适配器、工厂表、ENU-88 值集已落；`registerBuiltins(createRegistry())` 缺省仍恰四家
> （dsh/claude/codex/kimi，default=dsh）。task-147（2026-11-27）补齐落仓前置：ENU-88 主表登记（v2/09 §二；提案
> `sentinel-logs/提案-ENU88-执行器枚举新增agy-2026-11-27.md`）、契约冻结件重冻结（§九）、env 三道闸加固（§四）、
> daemon `tierExecutors` / `primaryExecutor` 校验改引契约值集（§七）。两单**均未改** models.yaml / daemon.yaml /
> agent.yaml 任何生产文件，未新增依赖，未发起任何真实 agy 调用。
>
> **task-149（2026-11-28）真机 E2E 回放修复四处**（v1.5.18，经代理出口，纯生产路径——`--print-timeout` 下发带单位
> `<n>s`：裸数字被 Go duration 解析拒收 exit 2；print 超时面用量口径：残稿面标 `partial=true`、usage 全 0 按「未上报」
> 不伪造零账；无有效模型回合的失败面 `turns=0`；stdout 多字节 UTF-8 跨分片统一解码）。watchdog 宽放 4s→75s（§六）。
> 仍**登记不启用**；未改契约 / 事件词表 / models.yaml / daemon.yaml。
>
> **seatbelt 端子（2026-12-08）**：照 kimi task-104 现成机制补齐——注册面产物一律带 SeatbeltPlan（缺省 read-only），
> launch 以 `sandbox-exec -f <profile> --` 包装，写域/网域全由 daemon 的 plan 给定；workspace-write 可解析可注册。
> 未改契约 / 能力声明；真 agy CLI 在 seatbelt 下的运行面与内核面拦截**均未证**——验收标准、证据边界与被否备选见
> `docs/quality/agy-seatbelt-terminal.md`（§九 ⑪）。
>
> **`proxy-env` 配置面（2026-12-13）**：agent.yaml `executors.<agy 登记位>.patches.proxy-env` 开放为代理钉扎位（Google 域本机直连被拦，
> 宿主 env 不保证带代理键时生产无配置面可写；LEAD 手工沙箱实测：放行 `localhost:7897` 出口＋`HTTPS_PROXY` 后 agy 回 **429 额度错**
> ＝OAuth 已通、只差额度）。形状＝引号包裹的 JSON 对象字符串，只收代理四键大小写两形；URL 值须 http(s) 且**不带口令**（§九 ⑩
> 的口令疑虑按「带 `user:pass@` 即拒」闭合），坏形状 `CONFIG_INVALID` fail-closed。**未改任何生产 yaml / 契约 / schema**；
> 用法与 daemon.yaml 出口片段见 §七；fake 夹具已证，真机经 agent.yaml 钉扎的端到端**未执行**（额度恢复后补）。
>
> 依据：docs/18-§一（executor 四原语＋detect 三态）、docs/17-§6（收割口径：终态事件＋非空输出）、
> docs/25-§二/§3.1（TaskBrief.credentials 短命按单凭据；usage 归一）、docs/43-附录A-1（env 白名单）、
> docs/20-§十五（BC-S2 尺寸阈「先拆后加」）、docs/v2/07 §一（选择链：选择不是授权）。
>
> **证据边界**：本页「行为」一栏全部由 fake agy 夹具测试背书（§八）；「真 CLI 面」有三层——task-140 事实单的
> 实测样本、对 v1.5.18 安装包的**只读静态核对**、task-149 真机 E2E（§二）——分层列在 §二，未证面见 §九。

## 一、目的与定位

把 agy 接成第五家 executor：与四家同构的四原语（launch / stream / resultStats / kill）＋ detect 三态，
使其可经 agent.yaml 登记、被 resolver 解析、过选择链闸；**启用与否归装配面**，登记本身零行为漂移。

代码地图（分片文件不进 `index.ts`，kimi-wire.ts 同例）：

| 文件 | 职责 |
| --- | --- |
| `packages/adapters/src/agy.ts` | 适配器本体：伴生状态、launch（seatbelt 包线接线）、单对象终稿消费、watchdog、kill 升级链 |
| `packages/adapters/src/agy-argv.ts` | 纯函数：缺省命令、版本地板与地板比较 `agyVersionAtLeast`、env 三道闸（宿主封闭允许集／注入通道封闭枚举／高危拒收终检；合成入口 `buildAgyEnv`）、argv 组装 |
| `packages/adapters/src/agy-json.ts` | 纯函数：终稿解析、失败分类、脱敏、stderr `AGY_ERROR` 行摘要 |
| `packages/adapters/src/agy-terminal.ts` | 纯函数：终态事件合成（`terminalEvents` / `lastTurnEndUsage`；自 agy.ts 原样迁出，行为零漂移） |
| `packages/adapters/src/agy-seatbelt.ts` | seatbelt 端子（照 kimi）：`agySeatbeltInvocation`（profile 落盘＋`sandbox-exec -f … --` argv 包装，写域/网域全取自 SeatbeltPlan）、`removeAgySeatbeltProfile`；见 `docs/quality/agy-seatbelt-terminal.md` |
| `packages/adapters/src/patches.ts` | agent.yaml `patches` 家族专属解析：`agyOptionsFromPatches`（`model` / `print-timeout-sec` / `proxy-env`）；`dshModelFromPatches` 自 agentconfig.ts **原样迁出**（引用路径经 re-export 保持不变） |
| `packages/adapters/src/agentconfig.ts` | `BUILTIN_FACTORIES.agy`（第三参绑定 `seatbelt ?? DEFAULT_SEATBELT_PLAN`，有端子不再经 `assertSeatbeltTerminal`）、resolver 可达；`overrides` 点名 agy 结构拒收 |
| `packages/contract/src/records/asset.ts`、`ports/executor.ts` | ENU-88 值集与 `ExecutorFamily` 加 `agy` |
| `packages/adapters/test/fake-cli/fake-agy.mjs` | 假 agy：按场景回放 stdout/stderr/退出码/挂起，落 `agy-fake-report.json` 直证 argv/env |
| `packages/adapters/test/fake-cli/fake-sandbox-exec.mjs` | 直通假 sandbox-exec：核对 `-f <profile> --` 形状、落 profile 全文快照、原样拉起子进程；仅 `agy-seatbelt-wrap.test.ts` 经 vi.mock 换 argv[0] 使用（真实二进制路径写死，无注入口） |

能力声明（配置镜像须逐字段一致，漂移即 `agentconfig/cap-drift`）：

| 能力 | 值 | 取舍 |
| --- | --- | --- |
| `budget_cap` | false | CLI 无预算帽旗标；预算管控走框架断路 |
| `cancel_turn` | false | 无单轮取消原语，只能整进程 kill |
| `session_resume` | false | `--conversation`/`--continue` 存在但续跑链路未实测——按不支持；`task.resume` 传入即抛（fail-closed） |
| `agents_md` | `append_system_prompt` | 唯一已证通道：AGENTS.md 全文拼进 `-p`；`native` 不注入（未证）；`user_level` 无 env 面 → `CONFIG_INVALID/agy/agents-md-channel-unsupported` |
| `cost_native` | false | 终稿有 tokens 无成本 → cost 恒 `{usd:0}`（订阅制 0 边际成本，Kimi 同口径），价目折算待批 |

## 二、事实源分层

| 层 | 内容 |
| --- | --- |
| **实测**（task-140 真机探针，v1.5.18） | headless 正常收尾在 stdout 打一份 JSON：成功 `{status:"SUCCESS", response, conversation_id, duration_seconds, num_turns, usage}`，失败 `{status:"ERROR", error}`；样本 usage：input 12297 / output 121 / thinking 119 / cache_read 0 / total 12418（thinking 已含在 output 内）；`--model "Gemini 4 Neon (High)"` 可用；`--mode auto` 当前账号不可用（warning 后回退 default）；无代理即 auth 失败；错误样本见 §五 |
| **静态核对**（v1.5.18 安装包字符串表，未调用） | headless 缺省超时由 5min 改为无上限，除非给 `--print-timeout`；到点自退＝退出码 3 ＋ stderr `AGY_ERROR` 行（点名被终止任务）＋ `[agy] print timeout after …` 行；结果带可选 `finished_reason`（`print_timeout` / `interrupted` / `error`）；`--mode` 在 headless 不受支持；二进制引用 `GEMINI_API_KEY` 路由与 `ALL_PROXY`/`all_proxy` |
| **真机 E2E**（task-149，v1.5.18 经代理出口） | `--print-timeout` 是 Go duration：裸数字 `60` 被拒（exit 2、stdout 空、stderr `invalid value "60" for flag -print-timeout: time: missing unit in duration "60"`），`60s` / `900s` 接受。print 到点自退＝exit 3 ＋ stdout `{status:"ERROR", finished_reason:"print_timeout", response:<残稿>, num_turns:1, usage 全 0, duration_seconds}` ＋ stderr `AGY_ERROR:{"status":"DEADLINE_EXCEEDED","reason":"print_timeout","retryable":false}`（静态核对的到点形属实；残稿形与 ERROR 同屏）；print 计时器自「sending message」起算，落在 spawn 后约 5.3–6.4s，到点后约 1.5s 自退。斜杠命令 `/usage`＝`status=SUCCESS`＋`num_turns:0`＋usage 全 0（配额文案：周/五小时窗口剩余百分比＋重置时刻）。鉴权过期且令牌刷新偶发网络失败时，CLI 落入 60s 交互等待后报 `authentication failed or timed out`（实测一次；无旗标可关）。短问答与工作区写文件（`append_system_prompt` 通道）各 1 回合收终稿，usage 含 `cache_read` |
| **未证** | 见 §九 探钢单（`--version` 输出形态、env 白名单充分性、API-key 路由、`--add-dir` 幂等、续跑链路、额度数值） |

## 三、鉴权 · 代理 · 模型 · 额度

- **鉴权**：凭据走本机 OAuth（安装后 `agy` 交互登录一次，落在 HOME 下本机文件），**无已证的 env 凭据面**。
  detect 只探版本不发网（鉴权失败在首跑以 `errorCode: 'AUTH'` 明报）。宿主的 `GEMINI_API_KEY` / `GOOGLE_API_KEY`
  不透传（允许集外；API-key 路由未证）。凭据键不交叉且比对**大小写不敏感**（task-147）：`GEMINI_` / `GOOGLE_` /
  `ANTIGRAVITY_`、`ANTHROPIC` / `OPENAI` / `CLAUDE` / `CODEX`、`DEEPSEEK_` / `GLM_` / `KIMI_` / `DSH_` 前缀键与
  凭据形后缀键（`*_API_KEY` / `*TOKEN` / `*SECRET` / `*PASSWORD`…）经注入通道出现或混入合并 env →
  `CONFIG_INVALID/agy/env-key-rejected`（只报键名，值不入账）。
- **代理（硬依赖）**：Google 域本机直连被拦，**detect 与 launch 都带代理**。来源有二：daemon 宿主 env 的
  `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/`NO_PROXY`（大小写两形，经白名单放行）或构造选项 `proxyEnv` 钉扎。
  代理**出口地区**还须受支持（实测非美出口报 `location not supported`）。
- **模型**：`--model <名>` 透传自然语言串（实测如 `"Gemini 4 Neon (High)"`），未配则走 CLI 缺省；配置名回填
  `ResultStats.model`（终稿无 model 字段——不是 CLI 上报值）。`agy-<tier>` 名可解析，但 models.yaml 未登记
  agy 源，档位**不映射**模型。
- **额度**：订阅请求额度（实测口径约 1500 次/日，**待实测确认**）；额度/限速文案 → `errorCode: 'EXTERNAL_RATE_LIMIT'`。

## 四、argv / env 设计

```
agy -p '<任务书全文>' '\n\n--- AGENTS.md ---\n<AGENTS.md 全文>'   # append 通道时拼接
    --output-format json --dangerously-skip-permissions
    [--model '<名>'] [--add-dir <task.workspace>] [--print-timeout <n>s]
```

- 位置参数序固定：`-p` 任务串 → `--output-format json` → `--dangerously-skip-permissions` → `--model` →
  `--add-dir` → `--print-timeout`。**永不下发 `--mode`**（`--mode auto` 实测不可用；headless 亦报不支持）。
- `cwd = task.workspace`，`stdin: ignore`，`stdout`/`stderr` 走管道，`reject: false`（退出码只记录不抛），
  `killDescendants: true`（kill 信号直达整组），`forceKillAfterDelay: false`（升级链自持，契约 graceMs 才是宽限）。
- **env = 宿主封闭允许集 ∪ proxyEnv ∪ task.credentials**（唯一合成入口 `buildAgyEnv`），且 `extendEnv: false`
  （否则 execa 缺省并入宿主全量 env）。**三道闸**（task-147 加固；语义＝封闭允许集＋封闭枚举＋高危拒收，
  **与 dsh 凭据键域闸不同型**——多出合并后终检、比对大小写不敏感）：
  - ① 宿主允许集（`filterAgyEnv`：键 lower-case 后比对，原样收录）：`PATH` `HOME` `LANG` `TZ` `TMPDIR` `LC_*` ＋
    代理键（`HTTPS_PROXY` `HTTP_PROXY` `ALL_PROXY` `NO_PROXY` 及小写镜像）；其余宿主键一概不透传。理由：`agy` 是
    bash 包装 → Go 二进制，用户目录/临时目录只读 HOME/TMPDIR，OAuth 凭据在 HOME 下。
  - ② 注入通道封闭枚举（`assertAgyInjectKeys`）：`proxyEnv` 只收代理键八个字面形态（`Https_Proxy` 这类混合
    大小写写了不生效的形态同拒），`task.credentials`（v1.4 短命按单凭据）只收 `STUDIO_TOOLS_WKEY`；枚举外键
    `CONFIG_INVALID/agy/env-key-rejected`、子进程不起，值不记录不打印。`HOME` / `PATH` / `NODE_OPTIONS` / `DYLD_*` /
    `SHELL` / 各家凭据键经通道出现即拒——**不设「经 proxyEnv 补键」旁门**。
  - ③ 高危拒收终检（`assertAgyEnvSafety(env, 宿主基准)`：合并后兜底，fail-closed）：键 lower-case 后命中拒收表
    （加载器/解释器注入键、Gemini/Google 凭据键、他家执行体凭据/配置键、凭据形后缀）即拒；`HOME` / `PATH` 逐字节
    核对仍是宿主原值（漏传基准按空基准判——HOME/PATH 在场即拒）。verifier 12 例探针（含大小写变体）三道闸全拒。
  - ⚠ 子进程是全权（`--dangerously-skip-permissions`）：任务书 credentials 注入即对模型工具可见——agy 缺省无
    env 凭据面，**生产不应向 agy 任务注入 credentials**。seatbelt 端子已补（注册面产物缺省 read-only 写域零放行，
    放宽须 `tier:'workspace-write'`＋绝对路径根＋authorization 留痕），但内核面**实际拦截未证**（PRB-04）——本条警示不变。
- 构造选项（`AgyAdapterOptions`）：`model`（非空单行）、`printTimeoutSec`（**正整数秒**：下发 `--print-timeout <n>s`；
  0 / 负数 / 小数 / 非安全整数 → `CONFIG_INVALID/agy/option-invalid`，构造期与 argv 组装期双检——不静默丢弃，
  `0s`＝等到完成，等于悄悄撤掉钉下的超时）、`proxyEnv`（形状坏＝非对象/
  数组/值非字符串 → `CONFIG_INVALID/agy/option-invalid`，报文只带键名与类型不带值；非代理键 → 构造期即
  `agy/env-key-rejected`，不起子进程）。agent.yaml
  `patches` 只认 `model` / `print-timeout-sec` / `proxy-env`，形状坏即 `CONFIG_INVALID/agentconfig/agy-patch-shape`
  （键在封闭枚举外＝`agy/env-key-rejected`；报文只带键名不带值——配置写了没生效比报错更难查；`proxy-env` 形状见 §七-1）。

## 五、终稿解析与错误分类

非流式：`stream()` 全量缓冲 stdout 至 EOF、等子进程落定后一次性 yield（终局前消费方看不到事件——形态固有，
不伪造 step 事件）。`stream()` 一会话只许消费一次。

| 终稿 | 归一事件 | `completed` | 备注 |
| --- | --- | --- | --- |
| `status=SUCCESS`＋response 非空＋无 `finished_reason` | `log(response)` ＋ `turn_end(completed, usage)` | true | `conversation_id` → `Handle.executorSessionId`（对账面，续跑未接线）；`num_turns` → `ResultStats.turns` |
| `finished_reason` 在场（残稿） | `log` ＋ `turn_end(completed:false)` | false | **不计完成**；残稿不作输出，只报长度与脱敏首段，文本标注 `partial=true`；`print_timeout` 面 usage 缺席或全 0＝**未上报**——不落 `usage` 键、文本标注「CLI 未上报（超时）」，不伪造零账（其余面 CLI 上报的 usage 照记，含 0） |
| `status=ERROR` | `log("agy ERROR(kind): …")` ＋ `turn_end(error, errorCode?, usage?)` | false | 分类见下表；并入 stderr `AGY_ERROR` 行摘要 |
| stdout 空而 stderr 有 `AGY_ERROR` 行 | 按结构化行分类 | false | CLI 未产终稿但报了结构化错 |
| 坏 JSON / 形状坏 | `log` ＋ `turn_end(completed:false)` | false | 非零退出 → `进程退出码 N（…；stderr: <脱敏片段>）`；退出码 0 → `stdout 终稿不可解析（…）` |
| 被杀（kill） | 无事件 | — | aborted 口径，四家同构；tokens 零值不编造 |

`ResultStats.turns`＝**有效模型回合数**（证据判据，task-149）：成功面、残稿面、非零 usage 面取 CLI `num_turns`
（缺席记 1）；旗标拒收 / 鉴权失败 / 坏稿 / watchdog 整组回收等无回合证据的面记 **0**——CLI 自报 `num_turns` 不作证据。
stdout 一律按 Buffer 攒齐后统一 UTF-8 解码（多字节字符跨管道分片不坏）。

失败分类（**实测样本归纳，非保证面**；匹配次序 region → eligibility → auth → quota → network → timeout → other，
未知文本落 other 不猜）。`errorCode` 只用 `EXECUTOR_ERROR_CODES` 冻结词表，词表外无码、文本承载：

| kind | 判据（正则摘要） | `errorCode` | 实测样本 / 处置提示 |
| --- | --- | --- | --- |
| region | location/region/country not supported | — | `location not supported`——换受支持地区的代理出口 |
| eligibility | eligib / entitlement / verify your account | — | `Eligibility check failed: Your current account is not eligible for Antigravity…`——账号订阅/验证态；复现属上游 entitlement 问题 |
| auth | authenticat / unauthorized / 401 / log-in / oauth | `AUTH` | `authentication failed or timed out`——本机 agy 登录一次；仍败查代理可达 |
| quota | usage limit / quota / rate limit / 429 | `EXTERNAL_RATE_LIMIT` | 额度/限速 |
| network | dial tcp / connection refused·reset / no such host / proxy / i/o timeout / tls·x509 / unavailable / 502–504 | — | 查代理 |
| timeout | timed out / timeout / deadline | — | 上游超时或 `--print-timeout` 到点 |
| other | 其余 | — | 未分类样本，原文脱敏后保留 |

脱敏：错误文本与诊断片段进事件前过 `sanitizeAgyText`——Bearer / JWT / `AIza` / `ya29.` / `sk-`·`rk-`·`pk-` 键 /
JSON token 值 / URL 口令 / 长 hex·base64 一律打码，剥 ANSI、折叠空白、截断；`AGY_ERROR` 行只取前 8 个标量字段
拼 `key=value`，键名属凭据面（token/secret/key/authorization/credential/cookie）值一律 `[REDACTED]`。

## 六、超时：`--print-timeout` 与 watchdog

- CLI 侧 headless 缺省**无上限**（静态核对）→ 建议钉 `print-timeout-sec`。适配器下发 `--print-timeout <n>s`
  （**单位已实证**＝Go duration，裸数字被拒 exit 2；未配置则不下发＝CLI 缺省等到完成），并自带兜底 watchdog：
  `printTimeoutSec + 75s` 仍存活 → SIGTERM 整组 → 2s → SIGKILL 整组；触发即 timeout 面（`turn_end(completed:false)`，
  零账，`turns=0`）。CLI 若按 `--print-timeout` 自退（残稿面），watchdog 不干预。
- **宽放 75s 的依据**（task-149 真机校准）：print 计时器自「sending message」起算，落在 spawn 后约 5.3–6.4s（静默
  鉴权＋配额刷新＋会话创建），到点后约 1.5s 自退——旧宽放 4s 在 print 截止前 2.7s（spawn+63.6s）整组回收，残稿面丢失
  （修复后同一任务 wall 67.3s，由 CLI 自退）。
  鉴权过期且令牌刷新偶发网络失败时 CLI 另有 60s 交互等待（无旗标可关），75s 一并盖住。
- `kill(h, graceMs)`：SIGTERM 整组 → `graceMs` → SIGKILL 整组；幂等；已退出的会话无可杀（不标 killed，
  终态事件如实保留）。`budget_cap=false`：单任务预算靠框架断路，不靠 CLI。

## 七、启用示例与回退

启用分三步，缺一不可；任一步缺失即回退（见每步末）。

1. **agent.yaml 登记**（生产文件，本单未动）：

   ```yaml
   executors:
     dsh: { default: true }
     agy:
       patches:
         model: "Gemini 4 Neon (High)"
         print-timeout-sec: 900
         proxy-env: '{"HTTPS_PROXY":"http://127.0.0.1:7897","HTTP_PROXY":"http://127.0.0.1:7897","ALL_PROXY":"http://127.0.0.1:7897"}'
   ```

   `proxy-env`（代理钉扎配置面）形状：值须是**引号包裹的 JSON 对象字符串**（写成 YAML 映射即拒）；键只收代理四键的大小写两形
   （`HTTPS_PROXY` `HTTP_PROXY` `ALL_PROXY` `NO_PROXY` 及小写镜像，`Https_Proxy` 混合大小写拒——枚举单一源＝agy-argv.ts
   `assertAgyInjectKeys`）；`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 的值＝**不带口令**的 `http(s)://host[:port]`（`socks5://`、
   `user:pass@`、带路径/查询/片段、含空白 → 拒），`NO_PROXY` 的值＝逗号分隔主机列表（写成 URL、含空条目 → 拒）；空对象 / 非 JSON /
   枚举外键（`HOME` `NODE_OPTIONS` 各家凭据键…）→ `CONFIG_INVALID`，daemon 装载 agent.yaml 时即败。**按登记位逐段写**：`agy` /
   `agy-high` / `agy-mid` / `agy-low` 各有自己的 `patches`（judge 位不透传 patches）。口令不进 agent.yaml——需认证的代理不在
   本配置面表达范围内（§九 ⑩）。

   `registerBuiltins` 的 `overrides` **不能**点名 agy（`CONFIG_INVALID/agentconfig/agy-override-ignored`）——
   agy 只认 agent.yaml 显式登记。未登记 → 注册表无 agy，`resolve('agy')` 报 `executor/unknown`，default 仍是 dsh。
2. **代理出口就位**（两层，缺一即 `AUTH` / network 面）：
   - **env 层**：daemon 宿主 env 带受支持地区的代理（§三，经宿主允许集透传），**或**上一步 `proxy-env` 钉扎（覆盖宿主同名键）；
   - **沙箱网域层**：seatbelt 在场时 agy 子进程只许连 plan 放行的出口——daemon.yaml `seatbeltOutboundTcp` 在现有 JSON 数组里
     **追加一项** `{"host":"localhost","port":7897}`（`host` 值域 `'*'|'localhost'`；该键只在 `seatbeltTier: workspace-write`
     下可给，read-only 档给了即拒启——`assembly/serveconfig/coerce.ts`）。LEAD 手工沙箱实测口径：写根含 `~/.gemini`＋该出口＋
     `HTTPS_PROXY` ⇒ OAuth 通（回 429 额度错）。
3. **派发放行**：agy 非主绑定，直连须有选择链登记——按单/按岗 `registerSelection`（`source: ticket|position`）；
   无登记 → `dispatch/selection-unregistered`（NEG-RUN-05）。daemon.yaml `tierExecutors` / `primaryExecutor` 的校验
   自 task-147 起改引契约 `EXECUTOR_VALUES`——`agy` 在**解析层**是合法值；档位面只在注册表有 agy 时才选它
   （未登记回退现 `<family>-<tier>` 逻辑，零漂移），`primaryExecutor: agy` 属启用动作（本页未做）。

回退：从 agent.yaml 删去 `agy` 段即回到四家缺省（代码零改动；重载/重启 daemon 后生效）；在途 agy 任务按既有
kill/超时面收口，未收终稿不记完成。凭据不进 agent.yaml；`proxy-env` 只收**不带口令**的代理 URL（§九 ⑩），需认证的代理无配置面。

## 八、测试面与门禁

全部走 fake agy 夹具（`--fake-agy-scenario <场景文件>`；场景=`stdout/stderr/exit/hang/ignoreTerm/version/delayMs/stdoutSplit`（P0-2 增 `versionExit/versionHang/selfSignal/grandchildPidFile/grandchildIgnoreTerm/writeFirst`）；
`stdoutSplit`＝按字节偏移把 stdout 切两片、片间 20ms，`delayMs`＝启动开销；夹具自 `--print-timeout` 值过 Go duration
形状闸——裸数字回放真机 exit 2 面），夹具落 `agy-fake-report.json`（argv、cwd、env 键名、代理值）供直证；
**不 skip / only / todo / retry**。watchdog 用例只假 `setTimeout/clearTimeout`（子进程真起真杀），单例 <1s。
seatbelt 两件（`agy-seatbelt.test.ts` 零 mock、`agy-seatbelt-wrap.test.ts` 仅换 argv[0]）见下表；包线后的
patches → argv 由 wrap 件证（施工/测试会话常在 seatbelt 内，真实包线的子进程起不来——exit 71）。

| 文件 | 覆盖 |
| --- | --- |
| `packages/adapters/test/v2/agy-adapter.test.ts` | 成功面归一；argv 全量直证（含「永不 `--mode`」、`--print-timeout <n>s`）；env 白名单正反断言＋宿主密钥值不入任何事件；credentials 封闭枚举键透传与枚举外键拒收；七类失败分类与残稿面；task-149 真机形回放（print 超时残稿面 `partial=true`／usage 不落键／`turns=1`、旗标拒收 exit 2 与鉴权失败 `turns=0`、回合证据判据）；watchdog 不抢杀与整组回收；kill 升级链；detect 三态；ENOENT 面；选项形状闸；patches → argv（两参直构，`agyOptionsFromPatches` 直达旗标；`proxy-env` → 子进程 env 经 fake 报告直证）；AGENTS_MD 三通道；stream 单消费；stdout 多字节 UTF-8 跨分片 |
| `packages/adapters/test/v2/agy-env.test.ts` | env 三道闸纯函数直证（task-147）：允许集收录/不透传；两条注入通道的封闭枚举（verifier 12 例探针逐例＋大小写变体＋拒收表逐条至少一例纯前缀/纯后缀键——规则逐条变异即有用例红）；合并后终检（HOME/PATH 宿主原值核对、漏传基准 fail-closed）；报文只带键名不带值；适配器面构造期 `proxyEnv` 键闸与形状闸（非对象/数组/值非字符串）、launch 注入非法键 spawn 前拒收无报告落盘 |
| `packages/adapters/test/v2/agy-json.test.ts` | 分类正则（实测样本、优先次序、脱敏）、`sanitizeAgyText`、`AGY_ERROR` 摘要、`parseAgyJson` 全分支；task-149：print 超时真机形（usage 全 0＝未上报、`partial` 标注、非零 usage 照记）、`agyOutcomeHasModelTurn` 回合证据判据、`decodeAgyStdout` 多字节跨分片 |
| `packages/adapters/test/v2/agy-argv.test.ts` | `buildAgyArgv` 纯函数直证（task-149①）：`printTimeoutSec=60` → `--print-timeout 60s`（无裸数字）；未配置旗标缺席；0 / 负数 / 小数 / NaN / ∞ / 非安全整数 fail-closed `agy/option-invalid` |
| `packages/adapters/test/v2/agy-registry.test.ts` | 零行为漂移（恰四家）、overrides 拒收、resolver 可达、wireRegistry 登记、cap-drift、seatbelt（agy 有端子：workspace-write 可解析、无端子家族照拒）、patches 形状闸（model／print-timeout-sec；`proxy-env`：合法照录、非 JSON／非对象／空对象、URL 值不带口令与协议闸、NO_PROXY 主机列表、键闸＝封闭枚举单一源、报文不带值、agent.yaml→wireRegistry 生产路径、其余家不读该键）、ENU-88 与选择链 |
| `packages/adapters/test/v2/agy-seatbelt.test.ts` | seatbelt 端子零 mock 直证（`docs/quality/agy-seatbelt-terminal.md`）：`agySeatbeltInvocation` 包装位/落盘位/标签行、与 kimi 端子同文；profile 写域与网域文本（read-only 零写根行、rpcEndpoints/outboundTcp 透传、非回环 host 渲染期拒收不留盘）；注册面（workspace-write 可解析可 wireRegistry 注册；非法档/未授权放宽/read-only 带根/相对根拒收；claude/codex 照拒）；detect 先探 seatbelt 后端；**真实 sandbox-exec 环境自适应**（宿主：域内写放行/域外写拒/read-only 包线下假 agy 报告写不进；嵌套会话：exit 71 面如实呈报、profile 照清——不 skip / todo / only / retry） |
| `packages/adapters/test/v2/agy-seatbelt-wrap.test.ts` | 包线后生命周期（唯一 mock：`seatbeltArgv` 的 argv[0] 换直通假件）：旗标在包装位之后原样到达子进程、profile 拉起时在盘上、流尾清理、kill 升级链穿过包装整组回收（无消费方→kill 路径清理；有消费方→流尾 finally 清理）、spawn 失败 / profile 落盘失败不留孤儿 profile |
| `packages/adapters/test/v2/agy-preflight.test.ts` | P0-2 preflight / 负测 N1–N12（fake 先行，零 mock；矩阵与未执行项见 `docs/quality/agy-preflight-negtest-2026-12-08.md`）：detect 形态表（非零退出 / 挂死 5s / 未安装）；read-only 与 workspace-write 写域（真实 sandbox-exec，嵌套 / 宿主自适应，越界靶用 HOME 替身）；网域×代理（回环口放行 / 通配裸放行 / 远程 host 拒收 / network 面 / 代理键钉扎）；kill 中途整组回收（父孙吞 TERM、宽限真等）；print-timeout 回归（watchdog 不抢杀）；续跑 fail-closed；AUTH 面与代理缺席；嵌套沙箱明报；活性判据读数（agy 无会话探测）；credentials；`--add-dir` 幂等下发；附 `--print-timeout` 单位错误、stream 在途二次消费、信号自杀终局 |
| `apps/daemon/test/v2/serve/tier-executors.test.ts`、`primary-executor.test.ts` | daemon.yaml 两键校验以契约 `EXECUTOR_VALUES` 为唯一源（逐个合法值可解析、非法值/大小写变体拒启、报文列出值集） |

门禁命令：`bun run typecheck`、`bun run typecheck:v2`、adapters 包两套 vitest（v2 配置＋包级独立套）、
`node scripts/guards/boundaries.mjs`、`node scripts/verify/v0-doc-check.mjs`、`node scripts/scan-repo-secrets.mjs --json`。
逐次退出码随施工报告记录，本页不固化易变的计数。

## 九、已知边界 · 缺口 · 探钢单

**缺口（① ② ④ 已由 task-147 落仓前置闭合；③ 留档）**

1. ~~docs/v2/09 的 ENU-88 行仍是四家终稿~~ → **已登记**（task-147 提案流）：ENU-88 值集 `dsh｜claude｜codex｜kimi｜agy`，
   行内注明「登记不启用，启用与档位模型接线另单」；§九 修订记录第 16 条。
2. ~~`apps/daemon/src/assembly/serve/config.ts` 的 `tierExecutors` / `primaryExecutor` 校验硬编码四家~~ → **已改引契约**
   `EXECUTOR_VALUES`（`@studio-next/contract/records`）：本文件不再手写枚举；`primaryExecutor` 报文动态列出值集
   （自称 ENU-88 现在属实）。可解析≠已启用：启用仍归 agent.yaml 登记与装配批示（§七）。
3. models.yaml 未登记 agy 源：`agy-<tier>` 可解析但无档位模型；成本恒 0 待价目裁决。
4. ~~contract 冻结工件漂移~~ → **已重冻结**（task-147，提案批后经唯一写路径 `contract:check --write`）：
   `records/asset.schema.json` 两处执行器枚举含 `"agy"`，`index.json` 该件 bytes 17440→17494、sha256 `730a1225…`→
   `ae231de7…`（generatedAt / sourceCommit 随写）；与批前仓外预演差异逐字节一致（仅 generatedAt 时点）。
   `bun run contract:check` exit 0。`index.sourceCommit`＝重冻结时的 HEAD（落地提交的父提交，与既往工件同约定）。

**探钢单（真机一次性验证；task-140 时 Gemini 在施工机受代理出口地区限制而不可用故全程 fake 夹具——task-149 经代理出口完成 ② ③ ⑧ 三项真机验证）**

| # | 未证面 | 当前处置 |
| --- | --- | --- |
| ① | `--version` 输出形态 | 取首个点分数字串；解析不到 → `agy-version-unparsed`（不静默放行）。**留档**（P0-2 负测 2026-12-08）：fake 形态表 10 行＋非零退出 / 挂死 5s / 未安装四态过（`agy-preflight.test.ts` N1）；真 `agy --version` **未执行**——误取风险（构建号 / 路径数字抢先）未销，见 `docs/quality/agy-preflight-negtest-2026-12-08.md` F-1 / F-2 |
| ② | ~~`--print-timeout` 单位/格式、`0` 语义~~ | **已证**（task-149）：Go duration——下发 `<n>s`，裸数字拒收 exit 2；非正整数 / 非安全整数 `CONFIG_INVALID/agy/option-invalid`；未配置不下发（CLI 缺省无上限） |
| ③ | ~~print 超时的残稿 JSON 形态（`finished_reason` 与 stdout/stderr 的同屏组合）~~ | **已证**（task-149）：`status=ERROR`＋`finished_reason=print_timeout`＋残稿＋usage 全 0，stderr 同屏 `AGY_ERROR` 行，exit 3；解析仍「在场即采信」，不依赖组合假设 |
| ④ | env 白名单真机充分性 | 不够用时改 `filterAgyEnv` 允许集（代码面，带测试）；`proxyEnv` 自 task-147 起只收代理键，无补键旁门。**留档**（P0-2 负测 2026-12-08）：credentials 两向（`STUDIO_TOOLS_WKEY` 透传、枚举外键 spawn 前拒）与代理键钉扎 fake 过（N11 / N4）；真机充分性**未执行** |
| ⑤ | `GEMINI_API_KEY` 路由 | 不透传宿主值；未启用 |
| ⑥ | `--add-dir` 与 cwd 同目录是否幂等 | 两项都下发。**留档**（P0-2 负测 2026-12-08）：适配器面恰一条 `--add-dir` 且与 cwd 同一真实路径（N12）；真 CLI 幂等性**未执行** |
| ⑦ | `--conversation` / `--continue` 续跑链路 | `session_resume=false`。**留档**（P0-2 负测 2026-12-08）：`task.resume` ⇒ launch 先于一切 IO 拒 `续跑未接线`、零 spawn / 报告 / profile（N7）；链路仍未接线 |
| ⑧ | 额度数值与 quota 文案样本 | 文案样本已采（task-149 `/usage`：周 / 五小时窗口剩余百分比＋重置时刻；数值随账号与时点变，不固化）；「约 1500 次/日」仍待实测；分类靠正则 |
| ⑨ | eligibility / region 的稳定处置 | 只给提示，不自动重试 |
| ⑩ | ~~代理钉扎的配置面（patches 是否收 `proxy-env`）~~ | **已开放**（2026-12-13）：`patches.proxy-env` JSON 对象字符串 → `AgyAdapterOptions.proxyEnv`（形状见 §七-1）。原「代理 URL 可内嵌口令」疑虑按 fail-closed 闭合——URL **带 `user:pass@` 即拒**，agent.yaml 仍不存凭据；**需认证代理的配置面仍未开放**（待密钥政策裁决）。fake 夹具已证；真机经 agent.yaml 钉扎的端到端**未执行**（LEAD 手工沙箱实测同口径已通 OAuth，额度恢复后补） |
| ⑪ | `--mode plan` 只读模式、~~seatbelt 端子（sandbox-exec 包装）~~ | 永不下发 `--mode`；**seatbelt 端子已补**（2026-12-08，照 kimi task-104 机制：launch 以 `sandbox-exec -f <profile> --` 包装、写域/网域全来自 daemon 的 SeatbeltPlan、detect 先探后端、流尾/kill/spawn 失败三路清理）——workspace-write 可解析可注册，非法档/未授权放宽仍由 `resolveSeatbeltGrant` 拒收；验收与证据边界见 `docs/quality/agy-seatbelt-terminal.md`。**真 agy CLI 在 seatbelt 下的运行面**：生产已跑通 6 单（2026-12-09；网域经 plan 放行、本地 bind/inbound 已落），但写根不含 `~/.gemini`（agy home：`antigravity-cli/` 登录态、会话、摘要）时 turn 成功而写入**非致命失败**——制作人指示（2026-12-09）后 `~/.gemini` 纳入 787 worker 数据根白名单（`workerDataRoots()`，现居 `assembly/serveconfig/seatbelt-roots.ts`；与 `~/.dsh` / `~/.kimi-code` 同列，固定 HOME 下不设 env 口，不得泛化到 `~` 根）。**纳入白名单≠已生效**：实际写域仍须 daemon.yaml `seatbeltWriteRoots` 显式列根（本单未改生产件）；授权 / 回滚见 `docs/quality/agy-seatbelt-terminal.md` §四-2，PRB-04（实际拦截未证）口径不变。**P0-2 负测（2026-12-08）**：嵌套沙箱下 detect 明报 `seatbelt-nested-sandbox`、包线面退出码 71 如实呈报（N9）；read-only / workspace-write 写域在嵌套会话只证到「不落盘＋exit 71」，宿主内核放行 / 拒收分支与真 agy 运行面**未执行**——见 `docs/quality/agy-preflight-negtest-2026-12-08.md` |
| ⑫ | `user_level` AGENTS.md 通道的 env 面 | `CONFIG_INVALID`，不静默降级 |
