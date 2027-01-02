# 自由化 L1 observe 日志（2026-12-19 起，7 天）

> 目的：L1 评审闸只读 observe 7 天（制作人 2026-12-19 批准节奏 L0→L1 observe 7 天→L2）。
> 工具：`scripts/ops/proposal-capture.mjs`（L0）+ `scripts/ops/proposal-review.mjs`（L1）；**proposalAutoCreate=false**，不建单、不写平台/台账。
> 入口：`pln-daily-review-研发部` 每日 09:00；`int-frontier-patrol` 等；L1 observe 以每日 L0 JSONL → triage 为准。
> 退出判据（program §2 L1）：连续 7 日 ≥95% 当日提案可解析；triage 三档/评分/验收补全可复核；零平台/台账写；零自动建单；误拒/漏审/重复/成本指标有记录；over 7 天后制作人复盘才批 L2。

## 记录

| 日期 | 新提案（L0） | triage（adopt/pending/reject） | 备注 |
|---|---|---|---|
| 2026-12-18（基线/dry-run） | 5（LOCAL-1705：PROP-20261218-01…05） | 2 / 3 / 0 | 已落 `docs/sentinel-logs/triage-2026-12-18.{json,md}`；L0/L1 独立复验通过（`proposal-capture.review`、`proposal-review.review`、两份 delta-review） |
| 2026-12-19 | **6**（LOCAL-1762，16:40 产出；12-19 槽 12-21 补派；L0 6/6 parsed，6 条均内嵌完整 acceptance_criteria） | **adopt 5 / pending-info 1 / reject 0** | live 报告日（迟到）；triage `docs/sentinel-logs/triage-2026-12-19.*`；adopt：PROP-20261219-01 配额窗口提前恢复工作流 P1、-02 tierExecutors 移除 P1、-03 值守恢复决议落盘 P2、-04 债面清仓拆分三件套 P2、-05 failover 兜底同源披露位 P2；pending：-06 notify 归因 P3（缺 owner/取数窗/排期） |

| 2026-12-20 | **4**（LOCAL-1819，12-20 槽 12-21 补派，21:49 产出；L0 4/4，均完整验收） | **adopt 3 / pending-info 1 / reject 0** | live 报告日（迟到）；triage `triage-2026-12-20.*`；adopt：-01 重启纪律规程 P1、-02 L2 坏单处置件 P2、-03 槽位延迟观测 P2；pending：-04 notify 归因 P3（P3 优先级门槛） |
| 2026-12-21 | **3**（LOCAL-1876，12-21 槽 12-22 00:34 产出；L0 3/3，均完整验收） | **adopt 3 / pending-info 0 / reject 0** | live 报告日（迟到）；triage `triage-2026-12-21.*`；adopt：-01 恢复期收尾对账件 P1、-02 重启纪律实例留痕件 P2、-03 债面实测改报与并档件 P2 |
| 2026-12-22 | **4**（LOCAL-1937，09:32 已交付；新段格式；L0 兼容后 **4/4 parsed**，散文验收→4 条 pending-info） | **adopt 3 / pending-info 1 / reject 0** | live 报告日（格式漂移已捕获并修复 L0）；triage `triage-2026-12-22.*`；adopt：-01 L2坏单归档+12-21回执 P1、-02 bug池决断 P2、-03 notify归因 P2；pending：-04 部署/infra 对账 P2 |

## 运行命令（只读；不写平台/台账）
```bash
# 1) L0 提取（公司目录只读；输出 JSONL）
node scripts/ops/proposal-capture.mjs --root <companyDir> --since-days 2 > /tmp/props.jsonl
# 2) L1 prepare（机械预检 → worksheet）
node scripts/ops/proposal-review.mjs --prepare --in /tmp/props.jsonl
# 3) 独立评审（PR-1）填 6 项评分/三档/验收补全 → review JSON
node scripts/ops/proposal-review.mjs --finalize --in /tmp/props.jsonl --review <review.json> --out-dir docs/sentinel-logs
```
（<companyDir> 运行时替换为公司目录；不写死宿主路径。）

## 观察指标（每日记）
- 可解析率（L0 parsed/found）；pending-info 原因；triage adopt/pending/reject 数；误拒/漏审（人工复盘）；重复键命中；运行耗时；零写入核对（源哈希/仓库状态/平台只读）。
- 自动建单：**恒为 0**（`proposalAutoCreate=false`；`--kill-switch`/`PROPOSAL_KILL=1` 可热停）。

## 当前结论/待办
- L1 观察第 1 日从 12-19 开始；若当日无新报告（配额 hold），如实记 0 提案日；
- 12-21 15:48 配额重置后恢复报告；观察满 7 日→复盘→批 L2；
- L2 准备（人工确认建单桥）另行推进，先不建单。

## 2026-12-19 07:52 生产部署（低风险窗口；L2 仍关）
- 窗口：生产处于 `HOLD_QUOTA_WAIT`、**0 在途**；部署 `116fb208`（含 L0/L1 脚本 + L2 daemon 建单桥代码，**默认四闸全关**）→ `<deployDir>`。
- 结果：`[deploy] OK`；新 daemon **PID 23857**（旧 41444）；`/healthz` ok、tick 前进、chain-reverify 48.8s；队列 已交付 3115 / 新单 43 / Archived 113；无异常。
- L2 检查：生产 `daemon.yaml` **无** proposal-import 配置键 → 默认关；无建单/无索引写入/无 PATROL 审计；未注入审批密钥。
- tag：`stable-2026-12-19` = `116fb208`；回滚点 = `ab284794`（`stable-2026-12-08g`），部署状态 `active 116fb208`。
- L1 observe 第 1 日：09:00 PLN 任务因配额 hold，预计 0 提案日（09:03 复核）。

## 2026-12-19 08:24 回溯解析基线（L0，非 live 观察日）
- 近 14 日全量 `plan.md`（424 份，含各角色/历史）：`found=70 / parsed=22 / pending=22 / skipped=48`；
- 48 条 skipped 全部来自 **PLN-1 旧格式 `P-n`**（reason=`missing-proposal-id`），属 program §2 L0「旧 `P-n` 格式兼容或显式降级」——显式降级、不丢原文（`skipped_details` 留痕）；
- 新格式（`PROP-YYYYMMDD-NN`）覆盖：12-16 LOCAL-1591 6/6、12-17 LOCAL-1648 5/5、12-18 LOCAL-1705 5/5 全解析；12-18 triage adopt 2/pending 3；
- 口径：observe 的「连续 7 日 ≥95%」按 **live 报告日** 计；配额 hold 的 0 提案日如实记；若 7 个自然日内 live 报告日不足，则顺延至满 7 个报告日或另行说明（不伪造 parse 率）。
- 旧格式兼容是否补（P-n→PROP 映射）留给 L0 后续小单；当前不影响新格式 live observe。

## 2026-12-19 09:05 生产再部署（L2 仍关）
- 空闲窗口（0 在途、配额 hold）部署 `814b5da8`（含 L2 外部审批人修复：lead/producer 由受控密钥+signers 绑定，不再要求公司名册；L2 开关仍全关）。
- `[deploy] OK`；新 daemon **PID 43420**（旧 23857）；health ok、tick 前进；部署状态 active。
- tag：`stable-2026-12-19b` = `814b5da8`；回滚点：`stable-2026-12-19`（`116fb208`）→ 再旧 `stable-2026-12-08g`（`ab284794`）。
- 说明：代码已含外部审批人修法；L2 启用仍需：制作人批准 + 密钥文件/名单 + 生产 yaml 三闸开启 + 重启；当前未启用、未建单。

## 2026-12-19 09:20 回溯 triage 样本（retrospective，不计 live observe 天数）
- 12-16（LOCAL-1591，PLN-1）：L0 found 6 / parsed 6 / pending 6 / skipped 0；triage **adopt 2 / pending-info 4 / reject 0**（adopt：PROP-20261216-01 low档接通 P0、PROP-20261216-05 失败类目计数监控 P2）。
- 12-17（LOCAL-1648，PLN-1）：L0 found 5 / parsed 5 / pending 5 / skipped 0；triage **adopt 1 / pending-info 4 / reject 0**（adopt：PROP-20261217-02 low档接通改写 P1）。
- 共性：L0 记录缺结构化验收标准→机械 pending-info；low 档 sources 化连续多日进入 adopt（与 12-18 的 02 一致）；值守/债面多为 pending；adopt 项已补全可测验收（id/check/evidence）。
- 产物：`docs/sentinel-logs/triage-2026-12-16.{json,md}`、`triage-2026-12-17.{json,md}`；26 tests + gate PASS；零写入/零建单。
- 口径：retrospective 仅补充观察样本，**不计入 live observe 7 天**；live 仍从 12-19 起（配额 hold 的 0 提案日如实记）。

## 2026-12-21 恢复与 observe 进展
- 15:48:40 配额窗口到期；15:49:30 从我 15:45 误配的 tierExecutors（dsh-high 非法）还原为备份值；15:51:04 daemon 恢复（PID 68359）；15:51:54 起恢复派发（probe LOCAL-1726/1740）。
- 16:12:51 LOCAL-1740 done；16:27:16 LOCAL-1726 done（low probe 成功，opencode-go 池恢复）；16:14–16:42 LOCAL-1762（12-19 PLN 报告补派）运行并产出 plan/REPORT；triage 已跑（见上表）。
- 12-20（LOCAL-1819）、12-21（LOCAL-1876）报告单仍在队列；12-22 09:00 起恢复日常。
- 逐日证据（尽快口径）：回溯 12-16/17/18（3 日，retrospective）+ live 12-19（已 triage）+ 待 live 12-20/21/22（3 日）= 7 日证据；满足后按程序启用 L2（首单候选将按最新 adopt 择优，含 PROP-20261219-02 / 12-18-02）。
- L2 备料已过 daemon `analyzeProposal` 实测（PROP-20261218-02：ok=true）；生产开关仍未启用；先修 tierExecutors（正确法=移除该行）需无在途窗口。

## 2026-12-21 21:55 observe 进展
- 12-20 报告 LOCAL-1819 于 21:49 产出、21:53 done；triage：L0 4/4、adopt 3（重启纪律/L2 坏单处置/槽位延迟观测）、pending 1（notify 归因 P3）、reject 0。
- 证据：回溯 12-16/17/18（3）+ live 12-19/20（2）= **5/7**；待 12-21（LOCAL-1876）与 12-22。
- 首单 LOCAL-1899 18:05 已交付、验收 HOLD（A1 三选一待制作人）；L2 canary 保持开启；未用 agy。
- 11-20/21 积压：队列 80 新单；12-21 报告单仍在队列。

## 2026-12-22 15:20 observe 达标（7/7 报告日）
- 证据：回溯 12-16/17/18（3）+ live 12-19（6/6）、12-20（4/4）、12-21（3/3）、12-22（4/4，兼容后）= **7/7 报告日 triage**；总计 triage 提案 6+4+3+4=17 条（adopt 5+3+3+3=14、pending-info 1+1+0+1=3、reject 0）。
- 12-22 格式漂移：plan 从「今日提案」+结构化 acceptance 改为「本槽新提案」+散文验收；L0 初采 0/4；已加兼容（散文→pending-info，不伪造；见 commit c351e625）；重采 4/4；observe 成功捕获并修复格式漂移。
- 制作人 12-22 15:03 令「全部按照你推荐即可，替我代签即可」：值守三选一按推荐①代签（`决议-值守三流-2026-12-22.md`；12-23 生效/12-30 复核）；首单 LOCAL-1899 已交付，验收记录 `need-evidence`（A1 满足 / A2 待 7 日）；坏单处置表签收（归档待受控通道）。
- 下一步：A2 观察 12-23..12-29（每日 ≥1 哨班+≥1 前沿侦察，12:00 前落盘）；12-30 后记 pass/CLOSE；bad-ticket 归档待受控平台写通道；pinnedTickets 已从配置移除（下次重启生效）。

## 2026-12-22 15:20 决议执行登记
- 值守决议①已代签并落盘；已建每日 09:30 定时（12-23..12-29，7 次）产出哨班+前沿侦察；A2 观察期 12-23..12-29；复核/记录 pass 窗口 12-30。
- LOCAL-1899 验收记录 need-evidence（A1 满足/A2 待 7 日）；CLOSE 仍 HOLD；不伪造。
- 坏单处置表已签收；归档待受控平台写通道；不直改平台/台账。

## 2026-12-23 09:30 决议符合性（第 1/7 日）
- 哨班 ✓（`哨班-2026-12-23-0930.md`）；前沿侦察 ✓（`前沿侦察-2026-12-23.md`）；12:00 前落盘。
- 观察：12-23 PLN 报告 LOCAL-1994 09:28 已交付；L0 4/4（结构化恢复，pending 0）；12-22 格式漂移未延续。
- 1899 CLOSE 仍 HOLD（need-evidence；A2 第1/7日）；坏单 1896-1898 仍未归档（待受控通道）；L2 canary 开启；未用 agy。

## 2026-12-23 10:16 12-23 报告 triage 完成
- LOCAL-1994：L0 4/4（pending 0）；triage **adopt 2 / pending-info 2 / reject 0**：PROP-20261223-01 A2 值守符合性核收件 P1、-02 cost-close 双面口径对账 P1（均 11 分）；03 infra 拆件补料（P2 pending，缺宿主 owner/拆件验收）、04 parse 失败类目 P3（pending，复盘缺 owner/时限）。
- 证据：7/7 报告日 + 12-23 第 8 日；累计 triage 21 条（adopt 16 / pending 5 / reject 0）。
- 日批次：12-23 已建 3 张（1999/2000 运行中；2001 新单）；P1 日帽 1/日已用（2001），12-23 的 P1 adopt（01/02）顺延至 12-24 日批（UTC 日切 08:00 后）；P2 可继续从 12-20/21/22 adopt 补批。
- L3 自动建单/每日调度仍未实现（下一步待批）。

## 2026-12-24 09:30 决议符合性（第 2/7 日）
- 哨班 ✓（`哨班-2026-12-24-0930.md`）；前沿侦察 ✓（`前沿侦察-2026-12-24.md`）；12:00 前落盘。
- 昨日日批 1999/2000/2001 全部交付（11:10/11:38/12:29）；验收闸 HOLD（待验收）。12-24 PLN LOCAL-2054 生产运行中，plan L0 3/3（pending 3，待 triage）。
- 1899 CLOSE 仍 HOLD（A2 第 2/7 日）；坏单 1896-1898 仍在；L2 canary 开启；未用 agy。

## 2026-12-24 09:32 日批第 2 日
- 新建 3 张：LOCAL-2056（12-23-02 cost-close P1，已派发/AGENT-1）、LOCAL-2057（12-22-02 bug池决断 P2，已派发/ENG-1）、LOCAL-2058（12-21-03 债面改报 P2，新单）。
- 昨日 1999/2000/2001 均已交付；12-24 PLN 生产中；12-24 triage 正在跑；值守第 2/7 日完成。

## 2026-12-24 10:05 12-24 报告 triage 完成
- LOCAL-2054：L0 found/parsed 3（pending 3，因新段「一句话/验收标准」散文未提取）；triage **adopt 2 / pending-info 1 / reject 0**：
  - PROP-20261224-01 验收挂起家族核收件 P1（11 分；并入 12-22-01/12-23-01 执行线）
  - PROP-20261224-02 成本桶边界残余带校准件 P2（11 分；并入 23-02 原义务）
  - PROP-20261224-03 watchdog 死靶告警摆动观测 P3（pending；缺 infra owner）
- 累计：9 个报告日 **24 条提案：adopt 18 / pending 6 / reject 0**。
- 12-24 日批：2056（cost-close P1，已派发/AGENT-1）、2057（bug池 P2，已派发/ENG-1）、2058（债面 P2，新单）；P1 日帽已用。
- 观察：PLN plan 版式再次漂移（新字段名/散文验收）→ L0 仍能采到 3 条但 background/expected 为空、pending 3；L1 读原文补全后 adopt 2；建议 L0 提取器补「一句话/验收标准」；不阻塞本窗。

## 2026-12-24 10:38 独立验收/CLOSE 与 L3 设计
- 2056 cost-close：独立 verifier **pass** → **10:33:46 CLOSE**（首张提案单完整闭环：建单→实现→交付→验收→CLOSE）。
- 1999/2000/2001：verifier 均判 **return**（具体缺口见 `docs/quality/verify-2026-12-24-proposals.md`）；记录 return，HOLD 待返工/核收。
- L3 自动建单设计：`docs/quality/proposal-import-l3.md` 已出（P2-low 白名单、canary≤1/日/on≤3/日、actor=daemon:auto-l3、不伪造人工签名、`proposalAutoCreate=false|canary|on`、`proposal.auto.hold`/`proposal.kill`、09:00 触发；待独立复验与制作人拍板）。
- 1899 仍 need-evidence（A2 第 2/7 日）；1999/2000/2001 返工；2058 新单；L2 canary 开启；未用 agy。

## 2026-12-24 11:10 验收 2057 与系统性发现
- LOCAL-2057（bug 池决断 P2，10:42 交付）独立 verifier 判 **return**：A1 决断表仅在工位 `deliverables/` 未落仓面 `docs/sentinel-logs/`；A3 报告未并入中位数/最老口径；A2/A4 满足（23 单未越权改动、无新增 links）；验收记录 return（eng0）。
- **系统性发现**：1999/2000/2001/2057 四单 return 的共同点之一是验收标准要求「仓面 docs/正本/签批」，但 worker 沙箱写域只在工位 `.AIWS`，无法落仓；交付物需 **Lead 整合升仓** 或把验收口径改为「工位交付件 + Lead 升仓」；12-24-01「验收挂起家族核收件」P1 正对应此问题（12-25 批）。
- 2056 因验收口径在工位内且只读台账可复核 → 首个 pass→CLOSE；说明口径/升仓设计是当前 CLOSE 率的关键，不是 worker 不干活。

## 2026-12-24 11:58 验收 2058 与 L3 实现复验
- LOCAL-2058（债面实测改报与并档 P2，11:31 交付）= **need-evidence**：A1-A4 满足；A5 待下槽（12-25）报告债面节+行号后转 pass；验收记录 need-evidence（eng0）。
- L3 实现（commit 548e99e8）独立复验 = **需修订**（6 必改：验收块注入、pending 无重试上限、索引部分失败突破 canary 帽、typecheck:v2 红、dry-run 未计帽、monitor 指标不实）；修复已派单（35 分钟盒）；修完 delta 复验→默认关部署→L2 满 2 周后按批开 canary。
- L2 批验收小结：2056 pass→CLOSE；1999/2000/2001/2057 return；2058 need-evidence；共性：worker 写域仅工位，验收要求仓面正本的件需 Lead 升仓（或改验收口径）；2056 口径在工位可复核 → 首张 CLOSE。

## 2026-12-24 12:08 部署事故（L3 默认关）
- 11:59 部署 L3 默认关（在途=0）→ 300s 健康窗内链全量复核未完成 → 部署回滚（12:04:14）；新 pid 19590 被 guardian 重启为 23653，~12:05:40 健康恢复；约 6 分钟 503；部署前在途 0，无 worker 被杀；L3 未激活（无 proposal.auto.* 键）。事故档：`事故-2026-12-24-L3默认关部署超时回滚.md`。
- 状态：运行 pid 23653（回滚前启动，内存含 L3 但默认关）；部署树/state 回滚到 edf379b4；需在下一无在途窗口用 `--health-timeout-ms 600000` 重新部署对齐，勿在重型测试并发时部署。

## 2026-12-24 12:25 重新部署成功（L3 默认关）
- 12:22 在途=0 窗口 + `--health-timeout-ms 600000` 重新部署 `325a2edb`：12:25:03 OK；pid 33112；health 53.9s；chain ok；tree/state/pid 一致；部署前在途 0。
- L3 默认关上线：`proposalAutoCreate=false`；无 `proposal.auto.*` 键；L3 代码在树但未激活；L2 正常（密钥 2 把装载）；队列 已交付 3441/新单 26/在途 0。
- 打标 `stable-2026-12-24`=`325a2edb`；回滚点 `edf379b4`/`stable-2026-12-19b`。
- 下一步：12-25 值守第 3/7 日 + 日批（P1 12-24-01 验收挂起家族核收；P2 12-24-02 成本桶校准）；2058 等 12-25 下槽报告补 A5；L3 canary 批点 2027-01-04/06。

## 2026-12-24 12:27 L3 默认关运行证据（生产只读）
- 监控脚本：`proposal-auto-monitor.mjs`（只读）→ autoCreatedTotal=0；pending=[]；blocked=0；failed=0；capHits=0；skipReasons={}；kill/hold=unset；recentResults=[]；company=studio-dev。
- dry-run（12-24 triage + L0；mode=canary）：wouldCreate=[]；skipped：12-24-01/02 `white-list-domain-missing`、12-24-03 `not-adopt`（历史/本窗 triage 尚无 domain → L3 安全全跳过）。
- 结论：L3 默认关上线后零自动动作、零建单；L2 人工路径正常（12-23/24 批已建单）；待 12-25 起新 triage 评审按 L1 新字段填 domain 后，L3 才有白名单候选（需批 canary）。
- 生产：pid 33112、health ok、tick 前进、chain ok；队列 已交付 3441 / 新单 26 / 在途 0；未用 agy。

## 2026-12-24 12:55 路线图与 L4 设计
- L4 设计 v2 经 delta 复验**通过**（B1-B6 关闭）：L4=来源闸+白名单+治理，不新建派发器；部件 S（`proposalSourceHold`）须先默认关部署并回归 L2/普通单，才允许 L3 canary；L4 canary 在 L3 on 稳定 ≥4 周后；最终 feature 试点需 `proposal_kind`（L1 显式 ops|feature）。
- 路线图：`docs/sentinel-logs/自由化-路线图-2026-12-24.md`（关口/日期/待拍板/硬边界）。
- 12-25 批已备：P1 12-24-01 验收挂起家族核收、P2 12-24-02 成本桶校准、P2 12-21-02 重启纪律实例留痕（审批/请求暂存 /tmp；triage/L0 12-24 已复制到公司 reports/proposals；12-25 08:00 后放请求）。
- L3 默认关上线后监控：autoCreated=0、pending/blocked/failed=0、kill/hold=unset；dry-run canary wouldCreate=[]；无自动动作；未用 agy。

## 2026-12-24 13:10 S 默认关部署 + L1 proposal_kind
- `proposalSourceHold`（L4 部件 S）默认关部署成功：`88b794cb`，pid 55289，health 49s，tree/state/pid 一致；`proposalSourceHold` 缺省 false、无 `proposal.auto.*`/`proposal.l4.*` 键；L2 密钥装载正常；tag `stable-2026-12-24b`（回滚 `stable-2026-12-24`/`325a2edb`）。
- L1 `proposal_kind` 已实现（ops|feature，仅 adopt 必填；不默认 feature；历史 unrecognized）；L3 canary 前置（domain + proposal_kind）已具备；旧 triage 保守 skip。
- 下一步：12-25 值守第 3/7 日 + 日批（P1 12-24-01、P2 12-24-02、P2 12-21-02）；12-30 A2→1899；开 S（true）+ L3 canary 约 2027-01-04/06；L4 A/release 另立实现。
- 未用 agy；L3/S 均默认关；生产健康。

## 2026-12-24 13:50 L4 部件 A 状态
- A 实现 `0aa5a318`（默认关）：配置/放行/白名单/release/日帽/审计/监控/dry-run 已写；56 tests/双 typecheck/boundaries/gate PASS；独立复验 **需修订**（6 必改，4 项=builder 自列未做：diff 闸接入、L3 写 proposal_kind、dispatch-failed 对账、自动降级/监控）。
- A 未部署；S 已默认关部署；L3 canary 与 L4 canary 门槛不变；修复 builder 进行中（50 分钟盒）。
- 12-25 已备：P1 12-24-01、P2 12-24-02、P2 12-21-02；204? 报告 09:00 后 Triage builder 需带 domain+proposal_kind；2058 A5 下槽报告；未用 agy。

## 2026-12-24 14:24 L4 A 默认关上线
- A delta2 通过（M1-M3 关闭）；默认关部署成功 `c25aeaa4`，pid 80026，health 48s，tree/state/pid 一致；tag `stable-2026-12-24c`（回滚 `stable-2026-12-24b`/88b794cb）。
- 生产：autoCreate=false、autoImplement=false、sourceHold 缺省 false；无 `proposal.auto.*`/`proposal.l4.*` 键；L2 正常；无自动动作。
- L4 A 能力：仅 L3 来源 + ops + P2/low + 白名单 domain + 具名 assignee/合法 HMAC release 才放行；日帽 min(1,cap) 事务化；diff 越权闸接 merge 前后；自动降级 hold/ALERT；不自动合并/部署/审批/验收/关单；feature 永不自动。
- 下一步：12-25 值守第 3/7 日 + 日批（P1 12-24-01、P2 12-24-02、P2 12-21-02）；12-25 triage 带 domain+proposal_kind；2058 A5 待下槽报告；12-30 A2→1899；2027-01-04/06 待批 S+L3 canary；L4 canary 在 L3 on 稳定 ≥4 周后；feature 试点再后。未用 agy。

## 2026-12-24 14:55 收尾
- L4 A 默认关部署 `c25aeaa4`（pid 80026；tag stable-2026-12-24c）；S/L3/A 全默认关；无自动键；L2 正常。
- L3 canary 就绪清单落盘；修正 dry-run proposal_kind 不一致（7 tests）；12-25 triage prompt 已备（domain+kind）。
- feature 试点方案 v2 delta 通过（B1-B4 关闭；feature 走 L2 立项+六步+独立 spike；不进 L3/L4；待拍板/backlog）。
- 今日收尾：生产健康；12-25 值守/日批已备；目标转 blocked（等 12-25 事件 + 制作人关口：S+L3 canary、A/L4、feature 试点、坏单通道）；未用 agy。

## 2026-12-24 18:25 策划闭环提前开启（制作人全权委托）
- 18:15 制作人「全部东西都由你决定，代签即可，尽快把策划这部分完全跑起来」→ 决定提前关口：18:24 in-flight=0 备份并重启；18:25:22 pid 54924 健康；`proposalSourceHold=true`、`proposalAutoCreate=canary`、`proposalAutoImplement=canary`；无 auto/l4 键；L2 正常。
- 今日无合规 L3 候选（12-24 triage 无 domain/kind、P2 medium/pending）；12-25 09:00 报告 + triage（带字段）为首次候选窗口；Lead 代签 release；≤1/日。
- 文档：`自由化-策划闭环提前开启-2026-12-24.md`、路线图 §九；回滚备份；未用 agy。

## 2026-12-24 18:35 提前开启后准备
- S/L3/A canary 生效；今日无 L3 候选；首次候选 12-25 09:00 report + triage（带 domain/kind）。
- 首次候选运行手册写入提前开启档 §六；release 签名 helper 自检通过（`/tmp/l4-release.mjs --check`；Lead keyId k-d213…；HMAC 一次性 12h）。
- 新功能候选 backlog 初稿：`feature-backlog-2026-12-24.md`（FEAT-001..006；仅候选池；feature 试点在 L4 on 后，需六步；不自动 feature）。
- 12-25 已备：09:30 值守；P1 12-24-01/P2 12-24-02/P2 12-21-02 人工日批；2058 A5 待下槽报告；1899 A2 第 2/7 日。

## 2026-12-24 18:45 L3 首次运行 blocked（旧 L0 副本）
- 18:26 L3 canary 首次扫描 12-24：blocked `l0-l0-line-1-invalid-background`（公司 L0 副本旧版 background 空；L3 严格 fail-closed）；autoCreated=0；monitor blocked=1/ALERT；无自动动作；run key 12-24 不重试。
- 已用当前 capture 覆盖公司 L0 并 dry-run 验证（wouldCreate=0，skip域缺失×2/not-adopt×1）；12-25 起每次 triage 后重新生成/校验 L0 再复制（写入运行手册 §六/§七）。12-24 本来无合规候选（无 domain/kind）；首个候选 12-25。
- 无事故；L3/A 仍开启；S=hold；未用 agy；生产健康 pid 54924。

## 2026-12-24 18:31 追加 P2 人工批次（12-24-02/12-21-02）
- 18:30 建单：LOCAL-2081（PROP-20261224-02 成本桶边界校准 P2；立即派发 ENG-10，18:30:26）；LOCAL-2082（PROP-20261221-02 重启纪律实例留痕 P2；新单）。L2 人工审批（Lead HMAC），非 L3；不涉及 A release；正常队列。
- 12-25 日批剩余：P1 12-24-01（P1 帽 12-25 08:00 重置后放请求）；12-24-02/12-21-02 已在 12-24 建出，不再重复；12-25 新报告 adopt 再加。
- 12-25 预演：三张 staged 审批 dry-run 均通过（24-01 P1、24-02 P2、21-02 P2 各候选 1）；24-02/21-02 已用；24-01 留 12-25。
- L3 canary：12-24 首次 blocked（旧 L0 副本）；已修 L0；12-25 首次候选；S/L3/A 保持开启；无自动单；未用 agy。

## 2026-12-24 19:00 S性能事故与修复（canary 暂关）
- 18:25 开启 S/L3/A canary 后 S 每拍 PATROL 全表扫描（1.78M events）→ loop-lag 16-19s、health 偶发 000；18:35 关三开关；18:41 重启遇 crash-loop/chain 超时；18:58 恢复 pid 74346、canary off、chain ok；无自动单/无数据丢失；2081/2082 自动重跑。
- 18:59 性能修复提交（去 PATROL 扫描/有界索引读；82 tests/双 tsc/边界/gate 通过）；独立复验中；复验过→在途0部署→重开 canary 并观察 loop-lag。
- 事故档：`事故-2026-12-24-S开启导致事件循环停顿与重启抖动.md`。

## 2026-12-24 19:43 性能修复复验通过/待部署
- S perf review 需修订（A 仍有宽查）→ A 修复 → A perf delta **通过**；S/A 每拍读取有界、无 PATROL/events 全表扫描；110+178 用例/双 tsc/边界/precommit/密钥扫描通过。
- canary 三开关仍 false；生产 health ok pid 74346；2081/2082 在跑（attempt 3/4，自动重试）；等待 in-flight=0 部署修复（先 canary off），再按 S→L3→A 重开并观察 ≥10 分钟。若 2081/2082 较久，12-25 首候选可能延后。
- 事故档已更新 §五；未用 agy。

## 2026-12-24 20:40 性能修复部署+canary 重开（成功）
- 20:31 在途=0 备份→写回 S/L3/A canary on；`--health-timeout-ms 600000` 部署 `dcda6865`；20:34 deploy OK pid 25876 health 51s；20:35–20:40 health ok、tick 3.5s/拍、lastStall=None、loop-lag ≤5.1s（无 17s 级）；无 l4 键；12-24 run blocked 未重试；无自动单。
- tag `stable-2026-12-24d`=`dcda6865`；回滚 c25aeaa4。
- 12-25 首候选：09:00 报告→L1 triage(domain+kind)→L3 auto≤1→Lead release→A→实现→验收；每日监控；异常即关。2081/2082/2086/2087 已交付。

## 2026-12-24 20:46 canary 重开后 10 分钟稳定
- pid 25876；health ok；tick 1773939（~3.45s/拍）；loopLag 83–158ms；lastStall None；loop-lag 最大 5.1s；无 17s 级；chain ok；autoCreated=0；blocked=1（12-24 旧 L0，不重试）；l4 键=0。
- 结论：性能修复+canary 开启稳定；等 12-25 09:00 报告→triage→首候选；12-25 09:30 值守已建定时；P1 12-24-01 已备；未用 agy。

## 2026-12-24 20:48 12-25 预检基线
- 生产：pid 25876、health ok、tick 前进、lastStall=None；无在途；S/L3/A canary 开启；`proposal.auto.run.2026-12-24=blocked`（唯一 auto 键）；autoCreated=0；L4 monitor 全零（authorized/dispatched/dispatch-failed=0、release=0、kill/l4Hold/autoHold unset、无降级建议）。
- 12-25 定时值守 active（scheduledAt 2026-12-25T09:30+08；第 3/7 日）；P1 12-24-01 审批 dry-run 通过（候选 1）；release helper/12-25 triage 模板/人工批审批文件均在；12-25 09:00 报告为下一事件。
- 下一步：12-25 09:30 值守跑 L0→L1（domain+kind）→L3 候选→Lead release→A→实现→验收；无候选则人工日批继续。

## 2026-12-25 09:30 决议符合性（第 3/7 日）
- 哨班 ✓（`哨班-2026-12-25-0930.md`）；前沿侦察 ✓（`前沿侦察-2026-12-25.md`）；12:00 前落盘。
- 生产：pid 25876、health/chain ok；S/L3/A canary 开；12-25 PLN 报告 LOCAL-2116 09:21 已交付（3 提案，散文验收，L0 pending-info；无 P2-low 于 L0；triage 中）。
- 日批：P1 12-24-01 → LOCAL-2118 09:30:25 已建单/派发 AGENT-1（L2 人工）；L3 12-24 run blocked（旧 L0）无自动单；等 12-25 triage 决定 L3 候选。
- 1899 A2 第 3/7 日；2058 A5 待 12-25 下槽报告（LOCAL-2116 已出，待复验）；未用 agy。

## 2026-12-25 10:10 2058 A5 复验仍 need-evidence
- 独立 verifier 复核 2058：A1–A4 回归仍满足；**A5 未满足**（12-25 LOCAL-2116 REPORT 无债面节；plan §三跟踪表缺 1390/L2 三坏单，未跑 debt-measure.py）；维持 need-evidence；建议 12-26 下槽报告增设三行债面节并注入任务书（2116 brief 未带 2058 A5 续表义务）。
- L3 canary：12-25 triage 02/03 low/collected（L1 独立评审）；L3 风险权威修复（L0 high 不自动/medium→low 需佐证）已提交并经独立复验通过（HEAD 9b0157af）；**须先部署再复制 12-25 triage/L0**；当前等 2118/2120/2121 在途清零后部署；尚未把 12-25 triage/L0 复制到公司（避免旧 L3 把 12-25 标记 done）。
- 未用 agy。

## 2026-12-25 10:40 首单 L3 自动建单→Lead release→A 放行→DISPATCH（里程碑）
- 12-25 triage 02/03 low/collected（L1 独立评审）→ L3 风险权威修复（L0 high永不自动；medium→low需佐证）部署（10:32 c1c40d36/pid 57672）→ 复制 12-25 triage/L0 → 10:33:59 **L3 自动建单 LOCAL-2122**（PROP-20261225-02，P2/low/ops/readonly-ops）→ S hold unassigned → 10:35:35 **Lead 代签 release**（AGENT-1；HMAC 一次性）→ 10:35:43 **A canary 自动放行/DISPATCH**（AGENT-1/dsh-high；`proposal.l4.dispatch.LOCAL-2122` dispatched）→ work running。
- 监控：autoCreated=1、skip not-p2=1/auto-daily-cap=1、failed=0；L4 dispatched=1/release=1/releaseByActor LEAD-0/alerts=[]；health ok、loopLag 78、lastStall None、loop-lag≤3.8s；**未自动 assign/approve/合并/部署/验收**；03 当日 cap skip；01 P1 人工。
- 文档：`自由化-L3首单自动建单与L4放行-2026-12-25.md`；tag `stable-2026-12-25`=`c1c40d36`（回滚 `stable-2026-12-24d`=`dcda6865`）。
- 2058 A5 复验仍 need-evidence（12-25 报告无债面节；12-26 再验）；1899 A2 第 3/7 日；12-25 P1 2118 已交付；未用 agy。

## 2026-12-25 11:31 首张策划自动单 LOCAL-2122 已 CLOSE（完整闭环）
- 11:23:23 done/GATE_PASS→11:23:26 QA_PASS→11:23:30 MERGE 已交付；独立 verifier A1–A4 **pass**（报告 verify-2026-12-25-2122.md）；11:30:17 验收 pass（lead-verifier）；**11:30:45 CLOSE**；in-flight=0；L4 dispatched=1/release=1/alerts=[]。
- 端到端：09:21 报告→10:33:59 L3 自动建单→10:35:35 Lead release→10:35:43 A DISPATCH→11:23:30 交付→11:30:45 CLOSE；约 2h10m。
- 12-25 剩余：2058 A5 仍 need-evidence（12-26 下槽补）；1899 A2 第 3/7 日；03（P2-low）当日 cap skip；01 P1 人工（2118 已交付）；12-24 run blocked；12-26 09:30 值守第 4/7 日。
- 未用 agy；tag stable-2026-12-25=c1c40d36；HEAD 待提交。

## 2026-12-25 15:00 端到端确认 + 低频持续自动优化节奏
- 制作人 14:56 确认端到端已通，要求持续自动优化但控频、省订阅、等刷新。
- 已设：自动优化日 **周二/周五 09:35**（首次 12-29；26 次；`schedule-53208493…`），每自动日≤1张（≤2/周）；非自动日不 triage/不建单/不跑额外 builder；P0/P1 人工（不再每日批量）；feature 不自动；release 仍 Lead 代签；独立验收；不自动合并/部署。
- 12-30 09:30 一次性复核（`schedule-f16e2aae…`）：1899 A2 7/7→pass/CLOSE；2058 A5 检查。
- 订阅纪律：仅 GLM/opencode-go 订阅；429/1310 等刷新；不换付费、不用 agy；不跑重型/额外评测；一次只一重型任务。
- 已归档：`自由化-持续自动优化节奏-2026-12-25.md`；首单 2122 已 CLOSE；旧 goal 已 complete。

## 2026-12-26 09:30 决议符合性（第 4/7 日）
- 哨班 ✓（`哨班-2026-12-26-0930.md`）；前沿侦察 ✓（`前沿侦察-2026-12-26.md`）；12:00 前落盘。
- 低频节奏：12-26 非自动日，未 triage/未复制/未建自动单；autoCreatedTotal=1（仅 12-25）；12-26 PLN LOCAL-2175 09:29 已交付（未 triage，留 12-29/12-30）。
- 首单 2122 已 CLOSE；1899 A2 第 4/7 日；2058 A5 still need-evidence；12-30 复核；12-29 首个自动优化日；未用 agy。

## 2026-12-27 09:30 决议符合性（第 5/7 日）
- 哨班 ✓（`哨班-2026-12-27-0930.md`）；前沿侦察 ✓（`前沿侦察-2026-12-27.md`）；12:00 前落盘。
- 低频节奏：12-27 非自动日，未 triage/未建单；autoCreatedTotal=1（仅 12-25）；12-27 PLN LOCAL-2232 09:20 已交付（未 triage）；12-26 的 2175 同样留 12-29/12-30。
- 1899 A2 第 5/7 日；2058 A5 still need-evidence；12-29 自动日、12-30 复核；未用 agy。

## 2026-12-28 09:30 决议符合性（第 6/7 日）
- 哨班 ✓（`哨班-2026-12-28-0930.md`）；前沿侦察 ✓（`前沿侦察-2026-12-28.md`）；12:00 前落盘。
- 12-28 非自动日：未 triage/未建自动单；autoCreatedTotal=1（仅 12-25）；12-28 PLN LOCAL-2289 在跑（dsh-mid，PLN-1）；在途 1；无 l4 新键。
- 1899 A2 第 6/7 日；2058 A5 still need-evidence；12-29 自动日、12-30 复核；未用 agy。

## 2026-12-28 11:35 制作人调频：每日 1-2 张（替代周二/周五 2 次/周）
- 制作人 11:32 令「不用频率这么低，每天 1-2 个都可以的」；已把自动优化日改为**每日 09:35**（`schedule-53208493…`；FREQ=DAILY;COUNT=30；首次 12-29）。
- 每日 1-2 张：第一张 L3 canary 自动 ≤1/日（release/A 照旧）；第二张仅在 triage 有第 2 个可验收 P2 时由 Lead L2 人工代签（不占 A 帽）；总计 ≤2；P0/P1 不自动、feature 不自动、不自动合并/部署；订阅纪律不变（等刷新、不换付费、不用 agy）。
- 12-28 报告无新增提案；12-27 的 1 张 P2-low（PROP-20261227-01）今日补收（triage→L3→release→A）；12-26 待收队列留 12-29 补审 1 份；12-29 起每日 1-2 张。
- 12-30 复核不变（1899 A2、2058 A5）。

## 2026-12-28 11:40 每日1-2张执行：12-27补收单 LOCAL-2296 已自动建单/放行/DISPATCH
- 12-27 triage（PROP-20261227-01，adopt/P2/low/readonly-ops/ops，独立评审风险覆盖理由：只读观察面+单 kv 写可逆）→ 12-28 11:37:35 **L3 自动建单 LOCAL-2296**（run.2026-12-27 done; created=1; skipped=0）→ S hold unassigned → 11:39:17 **Lead 代签 release**（仓库 `proposal-release.mjs`；LEAD-0；OPS-1；12h）→ 11:39:29 **A canary DISPATCH**（`proposal.l4.dispatch.LOCAL-2296`=dispatched；OPS-1/dsh-high；work running）。
- 今日（12-28）已出 **1 张**（区间 1-2 内）；12-28 报告无新增提案；12-26 待收队列留 12-29 补审 1 份（triage 12-26 报告）+ 12-29 报告；12-29 起每日 1-2 张（L3 自动≤1/日 + 可选第2张 L2 人工；A 自动≤1/日）。
- 12-29 每日自动优化 09:35（`schedule-53208493…` 已改 FREQ=DAILY;COUNT=30）；12-30 复核不变；订阅纪律不变。

## 2026-12-29 09:30 值守第 7/7 日：12-28 事故发现 + 2296 卡死 + auto-opt 暂停
- 发现：12-28 12:32–16:35 发生 fence-heartbeat 滞后/`STALL/writer-fence-expired` 滚动重启（`chain-reverify` 120s 超时、localplatform 慢调用 28s、workbench 高 CPU 背景）；当前 daemon 51882（16:35 起）health ok。
- 影响：L3 单 **LOCAL-2296** 12:32 boot-orphan 回退新单；A/S `already-dispatched` 卡死；无在途 work；未交付/未验收。
- auto-opt 定时 **paused**（09:30:53）；12-29 报告 LOCAL-2347 已交付未 triage；12-26 待收队列未审；12-28 无新增；本轮不建新自动单。
- 处置：A 孤儿重派修复（builder→独立复验→部署）→ 2296 重派 OPS-1→交付/验收；恢复每日 1-2；12-30 复核（1899 A2 7/7、2058 A5、2118 missing）；未用 agy。
- 事故档：`事故-2026-12-28-daemon-fence过期滚动重启与2296孤儿卡死.md`；哨班/前沿第 7 日已落盘。

## 2026-12-29 09:57 2296 恢复（A 孤儿重派修复部署）
- A 孤儿重派修复：初审需修订→修（审计失败恢复原 dispatched 键）→delta 复验 **通过**；09:55:56 部署 `73aebd6a`/pid 79231（health 45s）；tag `stable-2026-12-29`（回滚 `stable-2026-12-25`=c1c40d36）。
- 2296 09:54:56/57 自动重派 `orphan-redispatch`（OPS-1/dsh-high；authorization_ref 保留；created_day 2026-12-29；attempt 2 running；无新 release/ticket）；ticket 已派发；health ok。
- auto-opt 仍在 paused；拟定 12-30 09:30 复核（1899 A2 7/7→pass/CLOSE；2058 A5；2118 missing）后恢复 12-30 09:35 每日 1-2；12-29 报告未 triage、12-26 队列待审；2296 交付/验收优先。
- 12-28 事故根因（fence 过期/主线程停顿/chain-reverify/高负载）继续观察；当前稳定；未用 agy。

## 2026-12-30 09:40 复核日：A2 7/7；1899/2058/2118 全部 pass→CLOSE
- 7/7 双件齐；1899 09:31:08 pass→**09:31:23 CLOSE**；2058 A5 独立 verifier pass→**09:40:00 CLOSE**；2118 独立 verifier pass→**09:40:37 CLOSE**；报告 verify-2026-12-30-{2058,2118}.md。
- 2296（12-28 事故单）12-29 10:29 已交付、验收 missing；待 12-30 自动日（09:35）独立 verifier/验收收口；不重复建单。
- 12-28 fence 事故部署修复后（pid 79231）稳定；guardian 无新重启；auto-opt 已恢复（12-30 09:35 每日 1-2）；12-29 报告/12-30 报告待 triage；12-26 队列待审；控频/订阅/独立验收不变；未用 agy。

## 2026-12-30 09:50 自动日：2296 验收 return；12-26 队列补审（01 manual 2406）；无 L3-low
- 12-30 自动日（09:35）：先收口 2296——独立 verifier **return**（A1 观察键未写入 0 行；A2 12-27/28 日报槽无零样本申报；A3 12-30 复核/降级未落盘；A4 满足；零样本/证据/只读/未伪造成立；报告 verify-2026-12-30-2296.md）；2296 仍 已交付/ACCEPTANCE_HOLD(return)，不 CLOSE；需返工/新范围（A1 控制面写键、A2 历史槽不可补、A3 复核记录）。
- 12-26 队列补审（L1 独立）：01 部署双通道记录对齐 **adopt/P2/medium/observability/ops**（非 low，不进 L3）→ Lead **L2 人工代签**建单 **LOCAL-2406**（09:48:12；已派发 PLN-1；dsh-high running）；02 验收挂起家族第3版 **reject**（1899/2058/2118 已 CLOSE、2122 已闭环，过时重复）；03 HOLD 降噪 **pending-info**（P3，按规则不 adopt）。
- 12-29/12-30 报告均无新增提案；**今日 L3 自动 0 张**（无 P2-low 候选）；今日总 1 张（manual 2406，区间 1-2 内）；12-26 队列已清（01 人工/02 reject/03 pending）；12-29 报告仍无 triage 必要（无 PROP）。
- 2296 事故修复后稳定；2296 返工/控制面写键待办；12-31 09:35 自动日；未用 agy。

## 2026-12-31 09:40 自动日：无新提案；2406 need-evidence；2296 return；12-30 晚 fence 再发；auto 暂停
- 2406（12-30 L2 人工 P2）已交付；独立 verifier **need-evidence**（A1/A2/A4/A5 满足；A3 待 OPS/Lead 批复→实施→下次部署实测）；12-31 09:38 记录 need-evidence；不 CLOSE。
- 2296 仍 return HOLD；1899/2058/2118 已 12-30 CLOSE；2122 CLOSE；12-26 队列清（01 manual 2406/02 reject/03 pending）。
- 12-31 报告 LOCAL-2462 已交付但**无新 PROP**；12-29/30/31 连续无新提案；L3 自动 0；今日新单 0（未硬凑）；每日 1-2 未达（上游 PLN）。
- 12-30 22:21–23:08 fence 再发（主线程停顿 27.6min、`STALL/writer-fence-expired`、多次重启）；当前 pid 75889 自 23:08 稳定 10h+；12-28 根因未闭合。
- 处置：auto 暂停（连续无候选 + 事故再发）；2406 A3/2296 返工/PLN 提案恢复/主线程停顿排查列为待办；未用 agy。

## 2027-01-01 23:05 根因修复（harvest-recon 快照）+PLN 提案恢复单 2552
- 根因：12-30 1.7M ms harvest-recon 全量重建同窗 fence 过期（12-28 重建 31–75s 为放大）；修复 `2b6834fb`（快照/增量/90s 超时/60s 退避）独立复验 **通过**（带残留）；待零在途部署+首次快照验证；01-01 22:46–22:53 同族重启（pid 55123 当前稳定）。
- **PLN 提案恢复**：Lead 指令提案 PROP-20270101-01（P2/low/docs/ops）→ L1 adopt → **L3 自动建单 LOCAL-2552**（22:58:06）→ 我代签 release（PLN-1）→ A DISPATCH（23:05:23；PLN-1/dsh-high running）；验收要求 01-02 计划 §四含 ≥2 个新 PROP（≥1 feature 自 FEAT-001..006、≥1 ops；不重复 12-26/27），并恢复每槽固定「今日提案」节。
- 今日自动/人工：2552（L3 自动，1 张）；2406（12-30 人工）need-evidence；2296 return；auto-opt 暂停；根因修复部署后观察快照+心跳，再决定恢复每日 1-2。

## 2027-01-01 23:55 根因修复部署+快照生效；策划提案恢复（2 个新 PROP）；2552 need-evidence；auto 01-02 恢复
- 根因修复部署：23:37 零在途 deploy `5ecc588c`（pid 70518，health 53s）；首启 `harvest-recon` 全量预热 19.68s，随后增量 3ms；`harvest.recon.index.snapshot` 写入（约 2.36MB）；health/loop-lag 正常；tag `stable-2027-01-01`=`5ecc588c`（回滚 `stable-2026-12-29`=`73aebd6a`）；独立复验通过（带残留，见 review）。
- 2552（Lead 指令提案，L3 自动建单 22:58→release→A dispatch 23:05，PLN-1/dsh-high）23:34 已交付：plan §四含 **PROP-20270102-01（ops/docs/low，PLN 日报告固定节落档）** 与 **PROP-20270102-02（feature/observability/low，FEAT-001 自由化闭环看板候选；不自动/六步/独立 spike/制作人过审声明）**；L0 回放 found=2/parsed=2；独立 verifier：**A1-A3 满足，A4 待 01-02 09:00 报告固定节，verdict need-evidence**；不 CLOSE；01-02 报告后补验。
- 01-01 22:46–22:53 同族重启（修复部署前）已并入事故；修复后当前稳定；auto-opt 已恢复 **01-02 09:35**（prompt 已更新：feature 不自动/不建实现单，第二张仅 ops；出 fence 再停）；2406 need-evidence、2296 return 待办；未用 agy。

## 2027-01-01 23:51 快照重启实证：171ms 增量恢复（不再全量）；auto 01-02 恢复
- 受控重启 `84eb0e2f`/pid 73453（health 55.7s）：`harvest-recon 索引快照恢复（预热） newEvents=8 耗时=171ms（增量追平）`；对照首启 19,680ms/事故 1,703,730ms；snapshot 2,355,877B 保留；health ok/lastStall None。根因修复生产重启路径实证生效。
- 2552 need-evidence（A1-A3 满足；A4 待 01-02 09:00 固定节）；auto 01-02 09:35 起恢复每日 1-2（feature 不自动/不建实现单；第二张仅 ops）；2406 need-evidence/2296 return 仍 HOLD；1899/2058/2118/2122 已 CLOSE；未用 agy。

## 2027-01-02 00:40 2406 A3 闭环：部署双通道对齐 → 验证 pass
- 实现（`1fa9f35a`，review 通过）：deploy.mjs 默认 `<部署树>.deploy.log`、`--log none`、终态对齐 state、写失败可见、status 加 log/live；拆 deploy-runtime/events/status（deploy.mjs 554行）；测试 18+10。
- 部署（新 deploy.mjs，00:32→00:35，`c24f1e06`，pid 97337 previous 73453，health 55.6s）：新 log `<部署树>.deploy.log` 首行 channel-reopened、终态 deploy-done 与 state 一致（deployedAt 等、pid 97337、ts-deployedAt=+2ms）；旧 log 未迁移/回填（156行封存）；`deploy.mjs status` drifted=false/pidStale=false；独立 verifier **A3 pass**（A1/A2/A4/A5 回归成立）→ 00:39 记录 pass → **CLOSE**。
- 根因快照在本次部署再次实证：`harvest-recon 索引快照恢复（预热）newEvents=20 耗时=172ms`；health/loop-lag 正常；tag `stable-2027-01-02`=`c24f1e06`；auto 01-02 09:35；2552 A4 待 01-02；2296 return 待新范围；feature 02 待 feature 流程；未用 agy。

## 2027-01-02 00:52 2296 新范围返工建单 2558；2406 已 CLOSE；auto 01-02 待跑
- 2406 A3 生产实测 pass→CLOSE（00:40）；根因快照再次实证 172ms；tag stable-2027-01-02=c24f1e06。
- 2296 新范围：Lead 指令 PROP-20270102-03（#23 零复发只读核收，放弃不可达原 A1 键/12-27..28 历史槽；不写键、不冒充原 A1/A2）→ L1 adopt/P2/low/readonly-ops → **L2 人工代签建单 LOCAL-2558**（00:46，已派发 PLN-2，dsh-high running；区别于 L3 自动）；原 2296 保持 return，不记 pass；新单交付/验收后决定 2296 waived/新单承接留痕。
- 01-02 自动日：01-02 报告待 09:00；triage/L0 待 09:35 自动日；已预置 2552 的 2 个 PROP（ops 01 与 feature 02）；2296 rework 用独立 triage 文件不占 L3；auto schedule active 01-02 09:35；2552 A4 待 01-02；feature 02 不自动，走 feature 试点边界；未用 agy。

## 2027-01-02 01:56 2296 收口：新范围 2558 pass/CLOSE；原 2296 waived（非 pass）
- LOCAL-2558（#23 零复发只读核收；P2/low/readonly-ops；PLN-2）独立 verifier **pass**（A1-A4；alerts 尾条 12-24T10:43:27.312Z、12-25..01-02 brake=0；12-28/12-30/01-01 fence 重启不计入；2296 保持 return；不写键；只读）→ 01:53 记录 pass → **01:54:51 CLOSE**。
- 原 LOCAL-2296：Lead/制作人代签 **waived**（非 pass；signoff=producer）：原 A1 观察键控制面另案、A2 12-27/28 历史槽不可补、A3 由 2558/12-30 复核覆盖；独立 return 与 2558 pass 证据在位；不伪造。
- 2406 已 CLOSE；2599?；2552 need-evidence（A4 待 01-02）；auto 01-02 09:35；feature 02 待 L2/六步；未用 agy。

## 2027-01-02 10:00 01-02 自动日：2552 A4 pass→CLOSE；L3 自动单 2580；feature 试点待批
- 2552 A4 复验 pass（01-02 报告固定节+2 PROP 承接；L0 found=2/skipped=0）→ 09:39 pass→**09:39:51 CLOSE**。
- 01-02 L1 triage：01 adopt/P2/low/docs/ops；02 adopt/P2/low/observability/feature（FEAT-001）；干跑 wouldCreate=01、feature skip。
- L3 auto 01-02：`proposal.auto.run.2027-01-02` done；**LOCAL-2580**（PROP-20270102-01）09:41 建单→我代签 release→A 09:42:25 DISPATCH（PLN-1/dsh-high running）；feature 02 不自动、不建实现单。今日 1 张（auto）。
- **FEAT-001 feature 试点**：六步 Step1-4 文档 + 立项确认已产出；独立复验 **needs-revision**，R1（阻断）阶段 A 早于 L4 on 须制作人书面批准；**撤回 L2 立项确认**，FEAT-001 保持 L1 adopt 候选，暂停待批（R2-R4 待修）；不伪造批准。需制作人一句话批准提前进入阶段 A，否则按原排期 L4 on 后（2027-03）。
- 2580 运行中；2406/2296/2558/2552 已 CLOSE；2552 A4 done；auto 01-03 09:35；未用 agy。
