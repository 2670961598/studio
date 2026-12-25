# L3 风险权威对齐独立复验（verifier）

> 复验对象：`HEAD` = `4886f498`（L3 风险权威对齐 L1 评审）。角色：独立 verifier（非实现者；只读代码/测试/文档 + 跑测试 + 只写本文件；未改代码/生产/台账，未 commit/push/部署）。
> 时间盒：10 分钟；工作树仅新增本文件。依据：`docs/quality/proposal-import-l3.md` §0/§1.2/§3.1/§3.3、`proposal-import-l3-runbook.md`、`proposal-review.md` §2.2。

## 0. 判定

**verdict: 通过**（must-fix：无）。安全边界、12-25 实际数据、dry-run 幂等/日帽、回归门禁全部通过。
具备「部署 HEAD 后复制 12-25 triage/L0 触发首个自动建单」的条件；**但必须先前置部署 HEAD，再复制文件**（见 §4 残留风险 R1）。

## 1. 安全边界逐项证据

| 检查项 | 证据 | 结果 |
|---|---|---|
| L0 `high` + triage `low` | `l3-auto.ts:321`、`proposal-auto.mjs:160` 均先判 `risk-source-high`；inline 用真实 02 item 换 L0 `high` → `{eligible:false,reason:'risk-source-high'}`；dry-run 测试行 3 同断言 | PASS |
| L0 `medium` + triage `low` 须佐证 | `l3-auto.ts:323-327`、`mjs:162-166`：非空 `rationale` 或非空对象 `scores`，否则 `risk-override-unsubstantiated`；测试 rationale-only 放行、无 rationale/scores 拒绝；inline 实测 scores-only 放行、空 scores 拒绝 | PASS |
| triage 非 `low` | `l3-auto.ts:305-306`、`mjs:147-148` 先拒 `risk-missing`/`risk-not-low`（medium 两种 L0 均测）；high 走同一 `!== low` 分支 | PASS |
| `risk_keyword_flags` 非空 | `l3-auto.ts:312`、`mjs:154` 在风险/L0 检查前 `mechanical-risk-keyword`；测试 flags=['凭据'] + L0 medium skip | PASS |
| P0/P1/P3/feature/domain/kind/验收/mechanical/索引/日帽/CAP | 仅改 7 文件（2 源码+2 测试+3 文档）；白名单/域/kind/验收/mechanical/索引/计帽代码未改；`git diff HEAD~1 HEAD --name-only` 无 L0/历史 triage/生产/契约/事件词/表 | PASS |
| L3 与 dry-run 一致 | 两处新增分支、判定顺序、原因字符串逐项对照一致；12-25 实跑结果与 L3 纯函数判定一致（02/03 eligible，01 not-p2） | PASS |

## 2. 12-25 实际数据（生产只读重采 + 仓内 triage 回放）

- 生产只读重采 12-25 plan 得 L0 3 条：01=P1/medium/pending-info，02=P2/medium/pending-info，03=P2/medium/pending-info；`background`/`expected` 均非空（无 12-24 旧副本空字段问题）。
- 仓内 `triage-2026-12-25.json`：01 P1/medium；02/03 P2/low、`risk_level_source=review`、`status=collected`、均带非空 rationale 与 6 项 scores。严格解析（`parseStrictTriageForAuto`/`parseStrictL0ForAuto`）3/3 通过；02/03 均 `eligible:true`（domain=readonly-ops/docs），01 `not-p2`。
- dry-run canary cap=1（真实 12-25 triage+L0）：`wouldCreate=[PROP-20261225-02]`；`skipped` 01=`not-p2`、03=`auto-daily-cap`；`on` 模式 02/03 均 wouldCreate。无 L0 high、P0/P1、flags 绕过。
- 生产现状：配置 `proposalAutoCreate=canary`、`proposalSourceHold=true`、`proposalAutoImplement=canary`；`reports/proposals` 仅有 12-18..12-24，**无 12-25 triage/L0 副本**；KV 无任何 12-25 键、无 12-25 索引，仅 `proposal.auto.run.2026-12-24=blocked`；无 12-25 L2 请求文件/审批命中。当前不会自行触发 12-25 自动建单。

## 3. 测试与回归（独立执行）

| 命令 | exit | 结果 |
|---|---|---|
| `vitest` 定向 `proposal-import-auto.test.ts` + `proposal-import-auto-wiring.test.ts` | 0 | 2 files / **35 passed**（14+21；含默认关零副作用与 L3/S/A/L2 接线回归） |
| `vitest` `proposal-implement-l4.test.ts` + `proposal-import-auto.test.ts` | 0 | 2 files / **29 passed**（15+14；L4/A/L2 回归） |
| `node --test` proposal-auto/review-risk/review/review-domain/review-kind/capture | 0 | **61 passed**（含 dry-run 风险/帽、L1 risk override、collected 语义） |
| `tsc --noEmit` / `tsc --noEmit -p tsconfig.v2.json` | 0 / 0 | 双门禁 PASS |
| `node scripts/guards/boundaries.mjs` | 0 | PASS 1513 文件 / 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（v0 文档 6/6） |
| `node scripts/scan-repo-secrets.mjs` | 0 | 通过，无新增命中 |

- **真实覆盖**：L0 medium+low 有/无佐证、L0 high、triage medium、flags、dry-run、canary cap1 均有断言；测试无 skip/only/todo。
- **非阻断测试缺口**：scores-only 放行、dry-run `risk-override-unsubstantiated`、triage high 仅由代码路径/本轮 inline 实测覆盖，提交用例未显式断言；建议后续补 3 个边界用例（不影响本次通过）。

## 4. 部署条件与残留风险

- **R1（关键顺序）**：生产部署树仍为 `dcda6865`（早于 ff41c46e/4886f498），**尚未含本次修复与 L1 风险覆盖**。必须先部署 HEAD（当前 canary on；在途=0、无重型测试并发、`--health-timeout-ms 600000`，按既有部署/回滚流程），**再**复制 12-25 triage/L0。若先复制，旧 L3 会把 02/03 判 `risk-not-low` 并写 `proposal.auto.run.2026-12-25=done`，部署后当日不再自动重试，需制作人授权手动复位 run 键。
- **R2（复制与触发）**：部署后把 `triage-2026-12-25.json` 与**用当前 capture 重新生成的** `l0-2026-12-25.jsonl` 复制到 `<companyDir>/reports/proposals` 并先 dry-run 复核（应仍为 wouldCreate=02/cap1）。trigger=posts、runAfter=09:00 已过；文件需 settle 60s（首次扫描记 firstSeen，约 1-2 拍后处理），grace 60min。首个自动建单应为 02（readonly-ops/ops/P2/low，actor=daemon:auto-l3，初始态新单）；03 因 canary cap1 跳过（`auto-daily-cap`），当日 run=done 后不跨日重试，属预期，交 L2/人工。S 开启会 hold 新单，A 放行仍需 Lead 手动 HMAC release，不自动派发/审批/合并/部署/验收。
- **R3（佐证强度）**：L0 medium→low 的佐证检查只要求 triage 非空 rationale 或 scores；L1 对所有 adopt 本就强制非空 rationale，未强制「风险下调」专项理由（12-25 02/03 的 rationale/scores 已具名且明确低风险依据）。属既有设计口径，非本次缺陷。
- **R4（信任边界）**：L3 信任 L1 产出的 triage 文件，不验 `risk_level_source` 签名/来源；生产写入面权限受控，属既有信任模型。
- **R5（基线）**：12-24 旧 L0 副本导致的 `proposal.auto.run.2026-12-24=blocked` 保留不重试；不影响 12-25。已确认未改历史 triage/L0/生产 yaml/契约/事件词/表。
