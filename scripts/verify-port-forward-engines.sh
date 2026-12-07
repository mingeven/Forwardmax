#!/usr/bin/env bash
set -euo pipefail

# Run only on a disposable Linux test machine or container.
fixture=$(realpath "${1:?usage: verify-port-forward-engines.sh FIXTURE-DIRECTORY [EVIDENCE-DIRECTORY]}")
evidence=$(realpath -m "${2:-$fixture/evidence}")
source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$evidence"
client="fmx-port-$BASHPID-client"
entry="fmx-port-$BASHPID-entry"
target="fmx-port-$BASHPID-target"
declare -a processes=()
cleanup() {
  for pid in "${processes[@]}"; do kill "$pid" 2>/dev/null || true; done
  for ns in "$client" "$entry" "$target"; do ip netns del "$ns" 2>/dev/null || true; done
}
trap cleanup EXIT
in_ns() {
  local namespace=$1
  shift
  nsenter --net="/run/netns/$namespace" -- "$@"
}
start_in_ns() {
  local namespace=$1 log=$2
  shift 2
  nsenter --net="/run/netns/$namespace" -- "$@" > "$log" 2>&1 &
  processes+=("$!")
}
stop_processes() {
  for pid in "${processes[@]:1}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${processes[@]:1}"; do wait "$pid" 2>/dev/null || true; done
  processes=("${processes[0]}")
}
test -n "${GOST_BINARY:?provide the verified GOST runtime path}"
test -n "${REALM_BINARY:?provide the verified Realm runtime path}"
{
  printf 'kernel=%s\n' "$(uname -r)"
  group=$(awk -F: '$1 == "0" {print $3}' /proc/self/cgroup)
  for name in cpu.max memory.max memory.swap.max; do
    file="/sys/fs/cgroup${group%/}/$name"
    if [[ ! -r "$file" ]]; then file="/sys/fs/cgroup/$name"; fi
    printf '%s=%s\n' "$name" "$(cat "$file")"
  done
  sha256sum "$GOST_BINARY" "$REALM_BINARY"
  nft --version
  iptables --version
  nginx -v 2>&1
  socat -V | sed -n '1,2p'
} | tee "$evidence/environment.txt"
if [[ ${FORWARDMAX_ENFORCE_ENGINE_LIMITS:-0} == 1 ]]; then
  grep -qx 'cpu.max=200000 100000' "$evidence/environment.txt"
  grep -qx 'memory.max=1073741824' "$evidence/environment.txt"
  grep -qx 'memory.swap.max=0' "$evidence/environment.txt"
fi
for ns in "$client" "$entry" "$target"; do
  ip netns add "$ns"
  in_ns "$ns" ip link set lo up
done
in_ns "$entry" ip link add fixture-in type veth peer name fixture-client netns "$client"
in_ns "$entry" ip link add fixture-out type veth peer name fixture-target netns "$target"
in_ns "$entry" ip address add 10.231.71.1/30 dev fixture-in
in_ns "$client" ip address add 10.231.71.2/30 dev fixture-client
in_ns "$entry" ip address add 10.231.72.1/30 dev fixture-out
in_ns "$target" ip address add 10.231.72.2/30 dev fixture-target
in_ns "$entry" ip link set fixture-in up
in_ns "$entry" ip link set fixture-out up
in_ns "$client" ip link set fixture-client up
in_ns "$target" ip link set fixture-target up
in_ns "$entry" sysctl -w net.ipv4.ip_forward=1
start_in_ns "$target" "$evidence/target.log" python3 "$source_dir/port-forward-engine-fixture.py" target
sleep 0.3
verify_client() {
  local tool=$1 port=$2
  shift 2
  in_ns "$client" python3 "$source_dir/port-forward-engine-fixture.py" transfer "$port" "$@" | tee -a "$evidence/$tool.jsonl"
}
run_plan() {
  local plan=$1 command
  # Agent executes individual commands, retaining explicit "optional" exits.
  while IFS= read -r command; do
    in_ns "$entry" sh -c "$command" || {
      printf 'plan_failed=%s command=%s\n' "$(basename "$plan")" "$command" | tee -a "$evidence/results.txt" >&2
      return 1
    }
  done < "$plan"
}
for tool in nftables iptables; do
  for id in 12 120; do
    run_plan "$fixture/$tool-$id-apply.sh"
  done
  verify_client "$tool" 18080
  verify_client "$tool" 18081
  if [[ $tool == nftables ]]; then
    in_ns "$entry" nft -a list table inet forwardx > "$evidence/nftables-before.txt"
    for id in 12 120; do
      grep -E "bytes [1-9][0-9]* .*fwx-rule-$id-in:" "$evidence/nftables-before.txt" >/dev/null
      grep -E "bytes [1-9][0-9]* .*fwx-rule-$id-out:" "$evidence/nftables-before.txt" >/dev/null
    done
  else
    in_ns "$entry" iptables -t mangle -nvxL > "$evidence/iptables-before.txt"
    for port in 18080 18081; do
      grep -E "^ *[1-9][0-9]* +[1-9][0-9]* .*fwx-stat-$port:in" "$evidence/iptables-before.txt" >/dev/null
      grep -E "^ *[1-9][0-9]* +[1-9][0-9]* .*fwx-stat-$port:out" "$evidence/iptables-before.txt" >/dev/null
    done
  fi
  invalid_plan="$evidence/$tool-invalid-target.sh"
  sed 's/10[.]231[.]72[.]2:8443/10.231.72.2:65536/g' "$fixture/$tool-12-apply.sh" > "$invalid_plan"
  if run_plan "$invalid_plan" > "$evidence/$tool-rejected-update.log" 2>&1; then
    echo "$tool accepted an invalid destination port" >&2
    exit 1
  fi
  verify_client "$tool" 18080
  rm -f "$invalid_plan"
  run_plan "$fixture/$tool-12-remove.sh"
  in_ns "$client" python3 "$source_dir/port-forward-engine-fixture.py" blocked 18080
  verify_client "$tool" 18081
  run_plan "$fixture/$tool-12-apply.sh"
  verify_client "$tool" 18080
  run_plan "$fixture/$tool-12-remove.sh"
  run_plan "$fixture/$tool-120-remove.sh"
  printf '%s: TCP, UDP, counters, rejected update preserves old rule, pause, reapply, sibling isolated\n' "$tool" | tee -a "$evidence/results.txt"
done
for tool in gost realm socat nginx; do
  case "$tool" in
    gost) start_in_ns "$entry" "$evidence/$tool.log" "$GOST_BINARY" -C "$fixture/gost.json" ;;
    realm) start_in_ns "$entry" "$evidence/$tool.log" "$REALM_BINARY" -c "$fixture/realm.toml" ;;
    socat) start_in_ns "$entry" "$evidence/socat-tcp.log" socat TCP4-LISTEN:18080,fork,reuseaddr TCP4:10.231.72.2:8443 ;;
    nginx) start_in_ns "$entry" "$evidence/$tool.log" nginx -c "$fixture/nginx.conf" ;;
  esac
  ready=0
  for (( attempt=0; attempt<40; attempt++ )); do
    if [[ -n $(in_ns "$entry" ss -H -ln4t 'sport = :18080') ]] && { [[ $tool == socat ]] || [[ -n $(in_ns "$entry" ss -H -ln4u 'sport = :18080') ]]; }; then
      ready=1
      break
    fi
    sleep 0.1
  done
  [[ $ready == 1 ]]
  [[ -z $(in_ns "$entry" ss -H -ln6tu 'sport = :18080') ]]
  protocols=(tcp udp)
  if [[ $tool == socat ]]; then protocols=(tcp); fi
  verify_client "$tool" 18080 "${protocols[@]}"
  stop_processes
  in_ns "$client" python3 "$source_dir/port-forward-engine-fixture.py" blocked 18080
  printf '%s: IPv4 concurrent forwarding (%s)\n' "$tool" "${protocols[*]}" | tee -a "$evidence/results.txt"
done
