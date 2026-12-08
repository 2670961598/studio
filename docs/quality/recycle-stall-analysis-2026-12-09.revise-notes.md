# 修订说明：recycle-stall-analysis-2026-12-09.md rev.1（2026-12-09）

> 角色：LEAD builder（修稿）。只改分析稿本文＋新增本说明；未动代码/契约/生产数据，未 commit/push/部署。
> 依据：`recycle-stall-analysis-2026-12-09.review.md`（有条件通过，§8 七项必改）。逐条映射见正文 §9。

## 1. 改稿前对源码的复核（仓内只读；结论与 review 一致）

| review 断言 | 复核点 | 结果 |
|---|---|---|
| R9 同步落库 | `engine/work/transition.ts:108` → `runtime/events.ts:23/:46` → `packages/store/src/ledger/events.ts:111–169` | ✓ `appendEvent` 发出当场同步写 |
| 报告日志未接线 | `engine/tick/state-diff.ts:432–446` 无 `log` 字段；`records/ticket-report.ts:471` 可选、`:482 args.log?.()` | ✓ 生产不输出 |
| R2 少计 | `engine/acceptance/index.ts:127/:133/:191/:227/:244` | ✓ 两次无 limit `queryEvents`＋分支读 |
| 两处 await／HOLD | `transition.ts:269`、`:313`；`:274–286` HOLD `continue` | ✓ |
| tick 报告计数器 | `engine/tick/run.ts:108` `closeReports`；`run.ts:28` TICK_SEQ 写 | ✓ |
| `counters` 进程级快照 | `ticket-report.ts:137/:221/:366` | ✓ |

## 2. 「补接 log 最小改法」的依据

- 可选 `log?: (line: string) => void` 字段样式：`assembly/records/anchor-grant.ts:156`、`serve-face.ts:53/:63/:138` 现成。
- daemon 日志源：`assembly/serve/runtime.ts:170 const log = outbound.guardLog(rawLog)`；`records` 注入点 `:335`。
- `state-diff.ts` 现无任何 log 依赖 ⇒ 新增一个可选字段即可，不动契约/schema。

## 3. 未核（沿用 review §9，正文原样保留为待核）

- 生产 5 条 stall 原始行、CLOSE 时戳、records 行数、R6 实际查询计划（未跑 EXPLAIN）。
- `platform.issues.get`／`rooms.onClosed` 的同步部分；`gateway.revoke` 是否纯内存。
- A 的 `dropped` 计数是否触 tick 报告 golden——留 spike 判定。

## 4. 纪律自检

- 正文 208 行（<400）；§9 修订记录 14 行（<30）；全文无任务书所列四类测试逃逸字样（大小写不敏感检索为空）；仅改 `docs/quality/` 下两个文件。
- 措辞已降级：「不矛盾」替代「证实/逐字吻合」；§4 末补 F1–F4 可证伪判据。
