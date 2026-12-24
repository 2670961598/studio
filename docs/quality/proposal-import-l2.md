# L2 人工确认建单桥：合规路径设计 + dry-run（task-222）

> 依据：`docs/quality/proposal-to-implementation-program.md` §2 L2/§4/§6/§8/§12（`:50-60`、`:93-99`、`:118-123`、`:142-149`、`:176-185`）；
> `docs/sentinel-logs/提案-策划提案自动建单-2026-11-16.md` §3/§4/§5/§6/§7（`:46-57`、`:58-85`）；
> L1：`docs/quality/proposal-review.md`（§2.2 验收合并、§4 开关/kill）、`docs/sentinel-logs/triage-2026-12-18.json`（adopt 02/03）。
> 本单只交设计与只读 dry-run 工具；**不实现 daemon 消费、不建单、不改生产/契约/schema/事件词**。

## 0. 结论先行

- **推荐路径：控制面文件通道**。Lead/制作人写 `<companyDir>/control/proposal-import.request.json`，
  daemon 在拍边界消费，经既有 `wireGatedPlatform`/wkey 网关建单（初始态=新单）。
  与 `reload`/`stop`/`restart` 同域同协议（`apps/daemon/src/control/channel/protocol.ts:2`、`paths.ts:15-23`），
  复用单写者、写域隔离、原子写/哈希、拍边界纪律，不新增平台写旁路。
- **独立 job 不推荐**：独立进程要建单就必须持有/直连平台凭据，绕过 daemon 唯一写者与 wkey/授权链/审计；
  或只能产 dry-run，不能成为生产建单入口。仅可作离线校验器（本单 dry-run 即此定位）。
- **外部 API / webhook 不够**：`POST /v1/requests` 只产意图入队（`packages/api/src/routes/requests.ts:17`、
  `packages/api/src/intake.ts:195,297`）；webhook 消费者只落终态锚点 `initialState=delivered`
  （`apps/daemon/src/engine/intents/taxonomy.ts:292-325`，structural 不可派发、恒走回收 CLOSE），
  不是可走 `DISPATCH→GATE→QA→CLOSE` 的「新单」。复用它会混淆语义且新增派工闸风险。
- **不绕 wkey/单写者**：所有平台写仍只经 `gated-platform`（`apps/daemon/src/engine/tools/gated-platform.ts:78,323-325`；
  装配 `apps/daemon/src/assembly/serve/runtime.ts:311`；`wireGatedPlatform` 定义 `apps/daemon/src/assembly/platform/wire.ts:100`）。
  本单不新增平台 schema/事件词；control 请求/审批文件字段是本设计的 ops 输入约定（待制作人批），
  消费实现若需扩为正式契约/新事件词，另立提案批。

## 1. 现有路径调研（file:line，只读）

| 路径 | 位置 | 结论 |
|---|---|---|
| 外部 API → 意图 | `packages/api/src/routes/requests.ts:17`；`packages/api/src/intake.ts:195,297` | 入队不建工作单；不适用于 L2「新单」语义 |
| webhook 消费 | `apps/daemon/src/engine/intents/taxonomy.ts:292-325,330` | 只落 `delivered` 终态锚点；非工作单 |
| 平台写网关 | `apps/daemon/src/engine/tools/gated-platform.ts:78,323-325`；`runtime.ts:311`；`wire.ts:100` | 建单唯一合规出口（授权链+wkey+审计） |
| 既有建单位 | `engine/split/materialize.ts:195`、`engine/hrsync/hrsync.ts:251`、`engine/harvest/breaker.ts:31`、`engine/intents/taxonomy.ts:320,380,440`、`engine/intents/escalate.ts:299`、`engine/intents/drain.ts:134`、`engine/conversation/materialize.ts:134` | 均在 daemon 引擎内经注入 platform；L2 消费件应同路 |
| 控制面文件通道 | `control/channel/protocol.ts:2`、`paths.ts:15-23`、`file-io.ts:4-5,88,114,130`、`apps/daemon/src/control/stop-channel.ts:37,43,107-113`、`restart/channel.ts:35-41`、`hot-reload/channel.ts:13-24`、`assembly/serve/run.ts:555-565` | 请求/回执/`.consume`/lastSeenId kv；worker 写域不含 `control/`，owner/mode/lstat 防伪造；拍边界消费 |
| 授权/签名先例（仅参照，不复用） | `apps/daemon/src/assembly/serveconfig/signature.ts:6-8,104-108`（署名三值 person/control/system，非 HMAC）；`packages/api/src/signature.ts:1-17,105`（API 入站 hooks HMAC-SHA256+时间戳/nonce） | 审批签名另立域/版本与独立运行时密钥注册表（见 §2.1.4），**不复用** API hooks `signingSecret`；两者不可混作「签名先例」 |

## 2. 合规契约（L2）

### 2.1 建单前置条件（全部满足才可进入建单；任一不满足=fail-closed 不建）

1. **L1 triage=`adopt`**：`triage-<date>.json` 条目 `verdict=adopt`（`schema_version=proposal-review-v1`），
   `priority∈{P0,P1,P2}`（`P3` 拒绝）；`pending-info`/`reject` 一律不建。
2. **验收标准完整**：`acceptance_criteria` = L1 review 补全 ∪ L0 已有机读标准，按 `id` 合并（review 同 id 覆盖 L0）；
   合并结果非空，且每条 `id/check/evidence` 非空字符串、`id` 唯一合法；任一条非法即拒，不静默丢弃。
3. **L0 记录一致**：L0 JSONL 含同 `proposal_id`，`title/source_report/dedupe_key` 与 triage 一致；
   `source_report` 为相对公司目录 POSIX 路径，无绝对路径/盘符/反斜杠/`..`/控制字符，长度有界（防越界与宿主路径入仓）。
   凡进入输出/description 的字段（`approval.actor`、`triage.reviewer`、`scores[].reason`、`source_role`、
   `title/background/expected/rationale` 等）全部拒绝宿主路径并长度有界（含 CJK 紧邻路径边界），非法即拒。
4. **人工确认记录（审批文件）**：路径固定 `<companyDir>/control/proposal-import.approvals.json`
   （受控路径，不在 worker 写域）。顶层：`schema_version=proposal-import-approvals-v2`、
   `domain=studio-next/proposal-import/approval`、`signing_version=1`、非空受控名单 `signers[]`
   （每条 `{actor,role,key_id}`，actor 唯一）；针对该 `proposal_id` 恰一条 `decision=approve`，含：
   - `proposal_id`（与 triage/L0 一致）
   - `actor`（非空具名，trim 后 ≤128，无宿主路径）与 `role∈{lead,producer}`（制作人/Lead；ENG/评审不得代批）
   - **role 绑定名单/来源**：`actor/role/key_id` 必须与 `signers` 同一 actor 条目完全一致，否则拒
     `approval-role-unbound`（role 不得仅自报）。dry-run/L0/L1 只记录并校验该名单一致；
     daemon 消费时须再以运行时密钥注册表（keyId→secret+actor+role）复核后才采信
     （最小 L2：dry-run 校格式/字段绑定/名单一致，daemon 校密钥）。
   - **外部审批人**：`role` 为 `lead` 或 `producer` 时，actor 由受控审批密钥文件
     （`key.actor`/`keyId`/HMAC）与 `signers` 名单绑定即可，**不要求**存在于公司名册 `people[]`；
     若 actor 恰在名册也不影响。公司名册校验仅适用于非 `lead`/`producer` 角色（当前不存在；若未来新增）。
     仍须拒绝：key 不匹配、role 不匹配、keyId 未知、签名坏、actor 未在 `signers` 或 keys。
   - `approved_at`（ISO-8601 带时区时刻）
   - `approved_content_hash`：对 `{proposal_id,title,source_report,priority,dedupe_key,acceptance_criteria}`
     的规范 JSON（键排序、无额外空白）取 sha256，与脚本重算值一致
   - `signature_alg='hmac-sha256'`、`key_id`（`^k-[0-9a-f]{16}$`）、`signature`（64hex）：
     签名为 `HMAC-SHA256(secret[key_id], 规范串)`；**规范串** =
     `studio-next/proposal-import/approval/v1\n` + canonical JSON
     `{"actor":<trim>,"approved_at":…,"approved_content_hash":…,"proposal_id":…,"role":…}`
     （域分隔+版本，绑定 `proposal_id + approved_content_hash + actor + role + approved_at`）。
   - **密钥来源/轮换/校验**：审批密钥来自 daemon 运行时注入的独立密钥注册表（keyId→secret，
     仅运行时注入/受控 secret 文件，不入仓、不进公司目录、不写日志与输出）；**不得复用** API
     入站 hooks 的 `signingSecret`。轮换支持多 active keyId：新审批用新 keyId，旧 key 仅在宽限期
     验证既有审批；未知/过期 keyId 一律 fail-closed（`invalid-approval-key`/`unknown-approval-key`）；
     验签用 `timingSafeEqual` 常量时间比较，只记录 key_id 不记录 secret。dry-run 不读密钥、不验签
     （`signature_verified=false`/`verification=deferred-to-daemon`），只校验域/版本/格式/五字段
     绑定/名单一致与内容 hash，不伪称已验证。
   - **文件安全**：daemon 读取前 `lstat`：必须常规文件（非符号链接）、uid=daemon 运行属主、
     mode 禁组/其他写（建议 0600，`(mode & 0o022)===0`）、大小有界，且解析后路径 containment 在
     `<companyDir>/control/`；dry-run 做常规文件/非符号链接/属主/禁组其他写校验。
5. **去重未命中**：`proposal_id` 与 `dedupe_key` 均未出现在 `daemon_kv` 已建索引（dry-run 用只读 `--seen <file>`
   模拟），且批内无重复 `proposal_id`/`dedupe_key`/审批记录。
6. **开关**：默认 `proposalAutoCreate=false`、`proposal.import.enabled=false`、`proposalProgram.l2=false`；
   `proposalAutoCreate` 为枚举 `false|canary|on`（默认 `false`；兼容 YAML bool `false`；bool `true`/`'true'`/
   未知串在配置解析期 `CONFIG_INVALID` 拒启，不再「置 true 不动作」）。L2 人工消费条件 =
   `proposalProgram.enabled=true && proposalProgram.l2=true && proposal.import.enabled=true` 且
   `proposalAutoCreate` 为合法枚举（`false|canary|on`；L2 人工路径不因 L3 开启而放宽，仍必须签名审批；
   kill 在消费时检查）。L3 自动建单另由 `canary|on` 与 `proposalProgram.autoCreateDailyCap`/`proposalL3.*` 约束。
7. **kill switch**：`daemon_kv proposal.kill=1` 热生效（消费前检查）。仅明确 `false`/缺省视为未置位；
   `true` 或任意未知/真值态（非布尔/字符串等）一律 fail-closed 停机（不得只判 `===true`/`mode==='killed'`）；
   daemon 侧读取失败/未知 kill 值同样不动作。CLI dry-run 支持 `--kill-switch`/`PROPOSAL_KILL` 同语义
   （输出 `mode=killed`，不写 `--out`；`PROPOSAL_KILL` 非空且非 `0`/`false` 均按停机处理）。
8. **日帽**：人工建单 P0≤1/日、P1≤2/日（沿用 program §5，可调小，默认值写入配置）。daemon 消费前
   按台账/已建索引统计当日已建 P0/P1 数，超限拒绝/排队不自动绕过；dry-run 输出 `dailyCaps`
   与 `counts.candidatesByPriority` 供 daemon 计数核对。

### 2.2 建单动作边界

- 初始状态=`新单`；**不自动 approve/assign/派工/合并/部署/关单/改单**；建出的单走正常
  `DISPATCH→GATE_PASS→QA_PASS→CLOSE`（四要件/QA/独立 verifier 不降级）。
- 建单 payload（字段语义；daemon 实现时映射到既有网关 `issues.create`）：
  - `title` = `[提案] <proposal_id> <title>`
  - `description` 含固定块：背景、期望、验收标准 JSON 块、来源报告、去重键、评审摘要（reviewer/rationale/总分），
    并**必含**机器可读验收标记块 `<!-- acceptance: {"criteria":[...],"risk_level":"low|medium|high","verification_mode":"code"} -->`
    （`criteria`=最终合并判据，每项 id/check/evidence 非空；`risk_level` 取 triage 项 risk_level，缺省 `medium`；
    `verification_mode` 缺省 `code`）。缺该块/坏 JSON/空 criteria 会被派发入口验收闸 `evaluateDispatchAcceptance`
    在 `acceptanceEnforce: enforce` 下以 `ACCEPTANCE_BLOCKED` 拒派（task-39）。
  - `type='task'`、`initialState='新单'`、`level=0`；不传 assignee/approve 类指令。
    必须带 `level=0`：`task` 是保留词无 `T:task` 类型流，缺 level/level=1 时 `resolveTicketFlow` 解析失败→NOOP_UNKNOWN_FLOW 永不派发；不改变不 assign/approve 语义。
  - `level=0` 使 `task` 经等级回退落入 L0 流（`resolveTicketFlow('task',0)`→L0，首态=新单）。
- **幂等**：键=`sha256(company | normalized(source_report) | proposal_id | normalized(title))`
  （沿用 `scripts/ops/proposal-capture.mjs:51-55`；`--company` 给定时 dry-run 重算校验）。
  索引沿用 `daemon_kv` 既有键：`proposal.seen.<dedupe_key>`（`{state, issue_id?, triage_ref, decided_at, actor}`）
  与 `proposal.<proposal_id>` 映射；建单前查索引+票据描述 `proposal_id` 二次校验；
  **网关成功后才写索引；失败不写索引、不吞错**，下拍重试仍按同键幂等。
- **并发**：daemon 单写者顺序消费；请求带 `id`，消费后原子改名 `proposal-import.request.json.consume`，
  `daemon_kv proposal.import.lastSeenId` 去重（与 `stop.lastSeenId` 同款，
  `apps/daemon/src/control/stop-channel.ts:37,43,107-113`），
  并加消费互斥（同一拍只跑一次）。手工并发写请求由请求 `id`+消费改名兜底。
- **审计留痕（不新增 schema/事件词）**：建单成功后在新建单上落既有 `PATROL` note
  （先例 `apps/daemon/src/engine/intents/taxonomy.ts:330`），记录
  `proposal_id/dedupe/triage/actor/approved_at/content_hash`（note 清洗、长度有界）；
  拒绝/跳过/失败写既有日志与报告文件（或 `daemon_kv` 既有键），不含原始坏行、密钥、宿主绝对路径。
  如确需新事件词，另走提案批，本单不扩。

## 3. 状态机

```
report/plan.md ─(L0 capture)→ collected
  ─(L1 review)→ triaged(adopt|pending-info|reject)
  ─(人工确认 approvals; content_hash+signature)→ approved
  ─(daemon 消费 control/proposal-import.request.json; 开关开且 kill 未置位; 幂等命中)→ ticket-created(初始态=新单)
  ─(既有正常流程)→ dispatched(DISPATCH)→ gate-passed(GATE)→ qa-passed(QA)→ closed(CLOSE)
旁路：parse-error / pending-info（补料续评）/ reject（登记键）/ killed（未建单终止，已建单留人工）
```
- 每次迁移落既有事件/报告/kv；`reject`/`pending-info` 也登记键防重复；已建单不因回滚删除/关闭。

## 4. 回滚与风险

- **回滚**：关 `proposal.import.enabled`（或 `proposalProgram.l2=false` / 总闸 `enabled=false`）即停新导入；
  热改配置/kv 即可，无需改代码/重启（如需重启另单）；已建单不删不关，索引保留可查；在途单按正常流程收口；
  dry-run 工具无状态、随时可停。
- **风险与缓解**：
  - 重复建单：索引前后查 + 描述 `proposal_id` 二次校验 + 网关幂等键；失败不写索引可安全重试；并发用单写者+lastSeenId。
  - 伪造审批：`control/` 不在 worker 写域（`control/channel/file-io.ts:4-5`），owner/mode/lstat；
    内容 hash 绑定批准内容；HMAC-SHA256 域/版本规范串签名消费时验签；actor/role/keyId 绑受控名单
    与运行时密钥注册表（不复用 API hooks `signingSecret`）；内容变更即 hash 失配拒绝。
  - 路径越界/宿主路径：`source_report` 词法白名单（相对 POSIX、无 `..`/盘符/反斜杠/控制符）；daemon 消费时再做根目录 containment；
    输出不回显宿主绝对路径。
  - 并发：单写者、拍边界串行、请求 id + 消费改名 + `proposal.import.lastSeenId` 去重、建单互斥。
  - 噪声/误建：默认全关 + 人工确认 + P0–P2 限制 + 验收强制 + 日帽（P0≤1、P1≤2，沿用 program §5）+ kill switch。

## 5. dry-run 工具（本单交付，只读）

- `scripts/ops/proposal-import.mjs`：
  - 输入：`--triage <triage-<date>.json>`、`--l0 <l0.jsonl>`（别名 `--in`）、可选 `--approvals <file>`
    （生产路径 `<companyDir>/control/proposal-import.approvals.json`，dry-run 校验常规文件/非符号链接/属主/禁组其他写）、
    可选 `--seen <file>`（只读已建键/ID 清单）、可选 `--company <name>`（重算 dedupe_key）、可选 `--out <file>`；
    `--kill-switch` / `PROPOSAL_KILL=1` 热停。
  - 行为：仅读文件；校验 §2.1 全部条件（审批域/版本/格式/五字段绑定/名单一致、全字段宿主路径拒绝
    与长度有界、kill 未知态 fail-closed）；生成拟建 ticket payload 与拒绝/跳过留痕；
    默认 stdout JSON（`--out` 才原子写该文件）；不写平台/台账/daemon_kv/公司目录/输入文件；不联网、不调模型、不读密钥。
  - 输出 `schema_version=proposal-import-dry-run-v1`，恒带 `dryRun=true`、`proposalAutoCreate=false`、
    `proposalImportEnabled=false`、`dailyCaps`（P0:1/P1:2）与 `counts.candidatesByPriority`；候选
    `status=would-create`，含 `ticket` 与 approval 摘要（`key_id/signing_domain/signing_version`，
    `signature_verified=false`，验签明确标 `deferred-to-daemon`）。
  - 拒绝原因码：`unconfirmed`、`not-adopt`、`missing-acceptance-criteria`、`invalid-acceptance-criteria`、
    `invalid-source-report`、`host-path-detected`、`field-too-long`、`duplicate-proposal-id`、
    `duplicate-dedupe-key`、`duplicate-approval`、`approval-content-hash-mismatch`、
    `missing-approval-signature`、`invalid-approval-key`、`invalid-approval-signature-alg`、
    `approval-role-unbound`、`invalid-scores` 等；
    已建命中记 `skipped`/`already-created`；L0 坏行记 `inputErrors`（只记行号/原因，不回显原文）。
  - 退出码：0=成功（含拒绝/跳过留痕）；1=输入/运行失败或开关不安全（如输入声明 `proposalAutoCreate=true`）；2=用法错误。
  - 确定性：输出按 `proposal_id`/原因排序，无时间戳/无 cwd/无宿主绝对路径，同输入逐字节一致。
- `scripts/ops/proposal-import.test.mjs`（`node --test`）：覆盖确认/adopt/验收合并完整/未确认/非 adopt/缺验收/重复/坏字段/越界/全字段宿主路径与长度/审批 hash+签名契约+名单/keyId+lstat/kill 未知态/日帽计数/只读与确定性。

## 6. 落地步骤（≤4 步）、工时与制作人批复点

1. **本单（已完成）**：设计文档 + dry-run 工具 + 自测；零写面。预估 0.5 人日（已投入）。
2. **制作人批**：确认 §2 契约、control 请求/审批文件字段与签名机制（审批独立域名+版本与运行时注入
   密钥注册表，不复用 API hooks `signingSecret`，不新增 schema/事件词/契约）、L2 开关默认全关、
   日帽与 kill switch；批准后方可立 daemon 消费实现单。
3. **实现单（另立，不在本单）**：加 `control/proposal-import` 请求读写/拍边界消费/kv 索引/网关建单/审计 note/审批验签，
   默认关；单测+集成（fake platform）覆盖幂等/失败不写索引/越界/伪造/kill/开关关零调用。预估 1–1.5 人日。
4. **启用与观察**：默认关上线 →（制作人书面批准）开 `proposal.import.enabled` 小流量人工确认 1 张 → 抽检
   `新单` 可被正常流程消费、无重复/无越权；≥2 周后再评 L3。回滚：关开关、保留索引/已建单。

**需制作人批的点（仅必要）**：① 采用 control 文件通道而非独立 job/外部 API（§0）；② approvals 审批签名
独立域/规范串+受控名单+独立运行时密钥注册表（不复用 API hooks signingSecret）；dry-run 不验签只校验格式/
字段绑定/内容 hash（§2.1.4）；③ 首次开启 L2 建单开关与首张单。其余按 program §12 已批默认执行。

## 7. 不做什么（硬边界）

- 不在本单实现 daemon 消费、建单、改单、关单、派工/assign/approve、合并、部署、重启；不改生产 yaml/契约/schema/事件词；
  不写平台/台账/`daemon_kv`/公司目录；不读取或写入密钥/凭据；不 commit/push/部署；不新增宿主绝对路径。
- dry-run 不冒充已验签、不冒充已建单、不把 triage 分数当验收结论；未确认/非 adopt/缺验收/越界一律拒绝并留痕。

## 8. 实现映射（task-223；默认关，不启用不部署）

> 本节记录 daemon 消费实现落点与本单未做项。**未改生产 yaml/台账/平台/契约/schema/事件词；未启用、未部署、未建单。**

> 建单 payload 固定带 `level=0`（`task` 保留词无类型流，缺省会 NOOP_UNKNOWN_FLOW；不改变不 assign/approve 语义）。

### 8.1 代码落点

| 关注点 | 文件 |
|---|---|
| 类型/常量/开关/kv 键/请求与回执形状 | `apps/daemon/src/control/proposal-import/types.ts` |
| 控制面通道复用（原子写/分类读/lstat 安全读/消费改名 `.consume`/回执） | `apps/daemon/src/control/proposal-import/channel.ts` |
| 请求/triage/L0 校验、验收按 id 合并、内容 hash、HMAC-SHA256 验签、名单/外部审批人绑定/keyId/时刻、描述渲染 | `apps/daemon/src/control/proposal-import/validation.ts` |
| 拍边界消费：四重开关、kill fail-closed、幂等索引、日帽、网关建单、失败不写索引、PATROL note | `apps/daemon/src/control/proposal-import/consumer.ts` |
| serve 装配适配（Ledger→最小 store；默认关返回 undefined） | `apps/daemon/src/control/proposal-import/serve-wire.ts` |
| 配置缺省/解析（点号扁平键；缺省全关） | `apps/daemon/src/assembly/serve/config-types.ts`、`config.ts` |
| 拍边界接线（`proposalImport?.check()`；运行时密钥表注入 opts） | `apps/daemon/src/assembly/serve/runtime.ts`、`run.ts`、`runtime-types.ts` |
| 审批密钥受控文件装载（lstat/属主/禁组其他写/格式校验；默认关零读取；开闸缺失=fail-closed 拒启） | `apps/daemon/src/control/proposal-import/approval-keys.ts`、`serve-wire.ts` |
| 测试（28 例） | `apps/daemon/test/v2/control/proposal-import.test.ts`（21 例）、`proposal-import-wiring.test.ts`（7 例） |

**验收标记块形状（§2.2，必含）**：

```text
<!-- acceptance: {"criteria":[{"id":"A1","check":"...","evidence":"..."}],"risk_level":"low","verification_mode":"code"} -->
```

- `criteria`：最终合并判据（L0 ∪ review，按 id 合并）原样写入，非空数组，每项 `id/check/evidence` 非空；
- `risk_level`：取 triage 项 `risk_level`（`low|medium|high`），缺省 `medium`；signoff 由 risk 推导
  （low→lead-verifier / medium→eng0 / high→producer）；
- `verification_mode`：固定 `code`；
- 由 `apps/daemon/src/control/proposal-import/validation.ts:buildDescription` 生成；缺块/坏 JSON/空 criteria
  将使派发入口验收闸（`apps/daemon/src/engine/acceptance/index.ts:parseAcceptanceCriteria`）在 enforce 下拒派
  `ACCEPTANCE_BLOCKED`。既有「## 验收标准」JSON 块保留。

### 8.2 配置键（daemon.yaml 全景；缺省=关；密钥/名单不入 yaml）

| 键 | 类型 | 缺省 | 说明 |
|---|---|---|---|
| `proposalProgram.enabled` | bool | `false` | 提案程序总闸 |
| `proposalProgram.l2` | bool | `false` | L2 子闸 |
| `proposal.import.enabled` | bool | `false` | L2 建单通道开关 |
| `proposalAutoCreate` | `false\|canary\|on`（YAML 裸/引号 `false` 均归一 `false`） | `false` | L3 三档开关；L2 人工面只要求合法枚举（不再绑定 `===false`）；bool `true`/`'true'`/未知串=`CONFIG_INVALID` 拒启（有意变更）；L3 自动由 `canary/on` 开启 |
| `proposalProgram.autoCreateDailyCap` | int 0..3 | `3` | L3 自动建单全局日帽（canary 仍硬 ≤1、on ≤3；0=禁自动） |
| `proposalL3.trigger` / `runAfter` / `timezone` / `settleSeconds` / `graceMinutes` / `maxLagDays` / `domainAllowlist` | 见 l3 §5 | `posts`/`09:00`/本地/`60`/`60`/`3`/允许枚举 | L3 触发/时区/稳定等待/迟到窗口/白名单（非法值 `CONFIG_INVALID` 拒启） |
| `proposalImport.p0DailyCap` / `proposalImport.p1DailyCap` | int 0..100 | `1` / `2` | 人工建单日帽（可调小/0 禁止） |
| `proposalImport.requestFile` | 安全文件名 | `proposal-import.request.json` | `<rootDir>/control/` 下请求文件名（不得含路径/`..`） |
| `proposalImport.approvalsFile` | 安全文件名 | `proposal-import.approvals.json` | `<companyDir>/control/` 下审批文件名（固定审批路径默认值） |
| `proposalImport.approvalKeysFile` | 路径 | （无） | **受控审批密钥文件**路径（绝对路径或相对 `rootDir`）；只放 keyId/secret/actor/role/expiresAt，密钥本体不入仓/日志；env `STUDIO_PROPOSAL_IMPORT_APPROVAL_KEYS_FILE` 可覆盖此键 |

**审批密钥受控源（非 yaml 密钥本体）**：受控密钥文件须为常规文件（非符号链接）、属主=daemon 运行用户、禁组/其他写
（0600；与审批文件同级 lstat 校验）、大小 ≤64KiB；JSON 形状：

```json
{
  "schema_version": "proposal-import-approval-keys-v1",
  "keys": [
    { "keyId": "k-0123456789abcdef", "secret": "<32+ 字节随机密钥>", "actor": "PRODUCER-0", "role": "producer", "expiresAt": 1790000000000 }
  ]
}
```

解析优先级：编程注入 `runServe(..., { proposalImportApprovalKeys })` / `buildServeRuntime` opts ＞ env
`STUDIO_PROPOSAL_IMPORT_APPROVAL_KEYS_FILE` ＞ yaml `proposalImport.approvalKeysFile`。**默认关时零文件读取/零日志**；
四重开关全开（`proposalAutoCreate=false`）但未注入密钥、文件缺失/格式坏/权限过宽/属主不符/符号链接时，
装配期 `CONFIG_INVALID/proposal-import-approval-keys-*` **拒启**（fail-closed，不静默降级为空表）；错误与日志只报
原因/把数，不含密钥、keyId 或宿主路径。`ProposalApprovalKey = { keyId, secret, actor, role: 'lead'|'producer', expiresAt? }`；
审批 `signers[]` 必须与运行时密钥表同 actor/role/key_id 一致；**Lead/制作人为外部审批人**，actor 由受控
密钥+signers 绑定即可，公司名册非必需（名册内 actor 仍可）；名册校验仅适用于非 lead/producer 角色
（`approval-actor-not-in-roster`）。

### 8.3 请求文件形状（ops 输入约定）

`<rootDir>/control/proposal-import.request.json`（原子写；0600；owner=daemon 属主；禁组/其他写）：

```json
{
  "id": "req-<唯一id>",
  "proposal_id": "PROP-YYYYMMDD-NN",
  "triage_file": "reports/proposals/triage-YYYY-MM-DD.json",
  "l0_file": "reports/proposals/l0.jsonl",
  "requestedAt": 1790000000000
}
```

`triage_file`/`l0_file` 为相对 `companyDir` 的 POSIX 安全路径（禁绝对/盘符/反斜杠/`..`/控制符），解析后 containment
在 `companyDir` 内；审批文件固定 `<companyDir>/control/proposal-import.approvals.json`（v2 契约同 §2.1.4）。
消费结果：成功/终态拒绝写 `proposal-import.result.json`、请求改名 `.consume`、`daemon_kv proposal.import.lastSeenId`
去重；网关失败不写索引/不消费请求，下一拍同键重试；成功先写 `proposal.seen.<dedupe_key>` 与 `proposal.<proposal_id>`
（JSON 含 `state/issue_id/triage_ref/decided_at/actor/priority/...`），再落 lastSeenId/消费请求，并在新单落既有
`PATROL` note（`intent=proposal-import;class=proposal;proposal=...;dedupe=...;triage=...;actor=...;approved_at=...;content_hash=...;key_id=...`，不含 `job=`/密钥/宿主路径）。

### 8.4 启用前检查单（全部满足才可申请启用；本单不执行）

- [ ] 制作人书面批准首次启用 L2 与首张单（§6 批复点②③）。
- [ ] 受控秘密源生成审批 HMAC 密钥（独立于 API hooks `signingSecret`），写入 0600 受控密钥文件（属主=daemon，
      禁组/其他写），经 env `STUDIO_PROPOSAL_IMPORT_APPROVAL_KEYS_FILE` 或 yaml `proposalImport.approvalKeysFile`
      （或编程注入 `proposalImportApprovalKeys`）接线；名单 `signers[]`（actor/role/key_id）与运行时密钥表
      一致（Lead/制作人为外部审批人，无需公司名册工号；名册内 actor 仍可）；轮换/宽限期（`expiresAt`）已演练；
      开启但缺密钥/文件坏须启动拒启（fail-closed）。
- [ ] 审批文件位于 `<companyDir>/control/proposal-import.approvals.json`，属主=daemon 运行用户，权限 `0600`（禁组/其他写）。
- [ ] 已修复启用前阻塞：原实现要求 actor ∈ 公司名册 `people[]`，但 Lead/制作人为外部审批人、公司名册
      （29 人）无 LEAD/PRODUCER 工号，开闸后无法审批/建单；修法=lead/producer 仅由受控密钥+signers 绑定
      （名册内 actor 仍可，非 lead/producer 角色才查名册），并补齐外部/名册内通过及未知 actor/错 key/role
      不匹配/坏签名拒绝测试（§2.1.4）。
- [ ] 已跑通：新测试 26 例（`proposal-import.test.ts` 19 例 + `proposal-import-wiring.test.ts` 7 例）、
      `vitest.v2.config.ts` 相关测试、`tsc --noEmit`、`node scripts/guards/boundaries.mjs`、
      `node scripts/ops/precommit-gate.mjs` 全部 exit 0。
- [ ] `daemon_kv proposal.kill` 未置位且语义演练（未知态 fail-closed）；`proposalAutoCreate` 确认为合法枚举
      （仅 L2 人工时保持 `false`；L3 启用按 l3 文档另批）。
- [ ] 生产 yaml 启用键变更走单独批准单（本单只改代码/测试/文档，不动生产 yaml）。

### 8.5 canary 步骤（待批准后执行；本单不执行）

1. 默认关上线（新代码 + 生产配置保持缺省；不启用）。
2. 注入审批密钥/名单（运行时秘密源），确认日志无密钥/宿主路径。
3. 制作人批准后仅开：`proposalProgram.enabled=true`、`proposalProgram.l2=true`、`proposal.import.enabled=true`
   （`proposalAutoCreate=false` 或合法枚举保持不触发 L3 自动；L2 密钥装载条件为 L2 面条件
   `program.enabled && l2 && import.enabled`，不绑定 `proposalAutoCreate===false`），先以
   `proposalImport.p0DailyCap`/`p1DailyCap` 收紧帽（如 P0=1/P1=1）。
4. 写一张人工确认请求（单 proposal_id），拍边界消费后抽检：新建单 `type=task`/初始态=`新单`、无 assignee/无 approve、
   描述含 proposal_id/验收 JSON、有 PATROL note、`proposal.seen.*`/`proposal.<id>` 索引已写、请求已改名 `.consume`。
5. 同请求重放/同键重复请求应为 `already-created` 跳过，不产生第二张单；失败场景（坏签名/未知 keyId/权限过宽/缺验收/
   超日帽）均应拒绝且零建单。
6. 观察 ≥2 周（可先 1 张）：核对新单进入正常 `DISPATCH→GATE→QA→CLOSE` 流程、无重复/无越权、指标正常后再评估扩量/L3。
7. L3 自动建单启用另走 `docs/quality/proposal-import-l3.md`（`proposalAutoCreate=canary|on` + L2 交叉闸 +
   `proposalL3.*`，默认关；启用前先 dry-run `scripts/ops/proposal-auto.mjs` 并经制作人批准）。

### 8.6 回滚

- **立即热停（无需重启/不改代码）**：`daemon_kv proposal.kill=1`（daemon 消费前检查，未知态同样 fail-closed 停机；
  已建单/在途单不动、不删不关；索引保留可查）。恢复需明确置 `false`/缺省并获批准。
- **开关层关闭（下次启动生效）**：`proposal.import.enabled=false`（或 `proposalProgram.l2=false`/总闸 `enabled=false`）；
  本实现配置在启动装载，热关配置键需重启（重启另单批准，不在本单）。
- **已建单**：不自动删除/关闭，保留 `proposal_id` 与索引，人工处置；在途单按正常流程收口。
- **本单未完成项**：未改生产 yaml/台账/平台/契约/schema/事件词；未启用/未部署/未建单/未改单；未新增事件词
  （审计复用 `PATROL`）；配置热重载未接入（仅 kill 热生效），如需热改开关另立单。
