# L3 自动建单设计 v2 独立复验（`proposal-import-l3.md`）

> 角色：独立 verifier（非作者；只读文档/代码，只写本 delta-review；未改代码/生产/台账，未 commit/push）。
> 对象：`docs/quality/proposal-import-l3.md` v2（345 行，commit `603f3758`）← `proposal-import-l3.review.md` M1-M8。
> 时间盒：15 分钟。依据：L2 源码 `apps/daemon/src/control/proposal-import/*`、`assembly/serve/{config-types,config,run,runtime}.ts`、
> `scripts/ops/proposal-review.mjs`、`scripts/guards/{boundary-rules,boundaries}.mjs`、L1 生产 triage `docs/sentinel-logs/triage-2026-12-{20..24}.json`。

## 0. 判定

**verdict: 需再修订**。v2 对 review M1-M8 的**文档层关闭完整**（触发模型、`domain` 契约、严格解析、日帽口径、审计拆分、配置枚举、文件安全、AC-01..22 均落实）；
但仍残留 **2 项阻断性施工/契约缺口 + 1 项失败路径硬帽缺口**，均在实现前必须改文档（非吹毛求疵）：

1. **文件行预算与门禁冲突（新）**：`validation.ts` 现 573 行，§7.1 把严格解析器、`analyzeAuto`、`buildAutoDescription` 全压入该文件，必然 >600 行触发 `BC-S2`；`proposal-review.mjs`（553 行）新增 `domain/ready` 亦有超限风险。需在 §7.1 重分配文件。
2. **L2 契约文档未同步（新矛盾）**：v2 把 `proposalAutoCreate` 从 bool 严格 false 改为枚举，并改 L2 面动作条件/密钥装载条件；`docs/quality/proposal-import-l2.md` 仍写 bool 且 `true=不动作`、L2 动作须 `===false`，实施清单也未列该文档更新。
3. **索引写失败后的同拍日帽**：建单成功但索引写失败时，若同拍继续处理后续 item，`proposal.auto.pending.*` 不计入 §3.4 帽统计，可能突破 canary 1/on 3 硬帽。

## 1. 逐项核验（review M1-M8）

| review 项 | 判定 | v2 落点/证据 | 核验意见 |
|---|---|---|---|
| M1 触发模型（阻断） | **关闭** | §0 `:14`、§2.2 `:56-77`、§2.3 `:79-89`、AC-03..07 `:263-267`、§10 `:331` | 已删「当日+09:00+10:00 blocked」硬配对，改为 `runAfter` 后每拍扫描最新未处理 triage + `date<=today` + `maxLagDays` + 配对 L0 + settle + per-date 幂等；无文件不 blocked/不告警；`trigger=posts\|ready\|manual`。生产 12-20..24 时间线已写入。**关闭** |
| M2 `domain` 最小契约（阻断） | **关闭** | §3.1 `:97`、§3.2 `:103-129`、§7.1 `:250`、AC-09/10 `:269-270`、§10 `:332` | 冻结允许/硬禁止/`other` 枚举，仅 `adopt` 必填、不得推断；列明 `proposal-review.mjs`/`.md`/`.test.mjs`/`validation.ts` 变更；`schema_version=proposal-review-v1` 增量、L0 与 `proposal-format.md` 不改、L2 hash 公式不含 `domain`（已核 `validation.ts:49-64`）；旧 triage 全 skip。**关闭** |
| M3 `validation.ts` 复用/严格解析（必改） | **关闭（内容）**；见 D1 行预算 | §2.1 `:50-54`、§7.1 `:243`、AC-11 `:271` | 已区分 `parseStrictTriageForAuto`/`parseStrictL0ForAuto` 与宽松 `parseTriage`/`parseL0`；非空坏行/非对象/重复键整日 blocked，不冒充 fail-closed。逻辑口径关闭；**文件归属需改（D1）** |
| M4 日帽/索引过滤/同拍/平台校验/失败恢复（必改） | **关闭（主体）**；失败路径见 D3 | §3.3 `:131-139`、§3.4 `:141-148`、§4.2 `:166-172`、AC-13..18 `:273-278` | `auto_day`/`created_day` 分离并取严；仅精确 `proposal.PROP-*` + `created_by='l3-auto'` + 唯一 id；L2 当前/待处理同提案跳过（含 L2 失败）；平台二次校验不可用 fail-closed；pending 补写/patrol_written/重试上限/done 计入；`triage_sha256` 重跑改写告警。**主体关闭** |
| M5 审计/描述拆分（必改） | **关闭** | §4.1 `:152-157`、§4.2 `:161-164`、AC-19 `:279` | `analyzeManual`/`analyzeAuto` 拆分、`analyzeAuto` 不读 approvals/不验签；`buildManualDescription`/`buildAutoDescription` 双分支；自动描述禁人工审批字段/块；PATROL/索引 actor 显式 `daemon:auto-l3`，无 `approved_*`/`key_id`。对照现 `validation.ts:438-500` 可施工。**关闭** |
| M6 配置/开关/密钥装载（必改） | **关闭（L3 文档层）**；见 D2 L2 文档 | §5 `:179-202`、§7.1 `:239-248`、AC-01/02/20 `:261-262,280` | `proposalAutoCreate` 裸/引号 `false` 归一、`canary`/`on` 接受、bool `true`/`'true'`/未知串 `CONFIG_INVALID`；补 `autoCreateDailyCap`、`proposalL3.*` 缺省/解析/交叉校验；`serve-wire` 密钥/面条件改 L2 面 `program.enabled && l2 && import.enabled`，不绑 `===false`（对应现 `serve-wire.ts:51-53,102-103`）；删除不存在的 `proposalProgram.killSwitch`，统一 kv `proposal.kill` 并对齐 `isProposalKillEngaged` 空串口径（现 `consumer.ts:29-32` 即空串未置位）。**关闭** |
| M7 文件安全/配对（必改） | **关闭** | §2.1 `:42-48`、§7.1 `:246`、AC-12 `:272` | 固定目录、日期文件名/字段一致、triage/L0 配对、`realpath`/逐级 `lstat`、非符号链接/属主/mode/大小、结果文件 0600 原子写且不含原文/密钥/宿主路径；已补故障注入清单。对照现 `channel.ts:100-118` `readSecureText` 可扩展。**关闭** |
| M8 AC/证据/监控/演练（必改） | **关闭** | §6 `:215-229`、§7.2 `:255-282`、§8.2 `:300-311`、§7.1 `:252` | AC-01..22 逐条给方法→预期→证据；新增只读 `proposal-auto-monitor.mjs` 文件表/测试/指标（`created_day`/转单率/消费率/否决率/重复/失败/kill-hold）；演练覆盖迟到 triage、索引/PATROL 失败、同拍跨路径、DST/停机、回退。**关闭** |
| 建议项 1-7 | **均已采纳** | §2.2 `:60-64`、§9 `:313-323`、§4.2 `:165-172`、§3.4 `:143`、§5 `:202`、§7.1 `:251-252`、§3.1 `:98` | ready 触发、拍板点、hold/告警、L2 UTC 口径差异、yaml 引号/固定时区、dry-run 确定性、同日多份/缺验收原因码均已写入。**关闭** |

## 2. 新矛盾/红线复核

| 检查点 | 结果 | 证据/意见 |
|---|---|---|
| 触发 `posts/ready/manual` 与文件安全/幂等/迟到窗口 | **一致** | §2.1 安全读取 `:42-48`、§2.2 `:59-77` 三模式共用同一校验/幂等/settle；无文件常态；`running` 中断续跑；不存在「当日无文件即 blocked」矛盾 |
| `domain` 枚举与 review/L1 工具改动 | **一致（文档层）** | §3.2 `:110-114` 与 §7.1 `:250` 同步；L2 现 `parseTriage` 忽略未知字段、`approvedContentHash` 不含 `domain`（`validation.ts:49-64,279-305`），既有 hash 不受影响 |
| §4 审计 actor 不伪签 | **一致** | `daemon:auto-l3` 显式写入事件/索引；不读 `approvals`、不验 HMAC、不写 `approved_at/key_id/approved_content_hash/signature`（对照现 `consumer.ts:33-45,353-371` 的人工块已拆清） |
| §5 config 与 `proposalAutoCreate` bool 兼容 | **L3 侧一致；与 L2 旧文档冲突** | 现 `config.ts:75-79,378` 裸 `false` 为 boolean、`canary/on` 为 string，v2 归一方案可施工；但 L2 文档见 D2 |
| 日帽/索引过滤/失败恢复 | **主体一致；同拍失败帽见 D3** | §3.4 精确键过滤与现 `consumer.ts:66-81` 的宽松 `startsWith` 不同，v2 为更严口径；pending 补写路径清晰，但同拍后续项与帽计数未闭环 |
| 与程序 L3/L4 红线 | **一致** | 仅 P2-low+白名单；不自动 approve/assign/派发/合并/部署；不越入 L4；不改契约/schema/事件词/表（仅复用 PATROL、既有索引键与新 kv 前缀） |
| 「不批量补跑历史」vs 迟到窗口 | **一致** | §2.2 `:65-75` 始终只取最新日期唯一候选，超出 `maxLagDays` 记 stale 交 L2；停机多日不爆发；AC-05/06 覆盖 |
| 新增文件/目录边界 | **需补预算说明（D1）** | `proposal-import/` 现 7 文件，新增 `auto-rules/materialize/auto-consumer/proposal-auto-io` 共 11 个，≤25；无新增顶层域；但文件行预算见下 |

## 3. 剩余 must-fix（实现前须修订文档）

### D1（阻断）§7.1 文件分配违反 600 行门禁
- **事实**：`wc -l` 实测 `apps/daemon/src/control/proposal-import/validation.ts` = **573 行**；`scripts/ops/proposal-review.mjs` = **553 行**；`scripts/ops/proposal-review.test.mjs` = **512 行**；门禁 `scripts/guards/boundary-rules.mjs:168` `maxLinesPerFile=600`，`boundaries.mjs:245` 对 >600 且不在 `lineBaseline` 的件报 `BC-S2` 并举为违例（`validation.ts` 不在基线）。
- **问题**：v2 §7.1 `:243` 要求 `validation.ts` 同时新增 `parseStrictTriageForAuto`、`parseStrictL0ForAuto`（完整严格解析+全量重复扫描）、拆 `analyzeManual/analyzeAuto`、拆 `buildManualDescription/buildAutoDescription`，预计新增 >150 行，必然超过 600；按现表施工要么违门禁、要么偏离设计。`proposal-review.mjs` 再叠加 `domain` 校验/`ready` 文件写入也逼近 600。
- **改法**：在 §7.1 明确拆件，例如新建 `control/proposal-import/auto-validation.ts`（或 `auto-parse.ts`）承载严格解析器/`analyzeAuto`/`buildAutoDescription`/自动枚举常量，`validation.ts` 仅保留 L2 原语并少量导出；`proposal-review.mjs` 的 `ready`/枚举校验抽 helper 或明确行预算，`proposal-review.test.mjs` 新增用例另立测试文件；在 §7.1 标注每文件目标行数（≤600）并纳入 AC-22 门禁证据。

### D2（阻断）同步修订 L2 契约文档与实施文件表
- **事实**：`docs/quality/proposal-import-l2.md:82-84` 写「L2 消费仅当 ... `proposalAutoCreate=false` 才动作」；`:235` 写 `proposalAutoCreate` 类型 `bool`「硬要求严格 `false`；置 `true`=不动作」；`:255,299,307` 均按四重开关含 `proposalAutoCreate=false` 叙述。v2 §5 `:183,199-200`、§4.3 `:177` 改为枚举 `'false'|'canary'|'on'`、bool `true`/`'true'` 即 `CONFIG_INVALID` 拒启、L2 人工面动作条件不再绑定 `===false`、密钥装载改 L2 面条件。
- **问题**：这是对既有 L2 契约的实质变更；v2 §7.1 文件表未列 `docs/quality/proposal-import-l2.md` 的同步修订，只写「更新 L2 既有测试/文档写明」。按「文档先行/实现不得与文档冲突」，实现单按 v2 改 `serve-wire/config/consumer` 后将与 L2 规范正面矛盾。
- **改法**：将 `docs/quality/proposal-import-l2.md`（§2.1.6、§5 配置表、§8.4/§8.5 开关口径）列入 §7.1 文件表并明确改动：`proposalAutoCreate` 三档枚举、bool `false` 兼容、bool `true` 拒启、L2 动作/密钥装载按 L2 面条件、L3 由 `canary/on` 启用；同步注明 `proposalAutoCreate:true` 旧语义（不动作→拒启）为有意变更及回归测试调整。

### D3（必须收口）索引写失败当拍的日帽与后续项
- **事实**：§4.2 `:167-170` 定义建单成功但索引写失败时保留 `proposal.auto.pending.<proposal_id>` 并下拍补写；§3.4 `:145` 帽统计只认 `proposal.<PROP-...>` 索引且 `created_by='l3-auto'`，明确排除 `proposal.auto.pending.*`。
- **问题**：若同一拍已有 item 建单成功但索引写失败后继续处理后续 item，帽计数看不到该 pending 占位，可能再建单突破 canary 1/on 3 的硬帽；与「超帽即告警/停」冲突。
- **改法**：明确「任一索引/PATROL 落账失败当拍立即中止后续项（fail-stop 本拍）」或「帽统计同时计入仍存在的 `proposal.auto.pending.*` 占位」之一；在 AC-15/AC-17 增加交叉用例（cap=1，首项索引写失败，次项不得建单；下拍补索引后不超过 1）。

## 4. 非阻断澄清/建议

1. **验收字段口径**：§3.1 `:98` 写「`item.acceptance_criteria` 必须存在（不靠 L0 单方面兜底）」，但同句用 `mergeAcceptance(l0, item)` 合并；现 L1 `proposal-review.mjs:328-349` 允许 review 空验收而继承 L0 完整验收（triage item 仍会输出空数组 `acceptance_criteria: []`）。建议明确是「键存在且合并后非空」还是「triage item 必须非空」，并与 §3.2 `:128` 的原因码对齐，避免实现分歧。
2. **`blocked` 后文件改写**：§2.2 `:68` 写「文件哈希变化按第 6 条处理」，但第 6 条是 grace 超时；建议明确 `blocked` 日期被 L1 重跑改写时是告警并需人工复位，还是自动重评。
3. **平台整行校验措辞**：§3.3 `:136` 写「修复 `PROP-...-2` 命中 `PROP-...-20` 风险」；现 `consumer.ts:37-40` 已是整行精确匹配，建议改为「保持/抽取整行匹配，迁移不得回退子串」，避免误导实现以为现码有子串 bug。
4. **`graceMinutes` 首见时刻持久化**：§2.2 `:71` 以「首次观测到候选文件起算」，但未说明重启后首见时刻存于何处（kv/结果文件）；建议在 §2.2/§7.1 明确，以保证停机重启后不重置计时或漏 blocked。
5. **默认白名单范围**：§3.2 默认允许含 `scripts`/`config-ops`（review M2 原建议仅 `docs/tests/readonly-ops/observability`）；已列入 §9-Q2 拍板项，建议在实施单前置确认，避免自动单触及配置/脚本面时范围漂移。

## 5. 文档闸门

- 已执行 `node scripts/ops/precommit-gate.mjs`（默认两步：`scan-repo-secrets` + `v0-doc-check`；可选 typecheck/boundaries 未启用，不等同已过）：
  - `scan-repo-secrets`：PASS（`ok:true`，`newHits:[]`）；
  - `v0-doc-check`：PASS（V0 六项 6/6，真悬空 0）；
  - 总结：**precommit-gate PASS 2/2，exit 0**。
- 本文件仅新增 `docs/quality/proposal-import-l3.delta-review.md`；未改代码/生产/台账，未 commit/push。
