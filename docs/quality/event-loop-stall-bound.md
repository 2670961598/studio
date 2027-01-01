# 事件循环停顿上界：boot 期全表事件扫描分批流式化（task-179 / P0）

> 依据：`docs/17-§2`（相位 1 事件派生索引 studio-dev-785；相位 4 尾落位对账步）、
> `docs/quality/writer-fencing.md` §7.4（同一事件循环上的同步阻塞）、§8（task-175 异步链校验）、§9（task-177
> checkpoint-first 启动）、`docs/20-§十三`（验证不过＝不应用）。
> 上游事实：`docs/sentinel-logs/部署事故-ARCH01-writerfence启动TTL-2026-11-29.md`「2026-11-30 15:11 第三次重部署尝试」。

## 1. 现场与归因（证据）

现场（2026-11-30 15:11 第三次重部署，新构建；daemon.log 同一段启动的行序）：`[boot-timing]` 累计 1.245s（checkpoint-first
生效）；`[loop-lag] lagMs=28701 seq=1180580`（boot 首拍哨兵索引重建）→ `[boot-timing] chain-reverify=77068ms（boot-reverify=
verified）` → `[loop-lag] lagMs≈44000 seq=1180601`（uptime≈121s；首次落位对账拍）→ soak 探活 `curl -m3` 无响应 → 门禁
SOAK_FAIL 回滚。即生产那次后台复核本身 77.1s 跑完并 verified；直接打破 soak 的是第二处停顿。

**归因方法**：隔离副本（生产台账 SQLite backup，1,187,644 行事件；独立公司目录副本；环回口 18788；PATH 不含执行器；
一次性随机网关密钥）以 `--inspect` 起真 daemon，2ms CPU profile 采样 302s，2s 间隔探 `/healthz`。

- profile（5704 样本）self time：`(garbage collector)` 139.9s；`queryEvents@ledger/events.ts` 85.3s；idle 36.4s；
  链校验 `countRows` 4.5s＋`canonicalJson` 0.8s（**可忽略**）。
- 时间线：10–105s 循环 ≈100% 落在 `queryEvents`＋GC——调用链 `collectPhase → eventIndexOf → rebuildEventIndex
  （ledger.queryEvents({company}) 同步物化 118 万行）→ applyEvents`；181s 起再次同形——调用链
  `runHarvestReconStep → reconIndexOf → fullRebuild（ledger.queryEvents() 无过滤）`，即 `harvestReconEveryTicks`=30 的
  首次落位对账拍。两段之间循环正常（125–130s 异步链校验跑完 ≈5s）。
- 探针：端口 +6.4s 可达；+8.4s 起 `unreachable:timeout`；首个应答 +129.8s＝`503 lag=117149 uptime=122689`；
  `[boot-timing] chain-reverify=120067ms（boot-reverify=timed-out）`。
- 异步链校验本体单独测量（同副本，内/外置盘）：批 p50 15ms、最大 40.3ms（外置盘 35.3ms），>100ms 批 0 个，loop-lag
  最大 83ms，GC 最大 11.8ms，总时长 ≈21s——**无 >100ms 同步段**。

**结论（更正 15:11 事故的初步归因）**：

1. 28.7s／44s 停顿源＝**boot 期两处同步全表 `queryEvents` 物化＋由此触发的 GC**（哨兵事件索引冷启动重建；落位对账索引
   首拍全量重建），不是 task-175 的异步链校验。异步校验是**受害者**：副本复现里停顿更长（下条），复核被冻到墙钟预算
   （120s）耗尽 → `timed-out`；生产 15:11 那次复核 77.1s 已 verified。
2. 历史上的启动期 lag 尖峰与旧构建的两次 33s 停顿＝task-175 之前**同步** healthz 全量校验；新构建已无此项。
3. 副本停顿（≈95–120s）比生产（28.7s）长：冷页缓存＋profiler＋内存紧张下的 GC；生产暖缓存口径 20–30s。

## 2. 判据：事件循环停顿上界

- **上界**：boot 期（含后台链复核在飞窗口）任何台账全表工作的**单个同步段 ≤100ms（目标）／≤500ms（硬界）**——覆盖
  `verifyEventsChainAsync` 各批与事件派生索引全量重建的各批；以 loop-lag 与「批间让出点间隔」两种观测验证。
- **拍长上界（修复后隔离实测补立）**：循环应答还不够——healthz 以「上次拍完成 ≤ `maxTickAgeMsOf`＝max(30s, 5×tickMs)」
  判 `tick-stalled`，**内联等待全量重建的拍**（流式重建 118 万行 32–42s）会把新进程在 soak 窗内打回 503。故含全表工作的
  拍不得等待全量重建：重建移出拍（首拍后的后台预热；在飞则该拍跳过本轮），拍内只余增量与可让出的扫描段。
- **不得**：改回同步、降低链判据、只调 TTL／宽限／预算／拍龄判据掩盖；`daemon.yaml`／契约／事件词零变化。
- 总时长须合理：重建总耗时与同步版同量级（暖缓存 ≈10–25s 量级，见 §5 实测）。

## 3. 方案

### 3.1 store：`streamEvents`——与 `queryEvents` 同集同序的分批流式读面

`ledger.streamEvents(filter, visit, opts)`（`packages/store/src/ledger/events-stream.ts`，摊入 `EventsFace`）：

- **语义 ≡ `queryEvents(filter)` 升序**：WHERE 同源（`company`／`issue`／`since`／`until`），行序 `(ts, id)` 升序；
  差别只在「分批交付、批间让出」——顺序敏感的累积器（哨兵索引 last-write-wins；对账索引「首条 PATROL／GATE_PASS」）
  逐字段等价于同步全量。`visit(batch)` 同步回调；返回 `{count, tipSeq, last, yields}`。
- **机制**（不新增主库索引、不改 schema、不写 WAL）：
  - 阶段 A 键扫描：按 **rowid 区间**（`NOT INDEXED` 强制 rowid 路径——无 `(ts,id)` 索引，键集翻页会整表重排）每批取
    窄键 `(ts,id)` 写入**连接级 TEMP 键表**（`WITHOUT ROWID`，主键 `(ts,id)`）。批界＝**扫描行数**（`rowid ≤ hi`），
    非命中行数——选择率再低单批也有界。
  - 阶段 B 有序取行：对键表做 `(ts, id) > (?, ?)` 行值键集翻页（走主键），JOIN events 取整行，经 `rowToEvent` 交付。
  - **快照＝链序前缀**：阶段 A 末次 `hi` 查询返回空（表内已无 `rowid > 前沿` 的行）到取链尾之间是同步段、无让出——此刻
    表内全部行都已入键表（键扫描不过滤），故取**此刻 `MAX(seq)` 为 `tipSeq`**：「seq ≤ tipSeq 的事件（匹配过滤者）全部已
    交付」对任何 append-only 库成立——既含逐行入账库（生产副本实测 `seq ≡ rowid` 全 1,187,644 行、零倒序），也含 v15
    补链库（链序=(ts,id) 序 ≠ rowid 序；若改取前沿行的链 seq 会偏小，重建后的增量段重复套用）。增量游标
    （`queryEventsAfterChainSeq`）不漏不重；阶段 B 期间新追加事件 seq 更大，归下次增量。空表 → `count=0、tipSeq=0`。
  - **让出**：每条语句后 `await yieldControl()`（缺省 `setImmediate`，与 `verifyEventsChainAsync` 同）；`signal` 已中止
    → 抛 `CONFIG_INVALID/store/events:stream-aborted`（未完成，不是结论）；`finally` 删键表（中止/异常不残留）。
  - **慢批自适应**：名义批 `EVENT_STREAM_BATCH_ROWS=1000`（钳位 100..5000）；**起步＝名义/4**（冷页缓存首批小读）；
    某批墙钟 >50ms → 批减半（下限 200）；连续 8 批 <10ms → 批翻倍（回到名义值）。时钟可注入（`now`），只影响批量
    不影响语义。单段上界＝名义批量的单批费用（§5）。
- 面向全量／近全量重建；选择性查询仍用 `queryEvents`（索引路径）。`dumpEvents`／`verifyEventsChain` 同步面不动。

### 3.2 哨兵事件索引（docs/17-§2 相位 1；studio-dev-785）

- `rebuildEventIndex` 改 async：`streamEvents({company}, (batch) => acc.applyEvents(batch))`；游标
  `{seq: tipSeq, ts: last.ts, lastId: last.id}`（空库 `0`／`''`）——与同步版「全量后取链尾」同义。
- `eventIndexOf` 改 async（缓存命中增量路径逐字不变；冷路径重建在飞时同 ledger 去重为一个 Promise）；`collectPhase`
  第五步 `await`。「重启/缓存缺失无条件全量重建、不信任持久游标回灌」（docs/17-§2）不变——只换读取机制。

### 3.3 落位对账索引（docs/17-§2 相位 4 尾；studio-dev-812 后续单）

- `fullRebuild` 改 async：`streamEvents({}, …)`；`cursor = tipSeq`、`lastTs` = 已交付最大 ts、`newEvents = count`。
- 调用链改 async 并逐级 `await`：`reconIndexOf` → `runHarvestRecon` → `runHarvestReconStep` → `runPhases`。delta 路径不变。
- **重建移出拍（预热）**——修复后隔离实测发现：首个对账拍内联等待流式重建 41.9s（run5）／31.8s（run6），循环虽应答，
  拍龄越过 30s → healthz `503 tick-stalled` 持续 11–16s，正落在健康转绿后的 soak 窗内（§5.1）。改法：
  - `warmReconIndex(ledger)`：拍入口 `runTick` 在 collect 相位之后调用（`companyDir` 已配时）——**幂等**（缓存／预热成果
    已在或在飞 ⇒ 零行为），冷启首拍的哨兵索引重建一完成才起一次**单飞**后台全量重建，结果只存进程内「预热成果」
    （**只建不提交**：游标／缓存仍只由对账主体成功后的 `commitReconIndex` 落盘）。不在 `runServe`（boot）起：boot 期链复核
    与哨兵重建已在同一循环上跑，预热再抢会把首拍拖长（run8 负载 20：首拍重建 196s、复核 120s 超时、预热 200s；
    run7 负载 7–10：62s／59s／64s），而首拍挡着 healthz `tick-never-ran`。
  - 对账拍取用走 `reconIndexForTick`：预热**在飞 ⇒ 返回 undefined，本轮跳过**（结果 `skipped='index-warming'`、零事件、
    游标不动，下一轮再对账——拍不等重建）；预热完成 ⇒ 取用并**追平其后追加的事件**（同内联全量的「取用时完整」）；
    无预热成果（直接调用面、预热失败后）⇒ 原路径不变（拍内流式重建并如实明报——此路径仍可能超拍龄，见 §6）。
  - 预热失败只记一行日志并让位（下一对账拍按原路径自行重建、`onProblem` 明报）——不吞：对账步仍是唯一明报口。
  - **槽键＝底层连接**（`ledger.db`）：serve 装配在交给拍之前把台账整体换成写口守卫 `Proxy`（`runtime.ts`
    `ledger = outbound.createStoreWriteGuard(ledger)`），故拍入口 `runTick` 的预热（`warmReconIndex(rt.ledger)`）与对账步
    拿到的**同为守卫句柄**；预热起在 `runServe`（boot）那一版手里才是守卫前原件，与拍手里的守卫句柄按 `Ledger` 对象作键会
    错身而过（run7 实测：预热 63.7s 完成后，首个对账拍仍自行重建 10.6s）。原件也仍被其它调用面持有（出站闸失败落账
    sink 持原件），直接调用面（`reconIndexOf`）两种句柄皆可——缓存／在飞／预热成果三槽一律按 `ledger.db` 作键：同一连接
    的任意句柄共享一份索引与预热状态，不依赖调用面拿到哪个句柄（语义不变——索引本就只属于那个库）。
- **扫描段时间片**：对账主体逐锚点同步做 `getJob`／目标与工位副本 `sha256`／内容门（`readFileSync`＋Unicode 计数正则）／
  侧车哨兵核验。118 万行库的锚点集一轮 1.2–3.9s（生产 daemon.log 旧构建每 30 拍一次 `[loop-lag]`，同周期；隔离副本
  负载 8–15 下 5.0–7.8s：run5 窗最大 5145／7841ms，run6 CPU profile 自 @224.1s 起 7.8s 连续无空闲样本）。改法：循环头按
  **时间片（25ms）或锚点数（400）**让出（`await yieldControl()`，缺省 `setImmediate`）——单个同步段 ≤ 25ms＋一个锚点的
  读盘/哈希/内容门。判定序、去重键、「先事件后搬运」「绝不覆盖」逐字不变；让出点之间只插入同进程其它异步面的工作，
  台账写入者唯一。

### 3.4 链快照 `checkedAt`（核查后不改）

后台全量完成态以校验**开始**时刻盖 `checkedAt`（chain-snapshot.ts 头注「保守」）——核查：报告只覆盖校验开始时计数到的事件集
（校验期间追加的事件不入本次报告），开始时刻才是「已验证前缀」的准确时间；改用完成时刻会高估新鲜度并拉长 TTL 复用窗。
判定为有意设计，**不改**。

### 3.5 同类全表调用面（登记，不在本单改）

`freshness`／`cost-guard/source`／`jobs-sources`／`pricing`／`gray`／`selfcheck-run` 仍有同步 `queryEvents({company})`。
副本 profile 的 131–181s 正常窗内未见其 >100ms 段（触发条件各异，非 boot 复核窗内必发）；同类机理，若 `[loop-lag]`
归因到它们则按 §3.1 同法改造（后续单）。平台镜像全量重扫（同步读 2454 个 JSONL）是另一类 fs 同步段，另行归因
 → §8 已归因并整段移出主线程（task-187）。
- **逐拍同步读盘（修复后 profile 新归因，未改）**：`recentDispatchWaitsMs → listTicketMirrors` 每拍同步逐单读工单镜像
  （run6 @111s／@235s 各 ≈2.1s 连续段，负载 8–12）；首拍后第 2–3 拍另有 `hist.ts selectRows`＋`readFileUtf8` 混合段
  ≈4.4s（含让出，非单块）。未过载生产量级未知（生产只读探针窗内单探 rtt 最大 2976ms，可能来自此处），另行立项。
- **整点批次窗（run7 新观察，未改）**：定时岗整点到点（`[scheduler] … 到点` 4 条 @10:00:01）及其后 ≈90s 的 capability
  `executor detect` 探测（`[capability] cap-gap … exit=refuse`）窗内，探活 rtt 逐拍 0.7–2.7s、窗最大 `[loop-lag]` 2690／
  3613ms，一次 3s 探活超时（+252.7s）。与对账拍（1181220／30／…）不同拍、不在链复核窗；未取 profile，不归因到具体帧。
  属既有拍内同步工作，不在本单改动面；部署窗若跨整点，soak 探活可能因此失败（§7）。

## 4. 测试与变异口径

- store `packages/store/test/v2/chain/events-stream.test.ts`（17 例）：流式 ≡ `queryEvents`（逐事件 deep-equal，含同 ts
  多 id、ts 回填、company/issue/since/until 过滤、空库）；快照前缀（流式期间追加的事件不进入本次、`tipSeq` 后增量可见；
  v15 补链序库 `tipSeq=链尾`、增量段零重复）；批界＝扫描行数（零命中过滤照常让出、键扫描批数与选择性无关——恒定时钟下
  等式＋与时钟无关的下界）；让出次数与次序（`yields`＝注入让出点计数＝键扫描批＋非空整行批；每个让出点外部回调先于
  下一批）；**默认让出路径**（不注入 `yieldControl`）：setImmediate 哨兵观测每个整行批前真实回环；中止（抛出、键表清理、
  余下批次不交付）；`batchRows` 钳位；慢批自适应（注入时钟：批长序列 `250,200,200,200×8,400×8,余数`）。
- daemon `apps/daemon/test/v2/sentinel/event-index-stream-lag.test.ts`「大链异步校验期间最大 loop-lag 上界」（3 例；
  合成链 28,837 行／5 千单，含 company 过滤行、同 ts 多 id、ts 回填——链序≠rowid 序≠(ts,id) 序）：并发跑
  `verifyEventsChainAsync`＋`eventIndexOf` 冷启动重建＋`reconIndexOf` 全量重建，**注入计时模型**按段内行数计费
  （整行批 50µs/行、键扫描批 5µs/行，各取实测 ≥5× 余量）→ 最大同步段 ≤100ms 目标、单批 ≤ 名义批量、每个整行批后
  必有让出；**真实时钟旁证**：最大 loop 间隙 < 同步全表参照的 1/3（与机器负载无关）且 <500ms 硬线。索引结果与同步
  `buildEventIndex(queryEvents)`／`reconIndexFromEvents(queryEvents)`（保留的同步参照面）逐字段等价；重建完成即写游标、
  完成前读不到本路游标；重建期间追加的事件在 `await` 返回前被增量追平（等价于同步全量的「取用时完整」）。
- 同文件追加（§3.3 两处）：**对账扫描段时间片**——合成锚点集跑 `runHarvestRecon`，流式那次**不注入** `yieldControl`
  （直接覆盖生产默认让出路径），`getJob` 内埋 setImmediate 哨兵计片界真实回环：回环数 ≥ ⌈锚点数/400⌉−1（结构下界，
  与负载无关）；同步参照＝显式注入空让出，回环 0 次自证。片内锚点 ≤400（结构上界）、真实最大 loop 间隙 < 同步参照的 1/3
  且 <500ms；**预热**——预热成果被对账拍取用后与「拍内重建」逐字段等价且游标追平、取用前 kv 游标不落；预热在飞时该拍
  `skipped='index-warming'`、零事件、游标不动，完成后下一轮取用；预热期间（键扫描已过之后）追加的事件被追平；
  预热经 `Proxy` 句柄起、拍用原件取（镜像 serve 装配的写口守卫）。
- 回归：task-175／177 全部用例（`events-chain-async`、`chain-snapshot*`、`healthz-175`、`lifecycle-limits`、
  `boot-timing`）；既有索引测试（`events-index-incremental`、`harvest-recon-incremental`、`harvest-recon-r4`、
  `evidence-export-wiring`）改 `await` 后语义不变。
- 变异（真实改码 → 转红 → 复原）：① 去掉批间让出 → 让出/上界用例红；② 批量上限放大（名义与钳位 100000）→ 上界用例红；
  ③ 冷启动重建改回同步 `queryEvents`（哨兵、对账各一处）→ 上界用例红（未走流式面；真实间隙 ≥ 同步参照）；
  ④ 游标不写／提前写／对账游标不落盘 → 游标用例红；另 store 面：`tipSeq` 改取前沿行链 seq → v15 补链序用例红；
  ⑤（§3.3）去掉扫描段让出／放大片长与锚点上限 → 扫描段用例红；预热在飞不跳过（拍内照等）→ 跳过用例红；预热成果取用
  不追平 → 追平用例红；槽键改回 `Ledger` 对象 → 跨句柄取用用例红（预热经守卫句柄起、拍用原件取不到 → 拍内重建）；
  ⑥ 默认让出改成只走微任务（`await Promise.resolve()`；对账扫描段 `harvest-recon.ts`／store `events-stream.ts` 各一处）
  → 扫描段用例红（片界回环 0 次）／store「默认让出路径」用例红（哨兵 0 次）——独立 verifier 曾判此变异逃逸，返工后钉住。
- 隔离实测：`scripts/ops/measure-chain-lag.mjs`（异步校验＋流式重建的单批分布／loop-lag）与隔离副本 daemon 重跑
  （修复前后 `[loop-lag]`、`boot-reverify` 结果）。

## 5. 实测（隔离副本，1,187,644 行；外置盘；SQLite 3.54.1）

（task-179 落盘值；生产口径以部署后 `[loop-lag]`／`[boot-timing]` 行为准。）

| 项 | 冷（首轮） | 暖（后续轮） |
|---|---|---|
| 阶段 A 键扫描 2000 行/批（594 批） | p50 — ／ max 85.8ms ／ 总 10.1s | p50 1.7ms ／ max 8.1ms ／ 总 1.2s |
| 阶段 B 取行 1000 行/批（1188 批，不含 rowToEvent/apply） | avg 13.9ms ／ max 226.5ms ／ 总 16.5s | p50 4.3ms ／ p99 8ms ／ max 26ms ／ 总 5.5s |
| 阶段 B 取行 500 行/批 | — | p50 2.0ms ／ p99 4ms ／ max 10ms ／ 总 5.2s |
| 同步 `queryEvents({company})`（修复前重建读取） | 副本单段 ≈95s（含 GC）；生产 28.7s | — |

修复后整进程实测见 §5.1。

### 5.1 整进程实测（隔离副本 daemon 重跑，run5–run8）

各 run 的负载与原始行散见 §3.3／§3.5／§7，此处只汇整进程级读数（生产口径以部署后 `[loop-lag]`／`[boot-timing]` 行为准）：

| 项 | 读数 | 出处 |
|---|---|---|
| 首拍哨兵索引流式重建（healthz `tick-never-ran` 窗） | 隔离实测 60–78s；负载 7–10（run7）62s、负载 20（run8）196s | §3.3、§7 |
| 后台链复核（`boot-reverify`） | run7 59s；run8 120s 超时（预热起在 boot 期抢同一循环时） | §3.3 |
| 对账索引全量重建 | 拍内联等待：run5 41.9s／run6 31.8s → `503 tick-stalled` 持续 11–16s；预热：run7 63.7s／run8 200s | §2、§3.3 |
| 槽键错身（预热起在 boot、按 `Ledger` 对象作键） | run7：预热 63.7s 完成后，首个对账拍仍自行重建 10.6s | §3.3 |
| healthz 过渡形态 | run7：+0.1s 拒连 → +10.2s 首应答 → +72.8s 转 200，全程 `unreachable=0` | §7 |
| 对账扫描段（时间片之前） | 生产旧构建 1.2–3.9s／轮；隔离负载 8–15 下 5.0–7.8s | §3.3 |

读法：run5／run6 证明「循环应答不够、拍长越界」（§2 拍长上界的由来）；run7／run8 证明预热不能起在 boot、槽键不能按
`Ledger` 对象（§3.3 两条改法的依据）。预热移到拍入口 `runTick`＋槽键改按连接**之后**的整进程读数本单未再跑隔离重跑，
以部署冒烟 deploy 日志的 `summary`／`state.health`（§7）为准，不在本表编数。

## 6. 已登记限制

1. 流式重建与异步链校验、拍循环仍在同一事件循环交替推进（§9.7-1 同边界）；真并行需 worker 线程只读连接，本单不做。
   **task-182 后续**：链全量复核已移入 worker 线程（≥5 万行；writer-fencing §9.8）——本条只剩「流式重建 × 拍循环」一层；
   1,196,365 行副本实测索引重建 52.8s→≈10–12s、主线程 loop-lag max 181ms→33ms。
2. TEMP 键表落 SQLite 临时库（`temp_store` 缺省文件，系统临时目录，≈50MB/百万行），随连接关闭消失；批间让出使
   单条语句外的同步段为零，但单条语句内的冷页 I/O 仍受盘速影响——由慢批自适应收敛，上界以 loop-lag 实测为准。
3. §3.5 的同类全表调用面未改；平台镜像重扫的同步 fs 段未改。
4. `eventIndexOf` 的 company 过滤重建＋无过滤增量这一既有不对称（多公司同库时）不在本单范围。
5. 对账索引只保证「有预热成果（或预热在飞）时拍不等全量重建」：预热失败、或 `companyDir` 未配而未预热时，对账拍回退到
   拍内流式重建（run7 实测 10.6s；重载 31.8–41.9s）——仍可能越过 healthz 拍龄判据，届时如实 `tick-stalled`。
6. 拍内其余同步工作（§3.5：逐拍同步读盘、整点批次窗）未改：探活 rtt 尖峰 0.3–2.7s 与偶发 3s 超时仍可能出现（run7
   一次，落在整点批次窗）；soak 探活失败仍硬回滚——部署窗避开整点前后（runbook §3.5）。

## 7. 部署门禁复盘：两种 not-ready 必须分得清（判据不变）

15:11 回滚的直接触发是 soak 探活 `curl -m3` **无响应**；而同一启动窗内 healthz 另有大量 `503 chain-verifying`（后台复核
在飞、进程在应答）。两者在旧摘要里都压成 `not-ready`，事后只看门禁日志分不清「预期的在飞 503」与「循环被冻」。

| 探测形态 | healthz | 含义 | 门禁处置（不变） |
|---|---|---|---|
| 进程在应答 | `503`，`reasons` 含 `chain-verifying` | checkpoint-first 生效，旧前缀后台复核中 | 等待上限（≥240s）内继续等；soak 窗内出现仍重置观察窗 |
| 无应答 | 连接拒绝／超时（`http=null`） | 新进程未起（过渡态）或**事件循环被冻／进程挂死** | 过渡态继续等；上限内未健康 → exit 2；soak 内失守 → exit 3 硬回滚 |
| 进程在应答 | `503`，`reasons` 含 `tick-never-ran` | 首拍未完成（冷启动索引重建，分批让出，循环应答；隔离实测 60–78s） | 预期过渡态：等待上限内继续等；不计入「循环被冻」 |
| 进程在应答 | `503`，`reasons` 含 `tick-stalled` | 拍已跑过而拍龄越过判据——拍内有长同步段（修复前首个对账拍 31.8–41.9s） | **要查**：同窗 `[loop-lag]` 与 §3.5；soak 窗内出现多半伴随探活失败 |

`scripts/ops/deploy-health.mjs`（`deploy.mjs` 共用）改动只加观测、不动判据：

- `probeDeployHealth`：每探多记 `reasons`（healthz `reasons` 原文）与 `lagMs`（`loop.lagMs`，无则 `null`）。
- `summarizeHealthWait`：`transitions` 把 `not-ready` 细分为 `503[<reasons>]`／`unreachable`／其它；尾部带
  `loop-lag-max=<ms>ms` 与 `unreachable=<n>`（观测，不是放行条件）。
- 落盘：`deploy-health --json` 输出与 deploy 成功态 `state.health` 多带 `loopLagMaxMs`、`unreachableProbes`（deploy-health 的
  `observations[]` 原样落盘，可逐探复核）；失败路径的 deploy 日志 `summary` 同口径。

判读（runbook §3.2／§3.5）：冷启动正常形态是 `unreachable:refused → 503[tick-never-ran(+chain-verifying)] → ok`（run7：+0.1s 拒连、
+10.2s 首应答、+72.8s 转 200，全程 `unreachable=0`）；`503[chain-verifying]→ok` 且 `unreachable=0`＝预期冷启动；出现 `unreachable` 且其前 daemon 已
在应答＝循环停顿现场，查同窗 `[loop-lag]` 与本文 §3.5 调用面清单。`chain-verifying` 不是失败，但**要看**
`loop-lag-max`——它就是「复核期间循环有没有被冻」的直接读数。收集方式：部署冒烟的 deploy 日志已含 `summary` 与
`state.health`，不另加探针。

## 8. 拍内同步段归因与消除：localfile 盘 I/O 移出主线程＋主线程活动位置（task-187 / P1）

依据：task-187「主线程 40s 级静默根因（tick 内同步段）精确定位并消除」。目标不是继续加兜底，而是**消除停顿**；
判据沿用 §2（单次停顿目标 ≤100ms、硬界 ≤500ms），契约/yaml/事件词零改动，TTL 不动（writer-fencing §10.5）。

### 8.1 tick 内同步段分段表（`engine.tick()` ＋ 拍边界步；生产量级）

| 段 | 位置 | 频度 | 同步工作 | 实测／量级 | 处置 |
|---|---|---|---|---|---|
| 平台读 `issues.list`＋`activity.since` | `engine/tick/collect.ts` → `localplatform` | **每拍** | readdir 2509 单＋逐单 readFileSync（全量对账）；活动页整读 | 暖缓存 `listIssues({})` p50 **117.8ms**／max 128.9ms（载荷 789KB）；`activitySince` p50 7–8ms ⇒ **≥130ms/拍**（已超 §2 目标）；冷/争用盘按「文件数 × 单读延迟」放大（单读 50ms ⇒ ≈125s） | **已移出主线程**（§8.3） |
| 镜像增量/采集尾记录 | `collect.ts` `syncMirrorsIncremental`／`recordTickIntake` | 每拍 | SQLite 写（变化行） | 毫秒级 | 保留；落位置戳 |
| 镜像 GC | `engine/mirror-gc/step.ts` | 每 60 拍 | 活动集差集删除；有残行时先 `VACUUM INTO` 备份 | 稳态 `no-stale` 零写；**有残行时同步 `VACUUM INTO` 505–618MB**（11-19／11-27 各一次实录；12-01 无） | **备份已移出主线程**（§9，task-190）；删除仍在主线程（毫秒级）；落位置戳 |
| 事件索引/哨兵/批示层 | `collect.ts` 尾 | 每拍 | 索引增量（冷启动已分批，§3.2） | 毫秒级 | 保留；落位置戳 |
| 派发/收割/合并/回收 | `engine/tick/phases.ts` | 每拍 | 决策＋SQLite 写；收割闸门 | 毫秒级 | 保留；落位置戳 |
| 落位对账 `runHarvestReconStep` | `engine/jobs/harvest-recon.ts` | 每 30 拍 | 公司目录 13 处同步 fs 读 | 毫秒–十毫秒级（内含分批让出） | 保留；落位置戳 `phase.harvest-recon` |
| 落账/心跳/todo 队列/定价/日终收口 | `engine/tick/account.ts` | 每拍 | SQLite 写；`listTicketMirrors`（§3.5 已登记） | 毫秒–秒级（过载时） | 保留；落位置戳 |
| 拍边界步 | `hot-reload.check`／`models-hot-swap.check`／`restart.step`／`readStopRequest` | 每拍 | 小文件读（models.yaml hash、停机通道） | 亚毫秒–毫秒级 | 保留；落位置戳 |
| 报表挂单 commit | `reports-commit.ts` | 每拍 kick | **异步** git 子进程（await，不同步阻塞） | — | 不阻塞（核对完毕） |

**结论**：唯一每拍必发、量级随平台规模线性增长的主线程同步段是 localfile 全量扫描（`issues.list`）；它同时是外置盘
单读延迟抖动的**放大器**（06:00 事故 ≈123–133s 的充分候选，但**根因未证实**——见事故记录补记）。

### 8.2 10:0x「主线程静默 40095ms」复核：兜底假阳性（已修）

证据（pid 85740 运行段）：`[fence-backstop] worker 代续期 … expiresAt=…T02:06:19.806Z` ⇒ worker 代续期时刻 10:04:19.806，
距主线程上次续期 10:03:39.711 恰 40.095s（= intervalMs）；同段**无任何 `[loop-lag] stall` 行**（10s 以上卡顿必打），
窗口行 `lagMs=2444/1588`；guardian 同窗零失败；窗内 70 个拍间隔 ≥249.3s ⇒ 均摊 3.56s/拍——真卡 40s 不可能成立。
机理（task-189 更正措辞：原文「心跳续期迟滞 > intervalMs（瞬时失败重试退避期间不再续期）」与证据不符——重试退避
`DEFAULT_FENCE_RETRY_DELAY_MS=500` 应得 ≈40.5s，而实测 40095＝intervalMs＋95ms）：主循环每拍拍顶 `notifyProgress`
（主线程在转），心跳 `setInterval` 与主循环同事件循环，拍内同步段（窗口 `lagMs=2444/1588`）让**心跳定时器在拍内
同步段晚到 ≈95ms**；worker 自己的巡检定时器在其线程上准点触发，按旧口径「距上次**续期** ≥ intervalMs」即判静默
⇒ 代续期一次（`workerRenewCount=1`，无害但误报）。口径与 `renew-backstop.ts` worker 巡检处注释一致（「心跳定时器
晚到几十毫秒」）。
修复（writer-fencing §10.1）：静默锚改为 `max(上次续期, 上次拍顶进度)`——主循环在转 ⇒ 定时器能触发 ⇒ 进度即活性；
真卡顿两者同时停摆，宽限/判据/TTL 全不变。用例 3b（主线程每 50ms 拍顶、续期迟滞 > intervalMs ⇒ 零代续期）；变异
（回退为只看续期）转红 5 次代续期后复原。

### 8.3 消除：localplatform worker 宿主（`packages/localplatform/src/worker-host.ts`）

- **同形代理**：`createLocalPlatformWorker(root)` 返回 `FlowPlatform & { dispose() }`——18 个端口方法逐字同序映射到
  worker 线程内的 `createLocalPlatform(root)`（单 worker、端口消息串行 ⇒ 调用全序，比内联更严格）；daemon
  `wirePlatform` localfile 分支改接它（taiga/fake 不变，`dispose` 空操作），`runtime.stop()` 末尾 `await rawPlatform.dispose()`。
- **语义不变**：错误在 worker 侧序列化（name/category/subcause/message）、主线程侧**原类重建**
  （`LocalPlatformError`；`readIssue` 的「权威不存在」判定 `instanceof＋issue-not-found` 照常）；
  worker 起不来/异常退出/停机后在飞调用 ⇒ 一律 `STALL/read-unconfirmable`（不冒充不存在，与 `readFailure` 同类）。
- **生命周期**：按需拉起；在飞 `ref()`、settle 后 `unref()`＋空闲 30s 自停（不阻进程退出）；`dispose()` 幂等，
  先按不可确认拒在飞再等 worker 退出（2s 后 terminate 兜底）。一次性路径（`run.ts` 开拍前 `fields.schema()`）
  同样经 worker，空闲自停。
- **不做**：不改 `FlowPlatform` 契约签名；不引入队列/缓存/增量跳拍（平台全量对账每拍照做，只是不在主线程做）；
  不把 SQLite 台账写搬到 worker（另议）。测试注入 `ioDelayMs`（worker 内每次端口调用前同步等待，模拟慢盘），生产不传。

### 8.4 观测：主线程活动位置（`engine/tools/activity-point.ts`）

主线程卡住时自己记不了账 ⇒ 改为**进入每段之前先落位置戳**（O(1)，环形 256 条：`tick.*｜collect.*｜phase.*｜account.*｜serve.*`），
解卡后回看：相邻两戳的**最大空档**前的戳 = 卡点。
- `[loop-lag] stall lagMs=N seq=M（…）主线程最后活动位置=<段>@<ISO>（其后空档≈Kms）`；定位不到如实打「未知（窗内无位置戳）」。
- `[fence-backstop] worker 代续期…`／`主线程静默超宽限…` 行尾同款后缀（以触发条件 intervalMs 为最小空档回看）。
- healthz 加法字段 `loop.lastStall {ms, at, seq, point, pointAt, gapMs}`（无卡顿不出现；不参与 ok 判定；旧探针忽略）。

### 8.5 测试与变异口径（全部真实线程/真实时钟，无 skip）

- `packages/localplatform/test/v2/worker-host.test.ts`：①**模拟慢盘**（`ioDelayMs=1500`）：调用耗时 ≥1400ms（同步段真实
  存在）而主线程 50ms 采样器最大漂移 ≤500ms；②错误同形（`readIssue` Ok(undefined)、`CONFIG_INVALID/bad-cursor`、
  `instanceof LocalPlatformError`）；③写→读顺序与同根 inline 实例逐字等价；④dispose 后调用拒 `STALL/platform-disposed`；
  ⑤worker 起不来 → `STALL/read-unconfirmable`。
- `apps/daemon/test/v2/assembly/platform-wire-worker.test.ts`：**接线层**同一慢盘证明（`wirePlatform(localfile,
  {localfileIoDelayMs})`）；`engine/activity-point.test.ts`（最大空档/末戳即卡点/无戳=undefined/环形/latestStall 三态）；
  `serve/loop-lag-sampler.test.ts` 5–6（stall 行带位置/未知如实）；`serve/fence-backstop-wiring.test.ts`（代续期行回指
  卡前段）；`api/healthz-785.test.ts`（`loop.lastStall` 原样出 body、缺省不出现）。
- 变异逐条转红后复原：`worker-host.call` 改回主线程内联（＋同样同步等待）→ 漂移 1636ms 红；兜底静默锚回退只看续期 →
  3b 红（5 次代续期）；代续期行去位置后缀 → wiring 红；`latestStall` 去 ≥ 条件 → 用例 8 红。

### 8.6 实测与磁盘建议

- 实测（生产平台目录只读、暖缓存、5 轮）：`issues.list` 内联 p50 **109.5ms**、主线程 50ms 采样器漂移 **85.7ms**；
  worker 宿主 p50 126.6ms（跨线程结构化克隆 789KB 载荷 ≈ +17ms，在 worker 侧与主线程接收各计一次）、主线程漂移
  **3.6ms**。冷/争用盘下内联漂移按「文件数 × 单读延迟」放大，worker 路径不放大（等待在 worker）。
- 稳态单拍：localfile 段已不在主线程 ⇒ 主线程每拍同步盘读从 ≥110ms（暖）／不可界（冷）降到毫秒级；剩余同步段
  皆 SQLite 写与小文件读（毫秒级，§8.1）。单次停顿上界由剩余段决定：**镜像 GC 有残行时的同步 `VACUUM INTO`（百 MB 级，
  实录 505–618MB）是下一个最长的确定性同步段**——已落位置戳可定位，消除另立单（备份异步化/只在低峰拍/分块）。
- **磁盘建议**：围栏（`daemon_kv`）、台账（706MB＋WAL）、平台 JSONL（2509 件）、公司 git 目录、镜像 GC 备份全在**同一块
  外置盘**——单读延迟抖动同时打到「判活方」（worker 兜底读同一文件）与「被测方」，兜底不能免疫盘级停顿。建议：
  ①热路径（台账＋WAL＋平台目录＋写者锁）迁**系统盘**（内置 APFS，无 USB/雷雳链路抖动，单读延迟低一个量级）；
  大件（镜像 GC 备份、会话归档、workspaces）留外置盘；②迁移前至少把 `var/backups/mirror-gc`（`VACUUM INTO` 目标）
  指到系统盘，避免备份写与判活读同盘争用；③`tickMs`（曾为 localfile 全量扫描降载到 3000ms）在 worker 宿主上线并
  soak 一周后可评估回 1000ms——本单不动。

### 8.7 已登记限制

- 06:00 事故根因**未证实**：localfile 全量扫描是量级最大的确定性同步段与放大器，但没有该次的逐段 profile；位置戳上线后
  下一次卡顿将直接给出段名。SQLite 写段（`syncMirrorsIncremental`／`account.*`／`listTicketMirrors`）仍在主线程；
  `VACUUM INTO` 备份已移出主线程（§9，task-190）。
- worker 宿主把平台调用变为跨线程消息：`issues.list`（789KB 载荷）单次多 ≈17ms 端到端（§8.6 实测），但不在主线程；
  若日后要收回，可改传精简字段/分页，不改契约签名。
- `seatbelt-company-roots.test.ts` 在仓库父目录建临时目录，文件沙箱下 EPERM（环境限制，与本单无关）。

## 9. 镜像 GC 同步 `VACUUM INTO` 备份移出主线程（task-190 / P1）

依据：task-190「镜像 GC 有残行时同步 VACUUM INTO／备份移出主线程」；风险登记 `docs/sentinel-logs/重部署-task187-2026-12-01.md`
（SQLite 写段/GC VACUUM/备份仍主线程且同外置盘）。判据沿用 §2（硬界 ≤500ms）；契约/yaml/事件词零改动。

### 9.1 现场与测量（改前）

- **调用链**：`engine/tick/collect.ts`（`markActivity('collect.mirror-gc')`）→ `mirror-gc/step.ts runMirrorGcTick` →
  `ledger.backupTo` → `store/mirror-gc.ts backupLedgerTo` → **写者连接上同步** `db.exec("VACUUM INTO …")` ＋ 主线程
  `PRAGMA integrity_check`（`assertBackupIntegrity`）→ 同拍删残行。
- **触发条件**：GC 窗口（首拍 force；其后每 60 拍）且 `issues.list` 成功、活动集非空、`ticket_mirror` 存在
  「company 下 issue ∉ 活动集」残行 ⇒ 先备份再删。稳态 `no-stale` 零写；残行出现一次即全库 `VACUUM INTO`
  （实录 505–618MB：11-19／11-27 各一次）。备份目录 `<rootDir>/backups/mirror-gc/`，保留 5 份。
- **同步耗时**（隔离副本 561MiB，内置盘暖缓存，`/tmp`；探针见 §9.6）：`VACUUM INTO` **5.8s 冷／7.3s 暖** ＋
  `integrity_check` **1.6s** ⇒ 主线程整段阻塞 **≈9s**（外置盘同盘争用按实录放大到分钟级；期间心跳定时器同线程冻结）。
- **平台备份不在主线程**：`scripts/ops/platform-backup.sh` 经 launchd（04:30）→ `backup-wrapper.mjs` → bash 子进程，
  `sqlite3 .backup`／`gzip` 均在独立进程；对 daemon 只有同盘 I/O 争用，无主线程阻塞（本单不改它）。

### 9.2 方案：worker_threads 只读快照 ＋ 临时文件 → fsync → 原子 rename（`packages/store/src/ledger/backup-worker.ts`）

- **同判据、不同线程**：worker 内自开**只读连接**（`readOnly:true`，不写、不建库、不取租约）跑同一条 `VACUUM INTO`；
  快照含 WAL 已提交内容（与写者连接上执行同义，§9.6 实测）。写者连接零占用 ⇒ 主线程不阻塞。
  注意源连接**不设 `query_only`**——实测它会把 `VACUUM INTO` 一并拒掉（`attempt to write a readonly database`）；
  临时文件的校验连接照常 `openSqliteReadonly`。入口用 `new Worker(new URL('./backup-worker.ts', import.meta.url))`（URL 对象）。
- **不半写**：worker 写 `<目标>.<rand>.tmp` → `integrity_check`=ok → 字节数>0 → `fsync` → 目标已存在即拒
  （`store/backup:exists`）→ `rename` 原子落位 → fsync 目录。任何一步失败、超时、被 terminate：**只删临时文件**，
  目标路径从未出现，旧备份与台账原样（`VACUUM INTO` 对源库只读）。
- **总超时**（缺省 5 分钟，`DEFAULT_BACKUP_TIMEOUT_MS`）：定时器到点 → `AbortSignal` → 删临时文件（`.tmp`＋其
  `-journal`）→ `worker.terminate()` → 拒 `STALL/store/backup:timeout`（队列持主定时器、worker 自带超时为第二道防线；
  停机中止同款 `store/backup:aborted`）。
- **终止语义如实（返工修订，原「硬 terminate 后读锁释放已实测」撤回）**：`worker.terminate()` **打断不了**线程内正在
  执行的同步 `VACUUM INTO`——终止只在该调用自然返回后生效；期间 worker 的源库**只读事务持续**（WAL 读锁不释放、
  checkpoint 让位）。实测（§9.6）：内置盘暖缓存 511MiB 库超时（1.5s）后读锁≈1.4s 才释放；外置盘/争用放大到分钟级。
  口径：
  - ① 临时产物在超时/中止**当时**即删（进程可能随即退出），worker **真正退出后**再清一次并**此时才回传拒绝**
    （`backupLedgerInWorker` 的 reject = 「无僵尸在飞」的凭据）；
  - ② **僵尸闸**（§9.3）：队列超时只**定格结果**（下一窗口拍如实报 `backup-failed`），执行面链结算（worker 退出）
    前队列**仍在飞** ⇒ 再下一窗口拍 `backup-in-flight`、不开新备份——慢盘下不会出现「新一窗与僵尸 VACUUM 并发争同盘」；
    worker 退出时落一行 `备份 worker 已退出（源库读锁释放）… 距启动=Nms`（僵尸时长如实登记）；
  - ③ 停机（dispose→进程退出）**不等** worker：僵尸随进程回收，残留 `.tmp`/`.tmp-journal` 由下次启动清扫。
  worker 基础设施失败/SQLite 错 → `STALL/store/backup:worker-failed`，原有
  `store/backup:empty|unreadable|integrity|exists|bad-path` 分类原样保留（worker 回传、主线程重建）。
- **残留清理**：`VACUUM INTO` 无批边界可让出 ⇒ 超时只能终止；`VACUUM INTO` 对输出库开写事务 ⇒ 产生 `<tmp>-journal`
  （事务未完被终止/强杀即遗留），与 `.tmp` 同删（主线程超时/中止当时＋worker 退出后；worker 自身失败路径同款）；
  崩溃/强杀遗留的 `.tmp`／`.tmp-journal` 由下一次备份启动前清扫（单飞保证此刻无在飞临时文件）；两者都不匹配
  保留清理的前缀＋`.sqlite` 后缀，不会被误当备份计数。

### 9.3 装配：触发／合并两拍状态机（`apps/daemon/src/engine/mirror-gc/backup-queue.ts` ＋ `step.ts`）

`runMirrorGcTick` 仍**同步**返回（tick 不等待备份）；队列挂在 `rt.mirrorGcBackups`（`disposeEngine` 末尾 dispose）：

| 窗口拍状态 | 动作 | tick report `collect.mirrorGc` |
|---|---|---|
| 在飞（上一窗启动的备份未结束） | 不重复启动（**单飞去重**） | `ran:false reason=backup-in-flight` |
| 有已结算结果（上一窗的备份完成/失败） | **合并**：按本拍活动集**重新**评估残行 → 备份 ok 才删（store 单事务、空活动集二次 fail-closed）→ 保留清理 → 日志/daemon_kv；失败 ⇒ 不删 | ok ⇒ `deleted`／`no-stale`（带 `backupPath/backupBytes/backupMs`）；失败 ⇒ `ran:false reason=backup-failed`＋`error` |
| 无结果、不在飞、有残行 | **触发** worker（超时 5 分钟） | `ran:false reason=backup-started`（带 `staleBefore/backupPath`） |

- 结果在本窗无残行时**丢弃不合并**（快照里没有本窗才出现的残行 ⇒ 不能当它们的回滚点），下个有残行的窗口重新备份。
- 三个新 reason 均为 daemon 内部 tick report 加法值（`MirrorGcSkipReason`：`ran:false`＝如实说明为何未删）；既有
  `no-stale|deleted|platform-unavailable|empty-active-set` 不变；`collect.mirror-gc` 位置戳保留。
- 台账库路径取 `ledger.db.location()`；非文件库（`:memory:`）fail-closed 抛 `STALL/mirror-gc:ledger-not-a-file`
  （不删、不建临时副本；测试/演习按仓规一律真文件，生产不命中）。
- 停机（`disposeEngine`）末尾 `rt.mirrorGcBackups.dispose()`：中止在飞备份并立即定格 aborted，不阻塞停机（不等 worker 退出）。
- **僵尸闸**（返工）：超时/中止只定格结果；执行面链结算（＝worker 真正退出、源库读事务结束）前队列 `inFlight()` 仍为真、
  `start()` 拒 `mirror-gc/backup-in-flight`——状态机取走 timeout 结果报 `backup-failed` 之后的窗口拍如实报
  `backup-in-flight`，直到 worker 退出才允许 `backup-started`。
- 回传 `path` 统一用请求路径（worker 的 `path.resolve` 在 macOS 解 `/private` 符号链接；与 tick report/日志自洽）。

### 9.4 观测（加法行/加法字段）

- `[mirror-gc] company=… stale=N 备份开始（worker）path=… timeoutMs=…`；结算即时一行：
  `[mirror-gc] 备份完成 path=… bytes=… vacuumMs=… integrityMs=… totalMs=… 主线程漂移=maxMs`／
  `[mirror-gc] 备份失败（不删，临时文件已清理）：<分类> totalMs=…`（超时同款，subcause=`store/backup:timeout`）。
- 合并行沿用 `[mirror-gc] company=… deleted=… kept=… samples=… backup=… bytes=…` 加 `backupMs=`；
  daemon_kv `mirror.gc.last` 加法 `backupMs`；tick report 加法 `staleBefore/backupMs/error`。

### 9.5 测试与变异口径（真实线程/真实时钟，无 skip）

- `packages/store/test/v2/ledger/backup-worker.test.ts`（`test/v2` 直属已达 25 件阈，按 §十五.三.1 切子域）：
  ①**505–618MiB 库**（真 `openLedger` ＋ 510×1MiB 填充；产物字节数断言落在区间）备份期间主线程每 10ms 模拟拍
  （写＋读），50ms 采样器**最大漂移 ≤500ms**；在飞期间只有 `.tmp`、**目标首见即完整**（首见样本只读头：字节数＝头内
  页数×页大小；结算后再核一次——断言不依赖 10ms tick 恰在 rename 后触发的相位，并行负载下不脆弱）；**目标与在飞 `.tmp`
  同 inode**（task-192：rename 的确定性凭据，copy＋unlink 变异换 inode——不靠撞见 copy 短窗口）；快照含 WAL 已提交
  未 checkpoint 行；②超时（1.5s，到点时 VACUUM 进行中）**如实口径**：到点即清 `.tmp`＋`.tmp-journal`、拒 `timeout`；
  拒绝**在 worker 真正退出后**才回传——退出前写者 `wal_checkpoint(TRUNCATE)`（`busy_timeout=0`，不等锁）busy=1
  （僵尸读事务持续到 VACUUM 自然完成），退出后 busy=0、WAL 归零、无残留（不依赖 5s 阻塞等待）；③中止信号同款 `aborted`；
  ④失败（源库缺失）拒 `worker-failed`、无目标、无残留；目标已存在 ⇒ `CONFIG_INVALID/store/backup:exists` 不变、
  旧备份不覆盖；非法 timeoutMs/空路径 ⇒ `bad-timeout`/`bad-path`；⑤小库分段耗时回传；残留清扫只认前缀＋`.tmp`/`.tmp-journal`。
- `apps/daemon/test/v2/engine/mirror-gc.test.ts`（注入可控备份函数测状态机；引擎接线用真 worker）：触发拍不删 →
  idle 后下一窗合并删除；在飞时第二窗 `backup-in-flight` 且只启动一次（去重）；失败 ⇒ `backup-failed` 不删、下窗重启；
  超时 ⇒ 定格 timeout 不删、**僵尸闸**（执行面回传前 `backup-in-flight` 不重启、回传后重启并落「worker 已退出」行）；
  合并拍残行回到活动集 ⇒ `no-stale` 不删；fail-safe 用例原样。
- 引擎接线用例（真 worker）拍间须**让出宏任务**：假时钟 tick 只走微任务，不让出就收不到 worker 结算回传
  （生产 tick 间有真定时器/IO 天然让出）——用例按「轮询窗口拍直到合并、墙钟 20s 有界」写。
- **变异实录（2026-12-01，逐条转红后复原）**：M1 改回主线程同步 `VACUUM INTO` ⇒ store ①②③④红；
  M2 去超时（worker）⇒ ②红；M2b 去超时（队列）⇒ daemon 超时用例红；M3 备份失败仍删 ⇒ daemon 失败＋超时两用例红；
  M4 去原子 rename（直写目标）⇒ store ①②③红。五条全红。
- **返工变异实录（task-190 返工五条；2026-12-02 task-192 补录，逐条真实改码 → 转红 → 复原）**：
  R1 拒绝不等 worker 退出（`terminate()` 后再 reject 改成立即 reject）⇒ store ② 红（拒绝回传不再是「worker 已退出」
  的凭据）；R2 去僵尸闸（`inFlight`／`start` 不看 `draining`）⇒ daemon 超时＋僵尸闸用例红；R3 不删 `.tmp-journal`
  （`removeTempArtifacts` 只删 `.tmp` 本体）⇒ store ② 红（到点残留非空）；R4 非原子落位（`rename` → copy＋unlink）⇒
  store ① 红（补录这次是首见样本撞见半写文件；task-192 另加确定性凭据「目标与在飞 `.tmp` 同 inode」，不再靠撞见
  copy 短窗口）；R5 去同步抛出 catch 的清理（同步抛出后闸／超时定时器／采样器不收）⇒ daemon 同步抛出用例红
  （闸被卡住、1s 后多定格一条 timeout）。五条全红。

### 9.6 实测与策略建议

- 探针（561MiB，内置盘暖缓存，Node 26）：同步路径主线程阻塞 ≈9s；worker 路径 `VACUUM INTO` 8.9s（含主线程并发写）
  ＋ `integrity_check` 1.4s，主线程漂移 **98ms**；只读连接快照含未 checkpoint 的 WAL 帧。**terminate 不释放读锁**：
  超时后 worker 的只读事务持续到 VACUUM 自然完成（≈1.4s 后才释放；独立 verifier 实测），口径见 §9.2「终止语义如实」。
- 用例实测（511MiB=535,822,336 字节，`/var/folders` 内置盘，Node 26）：worker `VACUUM INTO` 2.6s ＋ `integrity_check` 0.4s，
  期间写者 302 次模拟拍；**主线程 50ms 采样器最大漂移 3ms**（判据 ≤500ms）。
  **注意**：这是内置盘暖缓存数；外置盘冷/争用下耗时放大，但等待在 worker，主线程漂移不随库体积放大。
- **策略建议（运维提案，不在本单改生产）**：
  ①**增量清理 vs 全库 VACUUM**：GC 目标只是 `ticket_mirror` 残行（可重建投影），全库 500MB+ 快照是为「删行可回滚」。
     更便宜的做法：备份只导出将删行（`SELECT … WHERE issue IN (stale)` → JSON/独立小 SQLite，KB–MB 级，秒内），
     全库快照交给每日 04:30 平台备份（已有 `core-ledger-*.db.gz`）。需制作人裁定「GC 前快照」口径是否可降为
     「残行快照」——属判据变更，本单不动。
  ②**WAL checkpoint**：备份期间 worker 持读事务 ⇒ 自动 checkpoint 让位，WAL 在备份窗口内增长（分钟级、有界）；
     可在备份结算后主动 `wal_checkpoint(PASSIVE)`（已有 `ledger.checkpoint()` 面）——不建议 TRUNCATE（停机检查点专用）。
  ③**备份目标盘分离**：`var/backups/mirror-gc` 与台账同在外置盘 ⇒ 备份读写与判活读（fence 兜底 worker 读同一盘）
     同盘争用；`mirrorGcBackupDir` 现为 `<rootDir>/backups/mirror-gc` 推导，建议加运维可配的备份根指向内置盘
     （配置项属 yaml 变更，提案流）。
  ④**热路径迁内置盘**：台账＋WAL＋平台目录＋写者锁迁系统盘（§8.6 磁盘建议①）；本单后主线程剩余同步段＝SQLite 写
     （`syncMirrorsIncremental`／`account.*`）与小文件读，单次停顿上界由它们决定。

### 9.7 已登记限制

- 主线程自身的 SQLite 写仍在台账盘上：盘级停顿时写段照旧卡主线程（worker 备份不免疫，只是不再**自己**制造分钟级停顿）。
- 合并拍相对触发拍最多晚一个 GC 窗口（60 拍）：残行多存活 1–3 分钟（可重建投影，无事实影响）。
- 超时靠主线程定时器：主线程若恰在备份期间被其它同步段卡住，超时判定顺延到解卡后（判定 ≥ 设定值，不会提前误杀）。
- **僵尸读锁（如实登记）**：超时/中止不是硬终止——`terminate()` 对同步 `VACUUM INTO` 只在其自然返回后生效，worker 的源库
  只读事务在此期间持续：WAL 读锁不释放、自动 checkpoint 让位（WAL 在该窗口内增长）、`wal_checkpoint(TRUNCATE)` busy。
  内置盘暖缓存 511MiB 库实测超时后 ≈1.4s 释放；外置盘冷/争用下可与设定超时同量级甚至更长。缓解＝僵尸闸（§9.2/§9.3：
  worker 退出前不开下一窗），**不做**：中断 VACUUM（SQLite 无此能力）、改子进程 kill（ SIGKILL 可即时释放锁但崩溃注入
  面更大，另议）。停机不等退出：残留临时产物由下次启动 sweep 清扫。
- **`dispose()` 立即清僵尸闸的前提（task-192 登记，不改语义）**：`dispose` 把 `draining`／`drained` 立即置回「无僵尸」，
  只是让 `idle()` 放行停机尾；若僵尸 worker 此刻仍在 VACUUM，闸已拦不住并发启动。成立前提＝dispose 是终态、本进程此后
  不再 `start()`：runServe 主循环 → `await stop()` → `runtime.stop()` → `engine.dispose()` → `disposeEngine`（调本 dispose）→
  `ledger.close()` → runServe 返回、`index.ts` 置 exitCode 自然退出；重启编排器同走 `stop()` 后退出。worker 已 `unref`，
  僵尸不拖住进程。未逐层加断言钉死该链（engine.ts 停机路径未在本单逐行追），若日后出现「dispose 后同进程复用队列」的
  调用形态，须改为「闸保持到 worker 退出」。

## 10. runServe 返回后的回看锁竞态：回看走 D12 只读打开 ＋ driver `busy_timeout` 先行（task-205 P2；task-185 同类）

### 10.1 现场与机制（实测）
- task-185 `writer-fence-boot.test.ts` 8 路并发重载 4/40 红的同类面：`lifecycle-limits.test.ts` 三处 runServe 返回后用
  **读写** `openLedger` 开库（两处回看、一处落检查点夹具写入）。
- 机制：① 兜底 worker `stop()` 即发即忘，其连接作为**末连接**关闭时 checkpoint，短暂持**独占库文件锁**；② 旧序 `openSqlite`
  里 `PRAGMA journal_mode = WAL` 是新连接**首条触盘语句**，而新连接 busy handler 缺省 0 ⇒ 0ms 即 `database is locked`。
- 探针更正：`journal_mode=WAL` 在已是 WAL 的库上**不**被 `BEGIN IMMEDIATE/EXCLUSIVE`（WAL 写锁持有者）阻挡，只有真独占库
  文件锁才挡；`busy_timeout` 是连接级设置不触盘，**先设它**首条触盘语句即可等锁（150ms 锁窗 → 246ms 成功）。
  只读打开 `query_only`→`busy_timeout`→回读 均不触盘，首条触盘语句本就在 busy 保护下。busy 等待耗时实测 ≈3.3×
  `busy_timeout`（语句内多次锁尝试）。

### 10.2 处置
1. **回看一律 D12 只读打开**（`openLedgerReadonly`：不设 journal_mode、不迁移、只取读锁）；用例内回读句柄
   `query_only=1`，拒绝读写句柄冒充。`lifecycle-limits` L273（围栏）/L336（检查点＋delta）两处改只读。
2. **`packages/store/src/driver.ts` `openSqlite` 顺序**：`busy_timeout=5000` 移到最前，其余三条与 `migrate()` 相对顺序不变。
3. **如实偏差**：两段 runServe 之间**落检查点是夹具写入**（`kvSet`，非回看），只读打不开 ⇒ 保留读写 `openLedger`，
   其竞态由第 2 条消除。与提案字面「三处全只读」不同，已在用例内注释与本节登记。
4. `stop()` 退出确认（加法；daemon 调用点语义未变）→ `writer-fencing.md` §10.6。

### 10.3 启动／迁移窗口评估（调序影响）
- `migrate()` 仍在四条 PRAGMA 之后执行，位置不变；变化只是**首条触盘语句从「不等锁」变「等锁 ≤5s」**。被真独占锁卡住时：
  旧序 0ms 抛错，新序等锁后仍 fail-closed 抛同一错误（更晚；实测 busy 等待 ≈3.3×，最坏 ≈16s 才抛）。
- daemon 启动 `openLedgerWriter` 先取写者租约（锁文件）再开库，无第二写者；合法连接中只有「末连接 checkpoint」
  与 `locking_mode=EXCLUSIVE` 持有者会持独占库文件锁，备份 worker（`VACUUM INTO` 只读事务）不挡。guardian 启动宽限
  ≥240s ≫ 16s。结论：无新增启动风险，代价是真卡住时报错更晚（仍在宽限内）。

### 10.4 测试与变异口径（无 skip／retry）
- store `readonly-open.test.ts` 用例 6：真实 worker 以回滚日志模式夹具持 `BEGIN EXCLUSIVE`，收到 release 后 150ms 放锁 →
  `openSqlite` 等锁成功且耗时 ≥100ms。**变异「顺序反转」→ 红**（`database is locked`）。
- daemon `lifecycle-limits.test.ts`：「回看走 D12 只读打开」（`query_only=1`、写被引擎拒、他连接持写锁时 <1s 完成）＋
  「8 路并发 runServe × 3 轮，每路返回即刻只读回看」（≈3.3s）。**变异「去掉只读」（读写冒充）→ 4 用例红**（`query_only≠1`）。
- store backstop 用例 8：`stop()` 退出确认；**变异「stop 不确认」→ 红**。
- 三条变异逐条转红后复原，sha256 前后一致。负载实测结果见 §10.5。

### 10.5 已登记限制
- **外层 8 路并发 × 3 轮（24 车道，`lifecycle-limits`＋`writer-fence-boot` 同进程串跑）**：本单范围 `lifecycle-limits`
  13/13 全绿、24 份日志**零**真实 `database is locked`。但同车道邻件 `writer-fence-boot` 的两条 task-174 **TTL 时序**用例
  24/24 红（`STALL/writer-fence-expired`、过期 ≈1.2s；非锁错误）。**对照归因**：同 8 路负载只跑 `writer-fence-boot`
  → 16/16 车道 3/3 全绿；即红来自本单新增进程内 8 路负载用例与外层 8 路**叠加**（≈64 个并发 runServe，CPU 饥饿把
  task-174 的同步启动段拖过其 TTL=3s 余量——该件头部已登记对 8 路重载敏感），**不是** driver 调序／只读回看所致。
- **风险登记（留 proposer）**：进程内 8 路 × 3 轮负载用例（单跑 ≈3.3s，叠加负载下 ≈52s）与 TTL 时序邻件**同池并行**时
  可能再次饿死对方；`verify:v2` 常规并行度下量级 ≈ 对照场景（已绿），但未在 CI 实机验证。备选：该用例独占池／降为
  2 轮／抬 task-174 TTL 余量（属判据变更，提案流）。
- 并发负载用例是**概率性**证据（竞态形态）；确定性证据＝`query_only` 回读（只读）＋ store 顺序用例（driver）。
- 落检查点夹具写入仍是读写打开，依赖 driver 顺序修复；兜底 worker 收口在 daemon 内仍即发即忘（`writer-fencing.md` §10.6）。
- **生产实证（2026-12-03 00:33:46）**：task-205 验证在**生产同宿主**跑上述 24 路并发 ⇒ 生产 daemon
  `lastStall={ms:10935, seq:1240918, point:account.todo-queue, gapMs:8300}`（`[loop-lag] stall lagMs=10935`），围栏续期同期
  停摆（TTL 120s 未过期、worker 兜底未触发、无重启）。归因同上条（CPU 饥饿，非生产回归）；处置如下（task-206）。
- **处置（机制化，缺省安全）**：vitest 入口统一经 `scripts/verify/heavy-test-isolation.mjs`（根 `test`／`test:v2` 已串接，
  `verify:v2` 经 `test:v2` 继承；`required-checks` 无 bun 兜底步同路）：
  - 缺省 `nice -n 19` 起 vitest（worker fork 与用例内 spawn 的子进程继承；`-n` 是**增量**语义，钳到上限）＋ 文件级并发封顶
    `min(8, 核数−1)`（经 `VITEST_MAX_FORKS`／`VITEST_MAX_THREADS`；10 核＝8，2–9 核机器与 vitest run 态缺省同值＝零变化）。
    只改「怎么跑」：用例集／断言／超时／`retry: 0` 不变，vitest 参数原样透传，退出码原样回传（红照红）。
  - 开关（显式才解除；**取值非法＝exit 2**，不静默放行）：`SN_TEST_NICE=0` 不降优先级（＝00:33 事故形态，stderr 告警）；
    `SN_TEST_MAX_WORKERS=<N|0>` 定并发／不封顶；调用方自带 `--maxWorkers／--maxForks／--maxThreads`／`VITEST_MAX_*` 等**上限**时
    不覆盖（vitest 3.2.7 让 `VITEST_MAX_FORKS` 盖过 `poolOptions.maxForks`／`maxWorkers`，注入即吞掉调用方的值）；`--min*` 只是
    下界、与封顶不冲突，**不**解除封顶（返工修正：此前 `--minWorkers` 亦被当作显式上限）；`SN_TEST_BG=1`（darwin
    `taskpolicy -b`，评估结论见下）。自测 `node --test scripts/verify/heavy-test-isolation.test.mjs`（含真 vitest 端到端：worker 内
    实测优先级、封顶透传、退出码回传、孤儿守卫；以及假 spawn 的进程组分支：POSIX 整组负 pid／win32 跳过）。
  - **未改接（登记，另立单经批示）**：16 个包级 `"test": "vitest run"`（`apps/boot`＋15 个 `packages/*`）仍**裸起** vitest——
    裸起＝不 nice、不封顶、无进程组＝00:33 事故形态；本单只串了根入口（`test`／`test:v2`／`verify:v2`／`required-checks`）。
    改接前同宿主**不得**直接跑包级 `test` 脚本；要跑包级套件一律经 `node scripts/verify/heavy-test-isolation.mjs vitest run
    --root <pkg>`（或根 `test:v2`），**同宿主纪律同样适用**：避开整点批（`:55–:15`）与 04:30 备份窗，且不叠加起多个 vitest 进程。
  - **重负载窗口纪律**：避开整点批（每小时 `:55–:15`，出单／收口／对账拍集中）与 04:30 备份窗；**不得叠加起多个 vitest
    进程**（文件级封顶管不到跨进程叠加，见下「24 车道」实测）。跑前跑后各读一次 `curl :8788/healthz` 的 `loop.lastStall`，
    窗口内对 `daemon.log` 增量段 `grep '\[loop-lag\]'`（窗 max>1000ms 一行；`stall` 行＝单次 >10s）。
  - **哨班巡检加项**：与上一班对比 `loop.lastStall.{at,seq}`——**有新增**即登记 ms／point／gapMs，并与同宿主测试／验证窗口
    对时归因（负载 vs 回归）；无新增写「lastStall 仍为 <时刻> <ms>」。
- **前后实测（同宿主，2026-12-03 06:25–06:37；均为生产 daemon 自报，零伪造；重负载均在 07:00 整点批前结束）**：

  | 臂 | 负载形态 | 隔离 | daemon 窗 max 漂移 | healthz 外部往返 p50／p95／max | lastStall 新增 |
  |---|---|---|---|---|---|
  | 启用前 | 8 路×3 轮＝24 车道（00:33:46） | 无 | **10,935ms**（stall 行） | — | 是（即事故） |
  | A1b | `serve` 全目录（24 件 160 例，8 forks，35s） | 缺省 | **2,836ms** | 2／13／2,884ms | 否（仍 00:33:46） |
  | A2 | 复刻 24 车道（8 进程×3 轮，各轮 75s 到点终止；load 峰 35.8） | 缺省 | **7,735ms**／6,123ms（`[loop-lag]` 4 行） | 4／315／2,971ms；5s 探针超时 3 次 | 否 |
  | A4 | 同 A2 形态 ×2 轮 | 缺省＋`SN_TEST_BG=1` | 7,740ms（**不可比**：起跑 load 21、基线 healthz 4s 超时、non-200(503)×25——两臂都叠着 A2 孤儿 worker 残留） | 35／202／4,359ms；5s 探针超时 2 次 | 否 |
  | A3 | `serve` 全目录 | 缺省＋`SN_TEST_BG=1` | 6,724ms（**不可比**：起跑时 1 分钟负载 25＝前臂孤儿 worker 残留） | 20／179／2,504ms | 否 |

  - 读法：常规入口（A1b）2.8s 落在本机**无测试负载**时的本底噪声带内（跑前 `[loop-lag]` 1,643／1,897ms；哨班日志常态
    1.3–3.6s）；刻意的 24 车道跨进程叠加（A2）由 10.9s 降到 7.7s——**缓解非消除**，仍逼近 10s 卡顿线。两臂 fence `lateMs=0`、
    `graceExhausted=false`。A1b 中 `writer-fence-boot` 3/3、8 路×3 轮负载用例绿；A2 叠加下两条 TTL 时序用例照上条登记转红。
  - `taskpolicy -b` **评估结论＝未做干净对照**（darwin 后台 QoS，`SN_TEST_BG=1` 显式开）：A4 与 A2 两臂都叠着 A2 孤儿 worker
    残留（A4 起跑 load 21、基线 healthz 4s 超时、non-200(503)×25），「7,740 vs 7,735ms 持平」**不可核**——既不能据此说无增益，
    也不能说有增益。**仅有「缺省关」这一保守处置可接受**：无增益证据就不开；且 A3 观察 `serve` 全目录慢 3.2×（112s vs 35s）
    并多拖红 1 条时序用例（`chain-full-verifier` 慢复核稳定性）——同属残留污染窗，仅作方向参考。要立「有／无增益」须制作人
    授权干净对照轮（先清残留、基线 healthz 连续 200 再起跑，两臂同形态同轮次）。
  - A1b/A3 中 `seatbelt-company-roots` 2 条红＝执行会话文件沙箱拒写仓外兄弟目录（`EPERM mkdtemp` 仓外兄弟目录），
    属环境、与隔离无关；serve 全目录其余 158/158 绿。
  - **中断纪律**：到点收车道时只杀 vitest main 会留孤儿 fork worker（main 已退、worker 仍在跑；12-03 实测残留 8 个、1 分钟负载
    25 持续 5 分钟以上，已按 pid 清理）。入口现起**独立进程组**：信号整组转发＋退出后有界回收（自测覆盖；win32 无 POSIX 进程组，
    明确跳过整组逻辑——只发 vitest 主进程、不回收，stderr 如实标注）；手工叠跑一律走入口，不裸起 `vitest`。
  - **未重跑未保护对照轮**（遵守「避免再次饿死生产 daemon」；「启用前」取 daemon 自记的事故值）。需新鲜对照须制作人显式授权：
    `SN_TEST_NICE=0 SN_TEST_MAX_WORKERS=0 node scripts/verify/heavy-test-isolation.mjs vitest run …`（预期再现同量级停摆）。
- **剩余边界**：`nice` 只降 CPU 争用，不隔离内存带宽／GC 压力／磁盘 I/O（外置盘同盘），文件级封顶不约束用例内并发，也管不到
  跨进程叠加——**同宿主重负载仍可能造成秒级停摆**。根治＝重负载验证移到**独立机**（或独立公司目录副本＋限流的隔离副本）；
  同宿主仅限常规入口单进程、避开整点批，并按上条巡检 `lastStall` 变化。

## 11. 2026-12-04 23:02:25 的 34.6s stall：卡点＝心跳落账的同步 SQLite 写，不是平台扫描（task-212 P1）

### 11.1 现场重读（证据；生产只读）
- healthz `lastStall={ms:34663, seq:1291249, point:account.heartbeat, pointAt=…T15:01:51.155Z, gapMs:34603}`；daemon.log 行序：`[serve] tick#1291249 actions=0 … [heartbeat]`
  **先于** stall 行（拍末才渲染；stall 行 `seq`＝最近完成拍）⇒ 空档在**拍 1291249 内**、`account.heartbeat` 戳之后（拍内其后紧接 `account.todo-queue` 等戳），
  不是拍 1291250 的拍边界——哨班「下一拍 rescan 与空档首尾相接」的读法更正。
- 该段体＝`makeEvent('HEARTBEAT')` → `emitEvent`（`engine/runtime/events.ts`）→ `ledger.appendEvent`：SELECT 链尾 → SAVEPOINT → INSERT 链行 → INSERT 事件 → RELEASE，
  **主线程同步**（store `ledger/events.ts`；WAL＋`synchronous=NORMAL`；库在外置盘）；段内其余步骤纯内存。⇒ 34.6s＝一次同步 SQLite 写被盘级停顿拖住
  （INSERT 的 WAL 追加与随提交触发的 WAL 自动 checkpoint 同段，现证据分不开二者）。
- 「每 10 拍 `rescan=+57`」＝state-diff 的**镜像候选补位**（`engine/work/intent.ts` `collectWorkIntents`：内存面遍历拍首已取到的 `issues.list` 结果），**不是**平台全量重扫；
  平台 `issues.list` 每拍都取、自 task-187（§4）起在 worker 线程、位于 collect 相位（卡前戳之前）。拍 1291250 的 rescan 与空档相邻纯属巧合（拍 1291240 同有 rescan、无空档）。
- 同窗旁证：infra-watchdog（独立进程，告警落内置盘）在 15:01:44／15:01:59／15:02:11／15:02:27Z 连续无缺口 ⇒ 主机未冻结；停顿是 daemon 自己那一次 IO（外置盘）。
  12-03 00:33 的 10.9s（`account.todo-queue`，验证负载）同属「主线程同步 SQLite 段 × 主机级停顿」一族。

### 11.2 隔离实测（不触生产）
- 平台树副本（2,704 件、11MB，只读源拷出）：分段脚本暖态 list 4–7／read 35–61／parse 3–6／derive ≈1ms——**只覆盖 843/2452 单**（脚本词干过滤窄于实现，如实登记；
  按件数外推全量 ≈×2.9，与 §4 暖态 ≈110–127ms 同量级）；worker 宿主注入 34,000ms 调用延迟：调用 34,511ms、**主线程 50ms 采样最大漂移 8.0ms**。
  内联形态（task-187 之前）外推：34.6s 需单读延迟 ≈14ms×2452 件。⇒ **34.6s 不落在平台扫描段**。
- A/B（同一真栈、同一采样器；`apps/daemon/test/v2/serve/stall-attribution-ledger-append.test.ts`）：A `appendEvent` 前同步阻塞 11s ⇒ `[loop-lag] stall lagMs=11163 seq=1 … account.heartbeat@…（其后空档≈11201ms）`
  ＋该拍零动作、仅一条 HEARTBEAT＝生产签名；B 平台端口调用各延迟 5.5s（worker 宿主）⇒ 拍长 ≥11s 而 `lastStall=null`、零 stall 行。

### 11.3 处置与「不做什么」
- **观测（已做）**：`[account] HEARTBEAT 落账同步段慢：appendMs=N seq=…`（`engine/tick/account.ts`，≥1s 落 stderr）；`[localplatform] 慢端口调用 op=… elapsedMs=N`
  （`packages/localplatform/src/worker-host.ts` 主线程侧端到端，≥1s 落 stderr）。下一次 stall 行可与同拍这两类行直接对读。契约／yaml／事件词零变化。
- **变异口径**：去掉 `markActivity('account.heartbeat')` ⇒ A 红；两处告警线抬到 1e6 ⇒ A／B 观测断言红。
- **门禁如实**：首轮门禁因 bun 缺失 exit 127（命令未找到，零用例执行，非测试红）；第二轮等价命令通过。
- **不修平台扫描**（非因：在 worker 内、不在卡点）：「全量重扫移 worker／增量扫描／旧快照＋后台刷新」对本空档无效——做了＝修非因，故不做。
- **不做什么**：不把台账写搬 worker／不改 `synchronous`／`wal_autocheckpoint`／不跳过或延迟心跳事件（事件语义）／不动 fence 与拍龄判据。
  修法登记如实：台账热路径迁内置盘＝**HEAD 既有登记**（§8.6①／§9.6④，task-187／190 所留，非本单新立）；搬 worker／改 `synchronous`／checkpoint／心跳语义
  四项均属**另议、未登记为已决**（§8.3「不把 SQLite 台账写搬到 worker（另议）」），留制作人裁定；未裁定前主线程同步 SQLite 写遇盘级停顿仍会再出现同签名 stall。

## 12. 2026-12-28/12-30 重启后 harvest-recon 全量重建 → fence 过期 → 滚动重启（根因修复）

**根因结论**：`warmReconIndex` 启动后无条件全量重建落位对账索引（1.9M 行，12-30 实测 1703730ms；12-28 多次
36–75s），主线程/fence 心跳被拖过 120s TTL → `STALL/writer-fence-expired` → 重启再做全量 → 死循环；非 S/A
扫描。**修复**：索引快照持久化（`daemon_kv` `harvest.recon.index.snapshot`，16 MiB 上限、损坏/游标不一致回退）
重启优先读快照 + 增量追平；无快照才流式全量，带 90s 可中止超时、批间让出与 60s 失败/中止退避；测试证明
全量重建期间 fence 心跳可真实续期。详见 `docs/quality/harvest-recon-index-snapshot.md`。
