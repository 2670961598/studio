# 提案：writer-lease.ts 纳入 margin-watch 观察名单（task-185 P2 附带；只建议不改规则）

> 状态：**建议稿**（待制作人批；本单不改 `scripts/guards/margin-rules.mjs` 一字）。
> 依据：docs/91 §2（撞阈一律拆件）/ §4（margin-watch 零写能力观测面）；docs/20-§十五.三（600 行阈）；
> docs/quality/writer-fencing.md §1（`<db>.writer.lock` 协议与镜像）。

## 1. 问题

- `packages/store/src/writer-lease.ts` 实测 **600/600 行、余量 0**，但**不在** `margin-rules.mjs` 的 `watchFiles`
  名单里 → `bun run margin:watch` 对它零报告：零余量在观测面上是**不可见**的。
- 该件是写者围栏热区（4 天 5 单）：383（PB-5）→ 537（task-163）→ 550（task-174）→ 552（task-175）
  → 560（task-177）→ **600**（task-184：锁文件镜像刷新 `refreshWriterLeaseMirror` + leaseId 认主，+40）。
- 现状只剩硬门：任何加法（哪怕 1 行接线）即 `guard:boundaries` 判红（阈 600，`bun run test` 前置串接）；
  没有软余量（<50）的**提前**告警面。

## 2. 建议（最小变更）

- 位置：`scripts/guards/margin-rules.mjs` → `export const watchFiles = [...]`，在 `'packages/store/src/ledger.ts'`
  之后插入一行 `'packages/store/src/writer-lease.ts',`。
- 性质：纯数据名单；**不动**阈值/基线/边表（仍以 `boundary-rules.mjs` 为唯一冻结源，margin-rules 头注边界）。
- 预期输出：`node scripts/guards/margin-watch.mjs` 多一行 `WARN          600 /  600 余量    0  packages/store/src/writer-lease.ts`
  （与 run.ts / config.ts 同为零余量，现存四件 WARN：run 600、config 600、runtime 599、dsh 584）。
- 影响面：缺省观测面恒 exit 0（`verify:v2` 串的就是它，语义不变）；`--strict` 本就因 run/config/runtime/dsh
  四件 WARN 判红，本条不新增破口。
- 为何走提案流：`margin-rules.mjs` 是守卫规则文件；名单在 `--strict` 下即判红面，视同规则变更（本单只落建议）。

## 3. 同族件现状（不入名单，余量充足）

| 文件 | 行/600 | 余量 |
|---|---|---|
| `packages/store/src/fencing/fence.ts` | 360 | 240 |
| `packages/store/src/fencing/renew-backstop.ts` | 336 | 264 |
| `packages/store/src/fencing/heartbeat.ts` | 271 | 329 |
| `packages/store/src/fencing/ledger-guard.ts` | 203 | 397 |

## 4. 后续（另立实现单，不在本提案内）

按 docs/91 §2「撞阈一律拆件、拆后每件 ≤550、导出面零漂移」：候选切法 `writer-lease/lock-file.ts`
（锁文件协议：排他创建/读判/死锁清理/认主释放/镜像刷新，约在现文件行 150–409）＋ `writer-lease.ts` 留薄
barrel（`openLedgerWriter` 装配 + re-export，既有导入路径零改行）。拆前先过 §十五「先拆再增」。

## 5. 复现

```bash
wc -l packages/store/src/writer-lease.ts            # 600
bun run margin:watch                                 # 当前不含 writer-lease.ts（零报告）
bun run margin:watch --json                          # rows[] 里无该文件
```
