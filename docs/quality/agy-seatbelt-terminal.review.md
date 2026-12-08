# 独立核证：agy seatbelt 端子实现（LEAD verifier，只读）

> 时间盒 30min；只读核证——未改代码 / 测试 / 原稿（变异在仓外临时副本上做，已清理）。对照
> `docs/quality/agy-seatbelt-terminal.md` §二 九条验收。结论：**有条件通过**（无硬伤；必改 3、建议 3）。
>
> 环境：macOS 25.3.0 / Node v26.13.1（仓基线 24+，生产 25.6.1——本机版本偏高，计时类用例见 §一）。
> 会话自身在 seatbelt 内：`/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` →
> **exit 71** `sandbox_apply: Operation not permitted`——**真实 apply 面（宿主分支）本会话不可证**。

## 一、实跑记录（工作树，原样命令＝原稿 §七）

| 命令 | 结果 |
| --- | --- |
| vitest `agy-seatbelt.test.ts` + `agy-seatbelt-wrap.test.ts` | **19 passed (19)**，exit 0（13＋6；④⑤ 走「嵌套会话」分支） |
| vitest 回归 7 件（agy-adapter / agy-registry / agy-argv / seatbelt v2＋legacy / kimi-seatbelt / kimi） | 1 failed / 106 passed；再跑 9 件（＋agy-env / agy-json / dsh 6 件）3 failed / 217 passed |
| `tsc --noEmit` | exit 0 |
| `scripts/guards/boundaries.mjs` | PASS：扫描 1479 文件，0 违例 |

红项归因（**与本单无关、既有**）：`kimi.test.ts:342`、`dsh.test.ts:342` 两用例＝`setTimeout(300)` 固定睡后
`expect(collected.length).toBe(n)` 的墙钟竞态；kimi.ts / kimi.test.ts / dsh 全部零 diff。**HEAD 原样导出**
（`git archive HEAD packages/adapters`，仓外副本）同机复跑：`2 failed | 58 passed`，同一行同一断言 →
基线即红。dsh 用例本机 3/3 复现，kimi 用例间歇（单跑 1 过 1 红）。即「相对 HEAD 零回归」成立，
但本机 `bun run test` 全量会因这两件红——建议另立单修竞态（改等事件到位而非固定睡）。

## 二、验收表逐条判

| # | 标准 | 判 | 证据（file:line） |
| --- | --- | --- | --- |
| 1 | plan 在场包装；profile 落 `workspace/.seatbelt`（可覆盖）；三路清理 | ✅（测试面 ⚠️ 见必改 2） | `agy.ts:303-310` `spawnArgv`→`execa(spawnArgv[0]…)`；`agy-seatbelt.ts:43-47`；清理三路 `agy.ts:357`（spawn 失败）/ `:404-405`（stream finally）/ `:437`、`:447`（kill 两分支）。变异：去流尾清理→**3 红**、去 kill 两处→**1 红**、去 spawn 失败清理→**1 红** |
| 2 | 写域＝`writeRoots`、网域＝`outboundTcp`、`rpcEndpoints` 透传；不判档不扩域 | ✅（rpc ⚠️ 见必改 1） | `agy-seatbelt.ts:37-42`（全件无 tier 判断、无 HOME / workspace 私自入根）；测试 ② `agy-seatbelt.test.ts:132-164`。变异：扩域（并入 workspace）→**4 红**、去 `outboundTcp`→**3 红**、**去 `rpcEndpoints`→0 红（存活）** |
| 3 | 工厂不调 `assertSeatbeltTerminal`；两档绑 plan；非法档由 seatbelt.ts 拒 | ✅ | `agentconfig.ts:329-330`、缺省 plan `:362`；`assertSeatbeltTerminal` 仅剩 claude/codex（`:315`/`:319`）；守门唯一 `seatbelt.ts:193-240`；测试 ③ `:167-206`（subcause 精确五例）。变异：工厂不绑 plan→**6 红** |
| 4 | detect 先探后端，失败 gaps 明报 | ✅ | `agy.ts:224-227`（先于 `--version`；kimi 在其后 `kimi.ts:201-205`）；测试 ④ `:208-230`。变异：去前探→**1 红** |
| 5 | `model` / `printTimeoutSec` 透传；`ResultStats.model` 回填 | ✅ | wrap ① `:129-155`：子进程 argv 含 `--model`/MODEL/`--print-timeout`/`900s`，包装层 argv `[-f, profile, --, …]`；`resultStats`→`{turns:1, model}`；`agy.ts:424` |
| 6 | 两参构造不包线不探测，零漂移 | ✅ | `agy.ts:192`/`:212`（缺省 undefined）；`:224`/`:305` 均以 plan 在场为闸。变异：两参也包线→**25 红**（agy-adapter 整件转红）——既有套件守得住 |
| 7 | 测试充分性、环境自适应诚实、变异能转红 | ⚠️ 有条件 | 13 个变异 10 红 **3 存活**（见 §三）；自适应诚实：零 skip/todo/only，按真实 `detectSeatbeltBackend()` 分支，嵌套分支断言「退出码 71＋sandbox_apply＋profile 已清」如实。**宿主分支无人跑过**（原稿 §四-1 自述），验收 4「域内可写 / 域外拒」＝未证 |
| 8 | 拆件纪律；新件不进 index；<600；契约 / 镜像零漂移；docs 无宿主路径 / 伪证；未证面如实 | ✅（表述 ⚠️ 见建议 4） | `agy.ts` 593→**533**（−60）；四段搬出体＋JSDoc **逐字校验一致**（terminalEvents 53 行、captureResultMeta 7、lastTurnEndUsage 7、versionAtLeast 19）；头注只增未折。`index.ts:59` 仅 `export * from "./agy.ts"`。尺寸 533/64/105/275。`packages/contract` 零改动；能力镜像文件零改动。新文档 / 测试无宿主绝对路径、IP 字面量（卷挂载路径 / 家目录 / 包管理器安装位 / 私网段逐类 grep → 0 命中）。原稿 §五 变异数（3/1/1/6）与本次复算**一致**——无伪造证据 |

## 三、变异矩阵（仓外副本；m0 对照组 19/19 绿）

| 变异 | 结果 | 判 |
| --- | --- | --- |
| 去流尾 `finally` 清理 | 3 红 | ✅ |
| 去 kill 两处清理 | 1 红（③ 无消费方） | ✅ |
| **只去 kill 已落定分支清理**（`agy.ts:437`） | **0 红** | ❌ 存活 |
| **清理移出 `finally`**（提前收流 / 异常路径不清理，`agy.ts:404`） | **0 红** | ❌ 存活 |
| **去 `rpcEndpoints` 透传**（`agy-seatbelt.ts:39`） | **0 红** | ❌ 存活 |
| 去 detect 前探 | 1 红 | ✅ |
| 工厂不绑 plan | 6 红 | ✅ |
| 去 `--` 分隔符 | 6 红 | ✅ |
| 写域并入 workspace（扩域） | 4 红 | ✅ |
| 去 `outboundTcp` 透传 | 3 红 | ✅ |
| 忽略 `plan.profileDir` | 2 红 | ✅ |
| 去 spawn 失败清理 | 1 红 | ✅ |
| 两参也包线 | 25 红 | ✅ |

存活原因：`rpcEndpoints` 用例只取 `127.0.0.1:13800`（＝渲染器缺省 `seatbelt.ts:113`），透传与缺省不可分；
「已退出未消费再 kill」「消费方提前 break / 抛错」两路径无对应用例。

## 四、对照 kimi 的差异风险

- **`--` 位置 / argv[0]**：共用 `seatbeltArgv`（`seatbelt.ts:315-317`）→ `[SEATBELT_BIN, -f, profile, --, …子 argv]` 逐位同形；profile 全文与 kimi 逐字节同（测试 ① `:97-107`）。
- **env**：agy＝封闭允许集＋`extendEnv:false`（`agy.ts:313`；`agy-argv.ts:85` 含 `path`/`home`），kimi＝`{...process.env}`（`kimi.ts:259`）。agy 更严，非漂移；PATH 来自宿主允许集，故 `sandbox-exec … -- agy` 的 execvp 可解析 `agy`（真机未证，见 §五）。
- **cwd**：两家均 `task.workspace`（`agy.ts:311` / `kimi.ts:258`）；wrap ① 以 realpath 断子进程 cwd。
- **cleanup 时序**：agy 三路＋finally；kimi 仅流尾（`:383`）与 kill 尾（`:430`），缺 spawn 失败（`:298-301`）与已落定 kill（`:414-416`）。agy ≥ kimi。
- **detect 序**：agy 先于 CLI 探测（优于 kimi），后端不可用不起 `--version` 进程。
- **共有残留**：watchdog 回收（`agy.ts:481-488`）后若流不消费、也不 kill → profile 留盘。

## 五、判档与修正项

**有条件通过**——实现面未发现硬伤（八条中六条实证通过）；条件集中在测试充分性与宿主证据。

必改：
1. **补 `rpcEndpoints` 可分辨断言**（`agy-seatbelt.test.ts:144-157`）：取非缺省值（如 `{127.0.0.1:7891}` → 仅 `localhost:7891` 行、无 13800）与空数组（零回环行），使「透传」能转红。
2. **补两条清理用例**：(a) 进程已退出、流未消费、再 `kill()` → profile 已删（`agy.ts:437`）；(b) 消费方 `for await … break`（或 `.return()`）/ 消费中抛错 → profile 已删（`agy.ts:404-405`）。否则把原稿 §二-2（L26）、§三（L44-45）的「含提前收流 / 异常路径」收缩到有断言的范围。
3. **宿主分支补证**：在**未沙箱**宿主跑 §七 命令并把 ⑤ 输出记入施工报告——此前验收 4 保持「未证」口径（原稿 §四-1 已如此写，保留勿改）。附带疑点：⑤ 写根取 `mkdtempSync(tmpdir())`＝`/var/…` 未取实路径（本机 `pwd -P` → `/private/var/…`），而 `seatbelt.ts:67-68` 自述 subpath 不做符号链接归一化——宿主上域内写可能被拒而转红。建议测试以 `realpathSync(ws)` 作写根，或在宿主实测定案并记录。

建议：
4. 原稿 §五 L94-96「每条清理路径、探测顺序、plan 绑定都有独立能红的断言」超实况（本次 3 存活）——改为列明已变异项；并记 kimi / dsh 既有竞态红与本机 Node 版本。
5. watchdog 回调内是否清 profile（流未消费场景）——补清或登记为已知残留。
6. 启用前置（不属本单）：真 agy CLI 在 seatbelt 下的 HOME 写入与代理端点探针（原稿 §四-2/3）——完成前 agy 维持「登记不启用」。

## 六、未核到 / 边界

- 真实 sandbox-exec apply 面（宿主分支）本会话无法执行——⑤ 宿主断言仅凭读码判。
- 真 agy CLI 在 seatbelt 下、PRB-04 实际拦截——未测（原稿已标未证）。
- 只跑 adapters 相关套件，未跑全量 `bun run test`。
