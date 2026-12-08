# 修订说明：`io-stall-mitigation-plan.md`（LEAD builder，GLM-5.4，只改原稿）

> 依据：`io-stall-mitigation-plan.review.md`（有条件通过）。原稿 154→174 行（<600）；只动 `docs/quality/` 两文件，
> 未碰代码/契约/yaml，未 commit。改动处均带 `<!-- revised: 必改N／建议N -->`；行号为修订后原稿行号。
> **修订二**（依据 `…plan.delta-review.md` §5，见 §四）：174→177 行，改动处标 `<!-- revised: deltaN -->`；
> §一「必改 4」行的 65–75s 与 §三.1 的「远低于宽限」口径**由 §四 取代**（保留为历史记录）。

## 一、review §四 必改 → 改法 → 位置

| 必改 | 改法 | 位置 |
|---|---|---|
| 1 「复用 `ledger.checkpoint()`」不实 | 改为**新增 `wal_checkpoint(PASSIVE)` 面**（现有 `wal.ts` L19–29＝TRUNCATE＋busy 抛错、停机专用，不可复用）；成本行补「新面＋worker 宿主＋护栏用例」，实现单 1→1–2；验收由不可断言的「自动 checkpoint 次数＝0」改为三项可断言读数（PRAGMA 回读＝0 单测／⑤ 观测行「WAL 变小」＝0／低峰 PASSIVE 行 ≥1） | §1 新增「checkpoint 面」行 L20；§4.1 ②⑤/成本/验收 L71–84；M7 L161 |
| 2 B 的 checkpoint 执行者连接模型 | **二选一取 (ii) worker 专用连接**，并在 (a) 写入「例外条款」：checkpoint 是维护写非逻辑写；护栏＝只许一条 PRAGMA（`query_only` 或 SQL 白名单）＋变异用例「执行 INSERT ⇒ 抛」；围栏自停/dispose 先停 worker；A 启动则条款作废。(b) 同步改为「主线程写连接不跑任何 checkpoint」。I1 拆为 I1-append／I1-ckpt 并写明注入机制（review §三 iii／§五 遗留项一并闭合）。未选 (i)：主线程低峰跑 PASSIVE 仍是主线程同步回写，标题「移出主线程」名不副实；且低峰不降低 USB 掉线暴露 | §2 L36；§3(a) 例外条款 L46、(b) L47、(c) L49；§4.1 ③ L75；§5.1「spike 第 0 项」L139；§5.2 I1 L145 |
| 3 围栏行补 §10 口径 | 改为：≈80s 是主线程-only 最坏对齐口径；fence backstop 已部署，宽限 240s（=2×TTL）＋TTL＝**360s**；`backstopReady=true`、`workerRenewCount=0` | §1 围栏行 L21；依据加 writer-fencing §10.5、`renew-backstop.ts` L46–48、`fence-backstop.ts` L77 |
| 4 guardian 阈值计算式 | 给出两路径公式：超时路径 t₀＋5×5s＋4×10s＝**65–75s**；快失败路径 t₀＋4×10s＝**40–50s**；之后 +15s drain 才 SIGKILL；主线程冻结走超时路径；标注生产值来自外部 guardian.json 仓内无法核 | §1 新增「guardian」行 L22；§3(e) L53 |
| 5 M6 按臂区分 lateMs | 查明 `fence.lateMs/lastRenewedAt` 只取自主线程心跳（`heartbeat.ts` L206–229；`fence-backstop.ts` L122–126 透传），worker 代续期不计入 ⇒ 写明：主线程不冻＝`lateMs=0`；B/Ctrl 被冻＝`lateMs≤注入值＋40s`、`graceExhausted=false`、expired 0；guardian 重启只对 A（I1@90s）与 C（I2）要求 0，Ctrl@90s 预期 ≥1 | M6 L160；矩阵 L164–170 |

## 二、review §六 建议（指定纳入项）

| 建议 | 改法 | 位置 |
|---|---|---|
| 4 补「D 心跳轻量化」处置 | **否决**并登记：卡住的是 I/O 完成，与字节数/SQL 负担无关；三种变体分别落入第 3 条／破坏事件语义／(a) 禁区 | §4.4 第 10 条 L120；第 5 条补「B 维护连接是唯一例外」L115 |
| 5 M2/M6 采样器与 healthz 字段读法 | M2＝生产同款 `loop-lag.ts` 50ms 采样器（healthz `loop.lagMs` 逐窗取 max＋`[loop-lag]` 行；>10s 出 stall 行）；M6 列全 `fence.*` 字段与日志行 | M1 L155、M2 L156、M6 L160 |
| 6 I2 Ctrl 降级预案 | 拔线后 Ctrl 不复现且无 `SQLITE_IOERR`/`RENEW_RETRY` 行 ⇒ 本轮无结论，不得以 B/C「未 stall」宣称通过 | §5.2 I2 L146 |

## 三、偏离／未采纳说明

1. **必改 3 措辞收紧**：review 写「`workerRenewCount=0` 证明 worker 续期同样被卡」。三次停顿 ≤35s 远低于宽限 240s，计数 0 只证明「代续期从未触发」，不构成被卡证据 ⇒ 改为「未触发＋同盘不免疫是 §8.6 机制推断、未实测」。
2. **M1/M2/M6 改为臂×注入矩阵（非弱化）**：原稿对 C 要求 I1 下 ≤500ms 不可达（I1 是线程内 sleep，与盘无关）、对 B 要求 I1@90s 0 重启不可达（B 不管写本身）。矩阵把硬界放到各臂的目标注入上（A←I1-append、B←I1-ckpt、C←I2），Ctrl「须咬合」保留，B/C 的 I1@90s 预期重启如实登记；M3–M5 仍全臂全绿。
3. **B 验收「`[loop-lag]` max<1000ms」加如实口径**：仅在无盘级停顿日成立；发生盘级停顿 ⇒ B 不背书、转 C。
4. **未动项**：review §五「32 写口计数」「内置盘容量／pmset 现值」仍标仓内无法核，未改数值；4.0/4.2/4.3 正文未改。
5. 待 spike 实测、本稿不预设结论：只读连接能否跑 PASSIVE（§5.1 第 0 项）、`query_only` 是否拒 PASSIVE。

## 四、修订二：delta-review §5（必改 1–4＋建议 5）→ 改法 → 位置

> delta-review 结论「有条件通过」；§5-1 为实质必改（源头 review §四.4，builder 照办但事实表「只取已落盘证据」须纠），§5-2–4 为小必改。
> 行号＝修订二后原稿行号。所有引用均已回源（见本节末「核验」）。

| delta | 改法 | 位置 |
|---|---|---|
| **必改 1** guardian 杀线取错超时参数（:22/:53/:94/:145/:160/:168） | 事实表补生产 `timeoutMs=30000`（落盘证据：`事故-稳定版fence自停-2026-12-01.md` L28「`timeoutMs=30000`，非 5s」、`writer-fencing.md` L700「intervalMs 10s + timeoutMs 30s，5 败 ≈ 200s」）。(e) 改为**生产口径**：超时路径 t₀＋5×30s＋4×10s＝**190–200s**（快失败 40–50s 不变）；**仓内缺省单列**：连败 3 ⇒ t₀＋3×5s＋2×15s＝**45–60s**（快失败 30–45s）；余量「≈30s」→ **≈155s**（190−35）。右栏改为「spike **钉死所用 guardian 配置并据此选 N**：生产口径 N≥240s 才越线（围栏靠 backstop 活到 360s）；I1@90s 生产口径不越线 ⇒ 全臂 0、A 的 0 不构成区分；仓内缺省口径 90s 越线 ⇒ Ctrl 预期重启、A 0；I1@45s 仅仓内缺省口径压线」。连带：C 验收「45s/90s guardian 0」标注须含越线注入才有区分力；I1 的 N 集 {5,30,45,90}s → **{5,30,90,240}s**；M6 与矩阵 I1-append 行的 guardian 判读全部改为「按钉死配置、越线 N」口径 | §1 guardian 行 L25；§3(e) L56；§4.2 验收 L97；§5.2 I1 L148；M6 L163；矩阵 L171 |
| **必改 2** :20/:36 证据归属 | `backup-worker.ts` L21–22 实测的是 `query_only=ON` 拒写类语句（`VACUUM INTO` 被拒 `attempt to write a readonly database`），非「只读连接拒写类 PRAGMA」；`readOnly:true` 能否跑 PASSIVE 归 spike 第 0 项。§2「只有两个落点」改「**若只读被拒**则两个落点」 | §1 checkpoint 面 L23；§2 L39 |
| **必改 3** :21 触发阈值 | 代续期待命判据＝静默 < 主线程续期周期 **40s**（`renew-backstop.ts` L293–294 `if (silentMs < input.intervalMs) return`），非宽限 240s；27–35s < 40s 故未触发。「远低于宽限」→「低于 worker 代续期触发线 40s」 | §1 围栏行 L24 |
| **必改 4** :53 右栏残留 | 「被验臂 0 重启」与矩阵冲突 → 「B/C 在越线注入下 guardian 重启如实登记；A 0」 | §3(e) 右栏 L56 |
| 建议 5 M6 读法 | 补：`lateMs` 仅滞后 > TTL/2（60s）才更新（`heartbeat.ts` L207–209，初值 0）⇒ 冻结 <~60s 的臂读数恒 0、不具区分力；区分冻结以 M1/M2 为准，M6 另记 `ageMs` 峰值；冻结 ≥40s 的 I1-append 臂加「`workerRenewCount` ≥1」正向预期 | M6 L163 |

**核验**（回源 HEAD，只读）：`packages/core/src/survival/guardian.ts` L20–21（15s/5s/3/15s）；`scripts/guardian.mjs` L346 探针（`timeoutMs`）→ L376 连败判定 → L390 `sleep(intervalMs)`（两路径公式结构成立）；`writer-fencing.md` L700；`事故-稳定版fence自停-2026-12-01.md` L28；`renew-backstop.ts` L293–294；`heartbeat.ts` L207–209；`backup-worker.ts` L21–22。
**未动**：I2 行 C「guardian 0」（10s 掉线远低于任一口径杀线，区分力由 M1/M2 承担）；§4.4 第 7 条「不放宽 guardian」；原稿其余节。
**纪律**：只改 `docs/quality/` 两文件；未碰代码/契约/yaml；未 commit/push/部署。
