#!/bin/bash
set -euo pipefail
export GOMAXPROCS=2
dir="$PWD/docs/project/evidence/quality-phase-05a/profile/${1:?}"
printf '{"Replace":{"%s/forwardx-fxp/socket_va_test.go":"%s/scripts/quality-phase-05a/socket.go.txt"}}' "$PWD" "$PWD" > "$D/socket.json"
(cd forwardx-fxp; go test -c -overlay "$D/socket.json" -o "$D/socket.test")
unshare -Urn bash -ec '
 ip link set lo up
 "$D/socket.test" -test.run "^$" -test.bench BenchmarkSocketVA -test.benchtime 50000x -test.count=5 >"$1/socket.txt"
 for mode in plain message pktinfo addrport production; do
   strace -f -qq -c -e trace=recvfrom,sendto,recvmsg,sendmsg -o "$1/sys-$mode.txt" "$D/socket.test" -test.run "^$" -test.bench "BenchmarkSocketVA/^$mode$" -test.benchtime 1000x >/dev/null
 done
' _ "$dir"
