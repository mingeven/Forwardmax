#!/usr/bin/env bash
set -euo pipefail
umask 077

lab=/opt/forwardmax-lab
upstream=ghcr.io/poouo/forwardx@sha256:1502c87b102ab7dffbe80db62e4fa4b4a806b6e37ae7da6418d550ed0adb0622
source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../deploy" && pwd)"
docker_cli=(docker --host unix:///var/run/docker.sock)
compose=("${docker_cli[@]}" compose --project-directory "$lab" --env-file "$lab/lab.env" -f "$lab/lab-panel.compose.yml")

usage() {
  cat <<'USAGE'
Forwardmax isolated Ubuntu lab

  install DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 [IMAGE@sha256:DIGEST]
  open
  restart
  status
  logs
  backup
  upgrade IMAGE@sha256:DIGEST
  rollback BACKUP_ID
  uninstall

Install defaults to the fixed upstream ForwardX v2.3.305 digest and limits initial
HTTPS access to ADMIN_SOURCE_IPV4. Complete the SQLite and administrator
wizard in your browser, then use open to enable access for test nodes.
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
  [[ "$name" == *.* && "$name" != *. && "${#name}" -le 253 && "$name" =~ [a-z]$ ]] || return 1
  IFS=. read -r -a labels <<< "$name"
  for label in "${labels[@]}"; do
    [[ "$label" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
  done
}

valid_image() {
  [[ "$1" =~ ^[a-z0-9]+([._:-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)+@sha256:[a-f0-9]{64}$ ]]
}

engine_ready() {
  "${docker_cli[@]}" info >/dev/null 2>&1 &&
    "${docker_cli[@]}" compose version --short | grep -Eq '^v?2\.|^v?[3-9][0-9]*\.'
}

install_dependencies() {
  local packages=() dependency
  if ! command -v docker >/dev/null; then
    packages+=(docker.io docker-compose-v2)
  elif ! "${docker_cli[@]}" compose version >/dev/null 2>&1; then
    apt-get update
    if apt-cache show docker-compose-plugin >/dev/null 2>&1; then
      packages+=(docker-compose-plugin)
    else
      packages+=(docker-compose-v2)
    fi
  fi
  for dependency in curl dig ip ss flock; do
    command -v "$dependency" >/dev/null && continue
    case "$dependency" in
      curl) packages+=(curl ca-certificates) ;;
      dig) packages+=(dnsutils) ;;
      ip|ss) [[ " ${packages[*]} " == *" iproute2 "* ]] || packages+=(iproute2) ;;
      flock) packages+=(util-linux) ;;
    esac
  done
  if (( ${#packages[@]} )); then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
  fi
  if ! engine_ready || ! systemctl is-enabled --quiet docker.service; then
    systemctl enable --now docker.service
  fi
  engine_ready || fail "The local Docker daemon and Docker Compose v2 are required."
}

check_resources() {
  # Ubuntu's os-release is system package metadata.
  source /etc/os-release
  [[ "$ID" == ubuntu && ( "$VERSION_ID" == 22.04 || "$VERSION_ID" == 24.04 ) ]] || fail "Install requires Ubuntu 22.04 or 24.04 LTS."
  case "$(uname -m)" in
    x86_64|aarch64) ;;
    *) fail "Only amd64 and arm64 are supported." ;;
  esac
  local memory workspace_free
  memory="$(awk '/MemTotal:/ { print $2 }' /proc/meminfo)"
  workspace_free="$(df -Pk /opt | awk 'NR==2 {print $4}')"
  (( memory >= 900000 && workspace_free >= 3145728 )) || fail "Install requires at least 1 GiB RAM and 3 GiB free on /opt."
  printf 'Host: Ubuntu %s, %s, %s CPU(s), %s MiB RAM\n' "$VERSION_ID" "$(uname -m)" "$(nproc)" "$((memory / 1024))"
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

check_ports() {
  local listeners published
  listeners="$(ss -H -ltn '( sport = :80 or sport = :443 )')"
  [[ -z "$listeners" ]] || fail "TCP 80 or 443 already has a listener. Use a dedicated lab VPS."
  published="$("${docker_cli[@]}" ps --format '{{.Ports}}')"
  if grep -Eq ':(80|443)->' <<< "$published"; then
    fail "Another Docker container publishes TCP 80 or 443."
  fi
}

saved_value() {
  local key="$1"
  awk -v key="$key" 'index($0,key "=")==1 {print substr($0,length(key)+2)}' "$lab/lab.env"
}

write_state() {
  local pending
  pending="$(mktemp "$lab/.env.XXXXXX")" || return 1
  printf 'DOMAIN=%s\nBIND_IPV4=%s\nADMIN_SOURCE_IPV4=%s\nALLOWED_IPV4=%s\nPANEL_IMAGE=%s\n' \
    "$domain" "$bind" "$admin" "$allowed" "$image" > "$pending" && mv -fT -- "$pending" "$lab/lab.env"
}

check_image() {
  local image_ref="$1" arch
  valid_image "$image_ref" || fail "Use a reviewed registry/repository@sha256:<64 hex> image reference."
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    aarch64) arch=arm64 ;;
    *) fail "Only amd64 and arm64 are supported." ;;
  esac
  "${docker_cli[@]}" image inspect "$image_ref" >/dev/null 2>&1 ||
    "${docker_cli[@]}" pull --platform "linux/$arch" "$image_ref" || return 1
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

backup_stopped() {
  local path
  path="$(mktemp -d "$lab/backups/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")" || return 1
  tar -C "$lab" -cf "$path/data.tar" data &&
    printf '%s\n' "$image" > "$path/image" &&
    (cd "$path" && sha256sum data.tar image > SHA256SUMS) &&
    printf '%s\n' "$path"
}

verify_backup() {
  local path="$1"
  [[ -d "$path" && -f "$path/SHA256SUMS" ]] &&
    (cd "$path" && sha256sum --check --status SHA256SUMS)
}

restore_stopped() {
  local path="$1" scratch original previous_image="$image"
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
  image="$(<"$path/image")"
  if ! write_state; then
    mv -T -- "$lab/data" "$scratch/data"
    mv -T -- "$original" "$lab/data"
    image="$previous_image"
    return 1
  fi
  printf 'Previous data retained at %s\n' "$original"
}

install_lab() {
  local requested_domain="$1" requested_bind="$2" requested_admin="$3" requested_image="${4:-}" docker_root docker_free
  valid_domain "$requested_domain" || fail "Use a lowercase public DNS name such as lab.example.com."
  valid_ipv4 "$requested_bind" && valid_ipv4 "$requested_admin" || fail "Bind and admin source addresses must be IPv4 literals."
  if [[ -n "$requested_image" ]]; then
    valid_image "$requested_image" || fail "Use a reviewed registry/repository@sha256:<64 hex> image reference."
  fi
  check_resources
  install_dependencies
  docker_root="$("${docker_cli[@]}" info --format '{{.DockerRootDir}}')"
  docker_free="$(df -Pk "$docker_root" | awk 'NR==2 {print $4}')"
  (( docker_free >= 3145728 )) || fail "Docker needs at least 3 GiB free."
  if [[ -f "$lab/lab.env" ]]; then
    [[ "$domain" == "$requested_domain" && "$bind" == "$requested_bind" && "$admin" == "$requested_admin" ]] ||
      fail "Existing lab uses a different endpoint or setup source. Existing settings were retained."
    [[ -z "$requested_image" || "$image" == "$requested_image" ]] ||
      fail "Use upgrade to change the existing lab image."
  else
    [[ ! -e "$lab/data" ]] || fail "Existing data has no lab metadata. Inspect it before installing."
    domain="$requested_domain"
    bind="$requested_bind"
    admin="$requested_admin"
    allowed="$admin"
    image="${requested_image:-$upstream}"
    check_network
    check_ports
    if [[ -n "$("${docker_cli[@]}" ps -aq --filter label=com.docker.compose.project=forwardmax-lab)" ]]; then
      fail "A Docker project named forwardmax-lab already exists without installer metadata."
    fi
    install -m 600 "$source_dir/lab-panel.compose.yml" "$source_dir/lab-panel.Caddyfile" "$lab/"
    write_state
  fi
  mkdir -p "$lab/data" "$lab/backups"
  "${compose[@]}" config --quiet
  check_image "$image" || fail "Panel image failed platform validation."
  "${compose[@]}" up -d
  wait_panel ready
  if [[ "$image" == "$upstream" ]]; then printf 'Image: upstream ForwardX v2.3.305 (%s)\n' "$image"; else printf 'Image: %s\n' "$image"; fi
  if [[ "$allowed" != 0.0.0.0/0 ]]; then
    printf 'Open https://%s/ from %s and complete SQLite and administrator setup.\n' "$domain" "$admin"
    printf 'After setup, run this installer with open to admit the test agents.\n'
  fi
  wait_https
}

action="${1:-help}"
case "$action" in
  help|-h|--help) usage; exit 0 ;;
  install) (( $# == 4 || $# == 5 )) || { usage >&2; exit 2; } ;;
  upgrade|rollback) (( $# == 2 )) || { usage >&2; exit 2; } ;;
  open|restart|status|logs|backup|uninstall) (( $# == 1 )) || { usage >&2; exit 2; } ;;
  *) usage >&2; exit 2 ;;
esac
(( EUID == 0 )) || fail "Run this command with sudo."
if [[ "$action" == install && ! -e "$lab" ]]; then
  install -d -m 700 "$lab"
fi
[[ -d "$lab" && ! -L "$lab" ]] || fail "Lab directory is missing or invalid."
exec 9>"$lab/.lock"
flock -n 9 || fail "Another lab operation is in progress."

if [[ -f "$lab/lab.env" ]]; then
  domain="$(saved_value DOMAIN)"
  bind="$(saved_value BIND_IPV4)"
  admin="$(saved_value ADMIN_SOURCE_IPV4)"
  allowed="$(saved_value ALLOWED_IPV4)"
  image="$(saved_value PANEL_IMAGE)"
  valid_domain "$domain" && valid_ipv4 "$bind" && valid_ipv4 "$admin" && valid_image "$image" &&
    [[ "$allowed" == "$admin" || "$allowed" == 0.0.0.0/0 ]] || fail "Invalid saved lab settings."
elif [[ "$action" != install ]]; then
  fail "No lab metadata found. Run install first."
fi
# Ensure parent-shell environment variables cannot override the state file.
unset DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 ALLOWED_IPV4 PANEL_IMAGE COMPOSE_PROJECT_NAME

case "$action" in
  install) install_lab "$2" "$3" "$4" "${5:-}" ;;
  open)
    probe_panel initialized || fail "Complete the administrator wizard with SQLite at /data/forwardx.db. If SQLite was just selected, run restart first."
    allowed=0.0.0.0/0
    write_state
    "${compose[@]}" up -d https
    wait_https
    ;;
  restart)
    "${compose[@]}" restart panel
    wait_panel ready
    wait_https
    ;;
  status)
    printf 'Panel: https://%s/\nImage: %s\nAllowed IPv4: %s\n' "$domain" "$image" "$allowed"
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
    previous_access="$allowed"
    allowed="$admin"
    write_state
    "${compose[@]}" up -d https
    "${compose[@]}" stop panel
    path="$(backup_stopped)" || {
      "${compose[@]}" up -d panel
      fail "Pre-upgrade backup failed."
    }
    printf 'Pre-upgrade backup ID: %s\n' "${path##*/}"
    image="$requested"
    write_state
    if "${compose[@]}" up -d panel && wait_panel initialized; then
      allowed="$previous_access"
      write_state
      "${compose[@]}" up -d https
      wait_https
      exit 0
    fi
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
    check_image "$(<"$path/image")" || fail "Backup image failed platform validation."
    # A backup can contain a fresh database. Restore under the setup allowlist.
    allowed="$admin"
    write_state
    "${compose[@]}" up -d https
    "${compose[@]}" stop panel
    restore_stopped "$path"
    "${compose[@]}" up -d panel
    wait_panel ready
    printf 'Restored under setup IP restriction. Run open after verifying the administrator and data.\n'
    ;;
  uninstall)
    "${compose[@]}" down
    printf 'Lab containers removed. Data, TLS volumes, backups and settings retained.\n'
    ;;
esac
