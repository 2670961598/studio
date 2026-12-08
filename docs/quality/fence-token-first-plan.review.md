# 评审：`fence-token-first-plan.md`（PLN-P2）——独立核证

> 评审人：LEAD verifier（GLM-5.3，只读）。时间盒 25 分钟；抽样核验 18 项断言 + 安全性分析。
> 方法：逐条对照 `packages/store/src/fencing/*`、装配层、guardian/deploy 脚本与既有测试源码；file:line 均为本仓 HEAD。
> 结论档位：**有条件通过（必改项 5 条，见 §4）**。

## 1. 结论

设计核心成立：**token 为身份权威、TTL 只作接管门槛**是标准分布式租约模式（etcd/K8s Lease 同构），
且本仓的串行化前提真实——`claimWriterFence` 与自愈路径同在 `BEGIN IMMEDIATE` 内（`fence.ts:168` / `fence.ts:277`），
SQLite 写锁保证「自愈 vs 接管」任一交错恰一胜者，与稿 §2.1 C1 论证一致。稿的自我定位（探索稿、未 spike 未过审）
与证据纪律（§6/§7、变异口径、HEAD 对照）达标。但存在 **2 处事实错误、1 处无法核证的关键数字、1 个被低估的安全边界**
（C8/无心跳 CLI 写者），须修正后才能立实现单。

## 2. 抽样核验（18 项）

| # | 断言 | 结果 | 证据 |
|---|---|---|---|
| 1 | `assertFenceInTransaction` 身份全过后 `now > expiresAt` 抛 `writer-fence-expired` | ✅ | `fence.ts:255-260`（探针 :226、token :243、released :249） |
| 2 | `claimWriterFence`：`!expired && alive` → `writer-lease-held`；否则 token+1 | ✅ | `fence.ts:166-204`（判 :173-183、token+1 :184） |
| 3 | `renewWriterFence` 走同一 assert（op=renew）；`expiresAt = max(…, now+ttl)` | ✅ | `fence.ts:319`、`fence.ts:325` |
| 4 | `runFencedTransaction`：顶层 BEGIN IMMEDIATE→assert→fn→COMMIT；嵌套 SAVEPOINT | ✅ | `fence.ts:269-299`（:277/:279/:281；:288-298） |
| 5 | worker 代续期 BUSY→transient，注释「主线程卡在写事务内持写锁」 | ✅（措辞微瑕） | `renew-backstop.ts:319-325`；引文在 **:320 行内注释**，非「头注」 |
| 6 | 宽限 = 2×TTL；「实际可容忍 ≈ 宽限+TTL=360s」 | ✅ | `renew-backstop.ts:42-47` |
| 7 | 心跳周期 `max(25, floor(ttlMs/3))`；TTL 120s → 40s | ✅ | `heartbeat.ts:117-120` |
| 8 | `lateMs > TTL/2` 先于续期成败触发 `onLate`；裁决类失败 → stop+onError | ✅ | `heartbeat.ts:203-217`；`heartbeat.ts:179-201` |
| 9 | healthz `ok = advancing && chainOk`；fence 字段含 `lateMs` 且不进 ok | ✅ | `healthz.ts:212`；`healthz.ts:254-262`（lateMs :261） |
| 10 | TTL=120s（types.ts 注释口径，含「120s→约 80s」） | ✅ | `types.ts:20-27`（`DEFAULT_WRITER_LEASE_TTL_MS = 120_000`） |
| 11 | `busy_timeout = 5000` | ✅ | `driver.ts:37` |
| 12 | `wrapFencedLedger` 32 个写方法；`assertCurrent` 走 `runFencedTransaction` | ✅ | `ledger-guard.ts:34-67`（恰 32 项）；`ledger-guard.ts:103-110` |
| 13 | 平台写：`assertCurrent(op)` 先于铸 token；信封带 `fenceToken` | ✅ | `gated-platform.ts:249`、`gated-platform.ts:266` |
| 14 | 单测钉死「过期即拒」：renew/kvSet 抛 expired；回拨不倒退 | ✅ | `writer-fence.test.ts:131-172`（回拨 :152-156、拒 :158-167） |
| 15 | 既有兜底测试 `Atomics.wait` 为**事务外**阻塞 | ✅ | `writer-fence-renew-backstop.test.ts:48-50`＋ :167-170（assert 在阻塞后调用） |
| 16 | `writer-lease.ts` 600/600 零余量；头注「不跨主机/不得宣称台账单写」 | ✅ | `packages/store/src/writer-lease.ts`（600 行；:11-18）——注意实际路径在 `src/` 非 `src/fencing/` |
| 17 | `writer-fence\|writer-lease` 在 `packages/contract` 零命中 | ✅ | grep src＋cases.json = 0 |
| 18 | `FENCE_STALL_LINE` 正则含 `expired`；`writer-lease-held` 不判失败 | ✅ | `deploy-health.mjs:93`、`deploy-health.mjs:96-99`、:373 附近用法文 |
| — | ESCALATE 先例 `WRITER_FENCE;RENEW_RETRY;recovered;token=…;renewSeq=…` | ✅ | `fence-retry-audit.ts:56-61` |
| — | 装配：:191 openLedgerWriter、:208-214 onFenceError、:216-235 接线、:467/:576 renewIfDue | ✅ | `run.ts`（renewIfDue 实为 :467 与 :576） |
| — | `appendEvent` SAVEPOINT 原子段 | ✅ | `events.ts:111-167`（SAVEPOINT ≈:132） |

## 3. 事实错误与存疑（核验中发现）

- **E1（错）worker 巡检周期**：稿 §0.2/§1.3 称「worker 巡检 20s」；装配实况 `attachFenceRenewBackstop({ intervalMs: fenceHeartbeat.intervalMs })`
  （`run.ts:229-233`）→ 40s（TTL 120s）。时间线 t=57/t=77 应为 t=40/t=80。**BUSY 锁死结论不变**，但数字须改。
- **E2（无法核证＋与样例矛盾）guardian 杀线**：稿称「超时 30s、连续 5 次 → ≈200s」；仓内两份样例
  （`ops/launchd/guardian.example.json:27-36`、`ops/multicompany/guardian.example.json:28-37`）均为
  `timeoutMs=5000`、`failuresBeforeRestart=3`、`stopGraceMs=15000` → 杀线 ≈45–60s。生产 guardian.json 不在仓内。
  §1.5「围栏过期(80–120s) < guardian(200s) < 宽限(240s)」的次序是**配置依赖**的：按样例配置 guardian 先杀，
  「角色错位」论证不成立，须补生产配置证据或改写为区间表述。
- **E3（小错）CLI 写口数**：稿称 7 处；实为 6 文件 8 个 `openLedgerWriter` 调用点（`company.ts`×2、`jobs.ts`×2、
  postmortem/cutover/sandbox/gray 各 1）。**「认领后不起心跳」成立**（cli/ 下 `startWriterFenceHeartbeat` 0 命中）。
- **E4（措辞）**「renew-backstop.ts 头注」实为 :320 行内注释（见 §2 #5）。

## 4. 安全性分析（自愈续期：同事务重展 expiresAt、token 不变）

逐边界审：

| 边界 | 判定 | 依据 |
|---|---|---|
| 与 claim/接管竞态 | **安全** | 双方同持 `BEGIN IMMEDIATE`（`fence.ts:168`/`:277`）→ 串行化；W2 先夺则 W1 token 不符 → `stale`（:243-248 保留）；W1 先愈则 W2 `held`（:176-181）。I1/I2 不破 |
| 与并发 worker | **安全且须加断言** | worker 调同一 `renewWriterFence`（`renew-backstop.ts:304`）；同 token 同 leaseId 二次续期只推 `renewSeq`。**建议 spike 断言 renewSeq 严格单调**（C3 称幂等，目前 S9 无此断言） |
| 非 SQLite 写口 TOCTOU | **上界不变、实例窗可变宽** | `assertCurrent` 经 `runFencedTransaction`（`ledger-guard.ts:103-110`）→ 过期临界时自愈把「剩余窗」重拉满整 TTL。稿 C6「窗宽不变」应改「上界不变（TTL）、实例窗可变宽」 |
| 重启恢复 | **安全** | pid 死 → claim 允许接管（`fence.ts:175`），与 expiry 无关，语义不变 |
| `released` | 已覆盖（S4/I3，`fence.ts:249` 保留） | ✅ |
| 墙钟回拨 | 已覆盖（I4；写回沿用 `Math.max` 形状，`fence.ts:325`；测试 :152-156） | ✅ |
| 事务失败回滚 | 已覆盖（S5：保存点回滚含自愈，顶层 ROLLBACK 同理） | ✅ |
| 写锁探针顺序 | 已覆盖（S7；探针 :226 先于一切） | ✅ |
| **无心跳 CLI 写者（C8）** | **被低估，必改** | 见 §4.1 |

### 4.1 C8 是本方案唯一的实质安全回归

今日：CLI 写者（无心跳、无 guardian）停 >TTL → 首个围栏写口 `expired` 自停或被 daemon 接管，**排除期 ≤TTL(120s) 有界**。
改后：活而慢的 CLI 每次写都自愈续租 → `expiresAt` 常新 + pid 活 → daemon `claimWriterFence` 永远 `writer-lease-held`
（`fence.ts:176`），**排除期无界**。稿将其列为待裁#1（建议「接受」）不足以承载该回归：E3 说明这是 8 个真实调用点，
且 TOCTOU 实例窗变宽（上表）与其叠加即无界路径。**裁决/缓解必须在立实现单前落地**，不能以「方向更对」带过。

## 5. spike / 阈值充分性

- 场景矩阵（S1–S17）＋变异（M1–M7）＋HEAD 对照＋生产刻度一轮：**结构充分**，覆盖了 released/回拨/保存点/竞态/门禁措辞。
- 阈值可测性：误拒/漏拒=0、顺序 100%、J3 ≥200 次交错、变异 7/7——可执行；「告警 precision/recall 100%」偏严但可测。
- **缺口**：无 C8 场景（唯一实质回归零覆盖）；无「自愈与 worker 并发 renewSeq 单调」断言（§4 上表）。
  建议增 S18：无心跳 CLI 慢写者（写间隔 >TTL）＋第二 daemon 启动 → 计 `writer-lease-held` 次数与排除时长，
  作为制作人裁决 C8 的直接证据。

## 6. 必改项（5 条）

1. **E1**：改 worker 巡检 20s → 40s（引 `run.ts:229-233` 装配），§1.3 时间线 t=57/77 → t=40/80。
2. **E2**：guardian 数字改为「样例配置 45–60s／稿称 200s，生产 guardian.json 未入仓无法核证」；§1.5 三线次序
   改为配置依赖表述，或贴生产配置证据；「角色错位」论证相应加条件。
3. **C8 升级**：立实现单前必须落制作人裁决，且 spike 增 S18（§5）；建议实现侧二选一——CLI 写者起心跳，
   或自愈仅对已启心跳的 grant 开放（稿 §4.2 拒绝「策略悬崖」，但本项是**身份资格**不是健康判据，不与之冲突）。
4. **C6 措辞**：「窗宽不变」→「上界不变（TTL）、过期临界实例窗可变宽」；WF §6.4 改写时如实登记。
5. **E3/E4**：CLI 写口 7 → 6 文件 8 调用点；「头注」→「:320 行内注释」；`writer-lease.ts` 路径补全
   （`packages/store/src/writer-lease.ts`）。

## 7. 未核到 / 无法核

- 生产 `guardian.json`（仓外）——E2 的 30s/5 次/200s 无从核证。
- 前沿对比（§3）：稿已自声明「未联网核实，不作验证依据」，本评审同样未核，不作为过审依据。
- `docs/quality/writer-fencing.md` 各行号（:60-69/:86/:193-206/:696-705）：抽验存在性与 §7.1 续期口径一致（:31-32），
  未逐行比对。
- 事故时间线（stall 27,177ms / lateMs=64,826）取自 sentinel 事故日志，未复核原始台账。

## 8. 总评

**有条件通过**：语义重构方向正确、串行化论证经源码证实、证据与变异纪律完备；但 E1/E2 事实错误须改正，
C8 须从「待裁」升为「必改」（含 spike S18），C6 措辞须收窄。五项修正落稿后可进 spike；spike S9–S18 全绿
（含本评审新增断言）方可立实现单。
