#!/usr/bin/env bash
set -euo pipefail
umask 077

lab=/opt/forwardmax-lab
default_image=ghcr.io/mingeven/forwardmax@sha256:9b7898deec1af3fac98dd30211cc403fad92f78d904cb7fa0058ad6dbabafede
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source_dir="$(cd -- "$script_dir/../deploy" && pwd)"
source "$script_dir/lib/forwardmax-lab-host.sh"
source "$script_dir/lib/forwardmax-lab-proxy.sh"
docker_cli=(docker --host unix:///var/run/docker.sock)

configure_compose() {
  local manifest=lab-panel.compose.yml
  if [[ "$mode" == shared ]]; then manifest=lab-panel.shared.compose.yml; fi
  compose=("${docker_cli[@]}" compose --project-name forwardmax-lab --project-directory "$lab" --env-file "$lab/lab.env" -f "$lab/$manifest")
  if [[ -f "$lab/production-exit.override.yml" ]]; then compose+=(-f "$lab/production-exit.override.yml"); fi
}

update_agent_ingress_template() {
  local template=lab-panel.Caddyfile previous
  [[ "$mode" != shared ]] || template=lab-panel.shared.Caddyfile
  if cmp -s "$source_dir/$template" "$lab/$template"; then return 0; fi
  previous="$(mktemp "$lab/.ingress-template.XXXXXX")" || return 1
  if ! cp -- "$lab/$template" "$previous"; then
    rm -f -- "$previous"
    return 1
  fi
  if install -m 600 "$source_dir/$template" "$lab/$template" &&
    "${compose[@]}" up -d --no-deps --force-recreate https && wait_ingress; then
    rm -f -- "$previous"
    return 0
  fi
  mv -fT -- "$previous" "$lab/$template"
  "${compose[@]}" up -d --no-deps --force-recreate https || true
  return 1
}

usage() {
  cat <<'USAGE'
Forwardmax isolated Ubuntu/Debian lab

  preflight [DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4] [--mode standalone|shared] [--port PORT] [--accept-test-risk]
  install DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 [IMAGE@sha256:DIGEST|sha256:LOCAL_IMAGE_ID] [--mode standalone|shared] [--port PORT] [--accept-test-risk]
  open
  restart
  status
  logs
  backup
  upgrade IMAGE@sha256:DIGEST
  rollback BACKUP_ID
  uninstall [--proxy-detached]

Install defaults to a fixed Forwardmax test image digest and limits initial
HTTPS access to ADMIN_SOURCE_IPV4. Complete the SQLite and administrator
wizard in your browser. Updated images admit authenticated Agent traffic
from other IPv4 addresses after setup. The open action also opens the panel.
Preflight reads host readiness without installing packages or starting services.
Standalone owns TCP 80/443. Shared mode owns 127.0.0.1:9810 by default.
Shared install writes private Caddy/Nginx snippets for the proxy owner to apply.
Detach the dedicated shared proxy route before confirming uninstall.
Ubuntu 20.04 and Debian 11 show security maintenance warnings. Use
--accept-test-risk to explicitly acknowledge test use. Technical checks still apply.
Uninstall leaves the panel data, TLS state, backups and settings intact.
USAGE
}

fail() {
  printf '[ERROR] %s\n' "$*" >&2
  exit 1
}

valid_ipv4() {
  local val="$1" part
  [[ "$val" =~ ^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$ ]] || return 1
  local parts
  IFS=. read -r -a parts <<< "$val"
  for part in "${parts[@]}"; do
    (( part <= 255 )) || return 1
  done
  [[ "$val" != 0.0.0.0 && "$val" != 255.255.255.255 ]]
}

valid_domain() {
  local name="$1"
  local label labels
  [[ "$name" == *.* && "$name" != *..* && "$name" != *. && "${#name}" -le 253 && "${name##*.}" =~ [a-z] ]] || return 1
  IFS=. read -r -a labels <<< "$name"
  for label in "${labels[@]}"; do
    [[ "$label" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
  done
}

valid_internal_port() {
  [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 && $1 != 80 && $1 != 443 ))
}

parse_deploy_args() {
  requested_mode=standalone
  requested_port=9810
  accept_test_risk=no
  local port_set=no
  deploy_args=()
  while (( $# )); do
    case "$1" in
      --mode) (( $# >= 2 )) || fail "Missing mode."; requested_mode="$2"; shift 2 ;;
      --port) (( $# >= 2 )) || fail "Missing internal port."; requested_port="$2"; port_set=yes; shift 2 ;;
      --accept-test-risk) accept_test_risk=yes; shift ;;
      --*) fail "Unsupported option $1." ;;
      *) deploy_args+=("$1"); shift ;;
    esac
  done
  [[ "$requested_mode" == standalone || "$requested_mode" == shared ]] || fail "Choose --mode standalone or shared."
  if [[ "$port_set" == yes && "$requested_mode" != shared ]]; then
    fail "--port sets the shared reverse-proxy upstream port. Use it with --mode shared."
  fi
  valid_internal_port "$requested_port" || fail "Choose a TCP port from 1 to 65535 other than 80 or 443."
}

valid_image() {
  [[ "$1" =~ ^sha256:[a-f0-9]{64}$ ||
    "$1" =~ ^[a-z0-9]+([._:-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)+@sha256:[a-f0-9]{64}$ ]]
}

engine_ready() {
  lab_version_at_least "$("${docker_cli[@]}" version --format '{{.Server.Version}}' 2>/dev/null)" "$lab_min_engine" &&
    lab_version_at_least "$("${docker_cli[@]}" compose version --short 2>/dev/null)" "$lab_min_compose" &&
    [[ "$("${docker_cli[@]}" info --format '{{json .SecurityOptions}}' 2>/dev/null)" != *rootless* ]]
}

check_network() {
  local records ipv6
  [[ -n "$(ip -4 -o address show to "$bind/32")" ]] || fail "$bind is not an IPv4 address assigned to this server."
  records="$(dig -4 +time=3 +tries=2 +short A "$domain.")"
  ipv6="$(dig -4 +time=3 +tries=2 +short AAAA "$domain.")"
  grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' <<< "$records" ||
    fail "Configure a direct public DNS A record for $domain."
  if grep -q ':' <<< "$ipv6"; then
    fail "Remove the lab DNS AAAA record before installing the IPv4-only listener."
  fi
  ip -4 route get 1.1.1.1 >/dev/null || fail "The server has no IPv4 egress route."
  printf 'DNS A records for %s: %s\n' "$domain" "$records"
}

port_in_use() {
  local port="$1"
  [[ -n "$(ss -H -ltn "( sport = :$port )")" ]] ||
    grep -Eq ":${port}->" <<< "$published_ports"
}

report_proxy_environment() {
  local proxy installed active port detected container_info listeners
  published_ports="$("${docker_cli[@]}" ps --format '{{.Ports}}' 2>/dev/null || true)"
  container_info="$("${docker_cli[@]}" ps --format '{{.Image}} {{.Names}}' 2>/dev/null || true)"
  listeners="$(ss -H -ltnp '( sport = :80 or sport = :443 )' 2>/dev/null || true)"
  for proxy in caddy nginx; do
    installed=not-found active=not-detected detected=not-detected
    if command -v "$proxy" >/dev/null; then installed=found; fi
    if systemctl is-active --quiet "$proxy.service" 2>/dev/null || grep -Fq "\"$proxy\"" <<< "$listeners"; then active=found; fi
    if grep -Eiq "(^|[[:space:]/])$proxy([[:space:]:@./_-]|$)" <<< "$container_info"; then detected=found; fi
    printf '%s: binary=%s service/listener=%s container=%s\n' "$proxy" "$installed" "$active" "$detected"
  done
  printf 'Deployment mode: %s\n' "$mode"
  if command -v ss >/dev/null; then
    for port in 80 443 "$internal_port"; do
      if port_in_use "$port"; then
        printf 'TCP %s: occupied\n' "$port"
      else
        printf 'TCP %s: no listener detected\n' "$port"
      fi
    done
  else
    printf 'Port inspection requires ss from iproute2.\n'
  fi
}

check_ports() {
  if [[ "$mode" == shared ]]; then
    if port_in_use "$internal_port"; then
      fail "TCP $internal_port is already occupied. Choose another shared --port."
    fi
  elif port_in_use 80 || port_in_use 443; then
    fail "TCP 80 or 443 is already occupied. Use --mode shared with your existing reverse proxy."
  fi
}

saved_value() {
  local key="$1"
  awk -v key="$key" 'index($0,key "=")==1 {print substr($0,length(key)+2)}' "$lab/lab.env"
}

write_state() {
  local pending
  pending="$(mktemp "$lab/.env.XXXXXX")" || return 1
  printf 'DOMAIN=%s\nBIND_IPV4=%s\nADMIN_SOURCE_IPV4=%s\nALLOWED_IPV4=%s\nPANEL_IMAGE=%s\nDEPLOY_MODE=%s\nINTERNAL_PORT=%s\nPROXY_TOKEN=%s\n' \
    "$domain" "$bind" "$admin" "$allowed" "$image" "$mode" "$internal_port" "$proxy_token" > "$pending" &&
    mv -fT -- "$pending" "$lab/lab.env"
}

check_image() {
  local image_ref="$1" arch
  valid_image "$image_ref" || fail "Use a reviewed registry digest or a verified local Docker image ID."
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    aarch64) arch=arm64 ;;
    *) fail "Only amd64 and arm64 are supported." ;;
  esac
  if ! "${docker_cli[@]}" image inspect "$image_ref" >/dev/null 2>&1; then
    [[ "$image_ref" != sha256:* ]] || fail "Load the verified local image before installing it."
    "${docker_cli[@]}" pull --platform "linux/$arch" "$image_ref" || return 1
  fi
  [[ "$("${docker_cli[@]}" image inspect "$image_ref" --format '{{.Os}}/{{.Architecture}}')" == "linux/$arch" ]]
}

probe_panel() {
  "${compose[@]}" exec -T panel node -e '
    const fs = require("node:fs");
    (async () => {
      const request = async (path) => {
        const response = await fetch("http://127.0.0.1:3000" + path, { signal: AbortSignal.timeout(2500) });
        if (!response.ok) throw Error("HTTP " + response.status);
        return await response.json();
      };
      const health = await request("/api/database-health");
      const status = await request("/api/trpc/setup.status");
      const setup = status.result?.data?.json;
      if (!setup || !["healthy", "not_configured"].includes(health.state)) process.exit(1);
      const initialized = health.state === "healthy" && setup.databaseType === "sqlite"
        && setup.setupComplete === true && setup.hasAdmin === true;
      if (process.argv[1] === "initialized") {
        if (!initialized) process.exit(1);
        const config = JSON.parse(fs.readFileSync("/data/database.json", "utf8"));
        if (config.type !== "sqlite" || config.sqlite?.path !== "/data/forwardx.db") process.exit(1);
      }
      console.log("Database: " + health.state + ", administrator initialized: " + initialized);
    })().catch(() => process.exit(1));
  ' "$1"
}

wait_panel() {
  local attempt
  for ((attempt=0; attempt<30; attempt++)); do
    if probe_panel "$1" 2>/dev/null; then return 0; fi
    sleep 1
  done
  printf '[ERROR] Panel readiness check timed out. Run logs to diagnose.\n' >&2
  return 1
}

wait_https() {
  local attempt code=""
  for ((attempt=0; attempt<30; attempt++)); do
    if code="$(curl -4 --noproxy '*' --resolve "$domain:443:$bind" -sS -o /dev/null \
      -w '%{http_code}' --max-time 4 "https://$domain/api/database-health" 2>/dev/null)" &&
      [[ "$code" == 200 || ( "$code" == 403 && "$allowed" != 0.0.0.0/0 ) ]]; then
      printf 'Verified HTTPS and certificate: https://%s/\n' "$domain"
      return 0
    fi
    sleep 1
  done
  printf '[ERROR] HTTPS readiness failed (HTTP %s). Check public DNS, inbound TCP 80/443 and Caddy logs.\n' "${code:-000}" >&2
  return 1
}

wait_ingress() {
  if [[ "$mode" == standalone ]]; then
    wait_https
    return
  fi

  local attempt code
  local url="http://127.0.0.1:$internal_port/api/database-health"
  for ((attempt=0; attempt<30; attempt++)); do
    if code="$(curl -4 --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 4 "$url" 2>/dev/null)" &&
      [[ "$code" == 403 ]] &&
      code="$(printf 'X-Forwardmax-Proxy-Token: %s\nX-Forwarded-For: %s\n' "$proxy_token" "$admin" |
        curl -4 --noproxy '*' -H @- -sS -o /dev/null -w '%{http_code}' --max-time 4 "$url" 2>/dev/null)" &&
      [[ "$code" == 200 ]]; then
      printf 'Verified protected IPv4 upstream: 127.0.0.1:%s\n' "$internal_port"
      if [[ "${FORWARDMAX_VERIFY_PUBLIC_HTTPS:-0}" == 1 ]]; then
        wait_https
        return
      fi
      return 0
    fi
    sleep 1
  done
  printf '[ERROR] Shared IPv4 upstream readiness failed. Run logs to diagnose.\n' >&2
  return 1
}

backup_stopped() (
  local path old_id config committed
  local -a files=(data.tar image lab.env) ingress=()
  path="$(mktemp -d "$lab/backups/.partial-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")" || return 1
  trap 'rm -rf -- "$path"' EXIT
  if ! tar -C "$lab" -cf "$path/data.tar" data ||
     ! printf '%s\n' "$image" > "$path/image" ||
     ! cp -- "$lab/lab.env" "$path/lab.env"; then
    return 1
  fi
  for config in lab-panel.compose.yml lab-panel.Caddyfile lab-panel.shared.compose.yml lab-panel.shared.Caddyfile \
    lab-panel.host.Caddyfile lab-panel.host.nginx.conf production-exit.override.yml; do
    if [[ -f "$lab/$config" ]]; then ingress+=("$config"); fi
  done
  if (( ${#ingress[@]} )); then
    tar -C "$lab" -cf "$path/ingress.tar" "${ingress[@]}" || return 1
    files+=(ingress.tar)
  fi
  if [[ "${FORWARDMAX_SAVE_ROLLBACK_IMAGE:-0}" == 1 ]]; then
    old_id="$("${docker_cli[@]}" image inspect --format '{{.Id}}' "$image")" || return 1
    [[ "$old_id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
    printf '%s\n' "$old_id" > "$path/image-id" || return 1
    "${docker_cli[@]}" image save "$old_id" | gzip -1 > "$path/previous-image.tar.gz" || return 1
    files+=(image-id previous-image.tar.gz)
  fi
  (cd "$path" && sha256sum "${files[@]}" > SHA256SUMS) || return 1
  committed="$lab/backups/${path##*/.partial-}"
  mv -T -- "$path" "$committed" || return 1
  trap - EXIT
  printf '%s\n' "$committed"
)

verify_backup() {
  local path="$1" file
  local -a required=(data.tar image lab.env)
  [[ -d "$path" && -f "$path/SHA256SUMS" ]] || return 1
  if [[ -e "$path/image-id" || -e "$path/previous-image.tar.gz" ]]; then
    required+=(image-id previous-image.tar.gz)
  fi
  if [[ -e "$path/ingress.tar" ]]; then required+=(ingress.tar); fi
  for file in "${required[@]}"; do
    [[ -f "$path/$file" ]] &&
      awk -v file="$file" 'NF == 2 && $2 == file && length($1) == 64 && $1 ~ /^[a-f0-9]+$/ { n++ } END { exit(n != 1) }' "$path/SHA256SUMS" ||
      return 1
  done
  (cd "$path" && sha256sum --check --strict --status SHA256SUMS)
}

restore_stopped() {
  local path="$1" scratch original previous_image="$image"
  local restored_image="${2:-$(<"$path/image")}"
  scratch="$(mktemp -d "$lab/.restore.XXXXXX")" || return 1
  original="$scratch/previous-data"
  if ! tar -xf "$path/data.tar" -C "$scratch" || [[ ! -d "$scratch/data" ]]; then
    printf '[ERROR] Cannot extract verified backup into %s\n' "$scratch" >&2
    return 1
  fi
  mv -T -- "$lab/data" "$original" || return 1
  if ! mv -T -- "$scratch/data" "$lab/data"; then
    mv -T -- "$original" "$lab/data"
    return 1
  fi
  image="$restored_image"
  if ! write_state; then
    mv -T -- "$lab/data" "$scratch/data"
    mv -T -- "$original" "$lab/data"
    image="$previous_image"
    return 1
  fi
  printf 'Previous data retained at %s\n' "$original"
}

install_lab() {
  local requested_domain="${1,,}" requested_bind="$2" requested_admin="$3" requested_image="${4:-}" docker_root docker_free
  requested_domain="${requested_domain%.}"
  valid_domain "$requested_domain" || fail "Use a public DNS name such as lab.example.com, in ASCII or Punycode."
  valid_ipv4 "$requested_bind" && valid_ipv4 "$requested_admin" || fail "Bind and admin source addresses must be IPv4 literals."
  if [[ -n "$requested_image" ]]; then
    valid_image "$requested_image" || fail "Use a reviewed registry digest or a verified local Docker image ID."
  fi
  if [[ -f "$lab/lab.env" ]]; then
    [[ "$domain" == "$requested_domain" && "$bind" == "$requested_bind" && "$admin" == "$requested_admin" ]] ||
      fail "Existing lab uses a different endpoint or setup source. Existing settings were retained."
    [[ "$mode" == "$requested_mode" && "$internal_port" == "$requested_port" ]] ||
      fail "Existing lab uses a different deployment mode or internal port. Existing settings were retained."
    [[ -z "$requested_image" || "$image" == "$requested_image" ]] ||
      fail "Use upgrade to change the existing lab image."
  elif [[ -e "$lab/data" ]]; then
    fail "Existing data has no lab metadata. Inspect it before installing."
  fi
  lab_host_report || fail "The host did not meet lab readiness requirements. See the checks above."
  lab_install_dependencies
  docker_root="$("${docker_cli[@]}" info --format '{{.DockerRootDir}}')"
  docker_free="$(df -Pk "$docker_root" | awk 'NR==2 {print $4}')"
  (( docker_free >= 3145728 )) || fail "Docker needs at least 3 GiB free."
  report_proxy_environment
  if [[ ! -f "$lab/lab.env" ]]; then
    domain="$requested_domain"
    bind="$requested_bind"
    admin="$requested_admin"
    allowed="$admin"
    image="${requested_image:-$default_image}"
    check_network
    check_ports
    if [[ -n "$("${docker_cli[@]}" ps -aq --filter label=com.docker.compose.project=forwardmax-lab)" ||
          -n "$("${docker_cli[@]}" network ls -q --filter label=com.docker.compose.project=forwardmax-lab)" ||
          -n "$("${docker_cli[@]}" volume ls -q --filter label=com.docker.compose.project=forwardmax-lab)" ]] ||
      "${docker_cli[@]}" network inspect forwardmax-lab_default >/dev/null 2>&1 ||
      "${docker_cli[@]}" volume inspect forwardmax-lab_caddy-data >/dev/null 2>&1 ||
      "${docker_cli[@]}" volume inspect forwardmax-lab_caddy-config >/dev/null 2>&1; then
      fail "Docker resources for forwardmax-lab already exist without installer metadata."
    fi
    if [[ "$mode" == shared ]]; then
      proxy_token="$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')"
      [[ "$proxy_token" =~ ^[a-f0-9]{64}$ ]] || fail "Cannot generate a shared proxy token."
      install -m 600 "$source_dir/lab-panel.shared.compose.yml" "$source_dir/lab-panel.shared.Caddyfile" "$lab/"
      lab_render_shared_proxy_templates "$lab" "$domain" "$bind" "$internal_port" "$proxy_token"
    else
      install -m 600 "$source_dir/lab-panel.compose.yml" "$source_dir/lab-panel.Caddyfile" "$lab/"
    fi
    write_state
  fi
  configure_compose
  mkdir -p "$lab/data" "$lab/backups"
  touch "$lab/data/.forwardmax-lab-managed"
  "${compose[@]}" config --quiet
  check_image "$image" || fail "Panel image failed platform validation."
  "${compose[@]}" up -d
  wait_panel ready
  printf 'Image: %s\n' "$image"
  if [[ "$mode" == shared ]]; then
    printf 'Shared proxy: apply the dedicated Caddy or Nginx snippet in %s. Verify https://%s/ after applying it.\n' "$lab" "$domain"
  fi
  if [[ "$allowed" != 0.0.0.0/0 ]]; then
    printf 'Open https://%s/ from %s and complete SQLite and administrator setup.\n' "$domain" "$admin"
    printf 'After setup, updated images automatically admit Agent traffic. Panel access remains source-restricted.\n'
  fi
  wait_ingress
}

action="${1:-help}"
case "$action" in
  help|-h|--help) usage; exit 0 ;;
  preflight|install)
    parse_deploy_args "${@:2}"
    set -- "$action" "${deploy_args[@]}"
    if [[ "$action" == preflight ]]; then
      (( $# == 1 || $# == 4 )) || { usage >&2; exit 2; }
    else
      (( $# == 4 || $# == 5 )) || { usage >&2; exit 2; }
    fi
    ;;
  upgrade|rollback) (( $# == 2 )) || { usage >&2; exit 2; } ;;
  uninstall) (( $# == 1 )) || { [[ $# == 2 && "$2" == --proxy-detached ]] || { usage >&2; exit 2; }; } ;;
  open|restart|status|logs|backup) (( $# == 1 )) || { usage >&2; exit 2; } ;;
  *) usage >&2; exit 2 ;;
esac
mode="${requested_mode:-standalone}"
internal_port="${requested_port:-9810}"
proxy_token=""
if [[ "$action" == preflight ]]; then
  result=0
  lab_host_report || result=$?
  report_proxy_environment
  if (( $# == 4 )); then
    domain="${2,,}"
    domain="${domain%.}"
    bind="$3"
    admin="$4"
    valid_domain "$domain" && valid_ipv4 "$bind" && valid_ipv4 "$admin" ||
      fail "Supply a public DNS name and two IPv4 literals."
    if command -v dig >/dev/null && command -v ip >/dev/null; then
      check_network
    else
      printf '[NOTICE] DNS/address validation requires dnsutils and iproute2. Install will check after installing dependencies.\n' >&2
    fi
  fi
  if command -v ss >/dev/null && [[ ! -f "$lab/lab.env" ]]; then check_ports; fi
  exit "$result"
fi
(( EUID == 0 )) || fail "Run this command with sudo."
if [[ "$action" == install && ! -e "$lab" ]]; then
  install -d -m 700 "$lab"
fi
[[ -d "$lab" && ! -L "$lab" && "$(stat -c %u:%a "$lab")" == 0:700 ]] ||
  fail "Lab directory is missing or is not a private root-owned directory."
[[ ! -L "$lab/.lock" ]] || fail "Lab lock is a symbolic link."
exec 9>"$lab/.lock"
flock -n 9 || fail "Another lab operation is in progress."

if [[ -f "$lab/lab.env" ]]; then
  domain="$(saved_value DOMAIN)"
  bind="$(saved_value BIND_IPV4)"
  admin="$(saved_value ADMIN_SOURCE_IPV4)"
  allowed="$(saved_value ALLOWED_IPV4)"
  image="$(saved_value PANEL_IMAGE)"
  mode="$(saved_value DEPLOY_MODE)"
  mode="${mode:-standalone}"
  internal_port="$(saved_value INTERNAL_PORT)"
  internal_port="${internal_port:-9810}"
  proxy_token="$(saved_value PROXY_TOKEN)"
  valid_domain "$domain" && valid_ipv4 "$bind" && valid_ipv4 "$admin" && valid_image "$image" &&
    valid_internal_port "$internal_port" && [[ "$mode" == standalone || "$mode" == shared ]] &&
    [[ "$allowed" == "$admin" || "$allowed" == 0.0.0.0/0 ]] || fail "Invalid saved lab settings."
  if [[ "$mode" == shared && ! "$proxy_token" =~ ^[a-f0-9]{64}$ ]]; then fail "Invalid saved shared proxy token."; fi
  configure_compose
elif [[ "$action" != install ]]; then
  fail "No lab metadata found. Run install first."
fi
# Ensure parent-shell environment variables cannot override the state file.
unset DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 ALLOWED_IPV4 PANEL_IMAGE DEPLOY_MODE INTERNAL_PORT PROXY_TOKEN
unset COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_REMOVE_ORPHANS

case "$action" in
  install) install_lab "$2" "$3" "$4" "${5:-}" ;;
  open)
    probe_panel initialized || fail "Complete the administrator wizard with SQLite at /data/forwardx.db. If SQLite was just selected, run restart first."
    allowed=0.0.0.0/0
    write_state
    "${compose[@]}" up -d https
    wait_ingress
    ;;
  restart)
    "${compose[@]}" restart panel
    wait_panel ready
    wait_ingress
    ;;
  status)
    printf 'Panel: https://%s/\nImage: %s\nAllowed IPv4: %s\nDeployment mode: %s\n' "$domain" "$image" "$allowed" "$mode"
    if [[ "$mode" == shared ]]; then printf 'Shared upstream: 127.0.0.1:%s\n' "$internal_port"; fi
    "${compose[@]}" ps
    probe_panel ready
    ;;
  logs) "${compose[@]}" logs --tail=120 ;;
  backup)
    probe_panel initialized || fail "A complete SQLite setup is required for a lab backup."
    "${compose[@]}" stop panel
    path="$(backup_stopped)" || {
      "${compose[@]}" up -d panel
      fail "Backup failed."
    }
    printf 'Backup ID: %s\n' "${path##*/}"
    "${compose[@]}" up -d panel
    wait_panel ready
    ;;
  upgrade)
    requested="$2"
    probe_panel initialized || fail "Complete the panel setup before upgrading."
    check_image "$requested" || fail "Upgrade image failed platform validation."
    [[ "$requested" != "$image" ]] || { printf 'Already on %s\n' "$image"; exit 0; }
    if [[ -f "$lab/production-exit.override.yml" ]]; then
      printf '%s\n' 'A legacy production-exit authorization is mounted. Its policy will continue; review the static fallback before removing it.' >&2
    fi
    previous_access="$allowed"
    allowed="$admin"
    write_state
    "${compose[@]}" up -d https
    "${compose[@]}" stop panel
    path="$(backup_stopped)" || {
      allowed="$previous_access"
      write_state
      "${compose[@]}" up -d panel https
      fail "Pre-upgrade backup failed."
    }
    printf 'Pre-upgrade backup ID: %s\n' "${path##*/}"
    image="$requested"
    touch "$lab/data/.forwardmax-lab-managed"
    write_state
    if "${compose[@]}" up -d panel && wait_panel initialized && update_agent_ingress_template; then
      allowed="$previous_access"
      if write_state && "${compose[@]}" up -d https && wait_ingress; then
        exit 0
      fi
    fi
    allowed="$admin"
    write_state
    "${compose[@]}" up -d https
    "${compose[@]}" stop panel
    verify_backup "$path" && restore_stopped "$path" || fail "Automatic restore failed. Preserve the lab data and inspect logs."
    "${compose[@]}" up -d panel
    wait_panel initialized
    allowed="$previous_access"
    write_state
    "${compose[@]}" up -d https
    fail "Upgrade failed and previous image and data were restored."
    ;;
  rollback)
    [[ "$2" =~ ^[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{6}$ ]] || fail "Use the backup ID reported by backup or upgrade."
    path="$lab/backups/$2"
    verify_backup "$path" || fail "Backup checksum check failed."
    restored_image="$(<"$path/image")"
    if [[ -f "$path/previous-image.tar.gz" ]] &&
       ! "${docker_cli[@]}" image inspect "$restored_image" >/dev/null 2>&1; then
      "${docker_cli[@]}" image load --input "$path/previous-image.tar.gz"
      if [[ -f "$path/image-id" ]]; then
        (cd "$path" && grep -Eq '^[a-f0-9]{64}  image-id$' SHA256SUMS) || fail "Backup image ID has no verified checksum."
        restored_image="$(<"$path/image-id")"
        [[ "$restored_image" =~ ^sha256:[a-f0-9]{64}$ ]] || fail "Backup image ID is invalid."
      fi
    fi
    check_image "$restored_image" || fail "Backup image failed platform validation."
    # A backup can contain a fresh database. Restore under the setup allowlist.
    allowed="$admin"
    write_state
    "${compose[@]}" up -d https
    "${compose[@]}" stop panel
    restore_stopped "$path" "$restored_image"
    "${compose[@]}" up -d panel
    wait_panel ready
    printf 'Restored under the administrator IPv4 restriction. Verify HTTPS, data and Agent reconnection.\n'
    ;;
  uninstall)
    if [[ "$mode" == shared && "${2:-}" != --proxy-detached ]]; then
      fail "Remove the Forwardmax site from the shared proxy, then run uninstall --proxy-detached."
    fi
    "${compose[@]}" down
    printf 'Lab containers removed. Data, TLS volumes, backups and settings retained.\n'
    ;;
esac
