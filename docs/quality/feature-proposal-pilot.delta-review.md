# feature 试点方案 v2 增量复验（delta-review）

> 角色：独立 verifier（非作者；只读文档/代码/台账，仅写本文件；未改代码/生产/配置，未 commit/push）；时间盒 12 分钟。
> 对象：`docs/quality/feature-proposal-pilot.md`（v2，249 行）；对照：`feature-proposal-pilot.review.md`、`proposal-review.md`、`proposal-import-l4.md`、`proposal-to-implementation-program.md`、`自由化-路线图-2026-12-24.md`，及 `apps/daemon/src/control/proposal-import/{validation,consumer,l3-auto,l4-policy}.ts`、`scripts/ops/proposal-auto.mjs`。
> 方法：只读核对文档口径与代码事实；未运行实现/生产写入。

## 0. 判定

**verdict：通过。** B1–B4 均已按评审要求关闭，未发现新阻断。本方案仍为待制作人拍板的零代码设计稿。

## 1. 逐项核验

### B1（六步口径冲突）— 关闭
- 证据：§0.3/§1.2/§3.2.4-6/§8 统一为「L2 人工立项确认（不建单/不产 `新单`）→ 六步提案流 + 独立 spike → 制作人过审 → 实现单 → 既有 DISPATCH」；明确不申请轻量豁免流（L5、L236）；误建 `新单`/跳六步列为事故停止线（§6.2）。
- 现状准确：常驻自动 DISPATCH 机制存在，但方案不在过审前建任何 feature `新单`，过审后建单走既有自动派发（§1.2 说明、§3.2.6），与 `consumer.ts`（`type=task/新单/level=0`）及 `proposal-import-l4.md` §1.1 一致；不新建 hold 闸、不改代码已写明。

### B2（L2 字段/过滤/帽现状）— 关闭
- 证据：§3.2.2 明确 `validation.ts` `TriageItem`/`parseTriageItem` 无 `proposal_kind`/`backlog_id`、`buildDescription` 不写二者、`consumer.ts` 不按 kind 过滤。
- 代码核对一致：`validation.ts` 的 `TriageItem` 仅含 `domain` 等既有字段；`buildDescription` 输出 `## 提案`（proposal_id/dedupe_key/source_report/priority/risk_level/triage）+ 验收块 + 评审摘要 + `## 人工确认`；`consumer.ts` 固定建 `type=task/新单/level=0`，日帽仅 P0/P1（`countDailyPriority`、`p0Cap/p1Cap`）。
- 帽与面：§3.2.3 将 feature ≤1/日、≤3/周写为人工约束、无代码执行；§3.2.4 要求票据面显式携带或按 kind 过滤须另立实现单并经制作人书面批；未假定已有。

### B3（排期/门槛）— 关闭
- 证据：§0.4/§1.3/§3.4/§5/§7.1/§8 统一为「feature 试点在 L4 on 后、2027-03 起（待批）」，与路线图 L23 一致；无 2027-01/02/04 残留（唯一出现于 §9 修订记录对旧值的说明）。
- 门槛：阶段 B 统一为「L4 on 稳定 ≥2 周（连续 ≥14 自然日）」且写明 L4 canary 通过只是 L4 on 前置（§3.4.2、§5）；提前并行须单列制作人书面拍板项（§5、§7.1、§8）。

### B4（domain/backlog_id 口径）— 关闭
- 证据：§2.3/§3.1/§4.2 写明 `domain` 为 ops 冻结枚举、无 feature 专用域、仅分类记录不作授权/白名单依据；无匹配域判 `pending-info`/人工、不虚填、改枚举须另立契约变更。与 `proposal-review.md` §2.3 一致。
- `backlog_id`：§2.2/§2.3/§3.1 明确其为提案正文与 Lead 映射记录、非 L0/L1 schema 字段、L1 不校验，存在/`status=open`/未重复建单由人工/映射核验，机器校验另立小变更；未假装脚本强制（§3.1.2 人工/映射核验）。

## 2. 回归核对

- feature 不进 L3/L4：§3.3/§8 与 `l3-auto.ts:298-300`、`l4-policy.ts:167-169`、`proposal-auto.mjs:140-142`（`proposal-kind-feature`/`proposal-kind-unrecognized`）一致。
- 不自动建单/实现/合并/部署；backlog 由制作人/Lead 维护、PLN 只读；L2 人工审批；独立验收/CLOSE 非交付者；停止仅停 feature、不杀在途/不影响 ops（§2、§4、§6）；待拍板 §7 共 6 项完整；程序一致性 §8 完整；全文无宿主绝对路径（仅相对 POSIX 路径与「宿主路径」字样）。

## 3. 剩余 must-fix

- 无。（非阻断建议：§7.3 人工帽的周报核验记录人已写 Lead，可保持现状。）

## 4. 门禁

- precommit-gate：`node scripts/ops/precommit-gate.mjs` → **PASS 2/2**（scan-repo-secrets newHits=0；v0-doc-check 6/6）；未跑可选 typecheck/boundaries。该文件为本会话唯一写盘（untracked），未 commit/push。
