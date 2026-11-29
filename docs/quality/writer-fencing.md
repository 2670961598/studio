# 跨进程写者 Fencing 与安全接管（task-163 / ARCH-01；Kimi 总审 P0-07）

> 状态：**最小可验收切片**（制作人已批；范围 = 框架 + `studio-dev`）。
> 边界：不改契约冻结面（`packages/contract` 零变更、不新增事件词表）、不改 SQLite schema 版本
> （`LATEST_VERSION = 17` 不变，复用 `daemon_kv` 持久化单调代次）、不改生产 yaml 配置、不启用多写者。
> 前置依据：`docs/80-技术细节-StudioNext运行时与公共接口.md` §6.2 `TS-PORT-AUTH-04` / §8.5 / §8.6、
> `docs/v2/05-技术抽象-总规范与框架总装.md` §三、
> `docs/quality/reviews/2026-11-28/00-overall-review.md` §2.1 P0-07、
> `docs/sentinel-logs/全面Review拆分-2026-11-28.md` §2.3 ARCH-01。

## 1. 模型与持久化（FenceToken + TTL）

在既有同机锁文件 `<db>.writer.lock`（`packages/store/src/writer-lease.ts`，O_EXCL 0600 排他创建）之上，
新增跨进程持久化写者围栏模块（`packages/store/src/fencing/{types,fence,ledger-guard}.ts`）：

- **双面持久化**：
  1. **SQLite 权威态**：`daemon_kv` 保留键 `__writer_fence__`（`WRITER_FENCE_KV_KEY`），JSON 形态
     `PersistedWriterFence = { token, leaseId, owner, pid, acquiredAt, renewedAt, ttlMs, expiresAt, renewSeq, released }`。
     外部经 `ledger.kvSet('__writer_fence__', ...)` 直写一律 `CONFIG_INVALID/writer-fence-reserved-key` 拒收。
  2. **OS 锁文件镜像**：`<db>.writer.lock` 在 `openLedgerWriter`（及显式启用 TTL 的 `acquireWriterLease`）下
     同步携带 `{ pid, owner, at, leaseId, ttlMs, expiresAt, fenceToken }`；传统两参 `acquireWriterLease(db, owner)`
     维持 `{ pid, owner, at }` 向后兼容。
- **单调递增代次（`FenceToken`）**：每次新写者取锁或接管（首次打开 / 优雅重开 / 崩溃接管 / TTL 过期接管），
  在 SQLite `BEGIN IMMEDIATE` 事务内严格按 `token = prev.token + 1` 递增；优雅关闭仅置 `released = true`，
  **永不回退或归零 `token`**。
- **TTL 续期与墙钟防回拨（docs/80 §8.6）**：
  - 默认 `ttlMs = 120_000`（task-178 由 30_000 上调，依据 §7.1；`OpenLedgerWriterOptions.ttlMs` 可覆盖，
    `daemon serve` 另支持 env `STUDIO_WRITER_LEASE_TTL_MS`）；`daemon serve` 在取得围栏后
    立即启动后台续期心跳 `startWriterFenceHeartbeat`（`packages/store/src/fencing/heartbeat.ts`，周期
    `max(25, floor(ttlMs / 3))`，默认 120s TTL 下每 40s 续期一次），并在拍前与拍间兜底复核。
  - 续期在 `BEGIN IMMEDIATE` 内校验 `token`/`leaseId`/`!released`/`now <= expiresAt`；成功后更新
    `expiresAt = Math.max(current.expiresAt, now + ttlMs)`（墙钟回拨不使到期时间倒退）与 `renewSeq + 1`，
    并原子刷新 `<db>.writer.lock`（临时文件 fsync + 复核原文未变 + `rename`）。
  - **与 `docs/80 §6.2 TS-PORT-AUTH-04` 的差异注记**：本切片采用「每次 acquire/takeover 递增 `token`（写者代次）+
    每次 renew 递增 `renewSeq`」而非每次 renew 更换 `token`，避免背景心跳续期误杀本进程在途异步平台/git 写请求；
    旧代次与过期租约的续期与写入仍严格 fail-closed。

## 2. 取得、续期与安全接管流程

1. **启动期时序保护（task-174 P0；2026-11-29 部署事故修复）**：
   - **非台账慢初始化前移**：`runServe` 在调用 `openLedgerWriter` 之前先完成公司目录/资产插件装载（`loadCompanyAtBoot`）、
     Taiga 启动探针与外部锚章程读取；上述步骤耗时无论多长均不消耗 fence TTL，任一步失败即 fail-closed 拒启且零持锁。
   - **开库阶段锁保护**：`openLedgerWriter` 在 `openLedger`（大库迁移与 `events_chain` 全量校验）期间先以存活 `pid`
     排他持锁（不提前写入可过期 `expiresAt`），待开库完成并在 `BEGIN IMMEDIATE` 内认领 `FenceToken` 后再以完成时刻起算
     `expiresAt` 并原子刷新锁文件（刷新失败即回滚释放并 `STALL/writer-lease-contended` 拒启）。
   - **立即启动续期心跳**：`openLedgerWriter` 返回后立即启动 `startWriterFenceHeartbeat`，在 `api.start`、源启动及后续
     每个异步 `await`（含长拍）期间按 `TTL/3` 持续续期；续期**裁决类**失败（`STALL/writer-fence-*` 等分类错）立即停表并置
     `stopReason='error'` fail-closed 停机退出；**瞬时类**失败（未分类异常：SQLite BUSY/IO 等）先短退避重试 1 次，仍失败才
     fail-closed（§7.2）；绝不无 fence 写入。启动期竞态由上述时序修复根治（task-174，非调大 TTL 掩盖）；
     运行期事件循环停顿的容忍度另见 §7.1。
      **如实登记（task-175）**：`onError` 置 `stopped` 是**协作式**——不打断 `api.start → post-fence →
      `sources.startAll` → boot 孤儿扫描这段启动推进，到主循环 `while (!stopped)` 才生效（走 error 停机）；期间台账
      写入由写口围栏逐笔拒（`STALL/writer-fence-*`），不会带失权代次落盘，故不另加代码打断（停机时延 ≤ 该段启动耗时）。
2. **正常启动 / 拒绝第二写者**：
   - 调用 `openLedgerWriter(dbPath, owner?, opts?)` → 排他创建 `<db>.writer.lock`。
   - 若锁已存在且持有者 `isPidAlive(pid) && (expiresAt === undefined || now <= expiresAt)` → 立即抛
     `STALL/writer-lease-held`（不覆盖、不等待）。
   - 打开 SQLite 后在 `BEGIN IMMEDIATE` 内再次校验 `daemon_kv['__writer_fence__']`：若仍有未释放、未过期且进程存活的
     持有者 → 关闭库、释放锁并抛 `STALL/writer-lease-held`（双保险）。
2. **崩溃 / TTL 过期接管顺序**：
   - 满足「`!isPidAlive(prev.pid)`（进程已死）」或「`now > prev.expiresAt`（TTL 过期，含进程卡死/GC 停顿/分区）」之一
     → 复核锁文件内容未换手后清理一次旧锁 → 新写者赢得 O_EXCL → 在 SQLite `BEGIN IMMEDIATE` 事务内认领 `token + 1`
     并提交 → 刷新锁文件。
   - **隔离旧写者**：`daemon_kv` 代次推进后，旧写者的续期、SQLite 事务写、平台网关写、公司 git 写全部立刻被拒；
     旧写者随后调用 `close()` 时仅在记录仍属自身 `(token, leaseId)` 才置 `released=true`/删锁，不误伤新写者。
   - **在途对账与幂等收敛**：`runServe` 启动先执行幂等 `takeOverRunningWorkRecords`（仅收口 `status='running'` 行），
     再恢复派发与挂单队列；同单 `company-commit` 按 `(orderId, digest)` 幂等返回 `replayed`，无重复副作用。
3. **运行期失权停机**：`runServe` 主循环或拍间等待触发 `ledger.writerFence.renew()` 失败时，立即置 `stopReason='error'`
   退出循环并走停机收口，不继续向任何事实源写入。

## 3. 各事实源写口校验点清单

| 事实源 / 写口 | 实现位置 | 校验时机与机制 | 目标端防线 |
|---|---|---|---|
| **SQLite 台账全写口**（DOM-03 / 投影） | `packages/store/src/fencing/ledger-guard.ts`、`fence.ts` | `openLedgerWriter` 返回 `FencedLedger`，将 `LEDGER_WRITE_METHODS`（32 个写方法）与 `runFencedTransaction` 收口至事务内 `assertFenceInTransaction`：顶层 `BEGIN IMMEDIATE` / 嵌套 `SAVEPOINT` + `UPDATE daemon_kv SET value=value WHERE key='__writer_fence__'` 强制写锁升级探针，阻断 `BEGIN DEFERRED` 后换代覆盖 | `daemon_kv['__writer_fence__']` 单调 `token` + `leaseId` + `expiresAt` |
| **平台网关写口**（DOM-02） | `apps/daemon/src/engine/tools/gated-platform.ts`、`engine/fencing/platform-fence.ts`、`assembly/platform/wire.ts` | 全部 9 个写方法（`GATED_WRITE_METHODS`）在授权与铸 token 之前调用 `fence.assertCurrent(op)`，且在 `@action` 信封中附带 `fenceToken`；底层写抛非确定性异常时触发 `onReceiptUnknown` 留痕 | LocalFile 平台根 `.meta/writer-fence.json` 单调高水位（旧代次即使绕过 SQLite 检查亦被拒 `EXTERNAL_REJECT/gw-fence-stale`） |
| **公司 git 挂单 commit**（DOM-01） | `apps/daemon/src/engine/company-commit/{index,order,types}.ts`、`engine/company-write/runtime.ts`、`engine/fencing/git-fence.ts` | ① 写前 `assertCurrent` + `git log` 最高 `StudioNext-Fence-Token` 校验；② 暂存后、`git commit` 前二次 `assertCurrent`（失权即回滚工作树、零 commit）；③ `StudioNext-Fence-Token` 写入 commit trailer | `git log` 中已有 `StudioNext-Fence-Token` 最高水位 |
| **公司报表挂单 commit**（DOM-01 `reports/`） | `apps/daemon/src/assembly/serve/reports-commit.ts`、`assembly/serve/run.ts` | 暂存前校验 `assertCurrent` + `git log` 最高代次；`git commit` 前二次校验（失权即 `unstage`）；提交 message 附 `StudioNext-Fence-Token` trailer | `git log` 中已有 `StudioNext-Fence-Token` 最高水位 |

## 4. 失败语义与回执未知处理

| 场景 | 分类码（`category/subcause`） | 副作用与处置 |
|---|---|---|
| 第二写者启动时原写者存活且未过期 | `STALL/writer-lease-held` | 零写入、不覆盖持锁文件；拒绝并发启动 |
| 旧代次写入或续期（含 `BEGIN` 后外部换代） | `STALL/writer-fence-stale` | 事务回滚 / 底层平台与 git 零调用；fail-closed |
| 租约 TTL 过期后写入或续期 | `STALL/writer-fence-expired` | 事务回滚 / 底层零调用；等待新写者接管或重取租约 |
| 已关闭/释放句柄再写 | `STALL/writer-fence-released` | 零写入；fail-closed |
| 锁文件或 `daemon_kv` 围栏记录损坏 | `STALL/writer-lease-unreadable` / `STALL/writer-fence-corrupt` | 不自动删改，fail-closed 人工处置 |
| **续期遇瞬时类异常**（未分类：`BEGIN IMMEDIATE` BUSY、外部盘 IO 抖动、未知异常） | 原异常透传（无 `category`） | 记录日志并 `onRetry(scheduled)`，退避 500ms 后重试 **1 次**（退避窗内写口仍由事务内围栏校验保护）；成功 → 恢复续期 + `onRetry(recovered)` + `ESCALATE` 审计；再失败 → `onError` fail-closed 停机（task-178，§7.2） |
| 外部直写保留键 `__writer_fence__` | `CONFIG_INVALID/writer-fence-reserved-key` | 零写入 |
| 目标端高水位拒绝旧代次（平台根 / 公司仓） | `EXTERNAL_REJECT/gw-fence-stale` / `EXTERNAL_REJECT/company-commit/fence-stale` | 零写入，工作树回滚零残留 |
| **公司 git commit 回执未知**（HEAD 已推进但响应/回读丢失） | `EXTERNAL_REJECT/company-commit/receipt-unknown` | **严禁回滚或重写已成立历史**；落 `ESCALATE` 事件（`COMPANY_COMMIT;RECEIPT_UNKNOWN;...`），新写者同单重放命中 `orderId+digest` 返回 `replayed`（零重复 commit） |
| **平台网关写回执未知**（调用抛超时/IO 等非确定性异常） | 透传底层异常 + 审计留痕 | **不伪造成功、不盲目重放**；记录 `[fence]` 日志并落 `ESCALATE` 事件（`RECEIPT_UNKNOWN;platform;op=...;ticket=...;fence=...`），交由后续对账收敛 |

## 5. PRB-14 当前 commit 取证要求

按 `docs/v2/17 §五` 与 `docs/probe/pb-5/report.md` 附录 B 纪律，不得用历史快照代证当前 commit；在目标发布/合入 commit 上须实跑并留存以下真实多进程与跨源围栏测试通过证据：

1. `vitest run --config vitest.v2.config.ts packages/store/test/v2/writer-lease.test.ts`（真实双子进程持锁拒启与释放接管）；
2. `vitest run --config vitest.v2.config.ts packages/store/test/v2/writer-fence.test.ts`（单调 `FenceToken`、TTL 续期/过期、`BEGIN` 后换代事务内拒写、真实双子进程 + `SIGKILL` 崩溃安全接管）；
3. `vitest run --config vitest.v2.config.ts packages/store/test/v2/writer-lease-cli.test.ts`（CLI 写面 `jobs catchup`/`ledger rebuild`/`ledger drill`/`gray`/`cutover`/`sandbox`/`postmortem`/`company create` 全拒第二写者）；
4. `vitest run --config vitest.v2.config.ts apps/daemon/test/v2/serve/writer-fencing.test.ts`（双 daemon 模拟实例共享 SQLite + LocalFile 平台 + 公司 git 仓：第二写者拒启、stale writer 三源全拒、目标端高水位拒旧代次、回执未知审计与幂等重放）；
5. `vitest run --config vitest.v2.config.ts apps/daemon/test/v2/serve/writer-fence-boot.test.ts`（启动期 pre-fence/post-fence 慢初始化 >2×TTL 不自杀、启动期外部接管与双实例拒启仍 fail-closed）；
6. **部署前慢启动模拟与部署后存活门禁（task-174 P0）**：
   - 部署前执行 `node scripts/ops/verify-writer-fence-slow-boot.mjs --json`（`ok=true` 且 exit 0）；
   - 部署后经 `deploy.mjs`（默认 `--health-soak-ms 90000`）或 `deploy-health.mjs --wait --soak-ms 90000` 核验同一新 pid 连续 health ok ≥90s（≥2 个完整续期周期）方可宣告成功。
     task-178 注：默认 TTL 120s 下续期周期 40s，第 1/2 次续期落点 40s/80s 均在 90s 窗内；若要覆盖**完整** TTL 窗口须
     `--health-soak-ms ≥240000`——缺省值上调与 runbook 归 task-177，本单不改部署门禁缺省。

> **主表纪律**：`docs/v2/12 §5.3` PRB-14 唯一主表行与 `docs/quality/governance/implementation-registry.json` 的状态升级，
> 须在代码合入并取得当前 commit 原始日志后由探针收口方同步登记，本设计文档不代行主表改判。

## 6. 回退与已知限制

- **回退**：本切片**未新增数据库 migration**（`LATEST_VERSION` 仍为 17），仅在 `daemon_kv` 增写保留键 `__writer_fence__`、
  在 `.meta/writer-fence.json` 写高水位文件与 git trailer 附加 `StudioNext-Fence-Token`；回退到旧版本二进制时 SQLite schema
  与既有公司仓历史均完全可读兼容（旧版忽略额外 trailer 与保留 kv 键）。
- **已登记限制（诚实边界）**：
  1. **同机单库前提**：OS 锁与 SQLite 围栏适用于单机本地文件系统；不支持跨主机 NFS/多主并发写入（生产继续保持单写拓扑）。
  2. **远程平台（Taiga / YouTrack）**：外部服务本身不原生校验 `FenceToken`，依赖 daemon 侧写前 `assertCurrent`（查权威 SQLite 代次）与回执未知审计；仅 LocalFile 平台额外具备 `.meta/writer-fence.json` 目标端高水位校验。
  3. **未纳入 `openLedgerWriter` 的直开点**：只读 CLI 命令（`jobs list`、`gray` 缺省查窗、`candidates`、`acceptance`、`ledger dump`）与只读面板/门户视图（`packages/panel`、`assembly/portal`）继续走读路径；经 `ledger.db` 直开的子面（`hist.ts`、`derivation-ledger.ts` 及 `assembly/records/assemble.ts`、`harvest/records.ts`、`ops/assemble.ts`、`serve/capability-face.ts`、`serve/derivation.ts`、`serve/root-grant-absence-state.ts`、`engine/derivation/persistent-gateway.ts` 等 7 处）**尚未内嵌围栏校验**：活 pid 期间由外层 `openLedgerWriter` 生命周期保护；但本切片引入 TTL 过期接管后，旧 daemon 停顿 ≥ TTL 且新写者接管时，这些直开面可能仍落盘（只追加表；旧 daemon 在下拍续期失败时 fail-closed 停机封口，窗口≤一拍）。**已登记为跟进修复**（改走 `ledger.runFencedTransaction`），不阻断本切片。
  4. **单线程异步交错窗口**：`company-commit` 虽在写前与 `git commit` 前做二次校验，若 OS 在 `git commit` 子进程 `execFile` 发起后、写 `.git/HEAD` 前恰好挂起超过 TTL，极端时序下仍依赖 `company-commit/receipt-unknown` + `orderId` 幂等对账兜底。
  5. **停机超时只覆盖 drain 阶段**（task-178，§7.3）：`STUDIO_SHUTDOWN_TIMEOUT_MS` 包裹的是 `stop()`（停心跳→停唤起源→
     在途 drain→关台账）；若 `engine.tick()` 自身或拍内 `await` 挂死，信号只置 `stopped=true`、主循环不会进入停机收口——
     该形态仍靠 guardian `stopGraceMs` SIGKILL 与事件循环延迟观测（`loop.lagMs`）兜底，不在本单范围。

## 7. 运行期稳定性（task-178：TTL 120s / 续期重试 / 停机超时）

现场证据（workbench 常驻 daemon，task-178 任务书）：同一代次内日志 19 次 `STALL/writer-fence-expired`（`op=renew`，
token 20/21/22…各命自杀一次后被 guardian 拉起），同期 loop-lag 尖峰 59.7s / 20.4s / 14.2s；另有停机 drain 挂起
（无超时，只能靠外部 SIGKILL）。根因：事件循环被**同步**阻塞（外部盘 I/O、阻塞作业）→ 心跳 `setInterval` 回调无法运行
→ 恢复时 `now > expiresAt` → 续期命中 expired 裁决 fail-closed 自杀。TTL 30s（周期 10s）只能容忍约 20s 停顿；
这与 task-174 的**启动期**竞态不同类（后者已由时序修复根治，本节不替代、不回退该修复）。

### 7.1 默认 TTL 120s 与 env 覆盖

- `DEFAULT_WRITER_LEASE_TTL_MS = 120_000`（`packages/store/src/fencing/types.ts`）；心跳周期 `floor(TTL/3) = 40s`；
  最坏情况下可容忍的事件循环停顿 ≈ `TTL − 周期` = **80s**（停顿恰在续期到期前开始；现场最大尖峰 59.7s 在其内）。
  过期仍 fail-closed，裁决语义不变。
- 生效值优先级：`RunServeOpts.writerLeaseTtlMs`（测试/慢启动验证注入，沿用「正整数毫秒」校验）＞ env
  `STUDIO_WRITER_LEASE_TTL_MS` ＞ 缺省 120_000。env 须为**纯数字整数毫秒且在 30_000..600_000 内**（空串、小数、
  带空白、越界一律 `CONFIG_INVALID/writer-lease-ttl-env-invalid` **拒启**，fail-closed 不静默回落）；env 未设 = 120s。
- `daemon.yaml` schema 不变（不新增配置键）；解析单点 `apps/daemon/src/assembly/serve/lifecycle/limits.ts`，
  在取围栏**之前**解析（拒启时零持锁）；启动日志一行
  `[serve] 生命周期限值：写者围栏 TTL=…ms（来源=…；续期周期=…ms）｜停机总超时=…ms（来源=…；超时强退 exit=3）`。
  `RunServeOpts.shutdownTimeoutMs` 须为正整数毫秒，否则 `CONFIG_INVALID/shutdown-timeout-invalid`。
- 调大 TTL 的代价：写者进程**卡死但未退出**（GC 停顿/分区）时，新写者最长需等 TTL 才能按过期接管（进程已死的崩溃接管
  不受影响，`!isPidAlive` 即接管）。120s 是「容忍现场级停顿」与「卡死接管时延」的折中；上限 600s 防止无限放大。
- 并发安全不依赖 TTL 大小：任何写入都在事务内校验 token/leaseId/expiresAt，旧代次即使未过期也会被拒（`writer-fence-stale`）。

### 7.2 续期重试（仅瞬时类；裁决类不重试）

`startWriterFenceHeartbeat`（`packages/store/src/fencing/heartbeat.ts`）对一次续期失败分类：

| 失败类 | 判据 | 处置 |
|---|---|---|
| **裁决类** | 带 `category` 的分类错：`STALL/writer-fence-{stale,expired,released,missing,corrupt}`、`CONFIG_INVALID/*` | 对持久围栏状态的**确定性判定**，重试不可能改变结果 → 立即停表 + `onError`（与 task-174 行为一致：不多等 500ms、不带死 fence 跑拍） |
| **瞬时类** | 未分类异常：`BEGIN IMMEDIATE` BUSY（`busy_timeout=5000` 后仍锁冲突）、`SQLITE_IOERR`、外部盘瞬时不可用、未知异常 | `onRetry({kind:'scheduled', err, retryInMs})` → `setTimeout(retryDelayMs=500, unref)` 到点重试 **1 次**（不阻塞事件循环） |

- 重试成功 → 恢复正常周期 + `onRetry({kind:'recovered', grant})`：后台 `setInterval` 相位不变（下一次后台续期
  **不晚于原定时刻**），主循环兜底 `renewIfDue` 的间隔以重试成功时刻起算——正常周期不被退避拖慢；
  再失败 → 停表 + `onError`（终态 fail-closed，`stopReason='error'`）。`onError` 在整个失败事件中**至多触发一次**。
- `onRetry` 是观测回调：先排定重试再回调，回调抛错只留一行日志（`[fence-heartbeat] 续期重试观测回调异常…`），
  不影响已排定的重试、不改续期结果；`stop()` 同时清理未决重试定时器。
- 退避窗内的显式 `renewNow()` / `renewIfDue()`（主循环拍前/拍间兜底）**不抢先**重试：返回 `false`、不置终态失败，
  由定时器到点执行唯一重试——保证「先短退避」语义确定（否则 50ms 拍间轮询会在退避前耗掉重试）。
- 安全性：退避窗内写口仍由 `runFencedTransaction` 事务内 `assertFenceInTransaction` 保护；租约若恰在窗内过期，
  写入被拒 `STALL/writer-fence-expired`，**绝不无 fence 写入**。500ms ≪ 80s 剩余租约，不改变接管时延。
- 留痕（`apps/daemon/src/assembly/serve/lifecycle/fence-retry-audit.ts`）：`scheduled` 时打
  `[serve] 写者围栏续期失败（瞬时类；500ms 后重试一次…）`；`recovered` 时打 `[serve] 写者围栏续期重试成功…` 并落一条
  既有事件词的 `ESCALATE` 审计（`WRITER_FENCE;RENEW_RETRY;recovered;token=…;renewSeq=…;cause=…`，落账失败只留日志
  不二次抛错）；终态失败沿用既有 `onError` 停机路径（`[serve] 停机（error：…）`）。

### 7.3 停机总超时强退

- `runServe` 的 `stop()`（停心跳 → `api.close` → `sources.stopAll` → `modelsHotSwap.close` → `engine.dispose`（在途 drain：
  逐个 `adapter.kill`）→ `ledger.close`）整体包裹一个总超时，缺省 **15s**；生效值优先级 `RunServeOpts.shutdownTimeoutMs`
  ＞ env `STUDIO_SHUTDOWN_TIMEOUT_MS`（整数毫秒 5_000..120_000，非法/越界 `CONFIG_INVALID/shutdown-timeout-env-invalid` 拒启）。
  实现：`apps/daemon/src/assembly/serve/lifecycle/shutdown-deadline.ts`（`withShutdownDeadline`，强退实现可注入）。
- 超时：打 `[serve] 停机超时（预算=…ms，实耗=…ms）…强制退出` 后 `process.exit(3)`（`SHUTDOWN_TIMEOUT_EXIT_CODE`）；
  **不走**「已优雅关闭」/ 控制面停机回执 `ok=true` 路径（不得伪造优雅收口）。覆盖信号 / 控制面 stop-request / tick 出错 /
  `api.start` 失败 / post-fence 失败 / 受权重启编排器的全部 `stop()` 调用点（编排器经 `bindRuntime` 拿到同一包裹）。
- 强退后的状态等价于 guardian `stop-grace-timeout` SIGKILL：台账未显式关闭（WAL 崩溃安全）、锁文件与 `daemon_kv` 围栏残留
  （新写者按 `!isPidAlive(pid)` 崩溃接管，token+1）、在途 `work_records` 留 `running`（重启 `takeOverRunningWorkRecords` 收口，R-B）。
- 正常路径不变：`stop()` 在期限内返回 → 既有「停机 → 已优雅关闭 → 回执」逐字不变；超时定时器随即清除。
- **与 guardian 的关系**：guardian `restart.stopGraceMs` 缺省同为 15s，但自 **TERM 发出**起算；本超时自 **drain 开始**起算
  （晚于 TERM 一段「当前拍收口」时间）——guardian 托管下通常 guardian 先 SIGKILL。要让进程内超时先生效（留下
  `[serve] 停机超时` 日志与确定性退出码），须把外部 `guardian.json` 的 `restart.stopGraceMs` 调到 > 15s（如 30s）；
  guardian.json 为外部运维文件，不在本单改动范围（见 task-177）。

### 7.4 外部盘 I/O 与阻塞作业注意事项

- 心跳/续期/台账写入都在**同一个事件循环**上同步执行：任何同步阻塞（大文件 `readFileSync`、`execSync`、同步 git、
  外部盘休眠唤醒/USB 抖动导致的慢系统调用、大 JSON/链全量校验）都会同时冻结心跳与主循环。TTL 120s 是**容忍**不是**许可**——
  `loop.lagMs`（healthz）与 `[loop-lag] lagMs=…` 行（>1000ms 每分钟一行）仍是需要归因的告警面。
- 新增阻塞作业应移入子进程 / worker，或拆成拍间可让出的异步片段；单次同步工作预算应远小于 `TTL − 周期`（80s），
  并以 loop-lag 观测验证。
- 台账在外部盘上时：`busy_timeout=5000` 意味着写锁争用会让续期**同步阻塞最多 5s**（计入 loop-lag）；续期遇 BUSY/IO 现走
  §7.2 重试，而非直接 fail-closed。
- 排障口径：`STALL/writer-fence-expired`（`op=renew`）出现 ⇒ 先看同期 `[loop-lag]` 尖峰归因同步阻塞，再看盘；
  不要继续调大 TTL 掩盖。

### 7.5 变异与测试口径（task-178）

- store：`packages/store/test/v2/fencing/writer-fence-heartbeat-retry.test.ts`（`test/v2/` 平面已满 25 件，归 `fencing/` 子域）（一次失败后成功 / 连续失败 fail-closed / 裁决类立即
  fail-closed / 退避窗不抢先 / 健康周期零额外定时器且不多延迟 / stop 清理 / `onRetry` 抛错隔离 / 非法 retryDelayMs；
  真实 SQLite：另一连接持 `BEGIN IMMEDIATE` 写锁 → BUSY 排定重试、锁释放后 `renewSeq+1`，锁不释放则终态 fail-closed；
  缺省 `openLedgerWriter` 无参 `ttlMs=120_000`、周期 40_000）。
- daemon：`apps/daemon/test/v2/serve/lifecycle-limits.test.ts`（TTL 默认/opts/env/越界/非法/空串、停机超时 env 范围与
  opts 正整数、`runServe` 越界 env 拒启且零持锁不建库、env 合法值进启动日志与持久围栏、正常停机不触发强退）、
  `apps/daemon/test/v2/serve/shutdown-deadline.test.ts`（包装器单测：透传/超时/不重复强退/缺省 `process.exit(3)` +
  `runServe` 模拟 `stop` 不返回 → 超时强退 exit=3、reject、不走优雅收口日志与回执）。
- 变异必须转红（均已验证后复原）：去掉重试（任何失败直接 fail-closed）→ store 9 例红（含真实 BUSY 用例）；去掉分类判定
  （裁决类也重试）→ 「裁决类不重试」红；去掉停机超时 → 「模拟 stop 不返回」挂起超时红；去掉 env 范围校验 →
  「越界拒启」等 4 例红。
- 实现落位（run.ts 守 600 行尺寸阈：594 → 562 行）：liveness 探针链摘要读取器逐字外移至
  `apps/daemon/src/assembly/serve/liveness/chain-snapshot.ts`（外移时零行为漂移；task-175 起该读取器承担后台
  全量校验状态机，见 §8）；`serve/` 平面已满 25 件，新件归子目录
  `serve/lifecycle/`（`limits.ts` / `shutdown-deadline.ts` / `fence-retry-audit.ts`）。

- **跟进（不阻断）**：上述 7 处直开面围栏化、`assertCurrent` 崩溃式接管测试加固、`writer-lease.ts` 陈旧头注更正、`reports-commit` 回执未知 ESCALATE 落盘——见任务板 task-170。

## 8. 健康检查全量链校验移出事件循环（task-175）

现场证据：117 万行台账 `verifyEventsChain` 同步全量实测 **40.7s**。旧实现把它压在 `/healthz` 处理链上（检查点
缺失/失效即触发），而围栏心跳（周期 TTL/3=40s）同在事件循环、无法续期——**探测本身即可触发 daemon 失权自杀**
（§7.1 把 TTL 调到 120s 后不再自杀，但 guardian 5s 探活超时必判失败 → 连续 3 次重启）。依据：docs/17-§2、docs/90-§三。

### 8.1 方案：后台单飞分批 ＋ 预算 ＋ 退避

- **分批让出**（store `verifyEventsChainAsync`，`packages/store/src/events-chain.ts`）：判据单源——前向链校验
  `verifyChainRows` / 覆盖反向核对 `assertEventsCovered` 与同步版同函数，async ≡ sync；每批 `CHAIN_VERIFY_BATCH_ROWS=1000`
  行，批间 `await` 让出事件循环（`setImmediate`），每批一次 `.all()`、不跨 await 持游标；开始时同步锁定行数与链尾
  seq（校验期间新追加的链行归下一次 delta）。单批停顿 ≈25–100ms（随盘速）；本机 6000 行实测：同步 749ms →
  异步最大停顿 < 同步的 1/3，心跳续期照常。覆盖反向核对步长=批×4；**诚实边界**：`UNIQUE(event_id)` 完好时逐区间
  反向核对不可达（计数相等 ∧ 前向链通过 ⟹ 一一对应），它只是 schema 被篡改时的兜底，不伪造命中。
- **读取器**（`apps/daemon/src/assembly/serve/liveness/chain-snapshot.ts`；run.ts 装配处 boot 主动 kick——
  无检查点的全量在 guardian 启动宽限内起跑，不等首个被计失败的探测）：
  - 检查点在库 → delta（同步、毫秒级：6000 行 ≈3ms），成功即写回检查点；TTL 120s 内直接复用摘要。
  - 检查点缺失/失效（`checkpoint-missing` / `checkpoint-invalid`）→ **后台单飞全量**。探针处理链零校验开销
    （进校验器推迟一个微任务）；在飞期间立即返回「上次完成态摘要 ＋ `verifying=true`」；同刻至多一个在飞。
  - 完成态：成功 → 主线程串行写检查点（fenced `kvSet`；写失败只记日志，下轮 delta 自洽重写）并更新摘要；
    失败（非中止类）→ 立即判负并**锁存**（append-only 下不可自愈，只有重启可解；锁存后不再 delta/全量、不翻绿）。
    delta 抛非检查点类错误同样立即判负并锁存。
  - **总预算** 120s：超时 → `abort()`、记 `timedOutAt`、**不判链坏、不杀进程、保留旧摘要**；退避（缺省=预算）后
    重试复核。晚到结果不采纳（非中止类晚到失败只留一行日志，不产生未处理拒绝）。校验器不响应中止信号时也由
    预算 race 判超时。`verify-aborted` 是「未完成」，永不锁存。
  - 停机：`stop()` / 受权重启 exit 路径先 `dispose()`（中止在飞）再关台账；停机后晚到结果不写检查点。
- **检查点 seq 修法**（本单顺带）：报告带真实链尾 `seq`（`MAX(seq)`，空链 0），delta 计数不变量
  `checkpoint.events + 新增行数 === events 行数`。旧写法 `seq=行数` 在 AUTOINCREMENT 空洞库上每个 TTL 都判
  `checkpoint-invalid` → 回退全量（等价于每次探测都全量）。

### 8.2 运维旋钮

- 生效值优先级 `RunServeOpts.chainVerifyTimeoutMs` ＞ env `STUDIO_CHAIN_VERIFY_TIMEOUT_MS` ＞ 缺省 120_000。
  env 须为纯数字整数毫秒且在 10_000..600_000 内：空串/小数/越界 → `CONFIG_INVALID/chain-verify-timeout-env-invalid`
  **拒启**；opts 非法 → `CONFIG_INVALID/chain-verify-timeout-invalid`。解析单点 `serve/lifecycle/limits.ts`，取围栏
  **之前**解析（零持锁）；启动日志行追加 `｜链全量校验预算=…ms（来源=…；后台分批，超时不判链坏）`。
- `daemon.yaml` schema 不变（不新增配置键）。**env 覆盖为本单自加运维旋钮**，不属契约/配置冻结面。
  120s ≈ 生产实测 40.7s 的 3× 余量。

### 8.3 健康语义（三态，都不宣 ok）

| 探针所见 | status | `reasons` | 说明 |
|---|---|---|---|
| 摘要 ok 且新鲜（≤10min） | 200 | — | 即便后台仍在飞 / 曾超时（不因探测自身误报不健康） |
| 完成态判负（`chain.error` 有值） | 503 | `chain-invalid` | 锁存；优先级最高（在飞/超时标记不改判） |
| 无新鲜 ok 摘要、后台在飞 | 503 | `chain-verifying` | `chain.verifying=true`；boot 首次全量落在这里 |
| 无新鲜 ok 摘要、预算超时 | 503 | `chain-verify-timeout` | `chain.timedOutAt` 有值；退避后重试 |
| 无结论（从未完成、无在飞/超时；如停机后） | 503 | `chain-unverified` | 如实上报「尚无结论」 |
| ok 摘要过期（>10min） | 503 | `chain-stale` | 既有语义不变 |

- **与 guardian**：guardian 以 `200 ∧ body.ok===true` 才判健康；无检查点的全量若在启动宽限（`startupGraceMs`
  缺省 60s、生产 240s）内完成则不计失败。**边界（如实）**：全量耗时超过「宽限末 ＋ 2 次探测（≈30s）」的库在
  缺省宽限下仍会被 guardian 判失败并重启——这类库须调大 `startupGraceMs` 或接受重启；预算 120s 不改变 guardian
  行为。进程存活期间心跳与主循环不受在飞校验影响（批间让出），即「探测不再触发失权自杀」。
- **一次性成本（如实）**：boot 时 `openLedger` 仍**同步**全量校验一次（拒开坏链的 fail-closed 面保留；task-174
  启动时序不变，此时 API 尚未监听），无检查点时后台再全量一次——只在检查点缺失时发生；空链零让出。

### 8.4 变异与测试口径（均已转红后复原）

- store `packages/store/test/v2/chain/events-chain-async.test.ts`（`store/test/v2/` 平面已满，归 `chain/` 子目录）：
  async≡sync、空链零让出、让出次数与次序、中止、`batchRows` 钳位、覆盖缺口同文案、并发追加归下次 delta、
  seq 空洞（检查点 seq 修法）。变异：批间不让出 / 批间不查中止 / 反向步长不随批缩放 / 报告 seq 取行数 → 各转红。
- daemon `apps/daemon/test/v2/serve/liveness/chain-snapshot.test.ts`（`serve/` 平面已满，归 `serve/liveness/`）：
  首读 verifying → 完成 ok、超时/退避/重启、晚到成功与失败都不采纳、delta 与全量判负锁存、停机中止、
  `/healthz` 在飞 <2s 且 503 `chain-verifying`、心跳续期、setInterval 漂移。变异：改回同步（10/10 红）/
  去预算 race / 不更新快照（全量、delta）/ 不写检查点 / 判负不锁存（delta、全量）/ 停机不中止 / 停机后采纳晚到
  成功 / 采纳晚到失败 → 各转红。
- `apps/daemon/test/v2/api/healthz-175.test.ts`：三态分类与优先级、加法字段、旧字段零回归；
  `serve/lifecycle-limits.test.ts` 增预算 opts/env 用例，与 runServe 接线两例（§8.1 boot kick）：无检查点库
  启动即「转入后台」恰好一次（全程无探针）且行内预算=解析值；有检查点库只走同步 delta、不起后台全量。
  变异：去掉 boot kick / kick 不传预算 / 读取器无视检查点 → 各转红。

### 8.5 已登记限制

1. 不加 delta 同步阈值：停机期间外部大量写入（或检查点极旧）时首读 delta 可能达秒级、一次性——由 `chain-stale`
   与 `loop.lagMs` 观测，不另造阈值。
2. `ledger.verifyEventsChain()` 面方法与 `engine/fencing/write-mode.ts` 的同步调用保持同步（非探测路径）。
3. 覆盖反向核对的不可达边界（8.1）——仅在 schema 被篡改（UNIQUE 被摘）时兜底。
4. boot kick 位于取围栏后的启动推进段内（post-fence 之前）：其同步部分只有一次检查点 kvGet 与一行日志，校验
   首批推迟一个微任务、其后每批让出。让出（`setImmediate`）与围栏心跳定时器同样要等事件循环轮转——纯微任务
   绑定的连续段里二者同等排队，不改变心跳的相对处境；启动即停这类场景里后台校验尚未推进即被 `dispose` 中止
   （无结论、不锁存、不写检查点，下次启动照常重来）。同批负载下「取围栏→post-fence」段时长与接线前无差别。
