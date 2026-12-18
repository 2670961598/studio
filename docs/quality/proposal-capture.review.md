# 独立核证报告：L0 自由化提案机读段（task-220）

- 核证对象：commit `fc2e4218`（`scripts/ops/proposal-capture.mjs`、`scripts/ops/proposal-capture.test.mjs`、`docs/quality/proposal-format.md`）
- 核证角色：独立 verifier（只读实跑；仅写本 review 文档；不改代码、不 commit/push/部署）
- 依据：`docs/quality/proposal-to-implementation-program.md` §2 L0/§4/§8/§12；
  `docs/sentinel-logs/提案闭环基线-2026-12-18.md` §五建议单1；现场只读回放。
- 结论：**有条件通过**（1 项必改：program §2 L0 字段口径与本规范/实现的冲突须书面收敛；其余核查项通过）。

## 1. 规范与实现一致性

| 核证点 | 结论 | 证据 |
|---|---|---|
| 冻结 9 字段及键序 | 与 `proposal-format.md:20-30` 一致 | `proposal-capture.mjs:475-485`；测试 `proposal-capture.test.mjs:180` |
| 缺/坏 `acceptance_criteria` 不丢弃→`pending-info` | 一致 | `proposal-format.md:12,26,55`；`proposal-capture.mjs:200-210,315-318` |
| 坏输入留痕（坏块/坏文件/重复） | 一致 | `proposal-format.md:13,56-57`；`proposal-capture.mjs:452-473`；`skipped_details`/stderr 119-120,504 |
| 确定性（排序/键序/无时间戳/cwd） | 一致 | `proposal-format.md:77-78`；`proposal-capture.mjs:449,489,475-485` |
| 只读/幂等/不建单 | 一致（源只读、不触平台/台账/契约/schema/事件词/生产 yaml） | `proposal-format.md:14,75-79,98-100`；`proposal-capture.mjs:458,386-401,491`；commit 仅 3 文件 |
| 去重键公式 | 一致 | `proposal-format.md:73-76`；`program §4:95`；`proposal-capture.mjs:48-55,471-474` |
| **与 program §2 L0 字段冲突** | **存在** | program `:28-30` 要求 `source_role`、`risk_level(low\|medium\|high)`、`priority(P0\|P1\|P2\|P3)`、proposal_id 建议带来源段；本规范 `:20-32` 只冻结 9 字段、无 `source_role`/`risk_level`、`P3→P2`；实现 `:248-254,475-485` 与测试 `:118-122,141-142` 跟随缩减口径。规范 `:6` 自称冲突以 program 为准，但未记录制作人修订/豁免。program `:36` 状态 `parse-error` 亦被替换为跳过留痕。 |

## 2. 实跑证据（只读）

- 单测：`node --test scripts/ops/proposal-capture.test.mjs scripts/ops/proposal-pool.test.mjs`
  → `tests 20 / pass 20 / fail 0 / skipped 0 / todo 0`（capture 10 + pool 10）。
- 门禁：`node scripts/ops/precommit-gate.mjs` → `scan-repo-secrets PASS（newHits=0）`、`v0-doc-check PASS 6/6`、`precommit-gate PASS 2/2`，exit=0。
- `LOCAL-1705` 回放（`--root <companyDir> --report <plan.md> --json`）：
  `found=5, parsed=5, pending=5, skipped=0`；5 条 `PROP-20261218-01…05` 均 `status=pending-info`、`acceptance_criteria=[]`、`reason=missing-acceptance-criteria`；无跳过。
- 确定性：同参数两次运行 stdout（JSONL 5 行）逐字节一致（`cmp` 通过），stderr 一致；`--json` 两次逐字节一致。
- 只读：源 plan 前后 `sha256=f0ce30f8…f3d3ee3`、mtime `1797556513`、size `6070` 均未变；仓库 `git status --short` 前后为空。
- `--out`：写入临时指定路径的内容 = 默认 stdout JSONL（`cmp` 通过），目录内无 `.tmp-*` 残留；`--json --out` 时 stdout 为汇总 JSON、文件仍为 JSONL 且与默认输出一致；源文件哈希/mtime 不变。
- 输出中无宿主绝对路径（JSONL/stderr/JSON 中宿主挂载/用户家目录前缀命中均 0）。

## 3. 测试覆盖真实性

10 例（`proposal-capture.test.mjs:114,137,149,159,168,196,212,236,258,282`），无 `skip/only/todo`，断言均为具体值/结构/字节比较，无空断言。

- 覆盖：合法/缺验收/坏验收（`114`）、历史段头基号+内嵌行验收（`137`）、坏编号/缺标题留痕（`149`）、去重键归一（`159`）、确定性+只读+无宿主路径+字段键序（`168`）、重复/跨报告同 ID（`196`）、坏文件/坏行（`212`）、`--report` 单文件与 `--since-days` 时间窗（`236`）、`--out` 原子写/默认不写/无临时残留（`258`）、用法错误/`--help`/可注入 IO（`282`）。
- 缺口（非本次阻断，建议冻结前补齐）：
  - 规范 `:45` 表格行提取、`:52-54` fenced `json`/HTML 注释/跨行行内验收未测；
  - `missing-proposal-id`（实现 `:267`）、超 2MiB/不可读文件、`--root .AIWS`、`优先级：`标签、`P3→P2`、原子写失败清理分支未覆盖；无非 UTF-8 之外的文件系统错误注入。

## 4. 边界与合规

- 变更范围：commit 仅 3 文件（915 行新增）；未改契约/`packages/contract`/schema/事件词/生产 yaml/平台/台账/`proposal-pool.mjs`。
- 仓内无宿主绝对路径/密钥（目标文件 grep 0；门禁 `newHits=0`）。
- 文件行数：`proposal-capture.mjs` 513、测试 301、规范 101，均 <600。
- 证据真实：commit 说明的 "10+10 tests / gate PASS / 5 条 pending-info" 均经实跑复现，无伪造。

## 5. 抽 3 处实现与规范对照

1. 字段序列化：`proposal-format.md:20-30` ↔ `proposal-capture.mjs:475-485`：9 键顺序一致；`source_report` 为相对 POSIX 路径（`:42,447,482`）。
2. 去重幂等：`proposal-format.md:73-76` ↔ `proposal-capture.mjs:48-55,471-474`：sha256(NFKC 小写去空白标点)，同键先 `duplicate`、同 ID 再 `duplicate-proposal-id`，只留首条。
3. 坏验收留痕：`proposal-format.md:12,26,55` ↔ `proposal-capture.mjs:200-210,315-318,486`：候选全缺/非法→`acceptance_criteria:[]`、`status=pending-info`、`pending_details.reason` 记录，不丢弃、不伪造。

## 6. 必改 / 建议

**必改（MUST-FIX，冻结前）**
- MF-1：收敛 program §2 L0 与本规范/实现的字段口径冲突：二选一并留痕——
  (a) 规范+实现+测试补 `source_role`、`risk_level`、保留 `priority` P0–P3（避免把 P3 静默并入 P2）；
  (b) 或按批示流在 program/规范记录制作人批准的 L0 v1 缩减豁免，并显式给出下游 L1–L4 所需 `risk_level`、P2-low 判定与 `parse-error` 映射方式。不得以规范单方声明“以 program 为准”而实际保留冲突字段集。

**建议（非阻断）**
- 补齐 §3 列出的规范内分支测试（表格行、另 3 种验收形态、missing-proposal-id、P3/优先级标签、`.AIWS` 根、原子写失败清理）。
- 建议对 `--report` 指向公司目录外路径时的 `source_report` 相对路径行为加保护或明确禁止，确保永不泄漏宿主绝对路径。

## 7. 无法核项

- program §2 L0 出口“连续 7 日 ≥95% 可解析”：本次仅单日（12-18）回放，时间跨度不足以核证。
- L1–L4 开关/建单/自动实现：本 commit 仅 L0 只读脚本，下游未启用，未核。
- “平台/台账零写入”仅以源文件哈希/mtime、仓库状态与代码路径只读核证；未做全系统审计或故障注入式原子写/崩溃验证。
- 历史抽样 `LOCAL-1648`/`LOCAL-1591`（规范 `:92`）未在本次时间盒内重跑，仅以测试夹具覆盖同类形态。

## 8. 结论

除 program §2 L0 字段口径冲突（MF-1）外，L0 只读提取/校验的冻结字段序列化、缺验收→`pending-info` 不丢弃、坏输入留痕、确定性、只读、幂等与去重、原子写边界均经实跑核证通过；测试 10 例真实覆盖任务清单全部类别，门禁 exit=0。**判：有条件通过**，MF-1 书面收敛后即可视为 L0 只读实现通过。
