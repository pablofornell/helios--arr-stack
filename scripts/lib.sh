#!/usr/bin/env bash
# Shared helpers for the Helios *arr stack host scripts. Source it, do not run it.
#
#   SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
#   source "$SCRIPT_DIR/lib.sh"
#
# Side effect: the working directory becomes the repository root, so that
# `docker compose` finds compose.yaml and .env. The directory the caller was in
# is kept in INVOCATION_DIR (use it to resolve relative paths given by the user).
# shellcheck shell=bash

if [[ -n "${HELIOS_LIB_LOADED:-}" ]]; then
  return 0
fi
HELIOS_LIB_LOADED=1

LIB_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname -- "$LIB_DIR")"
INVOCATION_DIR="$PWD"
ENV_FILE="$REPO_ROOT/.env"
ENV_EXAMPLE="$REPO_ROOT/.env.example"
export LIB_DIR REPO_ROOT INVOCATION_DIR ENV_FILE ENV_EXAMPLE

cd -- "$REPO_ROOT" || return 1

# Container names (fixed by compose.yaml).
export C_GLUETUN=helios-gluetun C_DELUGE=helios-deluge

# ---------------------------------------------------------------- logging
# Colour only when stdout and stderr are terminals and NO_COLOR is unset.
if [[ -t 1 && -t 2 && -z "${NO_COLOR:-}" ]]; then
  C_RED=$'\033[31m' C_GREEN=$'\033[32m' C_YELLOW=$'\033[33m'
  C_DIM=$'\033[2m' C_BOLD=$'\033[1m' C_RESET=$'\033[0m'
else
  C_RED='' C_GREEN='' C_YELLOW='' C_DIM='' C_BOLD='' C_RESET=''
fi
export C_RED C_GREEN C_YELLOW C_DIM C_BOLD C_RESET

STEP_N=0
STEP_TOTAL=0

# step "message": prints "[n/total] message". Set STEP_TOTAL before the first call.
step() {
  STEP_N=$((STEP_N + 1))
  printf '%s[%d/%d]%s %s\n' "$C_BOLD" "$STEP_N" "$STEP_TOTAL" "$C_RESET" "$*"
}
log_info() { printf '      %s\n' "$*"; }
log_ok() { printf '      %sOK%s    %s\n' "$C_GREEN" "$C_RESET" "$*"; }
log_warn() { printf '      %sWARN%s  %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
log_err() { printf '      %sERROR%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; }
die() {
  log_err "$*"
  exit 1
}

# ---------------------------------------------------------------- checks
is_root() { [[ ${EUID:-$(id -u)} -eq 0 ]]; }

# require_cmd name [hint]
require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "'$1' is required but not installed.${2:+ $2}"
}

# require_docker: docker CLI present and daemon reachable by the current user.
require_docker() {
  require_cmd docker "Install Docker Engine with the compose plugin (see DEPLOY.md)."
  if ! docker info >/dev/null 2>&1; then
    die "Cannot talk to the Docker daemon. Is it running? Is this user in the 'docker' group (or root)? Try: sudo $0 ..."
  fi
}

# version_ge A B: true when version A >= version B.
version_ge() {
  [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | sed -n 1p)" == "$2" ]]
}

# compose_version: prints the compose plugin version without a leading "v".
compose_version() {
  local v
  v="$(docker compose version --short 2>/dev/null)" || return 1
  printf '%s' "${v#v}"
}

# dc ...: docker compose, always from the repository root.
dc() { docker compose "$@"; }

# ---------------------------------------------------------------- .env handling
# .env is parsed, never sourced: values may contain characters bash would
# interpret. Rules follow docker compose: KEY=value, optional single or double
# quotes, trailing " # comment" ignored on unquoted values.
_env_unquote() {
  local v="$1" re_sq re_dq
  re_sq="^'(.*)'[[:space:]]*(#.*)?\$"
  re_dq='^"(.*)"[[:space:]]*(#.*)?$'
  v="${v#"${v%%[![:space:]]*}"}"
  if [[ $v =~ $re_sq ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ $v =~ $re_dq ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    v="${v%%[[:space:]]#*}"
    v="${v%"${v##*[![:space:]]}"}"
    printf '%s' "$v"
  fi
}

# env_get KEY [FILE]: value of KEY (last definition wins), empty if absent.
env_get() {
  local key="$1" file="${2:-$ENV_FILE}" line val="" re
  re="^[[:space:]]*${key}=(.*)\$"
  [[ -f $file ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    line="${line%$'\r'}"
    if [[ $line =~ $re ]]; then
      val="$(_env_unquote "${BASH_REMATCH[1]}")"
    fi
  done <"$file"
  printf '%s' "$val"
}

# env_set KEY VALUE [FILE]: replace (or append) KEY, keep mode 600, never echo VALUE.
env_set() {
  local key="$1" val="$2" file="${3:-$ENV_FILE}" tmp
  # Quote values that compose would interpret ($, spaces, #, ...).
  if [[ $val =~ [^A-Za-z0-9_.@:/+=,%-] ]]; then
    [[ $val != *\'* ]] || die "Value for $key contains a single quote, which cannot be stored in .env safely."
    val="'$val'"
  fi
  tmp="$(umask 077 && mktemp "${file}.XXXXXX")"
  KEY="$key" VAL="$val" awk '
    BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VAL"]; done = 0 }
    index($0, k "=") == 1 { if (!done) { print k "=" v; done = 1 }; next }
    { print }
    END { if (!done) print k "=" v }
  ' "$file" >"$tmp"
  chmod 600 "$tmp"
  mv -f -- "$tmp" "$file"
}

# load_env: export every KEY=value of .env into this shell (file wins).
load_env() {
  local file="$ENV_FILE" line key re='^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$'
  [[ -f $file ]] || die "$file not found. Run scripts/install.sh first."
  while IFS= read -r line || [[ -n $line ]]; do
    line="${line%$'\r'}"
    if [[ $line =~ $re ]]; then
      key="${BASH_REMATCH[1]}"
      export "$key=$(_env_unquote "${BASH_REMATCH[2]}")"
    fi
  done <"$file"
}

# ---------------------------------------------------------------- random secrets
# rand_hex: 32 hex chars.
rand_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    od -An -tx1 -N16 /dev/urandom | tr -d ' \n'
  fi
}

# rand_urlsafe: 24 url-safe chars (A-Z a-z 0-9 - _).
rand_urlsafe() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | cut -c1-24
  else
    head -c 48 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-24
  fi
}

# ---------------------------------------------------------------- docker / http helpers
# container_state NAME: "<status>|<health>" (health "none" if no healthcheck,
# status "missing" if the container does not exist).
container_state() {
  local out
  out="$(docker inspect -f '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$1" 2>/dev/null)" || out=""
  printf '%s' "${out:-missing|none}"
}

# wait_container_ok NAME SECONDS: wait until running and (healthy or no healthcheck).
wait_container_ok() {
  local name="$1" timeout="$2" deadline st
  deadline=$((SECONDS + timeout))
  while :; do
    st="$(container_state "$name")"
    case "$st" in
      running\|healthy | running\|none) return 0 ;;
      missing\|*) return 1 ;;
    esac
    ((SECONDS < deadline)) || return 1
    sleep 3
  done
}

# http_code URL: prints the HTTP status code ("000" when unreachable).
http_code() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$1" 2>/dev/null || true
}

# wait_http URL SECONDS: wait for HTTP 200.
wait_http() {
  local url="$1" timeout="$2" deadline
  deadline=$((SECONDS + timeout))
  while :; do
    [[ "$(http_code "$url")" == 200 ]] && return 0
    ((SECONDS < deadline)) || return 1
    sleep 3
  done
}

# app_host: address to reach the published ports from the host itself.
app_host() {
  case "${BIND_ADDRESS:-0.0.0.0}" in
    '' | 0.0.0.0) printf '127.0.0.1' ;;
    *) printf '%s' "$BIND_ADDRESS" ;;
  esac
}

# ---------------------------------------------------------------- NordVPN hints
# nord_creds_hint: how to obtain NordVPN service credentials (plain lines).
nord_creds_hint() {
  cat <<'HINT'
NordVPN OpenVPN does NOT accept the account e-mail/password. It needs SERVICE credentials:
Nord Account -> NordVPN -> "Set up NordVPN manually" -> Service credentials.
Put them (line 1 user, line 2 password) in secrets/nordvpn-credential and run:
scripts/install.sh --reimport-nordvpn   then   docker compose up -d
HINT
}

# gluetun_log_hints: scan Gluetun logs for well-known failures and print the fix.
# Returns 0 when AUTH_FAILED was found, 1 otherwise. Always safe to call.
gluetun_log_hints() {
  local logs rc=1
  logs="$(docker logs --tail 600 "$C_GLUETUN" 2>&1 || true)"
  if grep -Eiq 'AUTH_FAILED|auth-failure|authentication failed' <<<"$logs"; then
    log_err "Gluetun reports AUTH_FAILED: NordVPN rejected the OpenVPN login."
    nord_creds_hint | sed 's/^/        /' >&2
    rc=0
  fi
  if grep -Eiq 'cannot open TUN/TAP|/dev/net/tun' <<<"$logs"; then
    log_err "Gluetun cannot open /dev/net/tun. In an LXC container add the tun device (see DEPLOY.md, section 1.2)."
  fi
  return "$rc"
}
