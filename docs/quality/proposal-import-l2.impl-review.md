# L2 daemon 控制面建单桥 独立实现复核（task-223 / commit b86bb9e4）

> 复核者：LEAD verifier（只读+只写本 review；未改代码/未 commit/push/部署）。
> 依据：`docs/quality/proposal-import-l2.md`（§2/§3/§4/§8）、`docs/quality/proposal-to-implementation-program.md` §2/§4/§5/§8/§12。
> 时间盒：30 分钟；复核对象 = `b86bb9e4`（13 文件，+1906/-18）。

## 0. 结论

**有条件通过 + 必改（默认关/未部署前提下无越权建单路径，可保持不启用；启用前须完成 §3 的 2 项必改）。**

- 建单唯一出口=`runtime.ts:308-315,323` 的 `enginePlatform`（`wireGatedPlatform` + outbound），
  consumer 仅调用注入的 `platform.issues.create`（`consumer.ts:316-321`），仍过 gated 网关签名/授权/围栏/writeMode
  （`engine/tools/gated-platform.ts:317-325`），未绕 wkey、未直连平台。
- 凭证面：审批验签 HMAC-SHA256 域/版本/五字段绑定/运行时密钥/名单/名册/keyId/过期/内容 hash 齐全
  （`validation.ts:67-94,364-418,509-521`）；缺密钥/未知 keyId/坏签名/权限过宽均 fail-closed；
  密钥与签名不落日志/note（`consumer.ts:46-54,350-354`，测试 `:404-405`）。
- 开关：默认四闸全关（`config-types.ts:391-393`），`proposalAutoCreate=true` 不可绕过
  （`serve-wire.ts:51-53`、`consumer.ts:158-159`）；`proposal.kill` 非 `false` 一律停机（`consumer.ts:33-36,166-176`）；
  配置启动装载、仅 kill 热生效，文档如实（`proposal-import-l2.md:264-270`）。

## 1. 重点核验（源码对照，≥5 处）

| # | 声明 | 源码核验 | 结果 |
|---|---|---|---|
| 1 | 建单走既有运行时注入/控制授权/网关 | `runtime.ts:308-315` 以 `enginePlatform` 注入；`gated-platform.ts:317-325` create 过 `gateCtl`+`execFenced`；`wireGatedPlatform` 含 authority/fence/writeMode | 符合 |
| 2 | HMAC 规范串=域/v1+canonical JSON(actor trim/approved_at/hash/proposal_id/role) | `validation.ts:67-81` 与 `types.ts:19-20`；测试用独立 `createHmac` 生成（`test:180-183,435-437`） | 符合 |
| 3 | 验签字段绑定/名单/名册/时刻/过期/keyId | `validation.ts:348-361,372-409`（signer↔key.actor/role↔roster↔expiresAt↔`timingSafeEqual`）；hash 先验 `:509-519` | 符合 |
| 4 | 审批/请求文件 lstat 常规文件/非符号链接/属主/禁组其他写/有界 | `channel.ts:101-118`；请求/审批 `requireNoGroupOtherWrite=true`（`consumer.ts:179,227`）；路径 containment `:209-213,223-226` | 基本符合（见 §4） |
| 5 | 开关+kill fail-closed | `config-types.ts:391-393`、`config.ts:375-386`；`consumer.ts:158-176`；测试 `:186-243,246-252` | 符合（见 §4-③） |
| 6 | 成功双索引+lastSeen+consume；失败不写索引可重试 | `consumer.ts:200-205,252-265,333-371`；测试 `:372-426`（失败无索引/未消费/下拍成功） | 符合 |
| 7 | 日帽 P0≤1/P1≤2 来自持久化索引 | `consumer.ts:76-93,290-305`；`serve-wire.ts:37-46` 读 `daemon_kv proposal.%`；测试 `:349-368` | 符合（UTC 日，见 §4） |
| 8 | PATROL 复用既有词，不新增 schema/事件词 | `consumer.ts:60-74,350-362`；`events.ts:140-174` 列集/枚举吻合；测试 `:397-405` | 符合 |
| 9 | 通道协议/消费改名/拍边界 | `channel.ts` 复用 `control/channel/protocol.ts`（原子写/`.consume`/回执）；`run.ts:528` 拍边界 `await proposalImport?.check()` | 符合 |
| 10 | 默认未启用无副作用 | `serve-wire.ts:51-53` 返回 undefined；`config.ts` 缺省关；`run.ts` 空转；测试 `:222-234` 零建单零索引 | 符合 |

## 2. 命令与测试证据（本机复跑，均 exit 0）

- `vitest run --config vitest.v2.config.ts apps/daemon/test/v2/control/proposal-import.test.ts`（经
  heavy-test-isolation）：**16/16 passed**（文件总数 16 例；另 3 文件共 48 tests passed）。
- 回归：`test/v2/control` + `gateway-wire`/`gateway-config`：**7 files / 91 tests passed**；
  `assembly/accept-release-shadow-config` + `security/seatbelt-config` + `ops/ops-runtime`：**3 files / 30 tests passed**。
- `tsc --noEmit`：exit 0；`node scripts/guards/boundaries.mjs`：PASS（0 违例）；
  `node scripts/ops/precommit-gate.mjs`：PASS 2/2（scan-repo-secrets newHits=0、v0-doc-check）。
- 规模：新/改源码最大 `validation.ts` 553 行、`run.ts` 599 行，均 <600；无 skip/only/空断言；
  提交内无生产 yaml 改动、无宿主绝对路径新命中（secret 扫描）；16 例真实覆盖开关/验签/权限/重复/并发/日帽/失败不写索引/成功载荷。

## 3. 必改项（不阻断 default-off 保持，但须修/接线后才可进入启用申请）

1. **平台二次校验的 `proposal_id` 子串误判（`consumer.ts:270`）**：`description.includes(\`- proposal_id: ${id}\`)`
   无边界的子串匹配，已有单 `PROP-YYYYMMDD-20` 会命中新请求 `PROP-YYYYMMDD-2`（`PROP_ID_RE` 允许 2+ 位序列），
   导致合法新提案被误判 `already-created`、并把**错误 issue_id** 写入 `proposal.<新id>`/`proposal.seen.<新dedupe>`
   （`:273-283`）。应改为按整行边界精确匹配（或从描述解析精确 `proposal_id` 行）并加单测。
2. **审批密钥的生产注入链路未接线（`runtime.ts:315`、`run.ts:102,274`）**：`createServeConfig`/`index.ts:134`/
   `cli/serve.ts:62`/`apps/boot` 均不传 `proposalImportApprovalKeys`，也没有受控秘密源装载器；因此按文档 §8.4
   “经 `proposalImportApprovalKeys` 运行时注入”在生产入口无法达成，开闸后只会恒 `missing-approval-key` fail-closed。
   启用前须在组合根（boot/受控 secret 源）接线并加“密钥未注入且开闸=启动拒绝/明确告警”的测试，或把
   “仅编程注入、需另单接线”写回 §8.2/§8.4 并由制作人确认。

## 4. 建议项（非阻断）与无法核项

- ① 目录组件符号链接/TOCTOU：`consumer.ts:209-213` 仅词法 `startsWith`，`channel.ts:101-115`
  lstat 后按路径 `readFileSync`；`companyDir/control` 或中间目录若被换成符号链接可绕过 containment。
  建议 realpath containment 或 `open` 带 `O_NOFOLLOW`/目录 fstat。HMAC 仍兜底防伪造建单，风险评估为低。
- ② `proposal_id` 双校验在 `issues.list` 不可用或返回无 description 时退化为仅索引（`consumer.ts:267`）；
  且 `list({})` 全量读取（localfile 全树扫描），启用后需评估拍耗时。可在启用前加平台侧幂等键/查询。
- ③ `isProposalKillEngaged('')` 返回 false（`consumer.ts:33-36`），与 §2.1.7“仅明确 false/缺省视为未置位”略有出入
  （空串被当未置位）；文档/dry-run 语义（非空且非 0/false）也不完全一致，建议统一并补测试。
- ④ `terminalReject` 对审批/输入读取的 `problem`（权限/IO 临时错）也消费请求并写 lastSeen（`consumer.ts:95-123`），
  之后须重新投递；若设计允许可保留，建议在 §8.3 明示“拒绝即终态”。
- ⑤ `parseApprovals` 对非对象审批条目静默 `filter(isObj)` 丢弃（`validation.ts:361`），建议改为显式拒绝。
- ⑥ `countDailyPriority` 按 UTC 日切（`consumer.ts:38-40,86`），与本地日历日可能不同；建议文档注明口径。
- ⑦ 测试缺口：未覆盖缺密钥（`keys=[]`）、密钥过期/actor-role 不匹配、符号链接/属主不匹配、平台二次校验命中、
  `wireProposalImportFromServe` 默认关与 boot 注入；建议随必改 1/2 一并补齐。当前 16 例无 skip/only、断言非空。
- 无法核项：生产是否已启用/部署状态（仓外运维事实；仓内仅见默认关+无生产 yaml 改动）；真实密钥源注入/轮换演练；
  与真实平台（Taiga/localfile）全链路建单（本次仅 fake platform 单测 + 既有网关单测）。
