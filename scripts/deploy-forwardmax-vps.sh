#!/usr/bin/env bash
set -euo pipefail
umask 077

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
installer="$repo/scripts/install-forwardmax-lab.sh"
lab=/opt/forwardmax-lab
source_sha=325e96b16efa8444cc8bfbc1eaf9f7e926cc8f04
release=https://github.com/mingeven/Forwardmax/releases/download/lab-image-325e96b
caddy_image=docker.io/library/caddy@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d

fail() { printf 'Forwardmax: %s\n' "$*" >&2; exit 1; }

[[ $# == 2 ]] || fail "Usage: sudo bash $0 DOMAIN EXPECTED_PUBLIC_IPV4"
(( EUID == 0 )) || fail "Run with sudo."
domain="${1,,}"
public_ip="$2"
port="${FORWARDMAX_PORT:-9810}"
read -r ssh_client _ _ _ <<< "${SSH_CONNECTION:-}"
admin_ip="${FORWARDMAX_ADMIN_IPV4:-$ssh_client}"

for utility in python3 curl docker ip ss flock; do
  command -v "$utility" >/dev/null || fail "Required command missing: $utility. Install it from the existing trusted system sources."
done
[[ "$(uname -m)" == x86_64 ]] || fail "This VPS deployment bundle is built for amd64."
python3 - "$domain" "$public_ip" "$admin_ip" <<'PY'
import ipaddress, re, socket, sys
domain, public, admin = sys.argv[1:]
labels = domain.split(".")
if len(domain) > 253 or len(labels) < 2 or not all(
    re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels
):
    sys.exit("Invalid DNS name")
ipaddress.IPv4Address(public)
try:
    ipaddress.IPv4Address(admin)
except ValueError:
    sys.exit("Set FORWARDMAX_ADMIN_IPV4 to the browser's public IPv4, or preserve SSH_CONNECTION when using sudo.")
addresses = {item[4][0] for item in socket.getaddrinfo(domain, 443, type=socket.SOCK_STREAM)}
if addresses != {public}:
    sys.exit(f"DNS returned {sorted(addresses)}. Expected IPv4 {public} and no AAAA.")
PY

bind_ip="${FORWARDMAX_BIND_IPV4:-$public_ip}"
if [[ -z "$(ip -4 -o address show to "$bind_ip/32")" ]]; then
  if [[ -n "${FORWARDMAX_BIND_IPV4:-}" ]]; then fail "The requested bind IPv4 is not assigned to this server."; fi
  bind_ip="$(ip -4 route get "$public_ip" | awk '{for(i=1;i<NF;i++) if($i=="src") {print $(i+1); exit}}')"
  [[ -n "$bind_ip" && -n "$(ip -4 -o address show to "$bind_ip/32")" ]] ||
    fail "Set FORWARDMAX_BIND_IPV4 to this VPS's assigned IPv4."
fi

work="$(mktemp -d /var/tmp/forwardmax-vps.XXXXXX)"
caddy_candidate=
trap 'rm -rf -- "$work"; if [[ -n "$caddy_candidate" ]]; then rm -f -- "$caddy_candidate"; fi' EXIT
exec 8>/run/lock/forwardmax-vps-deploy.lock
flock -n 8 || fail "Another Forwardmax VPS deployment is running."

unset DOMAIN BIND_IPV4 ALLOWED_IPV4 INTERNAL_PORT PANEL_IMAGE PROXY_TOKEN
unset COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_REMOVE_ORPHANS
if [[ -z "${FORWARDMAX_PORT:-}" ]]; then
  if [[ -f "$lab/lab.env" ]]; then
    port="$(awk -F= '$1=="INTERNAL_PORT" {print $2}' "$lab/lab.env")"
    port="${port:-9810}"
  else
    published_ports="$(docker ps --format '{{.Ports}}')"
    for candidate in {9810..9820}; do
      if [[ -z "$(ss -H -ltn "( sport = :$candidate )")" ]] &&
        ! grep -Eq ":${candidate}->" <<< "$published_ports"; then
        port="$candidate"
        break
      fi
    done
  fi
fi

edge_compose=(docker compose -p forwardmax-edge -f "$lab/edge/compose.yml")
if systemctl is-active --quiet caddy.service; then
  caddy_mode=native
  [[ "$(systemctl show --property=ExecStart --value caddy.service)" == *'/etc/caddy/Caddyfile'* ]] &&
    command -v caddy >/dev/null && [[ -f /etc/caddy/Caddyfile && ! -L /etc/caddy/Caddyfile ]] ||
    fail "Caddy is active with a different configuration. Use the shared installer and apply its private site through the existing Caddy deployment."
elif [[ -f "$lab/edge/compose.yml" ]]; then
  caddy_mode=edge
else
  [[ -z "$(ss -H -ltn '( sport = :80 or sport = :443 )')" ]] &&
    ! docker ps --format '{{.Ports}}' | grep -E ':(80|443)->' >/dev/null ||
    fail "TCP 80/443 is owned by another service. Keep it running and apply the Forwardmax site through its existing proxy configuration."
  caddy_mode=edge
fi

bash "$installer" preflight "$domain" "$bind_ip" "$admin_ip" --mode shared --port "$port" --accept-test-risk

# Preserve existing swap and add a dedicated file only where the memory budget is small.
read -r memory swap < <(awk '/^MemTotal:/ {m=$2} /^SwapTotal:/ {s=$2} END {print m+0,s+0}' /proc/meminfo)
swapfile=/var/lib/forwardmax-lab.swap
if (( memory < 1572864 && swap < 2097152 )); then
  disk_free="$(df -Pk /var/lib | awk 'NR==2 {print $4}')"
  if (( disk_free < 6291456 )); then
    printf 'Swap skipped to preserve disk space for the existing services and image import.\n' >&2
  elif [[ -e "$swapfile" || -L "$swapfile" ]]; then
    printf 'Existing Forwardmax swap path retained. Active swap is %s MiB.\n' "$((swap / 1024))"
  elif install -m 600 /dev/null "$swapfile" &&
       fallocate -l 2G "$swapfile" &&
       mkswap "$swapfile" >/dev/null &&
       swapon "$swapfile"; then
    if ! awk -v path="$swapfile" '$1 == path {found=1} END {exit !found}' /etc/fstab; then
      printf '\n%s none swap sw 0 0\n' "$swapfile" >> /etc/fstab
    fi
    printf 'Activated 2 GiB Forwardmax swap.\n'
  else
    rm -f -- "$swapfile"
    printf 'Swap activation is unavailable. Continuing with the low-memory lab checks.\n' >&2
  fi
fi

if [[ -n "${FORWARDMAX_IMAGE:-}" ]]; then
  image="$FORWARDMAX_IMAGE"
  [[ "$image" =~ ^ghcr\.io/mingeven/forwardmax@sha256:[a-f0-9]{64}$ ]] || fail "Set FORWARDMAX_IMAGE to the published Forwardmax registry digest."
  docker image inspect "$image" >/dev/null 2>&1 || docker pull --platform linux/amd64 "$image"
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" == "linux/amd64 $source_sha" ]] ||
    fail "Registry image architecture or source revision did not match."
else
  curl -fSsL --retry 2 --proto '=https' --proto-redir '=https' "$release/forwardmax-image.json" -o "$work/image.json"
  read -r image archive_hash < <(python3 - "$work/image.json" "$source_sha" <<'PY'
import json, re, sys
m = json.load(open(sys.argv[1]))
if m["source_sha"] != sys.argv[2] or m["platform"] != "linux/amd64":
    sys.exit("Release manifest has the wrong source revision or platform")
if not re.fullmatch(r"sha256:[a-f0-9]{64}", m["image_id"]) or not re.fullmatch(r"[a-f0-9]{64}", m["archive_sha256"]):
    sys.exit("Release manifest has invalid image identifiers")
print(m["image_id"], m["archive_sha256"])
PY
  )
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    curl -fSsL --retry 2 --proto '=https' --proto-redir '=https' "$release/forwardmax-linux-amd64.tar.gz" -o "$work/image.tar.gz"
    printf '%s  %s\n' "$archive_hash" "$work/image.tar.gz" | sha256sum -c -
    docker load --input "$work/image.tar.gz"
    rm -- "$work/image.tar.gz"
  fi
  [[ "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" == "$image linux/amd64 $source_sha" ]] ||
    fail "Imported image identity, architecture or source revision did not match."
fi

bash "$installer" install "$domain" "$bind_ip" "$admin_ip" "$image" --mode shared --port "$port" --accept-test-risk

# Prepare SQLite over the private container loopback while the initial admin gate is active.
panel=(docker compose -p forwardmax-lab --env-file "$lab/lab.env" --project-directory "$lab" -f "$lab/lab-panel.shared.compose.yml")
"${panel[@]}" exec -T panel node - <<'NODE'
const base = "http://127.0.0.1:3000";
const get = async (route, options) => {
  const response = await fetch(base + route, options);
  if (!response.ok) throw new Error("Panel HTTP " + response.status);
  return response.json();
};
(async () => {
  const { result } = await get("/api/trpc/setup.status");
  const setup = result.data.json;
  if (setup.databaseConfigured) {
    if (setup.databaseType !== "sqlite") throw new Error("Existing database configuration is not SQLite");
    return;
  }
  const saved = await get("/api/trpc/setup.saveDatabase", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ json: { type: "sqlite", sqlite: { path: "/data/forwardx.db" } } }),
  });
  if (!saved.result?.data?.json?.databaseConfigured) throw new Error("SQLite setup did not complete");
})().catch((error) => { console.error(error.message); process.exit(1); });
NODE
ready=no
for ((attempt=0; attempt<25; attempt++)); do
  if "${panel[@]}" exec -T panel node -e 'fetch("http://127.0.0.1:3000/api/database-health",{signal:AbortSignal.timeout(1500)}).then(r=>r.json()).then(x=>{if(x.state!=="healthy")process.exit(1)}).catch(()=>process.exit(1))' 2>/dev/null; then
    ready=yes
    break
  fi
  sleep 2
done
[[ "$ready" == yes ]] || fail "SQLite did not become healthy. Check $installer logs."

if [[ "$caddy_mode" == native ]]; then
  root_config=/etc/caddy/Caddyfile
  site_dir=/etc/caddy/forwardmax-lab
  site="$site_dir/site.Caddyfile"
  import="import $site"
  if grep -Fxq "$import" "$root_config"; then
    [[ -f "$site" ]] || fail "Existing Forwardmax import has no site file."
  else
    [[ ! -e "$site_dir" && ! -L "$site_dir" ]] || fail "Existing site directory retained. Review the Forwardmax import."
    caddy adapt --config "$root_config" --adapter caddyfile > "$work/current.json"
    if grep -Fq "\"$domain\"" "$work/current.json"; then fail "Caddy already has this domain. Existing routes were retained."; fi
    caddy_user="$(systemctl show --property=User --value caddy.service)"
    caddy_group="$(systemctl show --property=Group --value caddy.service)"
    caddy_user="${caddy_user:-root}"
    caddy_group="${caddy_group:-$(id -gn "$caddy_user")}"
    install -d -m 0750 -o root -g "$caddy_group" "$site_dir"
    sed '/^[[:space:]]*bind /d' "$lab/lab-panel.host.Caddyfile" > "$work/site"
    install -m 0640 -o root -g "$caddy_group" "$work/site" "$site"
    cp -p -- "$root_config" "$work/Caddyfile.before"
    caddy_candidate="$(mktemp /etc/caddy/.forwardmax-Caddyfile.XXXXXX)"
    cp -p -- "$root_config" "$caddy_candidate"
    printf '\n%s\n' "$import" >> "$caddy_candidate"
    if ! caddy adapt --config "$caddy_candidate" --adapter caddyfile > "$work/candidate.json" ||
       ! python3 - "$work/current.json" "$work/candidate.json" <<'PY'
import json, sys
def listeners(path):
    servers = json.load(open(path)).get("apps", {}).get("http", {}).get("servers", {})
    return sorted(tuple(sorted(server.get("listen", []))) for server in servers.values())
sys.exit(listeners(sys.argv[1]) != listeners(sys.argv[2]))
PY
    then
      rm -f -- "$site"
      rmdir "$site_dir"
      fail "Adding the site would change existing listeners. Apply the dedicated site with the existing Caddy listener policy."
    fi
    if ! runuser -u "$caddy_user" -- caddy validate --config "$caddy_candidate" --adapter caddyfile ||
      ! cmp -s "$root_config" "$work/Caddyfile.before"; then
      rm -f -- "$site"
      rmdir "$site_dir"
      fail "Caddy validation failed or its configuration changed during deployment. Existing routes were retained."
    fi
    mv -fT -- "$caddy_candidate" "$root_config"
    if ! systemctl reload caddy.service; then
      cp -p -- "$work/Caddyfile.before" "$caddy_candidate"
      mv -fT -- "$caddy_candidate" "$root_config"
      rm -f -- "$site"
      rmdir "$site_dir"
      fail "Caddy reload failed. Previous configuration restored."
    fi
  fi
else
  mkdir -p "$lab/edge"
  {
    printf '{\n admin off\n default_bind %s\n servers {\n  protocols h1 h2\n }\n}\n\n' "$bind_ip"
    cat "$lab/lab-panel.host.Caddyfile"
  } > "$lab/edge/Caddyfile"
  cat > "$lab/edge/compose.yml" <<YAML
services:
  caddy:
    image: $caddy_image
    network_mode: host
    restart: unless-stopped
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - certificates:/data
      - configuration:/config
volumes:
  certificates:
  configuration:
YAML
  "${edge_compose[@]}" run -T --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  "${edge_compose[@]}" up -d
fi

verify_ingress_response() {
  case "$1" in
    200) python3 - "$work/health.json" <<'PY'
import json, sys
sys.exit(json.load(open(sys.argv[1])).get("state") != "healthy")
PY
      ;;
    403) grep -Fxq 'Forwardmax lab proxy access is restricted' "$work/health.json" ;;
    *) return 1 ;;
  esac
}

for ((attempt=0; attempt<30; attempt++)); do
  if code="$(curl -4 --noproxy '*' --resolve "$domain:443:$bind_ip" -sS -o "$work/health.json" -w '%{http_code}' --max-time 4 "https://$domain/api/database-health" 2>/dev/null)" &&
    verify_ingress_response "$code"; then
    printf 'HTTPS certificate verified. Health endpoint HTTP %s.\n' "$code"
    printf 'Open https://%s/ from %s and finish the first administrator wizard. SQLite is already healthy.\n' "$domain" "$admin_ip"
    printf 'After initialization, allow Agent access with: sudo bash %q open\n' "$installer"
    bash "$installer" status
    exit
  fi
  sleep 2
done
if [[ "$caddy_mode" == native ]]; then
  journalctl -u caddy.service -n 30 --no-pager >&2
else
  "${edge_compose[@]}" logs --tail=30 >&2
fi
fail "Public TLS did not become ready. Check DNS and inbound IPv4 TCP 80/443; the application remains installed."
