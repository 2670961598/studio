# recycle 相位同步 I/O 停顿：根因分析与缓解方案（2026-12-09）

> 状态：**设计稿，待制作人过审**；只读分析，未 spike＝未过审（AGENTS.md §五.3/§五.9）。
> 依据：`docs/sentinel-logs/哨班-2026-12-09-0015.md`／`…-0215.md`、`docs/quality/io-stall-mitigation-plan.md`（PLN-P1，下称「P1」）、
> `docs/quality/event-loop-stall-bound.md` §8.4/§11、`apps/daemon/src/engine/tick/{run,phases,state-diff}.ts`、
> `engine/work/transition.ts`、`engine/records/ticket-report.ts`、`engine/acceptance/index.ts`、`engine/tools/activity-point.ts`、
> `packages/store/src/{hist.ts,records-migrations.ts,ledger/kv.ts}`。
> 不改：契约包、事件词表、hist 读面签名、schema 版本、生产 yaml、guardian 配置。P1 已覆盖的面（心跳写、checkpoint、
> 热路径迁盘、disksleep/USB 处置）本文不重复设计，只登记 recycle 段与它们的交界。

## 1. 事实（只取已落盘证据）

| 项 | 读数 | 来源 |
|---|---|---|
| 停顿 | 12-08 23:22:17 **10,021ms**｜12-09 00:00:08 **18,157ms**｜00:06:07 **23,983ms**（seq 1393468）｜03:00:16 **11,395ms**｜03:13:48 **18,127ms**；**5/5 `point=phase.recycle`** | 哨班 0015 §一、0215 §一；LEAD 实测 |
| 邻近 CLOSE | LOCAL-1166 CLOSE 00:06:31｜LOCAL-1174 done 03:13:36 | LEAD 实测 |
| 系统面 | 近 6h 无 USB 移除事件；`disksleep`=10；台账/公司目录/围栏 kv 同在外置盘 | LEAD 实测；P1 §1 |
| 历史族 | `account.heartbeat` 27–35s ×3（12-04/12-07）＝零动作拍同步 SQLite 写被盘卡（P1 已析） | P1 §1–§2 |
| 进程 | stable-2026-12-08b（`ad077d5f`）；本单分析期间 84061 已不在，`[loop-lag]` 原始行与 `loop.lastStall.pointAt` 未取到 | LEAD 实测 |

**待核一项（一行取证，见 §8）**：哨班所记时刻是 stall 行的 `at`（解卡后采样时刻）还是 `pointAt`（`phase.recycle` 戳时刻＝卡段起点）。
按「5 次全是 phase.recycle、CLOSE 紧随其后」读作 **`pointAt`**：卡段＝[00:06:07, 00:06:31]，CLOSE 事件时戳恰落在解卡瞬间。

## 2. 归因机理：`point=phase.recycle` 能钉到哪一段

- 戳序（`tick/run.ts`＋`tick/phases.ts`）：… → `phase.merge`（phases.ts:158）→ **`phase.recycle`（phases.ts:170）** → `runRecycleTransitions`（:171）→ `account`（run.ts:59）→ `account.heartbeat`（account.ts:47）。
- `locateStall`（activity-point.ts:55–78）取窗内**相邻两戳最大空档**，空档前那戳＝卡前最后进入的段 ⇒ `point=phase.recycle` 严格等价于
  **「`phase.recycle` 戳之后、`account` 戳之前」主线程被冻**，即 `work/transition.ts:260–324` 循环体内部。回收段内无子戳 ⇒ 现有观测**分不开段内各步**。
- `recycleQ` 为空时该函数即刻返回（零 I/O）⇒ **每次 `phase.recycle` 停顿都对应一个非空回收队列＝那一拍正在 CLOSE 一张单**——与「均发生在 CLOSE 前后」逐条吻合。
- 排除项（各有独立戳，不会记到 recycle 头上）：报告复制/会话归档（`phase.harvest`）、落位对账（`phase.harvest-recon`）、合并与 git（`phase.merge`/`account.company-write`）、镜像 GC（`collect.mirror-gc`）、心跳写（`account.heartbeat`）。
- **统计论证（独立于 P1 的心跳族）**：空拍每拍一次 HEARTBEAT 同步写，6h 内约 10⁴ 次提交；CLOSE 报告提交 6h 内 5 次。若为盘级随机停顿打在任意一次提交上，
  5/5 全落 recycle 的概率可忽略 ⇒ **recycle 段自有其重同步段**，不是心跳族的偶遇。

## 3. 主线程同步 I/O 调用点清单（回收段内，按执行序）

| # | 调用点 | file:line | 同步 I/O | 判定 |
|---|---|---|---|---|
| R1 | `assertWritable('work:recycle-close')` | transition.ts:268 → fencing/write-mode.ts:352–366 | 纯内存（只读态抛 STALL） | 非因 |
| R2 | `evaluateCloseAcceptance` → `queryEvents({issue})`（无 limit） | transition.ts:273 → acceptance/index.ts:244 | SQLite 同步读，走 `idx_events_issue` | 轻；非因 |
| R3 | `releaseTicketLane`／`revokeWorkerKey` | transition.ts:290–291 → worker-key.ts:142–146 | 内存（泳道表/签发实例内存 authority） | 非因 |
| R4 | CLOSE 报告：`queryEvents({company,issue,limit:200})` | state-diff.ts:428–430（常量 :50） | SQLite 同步读 | 轻 |
| R5 | CLOSE 报告：`listWorkRecords({issue})` | state-diff.ts:441 → ledger/work-records.ts:134 | SQLite 同步读，走 `idx_work_records_issue` | 轻 |
| **R6** | CLOSE 报告：`hist.query({company,type})` **×18 族** | ticket-report.ts:243 → hist.ts:432–452 | 18 条 `SELECT * FROM records WHERE company=? AND record_type=? ORDER BY produced_at,record_id`；无 `(company,record_type,produced_at)` 复合索引（records-migrations.ts:60–62）⇒ 索引扫描＋过滤＋排序/回表；逐行 JS 解码 | **重** |
| **R7** | CLOSE 报告：`hist.reconcile({company})` | ticket-report.ts:245 → hist.ts:484–552 | **公司维全表** `SELECT * FROM records WHERE company=?`；逐行 decode＋`parseRecord`（schema 校验）；`revises` 行逐行 `db.prepare`（hist.ts:530，无语句复用）＋悬空引用查表 | **最重**：O(全公司记录数)，每 CLOSE 一次 |
| **R8** | `appendCloseReport`：`kvGet`＋`kvSet`×2 | ticket-report.ts:397–400 → ledger/kv.ts:26 | 2 次独立同步写事务（daemon_kv，单键≈2–3KB）→ WAL 追加；任一提交可顺带触发自动 checkpoint（fsync 落外置盘，机制同 P1 §2） | **I/O 停顿最敏感点** |
| R9 | `emit('CLOSE')` | transition.ts:108 | 内存 push（落账在 account 相位） | 非因 |
| R10 | `closeRoomDuty` → `rooms.onClosed`（房间归档，幂等；失败 ESCALATE 不阻） | transition.ts:313 → rooms/room-duty.ts:84 | 异步平台调用；且在 CLOSE **之后** | 与签名不符；次要 |

每次 CLOSE 的静态账：≈24 条同步 SQLite 语句＋全公司 records 行**两遍** JS 解码（R6 一遍、R7 一遍）＋2 个写事务。该挂点（FIX-05①，12-02 引入）在生产已装配
（`assembly/serve/runtime.ts:335` 注入 `records` ⇒ state-diff.ts:425 `closeReport` 生效）。

## 4. 判定

- **最可能阻塞点＝CLOSE 完备性报告整体（R6＋R7＋R8）**：回收段内唯一的重同步段；语义上「shadow、不阻断 CLOSE」（ticket-report.ts 头注），
  但**物理上内联在主线程且位于 `emit('CLOSE')` 之前**（transition.ts:296 先于 :302）⇒ 解卡瞬间才发 CLOSE，与实测时序逐字吻合。
- R6/R7 与 R8 的相对占比**现有观测分不开**（同 P1 §2 对「WAL 追加 vs 自动 checkpoint」的如实登记）：R6/R7 偏 CPU＋页读（时长应随 records 行数近似线性、
  同日波动小），R8 偏单次提交被盘卡（时长随机、10–24s 跨度更像它）。10.0/11.4 与 18.1/18.2/24.0 两簇并存 ⇒ **两者都可能贡献，须 E 先量**。
- 不是因：归档（工位原位归档不动文件；房间归档在 CLOSE 后且异步）、报告复制、git、镜像 GC——全在别的戳后面。
- 不是因的「写放大」：每 CLOSE 仅 2 个小写事务；写放大不是本段主因（D 见 §6.4）。

## 5. 冲突分析与解决原则

| 面 | 冲突点 | 解决原则 |
|---|---|---|
| **单写者＋围栏** | 把报告搬 worker 若让 worker 写 daemon_kv ⇒ 进程内第二条写连接（P1 §3(a) 已否） | 报告**读面**（R4–R7）可由 worker **只读连接**执行（backup-worker/events-chain-worker 先例）；**写面**（R8）留主线程、同拍提交；worker 零写＝围栏断言点不减 |
| **收割四要件／GATE 语义** | R2 验收门与四要件判定不在报告内；报告只读、不改判 | 报告计算与判定面互不触碰；报告失败仍走现行「`ok:false` 明报、不阻断 CLOSE」 |
| **归档语义** | 工位原位归档（DEV-28/docs/43-§五）＝证据不动、家永不删；房间归档幂等 | 不动任何归档路径与时序；本单不借道「加速归档」 |
| **可观测性** | 报告本身是观测面（FIX-05①：缺件逐族点名、不吞缺口）；延后计算若丢报告＝观测退化 | 报告**不得丢**：超时/失败明报为 `failed`（现行语义），不伪造；环键 schema `records.close-report/1` 不变；先补段内子戳（E）再谈改结构 |
| **重启一致性** | 现状：kvSet 在回收段、CLOSE 事件落账在 account 相位——两步之间被杀 ⇒ 报告在环、CLOSE 未落 ⇒ 重启再回收 ⇒ 同单第二份报告（现状已如此） | 任何方案**不得劣化**：CLOSE 每单恰一次由「已交付→关单」决策幂等保证；副作用（释放/吊销/kvSet/CLOSE）须在报告就绪后**同拍**执行，报告计算先行且可重算（只读幂等） |
| **P1 交界** | P1-A（写者整体移交 worker）若日后启动 ⇒ R8 随之移交；P1-C 迁盘 ⇒ R6/R7 页读毫秒级 | 本单方案与 P1 正交可叠加；C 落地后 B 失去必要性（如实登记） |

## 6. 方案（含不做什么）

### 6.0 E：只观测（**第一步，先行**）

- 内容：① 回收段内补子戳：`phase.recycle.acceptance`／`phase.recycle.close-report`／`phase.recycle.close-emit`／`phase.recycle.close-room`（phases.ts/transition.ts 各一行 `markActivity`）；
  ② `[records] CLOSE 完备性` 行附分段耗时：`queryEvents/listWork/hist.query/reconcile(rows=N)/kv` 各 ms（ticket-report.ts:482 日志行加字段）。
- 收益：把 §4「分不开」分开；下一次停顿的 stall 行直接指到子段；零行为变更。成本：≈10 行、1 个小单。风险：无（纯内存戳＋一行日志）。
- 回滚：回退代码。验收读数：7 日内每次 CLOSE 均有耗时行；`reconcile(rows=N)` 给出生产 records 行数；若再现 stall，`point` 落到 `recycle.close-report` 且耗时行给出占比。
- 纯零代码取证（见 §8）可先于 E 执行。

### 6.1 A：报告读面移 worker（**主方案**；主线程同步段从 O(全公司) 降为 3 条索引读＋2 小写）

- 内容：回收相位遇 recycleQ 时不内联算报告，而是向「报告 worker」（只读连接）下单＝{ticket, attempt, firstDispatchAt, dispatchCount, person}；结果回来后的那一拍再执行
  **释放泳道 → 吊销 wkey → kvSet×2 → emit(CLOSE) → closeRoom**（顺序与现状逐字一致，只是整体后移到报告就绪拍）。超时 T（建议 60s，env 旋钮）或 worker 异常 ⇒ 按现行语义
  `failed` 计数＋errors 明报，照常 CLOSE（不伪造报告）。R4/R5 一并移入 worker。
- 收益：主线程回收段只剩内存操作＋2 个小写事务；盘级/规模型慢读不再冻主循环与 healthz；与 P1 正交。
- 成本：1 个 worker 宿主（复用 backup-worker 退出结算模式）＋回收相位「挂起/就绪」状态机（挂起单下一拍重进 recycleQ，零新表）；1–2 个实现单。
- 风险：① CLOSE 后移 ≥1 拍（泳道多占一拍；盘停顿下后移至 T）；② 报告时点晚于「CLOSE 前」字面——仍是 CLOSE **之前**生成，语义保持；
  ③ worker 被盘卡住时 `terminate()` 打不断同步调用（P1 §4.1 同款如实）；④ 挂起态与 drain/只读态的交互须用例钉死。
- 回滚：回退代码（无 schema/契约变化）。验收读数：注入 30s 慢读 ⇒ CLOSE 拍 loop-lag max ≤500ms、`lateMs=0`、guardian 0 重启；
  CLOSE 相对交付的后移 p95 ≤2 拍（暖缓存）；报告与 Ctrl 逐字段等价；`recycle.closeReports.failed` 在无注入日＝0。

### 6.2 B：批量/收窄（**可选；C 落地则不做**）

- 内容：① 18 次 `hist.query` 合为 1 次 `hist.query({company})` 后按 `record_type` 分桶（行集等价）；② reconcile 复用同一份行（store 内抽 `reconcileRows(rows)` 纯函数，
  `reconcile` 签名不变）；③ hist.ts:530 语句复用；④ kvSet×2 合一个事务（＝D）。
- 收益：主线程仍内联，但 21 扫 → 1 扫＋1 写事务；单次 CLOSE 段耗时约降一个量级（随行数线性仍在）。成本：store 内重构＋daemon 侧改写，等价性 golden 用例。
- 风险：仍是主线程 O(全公司) 段，只是变短——治标；改动 hist 读面内部＝须提案过审。回滚：回退代码。
- 验收读数：报告与 Ctrl 逐字段等价（golden）；E 耗时行 `reconcile/hist.query` 合计 <500ms@生产行数。

### 6.3 C：热路径迁内置盘（**根治；＝P1 §4.2，不另设计**）

- 对 recycle 段的效果：R6/R7 全表扫的页读与 R8 的提交都落到 APFS，毫秒级；A 的超时 T 基本不触发。成本/风险/回滚/验收全按 P1 §4.2、§3(f)（回滚＝反向搬迁，非翻配置）。

### 6.4 D：减少写放大（**不单独立项**）

- 每 CLOSE 仅 2 个 ≈2–3KB 写事务，非本段主因；「合并为一个事务」并入 B-④。「缩小报告/减少槽位」会削观测面，不做。

### 6.5 不做什么

1. **不只调 TTL**（也不调大 guardian 阈值）：只改自停/杀线，不改停顿本身，且拉长卡死接管时延（P1 §4.4-1/-7 同判）。
2. **不关归档**（工位原位归档/房间归档）：非因；且归档失败不阻回收已是既定语义。
3. **不关 CLOSE 完备性报告**（不以「shadow 无用」为由摘除）：它是 FIX-05① 的观测面，摘除＝吞缺口。
4. **不开第二写连接**（worker 不写 kv）；不让 worker 参与 CLOSE 事件落账。
5. **不改 hist 读面语义来提速**（不把公司维 `reconcile` 改成「只看本单」）：改变对账口径＝PORT-HIST 语义漂移；要改走提案流。
6. **不动验收门/四要件/GATE**：R2 是轻量索引读，非因。
7. **不无限期延后 CLOSE**：A 的后移必须有上限 T 并在验收读数中可见。
8. **不在 spike 前改生产代码/yaml**；不借本单改契约、事件词、schema 版本。
9. disksleep/USB 线缆等系统面处置归 P1 §4.0，本单不重复开单。

**建议顺序**：§8 零代码取证（今日）→ E（1 小单）→ A（主方案，spike 过审后立单）→ C（P1 已排期）→ B 视 E 读数与 C 进度决定（C 落地则不做）。

## 7. 隔离 spike（未 spike＝未过审）

### 7.1 目录与臂

```
<spike-root>/recycle-stall/            # 独立 git worktree（候选 commit）；不触生产公司目录与写者锁
  ledger-ext/ ledger-int/              # 生产台账只读 backup-API 拷出两份（外置盘/内置盘）
  ledger-synth-N/                      # 合成 records 行 N∈{1k,10k,100k}（按 records-migrations.ts 列约束生成合法行）
  company/ platform/                   # 公司目录与平台树副本
  evidence/                            # daemon.log、healthz 采样、[loop-lag]/[records] 行摘录
```

- 源库只读拷出沿用 `scripts/ops/measure-boot-chain.mjs --db <生产台账> --read-src` 口径。
- 臂：**Ctrl**（现码）／**E**（＋子戳与耗时行）／**A**（报告读面移 worker）／**B**（可选）；盘位 × {外置, 内置}。
- 纪律：避开整点批与 04:30 备份窗；盘级注入只用备用 USB 盘，绝不拔生产盘。

### 7.2 注入与 kill 点

| 编号 | 方式 | 目的 |
|---|---|---|
| I1 慢读 | `hist.query`/`hist.reconcile` 入口同步阻塞 N∈{5,30,90}s（Ctrl/E/B 在主线程；A 在 worker 侧）；复用 `test/v2/serve/stall-attribution-ledger-append.test.ts` 采样夹具 | 量化主线程被全表扫冻结的程度；A 证明「读已移出主线程」 |
| I2 慢写 | `kvSet` 前同步阻塞 N（同 P1 I1-append） | A 后主线程剩余写段的行为（如实格：A 不背书写被卡，归 P1-B/C） |
| I3 规模 | 合成 records 行 N 扫描，测 Ctrl 段耗时 vs N | 证实 O(N)，用 E 的 `rows=N` 反推生产段耗时基线 |
| I4 争用 | 备用 USB 盘承载 `ledger-ext`，备份窗内并发 `dd` | 复现外置盘页读劣化（R6/R7 的 I/O 面） |
| K1–K5 | `kill -9`：K1 报告请求后/结果前｜K2 报告就绪、副作用前｜K3 kvSet 后、CLOSE 落账（account 相位）前｜K4 CLOSE 落账后、closeRoom 前｜K5 closeRoom 中 | 重启一致性；K1–K3 为回收专用测试注入，不进生产 crash-points 表（除非过审） |

### 7.3 指标与判定

| 指标 | 读法 | 阈值 |
|---|---|---|
| M1 loop-lag | `[loop-lag] stall` 行＋healthz `loop.lagMs`（50ms 采样器逐窗取 max） | A 臂目标注入下 0 新增、max ≤500ms；Ctrl I1「须咬合」（M1 新增、max≈N），否则本轮无结论 |
| M2 回收正确性 | events 表：CLOSE 每单恰 1 条；`verifyEventsChain` ok；seq 无洞；泳道释放/wkey 吊销恰 1 次 | 全部成立 |
| M3 重启一致 | K1–K5 后：启动成功、token=prev+1、`quick_check`=ok、被杀单 ≤3 拍内 CLOSE、无重复 CLOSE | 5/5 |
| M4 报告等价 | A/B 报告 vs Ctrl（去 `at`/`seq`）逐字段等价；`missing`/`undeterminable`/`badRows` 序列一致 | 全等 |
| M5 后移 | CLOSE 相对交付的延后拍数 | p95 ≤2（暖缓存）；I1 下 ≤T 且 `failed`/errors 如实落账 |
| M6 围栏/guardian | `fence.{lateMs,workerRenewCount}`；guardian 重启行 | A：`lateMs=0`、0 重启；Ctrl I1：如实 |

- 判定：A 臂「须绿」格（M1/M2/M3/M4/M5/M6）全绿才可立实现单；「如实」格读数必须落盘；「被修到能跑」不算过。
- 变异：把 A 的 worker 读改回主线程 ⇒ I1 下 A 转红；去掉 A 的超时 T ⇒ I1@∞ 用例挂起转红；去掉 B 的等价 golden ⇒ M4 转红。
- 产出：`evidence/` 原始日志＋本文件追加「spike 结果」节（不改既有节）。

## 8. 零代码待核清单（下一班哨班，仓库内命令，不带宿主路径）

1. 取 5 条 `[loop-lag] stall` 原始行：看 `主线程最后活动位置=phase.recycle@<ISO>（其后空档≈…ms）`——`@` 后即卡段起点，`at`−起点≈lagMs ⇒ 定 §1 待核项；
   并确认 5 条的**后一戳**都是 `account`（即卡段确在回收段内）。
2. 取同一时间窗的 `[records] CLOSE 完备性 <单号>@<attempt>` 行：与解卡时刻的间隔应 ≈0ms（R6/R7/R8 全在该行之前完成）。
3. 读 `records.close-report.<company>.head` 的 seq 与同窗 tick 报告 `recycle.closeReports`（generated/failed）——每次停顿对应一次 `generated≥1`。
4. 生产 `records` 表行数（只读连接 `SELECT count(*)`）：代入 I3 曲线估段耗时基线。
5. 任一条不成立 ⇒ §4 判定作废，回到 §3 清单重排（候选：R10 的同步部分、R2 在事件量极大单上的退化）。
