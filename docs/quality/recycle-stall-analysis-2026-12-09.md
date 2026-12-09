# recycle 相位同步 I/O 停顿：根因分析与缓解方案（2026-12-09）

> 状态：**设计稿 rev.1（已按独立核证 `recycle-stall-analysis-2026-12-09.review.md` 修订，映射见 §9），待制作人过审**；只读分析，未 spike＝未过审（AGENTS.md §五.3/§五.9）。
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
| 邻近 CLOSE | LOCAL-1166 CLOSE 00:06:31（仓内唯一可对上的 CLOSE 时戳）｜LOCAL-1174 记的是 `done` 03:13:36——早于卡段起点 03:13:48，**非 CLOSE 时戳**；其余 3 次的 CLOSE 时戳未取 | LEAD 实测；review §8-6 |
| 系统面 | 近 6h 无 USB 移除事件；`disksleep`=10；台账/公司目录/围栏 kv 同在外置盘 | LEAD 实测；P1 §1 |
| 历史族 | `account.heartbeat` 27–35s ×3（12-04/12-07）＝零动作拍同步 SQLite 写被盘卡（P1 已析） | P1 §1–§2 |
| 进程 | stable-2026-12-08b（`ad077d5f`）；本单分析期间 84061 已不在，`[loop-lag]` 原始行与 `loop.lastStall.pointAt` 未取到 | LEAD 实测 |

**待核一项（一行取证，见 §8）**：哨班所记时刻是 stall 行的 `at`（解卡后采样时刻）还是 `pointAt`（`phase.recycle` 戳时刻＝卡段起点）。
按「5 次全是 phase.recycle」读作 **`pointAt`**。与「解卡瞬间才 CLOSE」的时序，仓内只能对上 **1/5**（LOCAL-1166：00:06:07＋23.98s＝00:06:31）；其余 4 次 CLOSE 时戳未取。
**只能说「不矛盾」，未到「证实」**——「await 期间异源回调占线程」会产生同样的时序（见 §2）。可证伪判据见 §4 末 F1–F4。

## 2. 归因机理：`point=phase.recycle` 能钉到哪一段

- 戳序（`tick/run.ts`＋`tick/phases.ts`）：… → `phase.merge`（phases.ts:158）→ **`phase.recycle`（phases.ts:170）** → `runRecycleTransitions`（:171）→ `account`（run.ts:59）→ `account.heartbeat`（account.ts:47）。
- `locateStall`（activity-point.ts:55–78）取窗内**相邻两戳最大空档**，空档前那戳＝卡前最后进入的段 ⇒ `point=phase.recycle` 严格等价于
  **「`phase.recycle` 戳之后、`account` 戳之前」主线程被占**＝`work/transition.ts:260–324` 回收段**或其 await 期间的其他回调**（段内两处 await：`:269 platform.issues.get`、`:313 closeRoom`；
  停在 await 期间时，healthz/panel/热载等宏任务回调若同步占线程，同样记到 recycle 头上）。回收段内无子戳 ⇒ 现有观测**分不开段内各步**。
- `recycleQ` 为空时该函数即刻返回（零 I/O；`:265 for` 空 ⇒ 直落 `return`，与 `account` 戳之间仅微任务）⇒ **每次 `phase.recycle` 停顿都对应一个非空回收队列＝那一拍正在处理回收队列
  （CLOSE 或验收闸 HOLD）**。这是**承重论证**（结构性：空 Q 造不出 ≥1s 空档）。「非空 ⇒ 正在 CLOSE」不成立——`:274–286` HOLD 分支 `continue`，无报告、无 CLOSE；CLOSE 时序只是「不矛盾」（见 §1）。
- 排除项（各有独立戳，不会记到 recycle 头上）：报告复制/会话归档（`phase.harvest`）、落位对账（`phase.harvest-recon`）、合并与 git（`phase.merge`/`account.company-write`）、镜像 GC（`collect.mirror-gc`）、心跳写（`account.heartbeat`）。
- **统计旁证（非承重）**：6h 内每拍 HEARTBEAT 提交约 10⁴ 次，CLOSE 报告提交仅 5 次，5/5 全落 recycle 不像偶遇。但前提「盘级停顿等概率打在任一提交上」**不成立**：
  每拍有 2 次写（`run.ts:28` TICK_SEQ＋`account.ts:47`），触发 checkpoint 的提交与普通提交暴露面不同，R6/R7 页读亦未计入 ⇒ 只作旁证；结论靠上一条结构性论证与 §4 的 F1–F4。

## 3. 主线程同步 I/O 调用点清单（回收段内，按执行序）

| # | 调用点 | file:line | 同步 I/O | 判定 |
|---|---|---|---|---|
| R1 | `assertWritable('work:recycle-close')` | transition.ts:268 → fencing/write-mode.ts:352–366 | 纯内存（只读态抛 STALL） | 非因 |
| R2 | `evaluateCloseAcceptance`：`scheduledJobTypeOf` 先 `queryEvents({issue})`（无 limit）→ 每个 PATROL 再 `getJob`；`:244` **第二次**同一条无 limit `queryEvents({issue})`；通过分支 `deliverersOf`→`listWorkRecords`，非通过分支 `legacyOf`→`getTicketMirror` | transition.ts:273 → acceptance/index.ts:126–127／:133／:244／:227／:191 | SQLite 同步读 ≥4 条（两次无 limit 走 `idx_events_issue`） | 轻；非因（大事件量单的退化见 §8.5） |
| R3 | `releaseTicketLane`／`revokeWorkerKey` | transition.ts:290–291 → worker-key.ts:142–146 | 内存（泳道表/签发实例内存 authority） | 非因 |
| **R4** | CLOSE 报告：`queryEvents({company,issue,limit:200})` | state-diff.ts:428–430（常量 :50） | SQLite 同步读；planner 误选 `idx_events_company_ts`（company=? 恰满足 ORDER BY 左列，看似省排序）⇒ **全公司扫描＋TEMP B-TREE**（单司库＝全表 141 万行；E2 `closeReportMs` 10.5–11.7s，副本实测 13.32s） | **重——真因**（2026-12-09 哨班确证：docs/sentinel-logs/哨班-2026-12-09-1215.md §二）。修法：`queryEvents` 带 issue 即 `INDEXED BY idx_events_issue`（store/ledger/events.ts `eventQuerySql`；只改访问路径，同集同序；计划回归＋差分测试见 packages/store/test/v2/chain/events-query-plan.test.ts）；部署后验收口径＝closeReportMs<1s、stall 消失 |
| R5 | CLOSE 报告：`listWorkRecords({issue})` | state-diff.ts:441 → ledger/work-records.ts:134 | SQLite 同步读，走 `idx_work_records_issue` | 轻 |
| **R6** | CLOSE 报告：`hist.query({company,type})` **×18 族** | ticket-report.ts:243 → hist.ts:432–452 | 18 条 `SELECT * FROM records WHERE company=? AND record_type=? ORDER BY produced_at,record_id`；无 `(company,record_type,produced_at)` 复合索引（records-migrations.ts:60–62）⇒ 索引扫描＋过滤＋排序/回表；逐行 JS 解码 | **重** |
| **R7** | CLOSE 报告：`hist.reconcile({company})` | ticket-report.ts:245 → hist.ts:484–552 | **公司维全表** `SELECT * FROM records WHERE company=?`；逐行 decode＋`parseRecord`（schema 校验）；`revises` 行逐行 `db.prepare`（hist.ts:530，无语句复用）＋悬空引用查表 | **最重**：O(全公司记录数)，每 CLOSE 一次 |
| **R8** | `appendCloseReport`：`kvGet`＋`kvSet`×2 | ticket-report.ts:397–400 → ledger/kv.ts:26 | 2 次独立同步写事务（daemon_kv，单键≈2–3KB）→ WAL 追加；任一提交可顺带触发自动 checkpoint（fsync 落外置盘，机制同 P1 §2） | **I/O 停顿最敏感点** |
| **R9** | `emit('CLOSE')`：发出当场同步落库 | transition.ts:108 → runtime/events.ts:23／:46 → store/ledger/events.ts:111–169 | `SELECT * FROM events WHERE id=?` → `SELECT hash FROM events_chain ORDER BY seq DESC LIMIT 1` → `SAVEPOINT` → `INSERT events_chain` → `INSERT events` → `RELEASE`＝**同步 SQLite 写事务，在回收段内**；提交可触发自动 checkpoint（机制同 R8） | **与 R8 同类的 I/O 敏感点**；现有观测分不开 |
| R10 | `closeRoomDuty` → `rooms.onClosed`（房间归档，幂等；失败 ESCALATE 不阻） | transition.ts:313 → rooms/room-duty.ts:84 | 异步平台调用；且在 CLOSE **之后** | 与签名不符；次要 |

每次 CLOSE 的静态账：**≥28 条同步 SQLite 语句**（下界：R2 ≥4、R4/R5 各 1、R6 ×18、R7 ≥1、R8 3、R9 4）＋全公司 records 行**两遍** JS 解码（R6 一遍、R7 一遍）
＋**≥3 个写事务**（kvSet×2＋`appendEvent(CLOSE)`；有 ESCALATE 再加）。该挂点（FIX-05①，12-02 引入）在生产已装配
（`assembly/serve/runtime.ts:335` 注入 `records` ⇒ state-diff.ts:425 `closeReport` 生效）。

## 4. 判定

> **修订（2026-12-09 12:15 哨班，实测优先）**：R4 经 `EXPLAIN QUERY PLAN`＋E2 分段计时确证为本次停顿真因（§3 表 R4 行）；下文按静态账把 R4 判「轻」有误，「R6＋R7＋R8 最可能」不再成立——R6/R7/R8 的减负方案仍有效，但非本停顿主因。

- **最可能阻塞点＝CLOSE 完备性报告整体（R6＋R7＋R8）**：回收段内最重的同步段；语义上「shadow、不阻断 CLOSE」（ticket-report.ts 头注），
  但**物理上内联在主线程且位于 `emit('CLOSE')` 之前**（transition.ts:296 先于 :302）⇒ 若冻在报告段，CLOSE 的 `ts`（events.ts:23 发出瞬间）≈解卡时刻——与实测时序**不矛盾**
  （仓内对上 1/5，见 §1）。R9/R10 同样落在 CLOSE 时戳附近，现有观测**分不开**三者，E 落地前不下结论。
- R6/R7 与 R8/R9 的相对占比**现有观测分不开**（同 P1 §2 对「WAL 追加 vs 自动 checkpoint」的如实登记）：R6/R7 偏 CPU＋页读（时长应随 records 行数近似线性、
  同日波动小），R8/R9 偏单次提交被盘卡（时长随机、10–24s 跨度更像它）。10.0/11.4 与 18.1/18.2/24.0 两簇并存 ⇒ **两者都可能贡献，须 E 先量**。
- 不是因：归档（工位原位归档不动文件；房间归档在 CLOSE 后且异步）、报告复制、git、镜像 GC——全在别的戳后面。
- 不是因的「写放大」：每 CLOSE ≥3 个小写事务；写放大不是本段主因（D 见 §6.4）。
- **可证伪判据（任一不成立即推翻本节，回 §3 重排）**：
  - F1：5 条 `CLOSE.ts − pointAt ≈ lagMs`（而非 ≈0）。≈0 ⇒ 冻结在 `appendEvent(CLOSE)` 或 closeRoom（R9/R10）。
  - F2：5 条 stall 行后一戳 `nextPoint === 'account'`（卡段确在 [phase.recycle, account) 内）。
  - F3：停顿拍的 tick 报告 `recycle.closeReports.generated ≥ 1`（run.ts:108）。
  - F4（E 落地后）：耗时行中某一步 ≈ lagMs；若无任一步占 ≥80% ⇒ 本节作废，转查 `:269` await／异源回调。

## 5. 冲突分析与解决原则

| 面 | 冲突点 | 解决原则 |
|---|---|---|
| **单写者＋围栏** | 把报告搬 worker 若让 worker 写 daemon_kv ⇒ 进程内第二条写连接（P1 §3(a) 已否） | 报告**读面**（R4–R7）可由 worker **只读连接**执行（backup-worker/events-chain-worker 先例）；**写面**（R8）留主线程、同拍提交；worker 零写＝围栏断言点不减 |
| **收割四要件／GATE 语义** | R2 验收门与四要件判定不在报告内；报告只读、不改判 | 报告计算与判定面互不触碰；报告失败仍走现行「`ok:false` 明报、不阻断 CLOSE」 |
| **归档语义** | 工位原位归档（DEV-28/docs/43-§五）＝证据不动、家永不删；房间归档幂等 | 不动任何归档路径与时序；本单不借道「加速归档」 |
| **可观测性** | 报告本身是观测面（FIX-05①：缺件逐族点名、不吞缺口）；延后计算若丢报告＝观测退化 | 报告**不得丢**：超时/失败明报为 `failed`（现行语义），不伪造；环键 schema `records.close-report/1` 不变；先补段内子戳（E）再谈改结构 |
| **重启一致性** | 现状：`kvSet`（ticket-report.ts:400）与 `appendEvent(CLOSE)`（transition.ts:302→:108→events.ts:46）**同在回收段，窗口仅 µs 级**（非一个相位）；其间被杀 ⇒ 报告在环、CLOSE 未落 ⇒ 重启再回收 ⇒ 同单第二份报告（现状已如此） | 任何方案**不得劣化**：CLOSE 每单恰一次由「已交付→关单」决策幂等保证；副作用（释放/吊销/kvSet/CLOSE）须在报告就绪后**同拍**执行，报告计算先行且可重算（只读幂等）；A 下 K2 后重启＝重算再 CLOSE，环内无重复（优于现状） |
| **P1 交界** | P1-A（写者整体移交 worker）若日后启动 ⇒ R8 随之移交；P1-C 迁盘 ⇒ R6/R7 页读毫秒级 | 本单方案与 P1 正交可叠加；C 落地后 B 失去必要性（如实登记） |

## 6. 方案（含不做什么）

### 6.0 E：只观测（**第一步，先行**）

- **生产缺口（review §5/§7-4）**：`state-diff.ts:432–446` 调 `recordCloseReport({...})` **未传 `log`**；`ticket-report.ts:471` `log?` 可选、`:482 args.log?.(...)` ⇒ `[records] CLOSE 完备性` 行**生产从不输出**
  （FIX05 差距分析 :103 自述「现行闭包未注入」）。不补接线，E-② 与旧 §8.2 的验收读数不可达。
- 内容：① 回收段内补子戳：`phase.recycle.acceptance`（置于 `:269` await 之后，排除「await 期间异源回调」混淆）／`phase.recycle.close-report`／`phase.recycle.close-emit`／`phase.recycle.close-room`
  （phases.ts/transition.ts 各一行 `markActivity`）；② 耗时行：`queryEvents/listWork/hist.query/reconcile(rows=N)/kv` 各 ms，`recordCloseReport` 把各步 ms 放进返回的 outcome，
  **在 CLOSE 落账后**（`:302` 之后、`close-room` 子戳前）再输出——不在「报告→CLOSE」窗口内新增同步日志写；
  ③ **补接 log（最小改法）**：state-diff 依赖加可选字段 `log?: (line: string) => void`（同 `assembly/records/anchor-grant.ts:156`／`serve-face.ts:53` 现成样式）→
  `assembly/serve/runtime.ts:335` 注入 `records` 处一并传 `log`（即 `:170 guardLog` 产物，过密钥扫描）→ `state-diff.ts:432` `recordCloseReport({…, log})`。三处，不改契约/schema。
- 收益：把 §4「分不开」分开；下一次停顿的 stall 行直接指到子段；零行为变更。成本：≈15 行、1 个小单。风险：低（纯内存戳＋一行延后日志）。
- 回滚：回退代码。验收读数：每次 CLOSE 后 daemon.log 恰 1 条 `[records] CLOSE 完备性 <单号>@<attempt>` 行且含各步 ms；同窗行数＝tick 报告 `recycle.closeReports.generated` 之和；
  `reconcile(rows=N)` 给出生产 records 行数；若再现 stall，`point` 落到 `recycle.close-report` 且耗时行给出占比（F4）。
- 纯零代码取证（见 §8）可先于 E 执行（§8.2 改用 tick 报告与 kv head seq，不依赖日志行）。

### 6.1 A：报告读面移 worker（**主方案**；主线程同步段从 O(全公司) 降为 R2 索引读＋3 个小写事务）

- 内容：回收相位遇 recycleQ 时不内联算报告，而是向「报告 worker」（只读连接）下单＝{ticket, attempt, firstDispatchAt, dispatchCount, person}；结果回来后的那一拍再执行
  **释放泳道 → 吊销 wkey → kvSet×2 → emit(CLOSE) → closeRoom**（顺序与现状一致，只是整体后移到报告就绪拍）。超时 T（建议 60s，env 旋钮）或 worker 异常 ⇒ 按现行语义
  `failed` 计数＋errors 明报，照常 CLOSE（不伪造报告）。R4/R5 一并移入 worker。
- **陈旧结果防护**（结果回写前的丢弃条件；任一不满足即丢弃并计数 `dropped`，不得写环）：① 结果携带请求时快照 `{ticket, attempt, requestSeq}`，回写前重验
  **单仍在 recycleQ ∧ attempt 未变 ∧ 验收闸对当拍 fresh 载体仍 `allow`**；② 超时 T 已到并计 `failed` 后迟到的结果**丢弃并计数**——不得在 CLOSE 已计 `failed` 后再写环
  （否则同单 failed＋generated 双报）；③ `requestSeq` 每次重进 recycleQ 递增，旧 seq 结果一律作废（epoch 语义）。`dropped` 仅非零时出现（同 `closeReports` 既有惯例；是否触 golden 以 spike 为准）。
- 收益：主线程回收段只剩 R2 索引读＋内存操作＋3 个小写事务（kvSet×2＋CLOSE 落账；写被卡归 P1-B/C，I2 如实格）；盘级/规模型慢读不再冻主循环与 healthz；与 P1 正交。
- 成本：1 个 worker 宿主（复用 backup-worker 退出结算模式）＋回收相位「挂起/就绪」状态机（挂起单下一拍重进 recycleQ，零新表；与 `work/intent.ts:133/152` `deps.closed.has` 去重相容）；1–2 个实现单。
- 风险：① CLOSE 后移 ≥1 拍（泳道多占一拍；盘停顿下后移至 T）；② 报告时点晚于「CLOSE 前」字面——仍是 CLOSE **之前**生成，语义保持；
  ③ worker 被盘卡住时 `terminate()` 打不断同步调用（P1 §4.1 同款如实）；④ 挂起态与 drain/只读态的交互须用例钉死。
- 回滚：回退代码（无 schema/契约变化）。验收读数：注入 30s 慢读 ⇒ CLOSE 拍 loop-lag max ≤500ms、`lateMs=0`（guardian 重启＝如实格，见 M6）；
  CLOSE 相对交付的后移 p95 ≤2 拍（暖缓存）；报告与 Ctrl 逐字段等价（去 `at`/`seq`/`counters`，见 M4）；I5 下 `dropped` 恰＋1 且无迟到双报；`recycle.closeReports.failed` 在无注入日＝0。

### 6.2 B：批量/收窄（**可选；C 落地则不做**）

- 内容：① 18 次 `hist.query` 合为 1 次 `hist.query({company})` 后按 `record_type` 分桶（行集等价）；② reconcile 复用同一份行（store 内抽 `reconcileRows(rows)` 纯函数，
  `reconcile` 签名不变）；③ hist.ts:530 语句复用；④ kvSet×2 合一个事务（＝D）。
- 收益：主线程仍内联，但 21 扫 → 1 扫＋1 写事务；单次 CLOSE 段耗时约降一个量级（随行数线性仍在）。成本：store 内重构＋daemon 侧改写，等价性 golden 用例。
- 风险：仍是主线程 O(全公司) 段，只是变短——治标；改动 hist 读面内部＝须提案过审。回滚：回退代码。
- 验收读数：报告与 Ctrl 逐字段等价（golden）；E 耗时行 `reconcile/hist.query` 合计 <500ms@生产行数。

### 6.3 C：热路径迁内置盘（**根治；＝P1 §4.2，不另设计**）

- 对 recycle 段的效果：R6/R7 全表扫的页读与 R8/R9 的提交都落到 APFS，毫秒级；A 的超时 T 基本不触发。成本/风险/回滚/验收全按 P1 §4.2、§3(f)（回滚＝反向搬迁，非翻配置）。

### 6.4 D：减少写放大（**不单独立项**）

- 每 CLOSE ≥3 个小写事务（kvSet×2 各 ≈2–3KB＋CLOSE 落账），非本段主因；「kvSet×2 合为一个事务」并入 B-④。「缩小报告/减少槽位」会削观测面，不做。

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

**建议顺序**：§8 零代码取证（今日）→ E（1 小单，含补接 log）→ A（主方案，spike 过审后立单）→ C（P1 已排期）→ B 视 E 读数与 C 进度决定（C 落地则不做）。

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
| I3 规模 | 合成 records 行 N 扫描，测 Ctrl 段耗时 vs N | 检验 O(N) 假设（非线性则 R6/R7「随行数线性」预期作废），用 E 的 `rows=N` 反推生产段耗时基线 |
| I4 争用 | 备用 USB 盘承载 `ledger-ext`，备份窗内并发 `dd` | 复现外置盘页读劣化（R6/R7 的 I/O 面） |
| I5 迟到 | A：worker 结果在超时 T 之后才回（worker 侧阻塞 N>T） | 验证迟到结果被丢弃并计数；CLOSE 已计 `failed` 后不再写环、同单不双报 |
| K1–K5 | `kill -9`：K1 报告请求后/结果前｜K2 报告就绪、副作用前｜K3 **kvSet×2 后、`appendEvent(CLOSE)` 前**（生产窗口仅 µs：ticket-report.ts:400→transition.ts:302→events.ts:46，`kill -9` 打不中 ⇒ **测试钩子注入**）｜K4 CLOSE 已落、closeRoom 前（钩子）｜K5 closeRoom 中 | 重启一致性；K1–K4 为回收专用测试钩子，不进生产 crash-points 表（除非过审） |

### 7.3 指标与判定

| 指标 | 读法 | 阈值 |
|---|---|---|
| M1 loop-lag | `[loop-lag] stall` 行＋healthz `loop.lagMs`（50ms 采样器逐窗取 max） | A 臂目标注入下 0 新增、max ≤500ms；Ctrl I1「须咬合」（M1 新增、max≈N），否则本轮无结论 |
| M2 回收正确性 | events 表：CLOSE 每单恰 1 条；`verifyEventsChain` ok；seq 无洞；泳道释放/wkey 吊销恰 1 次 | 全部成立 |
| M3 重启一致 | K1–K5 后：启动成功、token=prev+1、`quick_check`=ok、被杀单 ≤3 拍内 CLOSE、无重复 CLOSE | 5/5 |
| M4 报告等价 | A/B 报告 vs Ctrl 逐字段等价，**排除 `at`/`seq`/`counters`**（`counters`＝进程级累计快照，ticket-report.ts:366 `{...deps.counters}`，A 跨拍计算必然不同 ⇒ 测试内钉死 counters 源，或排除并单列断言「仅单调不减」）；`missing`/`undeterminable`/`badRows` 序列一致 | 全等 |
| M5 后移 | CLOSE 相对交付的延后拍数；`recycle.closeReports.{generated,failed,dropped}` | p95 ≤2（暖缓存）；I1 下 ≤T 且 `failed`/errors 如实落账；I5 下 `dropped` 恰＋1、环内无迟到报告 |
| M6 围栏/guardian | `fence.{lateMs,workerRenewCount}`；guardian 重启行 | A：`lateMs=0`；guardian 重启＝**如实格、非区分**（生产口径 190–200s，P1 §3(e)），I1@90s 内全臂应为 0 |

- 判定：A 臂「须绿」格（M1/M2/M3/M4/M5＋M6 的 `lateMs=0`）全绿才可立实现单；「如实」格读数必须落盘；「被修到能跑」不算过。
- 变异：把 A 的 worker 读改回主线程 ⇒ I1 下 A 转红；去掉 A 的超时 T ⇒ I1@∞ 用例挂起转红；去掉 A 的陈旧结果校验 ⇒ I5 下出现迟到双报转红；去掉 B 的等价 golden ⇒ M4 转红。
- 产出：`evidence/` 原始日志＋本文件追加「spike 结果」节（不改既有节）。

## 8. 零代码待核清单（下一班哨班，仓库内命令，不带宿主路径）

1. 取 5 条 `[loop-lag] stall` 原始行：看 `主线程最后活动位置=phase.recycle@<ISO>（其后空档≈…ms）`——`@` 后即卡段起点，`at`−起点≈lagMs ⇒ 定 §1 待核项；
   并确认 5 条的**后一戳**都是 `account`（即卡段确在回收段内）。
2. 取同一时间窗的 tick 报告 `recycle.closeReports`（run.ts:108；零 CLOSE 拍字段缺席）与 kv `records.close-report.<company>.head` 的 seq：每次停顿对应一次 `generated≥1`／head seq ＋1（＝F3）。
   **不依赖日志行**——`[records] CLOSE 完备性` 行生产未接线（见 §6.0），E 补接后才可取；补接后该行与解卡时刻的间隔应 ≈0ms。
3. 读 `records.close-report.<company>.head` 的 seq 与同窗 tick 报告 `recycle.closeReports`（generated/failed）——每次停顿对应一次 `generated≥1`。
4. 生产 `records` 表行数（只读连接 `SELECT count(*)`）：代入 I3 曲线估段耗时基线。
5. 任一条不成立 ⇒ §4 判定作废（即 F1–F3 某条被证伪），回到 §3 清单重排（候选：R9 `appendEvent(CLOSE)` 提交被卡、R10 的同步部分、`:269` await 期间异源回调、R2 在事件量极大单上的退化）。

## 9. 修订记录（rev.1，2026-12-09；依据 `…2026-12-09.review.md` §8 必改清单，逐条映射）

| review 必改 | 落点 |
|---|---|
| 1 R9 改写：`emit('CLOSE')`＝回收段内同步写事务；静态账 ≥28 语句＋≥3 写事务 | §3 R9 行与静态账；§4 判定／写放大；§6.1 标题与收益；§6.4 D |
| 2 删「CLOSE 落账在 account 相位」；窗口改述 µs；K3 改钩子注入并补「CLOSE 已落、closeRoom 前」 | §5 重启一致性行；§7.2 K1–K5 行 |
| 3 E-②／§8.2 明写补接 `log`（state-diff.ts:432）；耗时行置于 CLOSE 后；§8.2 改用 tick 报告＋kv head seq | §6.0 生产缺口段＋内容②③＋验收读数；§8.2 |
| 4 R2 补全（:127 第二次无 limit 读、getJob×PATROL、:227／:191 分支读） | §3 R2 行 |
| 5 §2 措辞：「CLOSE 或 HOLD」；「回收段或其 await 期间的其他回调」（两处 await）；统计论证降为旁证并修正前提 | §2 第 1–3 条 |
| 6 「逐字吻合」→ 1/5 吻合、4/5 待核；LOCAL-1174 为 done 非 CLOSE；补 F1–F4 可证伪判据 | §1 邻近 CLOSE 行与待核段；§4 末 |
| 7 A 补陈旧结果防护（仍在 Q ∧ attempt 未变 ∧ 闸仍 allow；迟到结果丢弃并计数、不写环） | §6.1 第 2 条；§7.2 I5；§7.3 M5／变异 |

另按 review §6 建议：M4 排除／钉死 `counters`、M6 guardian 重启改「如实、非区分」、I3「证实」改「检验」（§7.2／§7.3）。
未动：章节号、§1 读数、R1/R3–R8/R10 行号、方案 A/B/C 方向与「不做什么」。review §9 无法核项原样保留为待核。
