# L3 实现 6 必改增量复验（impl-delta-review）

> 角色：独立 verifier（非实现者；只读代码/测试/文档 + 跑测试 + 只写本文件；未改代码/生产/台账，未 commit/push）。
> 对象：commit `d3fce15f`（修复 `docs/quality/proposal-import-l3.impl-review.md` M1-M6），对照 `docs/quality/proposal-import-l3.md` v3 §4.2/§6/§7.1/AC-15..23。
> 时间盒：20 分钟；工作树仅有本文件新增。

## 0. 判定

**verdict: 通过。** 6 项必改全部关闭，未发现回归或新阻断；定向 61 例 + ops 6 例 + 双类型门禁 + 边界/文档/密钥闸全绿。仅留 1 条非阻断口径备注（monitor `duplicates` 加总未去重）。

## 1. 必改项逐项关闭证据

### M1 验收块注入/人工块伪造 —— 已关闭
- 修复：`l3-auto.ts:342-349` 新增 `neutralizeEmbedded`（`<`→`&lt;`、`>`→`&gt;`、反引号→`&#96;`、`人工确认` 插入 U+200B），应用于 `l0.background`/`l0.expected`/`triage.rationale`/`reviewer`/评分 reason；`acceptanceMarker` 与验收 JSON 块对 `<`/`>` 做 `\u003c/\u003e` 转义；`l3-auto.ts:394-404`。
- 独立复现（impl-review M1 原命令，node 直跑 .ts）：`parseAcceptanceCriteria(desc)` 输出 `{"ok":true,"criteria":{"criteria":[{"id":"A1",...}]}}`，原 `EVIL` 不再出现。
- 扩展验证（背景/期望/rationale 同时含假 `<!-- acceptance: ... -->`、```acceptance 围栏、`## 人工确认`、正常 `<script>`/`&`/`&amp;`/反引号）：输出 `parsed ids [ 'A1' ]`、`marker count 1`、`manual headings 0`、`fences acceptance false`；正常背景/期望仍可读（仅 `<`/`>`/反引号转义及“人工确认”加零宽符），`evaluateDispatchAcceptance` 返回 `{"allow":true,"kind":"ok"}`。

### M2 pending 重试上限/retry-exhausted/ALERT/不卡后续 —— 已关闭
- 修复：`l3-trigger.ts:322-357` pending 恢复失败走 `updateAttempt(pid, pending.auto_day, reason)`，达 `PROPOSAL_AUTO_MAX_ATTEMPTS=3` 时告警 `retry-exhausted`、写入 `skipped:[{reason:'retry-exhausted'}]`、清 pending 并继续本拍其余项；未达上限仍 `failed` 保留 pending；attempt 计数落 `proposal.auto.attempt.<pid>`。
- 独立复现（5 拍同一幽灵 pending）：`i=0 failed attempts=1 pending=true`；`i=1 failed attempts=2 pending=true`；`i=2 done attempts=3 pending=false`；`i=3/4 noop done`。
- 新增用例 `proposal-import-auto-wiring.test.ts` M2：首拍 attempts=1 → 新建 face（重启）后 attempts=2 → 第 3 拍 `{kind:'done',created:1,skipped:1}`、pending 已清、日志/结果含 `retry-exhausted` 与 `skipped`、次项建成、run=done、再拍 noop；持久化计数验证通过。

### M3 索引部分失败幂等补齐/两键齐备才清 pending/不超帽 —— 已关闭
- 修复：`l3-recovery.ts:108-175` 分别判断 `seenMissing`/`idMissing`，缺哪键补哪键且已有键不覆盖（补写值优先复用已有键值）；写后二次读取校验 `seen`+`id` 均非空才置 `index_written=true`、写 PATROL、清 pending；任一写失败保留 pending 下拍继续。
- 独立复现（canary=1、首项 id 键写失败、两项候选）：`t1 failed index-write-failed issues 1`，仅见 `proposal.seen.*` + pending；放开后 `t2 done created undefined issues 1`，两键齐备、pending 清、未重复建单、第二项受帽未建。
- 新增 2 用例分别覆盖缺 id 键与缺 seen 键：既有键逐字不变、幂等补写、`skipped` 含 `auto-daily-cap`、`issues.length=1`；通过。

### M4 双类型门禁与 6 处修复 —— 已关闭
- 独立执行：`./node_modules/.bin/tsc --noEmit` → exit 0；`./node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` → exit 0。
- 抽查 6 处：`proposal-auto-fixture.ts:142` `type: input.type ?? 'task'`；`proposal-import-auto-wiring.test.ts:166` 断言改为 `toMatchObject({kind:'blocked',reason})`，保留 kind+reason 语义；`proposal-import-auto.test.ts` 删除未用 `PROPOSAL_KILL_KV_KEY`、`osHomePrefix()` 改返回 `string[]` 且调用处遍历；`proposal-import.test.ts:151` `type` 默认、`:167` keys 显式 `readonly ProposalApprovalKey[]`+role 收敛（测试传入 role 仅 lead/producer）。
- 无删测/跳过/滥用：`git diff HEAD~1 HEAD` 中无新增 `any`、`skip/only/todo`；测试净增（auto 12、auto-wiring 21）。

### M5 dry-run 重算日帽/--seen 读取/只读 —— 已关闭
- 修复：`proposal-auto.mjs:173-215` 按 `--mode` 取 cap（canary=1/on=3），从 `loadSeen` 汇总 `auto_day=date`/`created_day=today` 的已建与 pending 计帽；超帽项 `skipped.reason='auto-daily-cap'`；`--seen` 支持索引/pending/数组/对象输入；全脚本仅 `readFileSync`，无写操作。
- 测试：`node --test scripts/ops/proposal-auto.test.mjs` **6 passed**，含 canary 2 候选仅 1 个 wouldCreate + 第 2 项 `auto-daily-cap`、on 放行 2 项、pending 占满 cap 后 canary 全 skip、`--seen` 命中 `already-indexed`、无宿主路径/只读 CLI exit 0。

### M6 monitor 指标真实/互斥/分类 —— 已关闭
- 修复：`proposal-auto-monitor.mjs` `duplicates` = 索引 `issue_id`/`dedupe_key` 分组对账重复对 + 结果 `skipped` 中 `already-created`/`already-indexed`/`duplicate-in-batch` 计数；`blocked` 用 `if/else if` 与 `failed` 互斥；`retryExhausted` 计 `retry-exhausted` skip，`indexWriteFailures`/`patrolWriteFailures` 按告警码单列。
- 测试断言：索引 2 条同 `issue_id` + 2 条重复 skip → `duplicates=3`、`blocked=1`、`failed=1`、`retryExhausted=1`、`indexWriteFailures=1`；仅 blocked 场景 `failed=0`；通过。
- 非阻断备注：`duplicates` 将索引对账与结果 skip 计数相加，同一事件可能两处命中而偏高（硬门槛为 0，信号非零目的达成，不影响关闭）。

## 2. 回归与门禁（独立执行）

| 命令 | exit | 结果 |
|---|---|---|
| `./node_modules/.bin/vitest run --config vitest.v2.config.ts apps/daemon/test/v2/control/proposal-import-auto.test.ts apps/daemon/test/v2/control/proposal-import-auto-wiring.test.ts apps/daemon/test/v2/control/proposal-import.test.ts apps/daemon/test/v2/control/proposal-import-wiring.test.ts` | 0 | 4 files / **61 passed**（12+21+21+7） |
| `./node_modules/.bin/vitest run --config vitest.v2.config.ts apps/daemon/test/v2/control/proposal-import-auto-wiring.test.ts apps/daemon/test/v2/control/proposal-import-wiring.test.ts apps/daemon/test/v2/control/reload-anchor-wiring.test.ts` | 0 | 3 files / **38 passed**（含 L2 配置/密钥/组合根 7 例回归） |
| `node --test scripts/ops/proposal-auto.test.mjs` | 0 | **6 passed** |
| `./node_modules/.bin/tsc --noEmit` / `./node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | 0 / 0 | 双门禁通过 |
| `node scripts/guards/boundaries.mjs` | 0 | PASS 1502 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（secrets newHits=0、v0-doc-check 6/6） |
| 定向默认关/L2 回归 | 0 | `proposal-import.test.ts` 21 例含缺省全关枚举/默认关零副作用；`proposal-import-wiring.test.ts` 默认关不读文件不打日志/不开闸；本次未改 L2 源文件 |

- 原全量 v2 既有失败复证（均未在本次改动 10 文件内）：`backup-worker.test.ts` **5 passed**、`chain-full-verifier.test.ts` **5 passed**；`seatbelt-company-roots.test.ts` **2 failed / 21 passed**，失败为测试在仓父目录 `mkdtemp` 遭 EPERM（本机沙箱环境限制），与 L3 改动无关。

## 3. 未跑 / 原因

- 未跑完整 `verify:v2` 链：本机无 `bun`（`command -v bun` 无输出）；已用 node 等价独立跑齐 `tsc` 双门禁、定向/ops 测试、boundaries、precommit-gate。
- 未跑全量 v2 全部分片：时间盒内仅复证已知 3 个失败套件（上表）；改动文件仅限 `git diff --name-only` 所列 10 个，未触及这些套件。
- 未触生产/台账/平台：只读代码与本地 fake/tmp 测试；脚本只读属性已由源码检查与 ops 测试确认。
