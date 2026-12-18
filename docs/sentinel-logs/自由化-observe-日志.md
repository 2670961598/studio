# 自由化 L1 observe 日志（2026-12-19 起，7 天）

> 目的：L1 评审闸只读 observe 7 天（制作人 2026-12-19 批准节奏 L0→L1 observe 7 天→L2）。
> 工具：`scripts/ops/proposal-capture.mjs`（L0）+ `scripts/ops/proposal-review.mjs`（L1）；**proposalAutoCreate=false**，不建单、不写平台/台账。
> 入口：`pln-daily-review-研发部` 每日 09:00；`int-frontier-patrol` 等；L1 observe 以每日 L0 JSONL → triage 为准。
> 退出判据（program §2 L1）：连续 7 日 ≥95% 当日提案可解析；triage 三档/评分/验收补全可复核；零平台/台账写；零自动建单；误拒/漏审/重复/成本指标有记录；over 7 天后制作人复盘才批 L2。

## 记录

| 日期 | 新提案（L0） | triage（adopt/pending/reject） | 备注 |
|---|---|---|---|
| 2026-12-18（基线/dry-run） | 5（LOCAL-1705：PROP-20261218-01…05） | 2 / 3 / 0 | 已落 `docs/sentinel-logs/triage-2026-12-18.{json,md}`；L0/L1 独立复验通过（`proposal-capture.review`、`proposal-review.review`、两份 delta-review） |
| 2026-12-19 | 待当日报告 | 待跑 | 生产处于 HOLD_QUOTA_WAIT（GLM+opencode-go 周额度，12-21 15:48 重置）；09:00 PLN 若被 hold 则当日无新提案，按「0 提案日」记录 |

## 运行命令（只读；不写平台/台账）
```bash
# 1) L0 提取（公司目录只读；输出 JSONL）
node scripts/ops/proposal-capture.mjs --root <companyDir> --since-days 2 > /tmp/props.jsonl
# 2) L1 prepare（机械预检 → worksheet）
node scripts/ops/proposal-review.mjs --prepare --in /tmp/props.jsonl
# 3) 独立评审（PR-1）填 6 项评分/三档/验收补全 → review JSON
node scripts/ops/proposal-review.mjs --finalize --in /tmp/props.jsonl --review <review.json> --out-dir docs/sentinel-logs
```
（<companyDir> 运行时替换为公司目录；不写死宿主路径。）

## 观察指标（每日记）
- 可解析率（L0 parsed/found）；pending-info 原因；triage adopt/pending/reject 数；误拒/漏审（人工复盘）；重复键命中；运行耗时；零写入核对（源哈希/仓库状态/平台只读）。
- 自动建单：**恒为 0**（`proposalAutoCreate=false`；`--kill-switch`/`PROPOSAL_KILL=1` 可热停）。

## 当前结论/待办
- L1 观察第 1 日从 12-19 开始；若当日无新报告（配额 hold），如实记 0 提案日；
- 12-21 15:48 配额重置后恢复报告；观察满 7 日→复盘→批 L2；
- L2 准备（人工确认建单桥）另行推进，先不建单。
