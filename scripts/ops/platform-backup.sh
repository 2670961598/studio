#!/bin/bash
# platform-backup.sh —— Taiga/Matrix/chatd/core 每日备份（ops，2026-11-17 制作人批准计划任务；
#                        2026-11-19 M4.5 增 chatd SQLite 面；
#                        2026-11-20 M5-2 第一刀 增「无 Docker 环境」支持：--skip-docker + 自动探测；
#                        2026-11-20 M5-2 第二刀 增 core 自研事实源：--core-company 三面备份）
#
# 设计：
#   - Taiga：docker exec taiga-docker-taiga-db-1 pg_dumpall -U taiga | gzip → taiga-pg-<ts>.sql.gz
#   - Matrix：容器内 sqlite3 backup API 生成一致性快照 → docker cp → gzip matrix-hs-<ts>.db.gz；
#             另从 /data 打包 homeserver.yaml/signing key/日志配置 → matrix-config-<ts>.tgz（600）
#   - chatd（M4.5）：宿主机 <companyDir>/var/workbench/chat.db 用 sqlite3 在线 backup
#             （`.backup`，等价 Matrix 容器内做法——页级快照，热库/WAL 安全）→ 拷贝上
#             PRAGMA integrity_check → gzip chatd-<slug>-<ts>.db.gz（600）。**文件缺失=SKIP
#             不报错**（公司未装 sidecar/未初始化是正常态）；同一 run 同 slug 冲突才 fail。
#   - 每个产物 gzip -t / size / 行数 sanity；失败非零退出、保留 .err 日志；
#   - 保留最近 7 天**仅限本脚本清单**（manifest），绝不删除非本脚本产物；
#   - mkdir 原子锁 + pid 存活检测（同一天重复/并发安全）；日志+摘要 JSON 落 <backupDir>/backup.log。
#   - 无 Docker 环境（M5-2 第一刀）：`--skip-docker` 显式跳过；未传时**自动探测**——docker CLI
#     缺失 或 `docker info` 失败 → 视为不可用。不可用时 Taiga/Matrix/Matrix-config 段 SKIP
#     （日志明报 reason=docker-unavailable，计入 SUMMARY 的 docker.skipped；不算失败），
#     chatd 段/manifest/保留策略照常；docker 可用且未显式跳过 → 行为与原版逐字节一致
#     （docker preflight 失败仍 fail）。
#   - core 自研事实源（M5-2 第二刀，Docker 退役后生产事实源全在外部数据盘单点）：
#     `--core-company <companyDir>`（可重复；env PLATFORM_BACKUP_CORE_COMPANIES 冒号清单
#     合并去重）逐公司备份三面——
#       <companyDir>/platform     → tar（保留 platform/ 相对结构）→ core-platform-<slug>-<ts>.tgz
#       <companyDir>/ledger.sqlite→ sqlite3 .backup 热备 → integrity_check → gzip
#                                  → core-ledger-<slug>-<ts>.db.gz（与 chatd 同法）
#       <companyDir>/company      → tar（git 目录整树）→ core-company-<slug>-<ts>.tgz
#     产物全 600、入 manifest、同一 7 天保留策略；**缺目录/缺文件=SKIP 不算失败**（该公司
#     未部署该面是正常态）；slug=公司目录名；同一 run 两个不同目录同名（同 slug 冲突）=用法错
#     exit 2。SUMMARY 增 core 段（backed/skipped）。
#   - 异地副本（task-194 P1；GOV-04 演练缺口 G1）：`--offsite-dir DIR` / env OFFSITE_BACKUP_DIR
#     配置时，保留策略之后调同目录 backup-offsite.sh，把本地 manifest 内的核心产物
#     （core-platform|core-ledger|core-company / chatd）复制到第二位置并逐件 sha256 校验；
#     异地失败 → backup.log `FAIL offsite`、SUMMARY ok:false、**非零退出**（launchd last exit 可见）；
#     本地已校验产物不受影响。**未配置 → backup.log/stderr `WARN offsite not-configured`、
#     SUMMARY offsite.skipped=true（不算成功）**，退出码仍以本地备份为准。
#
# 用法：platform-backup.sh [--dry-run] [--skip-docker] [--backup-dir DIR] [--keep-days N] [--chatd-db <chat.db>]... [--core-company <companyDir>]... [--offsite-dir DIR]
#   环境：PLATFORM_BACKUP_DIR（缺省 $HOME/backups/studio-next；生产建议显式指向备份盘，如 <backupDir>）
#         PLATFORM_BACKUP_CHATD_DBS（冒号分隔多个 chat.db；与 --chatd-db 合并去重）
#         PLATFORM_BACKUP_CORE_COMPANIES（冒号分隔多个公司目录；与 --core-company 合并去重）
#         OFFSITE_BACKUP_DIR（异地副本目录；与 --offsite-dir 二者取其一即可）
#   退出：0=成功（未配置异地时=本地成功且 WARN 跳过异地）；1=备份/校验/锁/**异地副本**失败；2=用法错误。
set -euo pipefail
umask 077

BACKUP_DIR="${PLATFORM_BACKUP_DIR:-$HOME/backups/studio-next}"
KEEP_DAYS=7
DRY_RUN=0
SKIP_DOCKER=0
OFFSITE_DIR="${OFFSITE_BACKUP_DIR:-}"
TAIGA_DB_CONTAINER="taiga-docker-taiga-db-1"
MATRIX_CONTAINER="matrix-synapse"
# 异地副本执行面（与本脚本同目录的兄弟件；部署树整体分发，缺失而配置了异地=fail）
OFFSITE_SCRIPT="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)/backup-offsite.sh"

usage() {
  cat <<'USAGE'
用法：platform-backup.sh [--dry-run] [--skip-docker] [--backup-dir DIR] [--keep-days N] [--chatd-db <chat.db>]... [--core-company <companyDir>]... [--offsite-dir DIR]
  --dry-run        只打印将执行命令，不创建目录/不写备份/不取锁
  --skip-docker    跳过 Taiga/Matrix/Matrix-config 段（不备份、不算失败；chatd 照常）。
                   不传时自动探测：docker CLI 缺失 或 docker info 失败 → 视为不可用并同样 SKIP
  --backup-dir     备份目录（缺省 $PLATFORM_BACKUP_DIR 或 $HOME/backups/studio-next）
  --keep-days      保留天数（缺省 7；仅清理本脚本 manifest 记录的产物；异地副本同此值）
  --chatd-db       chatd SQLite 路径（可重复；缺省布局 <companyDir>/var/workbench/chat.db；
                   文件缺失=SKIP 不报错；建议每公司一条）
  --core-company   core 事实源公司目录（可重复；备份 <dir>/platform、<dir>/ledger.sqlite、
                   <dir>/company 三面；缺目录/缺文件=SKIP 不报错；同一 run 同 slug 冲突 fail）
  --offsite-dir    异地副本目录（已挂载的第二位置，须预先存在、不自动创建，与备份目录不同设备；缺省 env OFFSITE_BACKUP_DIR；未配置=WARN 跳过）：
                    保留策略后调 backup-offsite.sh 复制核心产物（core-*/chatd-*）并逐件 sha256 校验；
                    异地失败 → FAIL offsite + 非零退出（本地产物不受影响）
环境：PLATFORM_BACKUP_DIR、PLATFORM_BACKUP_CHATD_DBS（冒号分隔，与 --chatd-db 合并去重）、
      PLATFORM_BACKUP_CORE_COMPANIES（冒号分隔公司目录，与 --core-company 合并去重）、
      OFFSITE_BACKUP_DIR（异地副本目录）
USAGE
}

CHATD_DBS=()
CORE_COMPANIES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --skip-docker) SKIP_DOCKER=1; shift ;;
    --backup-dir) BACKUP_DIR="${2:-}"; shift 2 ;;
    --keep-days) KEEP_DAYS="${2:-}"; shift 2 ;;
    --chatd-db) CHATD_DBS+=("${2:-}"); shift 2 ;;
    --core-company) CORE_COMPANIES+=("${2:-}"); shift 2 ;;
    --offsite-dir) OFFSITE_DIR="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "platform-backup: 未知参数 $1" >&2; usage >&2; exit 2 ;;
  esac
done
case "$BACKUP_DIR" in '') echo "platform-backup: backup-dir 不能为空" >&2; exit 2 ;; esac
case "$KEEP_DAYS" in ''|*[!0-9]*) echo "platform-backup: keep-days 须为正整数" >&2; exit 2 ;; esac
[ "$KEEP_DAYS" -ge 1 ] || { echo "platform-backup: keep-days 须 >=1" >&2; exit 2; }

# —— chatd 库清单（M4.5）：--chatd-db 重复项 + env 冒号清单 → 合并去重校验 ——
NL=$'\n'
CHATD_SEEN=""
CHATD_DB_LIST=""
if [ -n "${PLATFORM_BACKUP_CHATD_DBS:-}" ]; then
  oldIFS=$IFS; IFS=:
  for d in $PLATFORM_BACKUP_CHATD_DBS; do CHATD_DBS+=("$d"); done
  IFS=$oldIFS
fi
for d in ${CHATD_DBS[@]+"${CHATD_DBS[@]}"}; do
  case "$d" in '') echo "platform-backup: --chatd-db 不能为空" >&2; exit 2 ;; esac
  case "$d" in /*) ;; *) echo "platform-backup: --chatd-db 须为绝对路径：$d" >&2; exit 2 ;; esac
  case "$CHATD_SEEN" in *"$d"$NL*) continue ;; esac
  CHATD_SEEN="$CHATD_SEEN$d$NL"
  CHATD_DB_LIST="$CHATD_DB_LIST$d$NL"
done

# —— core 公司清单（M5-2 第二刀）：--core-company 重复项 + env 冒号清单 → 合并去重校验 ——
# 同 slug 冲突（两个不同目录同名 → 三面产物名将互撞）：用法错 exit 2，绝不静默覆盖。
if [ -n "${PLATFORM_BACKUP_CORE_COMPANIES:-}" ]; then
  oldIFS=$IFS; IFS=:
  for d in $PLATFORM_BACKUP_CORE_COMPANIES; do CORE_COMPANIES+=("$d"); done
  IFS=$oldIFS
fi
CORE_SEEN=""
CORE_COMPANY_LIST=""
CORE_SLUG_SEEN=""
for d in ${CORE_COMPANIES[@]+"${CORE_COMPANIES[@]}"}; do
  case "$d" in '') echo "platform-backup: --core-company 不能为空" >&2; exit 2 ;; esac
  case "$d" in /*) ;; *) echo "platform-backup: --core-company 须为绝对路径：$d" >&2; exit 2 ;; esac
  while [ "$d" != "${d%/}" ]; do d="${d%/}"; done # 去尾斜杠规范化（/a/b/ 与 /a/b 视为同一路径）
  case "$d" in '') echo "platform-backup: --core-company 不能为根目录" >&2; exit 2 ;; esac
  case "$CORE_SEEN" in *"$d"$NL*) continue ;; esac
  CORE_SEEN="$CORE_SEEN$d$NL"
  slug="$(basename "$d")"
  case "$CORE_SLUG_SEEN" in
    *"$slug"$NL*) echo "platform-backup: --core-company 同 slug 冲突（两个公司目录同名 ${slug}）：$d" >&2; exit 2 ;;
  esac
  CORE_SLUG_SEEN="$CORE_SLUG_SEEN$slug$NL"
  CORE_COMPANY_LIST="$CORE_COMPANY_LIST$d$NL"
done

# —— Docker 可用性判定（M5-2 第一刀）：--skip-docker 显式跳过；否则自动探测 ——
# 不可用 ＝ docker CLI 缺失 或 docker info 失败（daemon 未装/未运行/不可达）。
# 不可用 → DOCKER_MODE=skip：Taiga/Matrix/Matrix-config 段 SKIP（reason 记日志/入 SUMMARY），
#           不算失败（chatd 备份照常，退出码以 chatd/其余面为准）；
# 可用且未显式跳过 → DOCKER_MODE=run：走原版 preflight（docker CLI/两容器不在即 fail）。
DOCKER_MODE="run"
DOCKER_SKIP_REASON=""
DOCKER_SKIP_DETAIL=""
docker_probe() {
  command -v docker >/dev/null 2>&1 || { DOCKER_SKIP_DETAIL="docker CLI 不在 PATH"; return 1; }
  docker info >/dev/null 2>&1 || { DOCKER_SKIP_DETAIL="docker info 失败（daemon 未运行/不可达）"; return 1; }
  return 0
}
if [ "$SKIP_DOCKER" = 1 ]; then
  DOCKER_MODE="skip"
  DOCKER_SKIP_REASON="skip-docker-flag"
  DOCKER_SKIP_DETAIL="显式 --skip-docker"
else
  docker_probe || { DOCKER_MODE="skip"; DOCKER_SKIP_REASON="docker-unavailable"; }
fi

TS="$(date +%Y%m%d-%H%M%S)"
TAIGA_GZ="${BACKUP_DIR}/taiga-pg-${TS}.sql.gz"
TAIGA_ERR="${BACKUP_DIR}/taiga-pg-${TS}.err"
MATRIX_TMP_DB="/tmp/matrix-hs-${TS}-$$.db"
MATRIX_GZ="${BACKUP_DIR}/matrix-hs-${TS}.db.gz"
MATRIX_CONFIG="${BACKUP_DIR}/matrix-config-${TS}.tgz"
LOCK_DIR="${BACKUP_DIR}/.platform-backup.lock"
MANIFEST="${BACKUP_DIR}/.platform-backup-manifest"
LOG="${BACKUP_DIR}/backup.log"

log_line() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }
fail() {
  log_line "FAIL $*"
  echo "platform-backup: FAIL $*" >&2
  exit 1
}

# chatd 库名 slug（M4.5）：<companyDir>/var/workbench/chat.db → <companyDir 名>（三层上溯）；
# 布局不符（直接指到别处）→ 中性名 chatd，绝不因命名猜错而 fail。
chatd_slug() {
  local slug
  slug="$(basename "$(dirname "$(dirname "$(dirname "$1")")")")"
  case "$slug" in ''|'.'|'/'|'var'|'workbench') echo chatd ;;
  *) echo "$slug" ;;
  esac
}

# chatd 单库在线备份（M4.5）：缺失 SKIP；sqlite3 .backup（页级快照，热库/WAL 安全）→
# 拷贝上 integrity_check → gzip 600 → manifest（与 Taiga/Matrix 同格式/同一保留策略）。
backup_chatd_db() {
  local db="$1" slug gz tmp size
  if [ ! -f "$db" ]; then
    log_line "SKIP chatd db=${db}（缺失=未安装/未初始化，不算失败）"
    echo "platform-backup: SKIP chatd ${db}（缺失）"
    CHATD_SKIPPED=$((CHATD_SKIPPED + 1))
    return 0
  fi
  command -v sqlite3 >/dev/null 2>&1 || fail "sqlite3 不在 PATH（chatd 备份需要）"
  slug="$(chatd_slug "$db")"
  gz="${BACKUP_DIR}/chatd-${slug}-${TS}.db.gz"
  tmp="${BACKUP_DIR}/.chatd-${slug}-${TS}-$$.db"
  [ -e "$gz" ] && fail "chatd ${slug} 目标已存在（同一 run 内同 slug 冲突）：${gz}"
  sqlite3 "$db" ".backup '${tmp}'" || { rm -f "$tmp"; fail "chatd ${slug} sqlite3 .backup 失败：${db}"; }
  [ -f "$tmp" ] || fail "chatd ${slug} .backup 未产出文件：${tmp}"
  [ "$(sqlite3 "$tmp" 'PRAGMA integrity_check;' 2>/dev/null)" = "ok" ] || { rm -f "$tmp"; fail "chatd ${slug} integrity_check 失败（备份副本损坏）"; }
  gzip -c "$tmp" > "$gz" || { rm -f "$tmp" "$gz"; fail "chatd ${slug} gzip 失败"; }
  rm -f "$tmp"
  gzip -t "$gz" || fail "chatd ${slug} gzip 校验失败：${gz}"
  chmod 600 "$gz"
  size="$(stat -f%z "$gz" 2>/dev/null || stat -c%s "$gz")"
  [ "$size" -gt 0 ] || fail "chatd ${slug} 备份为空：${gz}"
  printf '%s|%s\n' "$START_EPOCH" "$(basename "$gz")" >> "$MANIFEST"
  log_line "OK chatd slug=${slug} file=$(basename "$gz") size=${size} mode=600"
  echo "platform-backup: OK chatd slug=${slug} file=$(basename "$gz") size=${size}"
  CHATD_BACKED=$((CHATD_BACKED + 1))
}

# core 单公司三面备份（M5-2 第二刀）：platform/company → tar.gz（保留相对结构）；
# ledger.sqlite → sqlite3 .backup 热备 → integrity_check → gzip（与 chatd 同法）。
# 缺目录/缺文件=SKIP 不报错；产物 600、入 manifest（与既有面同一保留策略）。
backup_core_company() {
  local dir="$1" slug tgz gz tmp size
  slug="$(basename "$dir")"
  # —— platform（单子平台 jsonl 树）——
  if [ -d "${dir}/platform" ]; then
    tgz="${BACKUP_DIR}/core-platform-${slug}-${TS}.tgz"
    [ -e "$tgz" ] && fail "core platform ${slug} 目标已存在（同一 run 内同 slug 冲突）：${tgz}"
    tar -czf "$tgz" -C "$dir" platform || { rm -f "$tgz"; fail "core platform ${slug} tar 失败：${dir}/platform"; }
    tar -tzf "$tgz" >/dev/null || { rm -f "$tgz"; fail "core platform ${slug} tgz 校验失败：${tgz}"; }
    chmod 600 "$tgz"
    size="$(stat -f%z "$tgz" 2>/dev/null || stat -c%s "$tgz")"
    [ "$size" -gt 0 ] || fail "core platform ${slug} 备份为空：${tgz}"
    printf '%s|%s\n' "$START_EPOCH" "$(basename "$tgz")" >> "$MANIFEST"
    log_line "OK core-platform slug=${slug} file=$(basename "$tgz") size=${size} mode=600"
    echo "platform-backup: OK core-platform slug=${slug} file=$(basename "$tgz") size=${size}"
    CORE_BACKED=$((CORE_BACKED + 1))
  else
    log_line "SKIP core-platform company=${dir}（目录缺失=该公司未部署该面，不算失败）"
    echo "platform-backup: SKIP core-platform ${dir}/platform（缺失）"
    CORE_SKIPPED=$((CORE_SKIPPED + 1))
  fi
  # —— ledger.sqlite（SQLite 台账；在线 .backup 页级快照，热库/WAL 安全）——
  if [ -f "${dir}/ledger.sqlite" ]; then
    command -v sqlite3 >/dev/null 2>&1 || fail "sqlite3 不在 PATH（core ledger 备份需要）"
    gz="${BACKUP_DIR}/core-ledger-${slug}-${TS}.db.gz"
    tmp="${BACKUP_DIR}/.core-ledger-${slug}-${TS}-$$.db"
    [ -e "$gz" ] && fail "core ledger ${slug} 目标已存在（同一 run 内同 slug 冲突）：${gz}"
    sqlite3 "${dir}/ledger.sqlite" ".backup '${tmp}'" || { rm -f "$tmp"; fail "core ledger ${slug} sqlite3 .backup 失败：${dir}/ledger.sqlite"; }
    [ -f "$tmp" ] || fail "core ledger ${slug} .backup 未产出文件：${tmp}"
    [ "$(sqlite3 "$tmp" 'PRAGMA integrity_check;' 2>/dev/null)" = "ok" ] || { rm -f "$tmp"; fail "core ledger ${slug} integrity_check 失败（备份副本损坏）"; }
    gzip -c "$tmp" > "$gz" || { rm -f "$tmp" "$gz"; fail "core ledger ${slug} gzip 失败"; }
    rm -f "$tmp"
    gzip -t "$gz" || fail "core ledger ${slug} gzip 校验失败：${gz}"
    chmod 600 "$gz"
    size="$(stat -f%z "$gz" 2>/dev/null || stat -c%s "$gz")"
    [ "$size" -gt 0 ] || fail "core ledger ${slug} 备份为空：${gz}"
    printf '%s|%s\n' "$START_EPOCH" "$(basename "$gz")" >> "$MANIFEST"
    log_line "OK core-ledger slug=${slug} file=$(basename "$gz") size=${size} mode=600"
    echo "platform-backup: OK core-ledger slug=${slug} file=$(basename "$gz") size=${size}"
    CORE_BACKED=$((CORE_BACKED + 1))
  else
    log_line "SKIP core-ledger company=${dir}（文件缺失=该公司未部署该面，不算失败）"
    echo "platform-backup: SKIP core-ledger ${dir}/ledger.sqlite（缺失）"
    CORE_SKIPPED=$((CORE_SKIPPED + 1))
  fi
  # —— company（公司 git 目录，daemon 唯一写入者的组织/人事/章程事实源）——
  if [ -d "${dir}/company" ]; then
    tgz="${BACKUP_DIR}/core-company-${slug}-${TS}.tgz"
    [ -e "$tgz" ] && fail "core company ${slug} 目标已存在（同一 run 内同 slug 冲突）：${tgz}"
    tar -czf "$tgz" -C "$dir" company || { rm -f "$tgz"; fail "core company ${slug} tar 失败：${dir}/company"; }
    tar -tzf "$tgz" >/dev/null || { rm -f "$tgz"; fail "core company ${slug} tgz 校验失败：${tgz}"; }
    chmod 600 "$tgz"
    size="$(stat -f%z "$tgz" 2>/dev/null || stat -c%s "$tgz")"
    [ "$size" -gt 0 ] || fail "core company ${slug} 备份为空：${tgz}"
    printf '%s|%s\n' "$START_EPOCH" "$(basename "$tgz")" >> "$MANIFEST"
    log_line "OK core-company slug=${slug} file=$(basename "$tgz") size=${size} mode=600"
    echo "platform-backup: OK core-company slug=${slug} file=$(basename "$tgz") size=${size}"
    CORE_BACKED=$((CORE_BACKED + 1))
  else
    log_line "SKIP core-company company=${dir}（目录缺失=该公司未部署该面，不算失败）"
    echo "platform-backup: SKIP core-company ${dir}/company（缺失）"
    CORE_SKIPPED=$((CORE_SKIPPED + 1))
  fi
}
cleanup() {
  local code=$?
  if [ -d "$LOCK_DIR" ] && [ "$(cat "$LOCK_DIR/pid" 2>/dev/null || true)" = "$$" ]; then rm -rf "$LOCK_DIR"; fi
  exit "$code"
}
trap cleanup EXIT

if [ "$DRY_RUN" = 1 ]; then
  printf '%s\n' "platform-backup dry-run：backupDir=${BACKUP_DIR} keepDays=${KEEP_DAYS} ts=${TS}"
  if [ "$DOCKER_MODE" = skip ]; then
    printf '  docker=SKIP reason=%s（%s）→ Taiga/Matrix/Matrix-config 段跳过：不备份、不算失败；chatd 照常\n' "$DOCKER_SKIP_REASON" "$DOCKER_SKIP_DETAIL"
  else
    cat <<EOF
  docker exec ${TAIGA_DB_CONTAINER} pg_dumpall -U taiga | gzip > ${TAIGA_GZ} 2> ${TAIGA_ERR}
  gzip -t ${TAIGA_GZ}; gzip -dc ${TAIGA_GZ} | wc -l
  docker exec -i ${MATRIX_CONTAINER} python3 - ${MATRIX_TMP_DB} (sqlite3 backup API + integrity_check)
  docker cp ${MATRIX_CONTAINER}:${MATRIX_TMP_DB} ${BACKUP_DIR}/matrix-hs-${TS}.db
  gzip ${BACKUP_DIR}/matrix-hs-${TS}.db; gzip -t ${MATRIX_GZ}
  docker exec ${MATRIX_CONTAINER} tar -czf - -C /data homeserver.yaml localhost.signing.key localhost.log.config > ${MATRIX_CONFIG}
  chmod 600 ${MATRIX_CONFIG}; tar -tzf ${MATRIX_CONFIG}
EOF
  fi
  cat <<EOF
  chatd(M4.5)：每库 sqlite3 <db> ".backup <tmp>" → integrity_check → gzip chatd-<slug>-${TS}.db.gz（600）；缺失=SKIP
  core(M5-2)：每公司 platform→tar(相对结构) / ledger.sqlite→".backup"→integrity_check→gzip / company(git)→tar（全 600；缺失=SKIP）
  retention: 仅删 ${MANIFEST} 中记录且 mtime 超过 ${KEEP_DAYS} 天的本脚本产物
EOF
  while IFS= read -r db; do
    [ -n "$db" ] || continue
    echo "  chatd db=${db} slug=$(chatd_slug "$db") → ${BACKUP_DIR}/chatd-$(chatd_slug "$db")-${TS}.db.gz$([ -f "$db" ] || echo '（缺失→SKIP）')"
  done <<< "$CHATD_DB_LIST"
  while IFS= read -r cdir; do
    [ -n "$cdir" ] || continue
    cslug="$(basename "$cdir")"
    pmiss=$([ -d "${cdir}/platform" ] || echo '（缺失→SKIP）')
    lmiss=$([ -f "${cdir}/ledger.sqlite" ] || echo '（缺失→SKIP）')
    cmiss=$([ -d "${cdir}/company" ] || echo '（缺失→SKIP）')
    echo "  core company=${cdir} slug=${cslug} platform→${BACKUP_DIR}/core-platform-${cslug}-${TS}.tgz${pmiss} ledger→${BACKUP_DIR}/core-ledger-${cslug}-${TS}.db.gz${lmiss} company→${BACKUP_DIR}/core-company-${cslug}-${TS}.tgz${cmiss}"
  done <<< "$CORE_COMPANY_LIST"
  # 异地副本计划（task-194）：未配置=WARN 跳过（明确、不算成功）；已配置=兄弟件 dry-run 逐件计划
  if [ -z "$OFFSITE_DIR" ]; then
    echo "  offsite: WARN not-configured（OFFSITE_BACKUP_DIR/--offsite-dir 未设→异地副本跳过，不算成功）"
  else
    echo "  offsite: ${OFFSITE_DIR}（keep-days 同上 ${KEEP_DAYS}；sha256 逐件校验；失败=FAIL+非零退出）"
    if [ -f "$OFFSITE_SCRIPT" ]; then
      "$OFFSITE_SCRIPT" --src "$BACKUP_DIR" --dst "$OFFSITE_DIR" --keep-days "$KEEP_DAYS" --dry-run | sed 's/^/    /' || echo "    offsite: dry-run 探测失败 rc=$?（正式运行将 FAIL）"
    else
      echo "    offsite: 执行面缺失 ${OFFSITE_SCRIPT}（正式运行将 FAIL）"
    fi
  fi
  exit 0
fi

mkdir -p "$BACKUP_DIR"
if [ "$DOCKER_MODE" = run ]; then
  command -v docker >/dev/null 2>&1 || fail "docker CLI 不在 PATH"
  docker inspect -f '{{.State.Running}}' "$TAIGA_DB_CONTAINER" 2>/dev/null | grep -q true || fail "Taiga DB 容器未运行：${TAIGA_DB_CONTAINER}"
  docker inspect -f '{{.State.Running}}' "$MATRIX_CONTAINER" 2>/dev/null | grep -q true || fail "Matrix 容器未运行：${MATRIX_CONTAINER}"
fi
# 原子目录锁（macOS bash 3.2 无 flock）；死 pid/异常残留锁自动清理一次
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  old_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
    fail "另一备份进程仍在运行（lock pid=${old_pid}）"
  fi
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR" || fail "无法获取备份锁：${LOCK_DIR}"
fi
printf '%s\n' "$$" > "$LOCK_DIR/pid"
touch "$MANIFEST"

START_EPOCH="$(date +%s)"
log_line "START ts=${TS} dir=${BACKUP_DIR} keepDays=${KEEP_DAYS}"

# —— Taiga / Matrix（DOCKER_MODE=run 才执行；skip 时整段跳过、不算失败） ——
if [ "$DOCKER_MODE" = run ]; then
# —— Taiga ——
if ! docker exec "$TAIGA_DB_CONTAINER" pg_dumpall -U taiga 2>"$TAIGA_ERR" | gzip > "$TAIGA_GZ"; then
  fail "Taiga pg_dumpall 失败（stderr=${TAIGA_ERR}）"
fi
gzip -t "$TAIGA_GZ" || fail "Taiga gzip 校验失败：${TAIGA_GZ}"
TAIGA_SIZE="$(stat -f%z "$TAIGA_GZ" 2>/dev/null || stat -c%s "$TAIGA_GZ")"
[ "$TAIGA_SIZE" -gt 0 ] || fail "Taiga 备份为空：${TAIGA_GZ}"
chmod 600 "$TAIGA_GZ"
TAIGA_LINES="$(gzip -dc "$TAIGA_GZ" | wc -l | tr -d ' ')"
[ "$TAIGA_LINES" -ge 1 ] || fail "Taiga dump 行数异常=0：${TAIGA_GZ}"
printf '%s|%s\n' "$START_EPOCH" "$(basename "$TAIGA_GZ")" >> "$MANIFEST"
touch "$TAIGA_ERR"; printf '%s|%s\n' "$START_EPOCH" "$(basename "$TAIGA_ERR")" >> "$MANIFEST"
log_line "OK taiga file=$(basename "$TAIGA_GZ") size=${TAIGA_SIZE} lines=${TAIGA_LINES}"

# —— Matrix DB（容器内 SQLite backup API，避免热拷 WAL） ——
if ! docker exec -i "$MATRIX_CONTAINER" python3 - "$MATRIX_TMP_DB" <<'PY'
import sqlite3, sys
src = sqlite3.connect('/data/homeserver.db')
dst = sqlite3.connect(sys.argv[1])
try:
    src.backup(dst)
    check = dst.execute('PRAGMA integrity_check').fetchone()
    if not check or check[0] != 'ok':
        raise SystemExit('integrity_check failed: %r' % (check,))
finally:
    dst.close(); src.close()
PY
then
  fail "Matrix sqlite backup API 失败（容器内 ${MATRIX_TMP_DB}）"
fi
docker cp "${MATRIX_CONTAINER}:${MATRIX_TMP_DB}" "${BACKUP_DIR}/matrix-hs-${TS}.db" >/dev/null || fail "docker cp Matrix 备份失败"
docker exec "$MATRIX_CONTAINER" rm -f "$MATRIX_TMP_DB" >/dev/null 2>&1 || true
gzip -f "${BACKUP_DIR}/matrix-hs-${TS}.db" || fail "Matrix gzip 失败"
gzip -t "$MATRIX_GZ" || fail "Matrix gzip 校验失败：${MATRIX_GZ}"
chmod 600 "$MATRIX_GZ"
MATRIX_SIZE="$(stat -f%z "$MATRIX_GZ" 2>/dev/null || stat -c%s "$MATRIX_GZ")"
[ "$MATRIX_SIZE" -gt 0 ] || fail "Matrix 备份为空：${MATRIX_GZ}"
printf '%s|%s\n' "$START_EPOCH" "$(basename "$MATRIX_GZ")" >> "$MANIFEST"
log_line "OK matrix file=$(basename "$MATRIX_GZ") size=${MATRIX_SIZE}"

# —— Matrix 配置（含 signing key，600；仅本地/勿外发） ——
if ! docker exec "$MATRIX_CONTAINER" tar -czf - -C /data homeserver.yaml localhost.signing.key localhost.log.config > "$MATRIX_CONFIG"; then
  rm -f "$MATRIX_CONFIG"
  fail "Matrix 配置打包失败"
fi
chmod 600 "$MATRIX_CONFIG"
tar -tzf "$MATRIX_CONFIG" >/dev/null || fail "Matrix 配置 tgz 校验失败"
CONFIG_SIZE="$(stat -f%z "$MATRIX_CONFIG" 2>/dev/null || stat -c%s "$MATRIX_CONFIG")"
[ "$CONFIG_SIZE" -gt 0 ] || fail "Matrix 配置备份为空"
printf '%s|%s\n' "$START_EPOCH" "$(basename "$MATRIX_CONFIG")" >> "$MANIFEST"
log_line "OK matrix-config file=$(basename "$MATRIX_CONFIG") size=${CONFIG_SIZE} mode=600"
else
  # 无 Docker（M5-2 第一刀）：三段 SKIP，明报 reason，计入 SUMMARY 的 docker.skipped；不算失败
  log_line "NOTE docker-skip reason=${DOCKER_SKIP_REASON} detail=${DOCKER_SKIP_DETAIL}（Taiga/Matrix/Matrix-config 段跳过，chatd 照常）"
  for sec in taiga matrix matrix-config; do
    log_line "SKIP ${sec} reason=${DOCKER_SKIP_REASON}"
    echo "platform-backup: SKIP ${sec} reason=${DOCKER_SKIP_REASON}"
  done
fi

# —— chatd SQLite（M4.5；宿主机在线 .backup；缺失=SKIP 不报错） ——
CHATD_BACKED=0
CHATD_SKIPPED=0
while IFS= read -r db; do
  [ -n "$db" ] || continue
  backup_chatd_db "$db"
done <<< "$CHATD_DB_LIST"

# —— core 事实源（M5-2 第二刀；platform/ledger.sqlite/company 三面；缺失=SKIP 不报错） ——
CORE_BACKED=0
CORE_SKIPPED=0
while IFS= read -r cdir; do
  [ -n "$cdir" ] || continue
  backup_core_company "$cdir"
done <<< "$CORE_COMPANY_LIST"

# —— 保留策略：仅清理 manifest 内、超过 KEEP_DAYS 的本脚本产物 ——
NOW="$(date +%s)"
KEEP_SECONDS=$((KEEP_DAYS * 86400))
TMP_MANIFEST="${MANIFEST}.tmp.$$"
DELETED=0
: > "$TMP_MANIFEST"
while IFS='|' read -r epoch name; do
  [ -n "${epoch:-}" ] || continue
  case "$name" in
    taiga-pg-*.sql.gz|taiga-pg-*.err|matrix-hs-*.db.gz|matrix-config-*.tgz|chatd-*.db.gz|core-platform-*.tgz|core-ledger-*.db.gz|core-company-*.tgz) ;;
    *) continue ;; # 非本脚本命名：保留（不写回清单）
  esac
  if [ $((NOW - epoch)) -gt "$KEEP_SECONDS" ]; then
    rm -f "${BACKUP_DIR}/${name}" && DELETED=$((DELETED + 1))
  else
    printf '%s|%s\n' "$epoch" "$name" >> "$TMP_MANIFEST"
  fi
done < "$MANIFEST"
mv "$TMP_MANIFEST" "$MANIFEST"
log_line "OK retention deleted=${DELETED} keepDays=${KEEP_DAYS}"

# —— 异地副本（task-194 P1；GOV-04 G1）：未配置=WARN 跳过（不伪成功）；配置=兄弟件复制+sha256；
#    失败=FAIL+SUMMARY ok:false+非零退出（本地已校验产物不受影响） ——
OFFSITE_JSON='{"configured":false,"skipped":true,"reason":"not-configured"}'
OFFSITE_RC=0
if [ -z "$OFFSITE_DIR" ]; then
  log_line "WARN offsite not-configured（OFFSITE_BACKUP_DIR/--offsite-dir 未设：异地副本未做，备份仍为本机单点——GOV-04 G1）"
  echo "platform-backup: WARN offsite not-configured（异地副本未做；配置 --offsite-dir 或 OFFSITE_BACKUP_DIR）" >&2
elif [ ! -f "$OFFSITE_SCRIPT" ]; then
  OFFSITE_RC=1
  log_line "FAIL offsite 执行面缺失：${OFFSITE_SCRIPT}（已配置 --offsite-dir=${OFFSITE_DIR}）"
  echo "platform-backup: FAIL offsite 执行面缺失：${OFFSITE_SCRIPT}" >&2
  OFFSITE_JSON="{\"configured\":true,\"ok\":false,\"error\":\"offsite-script-missing\"}"
else
  OFFSITE_OUT="${BACKUP_DIR}/.offsite-out.$$"
  set +e
  "$OFFSITE_SCRIPT" --src "$BACKUP_DIR" --dst "$OFFSITE_DIR" --keep-days "$KEEP_DAYS" > "$OFFSITE_OUT" 2>&1
  OFFSITE_RC=$?
  set -e
  while IFS= read -r oline; do [ -n "$oline" ] && log_line "OFFSITE ${oline}"; done < "$OFFSITE_OUT"
  grep -v '^offsite OK ' "$OFFSITE_OUT" >&2 || true   # WARN/FAIL 行进 launchd err（告警面）
  OFFSITE_LAST="$(tail -n 1 "$OFFSITE_OUT")"; rm -f "$OFFSITE_OUT"
  case "$OFFSITE_LAST" in
    '{'*) OFFSITE_JSON="{\"configured\":true,${OFFSITE_LAST#{}" ;;
    *) OFFSITE_JSON="{\"configured\":true,\"ok\":false,\"error\":\"no-summary\"}" ;;
  esac
  if [ "$OFFSITE_RC" -ne 0 ]; then
    log_line "FAIL offsite rc=${OFFSITE_RC}（本地备份产物完好；异地副本未完成——检查挂载/权限/空间后重跑 backup-offsite.sh）"
    echo "platform-backup: FAIL offsite rc=${OFFSITE_RC}（本地备份完好；异地副本未完成）" >&2
  fi
fi

END_EPOCH="$(date +%s)"
OK=true; [ "$OFFSITE_RC" -eq 0 ] || OK=false
if [ "$DOCKER_MODE" = run ]; then
SUMMARY="{\"ok\":${OK},\"ts\":\"${TS}\",\"backupDir\":\"${BACKUP_DIR}\",\"taiga\":{\"file\":\"$(basename "$TAIGA_GZ")\",\"size\":${TAIGA_SIZE},\"lines\":${TAIGA_LINES}},\"matrix\":{\"file\":\"$(basename "$MATRIX_GZ")\",\"size\":${MATRIX_SIZE}},\"matrixConfig\":{\"file\":\"$(basename "$MATRIX_CONFIG")\",\"size\":${CONFIG_SIZE}},\"chatd\":{\"backed\":${CHATD_BACKED},\"skipped\":${CHATD_SKIPPED}},\"core\":{\"backed\":${CORE_BACKED},\"skipped\":${CORE_SKIPPED}},\"offsite\":${OFFSITE_JSON},\"retentionDeleted\":${DELETED},\"durationMs\":$(((END_EPOCH - START_EPOCH) * 1000))}"
else
SUMMARY="{\"ok\":${OK},\"ts\":\"${TS}\",\"backupDir\":\"${BACKUP_DIR}\",\"docker\":{\"skipped\":true,\"reason\":\"${DOCKER_SKIP_REASON}\",\"sections\":[\"taiga\",\"matrix\",\"matrix-config\"]},\"chatd\":{\"backed\":${CHATD_BACKED},\"skipped\":${CHATD_SKIPPED}},\"core\":{\"backed\":${CORE_BACKED},\"skipped\":${CORE_SKIPPED}},\"offsite\":${OFFSITE_JSON},\"retentionDeleted\":${DELETED},\"durationMs\":$(((END_EPOCH - START_EPOCH) * 1000))}"
fi
log_line "SUMMARY ${SUMMARY}"
printf '%s\n' "$SUMMARY"
[ "$OK" = true ] || exit 1   # 异地副本失败：SUMMARY 已落盘（ok:false），非零退出供 launchd/巡检告警
