#!/bin/bash
# Only on the disposable runner. Two binaries, one VM, alternating order.
set -eu
g=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
grep -qx "200000 100000" "$g/cpu.max"
grep -qx 1073741824 "$g/memory.max"
grep -qx 0 "$g/memory.swap.max"
failed=0
export ENGINES=fxp PROFILES=burst QA_PRIMARY=1 GOMAXPROCS=2
for i in 1 2 3 4; do
  order="before after"
  if (( i%2==0 )); then order="after before"; fi
  for version in $order; do
    out=$version-$i
    cp "$D/fxp-$version" "$D/fxp"
    mkdir "$D/$out"
    cat "$g/cpu.stat" > "$D/$out/start"
    bash scripts/quality-phase-03/run-udp.sh "$out" || failed=1
    cat "$g/cpu.stat" > "$D/$out/end"
    cat "$g/memory.events" > "$D/$out/memory"
  done
done
exit "$failed"
