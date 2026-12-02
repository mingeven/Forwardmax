#!/usr/bin/env bash
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
case "${1:-}" in
  status|info|logs)
    (( $# == 1 )) || exit 2
    exec fwxm agent "$1"
    ;;
  upgrade|enroll) ;;
  *)
    printf '%s\n' 'Usage: sudo forwardmax-agent-delivery.sh upgrade HTTPS_PANEL PANEL_VERSION INSTALLER_SHA' \
      '       sudo forwardmax-agent-delivery.sh enroll HTTPS_PANEL PANEL_VERSION INSTALLER_SHA DISCOVERY_SHA GROUP_ID ROOT_KEY_FILE' \
      '       forwardmax-agent-delivery.sh {info|status|logs}'
    exit 2 ;;
esac
action=$1
if [[ "$action" == upgrade ]]; then (( $# == 4 )) || exit 2; else (( $# == 7 )) || exit 2; fi
(( EUID == 0 )) || fail 'Run node changes with sudo.'
panel=${2%/} version=$3 installer_sha=$4
[[ "$panel" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$ ]] || fail 'Use the reviewed HTTPS panel origin.'
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$installer_sha" =~ ^[a-f0-9]{64}$ ]] ||
  fail 'A fixed panel release version and the reviewed installer SHA-256 are required.'
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
download_verified() {
  local file=$1 expected=$2
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || fail "Invalid pin for $file."
  curl -q -4fsS --proto '=https' --connect-timeout 15 --max-time 120 \
    "$panel/api/agent/$file" -o "$work/$file"
  (cd -- "$work"; printf '%s  %s\n' "$expected" "$file" | sha256sum --check --status) ||
    fail "Installer checksum does not match: $file"
  bash -n "$work/$file"
}
# Use the same management-only proxy for the first script fetch and installer.
CONFIG_DIR=/etc/forwardx/agent
LEGACY_CONFIG_DIR=/etc/forwardx-agent
source "$(dirname -- "${BASH_SOURCE[0]}")/agent-proxy.sh"
proxy_action=upgrade
if [[ "$action" == enroll ]]; then proxy_action=install; fi
fwx_agent_proxy_args "$proxy_action" || fail 'Cannot configure the Agent management proxy.'
export PANEL_URL="$panel" FORWARDX_AGENT_RELEASE_VERSION="$version"
if [[ "$action" == upgrade ]]; then
  config=/etc/forwardx/agent/config.json
  if [[ ! -f "$config" ]]; then config=/etc/forwardx-agent/config.json; fi
  existing=$(jq -er '.panelUrl' "$config") || fail 'Existing Agent panel configuration is required.'
  [[ "${existing%/}" == "$panel" ]] || fail 'Use the configured panel origin. Panel migration has its own flow.'
  download_verified install.sh "$installer_sha"
  bash "$work/install.sh" upgrade
else
  discovery_sha=$5 group=$6 key_file=$7
  [[ "$group" =~ ^[1-9][0-9]{0,9}$ ]] && (( group <= 2147483647 )) || fail 'Invalid exit device group.'
  [[ -f "$key_file" && ! -L "$key_file" && $(stat -c '%u:%a' -- "$key_file") == 0:600 ]] ||
    fail 'Use a root-owned mode 0600 group key file.'
  key=$(<"$key_file")
  [[ "$key" =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid group key.'
  download_verified discovery.sh "$discovery_sha"
  # The reviewed discovery script must verify its second-stage installer before enrollment.
  grep -Fq FORWARDMAX_NODE_INSTALLER_SHA256 "$work/discovery.sh" ||
    fail 'This panel does not provide reviewed discovery installer pinning.'
  FORWARDMAX_EXIT_GROUP_ID="$group" FORWARDMAX_NODE_INSTALLER_SHA256="$installer_sha" bash "$work/discovery.sh" "$key"
fi
fwxm agent status
