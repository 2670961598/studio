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
     `--health-soak-ms ≥240000`。task-177 裁定（§9.4）：门禁缺省 soak **维持 90s**（任务口径「alive soak ≥90s」，
     下限 90000 fail-closed），新 pid 等待上限另计 240s；覆盖完整 TTL 窗须显式 `--health-soak-ms 240000`（可选，非缺省）；
     部署窗口内围栏失效行由 daemon 日志扫描兜底（§9.4 第 3 条，命中即回滚）。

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
- **台账全表工作单个同步段 ≤100ms（目标）／≤500ms（硬界）**（task-179，`docs/quality/event-loop-stall-bound.md` §2）：
  链校验各批与事件派生索引重建各批同受此约束。15:11 事故的 `lagMs=28701` 归因＝boot 期**同步**全表 `queryEvents`
  物化（哨兵事件索引／落位对账索引冷启动重建）＋GC，不是 §8 的异步校验（它单批 ≤40ms，是被冻住的一方）。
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
  **118 万行实测（task-179，隔离副本，外置盘）**：批 p50 15ms／最大 40ms、>100ms 批 0 个、总时长 ≈21s——本面
  无超界同步段（`docs/quality/event-loop-stall-bound.md` §1）。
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

- **与 guardian**：guardian 以 `200 ∧ body.ok===true` 才判健康；全量若在启动宽限（`startupGraceMs`）内完成则不计
  失败。**边界（如实）**：全量耗时超过「宽限末 ＋ 连续失败阈值 × 探测间隔」的库仍会被 guardian 判失败并重启；
  宽限缺省与推导规则见 §9.4（task-177 起 240s）。预算 120s 不改变 guardian 行为。进程存活期间心跳与主循环
  不受在飞校验影响（批间让出），即「探测不再触发失权自杀」。
- **一次性成本（task-177 §9 起改）**：boot 时 `openLedger` **缺省模式**仍同步全量校验一次（拒开坏链的 fail-closed
  面保留；CLI/其他调用方零变化）；常驻 serve 显式走 `chainVerification: 'checkpoint-first'`——检查点有效即只做
  delta、全量复核转后台（§9.2/§9.3）。检查点缺失时开库同步全量后**写回检查点**，不再后台二次全量；空链零让出。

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

## 9. 冷启动去阻塞、启动归因与 guardian／部署门禁对齐（task-177）

现场证据（2026-11-30 第二次重部署，`guardian.jsonl`；本地＝UTC+8）：02:31:31 `daemon-start` → 02:32:32 首次
`health-fail`（`probe-error:fetch failed`＝8788 尚未监听；宽限 60s 刚尽）→ 02:33:12 `health-fail-restart`
（5 次 × 10s）→ `daemon-kill`（停机宽限 15s 超时）→ `restart-scheduled`。三次 attempt（pid 60443/61382/62141）
同形，每次进程存活 ≈100.8s 均未监听（60s＋(5−1)×10s）。旧构建冷启动至健康 ≈79s（guardian 拉起）／81s（手动），另有 ≈160s 一次；
其中已知最大块＝开库同步全量链校验 **40.7s**（§8，117 万行）。处置为外部 `startupGraceMs` 60s→240s——
宽限只是止血，本单做三件事：把启动耗时**归因到阶段**、把链校验**移出启动关键路径**、让 guardian 与部署门禁
**按同一组数字对齐**。

### 9.1 归因观测：`[boot-timing]`

- 常驻启动（`runServe`）在关键阶段各打一行 `[boot-timing] <阶段>=<ms>ms（累计 <ms>ms）`（ms 级；自上一阶段
  起算，累计自进入 `runServe` 起算），源启动后打汇总行 `[boot-timing] 启动汇总：…｜至可服务=<ms>ms`。
  实现 `apps/daemon/src/assembly/serve/lifecycle/boot-timing.ts`（时钟/日志注入）。
- 阶段键（稳定、可机读）：

| 键 | 含义 |
|---|---|
| `config` | 配置解析＋生命周期限值解析（取围栏之前） |
| `restart-face` | 受权重启启动面读回 |
| `company` | 公司目录启动装载（资产/插件同步；未挂公司目录时不出现） |
| `taiga` | Taiga 启动探针（仅 `platform: taiga`） |
| `anchors` | 外部锚章程装载 ＋ pre-fence 钩子 |
| `ledger` | 一行含子项（由 store 开库计时回调上报，各子项另打自己的行）：`writer-lease`（取租约）/`ledger-open`（PRAGMA）/`ledger-migrate`/`chain-verify`；注记 `mode=full\|delta sinceSeq=N` |
| `takeover` | 在途接管＋重启编排器＋根授予注入 |
| `runtime` | `buildServeRuntime`（含记录族相位 0 装载）＋根授予无锚判定 |
| `chain-kick` | 链摘要读取器创建＋boot kick（同步部分只有 kvGet＋一行日志） |
| `api` | `api.start`（监听＋只读探活） |
| `post-fence` | post-fence 钩子 |
| `sources` | 唤起源启动（`sources.startAll`）——不打单独行，由汇总行收口为末项 |
| `chain-reverify` | 开库 delta 后的后台全量复核收尾时另打一行（耗时＋距启动起点；§9.3） |

- **不含**进程启动到进入 `runServe` 之前的模块装载（node 启动＋原生 type-strip；本机实测 ≈2.0s）——该段由
  guardian `daemon-start` → API 监听的差值覆盖。
- 隔离测量脚本 `node scripts/ops/measure-boot-chain.mjs --db <台账路径> [--json]`：源库**只读**（SQLite backup API
  复制到临时目录再测，不碰源文件、不持写者锁），逐项计时 migrate／同步全量／checkpoint delta／后台分批全量，
  给行数与 µs/行。基线表见 §9.1.1。

#### 9.1.1 基线（隔离副本实测；`measure-boot-chain.mjs --db <生产台账> --json --read-src`）

生产台账副本（1,178,216 事件／687,058,944 字节／schema v17；node v26.13.1；副本落内部盘临时目录，2026-11-30 06:52）：

| 项 | 实测 | 说明 |
|---|---|---|
| 源库复制（只读连接＋backup API） | 7.7s | 源库零写入、零写者锁 |
| `openLedger` 缺省（同步全量） | **22.58s**＝open 4ms＋migrate 2.5ms＋**chain-verify 22.57s** | 19µs/行；task-175 同机有负载时实测 40.7s（35µs/行）——负载相关，区间 22.6–40.7s |
| `openLedger checkpoint-first`（检查点有效） | **45ms**＝open 1.6ms＋migrate 0.3ms＋**chain-verify 40ms（delta）** | `mode=delta sinceSeq=1178216`；比缺省快 ≈500×，且不随链长增长 |
| `verifyEventsChain`（裸连接同步全量） | 22.55s | 与开库分段一致 |
| `verifyEventsChainDelta`（链尾检查点，零新增行） | 39ms | 开库 delta 段即此 |
| `verifyEventsChainAsync`（后台分批 1000 行） | 22.33s；事件循环最大停顿 **36ms** | tip 与同步一致；与同步耗时同量级（让出开销可忽略） |
| 源库顺序读 | 655 MiB/s | 页缓存状态未知，非冷读口径——冷读主因与否须由部署后首个 `[boot-timing]` 判定 |
| 旧构建冷启动至健康 | ≈79–81s（手动/guardian 拉起），另有 ≈160s 一次 | 减去模块装载 ≈2s 与同步全量 22.6–40.7s：`X`＋`Y` ≈ **36–56s**（尚未分段） |
| 新构建三次 attempt | >100.8s 均未监听 | guardian 100.8s 即杀（宽限 60s＋4×10s） |

> 记号：`X`＝取租约之前的启动段（`config`…`anchors`），`Y`＝开库之后至 API 监听的启动段（`takeover`…`api`）。
> 结论：开库去阻塞稳定省下 **22.6–40.7s** 的「至可服务」时间；至健康时刻取决于 `X`/`Y`（§9.3）。
> `X`/`Y` 的分段数字须由新构建首次部署的 `[boot-timing]` 行回填（本单不部署、不重启生产）。

### 9.2 开库校验模式：`chainVerification`

`openLedger(path, opts?)` 新增显式选项（`packages/store/src/ledger.ts`；`openLedgerWriter` 透传）：

| 模式 | 行为 | 调用方 |
|---|---|---|
| `'full'`（**缺省**） | migrate → 空链补链 → **同步全量**（坏链 `CONFIG_INVALID` 拒开）——与 task-175 之前逐字同语义 | CLI／drill／其他 `openLedger` 调用方零变化 |
| `'checkpoint-first'` | 见下表 | **仅**常驻 serve（`runServe`）显式传入 |

`'checkpoint-first'` 判定（`verifyEventsChainAtOpen`，`packages/store/src/events-chain.ts`；检查点键/编解码单源
`EVENTS_CHAIN_CHECKPOINT_KV_KEY`／`readEventsChainCheckpoint`，与 §8 读取器共用）：

| 情形 | 开库做什么 | `ledger.chainVerification.mode` |
|---|---|---|
| 检查点结构合法 ∧ `verifyEventsChainDelta` 通过 | **只做 delta（毫秒级），不做同步全量** | `'delta'`（`sinceSeq`＝检查点 seq） |
| 检查点缺失／JSON 损坏 | 同步全量（fail-closed 拒开语义不变）→ 用全量报告**写回检查点** | `'full'` |
| 检查点在但 delta 抛错（seq 越界／tip 不符／计数不自洽／新增行断链／覆盖缺口） | **回落同步全量＝权威裁决**：坏链拒开；通过则重写检查点 | `'full'` |

安全评估（为何「检查点缺失/失效」不降级为后台）：

1. 检查点有效 ⇒ 旧前缀（seq ≤ 检查点）在**上一进程生命周期内**通过过全量或增量校验，锚点行仍在且哈希一致；
   本次只省掉「重验未变前缀」，新增链行照常逐行验。旧前缀在本次进程内仍**未复核**——所以读取器必须接着做
   后台全量，且复核完成前不宣 ok（§9.3）。
2. 检查点缺失/失效 ⇒ 没有任何「已验证前缀」可依赖（首启／升级后首启／判负锁存后首启）。此时若降级为后台全量，
   等于让从未验证过的链先服务再判——没有上界依据，不做；保留同步全量（拒开坏链），只在通过后写回检查点，
   消除 §8「同步全量之后后台再全量一次」的双付。
3. delta 抛错一律回落同步全量：delta 失败可能是检查点陈旧（无害）也可能是真断链（必须拒开），二者在开库时刻
   无法区分，交给唯一权威（全量）裁决；**绝不**在 delta 失败后带病返回句柄。
4. 任何模式下坏链＝拒开（连接关闭＋`[store] events 哈希链校验失败，拒绝打开台账（fail-closed）`），无「降级可用」形态。

### 9.3 开库 delta 之后：后台全量复核与健康语义

读取器（`serve/liveness/chain-snapshot.ts`）按**结构**得知开库只做了 delta（`ledger.chainVerification?.mode === 'delta'`；
缺省/旧调用方/测试替身无此字段＝不触发，不新增调用方会忘传的选项）：

| 开库结果 | boot kick | healthz（复核完成前） | 复核收尾 |
|---|---|---|---|
| `'delta'` | delta 通过 → 写检查点 → 起 `boot-reverify` 后台全量（复用 §8.1 单飞分批＋预算） | **503 `chain-verifying`**（`chain.ok=false`、`chain.verifying=true`；tick 照常前进） | 成功 → 200；超时 → 503 `chain-verify-timeout`（退避后重试，不判链坏）；判负 → 503 `chain-invalid` |
| `'full'`／缺省 | 检查点已由开库写入 → delta → ok | **200**（本进程已全量校验过，无需复核） | — |

- **不宣 ok**：delta 通过只证明「锚点未动＋新增行自洽」，旧前缀在本进程内尚未复算——复核完成前 `chain.ok=false`。
  与 §8.3 三态一致（无新鲜 ok 摘要且在飞＝503 `chain-verifying`）；guardian／deploy-health 都只认
  `200 ∧ ok===true`，故**不会把未复核的链当健康**。
- **判负即作废检查点**（`EVENTS_CHAIN_CHECKPOINT_KV_KEY` 置空串，fenced 写；写失败只记日志）：否则旧前缀真断的库
  每次启动都是「检查点有效 → delta 通过 → 后台判负 → 503 → guardian 重启」的死循环；作废后下次启动检查点缺失
  → 同步全量 → **拒开**（fail-closed 跨重启，进入人工处置而不是起停循环）。delta/全量任何锁存都作废（统一口径）。
- **收益口径（如实）**：
  - 可服务时刻（API 监听、入拍、源启动）稳定提前 ≈ 同步全量耗时（本机 40.7s）。
  - **至健康时刻**：旧＝`X`＋40.7s＋`Y`；新＝`X`＋后台全量与 `Y` 的重叠结果。二者在同一事件循环上交替推进
    （批间让出）：`Y` 的 IO 等待段可重叠、纯 CPU 段只是交错——收益上限 40.7s（`Y` 足够长），下限 ≈ −让出开销
    （`Y`≈0 时反而略慢数秒）。**冷启动至健康的真正压缩取决于 `X`/`Y` 的分段归因（§9.1）**，由后续单按
    `[boot-timing]` 实测处理；本单不宣称至健康时刻的数字收益。
- 预算/退避/停机语义与 §8.1 完全相同（`verifyTimeoutMs` 缺省 120s、`timedOutAt`、`dispose` 中止）。

### 9.4 guardian 与部署门禁对齐（同一组数字）

**推导规则**：guardian 自 `daemon-start` 起「不健康即重启」的**最早**时刻＝
`startupGraceMs + (failuresBeforeRestart − 1) × intervalMs`（宽限末首个被计失败，再连败至阈值；探针超时只会
推后），必须 **≥ 部署门禁 health 等待缺省上限（task-182 起 300s；硬下限仍 240s，见 §9.8）**——否则合法的慢启动会被 guardian 先杀（本事故：
60s＋4×10s＝100s 即杀，三次 attempt 同形）。核心纯函数 `startupRestartDeadlineMs(health)`
（`packages/core/src/survival/guardian.ts`）单源计算，`guardian-start` 日志带 `startupRestartDeadlineMs`，
运维可从日志直接核对对齐。

- **核心缺省** `startupGraceMs` 60_000 → 240_000（task-177；缺省 60s＋2×15s＝90s < 240s，在 117 万行台账上必然复现
  本事故）→ **300_000**（task-182：缺省 300s＋2×15s＝330s ≥ 300s；240s＋30s＝270s 盖不住实测 288s 的
  「复核超时→退避→重试成功」整路径）。小库代价仅是「真坏的 daemon 首次重启」晚约 3 分钟，crash-loop 刹车不变。
  示例配置 `ops/launchd/guardian.example.json`、`ops/multicompany/guardian.example.json` 同步 300000。
- **宽限不足如实告警**：`scripts/guardian.mjs` 启动时若 `startupRestartDeadlineMs < 300_000`
  （`STARTUP_RESTART_DEADLINE_FLOOR_MS`，task-182 起与 `DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS` 同值——两处由源码文本
  用例钉死，改一处必须同改另一处；`DEPLOY_GATE_FLOOR.healthTimeoutMs=240_000` 是另一层**硬下限**，不动）→ 追加一条
  **warn** `guardian-startup-grace-short`（带 `startupRestartDeadlineMs`／`floorMs`）；
  guardian 照常运行（外部配置不替运维拒启），但部署门禁（下）会拒绝在低于下限的口径下宣称成功。
- **生产外部配置**（不在仓内）现为 `startupGraceMs=240000, intervalMs=10000, failuresBeforeRestart=5` →
  280s：≥ 240s 硬下限 ✓，但 **< 300s 缺省**（2026-11-30 第 4 次重部署实测 health ok 288s：guardian 已记 4 次
  `health-fail`，距第 5 次即杀只差一次探测≈6–10s，不是部署记录里的「~48s 余量」）→ **建议调 300000**
  （300＋4×10＝340s ≥ 300s，命令见 runbook §3.4）；随台账增长只调大不调小，调整后按上式核对。
- **部署门禁**（`scripts/ops/deploy.mjs deploy`，缺省强制；`--relax-gate <原因>` 仅供演练/测试，原因写入 deploy 日志与
  `state.gate.relaxedReason`；`--skip-restart` 不重启时不校验）：
  1. **新 pid health 等待上限 ≥240s**（`--health-timeout-ms` 硬下限 240000；**缺省 300000**（task-182，对齐实测 288s，
     `DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS` 单源））：语义修正为「等到新 pid 健康为止」的上限，
     soak 观察窗**另计**（旧实现 soak 挤占同一预算：冷启动 >150s 即 90s soak 必不完 → 必败回滚）；总时长有界
     ＝上限＋soak＋一个轮询。
  2. **存活 soak ≥90s**（`--health-soak-ms`，缺省 90000，§7）；覆盖完整 TTL 窗可选 `--health-soak-ms 240000`（非缺省，多花 150s）。
  3. **部署窗口内无写者围栏失效行**（`--daemon-log <文件|none>`；判定单源 `scanFenceStallLog`／`scanDaemonLogSince`，
     `scripts/ops/deploy-health.mjs`）：
     - 只扫**重启前记录的文件偏移之后新增的字节**（历史行不计）；
     - 缺省自动探测 `~/Library/Logs/studio-next/daemon.log`：存在即扫；不存在＝如实 `fenceLog=unchecked`（不宣 clean）；
       `none` 关闭（同样 `unchecked`）；显式路径却缺失＝`daemon-log-missing:<路径>` 计入 hits → 判失败（fail-closed）；
     - `hits`（命中即败：回滚＋exit 4，stderr 打印命中原文）＝`STALL/writer-fence-(expired|stale|rejected|corrupt|missing)`
       或裸 `writer-fence-(…)`——即 §6 写者围栏**失效类**；
     - `transients`（只记录、不判败）＝`STALL/writer-lease-held`——旧 daemon drain 中仍持写者租约的**过渡态**，guardian
       退避重试自愈（717 口径；「新 pid 健康＋soak」本身已证明自愈）；
     - 不计：`writer-fence-released`（正常停机释放）、`STALL/write-mode-*`、业务事件词 `STALL_SILENT`／`STALL 响置/咬合/收口`。
  - 落盘：`state.gate = {healthTimeoutMs, soakMs, relaxedReason?}`；`state.health.fenceLog = 'unchecked' | {file, clean,
    hits: n, transients: n, scannedBytes}`；deploy 日志的失败条目（`health-failed-rollback`）同带 `fenceLog`。
- `deploy-health.mjs --wait` 独立入口执行同一组下限校验（`validateDeployGate` 单源；低于下限须 `--relax-gate <原因>`；
  缺省 `--timeout-ms 300000 --soak-ms 90000`）。退出码：**0** 三条全过；**2** 等待上限内新 pid 未健康（`phase=acquire`）；
  **3** soak 未满/中断（`phase=soak`，`reason=soak-interrupted(pid=…, 原因)`）或 daemon 日志命中围栏失效；**1** 用法或门禁下限错误。
- `stack run`（`apps/daemon/src/cli/stack/run.ts`）的 `readyTimeoutMs` 同步 300_000（同一组数字，task-182）。
- `startupGraceMs` 是**最后一道**容忍，不替代本单的去阻塞与归因：宽限只决定「杀不杀」，不决定「多久可用」。

### 9.5 慢启动 × guardian 监听模拟（部署前验证）

`node scripts/ops/verify-writer-fence-slow-boot.mjs [--only fence|guardian] [--json]`：`fence`＝原 pre-fence／post-fence
两场景（task-174）；`guardian`＝新增两场景，**真实起 guardian 子进程**（`scripts/guardian.mjs --config`，隔离临时目录、
环回临时端口），其 `daemon.command` 指向本脚本自调用的 `--daemon-once` 进程——一个**真 `runServe`**（`apiStart`，
pre-fence 钩子注入 `delayMs` 慢启动，`tickMs 25`；daemon TTL 固定 30s，不吃 `--ttl-ms`——场景测宽限语义不测 TTL
竞速，300ms 级 TTL 在并行测试满载下会走与宽限无关的 fail-closed `writer-fence-expired`，§9.7-6），即 guardian 监护的是
真进程管理＋真 `/healthz`，不是占位进程：

| 场景 | 宽限 | 断言（JSON `scenarios[]`） |
|---|---|---|
| `guardian-watching`（宽限覆盖慢启动） | `max(delayMs + 3000ms, 2×校准实测)`（数值不是核心缺省 240s，口径相同＝宽限覆盖慢启动；见下「校准与重试」） | 全程恰 1 次 `daemon-start` 且 pid＝marker pid；**停机请求之前**零 `health-fail`（首次健康前 `healthFailBeforeHealthy` 与健康后 `healthFailWhileHealthy` 皆 0）／`health-fail-restart`／`daemon-stop`／`daemon-kill`／`spawn-error`；首次健康时刻 ≥ `delayMs`（确为慢启动）且 ≤ 宽限；健康后被 guardian 持续探活（interval 50ms）**越过宽限末 ≥400ms** 仍无失败；最后由控制面停机请求优雅收口（`stopReason=stop-request`、`ticks≥1`）；daemon.log 零围栏失效行（`scanFenceStallLog`） |
| `guardian-too-short`（宽限 0，事故机理） | 0 | `health-fail-restart ≥ 1`、`daemon-stop reason=health-fail:*`、`daemon-start ≥ 2`（退避后重试）、无一进程曾健康（marker `healthyAt=null` 或被杀于模块装载中无 marker） |

- daemon-once 进程健康后驻留到 `max(首次健康+300ms, 启动+宽限+500ms)` 再写停机请求，退出前落 marker
  （`pid/startedAt/healthyAt/stopWrittenAt/stopReason/ticks/lastError/exitedAt`）供父进程断言。
- 断言范围到停机请求为止：其后 API 先关、进程 drain（≈2s）期间 guardian 探活失败属预期（watching 配置
  `failuresBeforeRestart=50`、`stopGraceMs=5000`，避免把自家停机误计为「被 guardian 杀」）；宽限语义与阈值无关。
  探活超时取核心缺省 5000ms（本场景测宽限语义，不测探活超时；1s 会让满载机器上被饿死的 daemon 产生与宽限
  无关的瞬态超时）。
- **校准与重试**（宽限是场景前提，不是被测行为）：先无 guardian 起一次 daemon-once 量「`daemonOnce` 启动 → 首次
  `/healthz ok`」（`calibratedHealthyAfterMs`＝`healthyAt−startedAt`；`startedAt` 取于 `daemonOnce` 内、静态 import 之后，
  故只含注入延迟与 boot 各阶段，**不含** node 启动与模块装载——guardian 的宽限却从 spawn 起算，测试须给注入延迟／宽限
  留出模块装载余量）；首次宽限＝`max(delayMs+3000, 2×校准)`。若运行时负载尖峰使**宽限末 daemon 仍在启动**（尚未健康
  即被杀，或首次健康前已记 `health-fail`）——这正是宽限不足的真实行为（too-short 场景专门覆盖）——则宽限 ×2 重试，
  最多 3 次，每次独立现场；最终宽限须精确等于这条链（测试按 `retriedGraces` 复算），其余失败（已健康后被杀／收口
  异常／围栏行）不重试直接判负。10 核全饱和压测下通过（重试 1–2 次）。
- 退出码 0＝所选场景全过；1＝任一失败或参数错误。测试 `apps/daemon/test/v2/ops/slow-boot-guardian.test.ts`
  以 `--only guardian --json --delay-ms 10000` 跑脚本并断言（测试取 10s 注入延迟、不用脚本缺省 700ms，为模块装载
  留余量；失败时把脚本 stdout/stderr 附在断言信息里）。
- **耗时实测**（本机 10 核／外置盘）：脚本空载 41s、全量满载 53–58s（watching 满载 53.7s）。测试侧硬杀 200s
  （按满载上界留 3×，只兜挂死、不是预算）、参数校验 60s、场景用例等待上限随硬杀 +15s（215s）。
- **与 `vitest.v2.config.ts:32-33`「60s 是上限」的关系**：全局 `testTimeout` 60s 未改。但本单新增的该测试文件两条
  场景用例带 per-test timeout 215s（`SCENARIO_TIMEOUT_MS`＝硬杀 200s＋15s，第 184／196 行；参数校验用例显式 60s、
  与全局同值，第 202 行）——per-test 值越过「60s 是上限」口径，动机是让硬杀先于 vitest 超时触发、报错带脚本 stderr
  而非裸「Test timed out」；**需批示**：保留此例外，或改回 60s 并相应下调硬杀。

### 9.6 测试与变异口径

（本单落盘时的清单；全部 vitest v2，`retry: 0`；变异均为**真实改码→对应用例转红→复原（sha256 核对）**）

- store `packages/store/test/v2/chain/events-chain-open.test.ts`（8）：缺省＝`full` 且坏链拒开；有效检查点 → `delta`
  （`chain-verify` 段 ≤ 同步全量/20，不做同步全量）且不写全量报告；缺失/损坏/字段错检查点 → 同步全量＋写回检查点
  （再开即 delta）；陈旧检查点 → delta 覆盖新增行；delta 抛错回落全量（真断链拒开／陈旧重写）；`openLedgerWriter`
  透传选项与四段计时各恰好一次且有序。
- daemon `apps/daemon/test/v2/serve/liveness/chain-snapshot-boot.test.ts`（6）：开库 delta → boot kick 即起后台全量恰一次、
  复核完成前 503 `chain-verifying`（监听壳即时应答 <2s）→ 完成后 200；复核超时 → 503 `chain-verify-timeout`、晚到成功
  不采纳、退避后重试成功才翻绿；复核判负（旧前缀真断）→ `chain-invalid`＋检查点作废（空串）＋下次 checkpoint-first
  **拒开**；开库后 delta 判负 → 锁存＋作废；无 `chainVerification` 字段＝task-175 语义逐字不变。
  `apps/daemon/test/v2/serve/boot-timing.test.ts`（5）：mark 行逐字、external 子项并入、`chain-reverify` 独行、
  `runServe` 接线（阶段键有序、ledger 行四段开库子项、汇总行）。`chain-snapshot.test.ts`（11）、`lifecycle-limits.test.ts`（11）回归不变。
- ops `apps/daemon/test/v2/ops/`：`deploy-health.test.ts`（18：下限校验／`--relax-gate` 带原因／等待上限与 soak 分账／
  `soak-interrupted`／日志扫描 hits 与 transients 分列、`write-mode-*` 不计／transient-only exit 0）；`deploy-window.test.ts`
  （10：缺省下限 → exit 1 且未 kickstart、树/state 未动；`--relax-gate` 放行且 `state.gate` 落盘；STALL 命中 → exit 4
  回滚、stderr 只含命中行；transient-only → exit 0 且 `state.health.fenceLog={hits:0, transients:1}`；显式日志缺失 →
  `daemon-log-missing`）；`guardian.test.ts`（22：缺省 240s＋2×15s＝270s、事故配置＝100s < 下限、非法值回落缺省、
  `guardian-start` 带 `startupRestartDeadlineMs`、短宽限 warn、三处 240000 下限同值（源码文本钉死））；`slow-boot-guardian.test.ts`（3，§9.5）；
  `scripts/ops/deploy-multilabel.test.mjs`（`node --test`，2）。邻接回归：`acceptance-timeout.test.ts` 的启动日志源锚随
  横幅打印点迁到 `serve/lifecycle/boot-banner.ts`（run.ts 为尺寸上限把启动横幅移出；口径不变——日志兜底常量＝gate.ts
  真源，run.ts 接线 `printBootBanner`）。
- 变异（9 项，全部转红后复原）：① 去 `checkpoint-first` 分支（改回同步全量）→ store 时间上界／delta／回落用例与 daemon
  `chain-verifying` 用例红（10 失败）；② 复核期间照宣 ok（`prefixUnverified &&` 去掉）→ 503 用例红（4）；③ 跳过
  `boot-reverify` → `boot-reverify`／超时／判负用例红（4）；④ 判负不作废检查点 → 两「下次开库拒开」用例红（2）；
  ⑤ guardian 缺省宽限改回 60_000 → 缺省 deadline 用例红；⑥ run.ts 去掉任一 `boot.mark` → 接线用例红（阶段键缺项）；
  ⑦ soak 重新挤占等待上限 → 「soak 另计」用例红（2）；⑧ guardian 宽限判定去掉（`if (false)`）→ `guardian-watching`
  红（daemon 被杀、无 marker）；⑨ `validateDeployGate` 下限去掉 → 下限用例红（deploy-health 2＋deploy-window 1）。

### 9.7 已登记限制

1. 全量复核与开库后启动段在同一事件循环交替推进（§9.3）——**task-182 已把大库复核移入 worker 线程（§9.8）**；
   小库（<5 万行）仍走主线程分批让出（耗时本就亚秒级），
   按实测归因再立项。
   **生产实测（2026-11-30 15:11 第三次重部署）**：`[boot-timing]` 至可服务 1.245s、`chain-reverify=77068ms`（118.7 万行，
   外置盘）——复核期间同窗另有 boot 期同步全表索引重建（28.7s 停顿源，task-179 改流式，见
   `docs/quality/event-loop-stall-bound.md`）；外置盘冷页 I/O 会放大单批耗时（同页冷 226ms／暖 26ms），故事件派生
   索引重建带慢批自适应。
2. `X`/`Y` 分段基线待新构建首次部署的 `[boot-timing]` 行回填；本单不部署、不重启生产。
3. `chainVerification` 是 store 开库面的加法选项，不属契约/配置冻结面；`daemon.yaml` 不新增键。
4. `--daemon-log` 缺省路径按 `ops/launchd` 约定；多 label（787）部署各 label 日志不同——未传 `--daemon-log` 且缺省
   路径不存在时如实 `unchecked`（不宣 clean）；逐 label 显式传入才计入门禁。未提供 `--guardian-config` 联动校验
   （guardian 外部配置的宽限对齐只由 `guardian-startup-grace-short` warn 与运维核对保证）。
5. guardian 自身 SIGTERM 不会打断退避 sleep（`restart-scheduled` 的退避走完才退出）；§9.5 的 watching 场景为此把退避
   设 2s 并在第二次 `daemon-start` 之前停掉 guardian。
6. **既有负载敏感用例（非本单引入，未改）**：`writer-fence-boot.test.ts` 的 pre-fence 用例以 `writerLeaseTtlMs: 240`
   跑真 `runServe`，满载时心跳续期晚于 TTL 几毫秒 → `STALL/writer-fence-expired`（fail-closed 语义正确）→ 用例红。
   A/B 复现（HEAD 导出树 vs 本单工作区，6 个 CPU 占满进程＋14 个并发同参数探针，各两轮）：HEAD 3/14、10/14 失败，
   工作区 7/14、3/14——同量级，与本单改动无关；单独跑稳定通过。定向套件并行跑 26 文件时偶发（210 用例中此 1 条）。
   修法归 task-174 测试本身（放大 TTL 或降低并行度），本单不动该 P0 回归用例。
   同类问题曾出现在本单 harness：全量 `test:v2`（301 文件并行）首跑时 guardian 场景沿用 fence 的 300ms TTL，校准 daemon
   被同一机理杀死且 45s 内无诊断 → guardian 场景 TTL 改固定 30s（上），校准改为「daemon 提前退出即快速判负并带出
   marker/输出尾」；全量并行跑偶发的其余负载敏感用例（`guardian.test.ts` 连续失败计数、`kimi-token-injection` ageMs
   边界）与本单无关、未改。

### 9.8 boot 全量复核首跑超时归因、worker 派发与时限对齐（task-182）

**现场**（2026-11-30 第 4 次重部署，生产 c7de611e）：`[boot-timing] chain-reverify=120099ms（boot-reverify=timed-out；
累计 123116ms）` → 退避 120s → 重试 `chain-reverify=23954ms（verified；累计 269847ms）` → health ok 288s（deploy 时钟）；
`[event-index] 全量重建 events=1191937 yields=2648 耗时=140070ms`；guardian 同窗 `health-fail http-503` ×4。

**归因**（隔离副本实测，`node scripts/ops/measure-boot-reverify.mjs --db <台账> --copy-dir <目录> --order …`；
1,196,365 行；预算 120s／退避 5s；生产读取器＋生产索引重建体同进程）：

| 场景 | 链全量复核 verified @ | 索引重建 | healthz 建模 ok @ | 主线程 GC | loop-lag max |
|---|---|---|---|---|---|
| 修复前·交织（生产同形） | **50.2s**（1497 批；同步段合计 39.0s，p50 16.5／p99 96／max 222ms；等待合计 11.1s） | **52.8s**（1816 让出；同步 11.0s；等待 41.7s） | **52.9s** | 363 次 1.2s | 181ms |
| 修复前·链先行 | 22.1s（同步 21.5s） | 14.9s | 37.2s | — | — |
| 修复前·索引先行 | 21.3s（同步 20.6s） | 9.6s | 31.1s | — | — |
| **修复后·worker** | **29.7s／30.3s**（两次） | **11.6s／9.9s** | **29.8s／30.5s** | 86 次 0.1s | 33ms |

- **首跑为何 120s 超时、重试只要 24s**：复核与哨兵索引冷重建在同一事件循环、同一 SQLite 连接（缺省 2MB 页缓存）
  上交织——两路全表扫描互相把对方的页挤出缓存：复核同步段 20.6s→39.0s（+89%）、索引 9.6s→52.8s（等待占 79%）。
  隔离副本（本机盘、空载）尚且 50s；生产外置盘＋负载按 ≈2.5× 放大即 >120s 预算 → `timed-out`。重试发生在索引重建
  已完成（140s）之后、缓存已热、事件循环空闲 → 24s ≈ 隔离副本单跑 20.6–22.1s。**不是判据慢，是交织。**
- **优化（择最小有效；不降判据、不回同步）**：`serve/liveness/chain-full-verifier.ts` 的 `createFullChainVerifier`
  按行数派发——`events_chain ≥ CHAIN_VERIFY_WORKER_MIN_ROWS（50_000）` 走 store `verifyEventsChainInWorker`
  （`ledger/events-chain-worker.ts`：worker_threads 内**只读连接**跑**未改动**的 `verifyEventsChainAsync`，判据单源）；
  小库走原主线程分批让出（task-175 路径，亚秒级）。`run.ts` 经读取器 `verifyFull` 注入；预算 120s／退避 120s 不动。
  - 判负**原样回传**（name/category/subcause/message 结构化克隆；读取器锁存语义不变）；只有**基础设施失败**
    （`EventsChainWorkerError`：只读开库失败等）回退主线程分批让出并记一行 error 日志（同一判据，非链结论）。
  - 结算在 worker `exit` 之后（连接已关）；中止走 `postMessage(abort)`，不硬 `terminate()`（避免遗留 -shm 读锁槽），
    仅中止后 `unref()`。worker 内批间仍让出并检查信号 → 中止＝`store/events-chain:verify-aborted`（未完成）。
  - 收益来自**去交织**：索引重建回到单跑水平（52.8s→≈10–12s），复核在独立线程（29.7s，含起线程≈0.3–0.5s）；
    healthz 建模 52.9s→29.8s（−44%），主线程 GC 1.2s→0.1s，loop-lag max 181ms→33ms。生产按 ≈2.5× 估 ≈75s，
    **预算内首跑即过**（不再进入超时→退避→重试路径，120s 退避从整路径里消失）。
- **guardian 计数口径（`chain-verifying` 期间）**：宽限内**不探测**（守护循环只等宽限结束，不记 `health-fail`、
  不计连败）；宽限满后按连续失败计数——每次探测 503（含 `chain-verifying`／`chain-verify-timeout`）各计 1 次，
  连败达 `failuresBeforeRestart` 即重启。生产配置
  240s／10s／5 → 最早重启 280s；实测 health ok 落在第 4 次失败（12:17:05.9Z）与第 5 次探测（12:17:16Z）之间
  （`health-recovered 12:17:16.093Z failures=4`）——余量 **≈6–10s**。
- **时限对齐（三层，不可混）**：硬下限 `DEPLOY_GATE_FLOOR.healthTimeoutMs=240_000`（`--relax-gate` 才可低于）不动；
  缺省 `DEPLOY_GATE_DEFAULT_HEALTH_TIMEOUT_MS=300_000`（deploy.mjs／deploy-health.mjs）；guardian
  `STARTUP_RESTART_DEADLINE_FLOOR_MS=300_000`、核心缺省 `startupGraceMs=300_000`（→330s）、`stack run readyTimeoutMs=300_000`。
  对齐规则：**guardian 最早重启时刻 ≥「预算＋退避＋重试」整路径**（120＋120＋24＝264s ＋启动段 → 300s），
  而不只是 ≥ 单次复核耗时。生产外部配置建议 `"startupGraceMs": 300000`（→340s；命令见 runbook §3.4，未在仓内改生产）。
- **测试与变异**（`packages/store/test/v2/chain/events-chain-worker.test.ts`、`apps/daemon/test/v2/serve/liveness/chain-full-verifier.test.ts`）：
  worker 报告 === 同步／主线程分批版；篡改库判负字段与主线程版逐字相同；中途 abort → verify-aborted 且无遗留线程；
  库不存在 → `EventsChainWorkerError`；行数派发；基础设施失败回退同判据；**慢复核路径稳定性**（主线程每轮阻塞
  190ms：主线程分批版必拖过预算 timed-out，worker 派发版同预算 verified）；**集成「首跑超时→重试成功→health 期限」**
  （`chain-verifying → chain-verify-timeout → 200`；退避内不重启；宽限 ≥ 整路径计败 0、宽限过短连败达 N）。
  变异逐条转红后复原：去重试（2 红）、超时不退避（3 红）、批间去让出（1 红：setInterval 漂移）、派发总走主线程（3 红）、
  worker 判负丢 subcause（2 红）、判负伪装成 worker 错（4 红）。
- **已登记限制**：worker 只去掉「复核×索引」交织——首拍其余同步段（event-loop-stall-bound §3.5）与外置盘 I/O 仍计入
  复核耗时；worker 只读连接有独立页缓存（内存 +≈2MB）；`--order worker` 无批内计量（批内分布以修复前场景为基线）；
  外部 `guardian.json` 未调前 guardian 启动会记一条 `guardian-startup-grace-short` warn（280s < 300s），属预期。

## 10. 主线程卡死期的独立续期：worker_threads 兜底（task-184）

依据：`docs/sentinel-logs/事故-稳定版fence自停-2026-12-01.md`（运行期主线程被同步 I/O 卡 ≈123–133s > TTL 120s
→ 心跳定时器同线程冻结 → 解卡即 `STALL/writer-fence-expired` 自停）。§7.1 登记的「心跳与主循环共用一条事件循环
（容忍 ≈ TTL−interval）」在本节收口：**续期不再只依赖主线程事件循环**。

### 10.1 机制（`packages/store/src/fencing/renew-backstop.ts`）
- `startWriterFenceRenewBackstop({dbPath, expected:{fenceToken,leaseId}, ttlMs, intervalMs, graceMs?, …})`：
  起一个 worker 线程（`workerData.kind = 'studio-next/store/writer-fence-renew-backstop/v1'`，入口即本文件；
  `unref()`，不阻止退出），worker 自开只读→可写连接（`existsSync` 守卫：库不存在→`infra`，**拒建空库**）。
- **待命优先**：worker 每 `max(25, floor(intervalMs/2))` 看一眼主线程静默时长（主线程心跳续期/主循环拍顶都
  `notifyRenewed`/`notifyProgress`）；静默 < `intervalMs` → 不碰库（零写锁争用）；≥ `intervalMs` →
  代续期 `renewWriterFence(db, expected, ttlMs)`——**判据单源不改**（token/leaseId/not-released/not-expired）。
  **静默锚 = `max(上次续期, 上次拍顶进度)`**（task-187 修正；`docs/quality/event-loop-stall-bound.md` §8.2）：
  旧口径只看续期——主循环在转、仅心跳续期迟滞（瞬时失败重试退避）> intervalMs 时也代续期一次（无害但误报
  「主线程静默 40s」）。进度即活性：拍顶 `notifyProgress` 到得了 worker ⇒ 主线程定时器能触发 ⇒ 不是卡死。
- **宽限 = `2×TTL`**（`defaultFenceBackstopGraceMs`；生产 240s）是 worker 的**停续点**，不是围栏过期点：
  `now − lastProgressAt > graceMs` → 回传 `grace-exhausted` 一次并**停止代续期**；围栏再按 TTL 自然过期 →
  fail-closed 不降级。**可容忍卡顿 = 宽限 + TTL**（生产 240s+120s=**360s**；精确界：最后一次代续期落在
  ≤ grace，过期点 ∈ [grace+TTL−巡检周期, grace+TTL]）。主线程恢复（`notifyRenewed`）会重置耗尽态。口径取舍见 §10.5。
- **失败分类与心跳同口径**：瞬时类（无 `category`，如 BUSY——主线程若卡在写事务里持锁，worker 快速让路）→
  `transient` 限频回传；裁决类（`category`，如 `writer-fence-released`/被接管）→ `failed {name,category,
  subcause,detail,message}` → 主线程 `onError`（**同一终态路径**，daemon 走 error 停机）；worker 基础设施
  失败（起不来/开库失败/异常退出）→ 仅 `onInfra`，**兜底缺席、心跳照旧**（退回 task-178 行为）。
  **迟到裁决忽略**：主线程 `stop()` 之后到达的 `failed` 不再 `onError`——worker 可能卡在 busy 等待（主线程
  写事务持锁）后才见到 `released`，而停机收口本就要释放围栏；再回调会把优雅停机翻成 `stopReason='error'`。
- **锁文件镜像同步**（`refreshWriterLeaseMirror`，`writer-lease.ts`）：worker 每次代续期后以 `leaseId+pid`
  认主，原子换写 `<db>.writer.lock` 的 `expiresAt/fenceToken/ttlMs`（tmp→fsync→复核原文→rename）。否则卡顿期
  镜像陈旧 → 第二启动者按「TTL 过期」清掉**活写者**的锁、再进 `openLedger`/迁移（虽仍被 `claimWriterFence`
  以 `daemon_kv` 拒，但活写者的锁文件丢失且不自愈）。现在：第二启动者在锁层即被 `STALL/writer-lease-held` 拒
  （不建锁、不开库），活锁逐字保留；缺锁/他锁/IO 失败只回传 `lockMirrorRefreshed=false`（error 行留痕），
  围栏权威仍是 `daemon_kv`（§2）。配套：主线程句柄 `refresh/release` 对**同一 `leaseId`**（pid/owner/at 一致）
  的内容认主（旧口径「逐字等于本次写入」对无 `leaseId` 的旧式锁不变；他人锁/换手锁仍不删）。

### 10.2 装配（`apps/daemon/src/assembly/serve/lifecycle/fence-backstop.ts` + `run.ts`）
`attachFenceRenewBackstop({dbPath, grant: currentGrant(), intervalMs: heartbeat.intervalMs, onError})`：
心跳 `onRenewed → notifyRenewed`、主循环拍顶 `notifyProgress`；心跳 `onLate` 接 `onLate`（§10.3）；
三处停机（启动失败/停机/restart-exit）同步 `backstop.stop()`。不变：契约/yaml/事件词零改动。

### 10.3 观测（加法字段/加法行）
- **续期滞后**（`heartbeat.ts` `attempt()`）：`lateMs = now − lastRenewAt > TTL/2` → **续期之前**回调
  `onLate({lateMs, thresholdMs, lastRenewAt, now})`（解卡首拍的第一手证据，先于续期成败）；回调异常只吞不改状态机。
  行：`[fence-heartbeat] 续期滞后 Xms（>TTL/2=Yms；上次续期 ISO，本次 ISO）——截至本行主线程已派发的 worker 代续期回传 N 次（卡顿期回传尚在 port 排队、本行先派发，N 常为 0；实际次数见紧随的 worker 代续期行/healthz fence.workerRenewCount）[, 宽限已耗尽]`。
- **兜底行**：`[fence-backstop] worker 代续期（主线程静默 Xms；宽限 Yms）：renewSeq=… expiresAt=ISO`；
  `主线程静默超宽限…`（error 级）；`worker 代续期瞬时失败 …`；`兜底缺席（主线程心跳照旧，task-178 行为）：…`；
  `锁文件镜像未随代续期刷新（renewSeq=…；锁缺失/他锁/IO 失败）——围栏权威仍是 daemon_kv…`（error 级，仅镜像失败时）。
  **task-187**：前两行行尾附 ` 主线程最后活动位置=<段>@<ISO>（其后空档≈Kms）`——解卡后按触发条件 intervalMs
  回看主线程位置戳环（拍内各同步段入口落戳，`engine/tools/activity-point.ts`）取最大空档前的戳；定位不到如实打
  `未知（窗内无位置戳）`，不编位置。
- **loop-lag 盲区**（`lifecycle/loop-lag.ts`，studio-dev-785 采样器抽取）：旧实现翻窗在前、记漂移在后——解卡首拍
  翻掉旧窗并清零，进程随即退出，**123–133s 卡顿没留一行**。现：**先记后翻**；单次漂移 > 10s **立刻**打
  `[loop-lag] stall lagMs=N seq=M（…围栏续期同期停摆，见 fence-backstop）主线程最后活动位置=<段>@<ISO>（其后空档≈Kms）`
  并自成一窗；停机行附 `loop-lag 窗 max / 最近卡顿`（位置后缀 task-187，同上条口径；未知同打「未知」）。
- **healthz** 加法字段 `fence {ttlMs, renewCount, workerRenewCount, backstopReady, lastRenewedAt, ageMs, lateMs, graceExhausted}`
  （`backstopReady`=兜底 worker 已开库待命，false=拉起中或兜底缺席；不参与 ok 判定；旧探针忽略未知字段）。
  **task-187** 加法字段 `loop.lastStall {ms, at, seq, point, pointAt, gapMs}`（最近一次 >10s 卡顿与其卡点段；
  无卡顿不出现；`point=null`=窗内无位置戳；不参与 ok 判定）。

### 10.4 验证与变异
- `packages/store/test/v2/fencing/writer-fence-renew-backstop.test.ts`（真实 SQLite＋真实 worker；主线程
  `Atomics.wait` 真阻塞）：阻塞 > TTL（< 宽限）→ 代续期 ≥1、解卡后 `assertCurrent` 不抛；阻塞 > 宽限＋TTL →
  `grace-exhausted` 且 `writer-fence-expired`（fail-closed）；待命零续期；已 release → `failed`→`onError(STALL/writer-fence-released)`；
  库缺失 → `onInfra` 不建库；**`stop()` 后迟到 `failed` 忽略**（主线程侧连接持写锁让 worker 卡 busy，停机释放后才见到
  released → `errors=[]`）；**镜像同步**（阻塞 >TTL 后锁文件 `expiresAt` 仍 > now、第二启动者 `writer-lease-held`
  且活锁逐字保留；解卡后主线程 `renew()` 刷新镜像、`close()` 删锁）。确定性：阻塞前与等待就位期间持续
  `renew()+notifyRenewed`（TTL 与宽限时钟自阻塞起点计时，就位时延不再吃 TTL；5 路并行下 8/8 绿）。
- `apps/daemon/test/v2/serve/fence-backstop-wiring.test.ts`：装配面同一阻塞 → 心跳续期成功、无 onError、
  滞后行/代续期行/healthz 快照；**对照**：同一阻塞不接兜底 → `writer-fence-expired`（事故复现，证明绿来自兜底）。
- `writer-fence-heartbeat-late.test.ts`（时钟注入 130s 跃迁：先 onLate 后续期/onError）、`loop-lag-sampler.test.ts`
  （130s 立刻 stall 行；先记后翻；dispose 守卫）。
- **task-187**：backstop 用例 3b（TTL 60s／intervalMs 200ms，主线程只拍顶不续期 14 次 → 零代续期；回退只看续期 →
  5 次代续期红）；`engine/activity-point.test.ts`（最大空档/末戳即卡点/无戳 undefined/环形 256/latestStall 三态；
  去 ≥ 条件 → 红）；wiring 用例 1 加位置戳断言（去后缀 → 红）；`loop-lag-sampler` 5–6、`healthz-785` lastStall
  加法字段；localfile 盘 I/O 移出主线程与消除口径见 `event-loop-stall-bound.md` §8.3–8.5。
- 变异逐条转红后复原（sha256 核对）：worker 永不代续期（4 红）、去宽限（1 红）、loop-lag 回退先翻后记（1 红）、
  去 onLate（3 红）；返工：去 `stop()` 后迟到守卫（用例 6 红）、去 worker 侧镜像刷新（用例 7 红）。

### 10.5 TTL 口径
**TTL 保持 120s**：抬 TTL 只是把自停线往后挪，不是根因修复（根因 = `engine.tick()` 内同步段，见
`docs/quality/event-loop-stall-bound.md` 与事故记录「根因」节）。可容忍卡顿由**宽限 + TTL**（2×TTL+TTL=360s）
承载：宽限只是 worker 的停续点，最后一次代续期落在 ≤240s，围栏再活一个 TTL；guardian 杀线
（`intervalMs 10s + timeoutMs 30s`，5 败 ≈ 200s）在前——超过杀线的卡顿由 guardian 重启恢复，围栏在宽限后
按 TTL 过期——两条路径都 fail-closed，不产生双写者。**为何不改成「收尾短 TTL 续期」把过期点压回 240s**：
`renewWriterFence` 持久化 `ttlMs`，而主线程 `renew()` 的 TTL 取自 `latestGrant`（每次 `assertCurrent`/围栏写
都从持久态重新采纳，`ledger-guard.ts`）——短 TTL 会漏进主线程恢复后的首次续期（40s 心跳 > 10s TTL → 解卡即
自停，正是本事故类）；要安全实现必须改 `renewWriterFence` 判据（单源/安全面），超出本单范围。360s 只在
guardian 缺席时才有意义，且过期更晚仍是 fail-closed（`daemon_kv` 未过期 + pid 活 → 启动者一律被拒）。

### 10.6 `stop()` 退出确认（task-205 P2，加法）与收口边界登记
- **改动（加法，不改 daemon 调用点语义）**：`WriterFenceRenewBackstop.stop()` 由 `void` 改为 `Promise<boolean>`——
  resolve(true)＝worker **已退出**（其独立连接已关）；超 `stopTimeoutMs`（缺省 6000ms，覆盖一次 busy 等待 5000ms＋关库）
  仍未退出 resolve(false)；**从不 reject**；重复调用返回同一 Promise；`idleController`（无 worker）直接 resolve(true)。
  不 await 即原「即发即忘」语义（worker 与定时器均 `unref`，不拖住进程退出）——`run.ts` 三处停机调用点
  （启动失败／`stop()`／restart-exit）**本单未改、未 await**，停机时序不变。
- **为何加**：`stop` 即发即忘 ⇒ 主线程不知道 worker 连接何时关。worker 作为末连接 `close()` 时做 checkpoint，短暂持
  独占库文件锁；同进程内随即重开库（测试回看、CLI）会与之相撞（task-185／task-205 锁竞态类，见
  `event-loop-stall-bound.md` §10）。`await stop()` 给调用方一个**确定性**确认面，取代测试里的 `sleep` 等待。
- **验证**：backstop 用例 8——主线程先关库，`stop()` resolve(true) 后 `-wal`/`-shm` 已被 worker 的末连接关闭清掉
  （只读连接关库不删 WAL，故「删了」⇒  worker 读写连接已关）；幂等同一 Promise。**变异「stop 不确认」**（resolve 后不
  等 `exit`）→ 用例 8 红（`-wal` 仍在：`expected true to be false`），复原 sha256 核对。
- **是否在停机路径 `await stop()`——留 proposer 裁定（本单不改）**：收益＝关掉「锁文件镜像 rename 与主线程删锁」的微秒级
  TOCTOU、停机后不再有迟到的 `ready` 行；代价＝停机多等一次 worker 收口（待命态毫秒级；worker 卡 busy 时最坏
  `stopTimeoutMs` 6s，仍在停机总超时 15s 内），且 `run.ts` 已在 600 行尺寸线上、三处调用点为同步形态。
  若采纳：`stopRuntime` 内 `ledger.close()` 之前 `await fenceBackstop?.backstop.stop()`（只改 `withShutdownDeadline` 那一处即可覆盖
  优雅停机；启动失败／restart-exit 两处随后退出进程，worker 已 unref）。
- **已登记边界（不改）**：① `stoppedByUs` 只守 `failed`/`infra`/`exit`/`post`；迟到的 `ready`／`worker-renewed`／
  `grace-exhausted`／`transient` 仍会回调——实测停机后仍可能打印「worker 就位」行（观测噪声，无事实影响；围栏写有
  released 事务闸）。② 锁文件镜像 rename 与主线程删锁的微秒级 TOCTOU 仍在（生产由下一进程 pid 死亡接管；同进程连续
  启动靠 `await stop()` 关窗）。③ 用例 7 的 `sleep(150)` 仍保留（可后续换为 `await stop()`，本单不动既有用例）。
