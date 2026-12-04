#!/usr/bin/env bash
# Stop and remove the Helios *arr containers and network. Never deletes data or config.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/uninstall.sh [options]

Runs `docker compose down --remove-orphans`: containers and the helios-arr
network are removed. CONFIG_ROOT, DATA_ROOT and .env are NOT touched; start
again later with `docker compose up -d`.

Options:
  --images     also remove the images used by the stack (they are pulled again on the next up)
  -h, --help   show this help
EOF
}

IMAGES=0
while (($#)); do
  case "$1" in
    --images) IMAGES=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1 (see --help)" >&2
      exit 2
      ;;
  esac
  shift
done

STEP_TOTAL=2
require_docker
[[ -f $ENV_FILE ]] || die "$ENV_FILE not found: compose needs it to resolve the project."

step "Stop and remove containers + network"
if ((IMAGES)); then
  dc --profile init down --remove-orphans --rmi all
else
  dc --profile init down --remove-orphans
fi

step "Verify"
left="$(docker ps -a --filter 'name=^helios-' --format '{{.Names}}' | tr '\n' ' ')"
[[ -z $left ]] || die "containers still present: $left"
log_ok "no helios-* containers left. Data in CONFIG_ROOT/DATA_ROOT was kept."
