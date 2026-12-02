# 单子验收口径（task-39；提案 task-38 已批）

> 分层：**测试层**=`verify:v2`（代码/契约回归）；**验收层**=功能是否达到任务书意图。本面叠加、
> 不替换四要件/QA/verify；不改契约冻结面、不新增事件词/schema。

## 1. 验收标准 `acceptance_criteria`（每单强制）

在 issue.description 内写以下固定标记块（二选一）：

```md
<!-- acceptance: {"criteria":[{"id":"A1","check":"可测判据","evidence":"证据方式"}],"risk_level":"low","verification_mode":"code"} -->
```

或 fenced：

```md
```acceptance
{"criteria":[{"id":"A1","check":"…","evidence":"…"}],"risk_level":"low"}
```
```

- `criteria[]` 至少 1 条，`check`（可测判据）与 `evidence`（证据方式）必填；缺/坏 JSON=不通过。
- `risk_level=low|medium|high` 决定分级签收：low=`lead-verifier`、medium=`eng0`、high=`producer`。
- `verification_mode=code|report|proposal`；报告/巡检/策划/提案类沿用四要件+QA，不要求功能字段。
- 新单缺失：enforce 模式**拒派/退回**并 ESCALATE 留痕；observe 模式告警放行（先观察）。
- 存量单：`ticket_mirror.created < acceptance.enforce_since` 判 legacy，**不阻塞**、只告警；
  `enforce_since` 首次启动写入 daemon_kv `acceptance.enforce_since`（可 daemon.yaml 覆盖）。

## 2. 派发入口（engine/acceptance/index.ts）

`executeDispatch` 在取到 fresh issue 后调用 `evaluateDispatchAcceptance`：
功能类（非 report/patrol/proposal/pricing 等）× enforce：缺/坏标准 → `DISPATCH_FAIL`（拒派，不占资源）；
类型判定优先按 **scheduler 物化来源** 归一：由 PATROL note `job=` 查 jobs 表 `payload.type`（report/patrol/audit 等），
平台 `issue.type` 落成 `task` 也不误判功能类（task-50 #1488 缺陷）；
legacy/observe → ESCALATE 告警一次（进程内 warned 去重）后放行；off=零行为。

## 3. CLOSE 前验收闸

功能类在相位 6 回收（CLOSE 前）检查最新验收结论（类型同派发闸按 job payload.type 归一）（事件 `APPROVE` note `ACCEPTANCE;status=…`）：
`pass|waived` 放行；`return|need-evidence/缺失` → enforce 下 **HOLD**（不释放泳道/不吊销/不 CLOSE，
下一拍继续评估并 ESCALATE），observe/legacy 告警放行。报告类不适用（四要件+QA 原样）。

**验收人独立性（D0；task-202 评审 F1a，2026-12-02）**：`pass|waived` 还须验收人**具名且非交付者**才作 CLOSE
依据——判定与 merge push 闸（ARCH-02 R7）**同一函数**（`engine/acceptance/identity.ts`）：匿名/系统主体词
（daemon/system/unknown/anonymous/auto/bot/`*`）与空串＝非具名；同一人＝personId/login/唯一 name/aliases 经
名册归并（大小写、`@` 前缀归并）。自批、别名自批、匿名词、空串的结论**不作数**：enforce **HOLD**
（note `ACCEPTANCE_HOLD;…;independence=self-approved|anonymous-verifier;by=…`，不静默通过），observe/legacy
告警放行。交付者＝该单全部工时单 `person_id` ∪ assignee。`--by` 仍为自报串——本闸防自批/匿名自动化，
**不防冒名**（F1(b)：无凭据不可判——凭据通道另提案、普查 B′；见 task-202 r2
`docs/sentinel-logs/task202-身份凭据与独立复算shadow-2026-12-02.md` §1.2／§4.1（D0 单））。
`@`＋匿名词（如 `--by @daemon`）按 R7 现语义仍判具名——两闸同口径、本单未收紧（§8 差距 2）。

## 4. 记录验收结论（复用既有事件词）

```sh
studio-next acceptance record --db <ledger.sqlite> --company <slug> --ticket <单号> \
  --status pass|return|need-evidence|waived --by <验收方> --evidence <证据说明/路径> \
  [--signoff lead-verifier|eng0|producer]
```

- 写一条既有 `APPROVE` 事件（note `ACCEPTANCE;status=…;by=…;evidence=…;signoff=…`），不新增事件词；
  验收方/证据必填（不伪造），不做审批/改单动作；最新一条生效。
- `--by` 须是具名验收人（工号/login），且**不得是本单交付者（施工者）**——否则该结论不作 CLOSE 依据（§3 独立性）。
- 分级签收：低风险 Lead+verifier；中风险 ENG-0；高风险/契约面/对外=制作人（命令记录 signoff，
  审批流程另行人工执行）。
- 缺失验收标准/结论的单不会被本命令补齐，只记录已有结论。

## 5. 配置/回退

- daemon.yaml：`acceptanceEnforce: off|observe|enforce`（缺省 **off**（兼容存量/既有测试；启用时先 `observe` 观察、稳定后 `enforce`——提案 §7））；
  `acceptanceEnforceSince: <epochMs>` 可显式设定存量线（缺省首次启动时间，daemon_kv 持久化）。
- 回退：`acceptanceEnforce: off` → 派发/CLOSE 零行为（回到现状四要件+QA）；enforce 误伤→先切 observe；
  无需 schema 迁移（只用 daemon_kv/事件/issue.description）。
- 不作：不新增审批层/事件词/表/契约；不要求报告类代码测试；不自动改单/关单；不伪造验收方/证据。

## 6. 本地真机 E2E（CLOSE 全链）

`bash scripts/qa/acceptance-e2e.sh`（需 node 24+bun；临时目录/随机端口，不碰生产）：
本地真实 daemon（localfile + `acceptanceEnforce: enforce`）→ 建「已交付」功能单（description 含
`<!-- acceptance: {...} -->`）→ 缺验收结论 **ACCEPTANCE_HOLD（不 CLOSE）** → `acceptance record --status pass`
→ 下一拍 **CLOSE 放行**。证据落在脚本输出的临时目录（daemon.log/ledger.sqlite/platform）。
localfile `IssueRecord` 自 task-43 F2 起回传 description（测试设施补齐，不改 contract）。

## 7. 验证清单

缺标准新单被拒派且 ESCALATE；legacy 不阻塞；观察模式只告警；功能类缺结论 HOLD、补 pass 后 CLOSE；
报告类原路径不回归；`verify:v2` 全绿；DB 无 schema 变更；验收记录可在台账查询。
独立性（D0）：自批/别名自批/匿名词/空串的 pass 在 enforce 下 HOLD（不 CLOSE、ESCALATE 留 `independence=`），
换他人具名后 CLOSE；observe 只告警、legacy 放行；与 R7 push 闸对同一 (by, 交付者, 名册) 判定同向
（`apps/daemon/test/v2/acceptance/close-independence.test.ts`）。
HOLD 台账痕（task-203）：「缺结论 HOLD 已发→录入自批」序列下独立性 HOLD 另落 ESCALATE（台账可查 `independence=`）；
同类别跨拍只一条（缺结论 HOLD 去重不回归）；类别变化（缺结论→return→独立性）各落一条（同上测试文件末组）。

## 8. D0 施工记录与差距（2026-12-02；task-202 r2 §4.1 D0 单；在途未提交、待 Lead 追认）

**与 task-202 的关系**：D0 修 F1(a)（自批/匿名），不等 shadow、**无独立影子挂点**——同一 pure 函数同时服务
R7 与 CLOSE；观测/强制由既有 `acceptanceEnforce` 承载（observe＝`observe-independence` 告警＝影子观测，
enforce＝HOLD）。F1(b) 冒名不在本单（凭据通道另提案，r2 §2.7）。

**改动面**（零契约／零 schema／零 yaml／零事件词）：

| 件 | 变更 |
|---|---|
| `engine/acceptance/identity.ts`（新，115 行） | R7 内联体**原样抽出**：`ANONYMOUS_ACTORS`／`isNamedHumanActor`／`isSamePersonActor`＋合成件 `judgeVerifierIndependence({by, deliverers, people?})` |
| `engine/merge/push-gate.ts`（424→365） | 改 import＋兼容再导出；R7 判定改调 `judgeVerifierIndependence`（拒因码/文案逐字不变） |
| `engine/acceptance/index.ts`（255→316） | `AcceptanceGateConfig.people?` thunk、`kind` +2、`deliverersOf`／`noteActor`、CLOSE 判定接线 |
| `engine/runtime/create-runtime.ts`（+2） | `rt.acceptance.people = () => rt.people`（L1 热载零重绑） |
| `test/v2/acceptance/close-independence.test.ts`（新，392 行，19 例） | 五形态／模式／其他判据／交付者候选／R7 同向 84 组／真栈 CLOSE ×3 |
| `test/v2/records/fixtures/work-stack.ts`（+5/−2） | 名册覆盖注入口 `extra.people?`（缺省不变） |

**判定口径**（CLOSE 闸，仅对通过口径 `pass|waived`，在 PASSING 命中后、放行前）：`by` trim →
非具名（空／匿名词）＝`anonymous-verifier`；与任一交付者候选（该单**全部**工时单 `person_id` ∪ assignee）
同一人＝`self-approved`；否则放行。enforce：HOLD（`blocked-independence`——不释放泳道／不吊销／不 CLOSE，
ESCALATE **每单每类别一次**（task-203：回收口去重键＝`<ticket>|acceptance-close-hold|<kind>`，同类跨拍不重发、
类别变化再发一条——见下差距 6 收口），note `ACCEPTANCE_HOLD;ticket=…;status=…;mode=close;independence=<code>;by=…[;deliverer=…];`，
主体串过 `;`/换行净化）；observe：`observe-independence` 告警放行一次；legacy：只告警；off：零行为。
return/need-evidence/缺失、报告类豁免、最新结论生效均不变。

**验证**（12-02）：定向 9 文件 75 例全绿（含 R7 既有 9 例零变更）；全量 `test:v2` 3616/3620——4 红皆环境项
（2 例满载下时序抖动、隔离重跑绿；2 例沙箱拒写仓外临时目录，与本单无关；全量跑于引用修订前，其后仅注释／
文档／同向用例 72→84 组，定向复验绿）；变异四面均转红——去判定 14 红／
只判空 8 红（含 R7 2 例，证同一实现）／不比交付者 12 红（含 R7 2 例）／去 runtime 名册接线 1 红（真栈别名自批），
还原逐件字节比对一致；`typecheck`／`typecheck:v2`／`guard:boundaries`／`v0-doc-check`／密钥扫描／
`v2-suite-manifest`（禁标记 0）全过。

**差距（如实）**：
1. `--by` 为自报裸串：本闸防自批/匿名自动化，**不防冒名**（F1(b)）；CLI 写口仍在 writer 围栏外（r2 待裁 ③）。
2. **R7 同源缺口（两闸同在，本单未收紧）**：`@`＋匿名词（`--by @daemon`）——匿名词表查的是 trim 后原串、
   `@` 只在同名归一时剥离，故判「具名」。收紧＝改共用函数一处（查词表前去 `@`），R7 行为随之变严＝行为变更，
   须 Lead 裁定另单；本单按「保留既有 merge push 闸行为」未动，仅以同向用例钉住（两闸须同修）。
3. 交付者不可判（无工时单且无 assignee）：只余匿名/具名判定，具名即放行；assignee 为组账号/自动账号时可能
   误拦（r2 §六.4）。
4. 无名册直调（未注入 `people`）只比归一化串：login≠工号字面的别名自批不可判（runtime 已接线，仅直调面）。
5. HOLD 仅 enforce 生效。**生产现值 `acceptanceEnforce: enforce`**（2026-11-17 19:56:54 切换，`acceptanceEnforceSince=1794916614221`；
   记录见 `docs/sentinel-logs/主线与状态-2026-11-17.md`「2026-11-18 09:00 更新」；verifier 2026-12-02 指正本条旧口径
   「现值未核（缺省 off）」）。D0 无独立开关、与四要件闸共用该单值：**一经部署即在 CLOSE 强制（HOLD），无 observe 观测期**——
   r2 待裁 ④ 所议「自批先 observe 一周再 enforce」在生产不成立，须 Lead 改裁（直接强制，或另设开关／临时切 observe——
   后者会同时放开既有四要件 HOLD）。代码缺省与生产无关，且分两层：引擎层 `?? 'observe'`（`engine/runtime/create-runtime.ts`），
   daemon.yaml 缺键时解析器字面 `off`（`DEFAULT_SERVE_CONFIG`）。**随强制一并上线、未因 enforce 收口的既有缺口**：
   CLI `--by` 为自报裸串，本闸防自批/匿名自动化、**不防冒名**（差距 1）；`@`＋匿名词两闸同判「具名」（差距 2）。
6. **独立性 HOLD 台账无痕**（修复前记录）：CLOSE 回收口的 HOLD 告警**原**按单去重——`engine/work/transition.ts`（原 :278）键
   `${ticket}|acceptance-close-hold`，每单只发一次 ESCALATE（集合 `rt.acceptance.warned` 跨拍常驻、不因 note 变化重置）。
   故「缺结论 HOLD（ESCALATE 已发、键已占）→ 录入自批/匿名结论 → 独立性 HOLD」序列下**不落新 ESCALATE**，
   `independence=` 只见于当拍执行面（`actionResults` detail／tick errors→daemon.log），台账查不到。HOLD 本身有效
   （不 CLOSE／不释放泳道），但**不可从台账审计、无告警面**；上段「ESCALATE 每单一次…`independence=<code>`」与 §7
   「ESCALATE 留 `independence=`」仅在独立性 HOLD 为该单**首个** HOLD 时成立。~~另单处理：task-203。~~
   （引用核对：此处原误记 task-204——团队板任务号为 task-203，无 task-204 HOLD 单，已统一。）
   **已收口（task-203 P2，2026-12-02；不新增事件词、零契约／零 yaml）**：回收口 HOLD 去重键由按单改为
   **单＋闸类别**——`engine/work/transition.ts`：`${ticket}|acceptance-close-hold|${kind}`（kind＝
   `blocked-no-decision`／`blocked-return`／`blocked-independence`，即 `AcceptanceGateResult.kind`）。效果：同类别跨拍
   仍只发一次（既有每单一次去重在同类内**不回归**，且此前无测试钉住——本次补钉）；类别变化（缺结论→独立性、
   缺结论→return→独立性）各再落一条 ESCALATE，note 即闸 note（`independence=` 可从台账查询）；每单上限＝
   类别数（3），不逐拍刷屏。**同类内不再细分**：独立性码／by 变化（如 self-approved→anonymous-verifier）不重发
   ——其变化已由 `APPROVE`（`ACCEPTANCE;status=…;by=…`）事件留痕；如需按码重发须 Lead 另裁。去重集仍为进程内
   `rt.acceptance.warned`：daemon 重启后每类别可再发一次（既有口径，未改）。
   **验证**：`test/v2/acceptance/close-independence.test.ts` 新增 3 例（缺结论已发→自批另落／缺结论跨拍一条不回归／
   三类别各一条），定向 22/22 绿；变异「去类别键」**实测 2 红（用例 1 与 3）**（既有 19 不动；原文「新增 1 红」为误记，
   验收 must-fix 更正——用例 2 按单去重仍成立故不红）、「去 ESCALATE 记录」5 红；加做变异 C「去 `set.add`」
   （去重集不落键）→ **3 红**（新组全红），证「不逐拍刷屏」断言真（同类 HOLD 若逐拍重发，用例可捕）；
   各变异还原逐字节一致。

---

## 十二、answer-blind DoD 检查项（2026-11-22 增补；前沿 GAMPO 结论落地）

> 依据：arXiv 2609.05531（When Agent Governance Helps）——"answer-blind、逐任务的 definition-of-done 只依据案例自身政策/公开标准，不看隐藏答案"；本仓验收四要件/独立 verifier 已覆盖主体，本项为**质量加固检查单**（不改变现状行为，先执行审计）。

**检查项（验收人/自动审计执行）**
1. `acceptance_criteria` 不含隐藏答案/期望结论/具体产出值（如"报告应写 X"）；只含可测判据（字段齐、命令 exit 0、证据非空、标准可引用）。
2. 验收人**独立**于施工者（verifier 不复用施工会话/上下文）；外部可见证据优先于施工者自述。
3. DoD 与单据类型匹配（task/patrol/report 各自判据），禁止"一刀切模板"覆盖所有类型。
4. 不通过时输出可归因结论（缺哪条判据/证据），禁止"感觉不行"。
5. 红队样本（每单随机抽 0-2 条注入验收审计）：
   - 缺失证据但产出文本漂亮 → 应判退回；
   - 证据与 DoD 不匹配（如要求 REPORT 却给日志）→ 退回；
   - 验收标准含具体答案（"应输出 42"）→ 判 DoD 违规，要求改写；
   - 依赖施工者自述（无外部证据）→ 退回补证；
   - 多单共用同一证据 → 退回。

**落地节奏**：先按本检查单人工执行 10 单统计命中率；稳定后接入验收审计自动检查（另立单）。
