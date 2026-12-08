# 独立核证：`io-stall-mitigation-plan.md`（LEAD verifier，只读）

> 时间盒 25min；只读核证，未改原稿。结论：**有条件通过**（无硬伤；列 5 项必改）。
> 抽样 12+ 断言对照源码/日志，逐条列证据。未核到/无法核项见 §五。

## 一、事实核验（抽样 12 项）

| # | 原稿断言 | 核验 | 证据 |
|---|---|---|---|
| 1 | `account.ts` L47–67：零动作拍 `makeEvent('HEARTBEAT')`、appendMs≥1s 慢日志 | ✅ | `apps/daemon/src/engine/tick/account.ts` L47 `markActivity('account.heartbeat')`、L52–58 makeEvent、L61–67 慢日志；崩溃注入④在 L51（`crash.heartbeatWrite()`） |
| 2 | appendEvent 体＝SELECT 链尾→SAVEPOINT→INSERT 链行→INSERT 事件→RELEASE | ✅ | `packages/store/src/ledger/events.ts` L127（SELECT 链尾）、L132（SAVEPOINT）、L134/L140（双 INSERT）、L159（RELEASE）、L161（ROLLBACK TO）；行号范围 L111–162 吻合 |
| 3 | WAL＋`synchronous=NORMAL`；`busy_timeout` ≤5s | ✅ | `packages/store/src/driver.ts` L37–40（busy_timeout=5000／journal_mode=WAL／synchronous=NORMAL／foreign_keys=ON） |
| 4 | `wal_autocheckpoint` 缺省 1000 页、未显式设置 | ✅ | 全仓 grep 仅 3 处文档提及、0 处代码设置（SQLite 缺省即 1000 页）；`哨班-2026-11-16-0615.md` L8 实测 WAL≈4,177,712B≈1000 页、周期≈57s、峰值≈25s 与原稿「历史同族」一致 |
| 5 | 围栏 TTL 120s／续期 40s | ✅（口径过时，见必改 3） | `writer-fencing.md` L27–30、L139–140；但 §10.5（L696–703）＋ `apps/daemon/src/assembly/serve/lifecycle/fence-backstop.ts` L78＋ `run.ts` L215–230：worker 代续期 backstop 已在码内，哨班 12-07 1615 L9 `backstopReady=true, workerRenewCount=0` |
| 6 | 三次 stall 数值/签名/USB 对时/disksleep/备份耗时/lateMs 64.8s | ✅ | `事故-第三次stall-2026-12-07.md` L4–11；`事故-第二次stall-2026-12-07.md` L4–12（27,177ms、04:30 备份 4m35s、前日≈1m）；`哨班-2026-12-07-1615.md` L9/L13–16（USB3 removed→Added 14:04:03、lateMs=64,826）；`哨班-2026-12-08-0415.md` L17（回落 1m21s）；`stall-bound.md` §11.1 L572–577（34.6s 签名与「分不开 WAL 追加 vs 自动 checkpoint」） |
| 7 | guardian：探针 5s×interval 10s×连败 5→≈40–50s 触发；drain 15s→SIGKILL | ✅（量级偏松，见必改 4） | `scripts/guardian.mjs` L211/L346/L399–406；`packages/core/src/survival/guardian.ts` L19–22（timeoutMs 5_000、stopGraceMs 15_000）；生产 intervalMs=10000/failures=5 来自 `writer-fencing.md` L445（外部配置，仓内无法核） |
| 8 | `mirrorGcBackupDir` 由 `<rootDir>` 推导、改指向＝yaml 变更 | ✅ | `apps/daemon/src/engine/mirror-gc/step.ts` L54–56（`<rootDir>/backups/mirror-gc`）；`stall-bound.md` §9.6③ L448–450 同口径 |
| 9 | 备份 worker 持读事务期间 checkpoint 让位／`terminate` 不释放读锁 | ✅ | `stall-bound.md` §9.6 L446–447、§9.7 L459–463；`packages/store/src/ledger/backup-worker.ts`（worker 只读连接跑 VACUUM INTO） |
| 10 | checkpoint 只能复用 `ledger.checkpoint()` 面 | ⚠️ **不实** | `packages/store/src/wal.ts` L20＝`PRAGMA wal_checkpoint(TRUNCATE)`、L27 busy≠0 即抛——**停机专用**（`ledger.ts` L151 注释）；不存在 PASSIVE 面。原稿 B「复用」实为「需新写一个 PASSIVE 面」 |
| 11 | `RENEW_RETRY;recovered` 审计、`takeOverRunningWorkRecords`、`LATEST_VERSION=17`、5 kill 点 | ✅ | `fence-retry-audit.ts` L7–8（note 以 `WRITER_FENCE;RENEW_RETRY;recovered;` 起）；`run.ts`/`lifecycle.ts` 有 takeOverRunningWorkRecords；`records-migrations.ts` L95–97＋v16/v17（events-chain.ts/derivation-migrations.ts）→运行时=17；`crash-points.ts` L33 ①–⑤ 生产调用点（⑥–⑨ 无生产调用点——原稿「5 个 kill 点」取①–⑤，成立） |
| 12 | spike 资产：`stall-attribution-ledger-append.test.ts` 夹具、`measure-boot-chain.mjs --db --read-src` | ✅ | 两文件均存在；`scripts/ops/measure-boot-chain.mjs` L45–53 支持 `--read-src`（只读） |

事实结论：**无伪造、无隐瞒**；1 处口径过时（#5）、1 处不实（#10）、1 处量级偏松（#7）。§11.1「分不开二者」被如实转述，B 的④判别观测（appendMs≥1s 附 WAL 前后大小）正是针对它——设计好。

## 二、冲突分析核验

- (a)「禁第二写连接／写者所有权整体移交」：与 AGENTS 纪律 4、`writer-fencing.md` §7.4 一致；④崩溃点确在心跳写前（`account.ts` L51），A 移位语义漂移风险真实。✅
- (b)「保留 WAL／NORMAL」：与 driver.ts 现值一致；「关 WAL 读阻塞写」判断正确。⚠️ 但「checkpoint 只由连接持有者执行」与 B「由 worker 发 PASSIVE」内部张力未解（见必改 2）。
- (c)「B 仅 PRAGMA／C 仅路径」：B 的 PRAGMA 确为连接级不落库（回滚=回退代码成立）；C 的 yaml 路径变更属提案流成立。✅（B 成本低估一项，见必改 1）
- (d) 备份跨盘拷贝／events-chain-worker「退出后结算」模式：`events-chain-worker.ts` L20 确有该先例。✅
- (e) 不放宽 guardian：与 guardian 代码/哨班一致。⚠️ 阈值计算见必改 4。
- (f) 回滚约束、C 反向搬迁演练（I5）：自洽。✅
- **漏项**：第二次事故文档 L20 列了四路线「A/B/C/**D 心跳轻量化**」，原稿未登记 D 被否或并入（§4.4 只覆盖「不跳过/延迟 HEARTBEAT」，未点名 D）。提案流要求「不做什么」覆盖全部候选。

## 三、方案与 spike 可执行性

- 4.0 立即处置：与哨班 1615 §三建议一致（换线＋pmset＋观察 24h），零代码、可回滚。✅
- 4.1 B：机制成立（auto-checkpoint 跑在提交连接＝主线程写连接，置 0 即全库关自动）；**但**（i）「复用 ledger.checkpoint()」不实（#10）；（ii）低峰 PASSIVE 的执行连接未定——worker 自开连接跑 `wal_checkpoint` 需**可写**连接（`backup-worker.ts` 头注实测：readOnly/query_only 连接写类 PRAGMA 被 `attempt to write a readonly database` 拒），这与 (a)「禁第二写连接」需显式调和；若在主线程写连接跑 PASSIVE，仍是一次主线程同步回写（B 自己承认「低峰拍仍可能撞 USB」）。B 臂「checkpoint 边界注入」的具体注入机制未写明。
- 4.2 C：与 stall-bound §8.6①/§9.6④ 既有登记一致（task-187/190 所留，非新立）；`guardian.json` 不动（探活走 HTTP）与 guardian.mjs 一致。✅
- 4.3 A「诚实边界」（主线程仍有同步读）：与 §8.6 L309–311「剩余同步段皆 SQLite 写与小文件读」一致。✅
- Spike：臂设计（Ctrl 必须复现否则无结论）、变异口径（去 PRAGMA/去 worker/库放回外置⇒转红）、I1–I5 覆盖写延迟/掉线/争用/崩溃/回滚——**证伪性良好**。M6 阈值有歧义（见必改 5）。

## 四、必改项（过审前置）

1. **B 修正「复用 `ledger.checkpoint()` 面」**：现有面是 TRUNCATE 且 busy 抛错、停机专用（`wal.ts` L20/L27）；B 须新增 `wal_checkpoint(PASSIVE)` 面，成本行「store 一处 PRAGMA＋一个低峰调度」少计此项。
2. **钉死 B 的 checkpoint 执行者连接模型**：写明是（i）主线程写连接低峰拍执行（则承认仍是一次主线程同步回写，并给出预期耗时上界），还是（ii）worker 自开可写连接执行（则须说明与「禁第二写连接」原则的边界——checkpoint 是维护写不是逻辑写，且不经 `runFencedTransaction`），二选一并写入 (a)/(b)。
3. **事实表围栏行补 §10 口径**：注明 fence backstop 已部署（`backstopReady=true`）、`workerRenewCount=0`（哨班 1615 L9）证明盘级停顿下 worker 续期同样被卡——「≈80s」是主线程-only 最坏对齐口径，事件循环级停顿的容忍是宽限+TTL=360s（`writer-fencing.md` §10.5 L696–698）。否则「余量≈15s」夸大过期风险。
4. **(e) 重启阈值给出计算式**：探活超时路径每失败周期=5s+10s=15s，连败 5 次≈65–75s；快失败（503）路径才≈50s。「≈40–50s 以上」建议改为两路径区间，且注明依赖生产外部 guardian.json（仓内无法核）。
5. **M6 按臂区分 lateMs 阈值**：B/Ctrl 臂在 I1@45s 下主线程冻结，lateMs 是否=0 取决于 worker 代续期是否刷新 healthz `fence.lastRenewedAt`（`healthz.ts` L257 有 workerRenewCount 字段）——写明「worker 代续期计入」或改为「B/Ctrl：lateMs≤注入值+周期、无 expired；C/A：=0」。

## 五、未核到/无法核（如实登记）

- 生产 `guardian.json` 实值（intervalMs=10000/failures=5）：仓外配置，仅 `writer-fencing.md` L445 文字佐证。
- 内置盘 ≈50Gi 可用、687MB 拷贝耗时、`pmset` 现值：本机环境事实，仓内无法复核（原稿数值与哨班记录自洽：台账≈700MB，stall-bound §8.6 L312 为 706MB）。
- 「32 写口」计数：未逐一清点（Ledger 由 events/work-records/company/jobs/kv/budgets/candidates/reports/pricing/usage/cost/hr-sync 多 face 组成，量级可信）。
- B 臂「checkpoint 边界注入」可实现性：原稿未写注入机制，无法核。
- spike worktree/`evidence/` 尚不存在（设计阶段，符合预期）。

## 六、最有价值修正建议（排序）

1. 必改 2（B 连接模型）——这是 B 唯一可能落地翻车的点，决定「移出主线程」标题是否名副其实。
2. 必改 1（PASSIVE 面新写）——成本与验收口径（M7「主线程自动 checkpoint 次数=0」的可断言性）随之修正。
3. 必改 3（围栏口径）——事实表是全文档被引用最多的面，过时口径会向下游传播。
4. 补登记「D 心跳轻量化」的处置（否/并入），关闭事故文档遗留的第四路线。
5. M6/M2 写明采样器与 healthz 字段的读法（50ms 采样器已存在于 stall-bound §8.6 先例，直接引用其文件）。
6. I2 增加一句「Ctrl 复现依赖备用盘真实掉线，若拔线不复现则本轮无结论」的降级预案（M1 已有「Ctrl 须复现」，补 I2 侧同款）。

—— 结论重申：**有条件通过**；事实面无硬伤，方案与代码/契约无根本冲突，spike 证伪设计合格；按 §四 5 项必改后可进制作人过审。
