# 独立核证：recycle 相位停顿分析（2026-12-09）——LEAD verifier 复审

> 对象：`docs/quality/recycle-stall-analysis-2026-12-09.md`（下称「原稿」）。只读核证，未改任何源码/生产面。
> 判定：**有条件通过**（归因方向与 R1–R8/R10 清单成立；2 处事实性错误＋1 处可执行性缺口须改后方可作立单依据）。
> 方法：原稿全部 file:line 逐条对源码；5 条停顿的生产行/CLOSE 时戳/records 行数**仓内不可得**，列「无法核」。

## 1. 判定摘要

| 项 | 结论 |
|---|---|
| 戳序与 `point=phase.recycle` 定位 | **成立**（phases.ts:158→:170→:171；run.ts:59；account.ts:47；activity-point.ts:55–78 逐字核对）；但「⇒ 循环体内部」「＝正在 CLOSE」两处措辞过强（必改 5） |
| R1–R8、R10 file:line 与同步 I/O 判定 | **10/10 行号一致**；R2 少计 1 次无 limit 读（必改 4） |
| R9 | **错**：`emit('CLOSE')` 是同步 SQLite 写事务，发生在回收段内，非「内存 push／落账在 account 相位」（必改 1） |
| 「报告 shadow 但物理内联于 CLOSE 前」 | **与 transition.ts:296→:302 时序一致**；实测仅 1/5 可在仓内对上（必改 6） |
| 方案 E/A/B/C/D | 方向可行、冲突原则自洽；E-② 与 §8.2 依赖一条**生产未接线**的日志行（必改 3）；A 缺陈旧结果防护（必改 7） |
| spike | M1「须咬合」、变异设计合格；K3 建立在错误前提上（必改 2）；M4 漏排 `counters`（建议 3） |

## 2. CP1 定位语义

- 戳序核对：`phases.ts:158 markActivity('phase.merge')` → `:170 markActivity('phase.recycle')` → `:171 runRecycleTransitions(workRecycleHost, recycleQ)` → `run.ts:59 markActivity('account')` → `account.ts:47 'account.heartbeat'`。**一致**。
- 回收段内无子戳：全仓 `markActivity(` 33 处，`work/transition.ts`、`records/*`、`rooms/*` 零命中 ⇒ 段内只有首尾两戳。**一致**。
- 空 Q 零 I/O：`transition.ts:265 for (const action of queue)` 空 ⇒ 直接 `return recycled`，与 `account` 戳之间仅微任务 ⇒ 空队列不可能产生 ≥1s 空档。**成立**。
- **措辞过强 ①**：非空 Q ≠ 正在 CLOSE——`transition.ts:274–286` 验收闸 HOLD 即 `continue`，无报告、无 CLOSE。应写「正在处理回收队列（CLOSE 或 HOLD）」。
- **措辞过强 ②**：`point=phase.recycle` 严格含义是「主线程在 [phase.recycle, account) 之间被冻」，其中含两处 `await`（`:269 platform.issues.get`、`:313 closeRoom`）。停在 await 期间若有**别的宏任务回调**（healthz/panel/热载）同步占线程，同样记到 recycle 头上。「⇒ 循环体内部」须改为「⇒ 回收段或其 await 期间的其他回调」。E 的 `phase.recycle.acceptance` 子戳（置于 :269 之后）正是排除此混淆的手段。
- 统计论证：前提「盘级停顿等概率打在任一提交上」不成立——每拍有 2 次写（`run.ts:28` TICK_SEQ ＋ `account.ts:47`），触发 checkpoint 的提交与普通提交暴露面不同，R6/R7 页读未计入。结构性论证（空 Q ⇒ µs 空档）才是承重墙，统计论证降为旁证。

## 3. CP2 R1–R10 逐条核验

| # | 原稿 file:line | 核对 | 结论 |
|---|---|---|---|
| R1 | transition.ts:268 → write-mode.ts:352–366 | 一致；只读态 push 审计＋抛 STALL | ✓ 非因 |
| R2 | transition.ts:273 → acceptance/index.ts:244 | 一致，但**少计**：`scheduledJobTypeOf`（:126–127）先做同一条无 limit `queryEvents({issue})`，每个 PATROL 再 `getJob`；通过分支另有 `deliverersOf`→`listWorkRecords`（:227），非通过分支 `legacyOf`→`getTicketMirror`（:191） | 判定「轻/非因」不变，清单须补 |
| R3 | transition.ts:290–291 → worker-key.ts:142–146 | 一致（`gateway.revoke` 是否纯内存未核） | ✓ |
| R4 | state-diff.ts:428–430（常量 :50） | 一致：`queryEvents({company, issue, limit: CLOSE_REPORT_EVENT_SCAN})` | ✓ |
| R5 | state-diff.ts:441 → work-records.ts:134 | 一致 | ✓ |
| R6 | ticket-report.ts:243 → hist.ts:432–452 | 一致；族数 18（:173–209 逐条数）；每行经 `readRowForMethod` 解码 | ✓ 重 |
| R7 | ticket-report.ts:245 → hist.ts:484–552 | 一致；:518 `parseRecord`、:530 逐行 `db.prepare(...).get(revises.refId)` | ✓ 最重 |
| R8 | ticket-report.ts:397–400 → kv.ts:26 | 一致；`driver.ts:38–39` WAL＋`synchronous=NORMAL` ⇒ 提交本身不 fsync，checkpoint 才 fsync——与原稿「顺带触发自动 checkpoint」相符 | ✓ 敏感点 |
| **R9** | transition.ts:108 | **错**，见下 | ✗ 必改 1 |
| R10 | transition.ts:313 → room-duty.ts:84 | 一致；`await rooms.onClosed({ ticket })` | ✓ 次要 |

**R9 源码**：`runtime/events.ts:23 const ts = rt.now()` → `:46 if (rt.ledger.appendEvent(rec).appended) tickEvents.push(rec)`；
`store/ledger/events.ts:111–169`：`SELECT * FROM events WHERE id=?` → `SELECT hash FROM events_chain ORDER BY seq DESC LIMIT 1` → `SAVEPOINT` → `INSERT events_chain` → `INSERT events` → `RELEASE`。
⇒ CLOSE 在**发出当场**同步落库。每次 CLOSE 写事务＝kvSet×2＋appendEvent(CLOSE)（有 ESCALATE 再加）＝ **≥3**，非 2。

**漏项扫描**：engine 内同步 fs 调用 101 处（conversation/harvest-recon/pricing/cost-close/merge-run/fence/sources）均不在回收路径；`platform.issues.get`（:269）的同步部分未核。报告组装（2–3KB JSON）、archive、company git、mirror-gc 均在各自戳后或为微秒级——**无更重的漏项**。

## 4. CP3 时序推断与可证伪判据

- 时序：`transition.ts:296 host.closeReport(...)` 先于 `:302 await applyWorkTransition(...)`（内含 `:108 host.emit('CLOSE')`）。CLOSE 的 `ts` 取自 `events.ts:23` 发出瞬间 ⇒ 若冻结在报告段，CLOSE.ts ≈ 解卡时刻。**与原稿一致**。
- 但「解卡才 CLOSE」同样会出现在「:269 await 期间的异源回调」情形下 ⇒ 现有观测只到「不矛盾」，不到「证实」。
- **可证伪判据**（任一不成立即推翻 §4）：
  - F1：5 条 `CLOSE.ts − pointAt ≈ lagMs`（而非 ≈0）。≈0 ⇒ 冻结在 appendEvent 或 closeRoom（R9/R10）。
  - F2：5 条 stall 行 `nextPoint === 'account'`。
  - F3：停顿拍的 tick 报告 `recycle.closeReports.generated ≥ 1`（`run.ts:108`）。
  - F4（E 落地后）：耗时行中某一步 ≈ lagMs；若无任一步占 ≥80% ⇒ §4 作废，转查 :269/异源回调。

## 5. CP4 方案审

| 方案 | 审结论 |
|---|---|
| E | 方向正确、确为第一步。**缺口**：`state-diff.ts:432–446` 调 `recordCloseReport({...})` **未传 `log`**，`ticket-report.ts:482 args.log?.(...)` 生产不输出（FIX05 差距分析 :103 自述「现行闭包未注入」）。E-② 与 §8.2 须明写「补接 log」，否则验收读数不可达、§8.2 必空 |
| A | 读面移 worker 不破坏三面：worker 零写（只读连接先例 `backup-worker.ts:148 readOnly:true`）⇒ 单写者/围栏断言点不减；报告不参与判定 ⇒ 收割四要件不动；R2 与报告输入互不重叠（APPROVE/PATROL/jobs/mirror vs records/hist）**可分离**。挂起单重进 recycleQ 与 `work/intent.ts:133/152` `deps.closed.has` 去重相容 |
| A 一致性 | K2 后重启 ⇒ 重算再 CLOSE，环内无重复（优于现状）；现状「kvSet 后被杀」窗口实为 µs（:400→:302→events.ts:46），不是「一个相位」。**不劣化结论成立，前提描述错** |
| B | ①合并 18 查为 1 查后分桶＝行集等价（解码逐行、与过滤无关）；④需新增事务 API ⇒ store 提案流，原稿已登记 |
| C/D | C＝P1 §4.2 一致；D 基数应为 ≥3 写，结论不变 |
| 不做什么 | 8 条自洽；第 4 条与 P1 §3(a) 一致 |

## 6. spike 审

- 合格：I1「Ctrl 须咬合否则无结论」；三处变异（读移回主线程/去 T/去 golden）；K1–K5 覆盖挂起态。
- 缺口 ①：K3「kvSet 后、CLOSE 落账（account 相位）前」——落账不在 account 相位，窗口 µs，须改为测试钩子注入，并新增「CLOSE 已落、closeRoom 前」。
- 缺口 ②：缺「worker 迟到（>T）结果」用例，无法验证迟到结果被丢弃。
- 缺口 ③：M4 只排 `at/seq`；`counters` 为进程级累计快照（ticket-report.ts 头注），A 跨拍计算必然不同，须排除或钉死。
- 缺口 ④：M6「guardian 0 重启」按 P1 §3(e)（生产口径 190–200s）在 I1@90s 内全臂为 0，属非区分格，应标「如实」。

## 7. CP5 抽检 4 处（file:line ↔ 源码摘录）

1. `transition.ts:296` `const outcome = host.closeReport({ ticket: action.ticket, carrier: fresh, attempt })` 先于 `:302 await applyWorkTransition(host, {` ✓
2. `hist.ts:451–452` ``const sql = `SELECT * FROM records WHERE ${where.join(' AND ')} ORDER BY produced_at ASC, record_id ASC` ``；`records-migrations.ts:60–62` 三索引为 `(company,record_area,produced_at)`／`(record_type,produced_at)`／幂等唯一 ⇒ 无 `(company,record_type,*)` ✓（查询计划为推断，未见 EXPLAIN）
3. `events.ts:46` `if (rt.ledger.appendEvent(rec).appended) tickEvents.push(rec)` ✗ 与 R9 矛盾
4. `state-diff.ts:432–446` `recordCloseReport({ records, kv: ledger, ticket, attempt, at: now(), firstDispatchAt, dispatchCount, person, assignee })`——无 `log` 字段 ✗ 与 E-②/§8.2 矛盾

## 8. 必改清单

1. **R9 改写**：`emit('CLOSE')`＝同步写事务（2 读＋SAVEPOINT＋2 INSERT），回收段内；静态账改为「≥28 条语句＋≥3 写事务」。
2. **§5 重启一致性行与 K3**：删「CLOSE 落账在 account 相位」；窗口改述为 µs；K3 改钩子注入并补「CLOSE 后 closeRoom 前」。
3. **E-②／§8.2**：明写补接 `log`（state-diff.ts:432）；耗时行宜置于 CLOSE 之后输出，避免在段内新增同步日志写；§8.2 改用 tick 报告 `recycle.closeReports`＋kv head seq。
4. **R2 补全**：`scheduledJobTypeOf`（:127）第二次无 limit 读、`getJob`×PATROL、:227／:191 分支读。
5. **§2 措辞**：「非空 Q ＝正在 CLOSE」→「CLOSE 或 HOLD」；「⇒ 循环体内部」→「回收段或其 await 期间的其他回调」；统计论证降为旁证。
6. **§4／§1**：「逐字吻合」→「1/5 吻合（LOCAL-1166：00:06:07＋23.98s＝00:06:31）、4/5 待核」；LOCAL-1174 记的是 done 03:13:36（早于卡段起点 03:13:48），非 CLOSE 时戳。
7. **A 补两条**：结果回写前校验「单仍在 recycleQ ∧ attempt 未变 ∧ 闸仍 allow」，否则丢弃；超时后迟到的结果丢弃并计数，不得在 CLOSE 已计 `failed` 后再写环。

## 9. 无法核项

- 生产 5 条 stall 原始行（`at`/`pointAt`/`nextPoint`）、CLOSE 时戳、seq——仓内只有哨班转述（0015:9、0215:10、0415:9/15）。
- 生产 `records` 行数、R6 实际查询计划（未跑 EXPLAIN）。
- `platform.issues.get`（transition.ts:269）是否含同步段；`rooms.onClosed` 内部；`gateway.revoke` 是否纯内存。
- guardian 生产配置（P1 §3(e) 已注明仓外）。
