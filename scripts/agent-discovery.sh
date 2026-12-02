# Served by the panel with PANEL_URL_DEFAULT set. Enrollment happens before
# invoking the existing installer, so released Agents and recovery commands
# retain the same configuration, encryption and installation identity protocol.
set -euo pipefail
umask 077
PANEL_URL="${PANEL_URL:-${PANEL_URL_DEFAULT:-}}"
PANEL_URL="${PANEL_URL%/}"
DISCOVERY_KEY="${1:-}"
EXIT_GROUP_ID="${FORWARDMAX_EXIT_GROUP_ID:-0}"
NATIVE_EXIT_GROUP="${FORWARDMAX_NATIVE_EXIT_GROUP:-0}"
CONFIG_DIR="${FORWARDX_DISCOVERY_CONFIG_DIR:-/etc/forwardx/agent}"
LEGACY_CONFIG_DIR="${FORWARDX_DISCOVERY_LEGACY_CONFIG_DIR:-/etc/forwardx-agent}"
if [ "$(id -u)" != 0 ]; then echo '[错误] 请使用 root 执行安装命令'; exit 1; fi
if [[ ! "$DISCOVERY_KEY" =~ ^[a-f0-9]{64}$ ]]; then echo '[错误] 自动发现密钥无效'; exit 1; fi
if [[ ! "$EXIT_GROUP_ID" =~ ^(0|[1-9][0-9]{0,9})$ ]] || (( EXIT_GROUP_ID > 2147483647 )); then echo '[错误] 出口设备组编号无效'; exit 1; fi
if [[ "$NATIVE_EXIT_GROUP" != 0 && ( "$NATIVE_EXIT_GROUP" != 1 || "$EXIT_GROUP_ID" == 0 ) ]]; then
  echo '[错误] 原生出口组编号无效'; exit 1
fi
SCOPE="$EXIT_GROUP_ID"
if [[ "$NATIVE_EXIT_GROUP" == 1 ]]; then SCOPE="-$EXIT_GROUP_ID"; fi
case "$PANEL_URL" in http://*|https://*) ;; *) echo '[错误] 面板地址无效'; exit 1 ;; esac
if [[ "$EXIT_GROUP_ID" != 0 && "$PANEL_URL" != https://* ]]; then echo '[错误] 出口设备组安装需要 HTTPS 面板地址'; exit 1; fi
shift
fwx_agent_proxy_args install "$@" || exit 1
if ! command -v jq >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then apt-get -o Acquire::ForceIPv4=true update && apt-get -o Acquire::ForceIPv4=true install -y --no-install-recommends jq
  elif command -v apk >/dev/null 2>&1; then apk add --no-cache jq
  elif command -v dnf >/dev/null 2>&1; then dnf install -y jq
  elif command -v yum >/dev/null 2>&1; then yum install -y jq
  else echo '[错误] 请先安装 jq'; exit 1; fi
fi
mkdir -p "$CONFIG_DIR"
if command -v flock >/dev/null 2>&1; then
  exec 9> "$CONFIG_DIR/.discovery.lock"
  flock -n 9 || { echo '[错误] 本机已有安装任务正在运行，请稍后重试'; exit 1; }
fi
WORK="$(mktemp -d "$CONFIG_DIR/.discovery.XXXXXX")"
cleanup() { rm -f "$WORK/auth" "$WORK/payload" "$WORK/response" "$WORK/state" "$WORK/install.sh"; rmdir "$WORK"; }
trap cleanup EXIT
STATE="$CONFIG_DIR/discovery.json"
matching_discovery_state() {
  [ -f "$STATE" ] && jq -e --arg panel "$PANEL_URL" --argjson group "$SCOPE" \
    '.panelUrl == $panel and (.exitGroupId // 0) == $group' "$STATE" >/dev/null
}
AGENT_TOKEN=''
# An already configured machine must keep its original identity and rules.
for file in "$CONFIG_DIR/config.json" "$LEGACY_CONFIG_DIR/config.json"; do
  if [ -f "$file" ] && [ "$(jq -r '.panelUrl // empty' "$file")" = "$PANEL_URL" ]; then
    AGENT_TOKEN="$(jq -r '.token // empty' "$file")"
    [ -z "$AGENT_TOKEN" ] || break
  fi
done
if [ -z "$AGENT_TOKEN" ] && matching_discovery_state; then
  AGENT_TOKEN="$(jq -r '.token // empty' "$STATE")"
fi
# Fetch the installer before reserving credentials. Failed downloads leave the
# running Agent/configuration untouched.
curl -4fsS --connect-timeout 15 --max-time 120 "$PANEL_URL/api/agent/install.sh" -o "$WORK/install.sh"
[ -s "$WORK/install.sh" ] || exit 1
if [[ -n ${FORWARDMAX_NODE_INSTALLER_SHA256:-} ]]; then
  [[ "$FORWARDMAX_NODE_INSTALLER_SHA256" =~ ^[a-f0-9]{64}$ ]] &&
    printf '%s  %s\n' "$FORWARDMAX_NODE_INSTALLER_SHA256" "$WORK/install.sh" | sha256sum --check --status ||
    { echo '[错误] 节点安装脚本 SHA-256 与审核记录不符'; exit 1; }
fi
bash -n "$WORK/install.sh"
if [ -z "$AGENT_TOKEN" ]; then
  REGISTRATION_ID=''
  if matching_discovery_state; then
    REGISTRATION_ID="$(jq -r '.registrationId // empty' "$STATE")"
  fi
  if [[ ! "$REGISTRATION_ID" =~ ^[a-f0-9]{64}$ ]]; then
    REGISTRATION_ID="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
    [[ "$REGISTRATION_ID" =~ ^[a-f0-9]{64}$ ]] || exit 1
    jq -n --arg panelUrl "$PANEL_URL" --arg registrationId "$REGISTRATION_ID" --argjson group "$SCOPE" \
      '{panelUrl:$panelUrl,registrationId:$registrationId,exitGroupId:$group}' > "$WORK/state"
    chmod 600 "$WORK/state"
    mv -f "$WORK/state" "$STATE"
  fi
  printf 'header = "Authorization: Bearer %s"\n' "$DISCOVERY_KEY" > "$WORK/auth"
  jq -n --arg registrationId "$REGISTRATION_ID" --arg hostname "$(hostname | cut -c1-120)" --argjson group "$SCOPE" \
    '{registrationId:$registrationId,hostname:$hostname} + (if $group < 0 then {exitGroupId:(-$group),nativeExitGroup:true} elif $group == 0 then {} else {exitGroupId:$group} end)' > "$WORK/payload"
  if ! curl -4fsS --connect-timeout 15 --max-time 60 --config "$WORK/auth" \
    -H 'Content-Type: application/json' --data-binary "@$WORK/payload" \
    "$PANEL_URL/api/agent/discover" -o "$WORK/response"; then
    echo '[错误] 自动发现注册失败；请检查面板地址、接入开关与安装指令。可使用同一指令重试。'; exit 1
  fi
  AGENT_TOKEN="$(jq -er '.token | select(type == "string" and test("^[a-f0-9]{64}$"))' "$WORK/response")"
  jq -n --arg panelUrl "$PANEL_URL" --arg registrationId "$REGISTRATION_ID" --arg token "$AGENT_TOKEN" --argjson group "$SCOPE" \
    '{panelUrl:$panelUrl,registrationId:$registrationId,token:$token,exitGroupId:$group}' > "$WORK/state"
  chmod 600 "$WORK/state"
  mv -f "$WORK/state" "$STATE"
  echo '[信息] 自动发现注册成功，继续安装 Agent；上线后会自动出现在面板。'
else
  echo '[信息] 使用本机已有 Agent 凭据恢复安装。'
fi
# Keep the enrollment lock in this shell, never in the installed service.
PANEL_URL="$PANEL_URL" bash "$WORK/install.sh" install "$AGENT_TOKEN" 9>&-
