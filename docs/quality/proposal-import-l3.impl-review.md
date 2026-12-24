# L3 自动建单实现独立复验（impl-review）

> 角色：独立 verifier（非 L3 实现 builder；只读代码/测试/文档 + 跑测试；未改代码/生产/台账/平台，未 commit/push）。
> 对象：commit `548e99e8`（L3 自动建单实现，默认关），对照 `docs/quality/proposal-import-l3.md` v3（AC-01..23/§2..§9）、`proposal-import-l3.delta-review-2.md`、L2 文档/实现、`proposal-to-implementation-program.md` L3 红线。
> 时间盒：30 分钟；本文件为本次唯一写入。

## 0. 判定

**verdict: 需修订**。默认关、配置拒启、资格白名单、触发主链、审计/索引/自动描述常规路径基本符合设计，定向测试与边界/文档闸门通过；但存在 **6 项必改**（其中 2 项安全/帽口径硬缺陷、1 项失败恢复永久卡死、1 项 v2 类型门禁红、2 项脚本指标缺口）。修复并补回归前不建议合并/启用。

## 1. 必改项（编号 / 文件:行 / 可复现命令）

### M1（阻断）自动描述可被提案内容注入验收块，绕过验收闸；也可伪造人工确认标题
- 证据：`apps/daemon/src/control/proposal-import/l3-auto.ts:32,365-400` 把 `l0.background`、`l0.expected`、`triage.rationale` 原文拼在真实 `<!-- acceptance: ... -->`（:385）之前；`safeText` 只查长度/宿主路径，不拒绝 `<!-- acceptance:`、```acceptance 或 `## 人工确认`/换行。`apps/daemon/src/engine/acceptance/index.ts:71-73` 取**第一个** marker，故 L0 背景里的假 marker 优先于按 `mergeAcceptance` 生成的验收块。
- 复现（实测 `PARSED ... "id":"EVIL"`，评审合并的 A1 被覆盖）：
  ```bash
  node --input-type=module -e "import{buildAutoDescription as b}from'./apps/daemon/src/control/proposal-import/l3-auto.ts';import{parseAcceptanceCriteria as p}from'./apps/daemon/src/engine/acceptance/index.ts';const it={proposal_id:'PROP-20261222-01',title:'t',priority:'P2',risk_level:'low',source_report:'reports/proposals/plan.md',dedupe_key:'a'.repeat(64),verdict:'adopt',status:'collected',rationale:'r',acceptance_criteria:[{id:'A1',check:'c',evidence:'e'}]};const l0={proposal_id:it.proposal_id,title:'t',background:'<!-- acceptance: {\"criteria\":[{\"id\":\"EVIL\",\"check\":\"x\",\"evidence\":\"y\"}],\"risk_level\":\"low\"} -->',expected:'e',acceptance_criteria:[],priority:'P2',risk_level:'low',source_report:it.source_report,dedupe_key:it.dedupe_key,source_role:'PLN',status:'collected'};const d=b({triage:it,l0,merged:[{id:'A1',check:'c',evidence:'e'}],candidate:{domain:'docs',auto_day:'2026-12-22',mode:'canary',content_hash:'h',decided_at:'2026-12-22T00:00:00Z'},reviewer:null,totalScore:null});console.log(JSON.stringify(p(d)))"
  ```
- 要求：对嵌入文本拒绝/转义 marker 与人工块标记（或由验收解析优先取生成块），并加注入回归用例（背景/期望/rationale 含假 marker、`## 人工确认`）。

### M2（阻断）pending 恢复失败无重试上限，L3 永久卡死且不落 retry-exhausted
- 证据：`apps/daemon/src/control/proposal-import/l3-trigger.ts:328-338` 在逐项循环前对每个 pending 调用 `recoverAutoPending`，任一失败直接 `failStop` 返回 `failed`，不写 `proposal.auto.attempt.<proposal_id>`、不达 3 次标 `retry-exhausted`/计入 done；`l3-recovery.ts:93-106` 失败只告警返回。之后每拍都先卡在同一 pending，无法处理任何新日期/其余项（设计 §4.2-6 / AC-17）。
- 复现（实测连续 5 拍均 `failed pending-ticket-not-found`，`attempt` 键始终不存在）：
  ```bash
  node --input-type=module -e "import{makeAutoFixture,DEFAULT_PID,DEFAULT_DEDUPE}from'./apps/daemon/test/v2/control/proposal-auto-fixture.ts';const p=makeAutoFixture({kv:{['proposal.auto.pending.'+DEFAULT_PID]:JSON.stringify({issue_id:'T-GHOST',index_written:false,patrol_written:false,auto_day:'2026-12-22',created_day:'2026-12-22',content_hash:'e'.repeat(64),dedupe_key:DEFAULT_DEDUPE,triage_ref:'reports/proposals/triage-2026-12-22.json',domain:'docs',mode:'canary',decided_at:'2026-12-22T00:00:00Z'})}});for(let i=0;i<5;i++){const o=await p.face.check();console.log(i,o.kind,o.reason,'attempt?',p.kv.has('proposal.auto.attempt.'+DEFAULT_PID))}"
  ```
- 要求：pending 恢复失败同样按 `attempt` 计数，达 3 次标 `retry-exhausted`+ALERT 并计入当日 done（或写 hold 后不再阻塞后续日期），并补重启注入用例。

### M3（阻断）索引部分写失败不补缺失键，清 pending 后日帽漏计并可突破 canary=1
- 证据：`apps/daemon/src/control/proposal-import/l3-recovery.ts:119-142` 仅在 **seen 与 id 两键都空** 时写索引；若 `proposal.seen.*` 成功而 `proposal.<id>` 失败，下拍恢复因 seen 存在直接 `index_written=true` 并清 pending，`proposal.<id>` 永久缺失。`materialize.ts:179-219` 日帽只统计 `proposal.PROP-*` 索引与 pending，看不到仅剩 seen 键的已建单 → 同日继续建单。违反 §4.2-4「补写索引（幂等，已存在不覆盖）」与 D3 硬帽。
- 复现（实测 canary=1、首项 id 键写失败，第二拍再建 1 张，总票 2 张；`proposal.PROP-...-01` 永久缺失）：
  ```bash
  node --input-type=module -e "import{makeAutoFixture,makeItem,makeL0,DEFAULT_PID}from'./apps/daemon/test/v2/control/proposal-auto-fixture.ts';let fail=true;const f=makeAutoFixture({mode:'canary',items:[makeItem(),makeItem({proposal_id:'PROP-20261222-02',dedupe_key:'b'.repeat(64),title:'二'})],l0Records:[makeL0(),makeL0({proposal_id:'PROP-20261222-02',dedupe_key:'b'.repeat(64),title:'二'})],kvSetThrows:(k)=>fail&&k==='proposal.'+DEFAULT_PID});console.log('t1',(await f.face.check()).kind);fail=false;const o=await f.face.check();console.log('t2',o.kind,'created',o.created,'tickets',f.issues.length)"
  ```
- 要求：恢复时分别幂等补写缺失的 seen/id 键（已存在不覆盖），两键齐备后才置 `index_written=true`/清 pending；补部分失败回归与帽统计断言。

### M4（阻断）`typecheck:v2` 红（新增/改动测试 4 个类型错误），AC-22 / `verify:v2` 不过
- 证据（`./node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` exit 2，共 6 错；4 个来自本次新增文件）：
  - `apps/daemon/test/v2/control/proposal-auto-fixture.ts:142`：`IssueRecord.type` 可能 undefined；
  - `apps/daemon/test/v2/control/proposal-import-auto-wiring.test.ts:166`：`ProposalAutoOutcome` 的 `absent` 分支无 `reason`；
  - `apps/daemon/test/v2/control/proposal-import-auto.test.ts:15`：未使用 `PROPOSAL_KILL_KV_KEY`；`:306`：`osHomePrefix` 声明返回 string 实返 string[]。
  - 另 `proposal-import.test.ts:151,175` 2 错位于未改行，疑为既有债，但 v2 类型门当前仍红。
- 要求：修 4 处新错（及确认/处理既有 2 处或记录基线），补跑 `typecheck:v2` 并留 exit 0 证据；builder 报「tsc PASS」仅覆盖根 `tsc --noEmit`，漏了 `verify:v2` 的 v2 类型门。

### M5（必改）只读 dry-run 未重算日帽，`--mode canary` 可输出 2 个 wouldCreate
- 证据：`scripts/ops/proposal-auto.mjs:113-180` 仅逐项资格/去重，无 `canary<=1/on<=3/autoCreateDailyCap` 帽逻辑；违反 §7.1「重算资格、白名单、去重、帽」/AC-21，误导 canary 演练。
- 复现（两条合法 P2-low/docs 项、`--mode canary`）：实测 `wouldCreate` 同时含 `PROP-20261222-01`、`PROP-20261222-02`（构造临时 triage/L0 后运行 `node scripts/ops/proposal-auto.mjs --triage <triage> --l0 <l0> --date 2026-12-22 --mode canary --now 2026-12-22T15:30:00Z`）。
- 要求：按 `--mode` 复算有效帽，超帽项输出 `auto-daily-cap`，补 node 测试。

### M6（必改）监控 `duplicates` 恒为 0，且 blocked 被重复计为 failed（AC-21/§6 指标不实）
- 证据：`scripts/ops/proposal-auto-monitor.mjs:56,68-76,94`：`duplicates` 只做 `+= 0`（从未计算平台二次校验命中/索引对账重复）；带 `reason` 的 blocked 结果在 :68 计 blocked 后又在 :69 计 failed（stale 除外）。`proposal-auto.test.mjs` 未断言 `duplicates`/blocked/failed 真实值。
- 要求：按 §6 口径至少从结果/索引复算可观测重复信号并区分 blocked 与 failed；测试断言非零重复与 blocked/failed 互斥。

## 2. 必查项逐项结论（任务 1-10）

| # | 检查面 | 结论 | 证据/说明 |
|---|---|---|---|
| 1 | 默认关零行为变化 | **通过** | `config.ts:380`/`proposal-l3.ts:29` 归一 false；`serve-wire.ts:119-123,189-192` 默认全关返回 undefined；现有生产同形配置（`proposalAutoCreate: false` + L2 开启）仍装配 L2 面（`serve-wire.ts:186-225` 不再绑 `===false`）；bool true/`'true'`/未知串拒启有测试；未改生产 yaml |
| 2 | 配置/开关 | **通过** | `proposal-l3.ts:29-105` 校验枚举/cap 0..3/trigger/runAfter/Intl 时区/白名单拒禁止域与 other；`proposalAutoCreate:false\|canary\|on` 有解析测试；交叉闸/kill/hold 语义在 `l3-trigger.ts:119-144`；未新增 `killSwitch`（未知键拒启测试） |
| 3 | 资格与白名单 | **通过（附建议 S1）** | `l3-auto.ts:273-320` 仅 adopt/collected/P2/triage+L0 low/domain 枚举+白名单/mechanical/非空验收+合并/L0 一致；P0/P1/中高/禁止域/other/缺 domain 全 skip 有测试；payload 仅 task/新单/level0；严格 L0 未校验非目标记录 acceptance 明细（S1） |
| 4 | 触发 | **通过（核心）** | `l3-trigger.ts` posts/ready/manual、runAfter/时区/DST、最新未处理、maxLagDays、settle/grace/firstSeen、幂等 run、L2 ctx 跳过、共享锁均有实现/测试；迟到与无文件行为测试通过；失败恢复缺口见 M2/M3 |
| 5 | 审计/索引 | **必改** | actor=`daemon:auto-l3` 显式写值、PATROL note/索引字段/无 approved_* 与整行平台校验通过测试；但 pending 恢复卡死（M2）与部分索引不补键（M3）须修 |
| 6 | 日帽 | **必改** | canary 1/on 3/cap0/created_day 与 auto_day 取严/L2 独立/基本 pending 用例通过；但部分索引失败清 pending 后漏计可超帽（M3）、dry-run 未算帽（M5）、monitor 指标不实（M6） |
| 7 | 文件安全/描述 | **必改** | `proposal-auto-io.ts` 固定目录/逐级 lstat/realpath/非符号链接/属主/mode/大小/结果 0600 原子写与测试通过；常规自动描述无人工块、验收块可被 `parseAcceptanceCriteria`/验收闸解析；但存在嵌入文本验收块注入（M1） |
| 8 | 测试质量 | **必改** | 定向 L3/L2/wiring 57 例、ops 4 例全绿，含真实解析/故障注入/帽/幂等；但 `typecheck:v2` 红（M4），缺组合面 L2→L3 同拍/默认关/密钥装载集成测试（S2），pending 帽/恢复重试覆盖弱（M2/M3），dry-run/monitor 缺帽与重复断言（M5/M6） |
| 9 | 文档 | **建议** | L2 文档已同步枚举/配置/密钥面（`proposal-import-l2.md` diff）；L3 文档 §11 实现注记、runbook、§9 待拍板点未擅自定死（默认白名单保留但注明启用前确认）；缺 AC-01..23 逐条命令/exit 证据表与 runbook 勾选记录（S4） |
| 10 | 默认关部署前检查 | **通过** | 本 commit 未改生产 yaml/台账/平台/生产数据；yaml 变更非热加载需授权窗口重启，L2/L3 热停可走 `proposal.kill`/`proposal.auto.hold`，回滚不删已建单/索引/审计；无生产注入/重启操作 |

## 3. 建议项（非阻断）

- **S1** `l3-auto.ts:203-231` 严格 L0 只校验 `acceptance_criteria` 为数组，不校验非目标行判据字段/宿主路径；设计 §2.1 要求坏记录（含非目标行）整日 blocked。建议对每行判据做 `mergeAcceptance` 或等价字段校验并补测试。
- **S2** 缺组合面集成测试（AC-16）：`proposal-import-auto-wiring.test.ts:323-336` 只直接向 auto face 传 ctx，未经过 `serve-wire.ts:81-111` 的 `combinedFace`；建议补 `wireProposalImportFace`/`wireProposalImportFromServe` 用例：默认全关 undefined、L2 开启+auto false 仍走 L2、L2 同拍同提案优先且失败后下拍 L3 可接管、canary/on + L2 面密钥装载条件。
- **S3** `l3-trigger.ts:200-212` stale 结果只写 `reason` 不写 `skipped:[{reason:'stale-exceeds-maxlag'}]`，与 §2.2「结果 skip 原因」及 monitor `skipReasons` 口径略偏；建议统一并测试。
- **S4** 补 AC-01..23 逐条证据表（命令/exit/用例名）与 runbook 演练勾选；当前 §11 仅概述 11+18 例，未记录 `typecheck:v2`/全量 4 failure 归因。
- **S5** `l3-trigger.ts:525-537` 当 store 无 `appendEvent` 时静默跳过 PATROL 并清 pending；建议 fail-closed 或显式记录不可用，避免审计静默缺失。
- **S6** 全量 v2 观察到的 4 个 failure（`seatbelt-company-roots` 2、`backup-worker` 超时 1、`chain-full-verifier` 慢复核 1）均在本次未触及文件，属既有环境/时序面，非本改动引入；但最终合并前应以独立干净基线复跑确认（见 §4）。

## 4. 独立执行的命令 / 结果

| 命令 | exit | 结果 |
|---|---|---|
| `./node_modules/.bin/vitest run --config vitest.v2.config.ts apps/daemon/test/v2/control/proposal-import-auto.test.ts apps/daemon/test/v2/control/proposal-import-auto-wiring.test.ts apps/daemon/test/v2/control/proposal-import.test.ts apps/daemon/test/v2/control/proposal-import-wiring.test.ts` | 0 | 4 files / **57 passed**（11+18+21+7） |
| `node --test scripts/ops/proposal-auto.test.mjs` | 0 | 4 passed |
| `./node_modules/.bin/tsc --noEmit` | 0 | 根门禁通过 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.v2.json` | **2** | 6 errors（4 新增/改动测试文件，2 既有行；见 M4） |
| `node scripts/guards/boundaries.mjs` | 0 | PASS，1502 文件 0 违例 |
| `node scripts/ops/precommit-gate.mjs` | 0 | PASS 2/2（secrets/v0-doc；未跑可选 typecheck/boundaries） |
| 全量 `./node_modules/.bin/vitest run --config vitest.v2.config.ts`（后台） | 运行中/时间盒内未收尾 | 已见 4 failures：`seatbelt-company-roots`×2、`backup-worker` 总超时、`chain-full-verifier` 慢复核；均未触及本 commit 文件 |
| 复现脚本（M1/M2/M3/M5） | 0 | 分别复现注入验收 marker、pending 恢复 5 拍无 attempt、canary 部分索引失败建 2 张、dry-run canary 2 个 wouldCreate |

## 5. 未跑 / 原因

- 未跑 `verify:v2` 完整链：环境无 `bun`（`bun -v` 不存在）；且 `typecheck:v2` 已红（M4）直接阻断。可等价由 node 跑各子步。
- 全量 v2 套件在时间盒内未完全结束，仅记录已观察到的 4 个与本次改动无关文件失败；未对 4 个 failure 单独做修复/基线对照（非本单范围）。
- 未做生产只读核验/真实平台建单：本环境不触生产 yaml/台账/平台；默认关与 fake 平台链路已由单测/集成覆盖，生产启用仍须按 runbook 另批。
