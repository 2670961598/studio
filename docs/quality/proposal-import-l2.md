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
| 控制面文件通道 | `control/channel/protocol.ts:2`、`paths.ts:15-23`、`file-io.ts:4-5,88,114,130`、`stop-channel.ts:30-43`、`restart/channel.ts:35-41`、`hot-reload/channel.ts:13-24`、`assembly/serve/run.ts:555-565` | 请求/回执/`.consume`/lastSeenId kv；worker 写域不含 `control/`，owner/mode/lstat 防伪造；拍边界消费 |
| 授权/签名先例 | `assembly/serveconfig/signature.ts:8,108`；`packages/api/src/signature.ts:1-17` | 署名三值/HMAC-SHA256+时间戳/防重放；审批文件签名沿用 HMAC 思路，密钥运行时注入、不入仓 |

## 2. 合规契约（L2）

### 2.1 建单前置条件（全部满足才可进入建单；任一不满足=fail-closed 不建）

1. **L1 triage=`adopt`**：`triage-<date>.json` 条目 `verdict=adopt`（`schema_version=proposal-review-v1`），
   `priority∈{P0,P1,P2}`（`P3` 拒绝）；`pending-info`/`reject` 一律不建。
2. **验收标准完整**：`acceptance_criteria` = L1 review 补全 ∪ L0 已有机读标准，按 `id` 合并（review 同 id 覆盖 L0）；
   合并结果非空，且每条 `id/check/evidence` 非空字符串、`id` 唯一合法；任一条非法即拒，不静默丢弃。
3. **L0 记录一致**：L0 JSONL 含同 `proposal_id`，`title/source_report/dedupe_key` 与 triage 一致；
   `source_report` 为相对公司目录 POSIX 路径，无绝对路径/盘符/反斜杠/`..`/控制字符，长度有界（防越界与宿主路径入仓）。
4. **人工确认记录（approvals 文件）**：针对该 `proposal_id` 恰一条 `decision=approve`，含：
   - `proposal_id`（与 triage/L0 一致）
   - `actor`（非空具名）与 `role∈{lead,producer}`（制作人/Lead；ENG/评审不得代批）
   - `approved_at`（ISO-8601 带时区时刻）
   - `approved_content_hash`：对 `{proposal_id,title,source_report,priority,dedupe_key,acceptance_criteria}`
     的规范 JSON（键排序、无额外空白）取 sha256，与脚本重算值一致
   - `signature`：审批文件签名（HMAC-SHA256 hex，`packages/api/src/signature.ts:1-17` 同族）；
     **daemon 消费时用运行时注入密钥验签**，dry-run 只校验存在/格式与内容 hash（不读密钥、不伪称已验证）。
5. **去重未命中**：`proposal_id` 与 `dedupe_key` 均未出现在 `daemon_kv` 已建索引（dry-run 用只读 `--seen <file>`
   模拟），且批内无重复 `proposal_id`/`dedupe_key`/审批记录。
6. **开关**：默认 `proposalAutoCreate=false`、`proposal.import.enabled=false`、`proposalProgram.l2=false`；
   L2 消费仅当 `proposalProgram.enabled=true && proposalProgram.l2=true && proposal.import.enabled=true
   && proposalAutoCreate=false` 才动作（L3 自动建单走另开开关，不混用本通道）。
7. **kill switch**：`daemon_kv proposal.kill=1` 热生效（消费前检查）；任一未知/缺失态=不动作。
   CLI dry-run 支持 `--kill-switch`/`PROPOSAL_KILL=1` 同语义 fail-closed（输出 `mode=killed`，不写 `--out`）。

### 2.2 建单动作边界

- 初始状态=`新单`；**不自动 approve/assign/派工/合并/部署/关单/改单**；建出的单走正常
  `DISPATCH→GATE_PASS→QA_PASS→CLOSE`（四要件/QA/独立 verifier 不降级）。
- 建单 payload（字段语义；daemon 实现时映射到既有网关 `issues.create`）：
  - `title` = `[提案] <proposal_id> <title>`
  - `description` 含固定块：背景、期望、验收标准 JSON 块、来源报告、去重键、评审摘要（reviewer/rationale/总分）
  - `type='task'`、`initialState='新单'`；不传 assignee/approve 类指令。
- **幂等**：键=`sha256(company | normalized(source_report) | proposal_id | normalized(title))`
  （沿用 `scripts/ops/proposal-capture.mjs:51-55`；`--company` 给定时 dry-run 重算校验）。
  索引沿用 `daemon_kv` 既有键：`proposal.seen.<dedupe_key>`（`{state, issue_id?, triage_ref, decided_at, actor}`）
  与 `proposal.<proposal_id>` 映射；建单前查索引+票据描述 `proposal_id` 二次校验；
  **网关成功后才写索引；失败不写索引、不吞错**，下拍重试仍按同键幂等。
- **并发**：daemon 单写者顺序消费；请求带 `id`，消费后原子改名 `proposal-import.request.json.consume`，
  `daemon_kv proposal.import.lastSeenId` 去重（与 `stop.lastSeenId` 同款，`stop-channel.ts:37-43`），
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
    内容 hash 绑定批准内容；HMAC 签名消费时验签；actor/role 白名单；内容变更即 hash 失配拒绝。
  - 路径越界/宿主路径：`source_report` 词法白名单（相对 POSIX、无 `..`/盘符/反斜杠/控制符）；daemon 消费时再做根目录 containment；
    输出不回显宿主绝对路径。
  - 并发：单写者、拍边界串行、请求 id + 消费改名 + `proposal.import.lastSeenId` 去重、建单互斥。
  - 噪声/误建：默认全关 + 人工确认 + P0–P2 限制 + 验收强制 + 日帽（P0≤1、P1≤2，沿用 program §5）+ kill switch。

## 5. dry-run 工具（本单交付，只读）

- `scripts/ops/proposal-import.mjs`：
  - 输入：`--triage <triage-<date>.json>`、`--l0 <l0.jsonl>`（别名 `--in`）、可选 `--approvals <file>`、
    可选 `--seen <file>`（只读已建键/ID 清单）、可选 `--company <name>`（重算 dedupe_key）、可选 `--out <file>`；
    `--kill-switch` / `PROPOSAL_KILL=1` 热停。
  - 行为：仅读文件；校验 §2.1 全部条件；生成拟建 ticket payload 与拒绝/跳过留痕；
    默认 stdout JSON（`--out` 才原子写该文件）；不写平台/台账/daemon_kv/公司目录/输入文件；不联网、不调模型、不读密钥。
  - 输出 `schema_version=proposal-import-dry-run-v1`，恒带 `dryRun=true`、`proposalAutoCreate=false`、
    `proposalImportEnabled=false`；候选 `status=would-create`，含 `ticket` 与 approval 摘要
    （`signature_verified=false`，验签明确标 `deferred-to-daemon`）。
  - 拒绝原因码：`unconfirmed`、`not-adopt`、`missing-acceptance-criteria`、`invalid-acceptance-criteria`、
    `invalid-source-report`、`host-path-detected`、`duplicate-proposal-id`、`duplicate-dedupe-key`、
    `duplicate-approval`、`approval-content-hash-mismatch`、`missing-approval-signature` 等；
    已建命中记 `skipped`/`already-created`；L0 坏行记 `inputErrors`（只记行号/原因，不回显原文）。
  - 退出码：0=成功（含拒绝/跳过留痕）；1=输入/运行失败或开关不安全（如输入声明 `proposalAutoCreate=true`）；2=用法错误。
  - 确定性：输出按 `proposal_id`/原因排序，无时间戳/无 cwd/无宿主绝对路径，同输入逐字节一致。
- `scripts/ops/proposal-import.test.mjs`（`node --test`）：覆盖确认/adopt/验收合并完整/未确认/非 adopt/缺验收/重复/坏字段/越界/审批 hash 与签名缺失/kill switch/只读与确定性。

## 6. 落地步骤（≤4 步）、工时与制作人批复点

1. **本单（已完成）**：设计文档 + dry-run 工具 + 自测；零写面。预估 0.5 人日（已投入）。
2. **制作人批**：确认 §2 契约、control 请求/审批文件字段与签名机制（复用运行时注入 HMAC 密钥，不新增 schema/事件词/契约）、
   L2 开关默认全关与 kill switch；批准后方可立 daemon 消费实现单。
3. **实现单（另立，不在本单）**：加 `control/proposal-import` 请求读写/拍边界消费/kv 索引/网关建单/审计 note/审批验签，
   默认关；单测+集成（fake platform）覆盖幂等/失败不写索引/越界/伪造/kill/开关关零调用。预估 1–1.5 人日。
4. **启用与观察**：默认关上线 →（制作人书面批准）开 `proposal.import.enabled` 小流量人工确认 1 张 → 抽检
   `新单` 可被正常流程消费、无重复/无越权；≥2 周后再评 L3。回滚：关开关、保留索引/已建单。

**需制作人批的点（仅必要）**：① 采用 control 文件通道而非独立 job/外部 API（§0）；② approvals 文件签名复用运行时注入
HMAC 密钥、dry-run 不验签只校验格式+内容 hash（§2.1）；③ 首次开启 L2 建单开关与首张单。其余按 program §12 已批默认执行。

## 7. 不做什么（硬边界）

- 不在本单实现 daemon 消费、建单、改单、关单、派工/assign/approve、合并、部署、重启；不改生产 yaml/契约/schema/事件词；
  不写平台/台账/`daemon_kv`/公司目录；不读取或写入密钥/凭据；不 commit/push/部署；不新增宿主绝对路径。
- dry-run 不冒充已验签、不冒充已建单、不把 triage 分数当验收结论；未确认/非 adopt/缺验收/越界一律拒绝并留痕。
