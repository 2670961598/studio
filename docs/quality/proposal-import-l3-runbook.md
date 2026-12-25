# L3 自动建单运行/回滚/演练说明（默认关）

> 依据：`docs/quality/proposal-import-l3.md` §5/§6/§8。本文件只给操作口径；**未改生产 yaml/台账/平台**，
> 生产启用须另立批准单（备份 yaml → 校验 → 授权窗口重启；不杀在途 worker）。所有命令不含宿主路径。

## 1. 默认关验证（未启用）

- 配置保持 `proposalAutoCreate: "false"`（或缺省）；`wireProposalImportFromServe` 在总闸/交叉闸关时返回
  `undefined`（零读取/零日志/零建单/零索引）。
- 自检：`parseDaemonConfig` 解析通过；`proposalAutoCreate` 为 `'false'`；`proposalProgram.autoCreateDailyCap=3`；
  `proposalL3` 为默认（`posts`/`09:00`/本地/settle 60/grace 60/maxLag 3/六域白名单）。
- 非法配置（bool `true`、`'true'`、未知串、cap>3、坏时区、白名单含 `security`/`other`、坏 `trigger`）应拒启。

## 2. Dry-run（只读）与监控（只读）

- Dry-run 历史/临时样本：
  `node scripts/ops/proposal-auto.mjs --triage <companyDir>/reports/proposals/triage-<date>.json --l0 <companyDir>/reports/proposals/l0-<date>.jsonl --date <date> --mode canary --seen <seen.json> --now <ISO>`
  - 输出 `schema_version=proposal-auto-dry-run-v1`；历史无 `domain` 的 adopt triage 全部
    `white-list-domain-missing`（无 domain 不猜、不回填）；不写任何文件/平台/台账/kv、不调 LLM。
- 监控：
  `node scripts/ops/proposal-auto-monitor.mjs --ledger <ledger.sqlite> --results-dir <rootDir>/control --company <slug> --now <ISO> --json`
  - 只读输出：`autoCreatedByCreatedDay`/`autoCreatedByAutoDay`、`pending`、`skipReasons`（含帽触发
    `auto-daily-cap`）、`alerts`、`blocked`/`failed`、`kill`/`hold`（未知态 fail-closed 标记）、最近结果。
  - 不写平台/台账/kv/公司目录，输出无密钥/宿主路径。

## 3. 启用前置（另批）

- L2 人工确认已稳定运行且满足 l3 §6 入口；L1 已能产出可信 `domain`（否则全 skip，属预期 fail-closed）。
- 制作人书面批准 `canary`（含 caps/白名单/触发模式/`maxLagDays`），并确认是否收紧默认白名单
  （尤其 `scripts`/`config-ops`，见 l3 §9-Q2）。
- 生产 yaml 变更：备份 → 改键（建议枚举加引号）→ 本地解析校验 → 授权窗口重启 → 核对 health/日志/面状态。
  - 最小启用：`proposalProgram.enabled=true`、`proposalProgram.l2=true`、`proposal.import.enabled=true`、
    `proposalAutoCreate: "canary"`；L2 审批密钥按既有受控文件/env 注入；`proposalImport.p0DailyCap/p1DailyCap`
    仍独立控制人工帽；`proposalL3.*` 按需（可先 `trigger: ready` 或 `manual` 降低暴露）。

## 4. 热停/降级/回滚（不删已建单/索引/审计）

1. **仅停 L3（推荐日常降级，热）**：写 `daemon_kv proposal.auto.hold=<原因/时刻 JSON 或 1>`；L2 人工继续。
   - 仅缺省/空串/`false` 未置位；`1`/`0`/未知态 fail-closed 均停 L3。
   - 恢复需制作人/Lead 授权清除并留痕（记录原因/授权人/时刻）。
2. **全停新建单（热）**：写 `daemon_kv proposal.kill=1`（L2+L3 新入口均停，未知态 fail-closed）；已建单不删不关。
3. **配置降档/关闭（需重启另批）**：备份 yaml → `proposalAutoCreate: "canary"` 或 `"false"` → 校验 → 重启窗口；
   或关 `proposal.import.enabled=false` / `proposalProgram.l2=false` / 总闸 `enabled=false`。
4. **已建单/索引**：保留 `proposal_id`、`proposal.seen.*`、`proposal.<id>`、`PATROL` 与结果文件；在途单按正常流程收口；
   `proposal.auto.run.<date>` 可留审计，同日重评需人工复位该键并留痕。
5. **回退后核验**：无新自动建单；hold 场景 L2 人工仍可建；kill 场景两路均停；结果/日志显示停止原因；
   已建单/索引/审计仍在。

## 5. 演练清单（启用/升档前在 fake/staging 执行）

- [ ] 默认关：组合面 `undefined`，零读取/零日志/零建单/零索引。
- [ ] 非法配置拒启（bool true/未知枚举/cap=4/坏时区/白名单含 security/other/坏 trigger）。
- [ ] 历史 triage（无 domain）dry-run 全 skip；带 domain 临时 fixture：P2-triagerisk low 通过（L0 源 medium→评审 low 带 rationale/scores 可进入），P0/P1/triage medium/L0 high/禁止域/other 不通过，risk_keyword_flags 非空不通过。
- [ ] 迟到/无文件/坏 JSON/坏 L0/缺配对/日期不一致/符号链接/权限过宽：正常候选可处理；坏文件 blocked+ALERT；无文件无告警。
- [ ] settle/grace：文件太新等待且 firstSeen 持久；超 grace 仍不稳定 blocked；重启不重置计时。
- [ ] 幂等/并发：同拍并发仅建一单；平台整行二次校验 `PROP-...-2` 不命中 `PROP-...-20`；命中跳过并补索引。
- [ ] 日帽：canary=1/on=3/cap=0；`created_day`/`auto_day` 取严；pending 计入；L2 人工帽独立。
- [ ] 失败：网关失败不写索引不落 PATROL；索引/PATROL 写失败当拍 fail-stop+pending，下拍/重启补写不重复建单、仍不超帽。
- [ ] 平台二次校验不可用 fail-closed 不建单+告警；L2 同拍同提案 L3 跳过（l2-pending/l2-handled）。
- [ ] kill/hold：hold 仅停 L3、L2 继续；kill 两路停；`0`/未知态 fail-closed。
- [ ] 泄露扫描：结果/日志/描述/索引无密钥、签名、宿主绝对路径、原始坏行。
