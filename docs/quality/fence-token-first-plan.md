# PLN-P2 提案：writer fence「以 token 为准、租约为辅」——探索 / 冲突 / 方案 / spike

> 状态：**探索稿 rev.3（待 spike；未 spike＝未过审）**。本稿只读设计，不改代码/契约/yaml，不 commit/部署。
> rev.2：按独立核证 `fence-token-first-plan.review.md` §6 必改 1–5 修订，修改处标 `<!-- revised: 必改N -->`；逐条映射见 `fence-token-first-plan.revise-notes.md` §1。
> rev.3：按 `fence-token-first-plan.delta-review.md` §4 必改 1–2 修订，建议 3–5 随本版采纳，修改处标 `<!-- revised: deltaN -->`（N＝该复核 §4 条号）；映射见 revise-notes §5。
> 来源：`docs/sentinel-logs/提案池-2026-12-08.md` :9 `PLN-P2`（待评审，:19「需设计/spike，不直接改」）；
> 事故：`docs/sentinel-logs/事故-外置盘IO停顿-第二次stall-2026-12-07.md`（stall 27,177ms，`lateMs=64,826`）；
> 归因：`docs/quality/event-loop-stall-bound.md` §11（task-212：卡段在 `appendEvent` 同步写）。
> 依据：`docs/quality/writer-fencing.md`（下称 WF）、`docs/20-§十三` 提案流六步、AGENTS.md §五.3/.4/.9。
> 读法：§1 事实（全部 file:line）→ §2 冲突 → §3 前沿 → §4 方案 → §5 不做 → §6 spike → §7 阈值 → §8 待裁。

## 0. 结论先行

1. **缺口不在「没校验」，在「校验把 TTL 当死刑」**：`assertFenceInTransaction` 在 token/leaseId/released 全过之后，
   仍以 `now > expiresAt` 抛 `STALL/writer-fence-expired`（`fence.ts:255-260`）；心跳续期走同一函数
   （`renewWriterFence` → `fence.ts:319`）→ 裁决类 → `onError` → `stopReason='error'` 自停。**只要本进程仍持当前
   token（无人接管），这次自停是误杀**：没有第二写者，token 未变，所有写口本来就都过代次校验。
2. **兜底 worker 对生产签名无效**：task-212 的卡段是 `appendEvent` 的 INSERT/COMMIT，发生在 `BEGIN IMMEDIATE`
   之后（`events.ts:132-159` 嵌于 `runFencedTransaction` `fence.ts:277-281`）——**主线程持 SQLite 写锁**。worker
   代续期要 `BEGIN IMMEDIATE` → BUSY 等 5s → `transient`（`renew-backstop.ts:319-325`；「主线程卡在写事务内持写锁」
   见头注 :18 与行内注释 :320 <!-- revised: 必改5 -->）→ 每 40s 巡检重试一次、次次 BUSY。故此形态下**可容忍停顿不是 360s，而是 TTL−心跳相位 ≈ 80–120s**（巡检周期更正 <!-- revised: 必改1 -->）
   （`types.ts:26` 注释口径），事故只差 48–56s 就自停。
3. **「token 为准、租约为辅」的正确落点 = 围栏校验内自愈续期**：token ∧ leaseId ∧ ¬released 全过但已过期 →
   **在同一 `BEGIN IMMEDIATE` 内重展 `expiresAt`（不换 token、renewSeq+1）再放行**；仅限已起心跳的 grant（§4.6，C8）。<!-- revised: 必改3 -->接管门 `claimWriterFence`
   （TTL 过期/pid 死 → token+1，`fence.ts:166-204`）**一字不改**。安全性：一切接管都走 `BEGIN IMMEDIATE`＋token+1，
   已接管 → 本进程 token 不符 → `stale`；未接管 → 本进程就是唯一写者，自愈后 `expiresAt` 新鲜 → 第二启动者
   `writer-lease-held`。非 SQLite 写口（平台/git）的 TOCTOU 窗**上界不变（TTL），过期临界处的实例窗可变宽**（C6，§2.1）。<!-- revised: 必改4 -->
4. **「热写路径去 TTL」不做**（纯 token、不续期）：过期后任何新写者可随时接管，非 SQLite 写口的 TOCTOU 窗无界。
5. **`lateMs > TTL/2` 告警已存在**（task-184，`heartbeat.ts:203-217` → `fence-backstop.ts:109-117` stderr 行；
   healthz `fence.lateMs` `healthz.ts:261`）。真实缺口：无台账留痕（无 ESCALATE）、无「距过期余量」指标、
   无自愈计数；且这些字段**不得**进 healthz `ok` 判定（`healthz.ts:212` 现状正确，否则 guardian 会把「迟到」当「死」）。
6. **TTL 保持 120s**：自停悬崖移除后，TTL 只剩两个正当角色——接管门槛、非 SQLite 写口 TOCTOU 上界。不动。
7. **自愈是有资格的**：只对**已起心跳**的 grant 开放；无心跳写者（**9 文件 9 调用点**：cli/×6＋`scripts/seed-pricing.ts`＋store `rebuild.ts`/`drill.ts`，§1.2）保持今日严格 TTL——否则活而勤的
   CLI 每写过期写就自愈一次，daemon 永远 `writer-lease-held`，排除期由 ≤TTL 变无界（review §4.1 认定的唯一实质安全回归）。方案 §4.6、spike S18。<!-- revised: 必改3 --> <!-- revised: delta1 -->

## 1. 现状探索（事实）

### 1.1 三条围栏路径与 TTL 的位置

| 路径 | 入口 | 锁 | TTL 作用 | 证据 |
|---|---|---|---|---|
| 认领/接管 | `claimWriterFence` | `BEGIN IMMEDIATE` | **门槛**：`!expired && alive` → `writer-lease-held`；否则清旧锁、token+1 | `fence.ts:166-204`；WF §2 :60-69 |
| 写口校验 | `assertFenceInTransaction` | 写锁探针 `UPDATE … SET value=value` | **死刑**：身份全过后 `now > expiresAt` → `writer-fence-expired` | `fence.ts:218-262`（过期 :255-260） |
| 续期 | `renewWriterFence` → 同上函数 | `BEGIN IMMEDIATE` | 同上（`op=renew` 过期即拒） | `fence.ts:307-338`（assert :319） |

- 写口统一入口 `runFencedTransaction`（`fence.ts:269-299`）：`BEGIN IMMEDIATE` → assert → `fn` → `COMMIT`；
  已在事务中则 `SAVEPOINT` → assert → `fn` → `RELEASE`。
- 校验顺序：写锁探针 → missing → **token/leaseId** → released → **TTL**（`fence.ts:226-260`）。前四项是「身份」，
  第五项是「时间」。今日第五项与身份同罪。
- 心跳：周期 `max(25, floor(ttlMs/3))`=40s（`heartbeat.ts:118`）；`attempt()` 先算 `lateMs`/`onLate` 再续期
  （:203-220）；续期失败为裁决类 → `stop` + `onError`（:179-201）；`onFenceError` 置 `fenceFailure`、
  `stopReason='error'`（`run.ts:208-214`）；主循环拍顶与拍间每 50ms `renewIfDue`（`run.ts:467,574-579`）。
- `expiresAt = max(current.expiresAt, now+ttlMs)`（墙钟回拨不倒退，`fence.ts:325`；`writer-fence.test.ts:152-156`）。

### 1.2 保护边界：哪些写已带 token、哪些没有

| 类别 | 写面 | 机制 | 证据 |
|---|---|---|---|
| SQLite 台账 | 32 个写方法（appendEvent、insertWorkRecord、upsertTicketMirror、kvSet、hr-sync 四件…） | `wrapFencedLedger` 逐方法 → `runFencedTransaction` | `ledger-guard.ts:34-67, 157-180` |
| 平台写（经网关） | 9 个 `GATED_WRITE_METHODS` | `fence.assertCurrent(op)`（同样走 `runFencedTransaction`）→ `@action` 信封带 `fenceToken` → LocalFile `.meta/writer-fence.json` 单调高水位 | `gated-platform.ts:246-251, 266`；`platform-fence.ts:85, 152-153` |
| 公司 git / 报表 commit | company-commit、reports-commit、company-write submit | `assertCurrent(op)` ×2（pre-write/pre-commit）＋ `StudioNext-Fence-Token` trailer ＋ `git log` 最高代次 | `git-fence.ts:11-26`；`company-commit/index.ts:119,183`；`company-write/runtime.ts:188` |
| 事件落账 | `emitEvent` → `ledger.appendEvent` | 经围栏台账，**自身无 fence 代码**；抛错直接上抛 | `engine/runtime/events.ts:46` |
| **不带 token** | 直连 `ledger.db` 的调用点（derivation ledger 等） | 绕过 `runFencedTransaction`；WF §6.3 已登记为「不得据此宣称台账单写整体成立」 | `derivation/persistent-gateway.ts:122`；`packages/store/src/writer-lease.ts:11-18` 头注 <!-- revised: 必改5 --> |
| **不带 token** | 只读 `openLedger`（CLI/panel/portal） | 读者，无围栏 | `packages/store/src/writer-lease.ts:11-18` <!-- revised: 必改5 --> |
| 无心跳写者 | **9 文件 9 个写口**：CLI 型 7＝cli/×6（postmortem/company-create/jobs-catchup/cutover/sandbox/gray，gray 仅 writeAction 时）＋`scripts/seed-pricing` bun 脚本；store 工具 2＝`rebuild`/`drill` | `openLedgerWriter` 认领后**不起心跳**（全仓 `startWriterFenceHeartbeat` 非测试调用仅 `run.ts:216` 1 处），写口不续展、靠 TTL 120s 自然过期 → 排除期 ≤TTL 有界 | `cli/postmortem.ts:70`、`company.ts:159`、`jobs.ts:87`、`cutover.ts:51`、`sandbox.ts:43`、`gray.ts:41`；`apps/daemon/scripts/seed-pricing.ts:157`（owner `'cli:seed-pricing'`）；`packages/store/src/rebuild.ts:45`（`'store:rebuild'`）、`packages/store/src/drill.ts:231`（`'store:drill'`） <!-- revised: 必改5 --> <!-- revised: delta1 --> |

结论：**所有经 `openLedgerWriter` 的写都已在 `BEGIN IMMEDIATE` 内校验 token**——「热写路径 token 校验」今日已成立；
缺的是「过期但身份仍匹配」这一格的处置。
- 计数复核（rev.3，**全仓** grep `openLedgerWriter(`，排除定义 `writer-lease.ts:524`、注释 `types.ts:71`、测试与 daemon `run.ts:191`）：
  **9 文件 9 调用点**＝cli/×6（上表逐点列出；`company.ts`/`jobs.ts` 各仅 1 处调用＋1 处 import）＋`apps/daemon/scripts/seed-pricing.ts:157`
  ＋`packages/store/src/rebuild.ts:45`＋`packages/store/src/drill.ts:231`。rev.2 把 grep 限定在 `apps/daemon/src` 而漏后三处，其
  「初版 7 处与 review E3 均未复现／`seed-pricing` 无命中」系漏检，**撤回**（初版「7 处」应即 cli/×6＋seed-pricing）。以全仓 grep 为准。<!-- revised: 必改5 --> <!-- revised: delta1 -->
- 9 处与 daemon 的唯一差别就是心跳：全仓 `startWriterFenceHeartbeat(` 非测试调用仅 `run.ts:216`（定义 `heartbeat.ts:128`）。资格制按**标记**判、与写口计数无关，
  故计数更正不改 C8/§4.6 的安全性论证；S18a/b/e 的「CLI 等价物」对这 9 处通用。<!-- revised: delta1 -->

### 1.3 缺口：生产签名的卡顿形态恰是兜底盲区

task-212 时间线（TTL 120s、心跳 40s、**worker 巡检 40s**＝心跳周期——`attachFenceRenewBackstop({ intervalMs: fenceHeartbeat.intervalMs })`
`run.ts:230-233`；初版「20s」为误，review E1 <!-- revised: 必改1 -->；数值为生产配置推演，stall 取 130s 示意，巡检相位取整）：

```
t=0    心跳续期 → expiresAt=120
t=37   拍顶 renewIfDue(未到 40s) → notifyProgress → tick → appendEvent(HEARTBEAT)
       → BEGIN IMMEDIATE → 校验通过(37<120) → INSERT … 盘停顿（主线程持写锁）
t=40   worker 巡检：静默 3s（锚点=拍顶进度 t=37）< 40s → 待命
t=80   worker：静默 43s ≥ 40s → renewWriterFence → BEGIN IMMEDIATE → busy_timeout 5s → BUSY → transient(t=85)
        （renew-backstop.ts:319-325；此后每 40s 一次 t=120/160…，次次 BUSY——锁死，结论不变）
t=120  expiresAt 到点：无任何续期能落地（主线程卡、worker 锁死）
t=167  盘恢复 → INSERT 落盘 → COMMIT（token 仍属 W1；写锁全程被 W1 持有，无人能接管）
       → 下一处围栏写口或超期心跳（先到者）：assertFenceInTransaction(167>120)
       → STALL/writer-fence-expired → onFenceError → stopReason='error' → 自停 → guardian 重启
```

- 自停阈值 = 停顿 > TTL − 停顿起点距上次续期的偏移 ∈ **(80s, 120s]**，取决于心跳相位；不是「>120s」。
- 既有兜底测试用 `Atomics.wait` 阻塞（`writer-fence-renew-backstop.test.ts:48-50`）——**事务外**阻塞，不持写锁，
  worker 照常代续期（:120-146）。生产签名（事务内）无用例；唯一的持锁用例 :296-308 只测 `stop()` 迟到回调。
- 既有单测明确把「过期即拒」钉成契约：`writer-fence.test.ts:158-167`（过期后 renew/kvSet 均抛 `expired`）、
  `writer-fence-renew-backstop.test.ts:167-168`（宽限后 `expired`）。**本提案要改的正是这两处口径**（§6.5）。
- `writer-fence-expired` 在 `packages/contract` 零出现（grep 无命中）——不是契约冻结面；但 WF §4 :86、§7.4 :193-206、
  §10.1、§10.5 :696-705 把「过期 fail-closed」「TTL 保持 120s」写成口径，改之须走批示流（本稿即提案）。
- 部署门禁 `FENCE_STALL_LINE` 正则含 `expired`（`deploy-health.mjs:93`）：自愈日志行**措辞不得命中该正则**。

### 1.4 `lateMs > TTL/2` 告警的现状

- 已有：`attempt()` 内 `lateMs > floor(ttlMs/2)` → `lastRenewLatenessMs` + `opts.onLate`，**先于**续期成败
  （`heartbeat.ts:203-217`）；装配层打 `[fence-heartbeat] 续期滞后 …（>TTL/2=…）`（`fence-backstop.ts:109-117`）；
  healthz `fence.{ttlMs,renewCount,workerRenewCount,backstopReady,lastRenewedAt,ageMs,lateMs,graceExhausted}`
  （`healthz.ts:254-262`）。
- 没有的事件留痕：续期重试恢复有 ESCALATE 先例 `WRITER_FENCE;RENEW_RETRY;recovered;token=…;renewSeq=…`
  （`fence-retry-audit.ts:56-61`，复用既有事件词）；**迟到**与**自愈**都没有。
- `lateMs` 是「心跳迟到上界」，不是停顿时长，也不是「距过期余量」。真正决定生死的量是 `expiresAt − now`。
- healthz `ok = advancing && chainOk`（`healthz.ts:212`）；fence 字段只展示不判红——**正确**，须保持。

### 1.5 guardian 杀线与围栏过期线（配置依赖，review E2）<!-- revised: 必改2 -->

- guardian：每 `intervalMs` 探 `/healthz`（超时 `timeoutMs`）；连续 `failuresBeforeRestart` 次失败 → `SIGTERM` →
  等 `stopGraceMs` → `SIGKILL`（`guardian.mjs:340-346, 376-388, 395-407`）。**仓内两份样例**（`ops/launchd/guardian.example.json:27-36`、
  `ops/multicompany/guardian.example.json:28-37`）均为 10s/5s/3 次/15s → 杀线 **SIGTERM 35–45s／SIGKILL 50–60s**（循环＝探活≤5s → 计数 → 达阈值即 break、否则 sleep 10s，
  第 3 次失败后不再 sleep：3×5＋2×10＝35s＋探测相位 0–10s，SIGKILL 再＋15s；`guardian.mjs:343-346, 376-388, 390, 399`）。<!-- revised: delta3 -->
  初版「5 次、≈200s」取自 `renew-backstop.ts:16` 头注口径（该行**无**「超时 30s」，初版此数无出处，撤回）；**生产 `guardian.json` 未入仓，两值均无法对生产核证**。
- 围栏：TTL 120s 过期；worker 宽限 2×TTL=240s（`renew-backstop.ts:46`）；可容忍（事务外卡顿）≈ 360s。
- 三线次序**配置依赖**：主线程同步卡顿（事务内外皆然）同时冻结 healthz 应答 → guardian 探测必然失败。按样例配置（SIGTERM 35–45s／SIGKILL 50–60s）<!-- revised: delta3 -->
  guardian **先于**围栏过期(80–120s)杀线——初版「角色错位」论证**不成立**（自停被 guardian 重启掩盖，自愈在此档几乎无
  可观测收益，亦无害）；按头注口径(≈200s) 则围栏先杀，错位成立（「活着但慢」的写者先被自己的围栏杀死，guardian 与 worker
  都来不及救：围栏管了本该 guardian 管的「健康」）。无 guardian 部署（dev/sandbox）恒属后者。**healthz 同线程不应答为推演，
  S15 顺带取证**；立实现单前须贴生产 guardian.json 三值定档（§8-6）。

## 2. 冲突分析

### 2.1 冲突点

| # | 与谁冲突 | 冲突 | 事实依据 | 解决原则 |
|---|---|---|---|---|
| C1 | **单写者约束**（AGENTS §五.4「机制保证」） | 自愈放行过期写者，是否制造双写者？ | 一切接管走 `BEGIN IMMEDIATE`＋token+1（`fence.ts:166-204`）；一切写口走同一写锁内校验（:226）。两者被 SQLite 写锁**串行化**。 | 自愈必须**在同一 `BEGIN IMMEDIATE` 内**与身份校验同生：W1 先拿锁 → 自愈 → W2 `held`；W2 先拿锁 → W1 `stale`。任一交错恰一胜者。身份（token/leaseId/released）先于时间，缺一不愈。 |
| C2 | **TTL 语义**（WF §1、§4 :86、§10.5） | 「过期即拒」是文档口径；改成「过期且身份仍匹配 → 自愈」 | 过期拒的唯一理由是「可能已被接管」；而「是否被接管」由 token 直接回答，TTL 只是间接推断。 | 重述语义：**token = 身份权威（谁是写者）；TTL = 接管门槛（别人何时可以夺）**。TTL 不再决定本进程生死，只决定旁人能否进门。文档 §4/§7.4/§10.1 同改（批示流）。 |
| C3 | **worker 并发**（task-184 兜底） | 自愈后 worker 迟到的 `renewWriterFence` 会怎样？ | worker 调同一 `renewWriterFence`（`renew-backstop.ts:304`）；主线程自愈后 `notifyProgress`/`notifyRenewed` 刷新静默锚点 | 同 token 同 leaseId 的二次续期只是 `renewSeq` 再 +1，幂等无害；判据单源不破。worker 职责不变：事务外卡顿保活（防被接管），自愈职责：事务内卡顿善后。**互补不替代**。 |
| C4 | **guardian 重启**（`guardian.mjs`） | 自愈是否架空 guardian？ | 主线程真卡死（永不推进）→ 不会自愈 → TTL 过期 → 新写者接管 / guardian SIGKILL 后重启 → `!isPidAlive` 接管 token+1 | 分工：**围栏答「是否仍唯一写者」（安全），guardian 答「是否健康」（活）**。自愈只在进程真正推进时发生；>杀线的卡顿仍由 guardian 处置。无 guardian 场景下长卡后自愈恢复，严格优于今日「自停且无人重启」。 |
| C5 | **幂等/回放**（R-B `takeOverRunningWorkRecords`） | 自愈后 in-flight 写入在过期后 COMMIT（BEGIN 时已过校验） | 该写 token 属 W1、写锁全程被 W1 持有、无人能接管 → 是 W1 的合法写入 | 不变。与今日相比**减少**一次重启＋R-B 接管＋attempt 重放；不新增任何回放路径。 |
| C6 | **非 SQLite 写口 TOCTOU**（平台/git，WF §6.4） | `assertCurrent(op)` 返回后、真正写前，W2 接管？ | 今日窗 = 剩余 TTL；自愈后 `expiresAt` 刷新为 now+TTL → W2 `held` | **上界不变（TTL），过期临界处的实例窗可变宽**：今日剩余窗 →0 时自愈把它重拉满整个 TTL → 「慢而活」写者的旁人接管延迟最多多一个 TTL。安全不变（token 仍是裁决），可用性变差一档；WF §6.4 改写时如实登记。这正是**不做「纯 token 去 TTL」**的理由（§5-4）。<!-- revised: 必改4 --> |
| C7 | **既有测试与部署门禁** | 两处单测钉死「过期即拒」；门禁正则含 `expired` | `writer-fence.test.ts:158-167`；`…backstop.test.ts:167-168`；`deploy-health.mjs:93` | 单测按新口径重写并在 §6.5 列明（不是删断言，是换断言：接管场景的 `stale` 断言全部保留）；自愈日志行措辞避开 `writer-fence-expired` 字样（§6.4 S16 验证）。 |
| C8 | **无心跳写者**（CLI 型 7＋store 工具 2＝9 文件 9 调用点，§1.2；本行下文统称 CLI）<!-- revised: delta1 --> | 今日：CLI 停 >TTL 或写口不续展 → 首个过期写 `expired` 自停或 daemon 接管，**排除期 ≤TTL 有界**。改后若 CLI 也自愈：活而勤（写间隔 <TTL）的 CLI 每个过期写都自愈 → `expiresAt` 常新＋pid 活 → daemon `claimWriterFence` 永远 `writer-lease-held`（`fence.ts:176`）→ **排除期无界**；叠加 C6 实例窗变宽即无界路径；CLI 无 guardian 兜底 | review §4.1：**唯一实质安全回归，必改**（初版列为「待裁、建议接受」不足）。裁决：**自愈是身份资格，不是普适行为**——只对已起心跳的 grant 开放；无心跳 CLI 保持今日严格 TTL（逐字节不变）。方案 §4.6、spike S18a–e、变异 M8/M9；制作人裁定前不立单（§8-1）。<!-- revised: 必改3 --> |
| C9 | **未来集群**（多主机共享台账） | 「SQLite 写锁串行化认领与自愈」在跨主机不成立 | `writer-lease.ts:11-18` 头注「不跨主机」 | 原则可迁移：**自愈与代次校验必须是同一原子 CAS**（etcd revision / Chubby sequencer）。届时 fence 存储抽象为 CAS 端口，本切片不做、不预埋接口。 |

### 2.2 不变量（方案必须保持）

- I1 任一时刻至多一个进程持当前 token 且能写台账（token 单调、每次接管 +1）。
- I2 旧代次（token 不符）的一切写与续期被拒，**零字节落盘**（`writer-fence.test.ts:174-241` 现有断言）。
- I3 已 `release` 的围栏永不被续或自愈。
- I4 `expiresAt` 单调不减（墙钟回拨不倒退）。
- I5 锁文件镜像可丢失/陈旧，**权威恒为 daemon_kv**（WF §10.1）。
- I6 `writer-lease-held` 过渡态不计部署失败（`deploy-health.mjs:373` 现状）。
- I7 **无心跳写者（CLI）的 TTL 语义逐字节不变**：过期即拒、不自愈、不续展；旁人排除期 ≤TTL 有界（C8/§4.6，S18）。<!-- revised: 必改3 -->

## 3. 前沿对比（简；通用机制，未联网核实，不作为验证依据）

| 系统 | 身份权威 | 时限角色 | 过期后原持有者 | 与本提案的关系 |
|---|---|---|---|---|
| Kubernetes Lease | `holderIdentity`＋`resourceVersion`（CAS） | `leaseDurationSeconds` = 他人可夺的门 | 下一 CAS 失败即出局（不自杀于自身时钟） | 同构：**身份 CAS 为准、时限只为旁人开门** |
| ZooKeeper session | znode ＋ session（ephemeral） | session timeout = 接管门 | 会话过期后写 ephemeral 失败 | 同构 |
| Chubby sequencer | 序号（≈ FenceToken） | 租约 | 服务端按序号拒旧 | 本仓 `StudioNext-Fence-Token` trailer / `.meta/writer-fence.json` 即此型 |
| Kafka producer epoch | epoch（fencing） | — | broker 按 epoch 拒 | 同构 |

共性：**时限只决定「别人何时可以夺」，不决定「我自己何时该死」**。本仓今日把两者合一，是把 lease 当成了 watchdog。

## 4. 方案

### 4.1 语义重述（文档层，WF 同改）

- **token 为准**：写口/续期的裁决只看身份——token ∧ leaseId ∧ ¬released ∧ 记录存在。不符 → `stale/missing/released`，
  零变更。
- **租约为辅**：TTL 只回答「旁人能否接管」。接管门 `claimWriterFence` 判据（TTL 过期或 pid 死）**零变更**。
- **自愈（有资格者）**：身份全过 ∧ `now > expiresAt` ∧ grant 已起心跳（§4.6）→ 同事务内写回 `{renewedAt: now, expiresAt: max(expiresAt, now+ttlMs), renewSeq+1}`
  （与 `renewWriterFence` 同一写回形状），token/pid/owner/acquiredAt 不动，再放行 `fn`。**无资格者 `expired` 照旧**（CLI 逐字节不变）。<!-- revised: 必改3 -->

### 4.2 唯一改点：`packages/store/src/fencing/fence.ts`（判据单源；另 `heartbeat.ts` 打标 1 处、`renew-backstop.ts` 资格透传 3 处，见本节末）<!-- revised: delta2 -->

| 项 | 现状 | 改为 | 行 |
|---|---|---|---|
| 拆分 | `assertFenceInTransaction` 身份＋TTL 一体 | 抽 `assertFenceIdentity`（写锁探针 → missing → stale → released，返回 `current`）；`assertFenceInTransaction` 保留为「身份＋严格 TTL」薄壳（供非写口调用方与 spike 对照） | `fence.ts:218-262` |
| 写口 | `assertFenceInTransaction` → 过期抛 | `runFencedTransaction`：`assertFenceIdentity` → `now > expiresAt` 时**有资格** ? `selfHeal(current)` : 抛 `expired`；否则 `current` → `fn` | `fence.ts:279, 291`；资格 §4.6 <!-- revised: 必改3 --> |
| 续期 | 同函数，过期抛 | `renewWriterFence`：`assertFenceIdentity` → 有资格则直接重展（过期与否都续）；无资格过期照抛 | `fence.ts:319` <!-- revised: 必改3 --> |
| 自愈写回 | — | 新 `selfHealWriterFence(db, current, now, ttlMs)`：`writePersistedFence` 同事务；回传 grant 标 `selfHealed: true`（可选字段） | 新增，≤25 行（fence.ts 360/600，余量充足） |
| **资格**（新） | 无此概念 | `startWriterFenceHeartbeat` 起跳时给 `writerFence` 句柄打 `heartbeatArmed`（`currentGrant()` 自此携带；`types.ts` `WriterFenceGrant` 可选字段）。**全仓唯一打标点＝心跳启动**（机制保证落在「唯一打标点」；该函数经 `@studio-next/store` `index.ts:190` 导出、无边界门禁禁 cli/ import，故「cli/ 今日 0 处打标」是实况、不是机制）；fence.ts 以该标记判自愈资格 | 新增 ≤10 行；`heartbeat.ts:128`（start）；不持久化 <!-- revised: 必改3 --> <!-- revised: delta4 --> |
| 镜像 | 续期 COMMIT 后 `onCommitted` → `lease.refresh` | 自愈同样触发 `onCommitted`（镜像刷新失败不改裁决，I5） | `ledger-guard.ts:103-115` |
| SAVEPOINT 路径 | 嵌套时在保存点内 assert | 自愈在保存点内；`fn` 抛 → 回滚保存点 → 自愈一并回滚（正确：该 op 失败，下一 op 再自愈） | `fence.ts:288-298` |

- 不加 feature flag、不加策略悬崖（如「逾期 >X 拒自愈」）：活归 guardian，围栏不设第二套健康判据。**资格判定不是策略悬崖**：
  它问「这个写者有没有受监督的续期（心跳）」——身份属性，不看逾期多久（review §6-3）。<!-- revised: 必改3 -->
- `writer-lease.ts`（`packages/store/src/writer-lease.ts`，600/600 零余量，`writer-lease-margin-watch-提案-2026-12-02.md` :9）**不动**。<!-- revised: 必改5 -->
- `claimWriterFence`、`platform-fence.ts`、`git-fence.ts`、`deploy-health.mjs` 正则**不动**；`heartbeat.ts` 仅
  `startWriterFenceHeartbeat` 增一处打标。<!-- revised: 必改3 -->
- **`renew-backstop.ts` 确定需改——资格透传（rev.3 定性，由「不动／可能 1 行」改口）**：worker 的 grant 取自 `run.ts:232 currentGrant()`（在 :216 起跳之后），
  但 `attachFenceRenewBackstop` 的 `expected` 类型仅 `{fenceToken, leaseId}`（`renew-backstop.ts:121`），主线程按此投影进 workerData（`:151-152`），worker 端再以同形
  重建入参调 `renewWriterFence`（`:304`）——grant 上的 `heartbeatArmed` **必丢，与结构化克隆是否携带该字段无关**。改法三处（≤3 行）：`:121` 类型加可选
  `heartbeatArmed`、`:151` 投影、`:304` 透传；**判据单源、宽限、巡检、静默锚点一律不动**。计入改动面；S18d 保留为「透传生效」验证项，变异 M10 钉承重。<!-- revised: delta2 -->

### 4.3 观测与告警（装配层，加法）

| 信号 | 触发 | 落点 | 先例 |
|---|---|---|---|
| 迟到（已有） | `lateMs > TTL/2` | stderr `[fence-heartbeat] 续期滞后 …`；healthz `fence.lateMs` | `heartbeat.ts:203-217`；`fence-backstop.ts:109-117` |
| **迟到留痕（新）** | 同上，每次迟到续期 1 条 | 既有事件词 `ESCALATE`，note `WRITER_FENCE;LATE;lateMs=…;marginMs=…;token=…;renewSeq=…`（落账失败只留日志，不二次抛） | `fence-retry-audit.ts:56-61`（`RENEW_RETRY;recovered` 同形） |
| **自愈（新）** | 写口/续期发生自愈 | stderr `[fence] 自愈续期 token=… renewSeq=… overdueMs=… op=…`（**措辞不含 `writer-fence-expired`**）＋ ESCALATE `WRITER_FENCE;SELF_HEAL;overdueMs=…;op=…;token=…` | 同上 |
| **余量（新）** | 每次续期 | healthz `fence.marginMs = expiresAt − now`（续期时刻；负值=已逾期被自愈）＋ `fence.selfHealCount` ＋ `fence.lastSelfHealOverdueMs` | `healthz.ts:254-262` 加法字段 |
| 判红 | — | **不进 `ok`**（`healthz.ts:212` 不动）：迟到/自愈是「刚经历过一次险情」，不是「现在不健康」；进 `ok` 会让 guardian 把迟到当死、制造重启风暴 | WF §10.3 `fence` 字段「只展示」现状 |

- ESCALATE 落账走围栏台账 `appendEvent`——自愈场景下此刻围栏已自愈，可写；写失败只留日志（与 `fence-retry-audit` 同）。
- 不新增事件词、不改 schema、不改 `packages/contract`。

### 4.4 TTL 策略

- **保持 120s**（WF §10.5 口径不变）。理由：自停悬崖已移除，抬 TTL 无收益；降 TTL 会缩短非 SQLite 写口的
  TOCTOU 上界并让「慢而活」的写者更易被接管 → 更多 `stale` 重启。
- 心跳周期 40s、worker 宽限 2×TTL、巡检 40s（=心跳周期，`run.ts:233`）全部不动。<!-- revised: 必改1 -->
- 三条线：围栏过期(80–120s) 不再等于自停，只是「旁人此刻可以夺；若无人夺，我继续」；guardian 杀线与围栏过期的先后
  **配置依赖**（§1.5：样例 SIGTERM 35–45s／SIGKILL 50–60s 在前／头注口径 ≈200s 在后），worker 宽限(240s) 恒在最后。自愈不改任何一条线的位置。<!-- revised: 必改2 --> <!-- revised: delta3 -->

### 4.5 改后时间线（同 §1.3 场景）

```
t=167  盘恢复 → INSERT 落盘 → COMMIT → 超期心跳 attempt()：lateMs=167s > 60s → onLate（stderr＋ESCALATE LATE）
       → renew() → assertFenceIdentity 过 → 逾期 47s → 自愈写回 expiresAt=287, renewSeq+1 → COMMIT
       → stderr [fence] 自愈续期 ＋ ESCALATE SELF_HEAL → healthz fence.selfHealCount=1, marginMs=-47000
       → tick 继续；stopReason 不变；无重启；无 R-B 接管
```

### 4.6 C8：无心跳 CLI 写者的 token/TTL 安全（review 必改 3）<!-- revised: 必改3 -->

- **原则**：自愈＝「受监督的写者被自己的 TTL 误杀」的纠偏。监督信号＝心跳（daemon 装配 `run.ts:216` 无条件起跳；全仓非测试调用仅此 1 处，cli/、scripts/、store 工具 0 处）。<!-- revised: delta1 -->
  无心跳者没有「活而慢」与「卡死」的区分手段，只能沿用 TTL 这个唯一判据——**资格是身份属性，不是健康判据**，与 §4.2「不设策略悬崖」不冲突。
- **机制**（机制保证，非自律）：
  1. `startWriterFenceHeartbeat(ledger.writerFence, …)`（`heartbeat.ts:128`）起跳时给 `writerFence` 句柄打 `heartbeatArmed`，此后
     `currentGrant()` 携带它（`types.ts` `WriterFenceGrant` 可选字段）。**全仓唯一打标点**；cli/ 今日 0 处打标（该函数经 `@studio-next/store`
     `index.ts:190` 导出、无门禁禁 import，故机制保证落在「唯一打标点」，**不是**「CLI 无法自称」；若日后有人在无心跳写口起心跳，即 C8 的无界路径，须由
     S18a 守住）。<!-- revised: delta4 -->
  2. `runFencedTransaction` / `renewWriterFence`：身份全过 ∧ `now > expiresAt` ∧ `heartbeatArmed` → 自愈；无标记 → 抛
     `writer-fence-expired`（今日路径逐字节保留；`writer-fence.test.ts:158-167` 对无标记 grant 原样成立，见 §6.5）。
  3. **资格不持久化**（不进 daemon_kv、不进锁文件镜像）：标记只在 grant 句柄上；`claimWriterFence` 产出的新 grant
     `toGrant(next)`（`fence.ts:185-199`）天然无标记 → CLI 接管死 daemon 的围栏也不继承资格。`claimWriterFence` 零改动。
  4. worker：其 grant 取自 `run.ts:232 currentGrant()`（在 :216 起跳之后），但 `renew-backstop.ts` 的 `expected` 只取 `{fenceToken, leaseId}`
     （:121 类型、:151 投影、:304 重建）→ 标记**必丢**，故透传是**确定改动**（§4.2，3 处 ≤3 行），非「可能 1 行」。**worker 若无资格则缺口未修完**：J1 盘停（主线程与 worker 同停
     >TTL、<宽限）解卡后 worker 先拿锁、renew 撞 `expired` → `onError` 自停——故 S18d 必过（验证透传生效；M10 钉承重）。<!-- revised: delta2 -->
- **不选「CLI 写者起心跳」**：CLI 批处理（jobs-catchup 等）会在**两次写之间**也持锁续展，daemon 被排除时长从「≤TTL」变成
  「CLI 全程」，比今日更差；且 CLI 无 guardian，活而挂的 CLI 仍无界。
- **对 daemon 的影响**：零——daemon 恒有心跳，资格恒真。S1–S17 的 grant 均由测试内 `startWriterFenceHeartbeat` 打标；
  不打标的 grant 即 9 个无心跳写口的等价物（资格按标记判、与计数无关），落入 S18a/b/e。token 单调、接管门、I1–I6 全部不受本节影响；新增不变量 I7。<!-- revised: delta1 -->

## 5. 不做什么

1. **不只调 TTL**：抬 TTL 只挪自停线且掩盖盲区（WF §10.5 已否）；降 TTL 见 §4.4。
2. **不靠 LLM 判断**：围栏裁决是确定性状态机（token 比较＋时钟），无模型参与。
3. **不放宽单写者**：token 仍是唯一权威；接管判据、token+1、零覆盖断言一字不改。
4. **不做「热写路径纯 token 去 TTL」**（不续期直接放行）：过期后旁人随时可接管，非 SQLite 写口 TOCTOU 窗无界（C6）。
5. **不改 `claimWriterFence`**：TTL 过期/pid 死仍可接管；`writer-lease-held` 语义不变。
6. **不动 worker 兜底的判据与参数**：判据单源 `renewWriterFence`、宽限 2×TTL、巡检周期、静默锚点（task-187）都不改；`renew-backstop.ts` 仅加**资格透传** 3 处 ≤3 行（§4.2；rev.3 由「不动」改口）；不用「放宽 busy_timeout」掩盖锁死。<!-- revised: delta2 -->
7. **不把 fence 字段纳入 healthz `ok`**（§4.3 判红行）。
8. **不加逾期上限/策略悬崖**：liveness 归 guardian；围栏不设第二套健康判据。
9. **不改契约包/schema/yaml/事件词**：ESCALATE 复用；`LATEST_VERSION` 不动。
10. **不修盘、不动心跳落账**：PLN-P1 / task-213（心跳写移 worker、PRAGMA、迁内置盘）另案待制作人裁定；本提案与之正交——
    盘修好后本方案仍是对「过期≠被接管」的语义修正。
11. **不动 `writer-lease.ts`**（零余量件）、不动 `writer-fencing.md` §10.5 TTL 数值、不动 `deploy-health.mjs` 正则。
12. **不预埋集群接口**（C9）：只登记原则。
13. **不以禁用/聚焦/占位/加重试包装作为通过手段**：既有断言只能「换口径」不能「绕过」（§6.5）。
14. **不给无心跳 CLI 写者自愈资格，也不给 CLI 起心跳**（C8，§4.6）：CLI 路径逐字节保持今日严格 TTL；排除期 ≤TTL 有界不变。
15. **不把资格判定写成策略悬崖**：不设「逾期 >X 拒自愈」，只问「有没有心跳」。<!-- revised: 必改3 -->

## 6. spike 设计

### 6.1 隔离与注入

- **独立 workspace**：`git worktree add ../StudioNext-spike-pln2 HEAD`（或 `git clone` 到 `~/spike/pln2`），主检出零改动；
  产物（日志、healthz 快照、测试报告）落在 worktree 内 `spike-out/pln2/`，回填本稿 §9 后删 worktree。
- **时间缩放**：单测层 TTL=1s/心跳 250ms/宽限 800ms（同 `…backstop.test.ts` 口径）；装配层 TTL=3s/心跳 1s；
  **至少一轮生产刻度**（TTL 120s，注入 130s）用 `scripts/ops/verify-writer-fence-slow-boot.mjs` 同型脚本跑真 daemon。
- **卡顿注入三种**（全部真 SQLite、真 worker、真 `runFencedTransaction`）：
  - J1 **事务外卡**（已有口径）：`Atomics.wait`（`…backstop.test.ts:48-50`）—— worker 应代续期，作为对照组。
  - J2 **事务内卡（生产签名）**：在 `runFencedTransaction` 的 `fn` 闭包内 `Atomics.wait(ms)` 后再执行真实 INSERT
    （store 层）；装配层用夹具触发器 `CREATE TRIGGER … AFTER INSERT ON events BEGIN SELECT spike_sleep(); END`
    ＋ `db.function('spike_sleep', …)` 在 INSERT 内真阻塞（零产品代码改动；若迁移/启动校验拒夹具，退化为
    「装配层直接驱动 `startWriterFenceHeartbeat` ＋ 真 `runFencedTransaction` 注入」，同 `fence-backstop-wiring.test.ts` 口径）。
  - J3 **过期后接管竞态**：W1 过期瞬间（可注入时钟）由第二连接/子进程走 `claimWriterFence`，与 W1 恢复交错 ≥200 次。
- **对照**：同场景在 HEAD（无自愈）与 spike 分支各跑一遍；HEAD 必须复现 `writer-fence-expired` 自停（证明缺口真实）。

### 6.2 场景矩阵（S9–S16、S18 为必过项；误拒/漏拒列即 §7 阈值；S1–S17 的 grant 均已打标＝daemon 等价）

| # | 层 | 场景 | 期望 | 证什么 |
|---|---|---|---|---|
| S1 | store | 过期、无接管 → `renew()` | 成功；token 不变；`renewSeq+1`；`expiresAt=now+TTL` | 误拒=0 |
| S2 | store | 过期 → 接管 → 旧写者 renew/kvSet/appendEvent/upsertJob | 全 `stale`；零字节落盘（`writer-fence.test.ts:198-229` 同断言） | 漏拒=0 |
| S3 | store | 过期、无接管 → `kvSet`/`appendEvent` | 成功；自愈与写入同一事务；`expiresAt` 已展 | 热写路径自愈 |
| S4 | store | 过期 ＋ `released` | `released`，不自愈 | I3 |
| S5 | store | 嵌套 SAVEPOINT（`syncCompany`/`replaceTodoQueue`）内过期 → 自愈 → `fn` 抛 | 保存点回滚含自愈；`expiresAt` 未展；下一 op 再自愈成功 | 原子性 |
| S6 | store | 自愈后墙钟回拨 | `expiresAt` 单调不减 | I4 |
| S7 | store | 外部 `BEGIN DEFERRED` → 接管 → 旧写者自愈尝试 | 写锁探针先于一切 → `stale`（`writer-fence.test.ts:245` 同口径） | 顺序 |
| S8 | store | 自愈后锁文件镜像 | `onCommitted` 触发 → 镜像 `expiresAt/renewSeq` 同步 | I5 |
| S9 | store＋真 worker | **J2：主线程在围栏事务内卡 >TTL、< 宽限** | 卡顿期 worker `transient` ≥1、`workerRenewCount=0`（证明锁死）；解卡后 COMMIT 成功；下一 fenced op 自愈；零 `writer-fence-*` 抛；**全程 `renewSeq` 严格单调**（主线程自愈与 worker 迟到 renew 交错不倒退/不重复，review §4「并发 worker」）<!-- revised: 必改3 --> | **缺口＋修复** |
| S10 | store＋第二进程 | J2 卡顿中 W2 启动 | W2 `claimWriterFence` BUSY 失败退出；W1 解卡自愈；W2 再来 → `writer-lease-held`；全程 token 不变 | 顺序 |
| S11 | store＋真 worker | J1：卡 > 宽限＋TTL（无 guardian） | worker 停续期；解卡后主线程**自愈**（非 `expired`） | 替换 `…backstop.test.ts:167-168` 口径 |
| S12 | 装配（真 `runServe`） | J2 注入 130s（或缩放刻度） | `stopReason≠'error'`；日志有 `[fence] 自愈续期`；healthz `selfHealCount≥1`；台账有 `ESCALATE WRITER_FENCE;SELF_HEAL` | 端到端 |
| S13 | 装配 | J1 注入 70s（TTL 120 → lateMs>TTL/2） | `[fence-heartbeat] 续期滞后` 1 行 ＋ `ESCALATE WRITER_FENCE;LATE` 1 条 ＋ `fence.marginMs<60000` | 告警准确率 |
| S14 | 装配 | J3：事务外卡 >TTL，期间另一 daemon 接管 | 旧 daemon `writer-fence-stale` fail-closed 停机（不变） | 漏拒=0 |
| S15 | guardian＋真 daemon | J1 卡 > 杀线（按被测 guardian 配置：样例 SIGTERM 35–45s／SIGKILL 50–60s／头注口径 ≈200s，§1.5）<!-- revised: 必改2 --> <!-- revised: delta3 --> | `health-fail-restart` → SIGTERM → SIGKILL → 重启 token+1 → `takeOverRunningWorkRecords` → 链校验通过；顺带取证「卡顿期 healthz 不应答」 | 重启恢复 |
| S16 | 部署门禁 | 对含自愈行的日志跑 `scanFenceStallLog` | 0 命中 | C7 |
| S17 | 回归 | 既有 fence 用例全套（§6.5 清单） | 除两处换口径外全绿 | 无回归 |
| S18a | store（CLI 等价：grant **不**打标） | claim（t=0）→ 活而勤：每 TTL/2 写一次 `kvSet`，持续 6×TTL | t≥TTL 的首个写抛 `writer-fence-expired`（今日口径逐字节）；零字节落盘；`expiresAt` 从未被展 | C8 无资格不自愈（I7）<!-- revised: 必改3 --> |
| S18b | store＋第二进程 | S18a 写者存活期间，第二进程每 30s `claimWriterFence` 一次，全程 6×TTL | 首个过期后尝试即接管成功（token+1）；接管前 `writer-lease-held` 次数有界（=过期前的尝试数）；接管后旧写者全 `stale`；排除时长 ≤TTL＋30s | **C8 排除期有界** |
| S18c | store（grant 打标＝daemon 等价） | 同 S18a 节奏 | 每个过期写自愈成功、token 不变；第二进程全程 `writer-lease-held` | 资格生效：受监督者才自愈 |
| S18d | store＋真 worker | J1 盘停：主线程与 worker 同停 >TTL、<宽限；解卡后 worker 先于主线程拿锁 | worker `renewWriterFence` **自愈**（非 `expired`→`onError`）；`renewSeq` 严格单调；零自停；`workerData` 回读含 `heartbeatArmed` | worker 资格随 workerData |
| S18e | 装配（真 `openLedgerWriter` 路径） | daemon claim（已起心跳、grant 已打标）→ kill → CLI `openLedgerWriter` 接管 → 写间隔 TTL/2 持续 3×TTL；接管后与每次写后 `readPersistedFence` ＋锁文件镜像回读 | CLI 的 grant 无 `heartbeatArmed`（资格不随持久记录继承）→ t≥TTL 首写 `expired`；**daemon_kv 持久记录与锁文件镜像回读均无 `heartbeatArmed` 字段**（`types.ts:54` `PersistedWriterFence extends WriterFenceGrant`——基接口加可选字段后持久化侧类型亦有该字段，「不持久化」只靠 `fence.ts:185-196` 显式构造保证，须断言钉住）<!-- revised: delta5 --> | 资格不持久化 |

### 6.3 变异口径（真实改码→转红→复原，逐条留证）

| M | 变异 | 应红 |
|---|---|---|
| M1 | 自愈不比 token（任何过期记录都续） | S2 |
| M2 | 自愈移到 `BEGIN IMMEDIATE` 之前 | S7（或 S10 竞态计数 >0） |
| M3 | 自愈不触发 `onCommitted` | S8 |
| M4 | 删 `onLate` 留痕 | S13 |
| M5 | 自愈日志行写成含 `writer-fence-expired` | S16 |
| M6 | 自愈忽略 `released` | S4 |
| M7 | 自愈换 token（+1） | S1/S10（token 不变断言） |
| M8 | fence.ts 忽略资格标记（任何 grant 过期都自愈） | S18a（CLI 自愈而非 expired）、S18b（接管者永 `held`）、S18e <!-- revised: 必改3 --> |
| M9 | `startWriterFenceHeartbeat` 不打标 | S18c、S18d、S9（daemon 失去自愈——证明打标是承重件）<!-- revised: 必改3 --> |
| M10 | `renew-backstop.ts:304` 仍只传 `{fenceToken, leaseId}`（透传丢失） | S18d（worker `expired`→`onError`——证明透传是承重件）<!-- revised: delta2 --> |
| M11 | 续期/自愈写回时把 `heartbeatArmed` 落进 daemon_kv | S18e（持久记录回读含该字段——证明「不持久化」是承重件）<!-- revised: delta5 --> |

### 6.4 证据形态

每场景落 `spike-out/pln2/<S#>.{log,json}`：vitest 报告＋daemon.log 片段＋healthz JSON＋`readPersistedFence` 回读。
HEAD 对照的 `writer-fence-expired` 原文行必须贴进 S9 报告。

### 6.5 既有用例处置（换口径，不是删断言）

| 用例 | 现断言 | 新断言 | 保留部分 |
|---|---|---|---|
| `writer-fence.test.ts:131-172` | 过期后 renew/kvSet 抛 `expired` | **grant 打标时**：过期无接管 → renew/kvSet 成功且自愈；**追加**：过期→接管→旧写者全 `stale`（与 :174-241 同形）。**grant 不打标时：原 `expired` 断言原样保留**（＝CLI 语义，S18a）——即 :158-167 只加分支不删断言 <!-- revised: 必改3 --> | :152-156 回拨单调；:158-167（无标记分支） |
| `…renew-backstop.test.ts:148-172` | 宽限后 `assertCurrent` 抛 `expired` | 宽限后 worker 停续期（`exhausted` 断言保留）；解卡后 `assertCurrent` 成功（自愈） | :169-171 宽限内续过 |
| `writer-fence.test.ts:174-241, 245, 442`、`writer-fence-boot.test.ts`、`fence-backstop-wiring.test.ts`、`writer-fencing.test.ts`、`…heartbeat-late/retry.test.ts`、`stall-attribution-ledger-append.test.ts` | — | **零改动，必须全绿** | 全部 |

## 7. 通过阈值（全部满足才可立实现单）

| 维度 | 阈值 | 度量 |
|---|---|---|
| 误拒 | **0** | 无接管场景下、**有资格** grant 的 `writer-fence-*` 抛出次数（S1/S3/S9/S11/S12/S18c/S18d 合计） |
| 漏拒 | **0** | 接管场景下旧写者落盘字节数（kvGet/queryEvents/锁文件三面核） |
| 顺序 | **100%** | 每笔 SQLite 写 COMMIT 时 `fenceToken == current.token`；J3 ≥200 次交错恰一胜者；自愈永不改 token |
| 重启恢复 | **100%** | S15 后 token=旧+1、链 verified、R-B 接管数=运行中 work_record 数 |
| 告警准确率 | precision **100%** / recall **100%** / 静默期 **0** | 每条告警 ↔ 一次真实越阈；每个注入事件恰 1 条；60 拍无注入运行 0 条 |
| 变异 | 11/11 转红 | M1–M11 逐条红、复原绿（rev.3 +M10/M11）<!-- revised: delta2 --> <!-- revised: delta5 --> |
| 回归 | 仅 §6.5 两处换口径 | 其余 fence 用例零改动全绿；`bun run typecheck`、`guard:boundaries` 绿 |
| 门禁 | 0 命中 | S16 |
| 对照 | HEAD 复现自停 | S9 报告含 HEAD `writer-fence-expired` 原文 |
| C8 资格 | **CLI 等价物零自愈、排除期 ≤TTL 有界** | S18a `expired` 原文行；S18b 接管发生在首个过期后尝试、`held` 次数有界；S18e 不继承；S18d worker 可自愈 <!-- revised: 必改3 --> |

**未 spike＝未过审**：本稿任何数字（80–120s 窗、锁死、token 不变、guardian 杀线〔样例 SIGTERM 35–45s／SIGKILL 50–60s〕/〔头注 ≈200s〕两档）在 S9–S16、S18 落盘前均为推演。<!-- revised: delta3 -->

## 8. 待裁事项（制作人）

1. C8（**已升必改，rev.2**）：方案已落稿 §4.6（自愈资格＝已起心跳；无心跳 CLI 逐字节不变）。制作人裁定三选一：
   A 资格制（建议；改动面＝`heartbeat.ts` 打标 ≤10 行＋`types.ts` 可选字段＋`renew-backstop.ts` 透传 ≤3 行，S18a–e 可证）／B CLI 写者起心跳（§4.6 已列不选理由）／C 接受「CLI 也可自愈」的排除期无界（不建议）。
   **未裁定＝不立实现单**。<!-- revised: 必改3 --> <!-- revised: delta2 -->
2. §4.3 迟到/自愈 ESCALATE 留痕是否需要（建议：需要；否则事故只能靠 stderr 缺席推断）。
3. WF §4 :86、§7.4、§10.1、§10.5 的口径改写范围与措辞（本稿 §4.1 为草案）；WF §6.4 须登记 C6「上界不变（TTL）、过期临界实例窗可变宽」。<!-- revised: 必改4 -->
4. 与 task-213（心跳落账路线 A–D）的先后：建议本提案先行——它不改任何写路径性能，只改「过期≠被接管」的语义；
   盘修好后仍成立。
5. 是否把 `scripts/ops/verify-writer-fence-selfheal.mjs`（S12/S15 生产刻度脚本）纳入 `verify:v2`（建议：先纳入 `--only fence` 手动档）。
6. **生产 `guardian.json` 三值**（`timeoutMs`/`failuresBeforeRestart`/`stopGraceMs`）：未入仓、无法核证；须贴值以定 §1.5 档位
   与收益评估（样例 SIGTERM 35–45s／SIGKILL 50–60s 档自愈几乎无可观测收益；≈200s 档或无 guardian 档才是主受益面）。<!-- revised: 必改2 --> <!-- revised: delta3 -->

## 9. 证据索引（file:line）

- 判据单源：`packages/store/src/fencing/fence.ts` :166-204（认领/接管）、:218-262（assert；:255-260 expired）、
  :269-299（runFencedTransaction）、:307-338（renew；:319 assert、:325 max）。
- 包装与心跳：`fencing/ledger-guard.ts` :34-67（32 写方法）、:103-115（assertCurrent/renew）、:157-180；
  `fencing/heartbeat.ts` :118（周期）、:179-201（裁决类终态）、:203-237（lateMs/onLate）。
- 兜底：`fencing/renew-backstop.ts` :16（头注：guardian「5 次/≈200s」口径来源；**无**「超时 30s」 <!-- revised: delta3 -->）、:18 与 :320（「主线程卡在写事务内持写锁」
  头注＋行内注释）、:46（宽限 2×TTL）、:293-302（静默/宽限）、:304（同源 renew）、:319-325（BUSY→transient）；
  **资格透传改点**（rev.3 确定改动）:121（`expected` 类型仅 fenceToken/leaseId）、:151-152（投影进 workerData）、:304（以同形重建入参）。<!-- revised: 必改5 --> <!-- revised: delta2 -->
- 装配：`apps/daemon/src/assembly/serve/run.ts` :191（openLedgerWriter）、:208-214（onFenceError）、:216-235（心跳/兜底接线；
  **:230-233 worker 巡检=心跳周期 40s**，:232 worker grant 取样 <!-- revised: 必改1 -->）、:466-469（拍顶）、:518-522（catch→error）、:574-579（拍间 renewIfDue）。
  `serve/lifecycle/fence-backstop.ts` :109-117（onLate 行）、:118-129（healthz 映射）；
  `serve/lifecycle/fence-retry-audit.ts` :56-61（ESCALATE 先例）。
- 落账：`packages/store/src/ledger/events.ts` :111-167（appendEvent SAVEPOINT）；`engine/runtime/events.ts` :46；
  `packages/store/src/driver.ts` :37（busy_timeout=5000）。
- 目标端：`engine/tools/gated-platform.ts` :246-251, :266；`engine/fencing/platform-fence.ts` :85, :152-153；
  `engine/fencing/git-fence.ts` :11-26；`engine/company-commit/index.ts` :119, :183；`engine/company-write/runtime.ts` :188。
- healthz：`apps/daemon/src/assembly/api/healthz.ts` :212（ok 判定）、:254-262（fence 字段）。
- guardian：`scripts/guardian.mjs` :343-346（探活）、:376-388（阈值）、:390（循环 sleep；达阈值 break 后不再 sleep）、:395-407（SIGTERM/SIGKILL；:399 SIGKILL 期限）；样例配置
  `ops/launchd/guardian.example.json` :27-36、`ops/multicompany/guardian.example.json` :28-37（10s/5s/3 次/15s → SIGTERM 35–45s／SIGKILL 50–60s）；生产配置未入仓。<!-- revised: 必改2 --> <!-- revised: delta3 -->
- 无心跳写口（rev.3 全仓 grep 复核，**9 文件 9 调用点**）：`apps/daemon/src/cli/{postmortem.ts:70, company.ts:159, jobs.ts:87, cutover.ts:51, sandbox.ts:43, gray.ts:41}`、
  `apps/daemon/scripts/seed-pricing.ts:157`、`packages/store/src/rebuild.ts:45`、`packages/store/src/drill.ts:231`；`startWriterFenceHeartbeat` 非测试调用仅 `run.ts:216`
  （定义 `heartbeat.ts:128`，经 `packages/store/src/index.ts:190` 导出）；`packages/store/src/writer-lease.ts` :524（openLedgerWriter 定义）、:11-18（头注）。<!-- revised: 必改5 --> <!-- revised: delta1 --> <!-- revised: delta4 -->
- 类型：`fencing/types.ts` :32（`WriterFenceGrant`，加可选 `heartbeatArmed`）、:54（`PersistedWriterFence extends WriterFenceGrant`，持久记录类型随之有该字段）、:65（`currentGrant()`）。<!-- revised: delta5 -->
- 门禁：`scripts/ops/deploy-health.mjs` :93（正则含 expired）、:106（scanFenceStallLog）、:373。
- 测试：`packages/store/test/v2/writer-fence.test.ts` :131-172、:174-241、:245、:442；
  `packages/store/test/v2/fencing/writer-fence-renew-backstop.test.ts` :48-50、:120-146、:148-172、:296-308；
  `apps/daemon/test/v2/serve/{fence-backstop-wiring,writer-fence-boot,writer-fencing,stall-attribution-ledger-append}.test.ts`。
- 文档：`docs/quality/writer-fencing.md` :60-69、:75-78、:86、:193-206、:661-675、:696-705、:707-727；
  `docs/quality/event-loop-stall-bound.md` :569-598；`docs/sentinel-logs/提案池-2026-12-08.md` :9, :19；
  `docs/quality/writer-lease-margin-watch-提案-2026-12-02.md` :9, :29-34。
- 契约面：`packages/contract` grep `writer-fence|writer-lease` 零命中（非冻结面）。

## 10. 修订记录

| 版 | 依据 | 改动摘要 | 标记 |
|---|---|---|---|
| rev.2 | `fence-token-first-plan.review.md` §6 必改 1–5 | 巡检 40s／guardian 两档＋配置依赖／C8 升必改（资格制、S18a–e、M8/M9、I7）／C6 实例窗／写口清单与注释位置 | `<!-- revised: 必改N -->` |
| rev.3 | `fence-token-first-plan.delta-review.md` §4 | **必改 1**：无心跳写口＝9 文件 9 调用点（cli/×6＋`seed-pricing.ts:157`＋`rebuild.ts:45`＋`drill.ts:231`），撤回「均未复现」；**必改 2**：`renew-backstop.ts` 资格透传为确定改动（:121/:151/:304，≤3 行），并入改动面，§5-6 改口；**建议 3**：guardian 样例杀线 SIGTERM 35–45s／SIGKILL 50–60s，撤回「超时 30s」；**建议 4**：「CLI 无法自称」→「cli/ 今日 0 处打标，机制保证依赖唯一打标点」；**建议 5**：S18e 加持久记录回读断言＋M11。安全性论证与方案结论不变。 | `<!-- revised: deltaN -->`（N＝delta-review §4 条号） |
