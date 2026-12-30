#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" || "${TESROID_INSTALL_SKIP_START:-0}" == "1" ]]; then
  DRY_RUN=1
fi

check_platform() {
  local os_name arch_name
  os_name="$(uname -s)"
  arch_name="$(uname -m)"

  if [[ "${os_name}" != "Linux" ]]; then
    echo "Unsupported OS: ${os_name}. Tesroid install.sh supports Linux x86_64 (amd64) only." >&2
    echo "On Windows, run scripts/install.ps1 from PowerShell." >&2
    exit 1
  fi

  if [[ "${arch_name}" != "x86_64" ]]; then
    echo "Unsupported architecture: ${arch_name}. Official prebuilt images and install.sh target x86_64 (linux/amd64); for ARM64 local CPU builds, see docs/DEPLOYMENT.md." >&2
    exit 1
  fi
}

check_memory() {
  if [[ ! -r /proc/meminfo ]]; then
    return 0
  fi

  local mem_kb mem_mb
  mem_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)"
  if [[ -n "${mem_kb}" ]]; then
    mem_mb=$(( mem_kb / 1024 ))
    if (( mem_mb < 2048 )); then
      echo "Warning: Detected ${mem_mb} MiB RAM. At least 2048 MiB (2 GB) is recommended." >&2
      local confirm="y"
      if [[ -t 0 ]]; then
        read -r -p "Continue anyway? [y/N]: " confirm
      fi
      if [[ ! "${confirm}" =~ ^[Yy]$ ]]; then
        echo "Installation cancelled." >&2
        exit 1
      fi
    fi
  fi
}

check_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "Docker is not installed. Please install Docker Engine and Docker Compose v2 first." >&2
    exit 1
  fi

  if ! docker compose version >/dev/null 2>&1; then
    echo "Docker Compose v2 ('docker compose') is required." >&2
    exit 1
  fi

  if (( DRY_RUN == 0 )) && ! docker info >/dev/null 2>&1; then
    echo "Docker daemon is not running or current user lacks permission to access it." >&2
    exit 1
  fi
}

detect_gpu_profile() {
  if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L 2>/dev/null | grep -qE '^GPU [0-9]+:'; then
    if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -qi "nvidia"; then
      echo "nvidia"
      return 0
    fi
    echo "Note: NVIDIA GPU detected, but Docker nvidia runtime was not detected; checking VAAPI fallback." >&2
  fi

  local render_node
  for render_node in /dev/dri/renderD*; do
    if [[ -e "${render_node}" ]]; then
      echo "vaapi"
      return 0
    fi
  done

  echo "cpu"
}

check_dri_group_permissions() {
  local node="/dev/dri/renderD128"
  if [[ ! -e "${node}" ]]; then
    for candidate in /dev/dri/renderD*; do
      if [[ -e "${candidate}" ]]; then
        node="${candidate}"
        break
      fi
    done
  fi
  if [[ ! -e "${node}" ]]; then
    return 0
  fi

  local group_name target_user
  group_name="$(stat -c '%G' "${node}" 2>/dev/null || true)"
  target_user="${SUDO_USER:-${USER:-root}}"
  if [[ -n "${group_name}" ]] && ! id -nG "${target_user}" 2>/dev/null | tr ' ' '\n' | grep -qx "${group_name}"; then
    echo "Info: User '${target_user}' is not in group '${group_name}' for ${node}."
    if command -v usermod >/dev/null 2>&1 && (( EUID == 0 )); then
      usermod -aG "${group_name}" "${target_user}" || true
    else
      echo "Run 'sudo usermod -aG ${group_name} ${target_user}' if rootless Docker cannot access ${node}."
    fi
  fi
}

is_valid_url_authority() {
  local authority="$1"
  local host port
  if [[ -z "${authority}" ]]; then
    return 1
  fi
  if [[ "${authority}" =~ ^\[([0-9A-Fa-f:]+)\](:([0-9]+))?$ ]]; then
    host="${BASH_REMATCH[1]}"
    port="${BASH_REMATCH[3]}"
    [[ -n "${host}" ]] || return 1
  elif [[ "${authority}" =~ ^([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*)(:([0-9]+))?$ ]]; then
    host="${BASH_REMATCH[1]}"
    port="${BASH_REMATCH[6]}"
  else
    return 1
  fi
  if [[ -n "${port}" ]]; then
    [[ "${port}" =~ ^[0-9]+$ ]] || return 1
    (( 10#${port} >= 1 && 10#${port} <= 65535 )) || return 1
  fi
  return 0
}

urlencode_rfc3986() {
  local str="$1"
  local i ch hex out=""
  local LC_ALL=C
  for (( i = 0; i < ${#str}; i++ )); do
    ch="${str:i:1}"
    case "${ch}" in
      [a-zA-Z0-9.~_-]) out+="${ch}" ;;
      *)
        printf -v hex '%%%02X' "'${ch}"
        out+="${hex}"
        ;;
    esac
  done
  printf '%s' "${out}"
}

format_env_value() {
  local val="$1"
  if [[ -z "${val}" ]]; then
    printf '%s' ""
    return 0
  fi
  if [[ "${val}" != *'$'* ]] && [[ "${val}" != "'"* ]] && [[ "${val}" != '"'* ]]; then
    printf '%s' "${val}"
    return 0
  fi
  if [[ "${val}" != *"'"* ]]; then
    printf "'%s'" "${val}"
    return 0
  fi
  local esc="${val//\\/\\\\}"
  esc="${esc//\"/\\\"}"
  esc="${esc//\$/\\\$}"
  printf '"%s"' "${esc}"
}

normalize_signaling_url() {
  local raw="$1"
  if [[ -z "${raw}" ]]; then
    echo ""
    return 0
  fi
  if [[ "${raw}" =~ [[:space:][:cntrl:]] ]]; then
    return 1
  fi
  if [[ "${raw}" =~ ^https://([^/?#]+)(/[^#\\]*)?$ ]]; then
    is_valid_url_authority "${BASH_REMATCH[1]}" || return 1
    echo "wss://${BASH_REMATCH[1]}/_relay/connect"
    return 0
  fi
  if [[ "${raw}" =~ ^http://([^/?#]+)(/[^#\\]*)?$ ]]; then
    is_valid_url_authority "${BASH_REMATCH[1]}" || return 1
    echo "ws://${BASH_REMATCH[1]}/_relay/connect"
    return 0
  fi
  if [[ "${raw}" =~ ^(wss?)://([^/?#]+)/?$ ]]; then
    is_valid_url_authority "${BASH_REMATCH[2]}" || return 1
    echo "${BASH_REMATCH[1]}://${BASH_REMATCH[2]}/_relay/connect"
    return 0
  fi
  if [[ "${raw}" =~ ^(wss?)://([^/?#]+)(/[^#\\]+)$ ]]; then
    is_valid_url_authority "${BASH_REMATCH[2]}" || return 1
    echo "${BASH_REMATCH[1]}://${BASH_REMATCH[2]}${BASH_REMATCH[3]}"
    return 0
  fi
  return 1
}

validate_relay_token() {
  local token="$1"
  if [[ "${#token}" -lt 16 ]] || [[ "${token}" =~ [[:space:][:cntrl:]] ]]; then
    return 1
  fi
  return 0
}

normalize_turn_api_url() {
  local raw="$1"
  if [[ -z "${raw}" ]]; then
    echo ""
    return 0
  fi
  if [[ "${raw}" =~ [[:space:][:cntrl:]] ]]; then
    return 1
  fi
  if [[ "${raw}" =~ ^https://([^/?#]+)(/[^#\\]*)?$ ]]; then
    is_valid_url_authority "${BASH_REMATCH[1]}" || return 1
    echo "${raw}"
    return 0
  fi
  if [[ "${raw}" == *"://"* ]] || [[ "${raw}" == *"/"* ]] || [[ "${raw}" == *"\\"* ]] || [[ "${raw}" == *"?"* ]] || [[ "${raw}" == *"#"* ]]; then
    return 1
  fi
  echo "https://rtc.live.cloudflare.com/v1/turn/keys/$(urlencode_rfc3986 "${raw}")/credentials/generate-ice-servers"
  return 0
}

validate_turn_api_token() {
  local token="$1"
  if [[ -z "${token}" ]] || [[ "${token}" =~ [[:space:][:cntrl:]] ]]; then
    return 1
  fi
  return 0
}

prompt_inputs() {
  local default_port="9001"
  local default_tz="Asia/Tokyo"
  local default_locale="ja-JP"

  TESROID_PORT="${default_port}"
  TZ="${default_tz}"
  LOCALE="${default_locale}"
  TRANSPORT_MODE="ws"
  WEBRTC_SIGNALING_URL=""
  WEBRTC_RELAY_TOKEN=""
  WEBRTC_ICE_SERVERS=""
  WEBRTC_TURN_API_URL=""
  WEBRTC_TURN_API_TOKEN=""
  WEBRTC_TURN_TTL_SECONDS="3600"

  if [[ -t 0 ]]; then
    local input_port input_tz input_locale input_signal_url input_relay_token input_turn_key input_turn_token
    read -r -p "Host port [9001]: " input_port
    TESROID_PORT="${input_port:-${default_port}}"

    read -r -p "Timezone [Asia/Tokyo]: " input_tz
    TZ="${input_tz:-${default_tz}}"

    read -r -p "Browser locale [ja-JP]: " input_locale
    LOCALE="${input_locale:-${default_locale}}"

    read -r -p "WebRTC Signaling URL (wss://.../_relay/connect or https://...workers.dev, press Enter for local/WS mode): " input_signal_url
    if [[ -n "${input_signal_url}" ]]; then
      if ! WEBRTC_SIGNALING_URL="$(normalize_signaling_url "${input_signal_url}")"; then
        echo "Invalid WebRTC Signaling URL format." >&2
        exit 1
      fi
      read -r -s -p "WEBRTC_RELAY_TOKEN (from deploy/relay-worker/setup.mjs): " input_relay_token
      echo ""
      if ! validate_relay_token "${input_relay_token}"; then
        echo "Invalid WEBRTC_RELAY_TOKEN (minimum 16 characters, no whitespace)." >&2
        exit 1
      fi
      TRANSPORT_MODE="webrtc"
      WEBRTC_RELAY_TOKEN="${input_relay_token}"
      WEBRTC_ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"}]'

      echo "Note: TURN relay is required for Tesla in-car browsers (device auth ON is also required)."
      read -r -p "Cloudflare Realtime TURN Key ID or https:// TURN API URL (press Enter to configure later in .env): " input_turn_key
      if [[ -n "${input_turn_key}" ]]; then
        if ! WEBRTC_TURN_API_URL="$(normalize_turn_api_url "${input_turn_key}")"; then
          echo "Invalid TURN Key ID or HTTPS TURN API URL format." >&2
          exit 1
        fi
        read -r -s -p "WEBRTC_TURN_API_TOKEN (Cloudflare Realtime TURN API Token): " input_turn_token
        echo ""
        if ! validate_turn_api_token "${input_turn_token}"; then
          echo "Invalid WEBRTC_TURN_API_TOKEN (must be non-empty without whitespace)." >&2
          exit 1
        fi
        WEBRTC_TURN_API_TOKEN="${input_turn_token}"
      fi
    fi
  fi

  if [[ ! "${TESROID_PORT}" =~ ^[0-9]+$ ]] || (( TESROID_PORT < 1 || TESROID_PORT > 65535 )); then
    echo "Invalid host port: ${TESROID_PORT}" >&2
    exit 1
  fi
}

write_env_file() {
  local gpu_profile="$1"
  local tmp_env
  tmp_env="$(umask 077 && mktemp "./.env.tmp.XXXXXX")"
  chmod 0600 "${tmp_env}"
  if ! cat > "${tmp_env}" <<EOF
COMPOSE_PROFILES=${gpu_profile}
TESROID_PORT=${TESROID_PORT}
PORT=8080
DATA_DIR=/data
DISPLAY=:99
LOCALE=${LOCALE}
TZ=${TZ}
ENCODER_MODE=auto
VAAPI_DEVICE=
LIBVA_DRIVER_NAME=
TELEMETRY_LOG_DIR=
TESROID_LOG_DIR=
TRUST_PROXY=false
TRANSPORT_MODE=${TRANSPORT_MODE}
WEBRTC_SIGNALING_URL=$(format_env_value "${WEBRTC_SIGNALING_URL}")
WEBRTC_RELAY_TOKEN=$(format_env_value "${WEBRTC_RELAY_TOKEN}")
WEBRTC_ICE_SERVERS=$(format_env_value "${WEBRTC_ICE_SERVERS}")
WEBRTC_TURN_API_URL=$(format_env_value "${WEBRTC_TURN_API_URL}")
WEBRTC_TURN_API_TOKEN=$(format_env_value "${WEBRTC_TURN_API_TOKEN}")
WEBRTC_TURN_TTL_SECONDS=${WEBRTC_TURN_TTL_SECONDS}
BUFFER_HOLD_EXPIRE_MINUTES=10
ALLOW_FILE_URL=false
TUNNEL_TOKEN=
EOF
  then
    rm -f "${tmp_env}"
    return 1
  fi
  chmod 0600 "${tmp_env}"
  mv -f "${tmp_env}" .env
  chmod 0600 .env
}

ensure_compose_file() {
  if [[ -f docker-compose.yml ]]; then
    return 0
  fi

  echo "docker-compose.yml not found in $(pwd)." >&2
  echo "Download docker-compose.yml from the Tesroid repository into this directory and re-run." >&2
  exit 1
}

confirm_env_overwrite() {
  if [[ -f .env ]] && [[ -t 0 ]]; then
    echo "Warning: Existing .env found in $(pwd)." >&2
    local overwrite="n"
    read -r -p "Overwrite existing .env? [y/N]: " overwrite
    if [[ ! "${overwrite}" =~ ^[Yy]$ ]]; then
      echo "Installation cancelled." >&2
      exit 1
    fi
  fi
}

main() {
  check_platform
  check_memory
  check_docker

  if (( DRY_RUN == 0 )); then
    ensure_compose_file
  fi

  local gpu_profile
  gpu_profile="$(detect_gpu_profile)"
  echo "Detected GPU profile: ${gpu_profile}"
  if [[ "${gpu_profile}" == "vaapi" ]]; then
    check_dri_group_permissions
  fi

  confirm_env_overwrite
  prompt_inputs
  write_env_file "${gpu_profile}"
  unset WEBRTC_RELAY_TOKEN WEBRTC_TURN_API_TOKEN

  if (( DRY_RUN == 1 )); then
    echo "Dry run complete: generated .env (0600) with COMPOSE_PROFILES=${gpu_profile}."
    return 0
  fi

  docker compose pull
  docker compose up -d --remove-orphans
  echo "Tesroid started (profile=${gpu_profile}). Health check: http://127.0.0.1:${TESROID_PORT}/api/health"
}

main "$@"
