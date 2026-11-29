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
  - 默认 `ttlMs = 30_000`（可由 `OpenLedgerWriterOptions.ttlMs` 配置）；`daemon serve` 在取得围栏后
    立即启动后台续期心跳 `startWriterFenceHeartbeat`（`packages/store/src/fencing/heartbeat.ts`，周期
    `max(25, floor(ttlMs / 3))`，默认 30s TTL 下每 10s 续期一次），并在拍前与拍间兜底复核。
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
     每个异步 `await`（含长拍）期间按 `TTL/3` 持续续期；任何续期失败立即停表并置 `stopReason='error'` fail-closed 停机退出，
     绝不无 fence 写入、不靠调大 TTL 掩盖竞态。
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

- **跟进（不阻断）**：上述 7 处直开面围栏化、`assertCurrent` 崩溃式接管测试加固、`writer-lease.ts` 陈旧头注更正、`reports-commit` 回执未知 ESCALATE 落盘——见任务板 task-170。
