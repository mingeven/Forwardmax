#!/usr/bin/env bash
set -euo pipefail
umask 077

lab=/opt/forwardmax-lab
default_image=ghcr.io/mingeven/forwardmax@sha256:55b84a82ebd6e31f47497e0cbc8b6cdb197e7ec7a3bcf5993feaf7e8ae15cdbd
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
  install DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 [IMAGE@sha256:DIGEST|sha256:LOCAL_IMAGE_ID] [--mode standalone|shared] [--port PORT] [--accept-test-risk] [--prepare-restore]
  activate
  open
  restart
  status
  logs
  backup [--handover]
  restore BACKUP_ID SHA256_OF_SHA256SUMS --source-offline
  upgrade IMAGE@sha256:DIGEST
  rollback BACKUP_ID
  uninstall [--proxy-detached]

Install defaults to a fixed Forwardmax stable digest and limits initial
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
  prepare_restore=no
  local port_set=no
  deploy_args=()
  while (( $# )); do
    case "$1" in
      --mode) (( $# >= 2 )) || fail "Missing mode."; requested_mode="$2"; shift 2 ;;
      --port) (( $# >= 2 )) || fail "Missing internal port."; requested_port="$2"; port_set=yes; shift 2 ;;
      --accept-test-risk) accept_test_risk=yes; shift ;;
      --prepare-restore) [[ "$action" == install ]] || fail "Only installation can prepare a migration."; prepare_restore=yes; shift ;;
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
  local records ipv6 expected="${FORWARDMAX_PUBLIC_IPV4:-$bind}"
  [[ -n "$(ip -4 -o address show to "$bind/32")" ]] || fail "$bind is not an IPv4 address assigned to this server."
  ip -4 route get 1.1.1.1 >/dev/null || fail "The server has no IPv4 egress route."
  [[ "${1:-}" != staging ]] || return 0
  records="$(dig -4 +time=3 +tries=2 +short A "$domain.")"
  ipv6="$(dig -4 +time=3 +tries=2 +short AAAA "$domain.")"
  grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' <<< "$records" ||
    fail "Configure a direct public DNS A record for $domain."
  valid_ipv4 "$expected" &&
    [[ "$(grep -E '^[0-9]+(\.[0-9]+){3}$' <<< "$records" | sort -u)" == "$expected" ]] ||
    fail "DNS A must point directly to $expected. For NAT supply FORWARDMAX_PUBLIC_IPV4 explicitly."
  if grep -q ':' <<< "$ipv6"; then
    fail "Remove the lab DNS AAAA record before installing the IPv4-only listener."
  fi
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
  listeners="$(ss -H -ltnp 2>/dev/null || true)"
  for proxy in caddy nginx x-ui xray; do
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
    "${docker_cli[@]}" pull --platform "linux/$arch" "$image_ref" || {
      printf '[ERROR] 镜像不存在或无法下载 %s，检查发布清单及 GHCR 网络。未改用其他版本。\n' "$image_ref" >&2
      return 1
    }
  fi
  [[ "$("${docker_cli[@]}" image inspect "$image_ref" --format '{{.Os}}/{{.Architecture}}')" == "linux/$arch" ]]
}

check_release_image() {
  local ref=$1 labels
  check_image "$ref" || return 1
  if [[ -n "${FORWARDMAX_EXPECT_VERSION:-}" || -n "${FORWARDMAX_EXPECT_REVISION:-}" ]]; then
    labels=$("${docker_cli[@]}" image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.version"}}' "$ref") || return 1
    [[ "$labels" == "$FORWARDMAX_EXPECT_REVISION $FORWARDMAX_EXPECT_VERSION" ]] || fail '镜像版本或源码提交与发布清单不一致。'
  fi
}

check_running_panel() {
  local cid expected running
  cid=$("${compose[@]}" ps --quiet panel) || return 1
  [[ "$cid" =~ ^[0-9a-f]{12,64}$ ]] || return 1
  expected=$("${docker_cli[@]}" image inspect --format '{{.Id}}' "$image") || return 1
  running=$("${docker_cli[@]}" inspect --format '{{.State.Running}} {{.Image}}' "$cid") || return 1
  [[ "$expected" =~ ^sha256:[0-9a-f]{64}$ && "$running" == "true $expected" ]]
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
      if (!initialized) console.log("等待管理员初始化。请在浏览器中设置 SQLite 并创建管理员。");
      else console.log("系统初始化完成。");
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
  local attempt code="" result body
  local -a opts=(-q -4 --noproxy '*' -sS --max-time 4 --max-filesize 65536)
  for ((attempt=0; attempt<30; attempt++)); do
    # Check both published ports on our own site, including the Caddy redirect.
    if [[ "$mode" == standalone ]] && ! curl "${opts[@]}" --resolve "$domain:80:$bind" \
        -o /dev/null -w '%{http_code} %{redirect_url}' "http://$domain/" 2>/dev/null |
        grep -Fxq "308 https://$domain/"; then
      sleep 1
      continue
    fi
    if result=$(curl "${opts[@]}" --resolve "$domain:443:$bind" -w $'\n%{http_code}' \
        "https://$domain/api/database-health" 2>/dev/null); then
      code="${result##*$'\n'}"
      body="${result%$'\n'*}"
      # A generic 403, 200 landing page or the wrong virtual host is never a pass.
      if [[ "$code" == 403 && "$allowed" != 0.0.0.0/0 && "$body" == 'Forwardmax lab setup is restricted' ]] ||
         { [[ "$code" == 200 ]] && python3 -I -c 'import json,sys; sys.exit(json.load(sys.stdin).get("state") not in ("healthy","not_configured"))' <<< "$body" 2>/dev/null; }; then
        printf 'Verified HTTPS and certificate: https://%s/\n' "$domain"
        return 0
      fi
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
    if code="$(curl -q -4 --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 4 "$url" 2>/dev/null)" &&
      [[ "$code" == 403 ]] &&
      code="$(printf 'X-Forwardmax-Proxy-Token: %s\nX-Forwarded-For: %s\n' "$proxy_token" "$admin" |
        curl -q -4 --noproxy '*' -H @- -sS -o /dev/null -w '%{http_code}' --max-time 4 "$url" 2>/dev/null)" &&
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
  local path old_id config committed labels pin
  local -a files=(data.tar image lab.env release.json) ingress=()
  [[ -d "$lab/backups" && ! -L "$lab/backups" && ! -L "$lab/backup-seals" ]] || return 1
  mkdir -p "$lab/backup-seals" || return 1
  path="$(mktemp -d "$lab/backups/.partial-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")" || return 1
  trap 'rm -rf -- "$path"' EXIT
  labels="$("${docker_cli[@]}" image inspect --format '{{json .Config.Labels}}' "$image")" || return 1
  python3 -I "$script_dir/lib/forwardmax-recovery.py" metadata "$lab" "$image" "$labels" > "$path/release.json" || return 1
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
  pin="$lab/backup-seals/${committed##*/}"
  [[ ! -e "$pin" && ! -e "$committed" ]] || return 1
  sha256sum "$path/SHA256SUMS" | cut -d' ' -f1 > "$pin" || return 1
  mv -T -- "$path" "$committed" || return 1
  trap - EXIT
  printf '%s\n' "$committed"
)

backup_panel() (
  local path
  probe_panel initialized || fail "A complete SQLite setup is required for a lab backup."
  trap 'exit 1' HUP INT TERM
  trap '"${compose[@]}" up -d panel || printf "[ERROR] 检查面板状态并恢复运行。\n" >&2' EXIT
  "${compose[@]}" stop panel
  path="$(backup_stopped)" || fail "Backup failed. Check disk space and database integrity."
  printf 'Backup ID: %s\nSHA256SUMS SHA256: %s\n' "${path##*/}" "$(<"$lab/backup-seals/${path##*/}")"
  if [[ "${1:-}" == --handover ]]; then
    trap - EXIT
    printf '旧主控已停止。新主控运行期间请保持旧主控停机，避免重复下发。\n'
  else
    "${compose[@]}" up -d panel
    trap - EXIT
    wait_panel initialized
  fi
)

local_backup_pin() {
  local path="$1" pin="$lab/backup-seals/${1##*/}"
  if [[ -f "$pin" && ! -L "$pin" ]]; then
    grep -Ex '[0-9a-f]{64}' "$pin"
  elif [[ ! -e "$path/release.json" ]]; then
    printf '[NOTICE] 仅在本机使用可信的旧版备份。跨服务器恢复请使用 restore。\n' >&2
  else
    return 1
  fi
}

verify_backup() {
  local pin
  pin="$(local_backup_pin "$1")" || return 1
  python3 -I "$script_dir/lib/forwardmax-recovery.py" verify "$1" "$pin"
}

# The installer writes the target host's own endpoint, access policy and
# proxy token. Never source lab.env or deploy Compose files from the archive.
exchange_data() {
  local scratch="$1" previous_image="$image"
  mv -T -- "$lab/data" "$scratch/previous-data" || return 1
  image="$2"
  if ! mv -T -- "$scratch/data" "$lab/data" || ! write_state; then
    image="$previous_image"
    if [[ -d "$lab/data" ]]; then mv -T -- "$lab/data" "$scratch/data" || return 1; fi
    mv -T -- "$scratch/previous-data" "$lab/data" || return 1
    return 1
  fi
}

restore_stopped() {
  local path="$1" scratch pin
  pin="$(local_backup_pin "$path")" || return 1
  scratch="$(mktemp -d "$lab/.restore.XXXXXX")" || return 1
  if ! python3 -I "$script_dir/lib/forwardmax-recovery.py" extract "$path" "$scratch" "$pin"; then
    rm -rf -- "$scratch"
    return 1
  fi
  exchange_data "$scratch" "$(<"$path/image")" || return 1
  printf 'Previous data retained at %s\n' "$scratch/previous-data"
}

restore_abort() {
  if [[ -d "$scratch/previous-data" ]]; then
    "${compose[@]}" stop panel || return 1
    if [[ -d "$lab/data" ]]; then mv -T -- "$lab/data" "$scratch/failed-data" || return 1; fi
    mv -T -- "$scratch/previous-data" "$lab/data" || return 1
  fi
  if [[ -f "$scratch/previous-env" ]]; then
    mv -fT -- "$scratch/previous-env" "$lab/lab.env" || return 1
    local services=(panel)
    [[ ! -f "$lab/.awaiting-cutover" ]] && services+=(https)
    "${compose[@]}" up -d "${services[@]}" && wait_panel ready || return 1
    printf '[NOTICE] 恢复失败，已回到操作前的数据、配置和镜像。\n' >&2
  fi
  rm -rf -- "$scratch"
}

restore_panel() (
  local path="$lab/backups/$1" scratch pin restored_image labels
  local -a target=()
  [[ "$1" =~ ^[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{6}$ ]] || fail "Use the backup ID reported by backup or upgrade."
  if [[ "$action" == restore ]]; then
    [[ "${2:-}" =~ ^[0-9a-f]{64}$ && "${3:-}" == --source-offline ]] || fail "请确认原主控已停机，填写独立保存的 SHA256SUMS 摘要和 --source-offline。"
    pin="$2"
    restored_image="$image"
    labels="$("${docker_cli[@]}" image inspect --format '{{json .Config.Labels}}' "$image")"
    target=("$image" "$labels")
  else
    pin="$(local_backup_pin "$path")" || fail "找不到本机备份校验记录。迁移请使用 restore。"
  fi
  scratch="$(mktemp -d "$lab/.restore.XXXXXX")"
  trap 'exit 1' HUP INT TERM
  trap 'restore_abort || printf "[ERROR] 自动恢复未完成，保留 %s 及当前数据供人工检查。\n" "$scratch" >&2' EXIT
  python3 -I "$script_dir/lib/forwardmax-recovery.py" extract "$path" "$scratch" "$pin" "${target[@]}" ||
    fail "Backup verification failed. Destination untouched."
  if [[ "$action" == rollback ]]; then
    restored_image="$(<"$path/image")"
    if [[ -f "$path/previous-image.tar.gz" ]] &&
       ! "${docker_cli[@]}" image inspect "$restored_image" >/dev/null 2>&1; then
      "${docker_cli[@]}" image load --input "$path/previous-image.tar.gz"
      restored_image="$(<"$path/image-id")"
    fi
  fi
  check_image "$restored_image" || fail "Backup image failed platform validation."
  # Only begin the outage once extraction, SQLite and image checks have passed.
  cp -- "$lab/lab.env" "$scratch/pending-env"
  mv -T -- "$scratch/pending-env" "$scratch/previous-env"
  allowed="$admin"
  write_state
  if [[ ! -f "$lab/.awaiting-cutover" ]]; then "${compose[@]}" up -d https; fi
  "${compose[@]}" stop panel
  touch "$scratch/data/.forwardmax-lab-managed"
  exchange_data "$scratch" "$restored_image"
  "${compose[@]}" up -d --no-deps --force-recreate panel
  wait_panel initialized
  if [[ ! -f "$lab/.awaiting-cutover" ]]; then wait_ingress; fi
  trap - EXIT
  printf 'Previous data retained at %s\n' "$scratch/previous-data"
  if [[ -f "$lab/.awaiting-cutover" ]]; then
    printf '已恢复 SQLite。入口保持停用。切换域名 A 记录后运行 sudo forwardmax activate。\n'
  else
    printf '已恢复到本机管理 IPv4 限制下。检查原管理员登录、规则、HTTPS 和 Agent 重连后再决定是否开放。\n'
  fi
)

install_lab() {
  local requested_domain="${1,,}" requested_bind="$2" requested_admin="$3" requested_image="${4:-}" docker_root docker_free
  requested_domain="${requested_domain%.}"
  valid_domain "$requested_domain" || fail "Use a public DNS name such as lab.example.com, in ASCII or Punycode."
  valid_ipv4 "$requested_bind" && valid_ipv4 "$requested_admin" || fail "Bind and admin source addresses must be IPv4 literals."
  if [[ -n "$requested_image" ]]; then
    valid_image "$requested_image" || fail "Use a reviewed registry digest or a verified local Docker image ID."
  fi
  if [[ -f "$lab/lab.env" ]]; then
    if [[ "$prepare_restore" == yes && ! -f "$lab/.awaiting-cutover" ]]; then
      fail '恢复预备模式仅用于新实例。'
    fi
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
  if [[ ! -f "$lab/lab.env" ]] && command -v ss >/dev/null; then
    report_proxy_environment
    check_ports
  fi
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
    if [[ "$prepare_restore" == yes ]]; then check_network staging; else check_network; fi
    check_ports
    if [[ -n "$("${docker_cli[@]}" ps -aq --filter label=com.docker.compose.project=forwardmax-lab)" ||
          -n "$("${docker_cli[@]}" network ls -q --filter label=com.docker.compose.project=forwardmax-lab)" ||
          -n "$("${docker_cli[@]}" volume ls -q --filter label=com.docker.compose.project=forwardmax-lab)" ]] ||
      "${docker_cli[@]}" network inspect forwardmax-lab_default >/dev/null 2>&1 ||
      "${docker_cli[@]}" volume inspect forwardmax-lab_caddy-data >/dev/null 2>&1 ||
      "${docker_cli[@]}" volume inspect forwardmax-lab_caddy-config >/dev/null 2>&1; then
      fail "Docker resources for forwardmax-lab already exist without installer metadata."
    fi
    check_release_image "$image" || fail "Panel image failed platform validation."
    if [[ "$mode" == shared ]]; then
      proxy_token="$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')"
      [[ "$proxy_token" =~ ^[a-f0-9]{64}$ ]] || fail "Cannot generate a shared proxy token."
      install -m 600 "$source_dir/lab-panel.shared.compose.yml" "$source_dir/lab-panel.shared.Caddyfile" "$lab/"
      lab_render_shared_proxy_templates "$lab" "$domain" "$bind" "$internal_port" "$proxy_token"
    else
      install -m 600 "$source_dir/lab-panel.compose.yml" "$source_dir/lab-panel.Caddyfile" "$lab/"
    fi
    if [[ "$prepare_restore" == yes ]]; then touch "$lab/.awaiting-cutover"; fi
    write_state
  else
    check_release_image "$image" || fail "Panel image failed platform validation."
  fi
  configure_compose
  mkdir -p "$lab/data" "$lab/backups"
  touch "$lab/data/.forwardmax-lab-managed"
  "${compose[@]}" config --quiet
  if [[ -f "$lab/.awaiting-cutover" ]]; then
    "${compose[@]}" up -d panel
    wait_panel ready
    check_running_panel
    printf '恢复预备完成。公网入口尚未启动。复制备份后执行 sudo forwardmax restore。\n'
    return
  fi
  "${compose[@]}" up -d
  wait_panel ready
  check_running_panel || fail '面板容器未运行或与目标镜像不一致。'
  printf 'Image: %s\n' "$image"
  if [[ "$mode" == shared ]]; then
    printf 'Shared proxy: apply the dedicated Caddy or Nginx snippet in %s. Verify https://%s/ after applying it.\n' "$lab" "$domain"
  fi
  wait_ingress || fail '部署尚未完成。请确认域名、证书、端口及独立站点配置，再执行 sudo forwardmax status。'
  report_installation
}

report_installation() {
  if [[ "$mode" == shared && "${FORWARDMAX_VERIFY_PUBLIC_HTTPS:-0}" != 1 ]]; then
    printf '共享模式仅验证了本机上游。等待反向代理接入和 HTTPS 检查。\n'
    return
  fi
  printf '程序部署成功。正式业务尚未验收。请访问 https://%s/\n' "$domain"
  if [[ "$allowed" != 0.0.0.0/0 ]]; then
    printf '登录页仅允许 %s。初始化完成后建议按需解除临时限制。无需解除时保持现状。\n' "$admin"
    printf '确认登录安全后可执行 sudo forwardmax open，将向公网 IPv4 开放登录入口。\n'
  fi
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
  backup) (( $# == 1 )) || [[ $# == 2 && "$2" == --handover ]] || { usage >&2; exit 2; } ;;
  restore) (( $# == 4 )) || { usage >&2; exit 2; } ;;
  activate|open|restart|status|logs) (( $# == 1 )) || { usage >&2; exit 2; } ;;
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
  activate)
    [[ -f "$lab/.awaiting-cutover" ]] || fail '没有等待切换的恢复实例。'
    probe_panel initialized || fail '先恢复数据库和管理员。'
    check_network
    if [[ "$mode" == shared ]]; then printf '请确认已接入 %s 的独立共享代理站点。\n' "$lab"; fi
    if ! "${compose[@]}" up -d --no-deps https ||
       ! FORWARDMAX_VERIFY_PUBLIC_HTTPS=1 wait_ingress; then
      "${compose[@]}" stop https
      fail 'HTTPS 尚未通过。入口已停用，恢复数据仍在，可修正 DNS 或证书后重试。'
    fi
    rm -f -- "$lab/.awaiting-cutover"
    FORWARDMAX_VERIFY_PUBLIC_HTTPS=1 report_installation
    ;;
  open)
    [[ ! -f "$lab/.awaiting-cutover" ]] || fail '先完成恢复切换并执行 activate。'
    probe_panel initialized || fail "Complete the administrator wizard with SQLite at /data/forwardx.db. If SQLite was just selected, run restart first."
    previous_access="$allowed"
    allowed=0.0.0.0/0
    printf '即将向公网 IPv4 开放登录页。HTTPS 和账号认证继续生效。\n'
    write_state
    if ! "${compose[@]}" up -d https || ! wait_ingress; then
      allowed="$previous_access"
      write_state
      "${compose[@]}" up -d https
      fail 'HTTPS 校验失败，已恢复原访问限制。'
    fi
    ;;
  restart)
    "${compose[@]}" restart panel
    wait_panel ready
    if [[ ! -f "$lab/.awaiting-cutover" ]]; then wait_ingress; fi
    ;;
  status)
    printf 'Panel: https://%s/\nImage: %s\nAllowed IPv4: %s\nDeployment mode: %s\n' "$domain" "$image" "$allowed" "$mode"
    if [[ "$mode" == shared ]]; then printf 'Shared upstream: 127.0.0.1:%s\n' "$internal_port"; fi
    "${compose[@]}" ps
    check_running_panel || fail '面板容器未运行或与配置镜像不一致。'
    probe_panel ready
    if [[ -f "$lab/.awaiting-cutover" ]]; then
      printf '恢复预备模式。公网入口尚未启用。\n'
    else
      wait_ingress
      report_installation
    fi
    ;;
  logs) "${compose[@]}" logs --tail=120 ;;
  backup) backup_panel "${2:-}" ;;
  upgrade)
    [[ ! -f "$lab/.awaiting-cutover" ]] || fail '先完成恢复切换并执行 activate。'
    requested="$2"
    probe_panel initialized || fail "Complete the panel setup before upgrading."
    if [[ -n "${FORWARDMAX_EXPECT_VERSION:-}" ]]; then
      current=$("${docker_cli[@]}" image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$image")
      [[ "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ &&
         "$(printf '%s\n' "$current" "$FORWARDMAX_EXPECT_VERSION" | sort -V | head -n1)" == "$current" ]] ||
        fail '当前版本未知或高于目标版本，已拒绝降级。请指定新版标签，回滚请使用备份。'
    fi
    check_release_image "$requested" || fail "Upgrade image failed platform validation."
    [[ "$requested" != "$image" ]] || { printf 'Already on %s\n' "$image"; exit 0; }
    if [[ -f "$lab/production-exit.override.yml" ]]; then
      printf '%s\n' 'A legacy production-exit authorization is mounted. Its policy will continue; review the static fallback before removing it.' >&2
    fi
    previous_access="$allowed"
    previous_image="$image"
    upgrade_scratch="$(mktemp -d "$lab/.upgrade.XXXXXX")"
    template=lab-panel.Caddyfile
    [[ "$mode" != shared ]] || template=lab-panel.shared.Caddyfile
    cp -- "$lab/lab.env" "$upgrade_scratch/previous-env"
    cp -- "$lab/$template" "$upgrade_scratch/previous-template"
    path=""
    upgrade_done=0
    recover_upgrade() {
      local status=$?
      trap - EXIT
      trap '' HUP INT TERM
      if (( upgrade_done )); then
        rm -rf -- "$upgrade_scratch"
        return 0
      fi
      if [[ -n "$path" ]] && { ! "${compose[@]}" stop panel || ! restore_stopped "$path"; }; then
        printf '[ERROR] 自动恢复数据失败，保留备份 %s 和配置 %s。\n' "$path" "$upgrade_scratch" >&2
        exit 1
      fi
      cp -- "$upgrade_scratch/previous-env" "$lab/lab.env" &&
        cp -- "$upgrade_scratch/previous-template" "$lab/$template" &&
        "${compose[@]}" up -d --no-deps --force-recreate https &&
        "${compose[@]}" up -d --no-deps panel &&
        wait_panel initialized || {
          printf '[ERROR] 旧服务恢复失败，请先保留配置和备份再检查日志。\n' >&2
          exit 1
        }
      image="$previous_image"
      allowed="$previous_access"
      rm -rf -- "$upgrade_scratch"
      printf '升级失败，已恢复操作前的镜像、数据和访问设置。\n' >&2
      exit "$(( status ? status : 1 ))"
    }
    trap recover_upgrade EXIT
    trap 'exit 130' HUP INT TERM
    allowed="$admin"
    write_state
    "${compose[@]}" up -d https
    "${compose[@]}" stop panel
    path="$(backup_stopped)" || fail "Pre-upgrade backup failed."
    printf 'Pre-upgrade backup ID: %s\n' "${path##*/}"
    image="$requested"
    touch "$lab/data/.forwardmax-lab-managed"
    write_state
    "${compose[@]}" up -d panel
    wait_panel initialized
    check_running_panel
    update_agent_ingress_template
    allowed="$previous_access"
    write_state
    "${compose[@]}" up -d https
    wait_ingress
    upgrade_done=1
    ;;
  restore|rollback) restore_panel "${@:2}" ;;
  uninstall)
    if [[ "$mode" == shared && "${2:-}" != --proxy-detached ]]; then
      fail "Remove the Forwardmax site from the shared proxy, then run uninstall --proxy-detached."
    fi
    "${compose[@]}" down
    printf 'Lab containers removed. Data, TLS volumes, backups and settings retained.\n'
    ;;
esac
