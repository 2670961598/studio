# delta 复核：`fence-token-first-plan.md` rev.2 ← review §6 必改 1–5

> 复核人：LEAD verifier（GLM-5.4，只读；仅落本件）。时间盒 12 分钟。方法：逐条对照 review §6、revise-notes §1/§3 与 HEAD 源码；
> 必改行引用全部回源＋随机抽 4 处（候选 26 条，种子 20261208）。行号＝rev.2 稿行号。
> 结论档位：**有条件通过**——5 项必改全部落实，未采纳项理由成立；新发现 2 处小必改（§4），均为事实/改动面精度，不动方案结论。

## 1. 逐项核验（review §6 必改 1–5）

| 必改 | 要求 | 落实位置 | 回源证据 | 判定 |
|---|---|---|---|---|
| 1（E1） | 巡检 20s→40s；时间线 t=40/80 | §0-2 :20、§1.3 :73-84、§4.4 :205、§9 :366 | `run.ts:230-233`（`:233 intervalMs: fenceHeartbeat.intervalMs`；`:216` 起跳）；`heartbeat.ts:118-119,133`（max(25,⌊ttl/3⌋)=40s）；静默判据 `renew-backstop.ts:293-294`（`silentMs < intervalMs` 待命）→ t=40 静默 3s 待命、t=80 静默 43s 代续期，自洽；全文无 20s/t=57/t=77 残留 | ✅ |
| 2（E2） | guardian 样例 45–60s 两路径；次序改配置依赖 | §1.5 :109-120、§4.4 :206-207、S15 :291、§7 :342、§8-6 :354-355、§9 :374-375 | 两份样例 `ops/launchd/guardian.example.json:27-36`、`ops/multicompany/guardian.example.json:28-37`＝10s/5s/3 次/15s；`guardian.mjs:343-346`（探活）、`:376-388`（达阈值 break）、`:395/:406`（SIGTERM/SIGKILL）；生产 guardian.json 确未入仓（`git ls-files` 仅两份 example）；「角色错位」已加条件（样例档不成立／头注档与无 guardian 档成立）；healthz 不应答标推演交 S15 | ✅（算术见 §4-3） |
| 3（C8） | 升必改；有方案（token/TTL 如何保证）；spike 含 S18 | C8 :135、I7 :146、§4.1 :166-167、§4.2 :174-177、§4.6 :218-235、§5-14/15、S9 :285、S18a–e :294-298、M8/M9、§7 :331/:340、§8-1 :346-348 | 方案＝资格制：`startWriterFenceHeartbeat`（`heartbeat.ts:128`）打 `heartbeatArmed`、`currentGrant()` 携带（`types.ts:32,65`）、不持久化；`claimWriterFence` 新 grant 经 `toGrant(next)`（`fence.ts:185-199`）天然无标记；无心跳者 `expired` 照旧（`fence.ts:255-260` 不动）→ I7「token 仍裁决、TTL 对无心跳者逐字节不变」成立。S18a（无资格不自愈）／S18b（排除期 ≤TTL＋30s 有界）／S18c／S18d／S18e（不继承）＋M8/M9＋阈值行齐备 | ✅（worker 透传见 §4-2） |
| 4（C6） | 「窗宽不变」收窄；WF §6.4 登记 | §0-3 :26、C6 :133、§8-3 :350 | 措辞＝「上界不变（TTL）、过期临界实例窗可变宽」；全文无「窗宽不变」残留 | ✅ |
| 5（E3/E4） | 写口数；注释位置；路径 | §1.2 :62-69、§0-2 :20、§9 :363-364/:376-377 | 「头注 :18 与行内注释 :320」双引（两行均含「主线程卡在写事务内持写锁」）；`packages/store/src/writer-lease.ts` 路径补全（:11-18 头注、:524 `openLedgerWriter`、600 行）；写口数见 §2-1 | ✅／⚠ |

## 2. 未采纳项裁定（revise-notes §3）

1. **E3「6 文件 8 调用点」未采纳——理由成立**。回源：`src/cli/` 恰 6 调用点（`postmortem.ts:70`、`company.ts:159`、`jobs.ts:87`、`cutover.ts:51`、`sandbox.ts:43`、`gray.ts:41`）；`company.ts:13`/`jobs.ts:14` 为 import，review 的 ×2 系把 import 计入。**但 rev.2 自身亦不准**（→ §4-1）。
2. **E4 双引——成立**。头注 :18 与行内 :320 均有该句，review「非头注」只对一半。
3. **不选「CLI 起心跳」——成立**。CLI 在写间隙也续展 → daemon 排除期由 ≤TTL 变 CLI 全程，且 CLI 无 guardian；保留为 §8-1 备选 B 供制作人裁定，处理得当。
4. **`renew-backstop.ts` 例外登记——方向对、定性不足**（→ §4-2）：非「可能 1 行」，是确定需改。
5. 未贴生产 guardian.json：仓内确无，改待裁 §8-6 合理。

## 3. 随机抽样对照（候选 26 条，种子 20261208 取 4）

| # | 稿内引用 | 源码实况 | 结果 |
|---|---|---|---|
| 1 | `healthz.ts:212`（ok 判定）、`:254-262`（fence 字段） | :212 `ok = advancing && chainOk`；:254-262 八字段，`lateMs` :261 | ✅ |
| 2 | `ledger-guard.ts:34-67, 157-180`、`:103-110` | :34-67 `LEDGER_WRITE_METHODS`；:157-180 逐方法包装；:106 `assertCurrent` 走 `runFencedTransaction` | ✅ |
| 3 | `events.ts:111-167`（SAVEPOINT）、§0-2 `:132-159` | :111 `appendEvent`；:132 SAVEPOINT；:159 RELEASE | ✅ |
| 4 | `derivation/persistent-gateway.ts:122`（直连 `ledger.db`） | :122 `createDerivationLedger(options.ledger.db)` | ✅ |

另：必改行全部引用回源均未漂移——`run.ts` :191/:208-214/:216/:230-233/:467/:518-522/:574-579；`fence.ts` :168/:176/:184/:255-260/:277-281/:291/:319/:325（360 行）；
`renew-backstop.ts` :16/:18/:46-47/:293-302/:304/:319-325；`heartbeat.ts` :118/:128；`guardian.mjs` 与两份样例；`writer-fence.test.ts:152-167`；backstop.test :48-50/:167-171/:296-297。
修订标记计数：必改1×4、2×5、3×19、4×3、5×8。

## 4. 新发现问题

**必改（小；事实/改动面精度，不改方案结论）**

1. **无心跳写口清单不全，且误判初版**（§0-7 :32、§1.2 :64/:68-69、C8 :135、§9 :376）。rev.2 把 grep 限定在 `apps/daemon/src` 后称「`seed-pricing` 无命中」「初版 7 处未复现」。全仓回源另有 3 个无心跳 `openLedgerWriter` 调用点：
   `apps/daemon/scripts/seed-pricing.ts:157`（owner `'cli:seed-pricing'`，bun 脚本）、`packages/store/src/rebuild.ts:45`（`'store:rebuild'`）、`packages/store/src/drill.ts:231`（`'store:drill'`）；
   全仓 `startWriterFenceHeartbeat(` 非测试调用仅 `run.ts:216` → 这 3 处与 cli/ 同类。实况＝**9 文件 9 调用点**（CLI 型 7＝cli/×6＋seed-pricing；store 工具 2）；初版「7 处」应即 cli/×6＋seed-pricing。
   改法：改为「cli/ 6 处＋scripts/seed-pricing＋store rebuild/drill＝9 个无心跳写口」并列 file:line，删「均未复现」。安全性不受影响（资格制按标记判、与计数无关；S18a/b/e 对「CLI 等价物」通用），但 §1 是事实节，须准。
2. **worker 资格透传是确定改动，非「可能 1 行」**（§4.2 :185-186、§4.6-4 :229）。`renew-backstop.ts:121`（`expected` 仅 `fenceToken/leaseId`）、`:151`（投影进 workerData）、`:304`（以 `{fenceToken, leaseId}` 重建 expected 调 `renewWriterFence`）——grant 上的 `heartbeatArmed` **必丢**，与结构化克隆无关。
   改法：改「`renew-backstop.ts` 确定需透传（:121 类型＋:151＋:304）」并如实计入改动面；同步修正 §4.2「`renew-backstop.ts` 不动」与 §5-6「不动 worker 兜底」（判据/宽限/锚点不动，仅加透传）；S18d 保留为验证项。

**建议（不阻塞）**

3. guardian 杀线算术：循环＝「探活(≤5s)→失败计数→达阈值即 break→否则 sleep 10s」（`guardian.mjs:343-346/:376-388/:390`），第 3 次失败后不再 sleep → SIGTERM＝3×5＋2×10＝35s（＋探测相位 0–10s），SIGKILL 再＋15s。样例档宜写 **SIGTERM 35–45s／SIGKILL 50–60s**，「45–60s」是上界；结论（样例档 guardian 先于围栏过期 80–120s）不变。另「超时 30s」不在 `renew-backstop.ts:16` 头注（该行只有「5 次/≈200s」）。
4. §4.6-1「CLI 无法自称」偏强：`startWriterFenceHeartbeat` 由 `@studio-next/store` 导出，无边界门禁禁止 cli/ import；「机制保证」成立于「唯一打标点」，建议改「cli/ 今日 0 处 import」。
5. `types.ts:54` `PersistedWriterFence extends WriterFenceGrant`：基接口加可选字段后持久记录类型亦有该字段，「不持久化」靠 `fence.ts:185-196` 显式构造保证——S18e 宜加「daemon_kv/锁文件镜像回读无该字段」断言。

## 5. 未核

- 生产 guardian.json（仓外）；rev.1 原文未见，「7 处＝cli/×6＋seed-pricing」为据 revise-notes §3-1 的推断。
- 前沿对比（§3）与 WF 行号未逐行比对（沿用 review §7 口径）。

## 6. 判定

**有条件通过**。必改 1–5 全部落实；未采纳项 1–3、5 理由成立，4 定性不足。立实现单前须落 §4 必改 1、2（均为一行量级的清单/措辞修正），建议 3–5 可随下一版处理。
制作人裁定 §8-1 三选一仍是前置条件（未裁定＝不立单）。
