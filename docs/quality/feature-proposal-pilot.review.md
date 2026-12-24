# 新功能（feature）试点方案独立复验（feature-proposal-pilot.review）

> 角色：独立 verifier（非作者；只读文档/代码/台账证据 + 只写本 review；未改代码/生产/配置，未 commit/push）；时间盒 15 分钟。
> 对象：`docs/quality/feature-proposal-pilot.md`（226 行初稿）。
> 对照：`proposal-to-implementation-program.md`、`proposal-import-l3.md`、`proposal-import-l4.md`、`proposal-review.md`、`自由化-路线图-2026-12-24.md`，以及 `apps/daemon/src/control/proposal-import/{validation,consumer,l3-auto,l4-policy}.ts`、`scripts/ops/proposal-review*.mjs`。
> 方法：只读核对文档口径与代码事实；未运行实现/生产写入。

## 0. 判定

**verdict：需修订。**

方案在「feature 不进 L3/L4 白名单、不自动 feature 建单/自动放行、人工审批+独立验收+人工合并部署、backlog 不凭空编、停止不影响 ops」等方向上正确，且「新建单后由既有引擎自动 DISPATCH」的现状判断与代码/`proposal-import-l4.md` §1.1 一致；但存在 4 项必改：**未承认 feature 必经六步提案流的既有口径被改动；L2 现状字段写错且 L2 不校验 feature；排期/门槛与已批路线图及日期依据冲突；L1 domain 枚举与 backlog_id 校验口径未说清**。改完并补制作人拍板项后可进入下一阶段。

## 1. 必改项（文件章节 + 改法）

### B1（阻断）普通 feature 经 L2 建单后直接 DISPATCH，绕过既有「feature 必经六步/独立 spike」口径
- 位置：§0.3、§1.2、§1.3、§3.2、§4.2、§8。
- 冲突：`proposal-review.md` §2.4（L109）明确 `feature`「走 L2 人工确认 **+ 六步提案流**」；`proposal-import-l4.md` §8.1（L290）与 §10（L296）明确 feature 流程为「L2 人工确认 → 六步提案流（含独立 workspace 全功能验证 spike）→ 制作人过审 → 实现单 → 独立 verifier → 人工合并/部署」。本方案除红线/重大功能外，把普通 feature 直接送入既有 DISPATCH 实现，且 §5 不带独立 spike；这与 §0「不改任何既有 L2/L3/L4 设计口径」矛盾，属程序口径变更，不是单纯新增试点。
- 改法（二选一，写明并落文档）：
  1. **保持六步**：阶段 A 的 L2 人工只确认 feature 提案/立项；建实现单前仍走六步+独立 spike+制作人过审（因此不得直接把 L2 单作为可自动 DISPATCH 的 `新单`，否则既有引擎会派发）；或
  2. **明确申请试点例外**：在 §0/§8 改称「本方案是对现有 feature 必经六步口径的试点修订提案」，列明需修订的文档（program 的 L2/L3/L4 边界、`proposal-import-l4.md` §8.1/§10、`proposal-review.md` §2.4），规定低争议 feature 的六步范围收窄/豁免边界，经独立评审+制作人书面批准后方可开跑；重大/红线仍走完整六步。
- 禁止以「既有自动 DISPATCH 不是新增自动动作」掩盖流程豁免；自动派发本身是既有事实，但 feature 的入口与六步前置是程序要求。

### B2（必改）L2 现状写错：单面不含 `proposal_kind`/`backlog_id`，L2 不校验/过滤 feature
- 位置：§3.2.1-2、§3.2.5、§2.3。
- 代码核对：`validation.ts` 的 `TriageItem`/`parseTriageItem` 无 `proposal_kind`（`domain` 保留）；`buildDescription` 只写 `## 提案`（`proposal_id`/`dedupe_key`/`source_report`/`priority`/`risk_level`/`triage`）+ 验收块 + 评审摘要 + `## 人工确认`，**不写 `proposal_kind` 或 `backlog_id`**；`consumer.ts` 以 `type=task`、初始态 `新单`、`level=0` 建单，未按 kind 过滤。因此 §3.2.2「带 `backlog_id`/`proposal_kind: feature`」不是现状；现有 L2 日帽也只有 P0/P1，feature 的 ≤1/日 ≤3/周是人工约束、无代码执行。
- 改法（最小）：把 §3.2.2 改为「当前 L2 票据带 `proposal_id`、评审摘要、验收块；`proposal_kind` 保留在 L1 triage，`backlog_id` 保留在提案正文与 Lead 映射表；如要求票据面显式写 kind/backlog，须另立 L2 小变更（validation/描述渲染/测试，不新增 schema）并经制作人批，同时修改 §2.3『不新增字段/不改代码』表述」。另在 §3.2 明确「L2 不按 kind 拦截/不提供 feature 专用帽；试点门禁靠人工审批与 Lead 映射，P0/P1 日帽仍按既有实现」。

### B3（必改）排期/启动门槛与已批路线图冲突，且出现无依据日期
- 位置：§3.4.6、§5（2027-01/2027-02 表）、§5 与 L4 关系、§7.1、§8。
- 事实：路线图 L23 写明「新功能试点：**L4 on 后**；2027-03 起（待批）」；本方案把阶段 A 默认排到 2027-02 与 L4 准备并行、§8 称与路线图「并存」，并把 feature auto-create 门槛混用「L4 canary 通过」与「L4 on 稳定 ≥2 周」，§3.4.6 写「按当前路线图最早约 2027-04 之后」但路线图无此日期（L4 on 最早 2027-03）。
- 改法：默认排期改为「不早于 L4 on（待批后按路线图 2027-03 起）」；若确有提前并行需求，必须单列为「申请修订路线图/关口顺序」的制作人拍板项并写明需书面批准，不能仅以『并存』表述；§3.4 统一门槛为「L4 on 稳定 ≥2 周」（或明确含 canary 的完整条件），删去或推导 2027-04 的日期；§5 启动点待拍板 #1 同步二选一（按路线图 vs 明确申请提前改序）。

### B4（必改）L1 domain 枚举与 backlog_id 校验口径未落到现有字段事实
- 位置：§2.2、§2.3、§3.1、§4.2。
- 事实：L1 `domain` 是冻结枚举且面向 ops 白名单（`proposal-review.md` §2.3：允许 `docs/tests/readonly-ops/scripts/config-ops/observability`，硬禁 `contract/security/...`，`other` 拒绝）；它不提供 feature 专用域，合法 feature 也可能无合适枚举，L1 会因 `adopt` 缺/非法 domain 拒绝。`backlog_id` 不是 L0/L1 schema 字段，L1 校验器只校验 `domain`/`proposal_kind`，不校验 backlog_id 是否为 open。
- 改法：在 §2.3/§3.1 明说：① `domain` 仅按既有 L1 枚举显式填写、供分类记录，**不作为 feature 授权或 L3/L4 白名单依据**；无匹配允许域时 L1 判 `pending-info`/人工，不得为过审虚填，也不得在本试点内改枚举（如需 feature 域另立 L1 契约变更）；② `backlog_id` 通过标题/正文与 Lead 映射人工核对（非脚本强制），L1/Lead 须核验其存在、`status=open`、未重复建单；如需机器校验另立小变更。这样才真正符合「沿用既有字段、不新增契约」。

## 2. 建议项（非阻断）

- S1 术语对齐：§3.3 的 L3 skip 原因在代码中是 `proposal-kind-feature` / `proposal-kind-unrecognized`（`l3-auto.ts:298-300`、`proposal-auto.mjs:140-142`），`proposal-review.md` 的 `skip:` 前缀是文档展示口径；正文统一写明「skip 原因 `proposal-kind-feature`/`proposal-kind-unrecognized`（展示可带 `skip:`）」。
- S2 P1 口径统一：§2.2 允许 backlog `priority P1|P2`，§7.4 又问「P1 是否允许进试点」；建议默认仅 P2、P1 逐条书面批准，并同步停止条件/指标。
- S3 指标可操作性：feature 日/周帽目前是人工约束；周报需明确谁记录/从哪个既有台账只读复算，成本基线（增量工时/token/费用）与月帽由制作人在拍板时给出，否则「超帽停新增」难执行。
- S4 回滚与提示词：若采纳 §4.5/§7.6 的 PLN 提示词/任务配置小变更，回滚方案须同时写明停用/恢复该配置且不触碰 ops；默认的 Lead 每周人工指令路径可保留为无需改配置的回滚降级。
- S5 §4.5 dry-run 建议补明确执行环境（fake/staging）、证据落盘位置与验收人，避免用口头演练代替。

## 3. 已核对通过/方向正确项

- **自动化边界**：`proposal_kind` 由 L1 显式填写（adopt 必填、不推断、历史缺省按 unrecognized）；L3 代码仅 `ops` 可建单（feature/unrecognized skip），L4 策略 `feature`→`proposal-kind-feature` 永不自动，白名单 `docs,tests,readonly-ops,observability`、P2/low/验收非空；S/A/`proposalAutoCreate` 当前均默认关，与路线图一致。
- **L2 自动 DISPATCH 事实**：`proposal-import-l4.md` §1.1 与 `flows.ts`/`decide.ts` 说明 L0 `新单` 无待批直接派发；`consumer.ts` 建 `type=task/新单/level=0`，故「L2 人工建单后既有引擎自动 DISPATCH、不是新增 L4 自动实现」描述准确（但须与 B1 的六步口径一起处理）。
- **输入与人工门**：backlog 由制作人/Lead 维护、空不产、PLN 只读不黑盒编造、1 项 1 案、混合提案拆分、防 ops 包装成 feature；L1 独立评审、L2 人工 HMAC、独立 verifier、非交付者验收、人工合并/部署、红线/重大走六步/专项，方向符合要求。
- **停止/回滚与记录**：4 周/8 周评估、事故=0、返工/否决/成本指标、backlog 枯竭/质量低/越权/事故即停；停止只停 feature 产出与新批准，不杀在途、不改 ops 开关/数据/历史，方向正确；文中无宿主路径、无伪造代码证据（除 B2/B4 的现状误写，已列必改）。

## 4. 只读核验证据与门禁

- 已核对文件：`docs/quality/feature-proposal-pilot.md` 全文；`proposal-to-implementation-program.md` L0-L4/§12；`proposal-import-l3.md` L13/L405；`proposal-import-l4.md` §0/§1.1/§8.1/§10/L288-296/L343/L360；`proposal-review.md` §2.3/§2.4；路线图全文。
- 代码只读：`apps/daemon/src/control/proposal-import/{validation,consumer,l3-auto,l4-policy,l4-source-hold,l4-wire}.ts`、`scripts/ops/proposal-review*.mjs`、`scripts/ops/proposal-auto.mjs`、`apps/daemon/test/v2/control/proposal-import-auto.test.ts`、`proposal-implement-l4.test.ts`；确认 `proposal_kind` 在 L1、L3/L4 已落地，L2 `validation.ts`/`consumer.ts` 未携带 kind/backlog。
- precommit-gate：本 review 写盘后执行 `bun run precommit`，结果见交付报告。
