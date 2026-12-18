# L2 建单桥（dry-run）独立核证报告（task-222 / commit b9090b86）

- 核证对象：`docs/quality/proposal-import-l2.md`（146 行）、`scripts/ops/proposal-import.mjs`（570 行）、
  `scripts/ops/proposal-import.test.mjs`（370 行）。`b9090b86` 仅改 test 一行（宿主路径 fixture 改运行时拼接）；
  特性主体在父提交 `1edb6723`，核证按 `b9090b86` 树内容执行。
- 方式：只读源码/文档对照 + 命令复跑 + 12-18 triage 回放；只写本报告，未改代码、未 commit/push。
- 判定：**有条件通过＋必改 4 项**。dry-run 与设计方向可采、核心 fail-closed 成立，但审批签名契约、宿主路径
  全字段 fail-closed、日帽/未知 kill 态、文档引用须在启动 daemon 消费实现前收口。

## 1. 路径调研与推荐路径（核证点 1）

- 逐条对照成立：`packages/api/src/routes/requests.ts:17` + `intake.ts:195,297` 确为意图入队不建单；
  `taxonomy.ts:292-325,330` webhook 只落 `delivered` 终态锚点且恒走回收；`gated-platform.ts:78,323-325`，
  `assembly/serve/runtime.ts:311`、`assembly/platform/wire.ts:100` 为平台写唯一合规出口；
  `control/channel/protocol.ts:2`、`paths.ts:15-25`、`file-io.ts:4-5,88,114,130`、`restart/channel.ts:35-41`、
  `hot-reload/channel.ts:13-24`、`control/stop-channel.ts:30-43`、`assembly/serve/run.ts:555-565` 证明控制面文件通道
  的原子写/owner+mode+lstat/消费改名/`lastSeenId` 均为既有机制；`taxonomy.ts:330` 确为 PATROL note 先例。
- 推荐「`control/` 文件请求 → daemon 拍边界 → `wireGatedPlatform`/wkey 建单」不绕单写者/wkey、不直连平台，
  不新增平台 schema/事件词（approvals/request 属 ops 文件格式，待制作人批，doc `:22-23` 已声明）。
- 未见更简合规旁路：`control/ops/landing.ts` 只做 PORT-OPS 记录面，不建单；API 四槽只落意图；独立 job 会持凭据
  或只能 dry-run，不推荐理由成立。`stop-channel.ts` 实际位于 `apps/daemon/src/control/stop-channel.ts`（见 MF-4）。

## 2. 契约与安全性（核证点 2）

- 实测一致：仅 `verdict=adopt` + `priority∈P0–P2`（P3 实测拒 `invalid-priority`）+ 验收 `review∪L0` 合并非空合法
  + 人工确认 `proposal_id/actor/role(lead|producer)/approved_at/hash/signature 格式` 才产 `would-create`
  （`proposal-import.mjs:384-456`）；`ticket.initialState='新单'`、`type='task'`，无 assignee/approve 字段（`:466-471`）。
- fail-closed 实测：无 approvals → 5 条全 reject（02/03 `unconfirmed`，01/04/05 `not-adopt`）；非 adopt 即使带审批
  也不建；decision=reject → `approval-not-approved`；重复 pid/key/审批、hash 失配、缺签名、坏角色/时刻均拒；
  seen 命中 → `already-created` 不产 payload。默认输出 `proposalAutoCreate=false/proposalImportEnabled=false`。
- 设计边界（本单未实现、不可核）：幂等索引 `proposal.seen.<key>`/`proposal.<id>`、网关成功后写索引、失败不写索引、
  并发消费互斥、PATROL note 落单、日帽计数、`daemon_kv proposal.kill=1` 热生效——`doc §2.2/§3/§6` 明确留给实现单。
- **缺口**：审批签名只校验 64hex 格式（`:433-435`），未定义签名串/域分离/密钥名与轮换/keyId，且 hash 未绑定
  `actor/role/approved_at`（`:63-72`）；approvals 文件路径、权限/属主、存放位置未定（MF-1）。`doc §4` 只提日帽，
  未列入 §2.1 前置条件（MF-3）。

## 3. dry-run 实跑（核证点 3）

- `node --test scripts/ops/proposal-import.test.mjs` → **12 pass / 0 fail / 0 skip / 0 todo**。
- `node scripts/ops/precommit-gate.mjs` → **PASS 2/2，exit 0**（可选 typecheck/boundaries 未启，输出已明示）。
- 12-18 回放：仓内无 `.AIWS` 原始 L0/plan（无法核项），用真实 `triage-2026-12-18.json` 元数据 + triage 内
  review 验收重构 L0（`acceptance_criteria=[]`）执行：
  - 无 approvals：`triageItems=5, candidates=0, rejected=5`（02/03 `unconfirmed`，01/04/05 `not-adopt`）。
  - 仅批 02：`candidates=1`；payload 标题 `[提案] PROP-20261218-02 …`、`initialState=新单`，description 含
    A1–A5 完整验收 JSON 块、`source_report`、`dedupe_key`；`signature_verified=false`/`deferred-to-daemon`；
    未批的 03 → `unconfirmed`，非 adopt 三条拒。确定性复跑逐字节一致（单测 `:349-370`）。
- 只读性：`proposal-import.mjs` 仅 import `node:fs/crypto/path/process/url` 与 `proposal-capture.mjs` 的纯 `dedupeKey`；
  grep 无 `fetch/http/spawn/child_process/sqlite/platform`；唯一写路径是显式 `--out` 原子写（`:319-330,556-558`），
  kill-switch 时不写 `--out`（`:542-547`）。测试用目录前后快照证输入零改。
- **实测 fail 缺口**：把运行时拼接的宿主绝对路径放入 `approval.actor`，输出仍 `candidates=1` 且该路径进入
  description/stdout（`hasHostPath` 只扫 L0 四项与 triage 的 title/source_report/rationale，见 `:177,:398`），
  违反 doc `:105-106,:126,:145`「输出无宿主绝对路径」。`triage.reviewer`、`scores[].reason`、`source_role` 同类未扫（MF-2）。

## 4. 测试真实性、一致性与抽 4 处源码对照（核证点 4）

- 12 测试无 `.skip/.only/.todo`、无空断言；覆盖确认/adopt/验收合并/未确认/非 adopt/缺验收/重复/越界/审批 hash+签名+
  角色+时刻+重复/kill/不安全开关/确定性+只读；`spawnSync` 仅测试进程调 CLI，不进生产路径。
- 文档↔实现基本一致（原因码、退出码、输出 schema、`--in` 别名、`--company` 重算、确定性排序、seen 格式）；
  测试与实现一致。三脚本均 <600 行（570/370/146）。
- 抽 4 处源码对照：① `proposal-import.mjs:384-400` adopt/P3/去重/路径前置；② `:422-456` 审批+验收合并+hash；
  ③ `:458-490` seen 跳过与 payload/description；④ `:535-570` 参数/kill/退出码/只读写面。另对照 `:136-179` L0 校验、
  `:219-227` approvals 顶层 schema、`:182-217` seen 解析（含 `proposal.seen.` 前缀）。
- 文档引用精度：program `:50-60/:93-99/:118-123/:142-149/:176-185` 与 11-16 提案 `:46-57/:58-85` 核对正确；
  `doc §1:34` 把 `serveconfig/signature.ts:8,108`（实为署名三值/身份，非 HMAC）与 API HMAC 并列为「签名先例」，
  易误导审批签名契约；`doc §1:33/:2.2:76` 的 `stop-channel.ts` 实际在 `control/stop-channel.ts`（MF-4）。

## 5. 必改清单与无法核项（核证点 5）

必改（须在 daemon 消费实现单立项前改文档并补 dry-run 校验/测试）：
1. **MF-1 审批签名契约**：明确签名原文规范串（至少绑定 `proposal_id + approved_content_hash + actor + role +
   approved_at`，加域分隔/版本）、密钥来源与 keyId/轮换、签名与审批文件路径/属主/mode/lstat 校验（建议
   `<companyDir>/control/proposal-import.approvals.json` 或等价受控路径，不放 worker 写域）；不得无说明复用
   API 入站 hooks 的 `signingSecret`。角色需绑定名册/来源（现 `role` 仅自报 `lead|producer`，`actor` 任意非空）。
2. **MF-2 宿主路径全字段 fail-closed**：对进入输出/description 的全部字段（`approval.actor`、`triage.reviewer`、
   `scores[].reason`、`source_role` 等）做宿主路径拒绝与长度有界，补测试；修正 CJK 邻接路径的边界匹配。
3. **MF-3 日帽与未知 kill 态**：把 P0≤1/P1≤2 日帽及计数来源写入 §2.1 前置（或明确 dry-run 输出计数供 daemon 用）；
   `killSwitch` 非 `true` 的未知/真值态按 doc §2.1.7 应显式拒/停（现仅 `===true`/`mode==='killed'`，`:339`）。
4. **MF-4 文档引用**：修正 `stop-channel.ts` 路径与 HMAC/署名三值引用，避免实现单照错位引文施工。

无法核项：
- 真实 12-18 L0/plan.md 不在本仓（`.AIWS` 为外部公司目录，本次环境未挂载），回放用 triage 元数据+review 验收
  重构 L0，不能证明原始 L0 的 `title/source_report/dedupe_key` 逐字段一致；须在宿主公司目录只读复跑。
- daemon 消费/验签/索引/幂等/失败不写索引/并发/kill 热生效/PATROL note/日帽均未在本 commit 实现，无法核。
- PR-1/制作人身份独立性、签名密钥实际持有方与权限，仓内不可核。
