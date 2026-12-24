# L3 自动建单设计 v3 独立复验（delta-review-2）

> 角色：独立 verifier（非作者；只读文档/代码，只写本文件；未改代码/生产/台账，未 commit/push）。
> 对象：`docs/quality/proposal-import-l3.md` v3（369 行，commit `0289bc30`）← `proposal-import-l3.delta-review.md` D1-D3。
> 时间盒：12 分钟。依据：`docs/quality/proposal-import-l2.md`、L2 源码 `apps/daemon/src/control/proposal-import/*`、
> `apps/daemon/src/assembly/serve/{config-types,config,run,runtime}.ts`、`scripts/ops/proposal-review*.mjs`、
> `scripts/guards/{boundary-rules,boundaries}.mjs`。

## 0. 判定

**verdict: 通过（可进入实现）**。v3 已关闭 D1-D3 全部 must-fix，未发现新增阻断/矛盾；review M1-M8 已关闭结论未被破坏。
仅余 2 条非阻断措辞/清单补强建议（§3），不影响立实现单。

## 1. D1-D3 核验

| 项 | 判定 | 证据 | 核验意见 |
|---|---|---|---|
| D1 文件行预算/拆件 | **关闭** | §0 `:18`、§2.1 `:54`、§4.1 `:155-156`、§7.1 `:238-263`、AC-22 `:292` | `validation.ts` 573→≤588（净增≤15，<600；非基线）；严格解析/资格/`analyzeAuto`/`buildAutoDescription`/domain 规则迁 `l3-auto.ts`（约 380），扫描/触发/幂等/重试/结果文件迁 `l3-trigger.ts`（约 420），共享建单/索引/PATROL/pending/帽统计迁 `materialize.ts`（约 300），安全读/原子写迁 `proposal-auto-io.ts`（约 180）。职责不重叠；复用仅 `l3-auto`/`l3-trigger`/`materialize` 同层引用 `validation.ts`，无新增跨层/跨包边；`control/proposal-import/` 7+4=11≤25，`test/v2/control/` 6+2=8≤25；`config.ts` 496→约 590 已给超限抽 `config-proposal-l3.ts` 的兜底。**关闭** |
| D1 测试/monitor/AC-22 预算 | **关闭** | §7.1 `:256-263`、`:292` | `proposal-review.mjs` 553→≤590 仅接线、新 helper 约 160、新测试约 220；`proposal-review.test.mjs` 512→≤570；`proposal-auto.mjs` 约 260+测试约 240、`proposal-auto-monitor.mjs` 约 280+测试约 220；daemon 新测试约 430/300；均 <600 且按主题拆件。AC-22 强制 `bun run test`/`typecheck`/`boundaries`/`precommit-gate` exit 0 + 全新增/改动文件 `wc -l`<600（含 L2 文档同步落盘）。**关闭**（见 §3 建议 1） |
| D2 L2 文档同步 | **关闭** | §7.1 `:259`、§10.1 `:363`；L2 现文 `:82-84,159,169,235,255,299,307` | `docs/quality/proposal-import-l2.md` 已入文件表（322→约 340），明确同步 §2.1.6（第 6 条）、§5 dry-run、§8.2 配置表、§8.4/§8.5 启用/canary 与密钥装载按 L2 面条件；`proposalAutoCreate` 枚举 `false|canary|on`、默认 `false`、bool `false` 兼容、bool `true`/`'true'`/未知串拒启（有意变更）；保留「L2 人工路径不因 L3 开启而放宽」（签名/审批/日帽不变，仅解绑 `===false` 并改密钥装载条件）。**关闭** |
| D3 索引/PATROL 失败硬帽 | **关闭** | §3.4 `:145,148`、§4.2 `:167-173`、AC-23 `:293`、AC-15/17/18 `:285,287-288` | 两条都写清：①「本拍失败即停」——任一索引/PATROL/pending 占位写失败当拍中止后续 item、不记 skip、不标 done、`run.<date>` 保持 `running`；②「pending 计入日帽」——`proposal.auto.pending.*` 与 `proposal.<PROP-*>` 索引按唯一 `proposal_id` 取并集，按 `created_day`/`auto_day` 取严计入 cap，补写后清 pending 并入索引不重复计。恢复步骤幂等补索引/PATROL、不重复 `issues.create`、3 次失败 `retry-exhausted`。AC-23 可测：cap=1 首项索引失败→当拍停、次项不建（保持 running）、pending 计帽；下拍/重启补写清 pending、平台票据仅 1 张、无重复、不超帽；PATROL 失败同样停（I+重启注入）。**关闭** |

## 2. 回归复核（M1-M8 / 红线）

| 面 | 结果 | 证据/意见 |
|---|---|---|
| M1 触发模型 | **未被破坏** | 最新未处理、`maxLagDays`、无文件常态、三模式共用校验、blocked 后改写仅告警需人工复位（`:69`）、首见时刻持久化 `proposal.auto.firstSeen.<date>`（`:72`）均保留 |
| M2 `domain` 契约 | **未被破坏** | 枚举/仅 `adopt` 必填/不推断/历史无 `domain` 全 skip；`approvedContentHash` 不含 `domain`；L0/`proposal-format.md` 不改 |
| M3 严格解析 | **未被破坏** | 严格 triage/L0 整日 blocked、坏行不跳过、全量重复扫描；落 `l3-auto.ts` 与 L2 宽松解析并存；`validation.ts` 仅保留 `domain/date/status/mechanical` 与别名 |
| M4 去重/日帽/失败恢复 | **未被破坏（增强）** | 整行精确匹配 `proposal_id`、平台二次校验不可用 fail-closed、L2 同拍同提案跳过、pending 计帽与 fail-stop 补齐最后缺口 |
| M5 审计/描述拆分 | **未被破坏** | `analyzeAuto`/`buildAutoDescription` 迁 `l3-auto.ts`，不读 approvals/不验签；actor=`daemon:auto-l3`；自动描述/索引无人工审批字段 |
| M6 配置/开关/密钥 | **未被破坏** | 三档枚举+true 拒启、`autoCreateDailyCap`、`proposalL3.*`、删不存在的 `killSwitch`、密钥装载改 L2 面条件、默认关零副作用 |
| M7 文件安全 | **未被破坏** | 固定目录、逐级 `lstat`/containment、非符号链接/属主/mode/大小、结果文件 0600 原子写且不泄露原文/密钥/宿主路径 |
| M8 AC/监控/演练 | **未被破坏（增强）** | AC-01..23 逐条方法→预期→证据；只读 dry-run/monitor；回滚/hold/kill/演练清单齐全 |
| 程序红线 | **无新增越界** | 仅 P2-low+白名单；不自动 approve/assign/派发/合并/部署；不新增 contract/schema/事件词/表；不改 L2 人工审批与 P0/P1 日帽；无批量补跑历史 |

## 3. 非阻断建议（不阻塞进入实现）

1. §7.1 文件表未单列将被 D2/枚举改动触及的既有测试/工具行：`apps/daemon/test/v2/control/proposal-import.test.ts`（539 行，含 `proposalAutoCreate=true` 旧语义用例与默认 bool 断言）、`proposal-import-wiring.test.ts`（192 行）及必要时 `scripts/ops/proposal-import.mjs`/`.test.mjs`（dry-run 已拒绝 true）。建议补行标注目标行数（均 <600），与 AC-22 的 `wc -l` 证据对齐。
2. D2 行内「密钥装载按 L2 面条件」对应的现文位置实际在 L2 §8.2「审批密钥受控源」段（`:255`），建议在 §7.1 该行显式点出 §8.2 该段，避免实现只改表格漏改段落。

## 4. 文档闸门与范围

- 已运行 `node scripts/ops/precommit-gate.mjs`：`scan-repo-secrets` PASS（`ok:true`、`newHits:[]`）、`v0-doc-check` PASS（V0 六项 6/6，真悬空 0），**PASS 2/2，exit 0**；可选 `--with-typecheck`/`--with-boundaries` 未启用（不作为已过证据）。静态核对：`maxLinesPerFile=600`、`maxFilesPerDirectory=25`，`lineBaseline` 无 `validation.ts`/`proposal-import/*`/`proposal-review*.mjs` 条目。
- 本文件仅新增 `docs/quality/proposal-import-l3.delta-review-2.md`；未改代码/生产/台账，未 commit/push，无宿主绝对路径。
