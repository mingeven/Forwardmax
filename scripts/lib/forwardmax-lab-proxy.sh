#!/usr/bin/env bash
# Render privately; the proxy token stays in Bash memory and generated files.
lab_render_shared_proxy_templates() (
  set -e
  umask 077
  local output_dir="$1" domain_name="$2" ipv4_address="$3" internal_port="$4" token="$5"
  local templates staging template rendered
  [[ "$domain_name" =~ ^[a-z0-9.-]+$ && "$ipv4_address" =~ ^[0-9.]+$ &&
    "$internal_port" =~ ^[0-9]+$ && "$token" =~ ^[a-f0-9]{64}$ ]] || return 1
  templates="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../deploy" && pwd)"
  mkdir -p -- "$output_dir"
  [[ ! -L "$output_dir" && "$(stat -c %a "$output_dir")" == 700 ]] || return 1
  staging="$(mktemp -d "$output_dir/.proxy.XXXXXX")"
  trap 'rm -rf -- "$staging"' EXIT
  for template in lab-panel.host.Caddyfile lab-panel.host.nginx.conf; do
    rendered="$(< "$templates/$template.template")"
    rendered="${rendered//@@DOMAIN@@/$domain_name}"
    rendered="${rendered//@@BIND_IPV4@@/$ipv4_address}"
    rendered="${rendered//@@INTERNAL_PORT@@/$internal_port}"
    rendered="${rendered//@@PROXY_TOKEN@@/$token}"
    printf '%s\n' "$rendered" > "$staging/$template"
  done
  for template in lab-panel.host.Caddyfile lab-panel.host.nginx.conf; do
    mv -fT -- "$staging/$template" "$output_dir/$template"
  done
)
