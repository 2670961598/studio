# 独立验收报告 · LOCAL-1999 / LOCAL-2000 / LOCAL-2001 / LOCAL-2056（2026-12-24）

- 验收人：独立验收 verifier（非上述单据 builder）｜模型：opencode-go/dsflash
- 验收时刻：2026-12-24T02:26Z–02:31Z（UTC）
- 依据：四单 `platform/issues/LOCAL-*.jsonl` created `input.description` 的冻结验收标准、工位 `REPORT.md`/`plan.md`/证据件、仓面 `docs/` 现状、`ledger.sqlite` 只读查询（`mode=ro`/`sqlite3 -readonly`）。
- 路径约定：`.AIWS/...`、`company/...` 相对公司目录；`docs/...` 相对仓根。不写宿主绝对路径。
- 纪律：只读核验；除本报告外零写入；未改代码/生产/台账/平台；未 commit/push。四单 `ticket_mirror` 均为 `已交付`，但台账无对应验收事件——不因交付状态自动判过。

## 一、结论摘要

| 单 | 提案 | 结论（verdict） | 逐条证据 | 未满足项 | 建议 |
|---|---|---|---|---|---|
| LOCAL-1999 | PROP-20261220-03 槽位延迟三段观测面（P2） | **return** | A1 满足（`deliverables/plan.md` L11–83）；A2 部分（REPORT L82、replay L15–20：36.2h 命中、31.2h 实为 55.231h）；A3 部分（REPORT L83、pln-report-lines L1–80：三报仅散文叙述）；A4 满足（behavior-final L101–118，脚本 `total_changes=0`） | A2 硬条件「31.2h/36.2h 两值命中」未达（仅 1/2，台账真值 55.231h）；A3 三份日报未落固定三行格式，且转述历史值含 31.23h 错值与槽标偏移 | 先勘误验收/叙述口径（A2 改按台账 55.2h 或 PLN-1 勘误）；PLN-1 自下槽起按固定三行连跑三槽后复验 A3；A4 维持 |
| LOCAL-2000 | PROP-20261222-03 notify 失败链归因件（P2） | **return** | A1 满足（`evidence/A1-三查只读输出.txt` L5–69，逐项带 UTC 时刻）；A2 部分（归因档案 L17–142、L1–3 内容完备，但未落规范路径）；A3 未满足（REPORT L69–74；复核时近 24h 35/35 仍 `sent=0`，无豁免）；A4 满足（REPORT L1–3） | A2 档案仅在工位 `deliverables/`，仓面 `docs/sentinel-logs/` 无此文件；A3 无连续 24h `sent>0`，亦无制作人显式豁免留痕 | 授权导入档案至 `docs/sentinel-logs/` 并校 sha256；制作人恢复 chatd 后按口径读回 24h，或出具显式豁免；之后可转 `need-evidence`/`pass` |
| LOCAL-2001 | PROP-20261220-01 canary 启用/升级重启纪律执行规程（P1） | **return** | A1 部分（规程 `deliverables/docs/20b-…md` L1–258 三段/引用齐，但仓面 `docs/20b-…md` 不存在且为未签批呈批稿）；A2 满足（同档 L110–179）；A3 未满足（待后续实例；REPORT L54–57）；A4 满足（演练档 L20–60，9 步）；A5 部分（基线 11 行/5 单经只读复核；规程后实例列为空，REPORT L68–79） | A1 规程未落仓 `docs/`、未签批生效；A3 无「下一实例执行前快照/审批/事件」；A5 缺规程后实例列 | 走授权落仓与制作人/Lead 二选一签批；下一真实重启按规程留快照/审计行后补 A3、A5；在此之前状态应记 `need-evidence` |
| LOCAL-2056 | PROP-20261223-02 cost-close 双面口径对账件（P1） | **pass** | A1 满足（plan L111–147；独立只读复核 12-21 预测面 133 行/$53.5628、实关 9 格/$38.2234）；A2 满足（plan L149–175；事件 2026-12-23T11:55:01Z `rows=6;usd=23.1100` ↔ 预核 $20.1595/6 格）；A3 满足（plan L177–203；INT-1 S $29.8845/11 行 ↔ E $26.9467/10 行，差 −$2.9377；桶级 −$2.9505）；A4 满足（plan L22–109 口径成文＋T-CLOSE/T-PRED/T-PRED-END 模板，Q21 实跑） | 无（注：A3 验收写「−$2.95」为桶级/近似值，单格全精度差 −$2.9377，交付件已分列；口径入仓 `docs` 仍待制作人裁示，不属 A4 字面要求） | 可判通过；12-23 桶 due 2026-12-24T11:55Z 的实关核验及口径入 docs 另按既有移交跟进 |

**verdict 摘要：LOCAL-1999=return｜LOCAL-2000=return｜LOCAL-2001=return｜LOCAL-2056=pass**

## 二、逐单验收明细

### 2.1 LOCAL-1999（PROP-20261220-03）

| 项 | 判定 | 证据 |
|---|---|---|
| A1 选定路线并落盘三段定义/计算式 | 满足 | `.AIWS/departments/研发部/ENG-5/tickets/LOCAL-1999/att1/deliverables/plan.md` L11–27（选 b：PLN 日报固定三行；a 键缓行）、L37–49（fire/dispatch/harvest 定义）、L51–69（计算式）、L71–83（固定三行模板＋12-20 槽样例） |
| A2 12-19/12-20 回放命中 31.2h/36.2h | 部分（不达硬条件） | 同工位 `REPORT.md` L82、`deliverables/evidence/slot-latency-replay.md` L14–20；独立只读查询台账：12-19 槽 PATROL ts=1797642015244、DISPATCH ts=1797840847990 → 198,832,746 ms＝55.231h；12-20 槽 PATROL ts=1797728414838、DISPATCH ts=1797858751289 → 130,336,451 ms＝36.205h。仅 36.2h 命中，31.2h 未命中 |
| A3 连续 3 份日报含该行且可复算 | 部分 | `deliverables/evidence/pln-report-lines.md` L1–80；对应生产日报 `company/reports/研发部/2026-12-22-report-研发部-LOCAL-1876.md` L7/L77–78、`…LOCAL-1937.md` L33、`2026-12-23-report-研发部-LOCAL-1994.md` L6/L22：三报均为散文叙述（仅火→派段），非选定路线要求的固定三行；转述历史值 31.23h 与槽标存在错值（本槽值 15.22h/0.97s/0.957s 可复算一致） |
| A4 零调度/派发/计费行为改动 | 满足 | 同工位 `deliverables/evidence/behavior-final.md` L101–118：配置面/daemon_kv 键集/daemon.yaml/框架仓 4 件 IDENTICAL，运行面差异逐一对应 daemon 自身整点动作；`deliverables/slot-latency-replay.mjs` L76–77 `readOnly:true`＋`PRAGMA query_only=1`，replay L14 `total_changes=0`；独立只读查询 `daemon_kv` 无 `slot_latency%` 键（0 行） |

**未满足项**：A2（两值命中硬条件仅满足 1/2）；A3（固定三行未入日报；历史转述错值）。  
**建议**：返 PLN-1 做叙述勘误并按 `plan.md` §四固定三行连跑三槽；验收方对 A2 的 31.2h 值作勘误/改判说明，不改台账凑数。A1/A4 证据可复核，保留。

### 2.2 LOCAL-2000（PROP-20261222-03）

| 项 | 判定 | 证据 |
|---|---|---|
| A1 chat.sock 三查只读证据落盘 | 满足 | `.AIWS/departments/研发部/QA-3/tickets/LOCAL-2000/att1/deliverables/evidence/A1-三查只读输出.txt` L5–26（文件/属主/权限，时刻 02:48:57Z–02:48:58Z）、L28–54（chatd pid 1367 存活，02:48:58Z–59Z）、L56–69（`connect` ECONNREFUSED，02:48:59Z；pcb 表 1 条监听），并含补录 03:08:18Z |
| A2 根因归因档案落盘 `docs/sentinel-logs` 相对路径 | 部分 | 工位档案 `deliverables/归因-PROP-20261222-03-notify失败链-2026-12-23.md` L17–29（8 层链定位）、L59–97（120 事件 sent=0/failed=122 样本与取数口径）、L119–142（R1–R5 与未定项）；但仓面 `docs/sentinel-logs/` 不存在该文件（交付件 L9、plan §二自述未落盘），规范路径未达 |
| A3 连续 24h `sent>0` 或制作人显式豁免 | 未满足 | 同工位 `REPORT.md` L69–74 自报未满足；独立只读查询 2026-12-23T02:26Z 前 24h `PATROL notify=sent:*` 共 35 行、`sent=0` 35 行；无制作人豁免记录（工单 JSONL 无豁免事件/评论） |
| A4 报告头三行对齐 20-04 补料三件 | 满足 | `REPORT.md` L1–3=`owner=PLN-1`、`目标窗=下槽起 3 日内`、`取数口径=近 3 窗 notify 归因样本`；归因档案 L1–3、`deliverables/plan.md` L1–3 同文 |

**未满足项**：A2 规范路径落盘（内容已在工位成稿）；A3 修复验证/豁免缺失。  
**建议**：制作人/PLN-1 授权导入归因档案至 `docs/sentinel-logs/` 并校 sha256；制作人按修复建议重启 chatd 后由 PLN-1 连续 24h 读回，或留显式豁免；完成后复核 A2/A3。

### 2.3 LOCAL-2001（PROP-20261220-01）

| 项 | 判定 | 证据 |
|---|---|---|
| A1 规程落盘 `docs` 下，含三段并引 docs/17-§2 与 12-21 L2 运行档 §五 | 部分 | `.AIWS/departments/研发部/ENG-12/tickets/LOCAL-2001/att1/deliverables/docs/20b-canary启用与升级重启纪律执行规程.md` L1–258：§2.1 L42–62、§2.2 L64–81、§2.3 L83–108，引用 L5/L21/L232–235；但仓面 `docs/20b-…md` 不存在（REPORT L42–46 自述规范位待落仓），且件首 L3 为「呈批稿 v1，待签批生效」 |
| A2 硬门＋制作人/Lead 二选一签批例外路径与记录字段 | 满足 | 同档 L110–115（在途非零禁直接重启）、L117–139（例外路径与二选一签批）、L141–177（16 字段审批记录＋审计行字段）；演练档 L45–60 给出字段样例 |
| A3 下一重启实例前只读在途快照/零在途或受权通道审批与事件 | 未满足（待后续实例） | 同工位 `REPORT.md` L54–57、plan 待办：本单期间生产无重启实例；现势快照 ×2 均为 `INFLIGHT_NONZERO`（`evidence/inflight-snapshot-20261223T033706Z.txt`、`…T041033Z.txt`），不充作实例前快照；无实例审批/事件 |
| A4 例外分支回放演练 1 次并产出记录 | 满足 | 同工位 `deliverables/sentinel-logs/演练-例外分支回放-2026-12-21三连重启-2026-12-23.md` L20–60：9 步（非零→硬门→通道未开→分支 A 择窗→超预算裁决→假设窗取数 0），附录 L87–119 为真实只读输出（假设窗 0 行、实况窗 4 行） |
| A5 量化对照表（基线 vs 规程后实例） | 部分 | 同工位 `REPORT.md` L68–79 两列表；基线列 4/4/3＝11 行、5 张工单，独立只读查询 12-21 09:15–09:40Z `status='interrupted'` 为 11 行（1732/1733/1735/1737/1739）；规程后实例列为「无实例」（REPORT L74、L79） |

**未满足项**：A1 规范落仓/签批未完成；A3 待下一重启实例；A5 规程后实例列为空。  
**建议**：制作人/Lead 二选一签批并授权落仓（`docs/20b-…`、两脚本、演练/审计台账），随后下一真实重启实例按 §五-A 留快照/审计行补 A3、A5；落仓后至实例发生前状态记 `need-evidence`，不以演练值充实例值。

### 2.4 LOCAL-2056（PROP-20261223-02）

| 项 | 判定 | 证据 |
|---|---|---|
| A1 12-21 两面对账行＋根因三件 | 满足 | `.AIWS/departments/研发部/AGENT-1/tickets/LOCAL-2056/att1/deliverables/plan.md` L111–147；`deliverables/evidence/ledger-queries.md` Q1/Q2/Q6/Q9/Q11/Q13/Q15（读时刻 2026-12-24T02:10:49Z–59Z）。独立只读复核：UTC 起算 12-21 预测面 133 行/$53.5628（done 120＋failed 2＋interrupted 11，非 done 的 $0）；`cost_daily` final 9 格/$38.2234；+08 起算 90 行/$41.1739、R1 落账面 87 行/$38.2234；根因三件＋跨日界 R1 补记均在 §2.2 L124–133 |
| A2 12-22 实关核验行 vs +08 预核 | 满足 | plan L149–175；独立只读：`REPORT_COST_CLOSE` 2026-12-23T11:55:01Z `date=2026-12-22;rows=6;usd=23.1100`；`cost_daily` 12-22 final 6 格/$23.1100；+08 起算 53 行/$20.1595；E 面 56 行/$23.1100。实测高于提案预期带，对账件已如实披露（L169–175） |
| A3 INT-1 跨日界切分实测行 | 满足（含精度说明） | plan L177–203；独立只读：INT-1×glm/GLM-5.3 +08-12-21 起算 11 行/$29.8845，关账（E/C）10 行/$26.9467，单格差 −$2.9377；12-21 桶跨界流出合计 −$2.9505（3 张整单）。验收写的「−$2.95」对应桶级/近似值，交付件 L190–197 已分列两义 |
| A4 口径成文＋两查询模板 | 满足 | plan L22–109：关账面=cost_daily 人×模型用量聚合＋+08 日界（L26）、预测一律用 +08 起算面（L37）、T-CLOSE/T-PRED/T-PRED-END（L53–87）；Q21 模板逐字实跑（读时刻 2026-12-24T02:11:02Z） |

**未满足项**：无。验收标准外待跟进（不构成本单 A1–A4 缺口）：12-23 桶实关 due 2026-12-24T11:55Z 的核对；口径入仓 `docs` 待制作人裁示；R1 是否改按时间比例切分属另案。  
**建议**：判 `pass`。后续按 `plan.md` §1.5 每槽例行两行/三行沿续，到 due 后核 12-23 桶实关；口径入 docs 另经批示流。

## 三、范围/越权与证据可复核性核对

1. **只读/零改动范围**：四单工作台产物均在各自 `.AIWS/.../att1/` 内；未发现仓内代码改动或生产配置/台账写入。1999 只读脚本 `readOnly`＋`query_only` 且 `total_changes=0`；2056 取数脚本只用 `mode=ro` 读取且零写入；2000/2001 均为文档/只读诊断，2001 脚本仅存工位。
2. **越权核查**：未发现越权写生产/台账/平台；2000、2001 的 `docs/` 未落仓是写域受限后的待授权事项，按验收条款分别记 A2/A1 未达，不按「越权」处罚，但也不能计为满足。
3. **台账/工时**：四单 `work_records` 均为 attempt 1、`status='done'`；`ticket_mirror` 均为 `已交付`（1999/2000/2001 交付于 2026-12-23，2056 交付于 2026-12-24）；未查到 `ACCEPTANCE` 事件，故本报告为独立验收结论。
4. **未伪造/未隐瞒**：四单均主动申报自身缺口（1999 A2/A3、2000 A2/A3、2001 A3/A5、2056 提案预期偏差与口径待入 docs），与本次只读复核一致。
5. **门禁**：本报告落盘后自跑 `node scripts/ops/precommit-gate.mjs`（扫描仓面秘密＋V0 文档自检；默认不跑 typecheck/boundaries），结果见 §四。

## 四、门禁自跑

- 命令：`node scripts/ops/precommit-gate.mjs`
- 结果：**PASS / exit=0**（`scan-repo-secrets` ok:true 且 newHits=0；`v0-doc-check` exit 0；可选步未启用已明示）。
- 本报告为唯一新增文件；未改代码/生产/台账/平台；未 commit/push/部署。
