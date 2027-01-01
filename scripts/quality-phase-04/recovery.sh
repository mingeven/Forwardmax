#!/bin/bash
# Disposable Actions runner only, detached loopback, no public route.
set -euo pipefail
test "$(ip -o link show | wc -l)" = 1
ip link set lo up
test -z "$(ip -4 route list default)"
cd "${D:?}"
g=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
mkdir records
cat "$g"/{cpu.max,memory.max,memory.swap.max,cpu.stat} >records/start
grep -qx "200000 100000" "$g/cpu.max"
grep -qx 1073741824 "$g/memory.max"
grep -qx 0 "$g/memory.swap.max"
export GOMAXPROCS=2
failed=0
for i in {1..8}; do
  order="before final"
  if (( i%2==0 )); then order="final before"; fi
  for version in $order; do
    "./$version" -test.v -test.timeout 20s -test.run '^TestOutage3$' >>"records/$version.log" 2>&1 || failed=1
  done
done
cat "$g"/{cpu.stat,memory.events} >records/finish
ip address add 11.77.0.1/32 dev lo
ip address add 11.77.0.2/32 dev lo
ip -4 -br addr >records/fixture
FORWARDMAX_TEST_PUBLIC_NETNS=1 ./fxp.test -test.v -test.timeout 45s -test.run '^TestProductionExitIPv4Routing$' >records/authorization.log 2>&1 || failed=1
export FORWARDX_TEST_GOST_BINARY=$D/gost FORWARDMAX_IPERF3=/usr/bin/iperf3 FORWARDMAX_BANDWIDTH_CAPTURE=$D/records/iperf.json
./final -test.v -test.timeout 145s -test.run '^Test(Monitoring(NetworkIperfCapture|NativeGOST120Rules|MixedGOST|TCPReadsAnEstablishedIPv4Listener)|ResilientPresence.*)$' >records/monitoring.log 2>&1 || failed=1
grep -hE '(FAIL|SKIP|PASS): Test' records/{authorization,monitoring}.log
if grep -q 'SKIP:' records/{authorization,monitoring}.log; then failed=1; fi
exit "$failed"
