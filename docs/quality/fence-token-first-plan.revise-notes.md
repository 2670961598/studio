# 修订说明：`fence-token-first-plan.md`（§1–§4＝rev.2 ← review §6 必改 1–5；§5＝rev.3 ← delta-review §4）

> 修订人：LEAD builder（GLM-5.4）。只改原稿；未碰代码/契约/yaml；未 commit。rev.2 原稿 332 → 385 行；rev.3 385 → 408 行（<600）。
> 改前对 review 的 E1–E4 逐条回源核证（grep/read，HEAD）；两处 review 自身不准，按实测落稿（见 §3；**§3-1、§3-4 已被 §5 撤回**）。
> 行号为改后原稿行号；原稿内每处修改带 `<!-- revised: 必改N -->`（rev.2）或 `<!-- revised: deltaN -->`（rev.3）。

## 1. 逐条映射

| 必改 | review 要求 | 改法 | 新章节 / 行号 |
|---|---|---|---|
| 1（E1） | worker 巡检 20s→40s；时间线 t=57/77→t=40/80 | 引 `run.ts:230-233`（`intervalMs: fenceHeartbeat.intervalMs`）；§1.3 时间线重排（t=40 待命、t=80 BUSY→transient、每 40s 重试；锁死结论不变）；§0.2/§4.4/§9 同步 | §0.2 :20；§1.3 :73-84；§4.4 :205；§9 :366 |
| 2（E2） | guardian 数字改区间；三线次序改配置依赖；「角色错位」加条件 | §1.5 重写：样例两份 `guardian.example.json`（10s/5s/3 次/15s→45–60s）vs `renew-backstop.ts:16` 头注口径（≈200s）；生产 guardian.json 未入仓不可核证；次序配置依赖，样例档「角色错位」不成立、头注档/无 guardian 档成立；healthz 不应答标为推演交 S15 取证；新增待裁 §8-6 贴生产三值 | §1.5 :109-117；§4.4 :207；S15 :291；§7 :342；§8-6 :354-355；§9 :374-375 |
| 3（C8） | 升必改；spike 增 S18；实现二选一（CLI 起心跳／自愈仅对已起心跳 grant） | **方案＝资格制**（§4.6）：自愈只对 `startWriterFenceHeartbeat` 打标的 grant 开放（`heartbeatArmed`，全仓唯一打标点、不持久化、`claimWriterFence` 零改动）；无心跳 CLI 保持今日严格 TTL 逐字节不变。C8 行重写为「唯一实质安全回归」；新增不变量 I7；§4.2 加「资格」行＋workerData 例外登记；§5-14/15；S9 加 `renewSeq` 严格单调；新增 S18a–e（无资格不自愈／排除期有界／有资格自愈／worker 资格／不继承）、变异 M8/M9、阈值行「C8 资格」；§6.5 明确 `:158-167` 仅加分支不删断言；§8-1 改为三选一、未裁定不立单 | §0-3 :23、§0-7 :32-33；C8 :135；I7 :146；§4.1 :166-167；§4.2 :174-177, :181-186；§4.6 :218-234；§5 :253-254；S9 :285；S18 :294-298；M8/M9 :311-312；§6.5 :323；§7 :329, :340, :342；§8-1 :346-348 |
| 4（C6） | 「窗宽不变」→「上界不变（TTL）、过期临界实例窗可变宽」；WF §6.4 如实登记 | §0-3 与 C6 行同改；补「旁人接管延迟最多多一个 TTL，安全不变、可用性变差一档」；§8-3 加 WF §6.4 登记项 | §0-3 :26；C6 :133；§8-3 :350 |
| 5（E3/E4） | CLI 写口数；「头注」→行内注释；`writer-lease.ts` 路径补全 | 写口按 grep 实测 **6 文件 6 调用点** 逐点列 file:line（见 §3-1）；注释位置写「头注 :18 与行内注释 :320」（见 §3-2）；路径补 `packages/store/src/writer-lease.ts`（§1.2 两行、§4.2、§9） | §0.2 :20；§1.2 :62-64, :68-69；§4.2 :183；§9 :363-364, :376-377 |

## 2. review 其它建议的处置

- 采纳：§4「并发 worker 须断言 renewSeq 严格单调」→ S9 :285、S18d :297。
- 采纳：§5「spike 增 S18 计 `writer-lease-held` 次数与排除时长」→ S18b :295。
- 部分采纳：§6-2「或贴生产配置证据」→ 仓内无生产 guardian.json，无法贴；改为待裁 §8-6 + S15 顺带取证 healthz 应答行为。
- 保留原稿纪律：§6.4 证据形态、HEAD 对照、§6.5 换口径不删断言、§7 阈值结构均未弱化，仅加严（变异 7→9、必过项 +S18）。

## 3. 未采纳 / 与 review 不一致项（附理由）

1. **〔rev.3 撤回，见 §5-1〕E3「6 文件 8 调用点」未采纳**。rev.2 在 `apps/daemon/src` 全树 grep `openLedgerWriter`：cli/ 下恰 6 处调用
   （`postmortem.ts:70`、`company.ts:159`、`jobs.ts:87`、`cutover.ts:51`、`sandbox.ts:43`、`gray.ts:41`）；
   `company.ts`/`jobs.ts` 各仅 1 处调用＋1 处 import，无 ×2（此半句仍成立）；但「初版 `seed-pricing` 在 cli/ 下无命中」系 grep 范围漏检——
   该调用点在 `apps/daemon/scripts/seed-pricing.ts:157`，另有 `packages/store/src/rebuild.ts:45`、`drill.ts:231`。实况 9 文件 9 调用点。
2. **E4「非头注」未采纳一半**。该句「主线程卡在写事务内持写锁」在 `renew-backstop.ts` **头注 :18 与行内 :320 都有**；初版「头注原文」并不错，只是不全。改为双引。
3. **「CLI 写者起心跳」不作为建议项**（§4.6）：CLI 会在两次写之间也持锁续展，daemon 排除时长由 ≤TTL 变 CLI 全程，比今日更差；CLI 无 guardian 仍无界。保留为 §8-1 的备选 B 供制作人裁定。
4. **〔rev.3 改口，见 §5-2〕§4.2「renew-backstop.ts 不动」加例外登记**而非删句：rev.2 按「worker 资格若不能随 workerData 克隆则需透传 1 行」登记为「可能 1 行」。
   此定性不足——`renew-backstop.ts:121/:151/:304` 对入参做显式投影，标记必丢，透传是确定改动。

## 4. 仍为推演、待 spike 的数字

worker 巡检相位（t=40/80 取整列示）、guardian 两档杀线（样例档 SIGTERM 35–45s／SIGKILL 50–60s 为源码算术，生产值仍未核）、卡顿期 healthz 不应答、S18b 的 `held` 次数公式。全部已在原稿相应处标注，落盘前不得引用为事实。
~~workerData 是否携带 `heartbeatArmed`~~——rev.3 已定：`renew-backstop.ts:121/:151/:304` 显式投影只取 `{fenceToken, leaseId}`，标记**必丢**，与克隆无关（§5-2），不再是推演项。

## 5. rev.3 修订记录 ← `fence-token-first-plan.delta-review.md` §4

> 时间盒内短输出直接改。改前回源（grep/read，HEAD）：全仓 `openLedgerWriter(` 非测试非定义 10 处（daemon `run.ts:191` ＋ 无心跳 9）；`startWriterFenceHeartbeat(` 非测试仅 `run.ts:216`
> （导出 `packages/store/src/index.ts:190`）；`renew-backstop.ts` :121/:151-152/:304；`guardian.mjs` :343-346/:376-388/:390/:399；`renew-backstop.ts:16` 头注；`types.ts:32/:54/:65`。
> 方案结论与安全性论证不变；改动均为事实精度与改动面如实计入。标记 `<!-- revised: deltaN -->`（N＝delta-review §4 条号）计数：delta1×8、delta2×8、delta3×8、delta4×3、delta5×4。

| 条 | 要求 | 改法 | 原稿位置（rev.3 行号） |
|---|---|---|---|
| 必改 1 | 无心跳写口＝9 文件 9 调用点；删「均未复现」；安全性论证不变 | §0-7／§1.2 表行／C8／§4.6 原则与「对 daemon 的影响」／§9 统一改 **9 文件 9 调用点**（CLI 型 7＝cli/×6＋`scripts/seed-pricing.ts:157`；store 工具 2＝`rebuild.ts:45`/`drill.ts:231`，逐点 file:line＋owner）；§1.2 计数复核改为全仓 grep 口径并**撤回**「均未复现／`seed-pricing` 无命中」（rev.2 漏检原因：限定 `apps/daemon/src`）；心跳口径改「全仓非测试调用仅 `run.ts:216`」；新增一句「资格按标记判、与计数无关，S18a/b/e 对 9 处通用」以保持 C8 论证 | :34、:65、:72-74、:141、:229、:246、:390-392 |
| 必改 2 | worker 资格透传＝确定改动；改 §4.2「renew-backstop 不动」与 §5-6；并入改动面 | §4.2 标题补注；删「例外登记／可能 1 行」，改为独立条目「`renew-backstop.ts` 确定需改——资格透传」：`:121` 类型加可选 `heartbeatArmed`、`:151` 投影、`:304` 透传，3 处 ≤3 行；判据/宽限/巡检/锚点不动；§4.6-4 同步改「必丢，确定改动」；§5-6 由「不动 worker 兜底」改「不动判据与参数，仅加透传」；§8-1 A 案「零成本」改为实列改动面；新增变异 **M10**（`:304` 不透传 → S18d 红），§7 变异 9/9 → 11/11；§9 兜底条加「资格透传改点」；S18d 保留为「透传生效」验证项 | :175、:192-195、:240-242、:255、:324、:349、:361、:376-378 |
| 建议 3 | guardian 杀线算术 SIGTERM 35–45s／SIGKILL 50–60s | §1.5 写出算式（探活≤5s→计数→达阈值 break 否则 sleep 10s，第 3 次失败后不 sleep：3×5＋2×10＝35s＋相位 0–10s，SIGKILL ＋15s；`guardian.mjs:343-346, 376-388, 390, 399`）；全文「45–60s」改为 SIGTERM/SIGKILL 双值（§1.5／§4.4／S15／§7／§8-6／§9）；「超时 30s」头注无出处，**撤回**（`renew-backstop.ts:16` 只有「5 次/≈200s」）；结论（样例档 guardian 先于围栏过期 80–120s）不变 | :118-119、:122、:216、:302、:355、:368、:376、:388-389 |
| 建议 4 | 「CLI 无法自称」→「cli/ 今日 0 处打标，机制保证依赖唯一打标点」 | §4.2 资格行与 §4.6-1 改口：`startWriterFenceHeartbeat` 经 `@studio-next/store` `index.ts:190` 导出、无边界门禁禁 cli/ import，故「cli/ 0 处」是实况；机制保证落在「唯一打标点」；并注明若日后有无心跳写口起心跳即 C8 无界路径，由 S18a 守住 | :183、:233-235、:392 |
| 建议 5 | S18e 加「持久记录回读无该字段」断言 | S18e 场景加「接管后与每次写后 `readPersistedFence`＋锁文件镜像回读」，期望加「daemon_kv 与镜像均无 `heartbeatArmed`」，注明依据 `types.ts:54` `PersistedWriterFence extends WriterFenceGrant`（持久化侧类型随之有该字段，不持久化只靠 `fence.ts:185-196` 显式构造）；新增变异 **M11**（写回落进 daemon_kv → S18e 红）；§9 加 `types.ts` :32/:54/:65 条 | :309、:325、:349、:393 |

- 原稿新增 §10 修订记录（rev.2／rev.3 两行）。
- 本件 §3-1、§3-4 标注「rev.3 撤回／改口」并指向本节；§4 推演项「workerData 是否携带 `heartbeatArmed`」关闭。
- 未采纳：无。delta-review §5「未核」两项（生产 guardian.json、前沿对比/WF 行号）沿用，rev.3 亦未核。
