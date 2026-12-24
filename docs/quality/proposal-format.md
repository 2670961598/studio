# 提案机读段规范（L0 v1.1，task-220）

> 依据：`docs/quality/proposal-to-implementation-program.md` §2 L0（`:28-36`）/§3（`:85-88`）/§4（`:95`）/§8/§12；
> `docs/sentinel-logs/提案闭环基线-2026-12-18.md` §四/§五 建议单 1。
> 本文冻结 L0 提案 JSONL 字段与只读提取/校验口径；实现=`scripts/ops/proposal-capture.mjs`，
> 自测=`scripts/ops/proposal-capture.test.mjs`。**L0 v1.1 已按 review MF-1 选项 a 收敛**：
> 补 `source_role`/`risk_level`、保留 `priority` P0–P3、补 `state` 映射；`proposal_id` 兼容现状
> `PROP-YYYYMMDD-NN`（program `:29` 的“建议带来源段”为建议，不强制）。

## 1. 范围与不变量

- **输入只读**：`<companyDir>/.AIWS/**/tickets/*/att*/deliverables/plan.md`（或 `--report` 指定单文件）。
- **输出**：冻结字段 JSONL 到 stdout；`--json` 输出汇总；`--out` 才原子写指定文件，默认不写任何文件。
- **不丢弃**：缺/坏 `acceptance_criteria` 的提案仍输出，`acceptance_criteria=[]` 且 `status=pending-info`。
- **坏输入留痕**：坏文件/坏块/重复跳过并记入 `skipped_details`（默认模式同时写 stderr），不静默吞掉。
- **零副作用**：不写源报告、不建单/不改单、不碰平台/台账/`daemon_kv`、不改契约/schema/事件词/生产 yaml。

## 2. 冻结 JSONL 字段（固定键序，L0 v1.1）

每行一个 JSON 对象，字段如下（顺序即序列化顺序）：

| 字段 | 类型/约束 | 说明 |
|---|---|---|
| `proposal_id` | `PROP-YYYYMMDD-NN`（NN≥2 位数字） | 缺失/格式不符 → 坏块跳过并留痕；兼容现状，不强制来源段（program `:29` 建议项） |
| `source_role` | `PLN`\|`INT`\|`ENG`\|`ARCH`\|`QA`\|`OPS`\|`PR`\|`RV`\|`unknown` | 由 `source_report` 路径推导，见 §2.1（program `:29`） |
| `title` | 非空字符串 | 去 Markdown 粗体/编号/优先级括注；空 → 坏块跳过 |
| `background` | 字符串 | 正文中首个「建议」标记之前的背景（无标记时同正文） |
| `expected` | 字符串 | 「建议：」之后/「建议」之后的期望做法；无标记时同正文 |
| `acceptance_criteria` | 数组 `[{id,check,evidence}]` | 三项均须非空字符串；缺失/坏/新段散文 → `[]` + `pending-info`（不伪造） |
| `priority` | `P0` \| `P1` \| `P2` \| `P3` | 取标题/显式 `优先级：P0..P3`；未标注 → 默认 `P2`；P3 保留（program `:30`） |
| `risk_level` | `low` \| `medium` \| `high` | 规则见 §2.2（program `:30`） |
| `source_report` | 相对公司目录的 POSIX 路径 | 以 `.AIWS/` 开头；不含宿主绝对路径 |
| `dedupe_key` | 64 位 hex（sha256） | 见 §5 公式；确定性、可复算 |
| `status` | `collected` \| `pending-info` | 验收标准合法非空=`collected`；否则 `pending-info` |

- 摘要字段（`--json` 顶层）：`found`（候选块数，含跳过块）、`parsed`（输出条数，含 pending）、
  `pending`（其中 pending-info 数）、`skipped`（跳过项数），另附 `reports`/`skipped_details`/`pending_details`。

### 2.1 `source_role` 推导规则（确定、可复现）

- 按 `source_report` 相对路径从左到右检查各段目录名，首个匹配
  `^(PLN|INT|ENG|ARCH|QA|OPS|PR|RV)(?:[-_]\d+)?$`（忽略大小写）的段即来源角色，输出大写角色名。
- 例：`.../PLN-1/...`→`PLN`；`.../INT-1/...`→`INT`；`.../arch/...`→`ARCH`；`.../ENG-0/...`→`ENG`。
- 未命中任何已知角色段 → `unknown`。不读取路径以外的信息。

### 2.2 `risk_level` 判定规则（确定、可复现）

按以下优先级判定（先命中者生效）：
1. 显式标签 `risk_level: low|medium|high` 或 `风险等级：低|中|高` 为 `high` → `high`；
2. 块文本（标题+正文+验收）命中高危关键词（忽略大小写）→ `high`：
   中文 `契约|权限|凭据|凭证|密钥|合同|部署|发布|上线|预算`；
   英文 `contract|permission|credential|secret|deploy|release|budget`；
3. 否则显式标签为 `medium`/`low` 时采用该值；
4. 否则按 `priority`：`P0`/`P1`→`high`、`P2`→`medium`、`P3`→`low`；
5. 缺省（未标注 priority 默认 `P2`，或来源缺失）→ `medium`。

- 新段格式（§3.1）兼容口径：显式 `risk_level=low|medium|high` / `- risk_level：`（或 `风险等级：`）为准；未标注缺省 `medium`。既有「今日提案」格式仍按上面 1–5。

### 2.3 L0 `state` 映射（与 program §2 `:36` 及基线 §四 dry-run 兼容）

| program §2 L0 状态 | 本输出表现 | 语义/留痕 |
|---|---|---|
| `raw` | 不输出（输入 plan.md 原文） | 尚未机读 |
| `collected` | `status=collected` | 字段齐（验收标准合法非空） |
| `pending-info`（基线 §四） | `status=pending-info` | 缺/坏 `acceptance_criteria`：不丢弃、不伪造、不建单 |
| `parse-error` | 不输出记录；写入 `skipped_details`（并计 `found`/`skipped`） | 坏块/坏文件/公司目录外报告：留痕不丢弃；`pending-info` 仍由 `status` 表达 |

- `pending-info` 不建单、不丢弃、不伪造验收标准；只标状态与汇总明细。

## 3. plan.md 提取口径

1. **只认「今日提案」段**：Markdown 标题含「今日提案」的段内条目；段外的上槽回执表、风险矩阵、
   正文里的 `PROP-` 回指不提取（避免把回执当今日提案）。
2. **条目形态**（支持 12-18 当前格式与历史兼容）：
   - 列表/编号项：`1. **PROP-YYYYMMDD-NN 标题**：正文…`、`- **PROP-YYYYMMDD-NN 标题**：…`；
   - 历史段头基号：标题 `## … 今日提案（PROP-YYYYMMDD…）` 内条目 `- **01（P0）标题**：正文`，
     补全为 `PROP-YYYYMMDD-01`（12-16/12-17 兼容）；
   - 「今日提案」段内首列/首格含完整 `PROP-YYYYMMDD-NN` 的表格行（ID | 标题 | 正文）。
3. **标题/正文**：首行第一个 `：`/`:` 前为标题、后为正文；续行并入正文；空白折叠为单空格。
   正文按首个「建议」标记切成 `background`（前）与 `expected`（后，剥离「建议：」）；
   无「建议」标记时两字段同取正文，不丢信息。
4. **优先级**：标题中的 `（P0）`/`(P1)`/`[P2]`/`（P3）` 或 `优先级：P1`；未标注缺省 `P2`；
   P3 保留输出 `P3`，不静默并入 `P2`。
5. **验收标准内嵌**（块内任一位置；对齐 `docs/quality/acceptance.md`）：
   - fenced `acceptance`：```` ```acceptance ```` 内 JSON `{"criteria":[...]}`（兼容 `acceptance_criteria`）；
   - fenced `json`（内容含 `criteria`/`acceptance_criteria`）；
   - HTML 注释 `<!-- acceptance: {"criteria":[...]} -->`；
   - 行内 `acceptance_criteria: [{"id":"A1","check":"…","evidence":"…"}]`（可跨行 JSON）。
   同块多个候选取首个合法者；全部缺失/非法/空数组 → `pending-info`（`pending_details.reason` 记录原因）。
6. **坏块跳过留痕**：`missing-proposal-id`、`invalid-proposal-id`、`missing-title`；坏文件（空文件/
   非 UTF-8/超 2MiB/不可读）整份跳过并留痕。

### 3.1 新段格式兼容（12-22 起）

- **标题形态**：`### PROP-YYYYMMDD-NN（P1）标题`、`### PROP-YYYYMMDD-NN (P1) 标题`，
  或无括号但正文/行内给出 `priority` 的 `### PROP-YYYYMMDD-NN 标题`；块范围到下一个
  `### ` 或 `## ` 标题（围栏内标题不算边界）。
- **字段提取**：`- background：`、`- expected：`（中英文冒号；续行并入直到下一字段/未知标签行/标题）；
  中文兼容别名（12-24 起）：`- 一句话：`→`expected`（多条/多别名按序拼接）；`- 背景：`/`- 问题：`/`- 现状：`→`background`；
  仅给 `一句话` 无显式背景时 `background` 同取 `expected`（同旧格式无「建议」标记口径，不丢信息）；
  `- 评分预判：` 等未知标签行终止续行，不并入任何字段。
  `priority` 取标题括号 `P0–P3`，否则 `- priority：`/行内 `priority=`，否则 `P2`；
  `risk_level` 取显式 `risk_level=low|medium|high` / `- risk_level：`，缺省 `medium`。
- **散文验收**：`- acceptance_criteria：…` / `- 验收标准：…`（12-24 起中文散文）或块内无结构化 JSON/fenced 验收 →
  `acceptance_criteria=[]`、`status=pending-info`、`pending_details.reason=prose-acceptance-criteria`；绝不伪造结构化验收；
  `title`/`background`/`expected` 仍正常提取。若块内提供合法结构化验收（fenced `acceptance`/`json`、
  注释、行内 JSON），仍按既有规则判 `collected`。
- **不重复解析**：已按既有「今日提案」格式识别的 `PROP` 不再由新段解析重复产出；文件内同
  `proposal_id` 去重（后续块记 `duplicate-proposal-id` 入 `skipped_details`）。
- **既有格式不变**：12-18/12-19 列表/编号/表格与历史段头基号口径不受影响。
- **规范推荐仍为结构化验收**（§3 第 5 条）；新段兼容只做诚实采集与 `pending-info` 留痕，不降低验收要求。

## 4. 只读提取命令行

```sh
node scripts/ops/proposal-capture.mjs --root <companyDir> [--report <companyDir>/.AIWS/.../plan.md]...
     [--since-days N] [--out <docs-path>] [--json]
```

- `--root`：公司目录（含 `.AIWS`；也接受 `.AIWS` 本身）；缺省 `$AIWS_DIR` 或当前目录。
- `--report`：指定单文件（可多次）；给定时不扫目录。**路径须在公司目录内**；目录外报告拒绝并记入
  `skipped_details`（reason=`报告不在公司目录内`，file 占位不输出宿主路径，防路径泄漏）。
- `--since-days N`：只取最近 N 个自然日 mtime 窗口。
- 输出：默认 stdout 逐行 JSONL（无记录则空）；`--json` 输出单行汇总 JSON；`--out` 原子写同一 JSONL。
- 退出码：`0`=成功（含跳过坏输入）；`1`=运行失败；`2`=用法错误。

## 5. 幂等、去重与确定性

- **去重键**：`dedupe_key = sha256(company | normalize(source_report) | proposal_id | normalize(title))`。
  `normalize` = NFKC + 小写 + 去除空白/标点/符号；`company`=公司目录 basename。
- **去重**：同 `dedupe_key` 或同 `proposal_id`（跨报告重申/重复扫描）只保留确定顺序中的首条；
  后续条目标 `duplicate` / `duplicate-proposal-id` 记入 `skipped_details`，不重复输出、不覆盖人工状态。
- **确定性**：报告按 `source_report` 相对路径排序；条按文件内出现序；固定键序；无时间戳、无 cwd/宿主路径。
  同输入重跑 stdout 逐字节一致；「未变化不重写」不适用于本工具（无状态、不落盘；`--out` 仅覆盖指定文件）。
- **只读**：不修改报告/源目录；默认不产生任何文件；`--out` 仅写显式指定路径（临时文件+fsync+rename）。

## 6. 回放与验收

```sh
# 只读回放（不写仓/不写台账；<companyDir> 为公司目录）
node scripts/ops/proposal-capture.mjs --root <companyDir> \
  --report <companyDir>/.AIWS/departments/研发部/PLN-1/tickets/LOCAL-1705/att1/deliverables/plan.md --json
node --test scripts/ops/proposal-capture.test.mjs scripts/ops/proposal-review.test.mjs
node scripts/ops/precommit-gate.mjs
```

- 12-18 `LOCAL-1705`：5 条 `PROP-20261218-01…05` 全部解析、全部 `pending-info`（缺 `acceptance_criteria`），
  `source_role=PLN`、`risk_level=medium`、`priority=P2`（未标注），无跳过。
- 12-19 `LOCAL-1762`：6 条 `PROP-20261219-01…06` 仍 `found=6/parsed=6/skipped=0`（内嵌验收）。
- 12-22 `LOCAL-1937`（新段格式）：4 条 `PROP-20261222-01…04` 均识别，`found=4/parsed=4/pending=4/skipped=0`，
  散文验收全 `pending-info`（`prose-acceptance-criteria`），`priority` 取标题，`risk_level` 显式/缺省。
- 12-23 `LOCAL-1994`：仍 `found=4/parsed=4/pending=0`（既有格式无回归）。
- 12-24 `LOCAL-2054`（中文散文段「一句话/验收标准」）：3 条 `PROP-20261224-01…03`，
  `found=3/parsed=3/pending=3/skipped=0`，`expected` 取「一句话」非空，`background` 无显式背景时同取，
  `acceptance_criteria=[]` + `status=pending-info`（`prose-acceptance-criteria`），不伪造结构化验收。
- 历史抽样：`LOCAL-1648` 5 条、`LOCAL-1591` 6 条（段头基号）均为 `pending-info`。
- 验收：A1 解析/计数正确；A2 重跑同字节、重复不重出、源不改；A3 零平台/台账/schema/事件词改动，
  `node --test` 与 `precommit-gate` exit=0；A4 独立 verifier + Lead 验收。

## 7. 不做什么（硬边界）

- 不建单/不改单/不关单/不派单/不自动 approve/assign；不写平台/台账/`daemon_kv`；不新增 schema/事件词/契约。
- 不把 `pending-info` 静默丢弃，不伪造 `acceptance_criteria`，不把缺字段猜成合法验收标准。
- 不写生产 yaml、不改 `scripts/ops/proposal-pool.mjs` 语义；不写宿主绝对路径/密钥/凭据入仓或入输出。
- 本规范仅覆盖 L0 只读提取/校验；L1 评审/建单/自动实现另按 program 逐级批准。
