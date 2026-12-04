#!/usr/bin/env bash
# Stop-free backup of the Helios *arr stack configuration (+ .env) into a tarball.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/backup.sh [options] [TARGET_DIR]

Writes TARGET_DIR/helios-arr-YYYYmmdd-HHMMSS.tar.gz (mode 600) containing
  config/   a copy of CONFIG_ROOT  (no jellyfin/cache, logs, *.log, MediaCover)
  .env      the stack environment, i.e. ALL SECRETS: keep the archive private
and keeps only the newest N archives in TARGET_DIR.
The stack keeps running; SQLite files are copied live (the apps also write
their own scheduled backups inside config/*/Backups).

Arguments:
  TARGET_DIR       where to write (default ./backups, relative to where you run it)

Options:
  -k, --keep N     archives to keep (default 7, or $BACKUP_KEEP)
  -h, --help       show this help

Restore: see DEPLOY.md, "Backup and restore".
EOF
}

KEEP="${BACKUP_KEEP:-7}" TARGET=""
while (($#)); do
  case "$1" in
    -k | --keep)
      KEEP="${2:-}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $1 (see --help)" >&2
      exit 2
      ;;
    *)
      [[ -z $TARGET ]] || {
        echo "Only one TARGET_DIR is allowed" >&2
        exit 2
      }
      TARGET="$1"
      ;;
  esac
  shift
done
[[ $KEEP =~ ^[1-9][0-9]*$ ]] || {
  echo "--keep needs a positive integer (got '$KEEP')" >&2
  exit 2
}
TARGET="${TARGET:-./backups}"
[[ $TARGET == /* ]] || TARGET="$INVOCATION_DIR/$TARGET"

STEP_TOTAL=4

step "Preflight"
require_cmd tar
[[ -f $ENV_FILE ]] || die "$ENV_FILE not found: nothing to back up (run scripts/install.sh first)."
load_env
[[ ${CONFIG_ROOT:-} == /* ]] || die "CONFIG_ROOT must be an absolute path in .env."
[[ -d $CONFIG_ROOT ]] || die "CONFIG_ROOT ($CONFIG_ROOT) does not exist."
(umask 077 && mkdir -p -- "$TARGET") || die "Cannot create $TARGET."
config_real="$(cd -- "$CONFIG_ROOT" && pwd -P)"
target_real="$(cd -- "$TARGET" && pwd -P)"
case "$target_real/" in
  "$config_real"/*) die "TARGET_DIR ($target_real) is inside CONFIG_ROOT: the backup would contain itself. Choose another folder." ;;
esac
log_ok "config: $config_real  ->  target: $target_real (keep $KEEP)"

step "Create archive"
stamp="$(date +%Y%m%d-%H%M%S)"
final="$target_real/helios-arr-$stamp.tar.gz"
partial="$final.partial"
trap 'rm -f -- "$partial"' EXIT
rc=0
(
  umask 077
  tar --warning=no-file-changed -czf "$partial" \
    --exclude='*/jellyfin/cache' \
    --exclude='*/MediaCover' \
    --exclude='*/logs' --exclude='*/log' \
    --exclude='*.log' --exclude='*/logs.db*' \
    --transform='s,^\.$,config,' --transform='s,^\./,config/,' \
    -C "$config_real" . \
    -C "$REPO_ROOT" .env
) || rc=$?
if ((rc != 0)); then
  die "tar failed (exit $rc). Permission denied on config files? Run as root or as the user with PUID=${PUID:-1000}."
fi
mv -f -- "$partial" "$final"
chmod 600 "$final"
log_ok "wrote $final ($(du -h -- "$final" | cut -f1))"

step "Verify archive"
tar -tzf "$final" >/dev/null || die "Archive is not readable: $final"
tar -tzf "$final" .env >/dev/null 2>&1 || die "Archive has no .env member: $final"
log_ok "archive readable, .env included"

step "Rotate (keep newest $KEEP)"
shopt -s nullglob
archives=("$target_real"/helios-arr-*.tar.gz) # glob is sorted: timestamp names sort oldest first
shopt -u nullglob
excess=$((${#archives[@]} - KEEP))
if ((excess > 0)); then
  for ((i = 0; i < excess; i++)); do
    rm -f -- "${archives[$i]}"
    log_info "removed old backup ${archives[$i]##*/}"
  done
else
  log_info "${#archives[@]} backup(s) present, nothing to remove"
fi
log_ok "done: $final"
