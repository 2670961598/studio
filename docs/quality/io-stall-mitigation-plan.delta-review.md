# delta 复核：`io-stall-mitigation-plan.md` 修订稿 ← review §四 必改 1–5

> 复核人：LEAD verifier（GLM-5.4，只读；仅落本件，未改原稿/代码，未 commit）。时间盒 12 分钟。
> 方法：逐条对照 review §四/§六、revise-notes §一/§三 与 HEAD 源码；必改行引用全部回源＋抽 4 处 file:line。
> 行号＝修订稿（174 行）行号；`<!-- revised -->` 标记 19 处。
> 结论档位：**有条件通过**——必改 1–5 全部落实、未弱化；新发现 **1 项实质必改**（guardian 杀线取错超时参数，波及 spike 判定）＋3 处小必改。

## 1. 逐项核验（review §四 必改 1–5）

| 必改 | 要求 | 落实位置 | 回源证据 | 判定 |
|---|---|---|---|---|
| 1 | B 改「新增 PASSIVE 面」，成本补计 | §1 :20、§4.1 ②/成本/验收 :74/:79/:81–83、M7 :161 | `packages/store/src/wal.ts:19-29`（:20 TRUNCATE、:27 busy≠0 抛）确不可复用；成本 1→1–2 实现单；验收改三项可断言读数 | ✅ |
| 2 | 钉死 B 连接模型二选一 | §2 :36、§3(a) 例外条款 :46、(b) :47、§4.1③ :75、§5.1 第 0 项 :139、I1 拆分 :145 | 取 (ii)；护栏＝单条 PRAGMA＋SQL 白名单备选＋变异用例；注入机制已写明（闭合 review §五遗留） | ✅（证据归属见 §5-2） |
| 3 | 围栏行补 §10 口径 | §1 :21 | `renew-backstop.ts:46-48`（宽限=2×TTL）；`fence-backstop.ts:77`（缺省采纳）、:124 `backstopReady`；`writer-fencing.md:696-698`（宽限+TTL=360s）；哨班 1615 L9 `workerRenewCount 0 / backstopReady=true / lateMs 64,826` | ✅（措辞见 §5-3） |
| 4 | guardian 两路径计算式 | §1 :22、§3(e) :53 | **结构成立**：`guardian.mjs:343-346` 探针→:358-368 判定（达阈值 `break`）→:383 `sleep(intervalMs)` ⇒ 超时路径 t₀+5T+4I、快失败 t₀+4I；`guardian.ts:20-21` 缺省 5s/15s/3/15s | ⚠️ **参数错**（§5-1） |
| 5 | M6 按臂区分 lateMs | M6 :160、矩阵 :164–170 | `heartbeat.ts:206-229`（lateMs=解卡时刻−上次续期，主线程心跳）；`fence-backstop.ts:118-128` healthz 透传（:123 workerRenewCount 独立、:126 lateMs）；`healthz.ts:112-118` 六字段齐 | ✅（读法补一句，§5-5） |

## 2. 建议项 4–6（review §六 指定纳入）

- **建议 4 D 心跳轻量化**：§4.4 第 10 条 :120 登记**否决**；事故二 L20 确列 D 为第四路线。理由成立——`synchronous=NORMAL` 下单行提交不 fsync（§2 :35 自洽），§11.1 A/B 证明写前阻塞即复现同签名；变体分别落入第 3 条／事件语义／(a)。✅
- **建议 5 采样器/healthz 读法**：M1 :155、M2 :156、M6 :160。`loop-lag.ts:74`（缺省 50ms）、:76/:95（>10s 出 `[loop-lag] stall` 行）；夹具 `apps/daemon/test/v2/serve/stall-attribution-ledger-append.test.ts` 在仓。✅
- **建议 6 I2 Ctrl 降级预案**：I2 :146——Ctrl 不复现且无 `SQLITE_IOERR`/`RENEW_RETRY` 行 ⇒ 本轮无结论，不得以 B/C「未 stall」过审。✅

## 3. 偏离/未采纳裁定（revise-notes §三）

1. **必改 3 措辞收紧——成立**：≤35s 停顿下 `workerRenewCount=0` 只证明「未触发」，review「证明被卡」确属过度推断。但触发阈值写错（§5-3）。
2. **M1/M2/M6 改臂×注入矩阵——非弱化**：原稿对 C/B 在 I1-append 下的硬界按构造不可达（线程内 sleep 与盘无关、B 不管写本身）；硬界保留在各臂目标注入（A←I1-append、B←I1-ckpt、C←I2），Ctrl「须咬合」三格全留，B/C 的 I1@90s 重启如实登记。成立。
3. **B 验收加「无盘级停顿日」口径——成立**：条件显式＋「B 不背书、转 C」，不构成放水。
4–5. 未动项如实标注；待 spike 项不预设结论。成立。

## 4. 抽样对照（4 处 file:line）

| # | 稿内引用 | 源码实况 | 结果 |
|---|---|---|---|
| 1 | `wal.ts` L1–9/L19–29 | :19 `walCheckpoint`、:20 `PRAGMA wal_checkpoint(TRUNCATE)`、:27 busy≠0 throw | ✅ |
| 2 | `heartbeat.ts` L206–229；`fence-backstop.ts` L122–126 | :206 `lateMs = before - lastRenewAt`、:229 `lastRenewAt = clock()`；:125/:126 透传 `lastRenewAt`/`lastRenewLatenessMs()` | ✅ |
| 3 | `renew-backstop.ts` L46–48；`fence-backstop.ts` L77 | :47 `return 2 * ttlMs`；:77 `graceMs = input.graceMs ?? defaultFenceBackstopGraceMs(...)` | ✅ |
| 4 | `backup-worker.ts` L21–22（「只读连接拒写类 PRAGMA」） | 原文＝源连接用 `readOnly:true` **且不设 `query_only`**，因后者把 `VACUUM INTO` 一并拒掉（实测 `attempt to write a readonly database`）——被拒的是 **query_only**，只读连接反而跑通了 VACUUM INTO | ⚠️ 归属错（§5-2） |

另回源无漂移：`guardian.ts:20-21`、`guardian.mjs:343-383`、`loop-lag.ts:74/76/95`、`account.ts:47-61`、`healthz.ts:112-118`、`writer-fencing.md:445/696-703`。

## 5. 新发现问题

**必改（实质，过审前）**
1. **guardian 杀线取错超时参数（:22/:53/:94/:160/:168）**。生产 `timeoutMs=30000` 有落盘证据：`事故-稳定版fence自停-2026-12-01.md:28`（「`timeoutMs=30000`，非 5s」）、`writer-fencing.md:700`（「intervalMs 10s + timeoutMs 30s，5 败 ≈ 200s」）。稿内 65–75s 混用了仓内缺省 5s 与生产 10s/5 败，对应不了任何一套配置。按生产值：超时路径 t₀+5×30+4×10＝**190–200s**（快失败 40–50s 不变）；仓内缺省（15s×3×5s）＝45–60s。连带：:53「余量≈30s」应为≈155s；「I1@90s 超杀线」在生产口径下**不成立** ⇒ Ctrl「须咬合 @90s 重启」格必失，按稿规即「本轮无结论」；:94 C「45s/90s guardian 0」失去区分力；仓内缺省下 I1@45s 恰压 45–60s 线。**改法**：事实表补生产 `timeoutMs=30000`（引上述两处）；(e) 改 190–200s；spike 钉死所用 guardian 配置并据此选 N（生产口径须 N≥240s 才越线，围栏靠 backstop 活到 360s）；同步改 :94/:160/:168。（源头在 review §四.4，builder 照办，但事实表「只取已落盘证据」须纠。）

**必改（小；事实/措辞精度）**
2. **:20/:36 证据归属**：`backup-worker.ts` L21–22 实测的是 `query_only` 拒 `VACUUM INTO`，不是「只读连接拒写类 PRAGMA」。改为「`query_only=ON` 拒写类语句（L21–22 实测）；`readOnly:true` 能否跑 PASSIVE 待 spike 第 0 项」。:36「只有两个落点」与 :139 第 0 项的第三可能相抵，改「若只读被拒则两个落点」。
3. **:21 触发阈值**：代续期待命判据是静默 < 续期周期 40s（`renew-backstop.ts:293-294`），非宽限 240s；27–35s < 40s 故未触发。改「低于 worker 续期周期 40s」。
4. **:53 右栏残留**「被验臂 **0 重启**」与矩阵冲突（I1-append@90s 下 B/C 为「如实」、预期重启）。改为「A 0；B/C 如实登记」。

**建议（不阻断）**
5. M6 补一句：`lateMs` 仅在滞后 > TTL/2（60s）时更新（`heartbeat.ts:207-209`，初值 0 :145）⇒ 冻结 <~60s 的臂读数恒 0，不具区分力；区分冻结以 M1/M2 为准，M6 另记 `ageMs` 峰值。冻结 ≥40s 的臂可加「`workerRenewCount` ≥1」正向预期。

—— 结论重申：**有条件通过**；按 §5-1–4 修正后可进制作人过审，无需再走一轮全量复核。
