#!/bin/bash
# Always create an empty network namespace before allocating links or a private NAT rule.
set -euo pipefail
exec unshare -Urn bash -euo pipefail -c '
  test "$(ip -o link show | wc -l)" = 1
  ip link set lo up
  unshare -n sleep 150 & other=$!
  trap "kill $other 2>/dev/null || true" EXIT
  until [[ $(readlink /proc/$other/ns/net) != $(readlink /proc/self/ns/net) ]]; do sleep .01; done
  peer(){ nsenter --net=/proc/$other/ns/net -- "$@"; }
  peer ip link set lo up
  for i in 1 2; do
    ip link add qa$i type veth peer name client$i
    ip link set client$i netns "$other"
    ip addr add 10.74.$i.1/24 dev qa$i
    ip addr add 10.74.$i.11/24 dev qa$i
    ip link set qa$i up
    peer ip addr add 10.74.$i.2/24 dev client$i
    peer ip link set client$i up
  done
  peer ip route add 198.18.3.200/32 via 10.74.1.1
  export XTABLES_LOCKFILE="$D/private.lock"
  iptables -t nat -A PREROUTING -i qa1 -d 198.18.3.200 -p udp --dport 25000 -j DNAT --to-destination 10.74.1.11:21000
  ip -4 -br addr
  peer ip -4 -br addr
  iptables -t nat -S
  if [[ $1 = guard ]]; then
    nsenter --net=/proc/$other/ns/net -- python3 "$S/echo.py" & sink=$!
    trap "kill $sink $other 2>/dev/null || true; wait $sink $other 2>/dev/null || true" EXIT
    for _ in {1..100};do peer ss -4uln | grep -q :31000 && break; sleep .02;done
    "$D/agent.test" -test.v -test.count=3 -test.timeout=30s -test.run "^TestOrdinary4$"
    exit
  fi
  python3 "$S/dual.py" "$1" "$other"
' _ "${1:?absolute path to test FXP}"
