#!/usr/bin/env bash
# Post-deploy checks for the Helios *arr stack: PASS/FAIL table, non-zero exit on any FAIL.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/verify.sh [options]

Checks (in order): containers running/healthy, VPN tunnel + public IP differs
from the host, AUTH_FAILED in Gluetun logs, Deluge DNS goes through Gluetun
(+ egress org differs from the host's; not a full DNS leak test), web endpoints
answer HTTP 200, and (optional) the kill-switch.

Options:
  --killswitch     also run the kill-switch test (downloads pause for a short
                   time). Case 1: stops only the VPN tunnel through Gluetun's
                   control API while the container keeps running, checks that
                   Deluge has no network, restores it. Case 2: stops the Gluetun
                   container, checks again, starts it and waits for recovery.
  --wait SECONDS   how long to wait for containers/endpoints to come up (default 90)
  -h, --help       show this help

Exit codes: 0 all checks passed (warnings allowed) | 1 at least one FAIL | 2 bad usage
EOF
}

KILLSWITCH=0 WAIT=90
while (($#)); do
  case "$1" in
    --killswitch) KILLSWITCH=1 ;;
    --wait)
      [[ ${2:-} =~ ^[0-9]+$ ]] || {
        echo "--wait needs a number of seconds" >&2
        exit 2
      }
      WAIT="$2"
      shift
      ;;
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

STEP_TOTAL=4
if ((KILLSWITCH)); then STEP_TOTAL=5; fi

load_env
require_docker
require_cmd curl "Install it (apt-get install curl); verify.sh uses it for the host-side checks."

CONTAINERS=(helios-gluetun helios-deluge helios-prowlarr helios-radarr helios-sonarr helios-jellyfin helios-seerr helios-console)
IP_URLS=(https://ipinfo.io/ip https://api.ipify.org https://ifconfig.me/ip)

R_STATUS=() R_NAME=() R_DETAIL=() HINTS=()
N_PASS=0 N_FAIL=0 N_WARN=0 N_SKIP=0

# record STATUS NAME DETAIL
record() {
  R_STATUS+=("$1")
  R_NAME+=("$2")
  R_DETAIL+=("$3")
  case "$1" in
    PASS) N_PASS=$((N_PASS + 1)) ;;
    FAIL) N_FAIL=$((N_FAIL + 1)) ;;
    WARN) N_WARN=$((N_WARN + 1)) ;;
    SKIP) N_SKIP=$((N_SKIP + 1)) ;;
  esac
}

GLUETUN_STOPPED=0 VPN_STOPPED=0
cleanup() {
  # Never leave the VPN stopped if the script is interrupted during the kill-switch test.
  if ((GLUETUN_STOPPED)); then
    docker start "$C_GLUETUN" >/dev/null 2>&1 || true
  fi
  if ((VPN_STOPPED)); then
    vpn_set_status running >/dev/null 2>&1 ||
      log_warn "could not set the VPN back to running: run 'docker compose restart gluetun'"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# Run curl/wget (whichever the image ships) inside the Deluge container.
# shellcheck disable=SC2016  # $1/$2 are expanded by the container's sh
CONTAINER_FETCH='u="$1"; t="${2:-10}"
if command -v curl >/dev/null 2>&1; then curl -fsS --max-time "$t" "$u"
elif command -v wget >/dev/null 2>&1; then wget -qO- -T "$t" "$u"
else echo "neither curl nor wget in the container" >&2; exit 127; fi'

# deluge_fetch URL [TIMEOUT]: body on stdout, exit code of curl/wget.
deluge_fetch() {
  docker exec "$C_DELUGE" sh -c "$CONTAINER_FETCH" sh "$1" "${2:-10}" 2>/dev/null
}

# Gluetun control server (port 8000 of the namespace Deluge shares), API key from
# .env. The key travels in the environment (docker exec -e K), never in argv.
# shellcheck disable=SC2016  # $1/$2/$K are expanded by the container's sh
CONTAINER_CTL='u="http://127.0.0.1:8000/v1/vpn/status"
if command -v curl >/dev/null 2>&1; then
  if [ -n "$1" ]; then curl -fsS --max-time 10 -X PUT -H "X-API-Key: $K" -H "Content-Type: application/json" -d "$1" "$u"
  else curl -fsS --max-time 10 -H "X-API-Key: $K" "$u"; fi
elif wget --help 2>&1 | grep -q -- --method; then
  if [ -n "$1" ]; then wget -qO- -T 10 --method=PUT --header="X-API-Key: $K" --header="Content-Type: application/json" --body-data="$1" "$u"
  else wget -qO- -T 10 --header="X-API-Key: $K" "$u"; fi
else echo "no curl and no PUT-capable wget in the container" >&2; exit 127; fi'

# gluetun_ctl [JSON_BODY]: GET (no body) or PUT the VPN status via Deluge's namespace.
gluetun_ctl() {
  K="${GLUETUN_CONTROL_API_KEY:-}" docker exec -e K "$C_DELUGE" sh -c "$CONTAINER_CTL" sh "${1:-}" 2>/dev/null
}

# vpn_set_status running|stopped
vpn_set_status() { gluetun_ctl "{\"status\":\"$1\"}" >/dev/null; }

# vpn_status_is running|stopped: true when the control API reports that status.
vpn_status_is() { [[ "$(gluetun_ctl 2>/dev/null || true)" == *"\"status\":\"$1\""* ]]; }

# wait_until SECONDS cmd...: poll cmd every 3 s until it succeeds or the time is up.
wait_until() {
  local deadline=$((SECONDS + $1))
  shift
  while ! "$@"; do
    ((SECONDS < deadline)) || return 1
    sleep 3
  done
}

# deluge_has_net: true if Deluge reaches the internet (by name or by raw IP).
deluge_has_net() {
  deluge_fetch "https://ipinfo.io/ip" 5 >/dev/null || deluge_fetch "http://1.1.1.1" 5 >/dev/null
}

is_ipv4() { [[ $1 =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; }

host_public_ip() {
  local u out
  for u in "${IP_URLS[@]}"; do
    out="$(curl -fsS --max-time 10 "$u" 2>/dev/null)" || continue
    out="${out//[$'\r\n ']/}"
    if is_ipv4 "$out"; then
      printf '%s' "$out"
      return 0
    fi
  done
  return 1
}

deluge_public_ip() {
  local u out
  for _ in 1 2 3; do
    for u in "${IP_URLS[@]}"; do
      out="$(deluge_fetch "$u" 10)" || continue
      out="${out//[$'\r\n ']/}"
      if is_ipv4 "$out"; then
        printf '%s' "$out"
        return 0
      fi
    done
    sleep 5
  done
  return 1
}

# ------------------------------------------------------------------ 1: containers
check_containers() {
  local c st status health deadline
  for c in "${CONTAINERS[@]}"; do
    deadline=$((SECONDS + WAIT))
    while :; do
      st="$(container_state "$c")"
      status="${st%%|*}"
      health="${st##*|}"
      if [[ $status == running && ($health == healthy || $health == none) ]]; then
        break
      fi
      if [[ $status == missing ]]; then
        break
      fi
      if [[ $status == restarting || $health == starting ]] && ((SECONDS < deadline)); then
        sleep 3
        continue
      fi
      break
    done
    if [[ $status == running && ($health == healthy || $health == none) ]]; then
      record PASS "container $c" "running${health:+, health: $health}"
    elif [[ $status == missing ]]; then
      record FAIL "container $c" "does not exist (docker compose up -d)"
    else
      record FAIL "container $c" "status=$status health=$health (docker logs $c)"
    fi
  done
}

# ------------------------------------------------------------------ 2: VPN
check_vpn() {
  local logs host_ip vpn_ip

  if [[ "$(container_state "$C_GLUETUN")" == missing\|* ]]; then
    record SKIP "gluetun: login/tunnel/IP" "container $C_GLUETUN does not exist"
    return 0
  fi
  logs="$(docker logs --tail 600 "$C_GLUETUN" 2>&1 || true)"
  if grep -Eiq 'AUTH_FAILED|auth-failure|authentication failed' <<<"$logs"; then
    record FAIL "gluetun: NordVPN login" "AUTH_FAILED in Gluetun logs"
    HINTS+=("AUTH_FAILED. $(nord_creds_hint)")
    if [[ "$(env_get NORDVPN_USER)" == *@* ]]; then
      HINTS+=("NORDVPN_USER in .env contains '@': that is the account e-mail, the most likely cause.")
    fi
  else
    record PASS "gluetun: NordVPN login" "no AUTH_FAILED in the last 600 log lines"
  fi
  if grep -Eiq 'cannot open TUN/TAP|/dev/net/tun' <<<"$logs"; then
    record FAIL "gluetun: tun device" "tun errors in logs"
    HINTS+=("tun device: in an LXC container add the tun device (DEPLOY.md, section 1.2).")
  fi
  if grep -Eiq 'Initialization Sequence Completed|Public IP address is|Wireguard setup is complete' <<<"$logs"; then
    record PASS "gluetun: tunnel established" "$(grep -Ei 'Public IP address is' <<<"$logs" | tail -n 1 | sed -E 's/^.*(Public IP address is [^ ]+).*$/\1/' || true)"
  else
    record WARN "gluetun: tunnel established" "no tunnel-up line in recent logs (they may have rotated)"
  fi

  if [[ "$(container_state "$C_DELUGE")" != running\|* ]]; then
    record FAIL "deluge: public IP" "container not running"
    return 0
  fi
  if ! host_ip="$(host_public_ip)"; then
    host_ip=""
  fi
  if ! vpn_ip="$(deluge_public_ip)"; then
    vpn_ip=""
  fi
  if [[ -z $vpn_ip ]]; then
    record FAIL "deluge: public IP" "no answer from any IP service inside the container (VPN down? DNS?)"
  elif [[ -z $host_ip ]]; then
    record WARN "deluge: public IP" "$vpn_ip (host public IP unknown: cannot compare)"
  elif [[ $vpn_ip == "$host_ip" ]]; then
    record FAIL "deluge: public IP" "$vpn_ip equals the HOST public IP: traffic is NOT going through the VPN"
  else
    record PASS "deluge: public IP" "$vpn_ip differs from host IP $host_ip"
  fi
}

# ------------------------------------------------------------------ 3: DNS
# json_field KEY: first string value of "KEY" read from JSON on stdin (no jq needed).
json_field() { sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" | head -n 1; }

check_dns() {
  local resolv ns n bad="" all_gluetun=1 ns_list
  local hj vj host_org vpn_org vpn_cc host_cc
  if [[ "$(container_state "$C_DELUGE")" != running\|* ]]; then
    record FAIL "deluge: DNS resolver" "container not running"
    return 0
  fi
  resolv="$(docker exec "$C_DELUGE" cat /etc/resolv.conf 2>/dev/null || true)"
  ns="$(awk '$1 == "nameserver" { print $2 }' <<<"$resolv" | tr '\n' ' ')"
  ns="${ns% }"
  if [[ -z $ns ]]; then
    record FAIL "deluge: DNS resolver" "no nameserver in /etc/resolv.conf"
  else
    read -ra ns_list <<<"$ns"
    for n in "${ns_list[@]}"; do
      # Only 127.0.0.1 (Gluetun's DoT resolver). 127.0.0.11 is Docker's embedded
      # resolver and would bypass Gluetun's DNS.
      if [[ $n != 127.0.0.1 ]]; then
        all_gluetun=0
        bad="$bad $n"
      fi
    done
    if ((all_gluetun)); then
      record PASS "deluge: DNS resolver" "nameserver $ns (Gluetun's local DNS-over-TLS resolver)"
    else
      record FAIL "deluge: DNS resolver" "uses${bad} instead of 127.0.0.1 (Gluetun): possible DNS leak (127.0.0.11 = Docker's resolver)"
    fi
  fi

  # shellcheck disable=SC2016  # expanded by the container's sh
  if docker exec "$C_DELUGE" sh -c 'h="$1"
    if command -v getent >/dev/null 2>&1; then getent hosts "$h" >/dev/null
    elif command -v nslookup >/dev/null 2>&1; then nslookup "$h" >/dev/null 2>&1
    elif command -v curl >/dev/null 2>&1; then curl -s -o /dev/null --max-time 10 "http://$h/"; [ $? -ne 6 ]
    else exit 127; fi' sh example.com >/dev/null 2>&1; then
    record PASS "deluge: DNS lookup" "example.com resolves"
  else
    record FAIL "deluge: DNS lookup" "cannot resolve example.com from inside Deluge"
  fi

  # Egress org check (not a full DNS leak test): the org/country the world sees for
  # Deluge must differ from the host's.
  vj="$(deluge_fetch "https://ipinfo.io/json" 10 || true)"
  hj="$(curl -fsS --max-time 10 "https://ipinfo.io/json" 2>/dev/null || true)"
  vpn_org="$(json_field org <<<"$vj")"
  vpn_cc="$(json_field country <<<"$vj")"
  host_org="$(json_field org <<<"$hj")"
  host_cc="$(json_field country <<<"$hj")"
  if [[ -z $vpn_org ]]; then
    record WARN "deluge: egress org" "no answer from ipinfo.io inside Deluge: cannot check"
  elif [[ -z $host_org ]]; then
    record WARN "deluge: egress org" "$vpn_org ($vpn_cc); host org unknown: cannot compare"
  elif [[ $vpn_org == "$host_org" ]]; then
    record FAIL "deluge: egress org" "same org as the host ($host_org): traffic is NOT going through the VPN"
  else
    record PASS "deluge: egress org" "$vpn_org ($vpn_cc) differs from host org $host_org ($host_cc)"
  fi
}

# ------------------------------------------------------------------ 4: apps
check_apps() {
  local host entry name url code deadline
  local -a names=() urls=()
  host="$(app_host)"
  # name|port|path
  for entry in \
    "jellyfin|${JELLYFIN_PORT:-8096}|/health" \
    "seerr|${SEERR_PORT:-5055}|/api/v1/status" \
    "radarr|${RADARR_PORT:-7878}|/ping" \
    "sonarr|${SONARR_PORT:-8989}|/ping" \
    "prowlarr|${PROWLARR_PORT:-9696}|/ping" \
    "deluge|${DELUGE_PORT:-8112}|/" \
    "console|${CONSOLE_PORT:-8088}|/healthz"; do
    IFS='|' read -r name url code <<<"$entry"
    names+=("$name")
    urls+=("http://$host:$url$code")
  done

  local i remaining
  deadline=$((SECONDS + WAIT))
  declare -A got=()
  while :; do
    remaining=0
    for i in "${!names[@]}"; do
      [[ ${got[${names[$i]}]:-} == 200 ]] && continue
      code="$(http_code "${urls[$i]}")"
      got[${names[$i]}]="$code"
      [[ $code == 200 ]] || remaining=$((remaining + 1))
    done
    ((remaining == 0)) && break
    ((SECONDS < deadline)) || break
    sleep 3
  done
  for i in "${!names[@]}"; do
    if [[ ${got[${names[$i]}]} == 200 ]]; then
      record PASS "http ${names[$i]}" "${urls[$i]} -> 200"
    else
      record FAIL "http ${names[$i]}" "${urls[$i]} -> ${got[${names[$i]}]} (docker compose logs ${names[$i]})"
    fi
  done
}

# ------------------------------------------------------------------ 5: kill-switch
# Case 1: tunnel down, Gluetun container keeps running. This is what proves Gluetun's
# firewall blocks traffic when the VPN drops.
killswitch_tunnel_down() {
  if [[ -z ${GLUETUN_CONTROL_API_KEY:-} ]]; then
    record WARN "kill-switch: tunnel down" "GLUETUN_CONTROL_API_KEY is empty in .env: firewall case NOT tested"
    return 0
  fi
  if ! vpn_status_is running; then
    record WARN "kill-switch: tunnel down" "Gluetun control API (127.0.0.1:8000 inside Deluge) not usable or VPN not 'running': firewall case NOT tested"
    return 0
  fi

  log_info "stopping the VPN tunnel via Gluetun's control API (container keeps running) ..."
  VPN_STOPPED=1
  if ! vpn_set_status stopped; then
    VPN_STOPPED=0
    record WARN "kill-switch: tunnel down" "PUT /v1/vpn/status stopped failed: firewall case NOT tested"
    return 0
  fi
  wait_until 30 vpn_status_is stopped || true
  sleep 3
  if deluge_has_net; then
    record FAIL "kill-switch: tunnel down" "LEAK: Deluge still reaches the internet with the VPN tunnel stopped"
  else
    record PASS "kill-switch: tunnel down" "tunnel down: deluge offline (Gluetun firewall blocks traffic)"
  fi

  log_info "starting the VPN tunnel again ..."
  local t0=$SECONDS
  if ! vpn_set_status running; then
    record FAIL "kill-switch: tunnel recovery" "could not set the VPN back to running (docker compose restart gluetun)"
    return 0
  fi
  VPN_STOPPED=0
  if ! wait_until 120 vpn_status_is running; then
    record FAIL "kill-switch: tunnel recovery" "Gluetun did not report 'running' within 120s (docker logs $C_GLUETUN)"
    return 0
  fi
  if wait_until 90 deluge_has_net; then
    record PASS "kill-switch: tunnel recovery" "VPN running and Deluge online again after $((SECONDS - t0))s"
  else
    record FAIL "kill-switch: tunnel recovery" "Gluetun reports running but Deluge has no connectivity after 90s"
  fi
}

# Case 2: Gluetun container stopped.
killswitch_container_stop() {
  local t0 deadline recovered=0 restarted=0
  log_info "stopping $C_GLUETUN ..."
  GLUETUN_STOPPED=1
  docker stop "$C_GLUETUN" >/dev/null
  sleep 3
  if [[ "$(container_state "$C_DELUGE")" != running\|* ]]; then
    record PASS "kill-switch: network cut" "Deluge stopped together with Gluetun (no connectivity by definition)"
  elif deluge_has_net; then
    record FAIL "kill-switch: network cut" "LEAK: Deluge still reaches the internet with Gluetun stopped"
  else
    record PASS "kill-switch: network cut" "Deluge has NO connectivity while Gluetun is stopped"
  fi

  log_info "starting $C_GLUETUN again ..."
  t0=$SECONDS
  docker start "$C_GLUETUN" >/dev/null
  GLUETUN_STOPPED=0
  if ! wait_container_ok "$C_GLUETUN" 150; then
    record FAIL "kill-switch: gluetun recovery" "Gluetun not healthy 150s after restart (docker logs $C_GLUETUN)"
    return 0
  fi
  record PASS "kill-switch: gluetun recovery" "healthy again after $((SECONDS - t0))s"

  # After a raw 'docker stop/start' of Gluetun, Deluge sits in the old, dead
  # namespace. Its healthcheck (127.0.0.1:8000 unreachable) kills it so the restart
  # policy re-attaches it: allow ~90 s for that before falling back to a manual restart.
  deadline=$((SECONDS + 90))
  while ((SECONDS < deadline)); do
    if [[ "$(container_state "$C_DELUGE")" == running\|* ]] && deluge_has_net; then
      recovered=1
      break
    fi
    sleep 5
  done
  if ((!recovered)); then
    log_info "Deluge did not recover by itself: restarting it (docker restart $C_DELUGE) ..."
    docker restart "$C_DELUGE" >/dev/null
    restarted=1
    deadline=$((SECONDS + 90))
    while ((SECONDS < deadline)); do
      if [[ "$(container_state "$C_DELUGE")" == running\|* ]] && deluge_has_net; then
        recovered=1
        break
      fi
      sleep 5
    done
  fi
  if ((recovered && !restarted)); then
    record PASS "kill-switch: deluge recovery" "Deluge re-attached to Gluetun on its own (healthcheck + restart policy)"
  elif ((recovered)); then
    record WARN "kill-switch: deluge recovery" "did not self-recover within 90s; needed 'docker restart $C_DELUGE' (is the Deluge healthcheck in compose.yaml active? Prefer 'docker compose restart gluetun')"
  else
    record FAIL "kill-switch: deluge recovery" "Deluge has no connectivity after Gluetun and Deluge restarts"
  fi
}

killswitch_test() {
  if [[ "$(container_state "$C_GLUETUN")" != running\|healthy ]] || [[ "$(container_state "$C_DELUGE")" != running\|* ]]; then
    record SKIP "kill-switch" "Gluetun is not healthy or Deluge is not running: fix that first"
    return 0
  fi
  if ! deluge_has_net; then
    record FAIL "kill-switch" "baseline failed: Deluge has no connectivity even with the VPN up"
    return 0
  fi
  killswitch_tunnel_down
  # The container case needs a working baseline again (a failed recovery above would
  # make its results meaningless).
  if ! deluge_has_net; then
    record SKIP "kill-switch: network cut" "Deluge offline after the tunnel test: container-stop case not run"
    return 0
  fi
  killswitch_container_stop
}

# ------------------------------------------------------------------ run
step "Containers running and healthy"
check_containers

step "VPN: login, tunnel, public IP"
check_vpn

step "DNS via Gluetun + egress org check"
check_dns

step "Web endpoints answer HTTP 200"
check_apps

if ((KILLSWITCH)); then
  step "Kill-switch test (stops the tunnel, then Gluetun, for a moment)"
  killswitch_test
fi

# ------------------------------------------------------------------ report
echo
printf '%s%-6s  %-34s  %s%s\n' "$C_BOLD" STATUS CHECK DETAIL "$C_RESET"
for i in "${!R_STATUS[@]}"; do
  case "${R_STATUS[$i]}" in
    PASS) col="$C_GREEN" ;;
    FAIL) col="$C_RED" ;;
    WARN) col="$C_YELLOW" ;;
    *) col="$C_DIM" ;;
  esac
  printf '%s%-6s%s  %-34s  %s\n' "$col" "${R_STATUS[$i]}" "$C_RESET" "${R_NAME[$i]}" "${R_DETAIL[$i]}"
done
echo
if ((${#HINTS[@]})); then
  for h in "${HINTS[@]}"; do
    printf '%sHINT%s %s\n' "$C_YELLOW" "$C_RESET" "$h"
  done
  echo
fi
if ((!KILLSWITCH)); then
  echo "Note: the kill-switch was not tested. Run: scripts/verify.sh --killswitch"
fi
printf 'Result: %d passed, %d failed, %d warnings, %d skipped\n' "$N_PASS" "$N_FAIL" "$N_WARN" "$N_SKIP"
if ((N_FAIL)); then
  exit 1
fi
