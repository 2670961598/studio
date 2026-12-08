# PLN-P1：外置盘 I/O 停顿缓解方案（探索 → 冲突分析 → 方案 → spike）

> 状态：**设计稿，待制作人过审**；只读设计，未 spike＝未过审（AGENTS.md §五.3/§五.9）。
> 依据：`docs/sentinel-logs/事故-外置盘IO停顿-第三次stall-2026-12-07.md`、
> `…第二次stall-2026-12-07.md`、`哨班-2026-12-07-1615.md`（USB 掉线根因更新）、
> `docs/quality/event-loop-stall-bound.md` §8.6/§9.6/§10/§11、`docs/quality/writer-fencing.md` §1/§7/§10.5、
> `apps/daemon/src/engine/tick/account.ts` L47–67、`packages/store/src/{driver,wal,ledger/events}.ts`。
> 不改：契约包、事件词表、`LATEST_VERSION=17`、生产 yaml、guardian 外部配置。
> **修订（LEAD builder，按 `…plan.review.md`）**：落实 §四 必改 1–5＋§六 建议 4–6；改动处标 `<!-- revised: 必改N／建议N -->`，
> 逐条映射见 `docs/quality/io-stall-mitigation-plan.revise-notes.md`。原结构/证据链接不动；取证阈值未弱化——
> M1/M2/M6 由「一刀切」改为「臂×注入」矩阵（§5.3），各臂在其目标注入上的硬界不变。
> **修订二（LEAD builder，按 `…plan.delta-review.md` §5 必改 1–4＋建议 5）**：改动处标 `<!-- revised: deltaN -->`，
> 逐条映射见 revise-notes §四。核心更正：guardian 杀线按生产口径（`timeoutMs=30000`）重算＝**190–200s**，
> 原「65–75s」作废；spike 须钉死所用 guardian 配置并据此选注入 N。

## 1. 事实（只取已落盘证据）

| 项 | 读数 | 来源 |
|---|---|---|
| 三次 stall | 12-04 23:02 **34.6s**（seq 1291249）｜12-07 03:47 **27.2s**｜12-07 14:04 **29,380ms**（seq 1358453，gap≈29,328ms） | 事故文档 ×2；stall-bound §11.1 |
| 签名（三次同形） | `point=account.heartbeat`；`tick#N actions=0 … [heartbeat]` 先于 stall 行 ⇒ 空档＝**零动作拍内** `makeEvent('HEARTBEAT') → ledger.appendEvent` 的**主线程同步 SQLite 写** | §11.1；`account.ts` L47–61 |
| appendEvent 体 | SELECT 链尾 → SAVEPOINT → INSERT 链行 → INSERT 事件 → RELEASE；WAL＋`synchronous=NORMAL`；库在外置盘 | `ledger/events.ts` L111–162；`driver.ts` L37–40 |
| checkpoint 面 | 现有唯一面 `walCheckpoint()`＝`PRAGMA wal_checkpoint(TRUNCATE)`：busy≠0 **抛错**、停机专用（收干 WAL）；**无 PASSIVE 面**；`query_only=ON` 拒写类语句（L21–22 实测：`VACUUM INTO` 被拒 `attempt to write a readonly database`）；`readOnly:true` 连接能否跑 PASSIVE 待 spike 第 0 项 <!-- revised: 必改1／delta2 --> | `wal.ts` L1–9/L19–29；`backup-worker.ts` L21–22 |
| 围栏 | TTL 120s、主线程续期周期 40s ⇒ 「可容忍≈80s」是**主线程-only 最坏对齐口径**；三次**均未过期、无自停**；`lateMs` 峰值 **64.8s**（对 80s 余量≈15s）。**fence backstop 已部署**：主线程静默 ≥ 宽限 240s（=2×TTL）后 worker 代续期 ⇒ 事件循环级停顿容忍=宽限＋TTL=**360s**；`backstopReady=true`、`workerRenewCount=0` ⇒ 三次停顿（≤35s）低于 worker 代续期触发线＝主线程续期周期 **40s**（静默 ≥40s 才代续期，非宽限 240s）、代续期从未触发（代续期读写**同一外置盘文件**，盘级停顿下同样不免疫——§8.6 机制推断，未实测） <!-- revised: 必改3／delta3 --> | 事故文档 §一；writer-fencing §7.1/§10.5（L696–703）；`renew-backstop.ts` L46–48/L293–294；`fence-backstop.ts` L77；哨班 12-07 1615 L9 |
| guardian | 仓内缺省 `timeoutMs=5000`／`intervalMs=15000`／连败 3／`stopGraceMs=15000`；**生产口径** `intervalMs=10000`／`timeoutMs=30000`／`failures=5`（外部 guardian.json 仓内无法核；落盘证据：事故-稳定版fence自停-2026-12-01 L28「`timeoutMs=30000`，非 5s」、writer-fencing L700「intervalMs 10s + timeoutMs 30s，5 败 ≈ 200s」） <!-- revised: 必改4／delta1 --> | `guardian.ts` L19–22；`guardian.mjs` L343–390；writer-fencing L445/L700；事故-稳定版fence自停-2026-12-01 L28 |
| 系统日志 | 12-07 14:04:03 `USB3 device removed` + `Ugreen Storage Device removed→Added`，14:04:04 即 stall；12-04 23:02:25 同期亦有 Ugreen USB 事件 | 哨班 12-07 1615 §二 |
| 电源设置 | `pmset -g`：`disksleep 10`（至今未改）；`sleep 0` 仅阻系统睡眠 | 事故文档 §二；哨班 1615 |
| 备份耗时 | 04:30 ledger 备份 12-07 **4m35s**（前日≈1m）；12-08 回落 **1m21s** | 事故文档；哨班 12-08 0415 |
| 同盘热路径 | 围栏 kv、台账（≈700MB＋WAL）、平台 JSONL（≈2.5k 件）、公司 git 目录、镜像 GC 备份**全在同一块外置盘**；`VACUUM INTO` 目的地亦同盘 | stall-bound §8.6①/§9.6③ |
| 历史同族 | 11-04 23:00 USB I/O error → `SIGBUS`（node:sqlite WAL mmap page-in）风险 #712；11-16 疑 WAL 自动 checkpoint（≈1000 页≈4MB，周期≈57s）造成≈25s 写停顿 | 处置台账 §三十九；哨班 11-16 |

两个根因假设并存、未互斥：**H1 USB 链路掉线/重置**（两次有系统日志对时）与 **H2 磁盘休眠唤醒**（disksleep=10）。
本方案不裁决 H1/H2——两者的处置都在「立即处置」内，且不互相替代。

## 2. 机制小结（为什么卡在这一笔写）

- `accountPhase` 在**零动作拍**同步 `appendEvent(HEARTBEAT)`；同拍其余步骤纯内存 ⇒ 盘级停顿期间主线程唯一触盘点就是它（§11.1/§11.2 已 A/B 实证：写前同步阻塞 11s ⇒ 与生产同签名）。
- `synchronous=NORMAL` 下**提交不 fsync**，fsync 发生在 **checkpoint**；`wal_autocheckpoint` 缺省 1000 页、未显式设置 ⇒ 某次 append 的提交会**顺带在主线程跑一次自动 checkpoint**（回写＋fsync）。现有证据分不开「WAL 追加被卡」与「自动 checkpoint 被卡」（§11.1 如实登记）。
- checkpoint 的执行者：`wal_checkpoint` 需**可写**连接（`backup-worker.ts` 头注 L21–22 实测被拒的是 `query_only=ON` 对写类语句；`readOnly:true` 连接能否跑 PASSIVE 待 spike 第 0 项）⇒ 若只读被拒，B 的 PASSIVE 只有两个落点—— <!-- revised: delta2 -->主线程写连接（仍是一次主线程同步回写）或 worker 自开可写连接（与「禁第二写连接」须显式调和）。本稿选后者并加例外条款（§3(a)）。 <!-- revised: 必改2 -->
- 围栏心跳 `setInterval` 与主循环同事件循环 ⇒ 一并被冻；worker 兜底读同一文件 ⇒ 不能免疫盘级停顿（§7.4、§8.6）。
- 推论：只要台账在会停顿的盘上且写/读在主线程，同签名 stall 就会再现；TTL 只是容忍不是许可。

## 3. 冲突分析

| 面 | 冲突点 | 解决原则 |
|---|---|---|
| **(a) 单写者＋writer fence** | A 若只给心跳开一条 worker 写连接 ⇒ 同进程**两条写连接**：破坏「唯一写入者＝机制保证」形态，主线程撞 `busy_timeout` 会同步等 ≤5s（制造新停顿），`AppendResult` 同步返回被拍内消费，崩溃注入④语义漂移 | A **唯一合法形态＝写者所有权整体移交**：SQLite 连接（含 `runFencedTransaction`/32 写口）只归 worker，主线程仅持只读连接；禁止「心跳专用第二连接」 |
| | 围栏校验在事务内按连接做（token/leaseId/expiresAt）：worker 持连接即可原样校验 | token 仍存 `daemon_kv` 随库走；主线程不再直接写 ⇒ 围栏断言点不减少（移到 worker 侧同一事务内） |
| | **例外条款（B 模型 (ii) 专用）** <!-- revised: 必改2 -->：B 的 PASSIVE 由 worker 自开**可写**连接执行＝进程内第二条可写连接。边界：checkpoint 是**维护写**不是逻辑写——不产生事件、不碰链、不经 `runFencedTransaction`、不写 `daemon_kv`、不取 lease | 机制护栏：该连接**只许跑一条** `PRAGMA wal_checkpoint(PASSIVE)`——首选 `query_only=ON`（spike 第 0 项实测是否连 PASSIVE 一并拒；拒则改 **SQL 白名单**：入口断言语句全等，其余一律抛）；变异用例「该连接执行 INSERT ⇒ 抛」必须红。主线程围栏自停／dispose ⇒ 先停 checkpoint worker（沿用 backup-worker 退出结算，fail-closed）。**逻辑写者仍唯一＝主线程写连接**；A 若日后启动 ⇒ 写者 worker 连接兼任 checkpoint 执行者，本条款作废 |
| **(b) WAL/checkpoint** | B 关自动 checkpoint 与「WAL 有界」假设冲突；备份 worker 持读事务期间 checkpoint 让位（§9.6②/§9.7） | checkpoint 由**连接持有者**执行：停机 TRUNCATE＝主线程写连接（`walCheckpoint()` 不动）；低峰 PASSIVE＝**checkpoint worker 专用连接**（模型 (ii)，见 (a) 例外条款）——主线程写连接置 0 后**不跑任何 checkpoint**；WAL 体积护栏：≥硬阈值**回落自动 checkpoint**（主线程连接恢复缺省 1000 页，宁可慢、不可无界） <!-- revised: 必改2 --> |
| | 关 WAL（回滚日志模式）不在选项：读阻塞写、§8/§9/§10 的只读快照/备份/回看全部依赖 WAL | 保留 `journal_mode=WAL`、`synchronous=NORMAL` |
| **(c) daemon 单进程同步写** | A 需把 32 个写方法与 `emitEvent` 链改异步 ⇒ store API 面大改（非契约包，但属提案流）；B/C 不改 API | A 必须以「主线程 SQLite 写调用数＝0」的可断言计数验收；B 仅 PRAGMA（＋新 PASSIVE 面与 worker，见 4.1）；C 仅路径 |
| | C 后主线程仍可能触外置盘（公司 git、workspaces、小文件读） | C 范围＝台账＋WAL＋写者锁＋平台 JSONL＋公司 git 目录（热）；备份/workspaces/Docker.raw 留外置；spike 须列出主线程剩余外置盘同步段清单 |
| **(d) 备份/镜像 GC** | C 后备份变成「内置→外置」跨盘拷贝；`mirrorGcBackupDir` 由 `<rootDir>` 推导，改指向＝yaml 变更（提案流） | 备份仍外置（制作人约束）；spike 用生产量级副本实测 ≤1m30s；B 的 PASSIVE checkpoint 排在备份 worker **退出结算后**（沿用 events-chain-worker 模式） |
| | 备份窗口与判活读同盘争用（§9.6③） | 不牺牲备份换停顿；用 C 顺带解耦 |
| **(e) guardian 重启** | 重启判定时刻（自主线程冻结起）＝ **超时路径**（探针无应答，超时 T）：t₀＋5×T＋4×I，t₀∈[0,I) 为首个探针相位 ⇒ **生产口径（T=30s、I=10s）＝190–200s**；**仓内缺省（T=5s、I=15s、连败 3）＝t₀＋3×5s＋2×15s ⇒ 45–60s**；**快失败路径**（立即 503/连接拒绝）：生产 4×10s ⇒ **40–50s**（仓内缺省 2×15s ⇒ 30–45s）；之后才 drain `stopGraceMs` 15s → SIGKILL。主线程冻结 ⇒ healthz 无法应答 ⇒ 走**超时路径**。生产值来自**外部 guardian.json（仓内无法核）**，有落盘证据（§1 guardian 行）。三次 27–35s 距生产杀线余量≈**155s**（190−35；仓内缺省口径仅 ≈10–33s） <!-- revised: 必改4／delta1 --> | **不放宽** guardian 阈值来掩盖（见「不做什么」）；spike **必须钉死所用 guardian 配置并据此选 N**：生产口径 N≥240s 才越线（围栏靠 backstop 活到 360s）；I1@90s 在生产口径**不越线**（全臂 0 重启，A 的 0 不构成区分），仓内缺省口径越线 ⇒ Ctrl 预期重启、A 0；I1@45s 仅仓内缺省口径压 45–60s 线（如实登记）；B/C 在越线注入下的 guardian 重启**如实登记** <!-- revised: delta4 --> |
| | A 把写移出主线程 ⇒ healthz 在盘停顿期间可应答（链摘要走缓存） | 停机超时 15s 与 `terminate` 不释放读锁（§9.7）如实沿用，不新增语义 |
| **(f) 回滚约束** | B：PRAGMA 连接级、不落库 ⇒ 回滚＝回退代码（WAL 可能偏大，首开自动 checkpoint）；零 schema 变化 | 回滚不得指向**陈旧副本** |
| | C：数据搬迁后外置旧库即刻陈旧 ⇒ **回滚≠翻配置** | 回滚＝停机→内置→外置反向拷贝（TRUNCATE checkpoint）→链校验→切回→部署门禁；切换时旧库改名冻结为只读，防「两个库」 |
| | 全部：不动契约/事件词/schema v17；旋钮优先 env（§7.1 先例），C 的路径变更走 yaml ⇒ 提案流 | 任何一项未 spike 不得进生产 |

## 4. 方案

### 4.0 立即处置（零代码，制作人执行）——**现在做**

- 动作：① `sudo pmset -a disksleep 0`；② 更换 USB 线/端口（**直连主机、避开 hub**），检查供电与盘盒；③ 观察 24h。
- 收益：直接去掉 H2；对 H1 是降概率（减少空闲唤醒次数）而非根治。
- 成本：≈0；需管理员密码与一次物理操作。风险：盘不再休眠（功耗/发热，可忽略）。
- 回滚：`sudo pmset -a disksleep 10`；线材换回不推荐。
- 验收读数（24h）：`loop.lastStall.{at,seq}` 不新增；`daemon.log` 增量段 `[loop-lag] stall` 行＝0；
  系统 log 无 Ugreen 移除事件；04:30 ledger 备份 ≤1m30s；fence `lateMs=0`。
- 依赖：提案池 PLN-P1「待拍板」；哨班每班登记上述四项。

### 4.1 B：SQLite 写参数——把 checkpoint 移出主线程（**第一步代码改动，中**；⑤ 判别观测可先行）

- 内容：① 热连接 `PRAGMA wal_autocheckpoint=0`（env 旋钮，缺省值待 spike 定，不新增 yaml 键）；
  ② **新增 `wal_checkpoint(PASSIVE)` 面**：现有 `walCheckpoint()`＝TRUNCATE＋busy≠0 抛错、停机专用，**不可复用**；新面不等待读者、busy 不抛、`{busy,log,checkpointed}` 原样落日志。由**checkpoint worker** 在低峰拍发起（避开 `:55–:15` 整点批与 04:30 备份窗；排在备份 worker 退出结算后，沿用 events-chain-worker 模式）；
  ③ 连接模型＝**(ii) worker 专用连接**（§3(a) 例外条款；spike 第 0 项先测只读连接能否跑 PASSIVE）；主线程写连接自此**不跑任何 checkpoint**；
  ④ WAL 体积护栏：≥软阈值告警、≥硬阈值**回落自动 checkpoint**（主线程连接恢复缺省 1000 页；阈值待 spike 定，以 M7 p95<64MB 为起点）；
  ⑤ **先落一行判别观测**（appendMs≥1s 时附 WAL 前后大小：变小＝本次提交顺带跑了自动 checkpoint）——把 §11.1「分不开二者」分开，再决定 B 的权重。 <!-- revised: 必改1 -->
- 收益：去掉主线程上最重的同步段（回写＋fsync）；若三次 stall 多数落在 checkpoint，则直接消除该子类。
- 成本：store 一处 PRAGMA＋**新 PASSIVE 面**＋**checkpoint worker 宿主（连接护栏＋变异用例）**＋一个低峰调度＋护栏；**1–2 个实现单**（原稿「1 个」少计）。 <!-- revised: 必改1 -->
- 风险：WAL 无界（护栏兜底）；低峰拍仍可能撞 USB 掉线（**写本身被卡 B 管不了**，验收口径见下）；PASSIVE 在 worker 内被盘卡住 ⇒ 主线程不受影响，但 `terminate()` 打不断同步调用（backup-worker 头注同款如实），CKPT 锁期间不起新 checkpoint ⇒ 护栏兜底。
- 回滚：回退代码即可（见 (f)）。验收读数：主连接 `PRAGMA wal_autocheckpoint` 回读＝0（单测断言）；低峰 PASSIVE 行每日 ≥1 且 `checkpointed>0`；
  ⑤ 观测行 7 日内「WAL 变小」＝0；WAL p95 <64MB；`[account] … appendMs≥1000` 行 7 日＝0（无盘级停顿日）；备份 ≤1m30s。
  **如实口径**：7 日内若发生盘级停顿（系统 log Ugreen 事件；⑤ 行 appendMs≥1s 且 WAL **未**变小＝写本身被卡）⇒ B 不背书该次 stall，登记后转 C；原稿「`[loop-lag]` max<1000ms」只在无盘级停顿日成立。 <!-- revised: 必改1 -->
- 依赖：spike B 臂（第 0 项先行）；制作人裁定 §11.3「不改 wal_autocheckpoint」解除。

### 4.2 C：热路径迁内置盘（**根治，建议作为主方案排期**）

- 内容：台账＋WAL＋写者锁＋平台 JSONL＋公司 git 目录 → 系统 APFS；备份/镜像 GC/workspaces/Docker.raw 留外置。
- 收益：从机制上消除「主线程同步 SQLite 写 × 盘级停顿」一族（含 #712 SIGBUS 风险）；checkpoint 毫秒级，B 变为可选防御；
  判活方与被测方不再共享停顿源。
- 成本：yaml 路径变更（提案流）＋一次停机迁移窗（拷 687MB＋链校验）；内置盘可用 ≈50Gi，需 ≥20Gi 余量护栏。
- 风险：迁移窗内停机；内置盘空间增长（WAL/备份如误指）；遗漏某热路径仍在外置（spike 清单钉死）。
- 回滚：见 (f)——反向搬迁，**非**翻配置；spike 必须演练一次。
- 验收读数：`[boot-timing] ledger` ≤500ms；注入 45s/90s 外置盘停顿 ⇒ `lastStall` 不新增；guardian 0 重启一项须含**越线注入**（生产口径 N≥240s）才有区分力（45s/90s 本就不越杀线，不构成区分） <!-- revised: delta1 -->；
  备份 ≤1m30s；`SIGBUS`/`SQLITE_IOERR` 0。
- 依赖：制作人批 yaml 变更＋迁移窗口；`guardian.json` 不动（探针走 HTTP）。

### 4.3 A：心跳写移 worker（**长线、条件触发；不是独立解**）

- 内容：仅以 (a) 的「写者所有权整体移交 worker」形态成立——主线程零 SQLite 写。
- 收益：盘停顿期间主循环与 healthz 不被**写**冻结。
- 诚实边界：主线程仍有**同步读**与小文件读在同一外置盘 ⇒ A 单独达不到「lastStall 0」；C 之后 A 的边际收益很小。
- 成本：最大（32 写口＋`emitEvent` 链异步化＋崩溃注入点重定位＋围栏事务移位）。风险：异步化引入顺序/背压新类缺陷。
- 回滚：回退代码（无 schema 变化）。验收：主线程写调用计数＝0；worker 侧注入 30s ⇒ 50ms 采样漂移 ≤500ms、HEARTBEAT 数与基线逐拍一致。
- 依赖：制作人裁定 §11.3「台账写搬 worker＝另议」；建议**仅当 C 无法执行**才启动。

**建议顺序**：4.0（今日）→ 观察 24–72h → B-⑤（1 行观测，不改行为）→ B（中、可独立上线）→ C（排期根治）→ A（默认不做）。

### 4.4 不做什么

1. **不调 TTL**（含继续调大）：§7.4 明示「不要继续调大 TTL 掩盖」；TTL 只影响自停阈值，不改停顿本身，且拉长卡死接管时延。
2. **不关 WAL / 不改 `journal_mode`**：回滚日志模式写停顿更长，且 §8/§9/§10 的只读快照、备份、回看全依赖 WAL。
3. **不跳过/延迟 HEARTBEAT**：事件语义（零动作拍游标/拍序持久化）＋崩溃注入④＋哨兵事件索引依赖；改＝契约面漂移。
4. **不改 `synchronous`**：`FULL` 更慢；`OFF` 丢最近事务，违反证据断言。
5. **不开第二写连接**（心跳专用 worker 连接）：违反唯一写入者（纪律 4）。B 的 checkpoint 维护连接是**唯一例外**，以 §3(a) 例外条款的机制护栏为界。
6. **不动平台扫描**：已在 worker，非因（§11.3）；再优化＝修非因。
7. **不放宽 guardian**（探活超时/连败阈值/`stopGraceMs`）：掩盖而非修复；重启时的一致性由既有接管机制保证，不应靠延长容忍。
8. **不禁用/降级备份或镜像 GC**：备份是回滚保障；只允许改目的地与时机。
9. **不在 spike 前改生产 yaml/代码**；不借本单顺带改契约、事件词、schema 版本。
10. **不做 D「心跳轻量化」**（事故二 §四 第四路线，此处登记否决）<!-- revised: 建议4 -->：停顿签名是「单行 INSERT 的同步写被盘卡住」，卡住的是 I/O 完成而非字节数/SQL 负担 ⇒ 减小心跳写入（更少列/更短载荷/合并元数据）不改变被卡事实（§11.1 A/B：写前同步阻塞即复现同签名）。其可行变体各自已被否：跳过/延迟＝第 3 条；搬去非台账存储＝仍同盘且破坏事件语义/哨兵索引；只把 HEARTBEAT 搬 worker＝A 的子集且违反 (a)。B/C 生效后心跳写不再卡主线程，D 无剩余价值。

## 5. 隔离 spike（未 spike＝未过审）

### 5.1 目录（独立 workspace；不触生产公司目录与生产台账写者锁）

```
<spike-root>/io-stall-mitigation/        # 独立 git worktree（候选 commit）
  ledger-ext/     # 生产台账只读 backup-API 拷出（687MB/1.18M 行），放外置盘
  ledger-int/     # 同源副本，放内置盘
  platform/       # 平台树副本（≈2.7k 件）＋ LocalFile 平台根
  company/        # 公司目录副本（含 git）
  backups/        # 备份目的地（外置盘）
  evidence/       # healthz 采样、daemon.log、[loop-lag]/[boot-timing]、pmset、系统 log 摘录
```

- 源库只读拷出：沿用 `scripts/ops/measure-boot-chain.mjs --db <生产台账> --read-src` 口径（零写入、零写者锁）。
- 臂：**Ctrl**（现码＋外置盘，对照）／**B**（B＋外置盘）／**C**（现码＋内置盘）／**A**（A＋外置盘，可选）。
- 纪律：避开整点批与 04:30 窗（生产同宿主时）；盘级注入**只用备用 USB 盘/盘盒**，绝不拔生产盘。
- **spike 第 0 项（B 前置）**：只读连接（`readOnly:true`）能否执行 `PRAGMA wal_checkpoint(PASSIVE)`——能 ⇒ 由备份 worker 同款只读连接执行，§3(a) 例外条款作废；不能 ⇒ 按例外条款走；再测 `query_only=ON` 是否连 PASSIVE 一并拒，定护栏形态。实测结果无论向哪边都落 `evidence/`。 <!-- revised: 必改2 -->

### 5.2 故障注入

| 编号 | 方式 | 目的 |
|---|---|---|
| I1 写延迟 | **I1-append**：在 `appendEvent` 边界同步阻塞 N∈{5s,30s,90s,240s}（越线值按 spike 钉死的 guardian 配置取：生产口径须 N≥240s；仓内缺省口径 90s 越线、45s 压 45–60s 线；复用 `stall-attribution-ledger-append.test.ts` 夹具；A 臂改为 worker 侧 sleep） <!-- revised: delta1 -->／**I1-ckpt**（仅 B）：在 checkpoint worker 的 PASSIVE 调用前同步 sleep N（worker 侧）；Ctrl 无此边界，以 I3 争用下的 ⑤ 观测行作对照 <!-- revised: 必改2 --> | 量化主线程被写/checkpoint 冻结的程度；验证 guardian 阈值距离；B 证明「checkpoint 已移出主线程」 |
| I2 盘级掉线 | 备用 USB 盘承载 `ledger-ext`/`backups`，运行中拔线 10s 后回插；三轮：append 中／checkpoint 中／备份中。**降级预案**：Ctrl 复现依赖备用盘**真实掉线**——拔线后 Ctrl 臂 `lastStall` 不新增且无 `SQLITE_IOERR`/`RENEW_RETRY` 行（盘盒/缓存吞掉掉线）⇒ **本轮无结论**：不得以 B/C 臂「未 stall」宣称通过，改以 I1-ckpt＋I3 争用作替代信号，并在 spike 结果节如实登记「I2 未咬合」 <!-- revised: 建议6 --> | 验证 `SQLITE_IOERR` 走 §7.2 瞬时类重试→恢复或 fail-closed 停机；WAL 恢复；无损坏 |
| I3 同盘争用 | 备份窗内并发 `dd` 读写备用盘 | 复现备份耗时劣化，测 ≤1m30s 是否成立；兼作 Ctrl 的 checkpoint 子类对照 |
| I4 崩溃一致 | I1/I2 期间 5 个 kill 点 `kill -9` | 重启接管一致性 |
| I5 反向迁移 | C 臂跑一次「内置→外置」回滚演练 | 回滚可行性与耗时 |

### 5.3 指标与通过阈值

| 指标 | 读法 | 阈值 |
|---|---|---|
| M1 lastStall | healthz `loop.lastStall`（有卡顿告警时附）＋日志 `[loop-lag] stall lagMs=…` 行（单次漂移 >10s 即出行，`loop-lag.ts` 头注） | 按矩阵：被验臂目标注入 **0 新增**；Ctrl「须咬合」格须复现，否则本轮无结论 |
| M2 主线程漂移 | 生产同款 `loop-lag.ts` 50ms 采样器：healthz `loop.lagMs`（当前窗 max，逐窗取样取最大）＋ `[loop-lag]` 窗行；夹具先例 `test/v2/serve/stall-attribution-ledger-append.test.ts`（§11.1 A/B 同一采样器） <!-- revised: 建议5 --> | 按矩阵：目标注入 **≤500ms**（硬界，stall-bound §7.4）；「如实」格记录实测值 |
| M3 事件完整 | `count(events)` 前后差＝预期；`verifyEventsChain` 全量 ok；HEARTBEAT/空闲小时＝基线±0；seq 无洞 | 全部成立 |
| M4 重启一致 | I4 后：启动成功、token=prev+1、`takeOverRunningWorkRecords` 收口 running 行、`quick_check`=ok、锁文件 pid=新 pid | 5/5 |
| M5 备份 | 生产量级副本备份 3 次 | p100 **≤1m30s**；产物 `integrity_check`=ok |
| M6 围栏/guardian | healthz `fence.{lateMs,lastRenewedAt,ageMs,workerRenewCount,backstopReady,graceExhausted}`；`STALL/writer-fence-*`、`[fence-heartbeat] 续期滞后` 行；guardian `health-fail-restart` 行。**`lateMs/lastRenewedAt` 只取自主线程续期心跳**（`heartbeat.ts` L206–229；`fence-backstop.ts` L122–126 原样透传）——worker 代续期**不计入** lateMs，只进 `workerRenewCount` 与持久 `expiresAt` <!-- revised: 必改5 --> | 主线程不冻的臂/注入：`lateMs=0`、`workerRenewCount` 不增；主线程被冻（B/Ctrl 的 I1-append、I2）：`lateMs ≤ 注入值＋40s`、`graceExhausted=false`；全部臂 `expired`/自停 0（I2 瞬时类须有 `RENEW_RETRY;recovered` 审计）；guardian 重启（按 spike 钉死的 guardian 配置判读）：越线注入 N（生产口径 ≥240s／仓内缺省 90s）Ctrl 预期 ≥1（验证 (e) 计算式）、A 0；I2 下 C 0；未越线注入（生产口径 ≤90s；仓内缺省 45s 压线）全臂预期 0，不构成区分。**读法**：`lateMs` 仅在滞后 > TTL/2（60s）时更新（`heartbeat.ts` L207–209，初值 0）⇒ 冻结 <~60s 的臂读数恒 0、不具区分力；区分冻结以 M1/M2 为准，M6 另记 `ageMs` 峰值；冻结 ≥40s 的臂（I1-append）加「`workerRenewCount` ≥1」正向预期 <!-- revised: 必改5／delta1／delta5 --> |
| M7 B 专属 | ①主连接 `PRAGMA wal_autocheckpoint` 回读（单测）；②⑤ 观测行「WAL 变小」计数；③低峰 PASSIVE 行 `checkpointed`；WAL 体积 | ①＝0；②7 日＝0；③每日 ≥1；p95<64MB、max<硬阈值 <!-- revised: 必改1 --> |
| M8 C 专属 | `[boot-timing] ledger`；主线程剩余外置盘同步段清单 | ≤500ms；热路径清单为空 |

**臂×注入矩阵**（「须绿」＝该臂立单前提；「如实」＝不计红但读数必须落盘；「须咬合」＝Ctrl 不复现则本轮无结论）<!-- revised: 必改5／建议5 -->

| 注入 ＼ 臂 | Ctrl（现码＋外置） | B（B＋外置） | C（现码＋内置） | A（A＋外置，可选） |
|---|---|---|---|---|
| I1-append N | 须咬合：M1 新增、M2≈N；guardian 重启仅在越线 N（生产口径 ≥240s）下预期 <!-- revised: delta1 --> | 如实（B 不管写本身）；M6 lateMs≤N＋40s；越线 N 下 guardian 重启如实登记 | 如实（线程内 sleep 与盘无关）；M6 同左；guardian 同 B | **须绿**：M1 0、M2 ≤500ms、M6 lateMs=0、越线 N 下 guardian 0（生产口径须 N≥240s，否则 A 的 0 不构成区分） <!-- revised: delta4 --> |
| I1-ckpt N | 须咬合（替代）：I3 争用下 ⑤ 行 ≥1 | **须绿**：M1 0、M2 ≤500ms、M6 lateMs=0、⑤ 行＝0 | 不适用 | 不适用（默认不做；做则同 B） |
| I2 外置盘掉线 10s | 须咬合：M1 新增、`SQLITE_IOERR`/`RENEW_RETRY` 行 | 如实（写被卡） | **须绿**：M1 0、M2 ≤500ms、guardian 0 | 如实（主线程同步读同盘）；M2 写侧 0 |

- 判定：按矩阵，被验臂「须绿」格全绿（B 加 M7，C 加 M8，全部臂 M3–M5）才可立实现单；「如实」格必须落盘读数；任一「被修到能跑」不算过。
- 变异：去掉 B 的 PRAGMA ⇒ I1-ckpt 下 B 转红；去掉 B 的 worker 连接护栏 ⇒ 「该连接执行 INSERT」用例转红；去掉 A 的 worker／把 C 的库放回外置 ⇒ 对应「须绿」格转红。
- 产出：`evidence/` 落盘原始日志＋本文件追加「spike 结果」节（不改既有节）。
