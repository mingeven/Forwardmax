#!/usr/bin/env bash
set -euo pipefail
umask 077

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo/scripts/lib/forwardmax-lab-proxy.sh"
upstream="$(sed -n 's/^upstream=//p' "$repo/scripts/install-forwardmax-lab.sh")"
image="${1:-$upstream}"
nginx_image=nginx:1.28.0-alpine@sha256:30f1c0d78e0ad60901648be663a710bdadf19e4c10ac6782c235200619158284
fixture="$(mktemp -d)"
project_a="forwardmax-shared-smoke-$$-a"
project_b="forwardmax-shared-smoke-$$-b"
domain_a=lab.admin.ops.a.example.test
domain_b=lab.admin.ops.b.example.test
admin_ip=192.0.2.10
token_a="$(openssl rand -hex 32)"
token_b="$(openssl rand -hex 32)"
unset DOMAIN ALLOWED_IPV4 INTERNAL_PORT PROXY_TOKEN PANEL_IMAGE COMPOSE_PROJECT_NAME

for port in 80 443; do
  if rejected="$(bash "$repo/scripts/install-forwardmax-lab.sh" preflight --mode shared --port "$port" 2>&1)"; then
    printf 'Shared preflight accepted reserved port %s\n' "$port" >&2
    exit 1
  fi
  grep -Fq 'other than 80 or 443' <<< "$rejected"
done

read -r port_a port_b < <(python3 - <<'PY'
import socket
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as a, socket.socket(socket.AF_INET, socket.SOCK_STREAM) as b:
    a.bind(("127.0.0.1", 0))
    b.bind(("127.0.0.1", 0))
    print(a.getsockname()[1], b.getsockname()[1])
PY
)

compose_for() {
  local project="$1"; shift
  docker compose -p "$project" --project-directory "$fixture/$project" \
    --env-file "$fixture/$project/fixture.env" -f "$fixture/$project/lab-panel.shared.compose.yml" "$@"
}

cleanup() {
  local project
  for project in "$project_a" "$project_b"; do
    if [[ -f "$fixture/$project/fixture.env" ]]; then
      compose_for "$project" down --volumes >/dev/null || true
      if [[ -n "$(find "$fixture/$project/data" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
        # Panel startup can create root-owned logs in our temporary bind directory.
        docker run --rm --network none --user 0:0 --entrypoint sh \
          --mount "type=bind,source=$fixture/$project/data,target=/fixture" \
          "$image" -ec 'find /fixture -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +'
      fi
    fi
  done
  rm -rf -- "$fixture"
}
trap cleanup EXIT

prepare_project() {
  local project="$1" domain="$2" port="$3" token="$4"
  local directory="$fixture/$project"
  mkdir -p "$directory/data"
  cp "$repo/deploy/lab-panel.shared.compose.yml" "$repo/deploy/lab-panel.shared.Caddyfile" "$directory/"
  printf 'DOMAIN=%s\nALLOWED_IPV4=%s\nINTERNAL_PORT=%s\nPROXY_TOKEN=%s\nPANEL_IMAGE=%s\n' \
    "$domain" "$admin_ip" "$port" "$token" "$image" > "$directory/fixture.env"
  compose_for "$project" config --format json |
    jq -e --arg project "$project" --arg port "$port" --arg data "$directory/data" '
      .name == $project and
      (.services | keys) == ["https", "panel"] and
      all(.services[]; .container_name == null and .network_mode == null) and
      (.services.panel.ports // [] | length) == 0 and
      ([.services.https.ports[] | select(.host_ip == "127.0.0.1" and .published == $port and .target == 8080 and .protocol == "tcp")] | length) == 1 and
      (.services.https.ports | length) == 1 and
      any(.services.panel.volumes[]; .type == "bind" and .source == $data and .target == "/data") and
      .networks.default.name == ($project + "_default") and
      .networks.default.enable_ipv6 == false and
      all(.networks[], (.volumes // {})[]; (.external // false) == false and (.name | startswith($project + "_"))) and
      (.services.https.image | test("@sha256:[0-9a-f]{64}$"))
    '
}

prepare_project "$project_a" "$domain_a" "$port_a" "$token_a"
prepare_project "$project_b" "$domain_b" "$port_b" "$token_b"
# Check that both independently rendered sites can be included together.
lab_render_shared_proxy_templates "$fixture/site-a" "$domain_a" 127.0.0.1 "$port_a" "$token_a"
lab_render_shared_proxy_templates "$fixture/site-b" "$domain_b" 127.0.0.1 "$port_b" "$token_b"
cat "$fixture"/site-?/lab-panel.host.Caddyfile > "$fixture/host.Caddyfile"
caddy_image="$(compose_for "$project_a" config --format json | jq -er '.services.https.image')"
docker run --rm --network none \
  --mount "type=bind,source=$fixture/host.Caddyfile,target=/tmp/lab-host.Caddyfile,readonly" \
  "$caddy_image" caddy validate --config /tmp/lab-host.Caddyfile --adapter caddyfile

for domain in "$domain_a" "$domain_b"; do
  cert_dir="$fixture/certs/$domain"
  mkdir -p "$cert_dir"
  openssl req -new -newkey rsa:2048 -nodes -x509 -days 1 -subj "/CN=$domain" \
    -keyout "$cert_dir/privkey.pem" -out "$cert_dir/fullchain.pem" 2>/dev/null
done
{
  printf 'events {}\nhttp {\n'
  cat "$fixture"/site-?/lab-panel.host.nginx.conf
  printf '}\n'
} > "$fixture/host.nginx.conf"
docker run --rm --network none --entrypoint nginx \
  --mount "type=bind,source=$fixture/host.nginx.conf,target=/tmp/lab-host.nginx.conf,readonly" \
  --mount "type=bind,source=$fixture/certs,target=/etc/letsencrypt/live,readonly" \
  "$nginx_image" -t -c /tmp/lab-host.nginx.conf

compose_for "$project_a" up --detach
compose_for "$project_b" up --detach

health() {
  local port="$1" token="$2" source="$3"
  curl --noproxy '*' --silent --show-error --max-time 3 \
    --header "X-Forwardmax-Proxy-Token: $token" --header "X-Forwarded-For: $source" \
    "http://127.0.0.1:$port/api/database-health"
}

wait_for_panel() {
  local project="$1" port="$2" token="$3" client="${4:-$admin_ip}"
  for _ in {1..30}; do
    if health "$port" "$token" "$client" 2>/dev/null |
      jq -e '.state == "not_configured" or .state == "healthy"' >/dev/null; then
      return
    fi
    sleep 2
  done
  compose_for "$project" logs --tail=30 >&2
  return 1
}

assert_denied() {
  local port="$1"; shift
  local status
  status="$(curl --noproxy '*' --silent --show-error --max-time 5 \
    --output /dev/null --write-out '%{http_code}' "$@" \
    "http://127.0.0.1:$port/api/database-health")"
  [[ "$status" == 403 ]] || { printf 'Expected HTTP 403, received %s\n' "$status" >&2; return 1; }
}

wait_for_panel "$project_a" "$port_a" "$token_a"
wait_for_panel "$project_b" "$port_b" "$token_b"
assert_denied "$port_a" --header "X-Forwarded-For: $admin_ip"
assert_denied "$port_a" --header "X-Forwardmax-Proxy-Token: $token_b" --header "X-Forwarded-For: $admin_ip"
assert_denied "$port_a" --header "X-Forwardmax-Proxy-Token: $token_a"
for source in 192.0.2.20 2001:db8::1 "$admin_ip, 192.0.2.20"; do
  assert_denied "$port_a" --header "X-Forwardmax-Proxy-Token: $token_a" --header "X-Forwarded-For: $source"
done
assert_denied "$port_a" --header "X-Forwardmax-Proxy-Token: $token_a" \
  --header "X-Forwarded-For: $admin_ip" --header "X-Forwarded-For: 192.0.2.20"
panel_a="$(compose_for "$project_a" ps --quiet panel)"
sed -i 's,^ALLOWED_IPV4=.*,ALLOWED_IPV4=0.0.0.0/0,' "$fixture/$project_a/fixture.env"
compose_for "$project_a" up --detach https
wait_for_panel "$project_a" "$port_a" "$token_a" 192.0.2.20
assert_denied "$port_a" --header "X-Forwardmax-Proxy-Token: $token_a" --header "X-Forwarded-For: 2001:db8::1"
test -n "$panel_a"
test "$panel_a" = "$(compose_for "$project_a" ps --quiet panel)"

other_containers="$(compose_for "$project_b" ps --quiet | sort)"
test "$(wc -l <<< "$other_containers")" -eq 2
printf 'other-project\n' > "$fixture/$project_b/data/ownership-smoke"
compose_for "$project_a" down --volumes
test "$other_containers" = "$(compose_for "$project_b" ps --quiet | sort)"
docker network inspect "${project_b}_default" >/dev/null
grep -Fxq other-project "$fixture/$project_b/data/ownership-smoke"
health "$port_b" "$token_b" "$admin_ip" | jq -e '.state == "not_configured" or .state == "healthy"'
printf 'Shared proxy rejected invalid requests and the independent Compose project survived cleanup.\n'
