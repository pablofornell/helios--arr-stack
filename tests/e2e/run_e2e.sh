#!/bin/sh
# E2E test of bootstrap/bootstrap.py against the real app images.
# Runs INSIDE the Barbecue job container (started by tests/e2e/launch.py):
#   - the job image is the real Deluge image (lscr.io/linuxserver/deluge): its s6 init starts
#     deluged + deluge-web before this script, because a job may have at most 5 sidecars
#     (radarr, sonarr, prowlarr, jellyfin, seerr);
#   - no Gluetun: the *arrs reach Deluge directly at this container's IP (documented VPN mock);
#   - a mock Torznab indexer runs here too and is added to Prowlarr by check_stack.py.
# Required env (launch.py sets it): RADARR_API_KEY SONARR_API_KEY PROWLARR_API_KEY
#   DELUGE_PASSWORD ADMIN_PASSWORD. Everything else has a default below.
set -eu
cd "$(dirname "$0")/../.."

step() { printf '\n######## %s\n' "$*"; }

JOB_IP=$(python3 -c 'import socket; print(socket.gethostbyname(socket.gethostname()))')
export RADARR_URL="${RADARR_URL:-http://radarr:7878}"
export SONARR_URL="${SONARR_URL:-http://sonarr:8989}"
export PROWLARR_URL="${PROWLARR_URL:-http://prowlarr:9696}"
export JELLYFIN_URL="${JELLYFIN_URL:-http://jellyfin:8096}"
export SEERR_URL="${SEERR_URL:-http://seerr:5055}"
export DELUGE_URL="${DELUGE_URL:-http://127.0.0.1:8112}"
export DELUGE_HOST="${DELUGE_HOST:-$JOB_IP}"
export ADMIN_USER="${ADMIN_USER:-admin}"
export ADMIN_EMAIL="${ADMIN_EMAIL:-admin@helios.local}"
# Sidecars share no volume, so use folders that exist in each image:
# /tmp in Radarr/Sonarr (writable by the app user), /media and /mnt in Jellyfin.
export MOVIES_ROOT="${MOVIES_ROOT:-/tmp}"
export TV_ROOT="${TV_ROOT:-/tmp}"
export DOWNLOADS_ROOT="${DOWNLOADS_ROOT:-/downloads}"
export JELLYFIN_MOVIES_PATH="${JELLYFIN_MOVIES_PATH:-/media}"
export JELLYFIN_TV_PATH="${JELLYFIN_TV_PATH:-/mnt}"
export BOOTSTRAP_TIMEOUT="${BOOTSTRAP_TIMEOUT:-600}"
export MOCK_TORZNAB_URL="http://$JOB_IP:9117"
: "${RADARR_API_KEY:?}" "${SONARR_API_KEY:?}" "${PROWLARR_API_KEY:?}" "${DELUGE_PASSWORD:?}" "${ADMIN_PASSWORD:?}"

step "job container $(hostname) at $JOB_IP; $(python3 --version)"

step "wait for Deluge (started by the image's own s6 init, config in /config)"
i=0
until python3 -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:8112/", timeout=3)' 2>/dev/null; do
    i=$((i + 1)); [ $i -lt 60 ] || { echo "Deluge web UI did not start"; exit 1; }
    sleep 2
done
mkdir -p "$DOWNLOADS_ROOT"

step "start the mock Torznab indexer on :9117"
python3 -u tests/e2e/mock_torznab.py 9117 >/tmp/mock-torznab.log 2>&1 &

dump_logs() {
    for f in /config/deluged.log /config/deluge-web.log /tmp/mock-torznab.log; do
        echo "--- $f"; tail -n 30 "$f" 2>/dev/null || true
    done
}
trap 'rc=$?; [ $rc -eq 0 ] || dump_logs; exit $rc' EXIT

step "bootstrap run 1"
python3 -u bootstrap/bootstrap.py

step "bootstrap run 2 (idempotency: everything must already be 'ok')"
python3 -u bootstrap/bootstrap.py | tee /tmp/run2.log
changed=$(awk '/^app \/ item/{t=1; next} t && /^-/{next} t && NF && $NF != "ok" && !/^bootstrap complete/' /tmp/run2.log)
if [ -n "$changed" ]; then
    echo "IDEMPOTENCY FAILED: the second run changed:"; echo "$changed"; exit 1
fi
echo "IDEMPOTENCY OK: the second run changed nothing"

step "assertions"
python3 -u tests/e2e/check_stack.py
