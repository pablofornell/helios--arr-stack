#!/usr/bin/env bash
# Preflight + host preparation for the Helios *arr stack (optionally start it).
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPT_DIR/lib.sh"

MIN_COMPOSE=2.20.0
MIN_CONFIG_GB=1
MIN_DATA_GB="${MIN_DATA_GB:-20}"

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [options]

Checks the host, creates .env (with random secrets), imports the NordVPN login
and creates the config/data folders. Idempotent: safe to run again. Never needs
sudo itself; if root is required it writes a script for you to run.

Options:
  --env-only            only create/complete .env and import the NordVPN login
  --start               after preparing: docker compose pull + up -d, wait for
                        health, then run the init profile (API bootstrap)
  --reimport-nordvpn    overwrite the NordVPN values in .env from the WireGuard
                        conf or the credential file (use after replacing them)
  --wait SECONDS        health wait used by --start (default 240)
  -h, --help            show this help

Environment:
  NORDVPN_CREDENTIAL_FILE  credential file (line 1 user, line 2 password).
                           Default search: secrets/nordvpn-credential, ./nordvpn-credential
  NORDVPN_WIREGUARD_CONF   NordLynx WireGuard conf ([Interface] PrivateKey/Address).
                           Default search: secrets/*.conf, ./*nordvpn*.conf.
                           When found it sets VPN_TYPE=wireguard (preferred).
  MIN_DATA_GB              warn when DATA_ROOT has less free space (default 20)

Exit codes: 0 ok | 1 failed | 2 bad usage | 3 root action needed (see the
generated script, run it, then re-run this one).
EOF
}

ENV_ONLY=0 START=0 REIMPORT=0 WAIT_SECS=240
while (($#)); do
  case "$1" in
    --env-only) ENV_ONLY=1 ;;
    --start) START=1 ;;
    --reimport-nordvpn) REIMPORT=1 ;;
    --wait)
      [[ ${2:-} =~ ^[0-9]+$ ]] || {
        echo "--wait needs a number of seconds" >&2
        exit 2
      }
      WAIT_SECS="$2"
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
if ((ENV_ONLY && START)); then
  echo "--env-only and --start are mutually exclusive" >&2
  exit 2
fi
if ((ENV_ONLY)); then
  STEP_TOTAL=2
elif ((START)); then
  STEP_TOTAL=8
else
  STEP_TOTAL=4
fi

NORD_READY=1 # 0 when the VPN login is missing for the chosen VPN_TYPE

# ------------------------------------------------------------------ step 1: .env
ensure_env() {
  local key generated=()
  [[ -f $ENV_EXAMPLE ]] || die "$ENV_EXAMPLE is missing: is this a complete checkout?"
  if [[ ! -f $ENV_FILE ]]; then
    (umask 077 && cp -- "$ENV_EXAMPLE" "$ENV_FILE")
    log_ok "created .env from .env.example"
  else
    log_info ".env already exists: keeping its values"
  fi
  chmod 600 "$ENV_FILE"

  for key in RADARR_API_KEY SONARR_API_KEY PROWLARR_API_KEY GLUETUN_CONTROL_API_KEY; do
    if [[ -z "$(env_get "$key")" ]]; then
      env_set "$key" "$(rand_hex)"
      generated+=("$key")
    fi
  done
  for key in DELUGE_PASSWORD ADMIN_PASSWORD; do
    if [[ -z "$(env_get "$key")" ]]; then
      env_set "$key" "$(rand_urlsafe)"
      generated+=("$key")
    fi
  done
  if ((${#generated[@]})); then
    log_ok "generated random values for: ${generated[*]}"
  else
    log_info "all secrets already set"
  fi
  log_info ".env is mode 600. Review host values (TZ, PUID/PGID, CONFIG_ROOT, DATA_ROOT, PUBLIC_HOST, LAN_SUBNET)."
}

# ------------------------------------------------------------------ step 2: NordVPN
find_credential_file() {
  local f
  if [[ -n ${NORDVPN_CREDENTIAL_FILE:-} ]]; then
    f="$NORDVPN_CREDENTIAL_FILE"
    [[ $f == /* ]] || f="$INVOCATION_DIR/$f"
    [[ -f $f ]] || die "NORDVPN_CREDENTIAL_FILE=$NORDVPN_CREDENTIAL_FILE does not exist."
    printf '%s' "$f"
    return 0
  fi
  for f in "$REPO_ROOT/secrets/nordvpn-credential" "$REPO_ROOT/nordvpn-credential"; do
    if [[ -f $f ]]; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}

warn_account_email() {
  log_warn "NORDVPN_USER looks like an account e-mail (contains '@')."
  nord_creds_hint | sed 's/^/        /' >&2
  log_warn "It was imported so you can test, but scripts/verify.sh will show AUTH_FAILED until it is replaced."
}

# A NordLynx (WireGuard) config from Nord: "[Interface] PrivateKey = ... Address = ...".
# It needs no service credentials, so it wins over the OpenVPN credential file.
find_wireguard_conf() {
  local f
  if [[ -n ${NORDVPN_WIREGUARD_CONF:-} ]]; then
    f="$NORDVPN_WIREGUARD_CONF"
    [[ $f == /* ]] || f="$INVOCATION_DIR/$f"
    [[ -f $f ]] || die "NORDVPN_WIREGUARD_CONF=$NORDVPN_WIREGUARD_CONF does not exist."
    printf '%s' "$f"
    return 0
  fi
  for f in "$REPO_ROOT"/secrets/*.conf "$REPO_ROOT"/*nordvpn*.conf; do
    if [[ -f $f ]] && grep -q '^\[Interface\]' "$f" && grep -qE '^[[:space:]]*PrivateKey[[:space:]]*=' "$f"; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}

import_wireguard_conf() {
  local file key addr
  file="$(find_wireguard_conf)" || return 0
  if ! ((REIMPORT)) && [[ -n "$(env_get NORDVPN_WIREGUARD_PRIVATE_KEY)" ]]; then
    log_info "NORDVPN_WIREGUARD_PRIVATE_KEY already set in .env (found $file; --reimport-nordvpn to replace)"
    return 0
  fi
  key="$(sed -nE 's/^[[:space:]]*PrivateKey[[:space:]]*=[[:space:]]*([^[:space:]]+).*/\1/p' "$file" | head -n 1)"
  addr="$(sed -nE 's/^[[:space:]]*Address[[:space:]]*=[[:space:]]*([0-9.]+).*/\1/p' "$file" | head -n 1)"
  if [[ -z $key || -z $addr ]]; then
    log_warn "$file has no PrivateKey or no IPv4 Address: not imported."
    return 0
  fi
  env_set NORDVPN_WIREGUARD_PRIVATE_KEY "$key"
  env_set NORDVPN_WIREGUARD_ADDRESSES "$addr/32"
  env_set VPN_TYPE wireguard
  log_ok "imported the NordLynx key and address from $file; VPN_TYPE=wireguard"
}

import_nordvpn() {
  local file user pass vpn_type cuser cpass mode
  import_wireguard_conf
  vpn_type="$(env_get VPN_TYPE)"
  vpn_type="${vpn_type:-openvpn}"
  user="$(env_get NORDVPN_USER)"
  pass="$(env_get NORDVPN_PASSWORD)"

  if ((REIMPORT)) || [[ -z $user || -z $pass ]]; then
    if file="$(find_credential_file)"; then
      mode="$(stat -c %a -- "$file")"
      if ((8#$mode & 8#007)); then
        log_warn "$file is readable by everyone (mode $mode). Run: chmod 600 '$file'"
      fi
      {
        IFS= read -r cuser || true
        IFS= read -r cpass || true
      } <"$file"
      cuser="${cuser%$'\r'}"
      cpass="${cpass%$'\r'}"
      cuser="${cuser#"${cuser%%[![:space:]]*}"}"
      cuser="${cuser%"${cuser##*[![:space:]]}"}"
      if [[ -z $cuser ]]; then
        log_warn "$file has an empty first line (expected: line 1 user, line 2 password)."
      else
        if ((REIMPORT)) || [[ -z $user ]]; then
          env_set NORDVPN_USER "$cuser"
          log_ok "imported NORDVPN_USER from $file"
        fi
        if [[ -n $cpass ]] && { ((REIMPORT)) || [[ -z $pass ]]; }; then
          env_set NORDVPN_PASSWORD "$cpass"
          log_ok "imported NORDVPN_PASSWORD from $file"
        elif [[ -z $cpass ]]; then
          log_warn "$file has no second line (password)."
        fi
      fi
    else
      [[ $vpn_type != openvpn ]] ||
        log_warn "NORDVPN_USER/PASSWORD are empty and no credential file was found (looked in secrets/nordvpn-credential, ./nordvpn-credential)."
    fi
  else
    log_info "NORDVPN_USER/PASSWORD already set in .env"
  fi

  user="$(env_get NORDVPN_USER)"
  pass="$(env_get NORDVPN_PASSWORD)"
  case "$vpn_type" in
    openvpn)
      if [[ -z $user || -z $pass ]]; then
        NORD_READY=0
        log_warn "OpenVPN login incomplete: put service credentials in secrets/nordvpn-credential and re-run."
      elif [[ $user == *@* ]]; then
        warn_account_email
      fi
      ;;
    wireguard)
      if [[ -z "$(env_get NORDVPN_WIREGUARD_PRIVATE_KEY)" ]]; then
        NORD_READY=0
        log_warn "VPN_TYPE=wireguard but NORDVPN_WIREGUARD_PRIVATE_KEY is empty (see DEPLOY.md, section 11)."
      fi
      ;;
    *) die "VPN_TYPE must be openvpn or wireguard (got '$vpn_type')." ;;
  esac
}

# ------------------------------------------------------------------ step 3: preflight
FAILS=0
fail() {
  log_err "$*"
  FAILS=$((FAILS + 1))
}

nearest_existing() {
  local p="$1"
  while [[ ! -e $p && $p != / ]]; do p="$(dirname -- "$p")"; done
  printf '%s' "$p"
}

free_gb() { df -Pk -- "$1" | awk 'NR==2 { printf "%d", $4 / 1048576 }'; }

preflight() {
  local cv cfggb dgb

  if ! command -v docker >/dev/null 2>&1; then
    fail "docker is not installed. Install Docker Engine + compose plugin (DEPLOY.md, prerequisites)."
  elif ! docker info >/dev/null 2>&1; then
    fail "Cannot talk to the Docker daemon. Start it, or add this user to the 'docker' group, or run as root."
  else
    log_ok "docker daemon reachable"
    if cv="$(compose_version)" && [[ -n $cv ]]; then
      if version_ge "$cv" "$MIN_COMPOSE"; then
        log_ok "docker compose $cv (>= $MIN_COMPOSE)"
      else
        fail "docker compose $cv is too old: depends_on 'restart: true' needs >= $MIN_COMPOSE. Install docker-compose-plugin from Docker's apt repository."
      fi
    else
      fail "'docker compose' (v2 plugin) not found. Install docker-compose-plugin; the old 'docker-compose' v1 is not supported."
    fi
  fi

  if [[ -c /dev/net/tun ]]; then
    log_ok "/dev/net/tun present"
  else
    fail "/dev/net/tun is missing (Gluetun needs it). On a VM: sudo modprobe tun. In an LXC container, add to /etc/pve/lxc/<CTID>.conf on the Proxmox host: 'lxc.cgroup2.devices.allow: c 10:200 rwm' and 'lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file', then restart the container (DEPLOY.md, section 1.2)."
  fi

  load_env
  [[ ${CONFIG_ROOT:-} == /* ]] || fail "CONFIG_ROOT must be an absolute path in .env (got '${CONFIG_ROOT:-}')."
  [[ ${DATA_ROOT:-} == /* ]] || fail "DATA_ROOT must be an absolute path in .env (got '${DATA_ROOT:-}')."
  [[ ${PUID:-1000} =~ ^[0-9]+$ && ${PGID:-1000} =~ ^[0-9]+$ ]] || fail "PUID and PGID must be numbers in .env."

  if [[ ${CONFIG_ROOT:-} == /* ]]; then
    cfggb="$(free_gb "$(nearest_existing "$CONFIG_ROOT")")"
    if ((cfggb < MIN_CONFIG_GB)); then
      fail "CONFIG_ROOT has only ${cfggb} GiB free (need >= $MIN_CONFIG_GB)."
    else
      log_ok "CONFIG_ROOT free space: ${cfggb} GiB"
    fi
  fi
  if [[ ${DATA_ROOT:-} == /* ]]; then
    dgb="$(free_gb "$(nearest_existing "$DATA_ROOT")")"
    if ((dgb < MIN_DATA_GB)); then
      log_warn "DATA_ROOT has only ${dgb} GiB free (< $MIN_DATA_GB). Fine for a test, too small for a library."
    else
      log_ok "DATA_ROOT free space: ${dgb} GiB"
    fi
  fi

  if ((FAILS)); then
    die "$FAILS preflight check(s) failed. Fix them and re-run scripts/install.sh."
  fi
}

# ------------------------------------------------------------------ step 4: directories
ROOT_CMDS=()   # privileged commands to put in the generated script
ROOT_VERIFY=() # verification lines for that script

queue_root() { # queue_root VERIFY_LINE command...
  local verify="$1"
  shift
  local cmd
  printf -v cmd '%q ' "$@"
  ROOT_CMDS+=("${cmd% }")
  ROOT_VERIFY+=("$verify")
}

fix_owner() {
  local d="$1" want have fstype
  want="${PUID:-1000}:${PGID:-1000}"
  have="$(stat -c '%u:%g' -- "$d")"
  [[ $have == "$want" ]] && return 0
  fstype="$(stat -f -c %T -- "$d" 2>/dev/null || echo unknown)"
  case "$fstype" in
    nfs | nfs4 | cifs | smb | smb2 | smb3 | fuse* | 9p | v9fs | virtiofs)
      log_info "$d is on $fstype, owned by $have: ownership comes from the server (anonuid/anongid or squash), not changed"
      return 0
      ;;
  esac
  if chown -- "$want" "$d" 2>/dev/null; then
    log_ok "chown $want $d"
  else
    queue_root "[[ \"\$(stat -c %u:%g $(printf '%q' "$d"))\" == '$want' ]] || { echo 'ownership mismatch: $d' >&2; exit 1; }" \
      chown -- "$want" "$d"
  fi
}

ensure_dir() {
  local d="$1"
  if [[ ! -d $d ]]; then
    if mkdir -p -- "$d" 2>/dev/null; then
      log_ok "created $d"
    else
      queue_root "test -d $(printf '%q' "$d")" \
        install -d -o "${PUID:-1000}" -g "${PGID:-1000}" -m 0775 -- "$d"
      return 0
    fi
  fi
  fix_owner "$d"
}

# check_writable DIR: as PUID:PGID when we can (root + setpriv, or we are PUID).
check_writable() {
  local d="$1" puid="${PUID:-1000}" pgid="${PGID:-1000}"
  if is_root && command -v setpriv >/dev/null 2>&1; then
    setpriv --reuid="$puid" --regid="$pgid" --clear-groups test -w "$d" ||
      log_warn "$d is not writable by $puid:$pgid (NFS root_squash/export options? fix on the NFS server or with chown/chmod)."
  elif [[ "$(id -u)" == "$puid" ]]; then
    [[ -w $d ]] || log_warn "$d is not writable by $puid:$pgid."
  fi
}

write_root_script() {
  local f n i msg
  f="$(mktemp "${TMPDIR:-/tmp}/helios-arr-root-setup.XXXXXX")"
  n=${#ROOT_CMDS[@]}
  {
    echo '#!/usr/bin/env bash'
    echo '# Generated by scripts/install.sh: privileged steps it could not do itself.'
    echo 'set -euo pipefail'
    for ((i = 0; i < n; i++)); do
      msg="[$((i + 1))/$((n + 1))] ${ROOT_CMDS[$i]}"
      printf "echo '%s'\n" "${msg//\'/\'\\\'\'}"
      printf '%s\n' "${ROOT_CMDS[$i]}"
    done
    printf "echo '[%d/%d] verify'\n" "$((n + 1))" "$((n + 1))"
    printf '%s\n' "${ROOT_VERIFY[@]}"
    echo 'echo "All done. Re-run scripts/install.sh."'
  } >"$f"
  chmod 700 "$f"
  printf '%s' "$f"
}

prepare_dirs() {
  local d sub tdev mdev probe_t probe_m
  for d in "$CONFIG_ROOT" "$CONFIG_ROOT"/{gluetun,deluge,prowlarr,radarr,sonarr,jellyfin/config,jellyfin/cache,seerr} \
    "$DATA_ROOT" "$DATA_ROOT"/{torrents/{movies,tv},media/{movies,tv}} \
    "$DATA_ROOT/torrents" "$DATA_ROOT/media"; do
    ensure_dir "$d"
  done

  if ((${#ROOT_CMDS[@]})); then
    local script
    script="$(write_root_script)"
    log_warn "${#ROOT_CMDS[@]} step(s) need root (this user cannot create/chown them)."
    echo >&2
    echo "      Run, as a user with sudo (script content below):" >&2
    echo "        sudo bash $script" >&2
    echo "      ---- $script ----" >&2
    sed 's/^/      /' "$script" >&2
    echo "      ------------------------" >&2
    echo "      Then re-run: scripts/install.sh" >&2
    exit 3
  fi

  for sub in "$CONFIG_ROOT" "$DATA_ROOT/torrents" "$DATA_ROOT/media"; do
    check_writable "$sub"
  done

  # Hardlinks and atomic moves need torrents/ and media/ on one filesystem.
  tdev="$(stat -c %d -- "$DATA_ROOT/torrents")"
  mdev="$(stat -c %d -- "$DATA_ROOT/media")"
  if [[ $tdev != "$mdev" ]]; then
    log_warn "torrents/ and media/ are on DIFFERENT filesystems (device $tdev vs $mdev): hardlinks will not work, imports will copy and double the disk use. Put both under one mount (one NFS export / one disk)."
  else
    log_ok "torrents/ and media/ share one filesystem (device $tdev)"
    probe_t="$DATA_ROOT/torrents/.helios-hardlink-test.$$"
    probe_m="$DATA_ROOT/media/.helios-hardlink-test.$$"
    if [[ -w $DATA_ROOT/torrents && -w $DATA_ROOT/media ]]; then
      if : >"$probe_t" 2>/dev/null; then
        if ln -- "$probe_t" "$probe_m" 2>/dev/null; then
          log_ok "hardlink test passed"
        else
          log_warn "hardlink test FAILED even on one device (filesystem without hardlink support?). Imports will copy."
        fi
        rm -f -- "$probe_t" "$probe_m"
      fi
    fi
  fi
}

# ------------------------------------------------------------------ steps 5-8: --start
start_stack() {
  local host
  if ((NORD_READY == 0)); then
    die "VPN login is incomplete (see the warnings above). Fix it, then re-run with --start."
  fi
  host="$(app_host)"

  step "Pull images"
  dc pull --ignore-buildable
  log_ok "images pulled (the console image is built locally)"

  step "Start the stack (docker compose up -d --build)"
  if ! dc up -d --build; then
    gluetun_log_hints || true
    die "docker compose up failed. Inspect: docker compose ps; docker compose logs gluetun"
  fi

  step "Wait for health (up to ${WAIT_SECS}s)"
  if ! wait_container_ok "$C_GLUETUN" "$WAIT_SECS"; then
    gluetun_log_hints || true
    die "Gluetun did not become healthy. Logs: docker logs $C_GLUETUN"
  fi
  log_ok "gluetun healthy"
  local pair name url
  for pair in "radarr:${RADARR_PORT:-7878}/ping" "sonarr:${SONARR_PORT:-8989}/ping" \
    "prowlarr:${PROWLARR_PORT:-9696}/ping" "jellyfin:${JELLYFIN_PORT:-8096}/health" \
    "seerr:${SEERR_PORT:-5055}/api/v1/status" "deluge:${DELUGE_PORT:-8112}/"; do
    name="${pair%%:*}"
    url="http://$host:${pair#*:}"
    if wait_http "$url" "$WAIT_SECS"; then
      log_ok "$name answers on $url"
    else
      die "$name did not answer HTTP 200 on $url within ${WAIT_SECS}s. Logs: docker compose logs $name"
    fi
  done

  step "Run init (API bootstrap, idempotent)"
  if ! dc --profile init run --rm init; then
    die "init failed. It is idempotent: fix the cause (see its output) and run: docker compose --profile init run --rm init"
  fi
  log_ok "init finished"
}

# ------------------------------------------------------------------ main
step "Prepare .env (secrets)"
ensure_env

step "NordVPN login"
import_nordvpn

if ((ENV_ONLY)); then
  echo
  log_ok "env-only done. Edit .env if needed, then run scripts/install.sh"
  exit 0
fi

step "Preflight checks"
preflight

step "Create folders and check the data filesystem"
prepare_dirs

if ((START)); then
  start_stack
  echo
  log_ok "stack is up. Next: scripts/verify.sh --killswitch"
else
  echo
  log_ok "host is ready."
  if ((NORD_READY == 0)); then
    log_warn "VPN login still incomplete: fix it before starting the stack."
  fi
  log_info "Next: docker compose pull --ignore-buildable && docker compose up -d --build"
  log_info "      docker compose --profile init run --rm init"
  log_info "      scripts/verify.sh --killswitch      (or: scripts/install.sh --start)"
fi
