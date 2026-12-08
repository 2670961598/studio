# agy 全部能力接入：差距分析 → 冲突分析 → 分阶段方案 → 验收标准

> 状态：**设计稿（LEAD 只读分析，未过审）**。本文只做分析与排期依据，未改代码/契约/yaml，未发起任何 agy 调用。
> 依据：`docs/quality/agy-adapter.md` §一/二/三/九、`kimi-adapter-v2.md`（task-104）、`全面Review拆分-2026-11-28.md` FIX-06/§7.4、
> `model-routing.md` §10、`supply-quota-gating.md` §6、`主线与状态-2026-11-17.md` 2026-11-27 补锚；代码现场
> `packages/adapters/src/{agy,agentconfig,seatbelt,kimi}.ts`、`contract/src/ports/executor.ts`、
> `apps/daemon/src/assembly/serve/config.ts`、`engine/work/dispatch-seatbelt.ts`、`engine/tier/model-tier.ts`、`engine/dispatch/execute.ts`。
> 读数口径：**未验证＝未过审**。「已」仅指仓内代码/文档有据；生产 `agent.yaml`/`daemon.yaml`/`models.yaml` **不在仓内**，
> 凡涉其现值一律标「未核」，P0 开工前先读数。

## 〇、结论先行（供排期）

1. **代码面已齐**：四原语＋detect＋estimate、ENU-88 登记、工厂表、env 三道闸、watchdog、patches（model / print-timeout-sec）、真机 E2E（task-149）。
2. **接入面缺四件**：① seatbelt 端子；② preflight/负测证据；③ 配置供给（登记/代理/档位/models.yaml）；④ FIX-06 认证。
3. **硬阻断＝①**：daemon 派发面 workspace-write 要求执行体有 seatbelt 端子（`dispatch-seatbelt.ts:150`；`agentconfig.ts:329-331`
   `assertSeatbeltTerminal('agy')`）。生产 worker 必须写 REPORT ⇒ 档位必为 workspace-write ⇒ **agy 现状要么构造期
   `seatbelt-unenforceable` 拒收，要么只能 read-only（写不了产出）**。P0 必须是端子，无捷径。
4. **生产启用闸在外部单**：FIX-06 ⑤「未证前配置无法启用生产」＋ §7.4「FIX-03、ARCH-01 关闭＋真机负测」＋ certification 提案流。
   能提前的只有 P0/P1（adapters 泳道＋旁证公司），**不是生产启用**。
5. 需制作人拍板 3 项：Gemini 订阅额度归属（C3）、代理/写根政策（C4）、wkey 对全权子进程暴露（C7）。

## 一、能力清单矩阵

| # | 能力 | 现状（代码/证据） | 差距 | 依赖 |
| --- | --- | --- | --- | --- |
| 1 | launch | `-p` 任务书＋AGENTS.md 拼接；argv 固定序；`--dangerously-skip-permissions`；cwd=workspace；env 经 `buildAgyEnv`＋`extendEnv:false`。fake 全绿＋真机 1 回合（task-149） | 无 sandbox-exec 包装；未经 daemon 绑定段→launch→收割全链真机 | P0-1、P1 |
| 2 | stream | 非流式：全量缓冲至 EOF 一次 yield；单消费；UTF-8 跨片统一解码 | **终局前零事件**⇒活性看门狗（docs/02 F1-08）是否误判**未核**；四要件（17-§6）在 agy 形态真机未证 | P0-2 N10 |
| 3 | resultStats | tokens 三桶（input/output/cache_read）；turns=有效回合判据；model 回填 | usage 全 0 面记结构零（预算 settle 0） | — |
| 4 | kill | SIGTERM 整组→graceMs→SIGKILL；幂等；已退出不标 killed | 真机未证（bash 包装→Go 二进制→工具孙进程）；加 sandbox-exec 后 pid=sandbox-exec，信号达孙进程未证 | P0-1、P0-2 N5 |
| 5 | detect | `--version` 5s 超时三态；地板 1.5.18；env 同 launch | 探钢单① `--version` 真机形态未证；无 `detectSeatbeltBackend` 前置 | P0-1、P0-2 N1 |
| 6 | estimate | 字符÷3×$10/M，confidence 0.2（四家同拟稿） | 与 settle 恒 0 不对称（预留≠实结） | 价目裁决（本轮不做） |
| 7 | seatbelt | **无端子**：read-only 缺省照过（实为裸跑）；workspace-write 构造期拒收 | 全部：profile 渲染、argv 包装、落盘/清理、detect 前置、工厂传 plan | P0-1；C4 |
| 8 | AGENTS.md | `append_system_prompt` 已证（全文拼 `-p`）；native 不注入；user_level ⇒ `CONFIG_INVALID` | daemon.yaml `agents_md` 生产现值**未核**——若为 user_level 则 agy 派发即报错 | P1 读数 |
| 9 | model | `patches.model`→`--model`，回填 `ResultStats.model`；未配走 CLI 缺省 | models.yaml 不映射模型（§10.1 非 dsh 源仅价目/身份）；`agy-high/mid/low` 现无档位差 | P1 设计 |
| 10 | timeout | `print-timeout-sec` 正整数→`<n>s`；watchdog＋75s；真机已证（task-149） | 无 | — |
| 11 | resume | `session_resume=false`；`task.resume` 传入即抛（fail-closed）；跨族续跑→降级新派（task-141） | 探针⑦ `--conversation/--continue` 未证 | 不做（P2 探针） |
| 12 | credentials/代理 | 三道闸；credentials 只收 `STUDIO_TOOLS_WKEY`；proxyEnv 只收代理八形态；宿主代理键放行 | 代理钉扎无配置面（⑩）；生产代理值/出口地区未核；网域 deny×代理未证 | C4、C7；P0-2 N4 |
| 13 | usage/cost | usage 归一；`cost={usd:0}`；`cost_native=false` | 价目折算未批；额度数值未证（约 1500 次/日） | C3；本轮不做 |
| 14 | tier 选择 | `agy`/`agy-<tier>` 可解析；`tierExecutors`/`primaryExecutor` 校验引 ENU-88；`modelTierDispatchFace` 要求注册表**有名** | agent.yaml 未登记⇒降级锚；选择链未登记⇒`dispatch/selection-unregistered` | P1 |
| 15 | production enablement | 登记不启用；`registerBuiltins` 缺省四家；daemon `tierExecutors` 未挂 agy | 全部（§三 P2） | FIX-06、FIX-03、ARCH-01 |

## 二、冲突分析

| # | 冲突面 | 事实 | 处置（本文建议，待批） |
| --- | --- | --- | --- |
| C1 | 「登记不启用」纪律 | `BUILTIN_ORDER` 四家；`overrides` 点名 agy 拒收；`registerBuiltins()` 零漂移是五单 verifier 的共同断言 | **不把 agy 进 BUILTIN_ORDER**。启用唯一入口＝agent.yaml `executors` 段（wireRegistry→builtinResolver）。删段即回退 |
| C2 | 契约 ENU-88 | `ExecutorFamily` 已含 agy；冻结工件已重冻结（task-147）；能力声明五键固定 | **不改契约**。seatbelt 端子走 `BuiltinFactory` 第三参（AdapterFactory 层），不进 `ExecutorAdapter` 签名。`session_resume/cost_native/agents_md` 在探针证据前不动 |
| C3 | models.yaml 供给/额度 | 制作人定调「能用 Gemini 用 Gemini，不然 Kimi，最后 GLM 兜底」；运维纪律「内部施工/verifier 优先 Gemini/Kimi，GLM 5h 池留生产」（supply-quota-gating §6）。**未找到**「Gemini/Kimi 归插件侧」的成文政策——只有上述两条。agy 无 models.yaml 源⇒池化打分/池阻塞看不到它；`tierExecutors` 直指 agy 时明确**不按 tiers[t] 门控**（§6） | **有冲突**：同一 Gemini 订阅（周窗＋5h 窗，`/usage` 样本）被「内部 verifier」与「生产派工」共用，LOCAL-581 型池耗尽可能在 Gemini 复现。建议：P1 在 models.yaml 登记 agy 源（`executor: agy`、price 显式 0、quota 按 `/usage` 申报），使其进池；**归属（生产/内部/共用）须拍板** |
| C4 | seatbelt 白名单/writeRoots/网域 | ① 787 白名单 `workerDataRoots()` 只有 `~/.dsh`、`~/.kimi-code`——agy 数据根不在内，加根即 daemon `not-whitelisted` 拒启；② profile `(deny network*)` 只放回环 RPC——agy **硬依赖代理**，远程代理被拒、本地代理须进 rpcEndpoints；③ agy OAuth 刷新若写 HOME ⇒ read-only/零根下 auth 面。task-149 真机**未带 seatbelt**，三项全未证 | P0-2 N3/N4 真机定案：数据根路径、代理形（localhost/远程）、HOME 写需求。需加白名单＝改 `config.ts`（787 P0 安全边界）⇒ 走批示；`host:'*'` 通配档不默认给 |
| C5 | daemon 派工选择链 | 选择链：选择不是授权（v2/07）。agy 非主绑定，须 tierExecutors（公司级登记面）或 `sources[].executor`（本档）放行；`modelTierDispatchFace` 只认注册表**原名**（`configuredExecutor='agy'`）。选择闸改派＝链锁定，不再按源换绑 | agent.yaml 须登记**裸名 `agy`**（仅登记 `agy-high` 不够）；`primaryExecutor: agy` 属启用动作，P1 不动。「权与禁配」另判，本文不越权 |
| C6 | FIX-06 认证 | ⑤「agy 真机负测报告落盘，未证前配置无法启用生产」；④ certification＝版本/账号/宿主/到期，过期自动禁生产＝**新能力需提案流**；进入条件「P0 后」；§7.4 另要 FIX-03＋ARCH-01 | 负测（⑤）可在 adapters 泳道先行（P0-2），与 P0 单并行；certification 排 P1 提案、P2 前置。「优先全部接入」受此闸约束，不可跳 |
| C7 | credentials 暴露 | daemon 对每次派发无条件 mint `STUDIO_TOOLS_WKEY` 进 TaskBrief（17-§7，execute.ts:432-447）；agy 注入枚举放行该键；子进程 `--dangerously-skip-permissions` 全权⇒wkey 对模型工具可见。agy-adapter.md §四已注「生产不应向 agy 注入 credentials」；但不注入＝worker 无法过网关写单 | **两条文档口径相左，须拍板**：A 接受（wkey 短命、按单、六动词 scope——与其余家同风险类，登记风险）；B 不给 agy 签发⇒daemon 需按能力分流＝契约加键或 `if executor`（违纪律）。本文建议 A，禁注其余任何凭据（Kimi 凭据已按家族隔离，kimi-token.ts:85，无交叉） |

## 三、分阶段方案

### P0 —— seatbelt 端子 ＋ preflight/负测（adapters 泳道；不碰契约/生产配置）

- **P0-1 seatbelt 端子**（照 task-104 kimi 先例，逐项对应）：
  - `AgyAdapter` 第三参 `SeatbeltPlan`；launch 以 `buildWorkerSeatbeltProfile`（写根=plan.writeRoots，rpc/outbound 透传，label=`<ticket>/att<N>`）渲染，`seatbeltArgv` 包装；profile 落 `workspace/.seatbelt/`（`plan.profileDir` 可覆盖），流尾/kill 清理。
  - detect 前置 `detectSeatbeltBackend`（嵌套环境 gap 明报）。
  - `BUILTIN_FACTORIES.agy` 接收并传 plan，移除 `assertSeatbeltTerminal('agy')`；`BUILTIN_DEFAULT_FACTORIES.agy` 绑 read-only。
  - 预期转红（按设计）：`agy-registry.test.ts`「seatbelt 拒收」用例——随单登记改写为「workspace-write 可构造」。
- **P0-2 preflight/负测**（FIX-06 ⑤ 的 agy 切片）：N1–N12（§四表），fake 夹具先行、真机一次性；报告回写 agy-adapter.md §九 探钢单（①④⑥⑦⑪ 销项或留档）。
- **P0-3 读数**（开工前置）：生产 daemon.yaml `seatbeltTier/seatbeltOutboundTcp/agents_md` 现值；宿主代理形与出口地区；agy 数据根。只读，不改。
- 前置条件：P0 单独泳道；不杀活 worker；真机负测避开生产整点派发窗（§6 运维纪律）。

### P1 —— 配置接入（旁证公司/非生产；可回滚）

1. agent.yaml 登记：`agy: {patches: {model: "<实测名>", print-timeout-sec: 900}}`；需档位差再登记 `agy-high/mid/low` 三位（不同 `patches.model`），否则只登记裸名。
2. 放行面二选一：daemon.yaml `tierExecutors: {high: agy}`（公司级）**或** models.yaml 源 `executor: agy`（本档，进池——C3 建议）。
3. 代理就位：宿主 env `HTTPS_PROXY`（受支持地区）＋ seatbelt 网域放行（按 P0-2 N4 结论：localhost 代理进 rpcEndpoints，或显式通配档）。
4. FIX-06 certification 提案：bindcard 记 版本地板 1.5.18/账号/宿主/代理地区/到期；过期禁生产。
5. **回滚**：删 agent.yaml `agy` 段 / 删 `tierExecutors` 键 / 删 `sources[].executor` ⇒ 重载 daemon 即回四家缺省（代码零改动）；在途 agy 任务按 kill/超时面收口，未收终稿不记完成。

### P2 —— 生产启用（外部闸关闭后）

- 生产 agent.yaml/daemon.yaml/models.yaml 同 P1 形态；`primaryExecutor` 不动（dsh 仍主绑定）。
- 跨执行器 fallback 链 Gemini→Kimi→GLM（task-141）：前置「派生登记撤销口」（model-routing §10.2 启用前余量，否则预算预检跨执行器改选会拒派）。
- 真机 smoke（§四 S1–S5）＋ certification 生效。

### 明确不做

- 不把 agy 加进 `BUILTIN_ORDER`；不改 `registerBuiltins` 缺省四家。
- 不改契约：`ExecutorFamily`/ENU-88/`ExecutorCapabilities`/`StreamEvent`/事件词表/四要件。
- 不改能力声明（resume/cost_native/agents_md）直到探针证据；不做 `budget_cap`（CLI 无旗标）。
- 永不下发 `--mode`；不透传 `GEMINI_API_KEY`；不开 patches `proxy-env`；不做 `user_level` 通道。
- 未证前不动生产三 yaml；不设 `primaryExecutor: agy`；不做 per-ticket executor override；daemon 不写 `if executor==='agy'`。
- 本轮不碰 PROD-01 插件 SDK、价目表、`--conversation` 续跑、`--mode plan`（留探针）。

## 四、验收标准与风险（未验证＝未过审）

### P0 验收（每项须落盘证据；缺一不过审）

| 项 | 判据（可执行读数） | 证据位 |
| --- | --- | --- |
| A1 端子(fake) | sandbox-exec 包装下：read-only 写 workspace 被拒；workspace-write 写 workspace 成功、越界根被拒；argv[0]=`/usr/bin/sandbox-exec`；profile 随单落盘并在流尾/kill 后删除 | `agy-adapter.test.ts` 新例＋`agy-fake-report.json` |
| A2 零漂移 | `registerBuiltins(createRegistry())` 仍恰四家；`overrides.agy` 仍拒收；cap-drift/patches 形状闸不变 | `agy-registry.test.ts` |
| A3 门禁 | `bun run typecheck`、`bun run typecheck:v2`、adapters 两套 vitest、`node scripts/guards/boundaries.mjs`（BC-S2 尺寸阈先拆后加）、`node scripts/verify/v0-doc-check.mjs`、`node scripts/scan-repo-secrets.mjs --json` 全 exit 0；逐次退出码随施工报告 | 施工报告 |
| A4 负测真机 | N1–N12 逐项「现象＋终稿＋退出码」落盘；任一「未测」即 P0 不过 | agy-adapter.md §九 回写 |

| N | 负测项 | 期望读数 |
| --- | --- | --- |
| N1 | `agy --version` 形态 | 首个点分数字串 ≥1.5.18 ⇒ ok:true；否则 `agy-version-unparsed` 明报 |
| N2 | read-only 包装写 workspace | 写被拒；终稿 ERROR/非零退出；不记完成 |
| N3 | workspace-write 包装＋HOME 写需求 | 写 workspace 成功、越界被拒；OAuth 刷新若需写 HOME⇒记 787 白名单缺口（P1 前置） |
| N4 | 网域×代理 | localhost 代理进 rpcEndpoints⇒SUCCESS；远程代理无放行⇒network 面；通配档⇒SUCCESS＋风险登记 |
| N5 | kill 中途（graceMs=2000） | 整组回收（`pgrep -f agy` 空）、无终态事件、tokens 0、不记完成 |
| N6 | print-timeout 60s（回归） | 残稿 `partial=true`、usage 不落键、turns=1、watchdog 不抢杀 |
| N7 | 续跑 | `task.resume` 传入⇒launch 抛、零 spawn（无 fake-report） |
| N8 | 鉴权过期 / 代理缺席 | `AUTH` 面、turns=0；均在 print-timeout＋75s 内落定 |
| N9 | 嵌套沙箱 | detect gap 明报，不静默 |
| N10 | 活性（≥10 分钟零 stdout） | daemon 看护下不被活性看门狗误杀；**先核 `activity.ts` 判据是否依赖流内事件** |
| N11 | credentials | `STUDIO_TOOLS_WKEY` 透传；`KIMI_API_KEY`⇒`agy/env-key-rejected` spawn 前拒、无报告落盘 |
| N12 | `--add-dir` 与 cwd 同目录 | 幂等，不报错 |

### P1 验收

- B1 旁证公司：`DISPATCH note` 带 `;tier=high@agy（tierExecutors 配置）` 或 `;selection=model-source:default@agy`；无 `selection-unregistered`。
- B2 一单全链真机：终态 `turn_end.completed=true`＋非空输出＋REPORT 落盘＋闸门 exit=0（17-§6 四要件）。
- B3 回滚演练：删登记⇒重载⇒注册表回四家、`resolve('agy')` 报 `executor/unknown`；在途单按超时面收口。
- B4 负向配置：`primaryExecutor: agy` 未批即配⇒拒；`sources[].executor=agy` 而 agent.yaml 未登记⇒`CONFIG_INVALID/models/source-executor-unknown` 拒启（§10.1）。
- B5 certification 提案过审并落 bindcard；过期路径有测。

### P2 验收

- S1 生产 smoke 一单（同 B2）；S2 429/quota 面⇒`EXTERNAL_RATE_LIMIT`＋源冷却/池阻塞（若走 models.yaml 源）；S3 Gemini→Kimi 换源留痕 `MODEL_ROUTING_FAILOVER…from=<id@agy>;to=<id>`；S4 healthz `routing.sources[]` 含 `executor: agy`；S5 回退演练同 B3。

### 风险

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| seatbelt×HOME OAuth 写：沙箱下 auth 面（task-149 未带 seatbelt） | 高 | P0-2 N3 先定案；需加 787 白名单即走批示，不默许 |
| 网域 deny×远程代理：只能通配档＝全端口裸放 | 高 | 优先 localhost 代理进 rpcEndpoints；通配档须显式授权登记 |
| 终局前零事件：活性看门狗误杀 | 高（未核） | P0-2 N10；必要时以进程存活＋print-timeout 为活性锚（不改契约） |
| Gemini 订阅池被内部 verifier 与生产共用耗尽 | 中高 | C3 拍板；models.yaml 登记进池；负测避生产窗 |
| wkey 暴露给全权子进程 | 中 | C7 拍板；短命按单 scope；出站密钥扫描 |
| `cost=0`＋超时面零账：预算断路对 agy 失明 | 中 | 以 turns/duration 断路；价目另批 |
| 真机样本随账号/版本漂移（v1.5.18 地板） | 中 | certification 绑版本/到期；差分探针 |
