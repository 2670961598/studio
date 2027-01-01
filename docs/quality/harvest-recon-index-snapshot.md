# harvest-recon 索引快照与预热有界重建（12-28/12-30 主线程停顿→fence 过期→滚动重启根因修复）

> 关联：`docs/quality/event-loop-stall-bound.md` §3.3（task-179 预热/流式读）、
> `docs/quality/writer-fencing.md` §7（心跳续期与 TTL）、`docs/17-§2` 相位 4 尾。
> 范围：只改 `apps/daemon/src/engine/jobs/harvest-recon{,-index}.ts`、测试与文档；
> 不改 events/schema/契约/事件词/台账写入/平台，不 commit/push/部署/重启。

## 1. 事故根因结论（证据）

- **直接根因**：落位对账索引 `warmReconIndex` 在每次进程启动后无条件全量重建（缓存仅进程内 WeakMap；
  `fullRebuild` 扫全表 1.9M 行）。12-30 22:21–23:08（UTC 14:21–15:08）daemon 79231 日志同一窗口出现
  `[harvest-recon] 索引全量重建（预热） newEvents=1925987 cursor=1925987 耗时=1703730ms（分批让出）`、
  `[loop-lag] stall lagMs=1658459 seq=1915359`、`[fence-heartbeat] 续期滞后 1680101ms`；
  12-28 重启后同样多次 36–75s 全量重建（行 4439295/4439805/4439994/4442999/4445288/4445394/4445603），
  伴随 fence 续期滞后/链复核 57s → 重启循环。
- **机理**：启动预热全量重建过重且不可控（大表流式批间让出仍可能被单批/盘/GC 拖长），超过 120s fence TTL
  → `STALL/writer-fence-expired` fail-closed 退出 → 重启后又全量重建 → 死循环。不是 S/A 扫描（已修）。
- **修复判据**：重启不得再触发全量重建（快照命中 + 增量追平）；无快照/快照不可用时全量必须可中止、有界超时、
  批间让出，失败/中止不提交 kv 且退避重试；对账语义与全量等价，checkout 失败不静默。

## 2. 修法（最小可靠方案）

### 2.1 索引快照持久化（daemon_kv `harvest.recon.index.snapshot`）

- 写入时机：`commitReconIndex`（对账主体成功之后；与游标键 `harvest.recon.cursor.chainSeq` 同提交）。
  仅 `mode='full'` 或 `newEvents>0` 时写；零新增只更新进程内缓存，不重写快照。先写快照、后写游标；
  中途崩溃导致二者不一致时启动校验拒绝并回退全量（fail-safe）。
- 内容：仅派生索引字段 `{v:1,cursor,lastTs,a,g,r}`（anchorOf/gatePass/reported + 链序游标 + 最大 ts），
  紧凑数组编码；**不新增**任何主机配置、数据库路径、公司目录、密钥字段。note 为事件原文派生值（同库
  events 已有），用于 dedup 槽与 report= 工位定位语义等价。
- 大小上限：`HARVEST_RECON_SNAPSHOT_MAX_BYTES = 16 MiB`；超限写空串使旧快照失效（游标照常），下次启动回退全量。
- 损坏/不一致回退：JSON 解析失败、版本不符、字段形状/重复键非法、kv 游标非法/缺失、快照 cursor≠kv 游标、
  cursor>链尾 → 一律丢弃快照走全量重建（不抛、不静默漏事件）。
- 读面：`reconIndexOf` 缓存缺失时优先 `loadReconSnapshot` + `catchUpFromSnapshot`（`queryEventsAfterChainSeq`
  新增连续且 ts 严格前进才套用 `applyDelta`；零新增直接 delta 0；空洞/ts 回填/追平后未到链尾 → 全量）。
  `warmReconIndex` 同样先读快照并增量追平，不调用 `streamEvents`。

### 2.2 预热全量有界：可中止 + 超时 + 批间让出 + 退避

- `warmReconIndex(ledger, opts?)`：`setImmediate` 延后到下一轮再起，避免压拍入口同步段；单飞语义不变。
- 快照不可用才走 `fullRebuildGuarded`：`AbortController` + `HARVEST_RECON_WARM_TIMEOUT_MS=90_000ms`
  （<120s fence TTL 余量），signal 传入 `streamEvents`（批间检查中止、finally 清临时键表）；外层 Promise
  亦在超时/中止时结算（即使流实现忽略 signal 也不无界悬挂），迟到结果丢弃不写 kv。
- 失败/中止：不写 cursor/快照、不设 prebuilt；`HARVEST_RECON_WARM_RETRY_MS=60_000ms` 退避后下轮重试；
  退避期 `reconIndexForTick` 返回 `undefined`（对账拍跳过，不内联重撞全量）；对账步失败仍由 onProblem 明报。
- 心跳/事件循环：全量流式批间 `setImmediate` 让出，fence 心跳（`startWriterFenceHeartbeat`）可同期续期；
  测试用真实 `openLedgerWriter + startWriterFenceHeartbeat` 验证重建期间 `renewCount` 增长且 `onError=[]`。

### 2.3 语义与不丢不重

- 索引仍只由 `(ts,id)` 升序首条 PATROL/GATE_PASS 与 recon-key 集合派生；快照恢复/增量追平与
  `reconIndexFromEvents(queryEvents(), tipSeq)` 逐字段等价（测试断言）。
- 快照/游标只在成功对账后提交；失败 `invalidateReconIndex` 清缓存，旧快照对应旧游标保持可用，下轮重试；
  中止/异常不提交、不产生孤儿或重复；harvest-recon 对账失败仍 onProblem 明报（既有测试保留）。
- events/schema/事件词/契约零改动；默认行为安全（无快照即原流式全量，外加超时中止与退避）。

## 3. 测试与证据（自跑）

- 新增 `apps/daemon/test/v2/engine/harvest-recon-snapshot.test.ts`（7 例）：重启读快照+增量追平（不调用
  `streamEvents`、与全量投影等价、快照不含宿主目录/根路径）；预热快照恢复；快照损坏/版本不符/游标不一致/
  游标超前全量回退并重写；快照旧游标追平与 ts 回填回退；超大小上限清快照保游标；预热超时中止（不写
  cursor/快照、临时键表零残留、退避期对账拍 `skipped='index-warming'`、退避后重试成功提交）；全量重建
  期间真实 fence 心跳续期（`renewCount > before+1`、`errors=[]`、`isStopped=false`）。
- 更新 `harvest-recon-incremental.test.ts` 重启用例：跨 ledger 重开走快照（`scanMode='delta'`、
  `newEvents=0`、`streamEvents` 零调用），其余增量/失效/乱序/F1 断言不变。
- 定向回归实跑：`harvest-recon-snapshot`、`harvest-recon-incremental`、`harvest-recon-r4`、
  `event-index-stream-lag`、`packages/store/test/v2/chain/events-stream` 等 7 文件 68 例全绿；
  新套件 7/7 绿；双 tsc（`tsconfig.json`/`tsconfig.v2.json`）exit 0；boundaries/precommit 见交付记录。

## 4. 风险与未闭合项

- 生产 1.9M 行重启快照读写耗时/大小未在隔离副本实测（时间盒内仅合成测试）；首次部署后需观察
  `[harvest-recon] 索引快照恢复（预热）` 日志、snapshot 大小与 `[loop-lag]`/`[fence-heartbeat]` 是否消除。
- 快照 JSON 解析/序列化在主线程；16 MiB 上限内预计毫秒–数十毫秒，超限回退全量；若生产索引字段超 16 MiB
  会持续走全量（需后续评估分片/更大上限或 worker 重建）。
- 超时只能打断让出中的流式重建；若底层单条 SQLite 调用自身同步阻塞，仍依赖既有 §11 同步 IO 议题另议。
- 未改 `eventIndexOf`（哨兵索引）——本单根因为 harvest-recon；其冷重建仍为流式但无快照，属同类后续项。
