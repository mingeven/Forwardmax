#!/bin/bash
# Repeat same-binary syscall controls with a single pinned OS CPU.
set -euo pipefail
export GOMAXPROCS=1
P=$PWD/docs/project/evidence/quality-phase-05a
export core=$(python3 -c 'import os;print(min(os.sched_getaffinity(0)))')
unshare -Urn bash -ec '
 ip link set lo up
 echo cpu="$core"
 sha256sum "$D/socket.test"
 for i in {1..8}; do
  order=(plain message pktinfo addrport production)
  if (( i%2==0 )); then order=(production addrport pktinfo message plain); fi
  for mode in "${order[@]}"; do
    taskset -c "$core" "$D/socket.test" -test.run "^$" -test.bench "BenchmarkSocketVA/^$mode$" -test.benchtime 100000x
  done
 done
' >"$P/profile/paired.log"
