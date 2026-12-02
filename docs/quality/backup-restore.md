# 平台备份与恢复（Taiga/Matrix/chatd/core；ops，2026-11-17；2026-11-20 M5-2 增无 Docker 支持与 core 事实源；2026-12-02 task-194 增异地副本 §八、再供给清单 §九、RPO §十）

> **状态（2026-11-24，M5-4a）**：Taiga/Matrix（Docker 栈）章节=历史归档，非新装默认路径；chatd/台账/公司
> 目录备份=现役默认（`--local-only`）。新装默认=localfile＋chatd 零 Docker（plan/08）；兼容键未删——回滚零成本。

> 制作人 2026-11-17 批准「Taiga/Matrix 每日自动备份」。执行体=`scripts/ops/platform-backup.sh`；
> 计划任务草案=`scripts/ops/io.studionext.platform-backup.plist`（每日 04:30；安装由 Lead/ops 在窗口执行）。
> 备份目录缺省 `$HOME/backups/studio-next`（生产建议显式用 `--backup-dir` 或 `PLATFORM_BACKUP_DIR` 指向备份盘 `<backupDir>`）。

## 1. 产物与命名

| 产物 | 内容 | 权限 |
|---|---|---|
| `taiga-pg-<YYYYMMDD-HHMMSS>.sql.gz` | `pg_dumpall -U taiga` 全库（cluster dump，含 taiga DB） | 600 |
| `taiga-pg-<...>.err` | pg_dumpall stderr（成功时 0B 也保留，便于排查） | 600 |
| `matrix-hs-<...>.db.gz` | Synapse `/data/homeserver.db` 的 SQLite backup API 快照（`integrity_check=ok`），gzip | 600 |
| `matrix-config-<...>.tgz` | `/data/homeserver.yaml`、`localhost.log.config`、**`localhost.signing.key`**（含密钥，勿外发） | 600 |
| `chatd-<slug>-<...>.db.gz` | 公司 chatd SQLite 在线备份（`.backup`＋integrity_check；M4.5；缺库=SKIP） | 600 |
| `core-platform-<slug>-<...>.tgz` | `<companyDir>/platform` jsonl 树整树 tar（保留 `platform/` 相对结构；M5-2 第二刀；缺目录=SKIP） | 600 |
| `core-ledger-<slug>-<...>.db.gz` | `<companyDir>/ledger.sqlite` 台账在线备份（`.backup`＋integrity_check；M5-2 第二刀；缺文件=SKIP） | 600 |
| `core-company-<slug>-<...>.tgz` | `<companyDir>/company` 公司 git 目录整树 tar（M5-2 第二刀；缺目录=SKIP） | 600 |
| `backup.log` | 每次运行的 START/OK/FAIL/SUMMARY（JSON行）文本日志 | 600 |
| `.platform-backup-manifest` | 本脚本产物清单（epoch\|文件名）；保留策略只依据此清单 | 600 |

## 2. 校验（脚本内已做；人工复核同法）

```sh
gzip -t taiga-pg-*.sql.gz
gzip -dc taiga-pg-*.sql.gz | wc -l          # 真机 ~52k 行；0=失败
gzip -t matrix-hs-*.db.gz
tar -tzf matrix-config-*.tgz                # 应含 homeserver.yaml/signing key/log config
tar -tzf core-platform-*.tgz                # 应以 platform/ 开头（M5-2 第二刀）
gzip -t core-ledger-*.db.gz && tar -tzf core-company-*.tgz  # 后者应以 company/（含 .git/）开头
ls -l backup.log                            # 末尾 SUMMARY {"ok":true,...}
```

## 3. 保留策略

- 默认保留 **最近 7 天**；仅删除 `.platform-backup-manifest` 中记录的产物（按 manifest 记录的 epoch 判定），
  **绝不删除非本脚本产物**（人工备份/其它文件不动）。
- 同一天重复跑安全（新时间戳产物；manifest 追加）；并发由 `<backupDir>/.platform-backup.lock` 原子目录锁 +
  pid 存活检测阻止；崩溃残留死 pid 锁下一次自动清理。
- 失败时保留 `.err`/部分产物供排查，脚本非零退出（不静默）。

## 4. 计划任务（launchd 草案）

```sh
# 1) 部署/安装脚本后（__REPO__ = 部署树路径，__BACKUP_DIR__ = 备份目录）
sed -e 's#__REPO__#<部署树路径>#g' \
    -e 's#__BACKUP_DIR__#<backupDir>#g' \
  scripts/ops/io.studionext.platform-backup.plist > ~/Library/LaunchAgents/io.studionext.platform-backup.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.studionext.platform-backup.plist
launchctl print gui/$(id -u)/io.studionext.platform-backup | grep -E 'state|last exit'  # 核对
# 2) 手动触发一次（安装后立即验证）
launchctl kickstart -k gui/$(id -u)/io.studionext.platform-backup
tail -20 <backupDir>/backup.log
```

- `StartCalendarInterval` = 每日 **04:30**（本地时区；Mac 休眠错过时 launchd 在唤醒后补跑一次）。
- 卸载：`launchctl bootout gui/$(id -u)/io.studionext.platform-backup`；不删历史备份。

## 5. 恢复步骤

### Taiga（破坏性；先二次备份当前库）

1. 选目标 `taiga-pg-<ts>.sql.gz`，`gzip -t` 通过；核对大小/行数（或与同日 `backup.log` 的 SUMMARY 对账）。
2. 维护窗口：停 Taiga 应用/worker（保留 DB 容器）；对当前 DB 做一次额外备份（`pg_dumpall`）并记录。
3. 恢复 cluster：
   ```sh
   gzip -dc taiga-pg-<ts>.sql.gz | docker exec -i taiga-docker-taiga-db-1 psql -U taiga -d postgres
   ```
   （`pg_dumpall` 输出含 role/DB 创建；若目标库已存在，按 dump 顺序可能需先落新 volume/清库——恢复演练前先 `pg_dumpall` 当前态并保留）
4. 启动 Taiga 应用/worker，核对数据库版本/项目/成员；失败按二次备份回滚。

### Matrix（Synapse）

1. 选 `matrix-hs-<ts>.db.gz` + `matrix-config-<ts>.tgz`；`gzip -t`/`tar -tzf` 通过；signing key 必须与备份时一致（否则客户端会验签失败）。
2. 维护窗口停 Synapse（保留容器）；对当前 `/data/homeserver.db` 做副本。
3. 恢复：
   ```sh
   gzip -dc matrix-hs-<ts>.db.gz > /tmp/homeserver.db.restore
   docker cp /tmp/homeserver.db.restore matrix-synapse:/data/homeserver.db
   docker exec matrix-synapse chown <uid>:<gid> /data/homeserver.db   # 与容器内原属主一致
   tar -xzf matrix-config-<ts>.tgz -C /tmp/matrix-config-restore
   # 核对 homeserver.yaml 后按需 docker cp 回 /data；signing key 权限 600
   ```
4. 启 Synapse；核对 `/health`、联邦/消息/成员；失败恢复当前副本。

> **安全**：备份含 Taiga 业务数据、Matrix 消息 DB 与 signing key；`matrix-config-*.tgz`/DB 均 600，备份目录建议 700；
> 不提交 git、不发外网、不做云同步。恢复演练每季度一次，演练后记录到台账。

## 6. 失败处置

- 脚本非零退出：看 `<backupDir>/backup.log` 的 `FAIL` 行与对应 `.err`；修复后重跑（同一天安全）。
- 容器未运行/`docker exec` 失败：先检查 Docker Desktop/容器状态（不要盲目重启 Docker——见 docs/90 平台事故记录）；
  备份任务失败不会修改既有备份；Lead 按告警处置并登记。
- `gzip -t`/行数/size 失败：产物视为不可用，不要用于恢复；保留现场并重跑。
- launchd `last exit` 非 0：`launchctl print ...` + `backup.launchd.err` 排查；必要时 `bootout` 后重新 `bootstrap`。

## 7. 无 Docker 部署（M5-2 第一刀，2026-11-20）

背景：Docker Desktop 已弃用（外部盘重挂导致存储层 EIO，Taiga/Matrix 容器损坏且不再使用）；
备份脚本自 2026-11-20 起支持无 Docker 环境，计划任务无需重装或改动。

### 7.1 触发方式

| 方式 | 语义 |
|---|---|
| **自动探测（默认）** | docker CLI 缺失，或 `docker info` 失败（daemon 未装/未运行/不可达）→ 视为不可用 |
| **显式 `--skip-docker`** | 操作者强制跳过（适用于 docker info 可通但容器已弃用/损坏的机器）；计划任务在 ProgramArguments 追加 `<string>--skip-docker</string>` 即可 |

判定为「不可用/跳过」时：

- Taiga、Matrix DB、Matrix-config 三段 **SKIP**：不备份、**不算失败**；`backup.log` 逐段明报
  `SKIP <段名> reason=docker-unavailable`（显式标志为 `reason=skip-docker-flag`）；
- SUMMARY JSON 记 `"docker":{"skipped":true,"reason":"...","sections":["taiga","matrix","matrix-config"]}`；
- **chatd 段照常**（`--chatd-db`/`PLATFORM_BACKUP_CHATD_DBS` 的在线 `.backup`→integrity_check→gzip 600）；
  manifest 与 7 天保留策略照旧（只清理本脚本 manifest 记录的产物）；
- 退出码以 chatd/其余面为准：chatd 成功=0；**Docker 不可用本身不产生非零退出**。

docker 可用且未显式跳过时，行为与原版逐字节一致（docker preflight 失败——CLI 在但容器未运行——仍按 §6 fail）。

### 7.2 巡检口径

```sh
# 不可用日的正常形态：三行 SKIP + chatd OK + SUMMARY ok:true
grep -E 'SKIP (taiga|matrix|matrix-config)' <backupDir>/backup.log | tail -3
tail -1 <backupDir>/backup.log        # SUMMARY 应含 "docker":{"skipped":true,...} 且 ok:true
ls <backupDir>/chatd-*.db.gz          # chatd 产物照常产出
```

- 长期无 Docker 的机器：SKIP 行是**预期常态**，不是告警；异常=非零退出或 SUMMARY `ok:false`。
- 恢复 Taiga/Matrix 数据（§5）仍用历史备份；`docker` 命令面仅恢复演练时需要。
- 若 `docker info` 挂起（罕见，损坏 VM 极端态）：显式加 `--skip-docker` 绕过探测。

### 7.3 core 事实源备份（M5-2 第二刀，2026-11-20）

背景：Docker 退役后，生产自研事实源全在外部数据盘（单点）——`<companyDir>/platform`（单子平台
jsonl 树）、`<companyDir>/ledger.sqlite`（SQLite 台账）、`<companyDir>/company`（公司 git 目录，
daemon 唯一写入者）。本刀起随每日任务逐公司备份三面：

| 面 | 产物 | 方式 |
|---|---|---|
| platform | `core-platform-<slug>-<ts>.tgz` | `tar -czf - -C <companyDir> platform`（保留 `platform/` 相对结构） |
| ledger.sqlite | `core-ledger-<slug>-<ts>.db.gz` | `sqlite3 .backup` 在线热备 → `integrity_check=ok` → gzip（与 chatd 同法） |
| company | `core-company-<slug>-<ts>.tgz` | `tar -czf - -C <companyDir> company`（git 目录整树） |

- `<slug>` = 公司目录名（如 `studio-dev`）；**缺目录/缺文件=SKIP 不算失败**（该公司未部署该面
  是正常态），SUMMARY 记 `core.skipped`；**同一 run 两个不同目录同名（同 slug 冲突）=用法错
  exit 2**，绝不静默覆盖。
- 三面产物全 600、入同一 `.platform-backup-manifest`、同 7 天保留策略；SUMMARY 增
  `"core":{"backed":N,"skipped":M}`；退出码不受 SKIP 影响。
- 指定公司：`--core-company <companyDir>`（可重复）或 env `PLATFORM_BACKUP_CORE_COMPANIES`
  （冒号分隔多公司目录；与 flag 合并去重）。

安装侧提示（已装 launchd 实例**不重装**，改参数后 `bootout`+`bootstrap` 生效）：在 ProgramArguments
的脚本参数后追加（每公司一条）：

```xml
<string>--core-company</string><string>&lt;companyDir&gt;</string>
```

巡检与恢复（示意；恢复 ledger 前先停 daemon，恢复后对账台账事件数）：

```sh
ls <backupDir>/core-*.tgz <backupDir>/core-*.db.gz    # 巡检：core 产物照常产出
tar -xzf core-platform-<slug>-<ts>.tgz -C <companyDir>   # 回 platform/（相对结构直落）
gzip -dc core-ledger-<slug>-<ts>.db.gz > <companyDir>/ledger.sqlite
tar -xzf core-company-<slug>-<ts>.tgz -C <companyDir>   # 回 company/ git 目录
```


## 七、无 Docker/外置盘部署的 TCC 要点（2026-11-21 增补）

- 备份计划任务**不能**由 launchd 直接 `/bin/bash` 启动：bash/sqlite3 子进程无外置卷 TCC 授权，`sqlite3 .backup` 失败（实测 `FAIL chatd ... .backup 失败`）。
- 修法同 profit daemon：**launchd → node（FDA）→ spawn('/bin/bash',[script,...])**，见 `scripts/ops/backup-wrapper.mjs`；plist ProgramArguments = node + wrapper + 脚本实例路径。
- 首跑核对（2026-11-21 06:17）：`SUMMARY ok:true, docker.skipped=true, chatd.backed=1, core.backed=3, durationMs=56000`（Docker 已退役，SKIP 属预期）。

## 八、异地副本（task-194 P1；GOV-04 演练缺口 G1；2026-12-02）

执行面 `scripts/ops/backup-offsite.sh`，由 `platform-backup.sh` 在**保留策略之后**调用（亦可独立重跑补齐）。
范围＝核心四类产物 `core-platform|core-ledger|core-company-<slug>-<ts>.*`、`chatd-<slug>-<ts>.db.gz`；
Taiga/Matrix 历史产物与 `matrix-config-*.tgz`（含 signing key）**不同步**（不把密钥再扩散一份）。

| 面 | 口径 |
|---|---|
| 配置 | `platform-backup.sh --offsite-dir DIR` 或 env `OFFSITE_BACKUP_DIR`（**已挂载的第二位置**：另一块物理盘 / NAS 挂载点，**须预先存在、脚本不自动创建**）；与备份目录同目录/互相嵌套/**同设备号**（`stat -f %d`，兄弟目录亦然；dst 不存在时取最近存在的祖先）＝用法错 exit 2（同盘「异地」是伪副本）；dst 不存在/非目录（未挂载）＝`FAIL dst 不存在或非目录`、exit 1——不在本机盘建空目录伪报 ok |
| 复制 | 只认本地 `.platform-backup-manifest` 内条目；逐件 src sha256 → cp 到 `.offsite-tmp.*` → **副本 sha256 相等才 rename 落位**（原子，半成品永不出现在正式名下）→ 600。dst 已有同名：sha256 相等＝已同步跳过（幂等、可重跑补齐）；**不等＝不覆盖、记 FAIL**（介质/传输损坏或外来同名文件，交人判） |
| 清单/保留 | 异地 `<dst>/.platform-backup-offsite-manifest`（`epoch|name|sha256`，600）；保留＝同 `--keep-days`、**只删清单内且命名匹配**的产物；非脚本文件一律不动 |
| 失败 | 单件失败不中断其余件（最大化受保护集）；`backup.log` `FAIL offsite rc=N`、SUMMARY `ok:false`、**退出码 1 → launchd `last exit code` 非 0**；WARN/FAIL 行同时进 `backup.launchd.err`。本地已校验产物不受影响 |
| 未配置 | `backup.log` + stderr `WARN offsite not-configured`、SUMMARY `offsite:{"configured":false,"skipped":true,"reason":"not-configured"}`——**明示跳过，不算成功**；退出码仍以本地备份为准 |
| 目标端复核 | `backup-offsite.sh --src <backupDir> --dst <dst> --verify-only`：按异地清单逐件复算 sha256，任一缺失/不符 exit 1（演练/巡检用） |

```sh
# 安装（Lead/ops 窗口执行；本次未动现役实例）：已装 plist 的 ProgramArguments 追加
#   <string>--offsite-dir</string><string>&lt;第二位置&gt;</string>
# 前提：异地盘已挂载且目录已手工建好（脚本不再 mkdir -p；未挂载＝FAIL offsite rc=1，不落本机盘）。
#   现役实例跑 ~/Library/Application Support/StudioNext/bin/ 下的手工副本（不经 deploy.mjs）——
#   backup-offsite.sh 必须随同手工落入 bin/（与 platform-backup.sh 同目录），否则每日
#   `FAIL offsite 执行面缺失` exit 1；异地盘首跑的 TCC 授权需在窗口内实跑验证（§七同理）。
# 首跑/补齐（不等 04:30）：
/bin/bash scripts/ops/backup-offsite.sh --src <backupDir> --dst <第二位置> [--dry-run]
tail -5 <backupDir>/backup.log        # 期望 OFFSITE offsite OK copied … ×N + SUMMARY offsite ok:true
/bin/bash scripts/ops/backup-offsite.sh --src <backupDir> --dst <第二位置> --verify-only
```

SUMMARY 新增 `offsite` 段：`{"configured":true,"ok":true,"synced":N,"alreadySynced":N,"missing":N,"failed":N,"retentionDeleted":N,"keepDays":7}`。
成本：复制＝读+写各一份保留窗内集合（现 1.8G）＋ sha256 复算；磁盘级约 10–30s（首次全量），之后只增量。
边界：只认挂载路径，不内置网络传输；跨机（restic/rclone over ssh、对象存储）见 §十 建议；
异地盘若与本地同机箱/同电源，仍不覆盖「整机失窃/火灾」场景——RPO 承诺按实际拓扑声明。
**异地清单不与本地对账**：两侧 manifest 互不比对，异地中断期间本地保留段删掉的产物其副本**永久缺失且无 WARN**
（中断超 keep-days 即发生）；只有 `--verify-only`（仅按异地清单）或人工对账能发现。
测试：`node --test scripts/ops/backup-offsite.test.mjs`（成功/幂等补齐/sha 不符不覆盖/复制失败回退/保留/verify-only/未配置 WARN/接入 FAIL/同盘伪异地/dst 未预先存在/路径穿越守卫，12 例；正向用例的 dst 须落在与 tmpdir 不同设备的卷——取仓根所在卷 `node_modules/.cache`，同设备机器上显式失败不 skip）。

## 九、密钥 / 运行配置再供给清单（GOV-04 演练缺口 G3；不含任何真实值）

备份集（§1）只含**数据面**（ledger/company/platform/chatd）；下列**密钥与运行配置不在备份集**，
整机重建时须从各自来源再供给。权限列＝guardian/守护进程的 fail-closed 要求（演练 §十一 D3 实测 0644 被拒）。

| # | 项 | 位置（占位） | 来源 / 再供给 | 权限 | 备注 |
|---|---|---|---|---|---|
| K1 | daemon 凭据文件 | `<companyDir>/credentials/daemon.env`（guardian `daemon.envFile`） | 密码管理器 / 秘密源（ops 持有）；逐键 `KEY=VALUE` | **0600** | 键名：`STUDIO_GATEWAY_SECRET`（网关签根：**换值＝历史网关签名/在途 wkey 全部失效**，优先原值恢复）、Taiga/Matrix 口令（Docker 退役后可选）、各 executor 供应商 API key、面板 producer token。**值不入文档/日志/台账/公司 git** |
| K2 | kimi token 文件 | `STUDIO_KIMI_TOKEN_FILE` 指向 | `scripts/ops/kimi-token-refresh.mjs` 重新登录刷新 | 0600 | 可再生；丢失只需重登 |
| K3 | 根授权包（可选） | `STUDIO_ROOT_DELEGATION_FILE` | ops 签发 JSON 授权包 | 0600 | 未启用可略 |
| K4 | executor CLI 登录态 | 各 CLI 自己的 home（dsh 隔离 home 见 agent.yaml） | 各 CLI 重新登录 | 按 CLI | 不在备份集；重建机逐个登录 |
| K5 | Matrix signing key（历史） | `matrix-config-<ts>.tgz`（**在备份集**） | 备份集解出 | 600 | 备份集内唯一含密钥的产物——异地/外发须加密处置 |
| C1 | daemon 运行配置 | `<companyDir>/daemon.yaml`（guardian.command 参数） | ops 维护的副本（git 外）；`db/platform/company/companyDir/rootDir` 等 | 644 | 不在备份集（core 三面不含它）；路径值随机器改写 |
| C2 | executor 注册 | `<home>/.config/studio-next/agent.yaml` | ops 副本；schema=`packages/adapters/src/agentconfig.ts`（只认 `executors:` 段） | 644 | 不含密钥 |
| C3 | 模型三档/角色/价目 | `<home>/.config/studio-next/models.yaml` | ops 副本（docs/17-§4：`tiers`/`roles`） | 644 | 不含密钥；改动走批示 |
| C4 | 看护配置 | `<home>/.config/studio-next/guardian.json` | ops 副本；`daemon.cwd/command/envFile/preflight`、`health.url`、`paths.logDir/alertsFile` | 0600 | 787 后**不含 inline secret**（inline env 仅非敏感键） |
| C5 | 巡检看护配置 | `<home>/.config/studio-next/infra-watchdog.json` | ops 副本 | 0600 | 告警面 |
| C6 | 计划任务 | `~/Library/LaunchAgents/io.studionext.{daemon,platform-backup,infra-watchdog,panel,overview,portal,…}.plist` | 仓内草案 `scripts/ops/io.studionext.platform-backup.plist` 等＋`sed` 占位 | 644 | 安装＝`launchctl bootstrap`（窗口内） |
| C7 | 部署树 | `<deploy>`（git checkout 稳定 tag ＋ `node_modules` ＋ `.deploy-state.json`） | `git clone` → checkout tag → `bun install --frozen-lockfile` → `node scripts/ops/deploy.mjs check` | — | 回滚对象＝上一稳定 tag（gov04 §4 已验） |
| C8 | 运行时 | Node（`engines >=24`；生产 guardian 实测 25.x）、bun、git、sqlite3 CLI | 本机包管理器 | — | 升级前同版本 verify:v2（AGENTS §三） |
| C9 | 身份注入文件 | `STUDIO_NEXT_INSTRUCTIONS` 指向的文件 | **daemon 自生成**（instructions-store） | 0600 | 无需再供给 |

**恢复顺序（整机重建）**：C8 运行时 → C7 部署树 → 停 daemon 前提下恢复数据面（§5/§6：company git → platform → `ledger.sqlite` → `chat.db`）→ C1–C5 配置落位（路径按新机改写）→ K1–K4 密钥再供给（0600）→ C6 plist 落位但**先不 bootstrap** → guardian preflight / `deploy.mjs check` 过 → bootstrap → `healthz` 核对 pid/tick/`chain.events` 与备份 SUMMARY 对账 → 再接 C6 其余常驻项。
最小重建＝K1＋C1＋C4＋C6(daemon)＋C7＋数据面；缺任一项 guardian 启动即拒（fail-closed，不静默）。

## 十、RPO 上限与提速评估（GOV-04 演练缺口 G2）

**现状**：launchd 每日 04:30 一次 → **RPO 上限 24h**；若某日运行失败且无人察觉，上限退化为 48h＋（检测面见下）。
实测：12-02 备份 `durationMs=84000`，ledger 归档 218MB（解压 715MB），公司 43MB，平台 0.8MB，chatd 0.16MB；保留 7 天 1.8G。

| 面 | 可接受承诺（现） | 丢失后果 |
|---|---|---|
| 台账 ledger（events 事实源） | ≤24h | 事件链末段丢失——不可从别处重建（报表是投影可重建，事件不是） |
| 公司 git 目录 | ≤24h | ≤24h 的章程/人事/报表提交（daemon 唯一写入者，低频） |
| 平台 jsonl | ≤24h | ≤24h 的 done.json 等收割件 |
| chatd | ≤24h | 对话记录 |

**提速选项**（按成本递增）：

| 选项 | RPO | 改动 | 成本/风险 | 建议 |
|---|---|---|---|---|
| A. launchd `StartCalendarInterval` 改 4 条（00:30/06:30/12:30/18:30） | ≤6h | **只改 plist**，脚本零改动（保留按 epoch 自适应 28 份） | 每日 4×84s CPU（gzip 单核）＋读 2.8G/写 1G；`.backup` 期间 WAL 读锁数十秒（不阻塞写者，WAL 暂涨）；空间 1.8G→7.3G（本、异地各） | **推荐**：在异地盘就位后的窗口执行 |
| B. 关键表增量（WAL 增量/仅 events 追加段） | ≤1h | 新采集器＋链校验对账逻辑 | 事件链完整性依赖全链校验，增量拼接引入新失败面；收益低于 A 的性价比 | 不做（「不做什么」） |
| C. 压缩换 zstd（多线程） | 不改 RPO | 脚本压缩命令 | 消耗换 CPU 时间；与 gzip 兼容面要改校验步骤 | 待 A 落地后视耗时再议 |
| D. 跨机/对象存储（restic/rclone，加密） | 同 A | 下游同步 job＋仓库密钥 | 多一个凭据（入 §九 清单）；去重可抵空间 | 第二阶段 |

**检测面（与 RPO 同等重要）**：现 `infra-watchdog` 不看备份新鲜度；失败只落 `backup.log`/launchd `last exit`。
建议（未实施，立单）：watchdog 增「`backup.log` 最近 SUMMARY 超 26h 或 `ok:false` → alert」，否则「连续失败 N 日」无人知。

## 十一、再供给清单可执行性演练（2026-12-02 16:25 CST；只读；无真实值）

| 步 | 做什么 | 结果 |
|---|---|---|
| D1 | §九 各路径逐项 **stat（存在/权限/大小）**，不读内容 | K1 0600/494B、C1 644、C2 644、C3 644、C4 0600、C5 0600 —— 全部存在且与清单权限列一致 |
| D2 | C2/C3 用仓内 `yaml` 解析，只打印顶层键名 | `agent.yaml` ok（`executors`：dsh）；`models.yaml` ok（`tiers`：high/mid/low；`roles`）—— 可解析、键面与 docs/17-§4 一致 |
| D3 | 权限列可执行：`guardian.mjs validateConfig` 对夹具 env 文件 | 0600 → 通过并注入 env；0644 → `daemon.envFile 权限过宽（644；须 0600）` 拒绝（文案为节写、非逐字）—— fail-closed 成立 |
| D4 | 现役 launchd platform-backup 实例 `launchctl print`（只读） | 未含 offsite 参数（`last exit code = 0`）—— 与「本次不动生产配置」一致；安装待窗口 |

结论：清单路径/权限/恢复顺序与真机一致；未验证项＝整机重建本身（需独立机器，不在本时间盒）。
