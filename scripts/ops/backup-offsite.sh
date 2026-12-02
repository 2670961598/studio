#!/bin/bash
# backup-offsite.sh —— 每日备份核心产物的异地副本（task-194 P1；GOV-04 演练缺口 G1，
#                      docs/quality/gov04-dr-drill-2026-12-02.md §7 G1／§8-1）
#
# 设计（与 platform-backup.sh 同一套纪律；由其在保留策略之后调用，亦可独立重跑补齐）：
#   - 输入 = 本地 <backupDir>/.platform-backup-manifest 内、命名匹配核心产物样的条目
#     （core-platform|core-ledger|core-company-<slug>-<ts>.*、chatd-<slug>-<ts>.db.gz）——
#     **只认 manifest**（本脚本家族产物）；目录里其它文件一律不读不写不删；
#   - 每件：src sha256 → cp 到 <dst>/.offsite-tmp.<pid>.<epoch>.tmp → 副本 sha256 相等才
#     rename 落位（原子；半成品永不出现在正式名下）→ chmod 600。dst 已有同名：sha256 相等=已同步
#     跳过（幂等，可重跑补齐）；**不等=不覆盖、记 FAIL**（传输/介质损坏或外来同名文件——交人判）；
#   - 异地清单 <dst>/.platform-backup-offsite-manifest（epoch|name|sha256，600）：保留策略与本地
#     一致（同 keep-days；只删本清单内且命名匹配的产物）；--verify-only 按清单在目标端复算 sha256；
#   - 失败：单件失败不中断其余文件（最大化受保护集），半成品即删；末尾 ok:false＋退出码 1；
#     调用方（platform-backup.sh）记 FAIL、SUMMARY ok:false、非零退出→launchd last exit 非 0；
#   - 用法错 exit 2：dst 与 src 同目录/互相嵌套、**同设备号**（`stat -f %d`：兄弟目录也在同一文件系统——
#     同盘「异地」是伪副本；dst 不存在时取最近存在的祖先）、相对路径、根目录。
#   - dst 须**预先存在**（已挂载的第二位置）：本脚本不 mkdir -p——未挂载时会在本机盘建空目录、
#     伪异地却 ok:true；dst 不存在/非目录 → FAIL exit 1，不落任何文件（--dry-run 只提示、仍 exit 0）。
#   - 范围：核心四类产物（ledger/company/platform/chatd）。Taiga/Matrix 历史产物与
#     matrix-config-*.tgz（含 signing key）**不同步**——不把密钥再扩散一份；需要时另行加密处置。
#   - 本脚本只认「已挂载的第二位置」（另一块盘 / NAS 挂载点）。跨机传输（restic/rclone over ssh）
#     属下游建议（gov04 §8-1），不内置网络面。
#
# 用法：backup-offsite.sh --src <backupDir> --dst <offsiteDir> [--keep-days N] [--dry-run] [--verify-only]
#   环境：OFFSITE_BACKUP_DIR（= --dst 缺省）；PLATFORM_BACKUP_DIR（= --src 缺省，同 platform-backup.sh）
#   退出：0=成功（含 dry-run / verify 通过）；1=复制/校验/保留失败；2=用法错误。
set -euo pipefail
umask 077

SRC="${PLATFORM_BACKUP_DIR:-$HOME/backups/studio-next}"
DST="${OFFSITE_BACKUP_DIR:-}"
KEEP_DAYS=7
DRY_RUN=0
VERIFY_ONLY=0
NL=$'\n'

usage() {
  cat <<'USAGE'
用法：backup-offsite.sh --src <backupDir> --dst <offsiteDir> [--keep-days N] [--dry-run] [--verify-only]
  --src          本地备份目录（含 .platform-backup-manifest；缺省 PLATFORM_BACKUP_DIR）
  --dst          异地目录（已挂载的第二位置，须预先存在、不自动创建；缺省 OFFSITE_BACKUP_DIR；
                 与 src 同目录/嵌套/同设备=用法错；不存在/非目录=FAIL exit 1）
  --keep-days    保留天数（缺省 7；与本地一致；仅清理异地清单记录且命名匹配的产物）
  --dry-run      只打印计划（copy/skip/missing/retention），不写不删
  --verify-only  不复制：按异地清单逐件复算 sha256，任一缺失/不符 exit 1
环境：OFFSITE_BACKUP_DIR、PLATFORM_BACKUP_DIR
USAGE
}
usage_error() { echo "backup-offsite: $*" >&2; usage >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC="${2:-}"; shift 2 ;;
    --dst) DST="${2:-}"; shift 2 ;;
    --keep-days) KEEP_DAYS="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --verify-only) VERIFY_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "backup-offsite: 未知参数 $1" >&2; usage >&2; exit 2 ;;
  esac
done
case "$SRC" in '') usage_error "--src 不能为空" ;; esac
case "$DST" in '') usage_error "未配置异地目录（--dst 或 OFFSITE_BACKUP_DIR）" ;; esac
for d in "$SRC" "$DST"; do
  case "$d" in /*) ;; *) usage_error "须为绝对路径：$d" ;; esac
done
case "$KEEP_DAYS" in ''|*[!0-9]*) usage_error "keep-days 须为正整数" ;; esac
[ "$KEEP_DAYS" -ge 1 ] || usage_error "keep-days 须 >=1"
for v in SRC DST; do
  while [ "${!v}" != "${!v%/}" ]; do printf -v "$v" '%s' "${!v%/}"; done # 去尾斜杠规范化
  case "${!v}" in '') usage_error "不能为根目录：$v" ;; esac
done

resolve_dir() { (cd -P "$1" 2>/dev/null && pwd -P) || return 1; }
# 设备号（同盘判定）：macOS `stat -f %d`；其它平台 `stat -c %d`。目录不存在时上溯最近存在的祖先。
dev_of() { if [ "$(uname -s)" = Darwin ]; then stat -f %d "$1"; else stat -c %d "$1"; fi; }
dev_of_nearest() {
  local p="$1"
  while [ ! -e "$p" ]; do [ "$p" != "/" ] || return 1; p="$(dirname "$p")"; done
  dev_of "$p"
}

if [ "$DRY_RUN" = 1 ]; then
  [ -d "$SRC" ] || { echo "offsite DRY src 不存在（正式运行将报错）：${SRC}"; exit 0; }
else
  [ -d "$SRC" ] || { echo "backup-offsite: src 不存在：${SRC}" >&2; exit 1; }
fi
SRC_R="$(resolve_dir "$SRC")" || { echo "backup-offsite: src 不可解析：${SRC}" >&2; exit 1; }
# dst 须预先存在（已挂载的第二位置）：不 mkdir -p——未挂载时在本机盘建空目录＝伪异地却 ok:true
if [ -d "$DST" ]; then
  DST_R="$(resolve_dir "$DST")" || { echo "backup-offsite: dst 不可解析：${DST}" >&2; exit 1; }
elif [ "$DRY_RUN" = 1 ]; then
  DST_R="$DST"; echo "offsite DRY dst 不存在（正式运行将 FAIL exit 1：异地须为已挂载、预先存在的目录，本脚本不自动创建）：${DST}"
else
  printf 'offsite FAIL dst 不存在或非目录（未挂载？异地须为已挂载、预先存在的目录；本脚本不自动创建、不落本机盘）：%s\n' "${DST}"
  echo "backup-offsite: dst 不存在或非目录：${DST}（未挂载？须为已挂载、预先存在的目录；本脚本不自动创建）" >&2
  exit 1
fi
[ "$DST_R" != "$SRC_R" ] || usage_error "dst 与 src 是同一目录——不是异地副本：${DST_R}"
case "$DST_R" in "$SRC_R"/*) usage_error "dst 在 src 内（伪异地）：${DST_R}" ;; esac
case "$SRC_R" in "$DST_R"/*) usage_error "src 在 dst 内（伪异地）：${SRC_R}" ;; esac
# 同盘：设备号相同＝同一文件系统（兄弟目录亦然）——「异地」是伪副本
SRC_DEV="$(dev_of "$SRC_R")" || { echo "backup-offsite: src 设备号不可得（stat 失败）：${SRC_R}" >&2; exit 1; }
DST_DEV="$(dev_of_nearest "$DST_R")" || { echo "backup-offsite: dst 设备号不可得（stat 失败）：${DST_R}" >&2; exit 1; }
case "${SRC_DEV}${DST_DEV}" in ''|*[!0-9]*) echo "backup-offsite: 设备号非数值（stat 输出异常）：src=${SRC_DEV} dst=${DST_DEV}" >&2; exit 1 ;; esac
[ "$SRC_DEV" != "$DST_DEV" ] || usage_error "dst 与 src 在同一设备（dev=${SRC_DEV}）——同盘＝伪异地，不是异地副本：${DST_R}"

if command -v sha256sum >/dev/null 2>&1; then SHA_TOOL=sha256sum
elif command -v shasum >/dev/null 2>&1; then SHA_TOOL=shasum
else echo "backup-offsite: 缺 sha256 工具（sha256sum / shasum 均不在 PATH）" >&2; exit 1; fi
sha256_of() {
  if [ "$SHA_TOOL" = sha256sum ]; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

say() { printf 'offsite %s\n' "$*"; }
warn() { printf 'offsite WARN %s\n' "$*"; printf 'offsite WARN %s\n' "$*" >&2; }
fail_one() { FAILED=$((FAILED + 1)); FAIL_LAST="$*"; printf 'offsite FAIL %s\n' "$*"; printf 'offsite FAIL %s\n' "$*" >&2; }
is_core_product() {
  case "$1" in */*) return 1 ;; esac   # 含路径分隔符＝非本脚本命名：清单被篡改/损坏时的穿越守卫（rm -f/cp 只落 dst 内）
  case "$1" in
    core-platform-*.tgz|core-ledger-*.db.gz|core-company-*.tgz|chatd-*.db.gz) return 0 ;;
    *) return 1 ;;
  esac
}
is_uint() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }

MANIFEST_SRC="${SRC_R}/.platform-backup-manifest"
MANIFEST_DST="${DST_R}/.platform-backup-offsite-manifest"
SYNCED=0; SKIPPED=0; MISSING=0; FAILED=0; VBAD=0; DELETED=0; CORE_SEEN=0
START_EPOCH="$(date +%s)"

# ── verify-only：按异地清单逐件复算 sha256（只读；任一缺失/不符 → 末尾 exit 1） ──
if [ "$VERIFY_ONLY" = 1 ]; then
  [ -f "$MANIFEST_DST" ] || { echo "backup-offsite: verify-only 缺异地清单：${MANIFEST_DST}" >&2; exit 1; }
  while IFS='|' read -r epoch name sha; do
    [ -n "${name:-}" ] || continue
    is_core_product "$name" || continue
    f="${DST_R}/${name}"
    if [ ! -f "$f" ]; then fail_one "verify 缺文件：${name}"; continue; fi
    if ! got="$(sha256_of "$f")" || [ "$got" != "${sha:-}" ]; then
      fail_one "verify sha256 不符：${name}（清单 ${sha:-无}；实得 ${got:-读失败}）"; continue
    fi
  done < "$MANIFEST_DST"
  say "verify dir=${DST_R} bad=${FAILED}"
  [ "$FAILED" -eq 0 ] && exit 0 || exit 1
fi

# 异地清单内已有的名字（不重复追加）
DST_NAMES="$NL"
if [ -f "$MANIFEST_DST" ]; then
  while IFS='|' read -r e n s; do [ -n "${n:-}" ] || continue; DST_NAMES="$DST_NAMES$n$NL"; done < "$MANIFEST_DST"
fi
dst_has() { case "$DST_NAMES" in *"$NL$1$NL"*) return 0 ;; *) return 1 ;; esac; }

# ── 同步：遍历本地 manifest 的核心产物条目 ──
NEW_LINES=""
if [ -f "$MANIFEST_SRC" ]; then
  while IFS='|' read -r epoch name; do
    [ -n "${epoch:-}" ] && [ -n "${name:-}" ] || continue
    is_core_product "$name" || continue
    CORE_SEEN=$((CORE_SEEN + 1))
    sfile="${SRC_R}/${name}"; dfile="${DST_R}/${name}"
    if [ ! -f "$sfile" ]; then warn "src 缺失（本地保留窗内产物不在盘，无法复制）：${name}"; MISSING=$((MISSING + 1)); continue; fi
    if [ "$DRY_RUN" = 1 ]; then
      if [ -f "$dfile" ]; then say "DRY skip(exists) ${name}"; else say "DRY copy ${name} → ${dfile}"; fi
      continue
    fi
    if ! ssha="$(sha256_of "$sfile")"; then fail_one "src 不可读/sha256 失败：${sfile}"; continue; fi
    if [ -f "$dfile" ]; then
      if ! dsha="$(sha256_of "$dfile")"; then fail_one "dst 不可读：${dfile}"; continue; fi
      if [ "$dsha" = "$ssha" ]; then
        SKIPPED=$((SKIPPED + 1)); say "OK already-synced sha256=${ssha:0:16} file=${name}"
        dst_has "$name" || NEW_LINES="${NEW_LINES}${epoch}|${name}|${ssha}${NL}"
        continue
      fi
      fail_one "sha256 不符且 dst 已有同名文件——不覆盖，待人工判定：${dfile}"; continue
    fi
    tmp="${DST_R}/.offsite-tmp.$$.${START_EPOCH}.tmp"
    if ! cp -p "$sfile" "$tmp"; then rm -f "$tmp"; fail_one "复制失败：${name} → ${DST_R}"; continue; fi
    if ! tsha="$(sha256_of "$tmp")" || [ "$tsha" != "$ssha" ]; then
      rm -f "$tmp"; fail_one "副本 sha256 校验不符（半成品已删）：${name}"; continue
    fi
    if ! mv -f "$tmp" "$dfile"; then rm -f "$tmp"; fail_one "落位失败：${dfile}"; continue; fi
    chmod 600 "$dfile"
    SYNCED=$((SYNCED + 1))
    dst_has "$name" || NEW_LINES="${NEW_LINES}${epoch}|${name}|${ssha}${NL}"
    say "OK copied sha256=${ssha:0:16} file=${name}"
  done < "$MANIFEST_SRC"
fi
if [ "$CORE_SEEN" -eq 0 ]; then
  if [ "$DRY_RUN" = 1 ]; then say "DRY 本地清单内无核心产物（core-*/chatd-*）——无可复制"; else warn "本地清单内无核心产物（core-*/chatd-*）——本次异地副本为空集"; fi
fi
if [ "$DRY_RUN" = 1 ]; then
  if [ -f "$MANIFEST_DST" ]; then
    while IFS='|' read -r epoch name sha; do
      [ -n "${epoch:-}" ] && [ -n "${name:-}" ] || continue
      is_core_product "$name" || continue
      is_uint "$epoch" || continue
      [ $(( $(date +%s) - epoch )) -gt $((KEEP_DAYS * 86400)) ] && say "DRY retention-delete ${name}"
    done < "$MANIFEST_DST"
  fi
  say "DRY done src=${SRC_R} dst=${DST_R} coreSeen=${CORE_SEEN} missing=${MISSING}"
  exit 0
fi

# ── 写回异地清单（只追加本次新验证通过的条目）＋保留策略（只删清单内且命名匹配的产物） ──
if [ -n "$NEW_LINES" ]; then
  { printf '%s' "$NEW_LINES" >> "$MANIFEST_DST" && chmod 600 "$MANIFEST_DST"; } 2>/dev/null \
    || fail_one "异地清单不可写（新条目未登记，下次成功运行自动补登）：${MANIFEST_DST}"
fi
NOW="$(date +%s)"; KEEP_SECONDS=$((KEEP_DAYS * 86400))
TMP_MANIFEST="${MANIFEST_DST}.tmp.$$"
if [ -f "$MANIFEST_DST" ] && : > "$TMP_MANIFEST" 2>/dev/null; then
  while IFS='|' read -r epoch name sha; do
    [ -n "${epoch:-}" ] && [ -n "${name:-}" ] || continue
    is_core_product "$name" || continue   # 非本脚本命名：保留文件、不写回清单（同本地口径）
    is_uint "$epoch" || continue
    if [ $((NOW - epoch)) -gt "$KEEP_SECONDS" ]; then
      rm -f "${DST_R}/${name}" && DELETED=$((DELETED + 1))
    else
      printf '%s|%s|%s\n' "$epoch" "$name" "${sha:-}" >> "$TMP_MANIFEST"
    fi
  done < "$MANIFEST_DST"
  mv "$TMP_MANIFEST" "$MANIFEST_DST"; chmod 600 "$MANIFEST_DST"
  say "OK retention deleted=${DELETED} keepDays=${KEEP_DAYS}"
elif [ -f "$MANIFEST_DST" ]; then
  rm -f "$TMP_MANIFEST" 2>/dev/null || true
  fail_one "异地清单不可写（保留策略本次未执行，下次重试）：${MANIFEST_DST}"
fi

END_EPOCH="$(date +%s)"
OK=true; [ "$FAILED" -eq 0 ] || OK=false
SUMMARY="{\"ok\":${OK},\"offsiteDir\":\"${DST_R}\",\"synced\":${SYNCED},\"alreadySynced\":${SKIPPED},\"missing\":${MISSING},\"failed\":${FAILED},\"retentionDeleted\":${DELETED},\"keepDays\":${KEEP_DAYS},\"durationMs\":$(((END_EPOCH - START_EPOCH) * 1000))}"
printf '%s\n' "$SUMMARY"
[ "$OK" = true ] && exit 0 || exit 1
