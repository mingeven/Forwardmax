#!/bin/bash
# Only on the disposable runner. Three binaries, one VM, alternating order.
set -eu
g=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
grep -qx "200000 100000" "$g/cpu.max"
grep -qx 1073741824 "$g/memory.max"
grep -qx 0 "$g/memory.swap.max"
failed=0
export ENGINES=fxp PROFILES=burst QA_PRIMARY=1 GOMAXPROCS=2
orders=("before after final" "after final before" "final before after" "before final after" "final after before" "after before final")
for i in {1..6}; do
  order=${orders[i-1]}
  for version in $order; do
    out=$version-$i
    cp "$D/fxp-$version" "$D/fxp"
    mkdir "$D/$out"
    cat "$g/cpu.stat" > "$D/$out/start"
    # Inject CPU pressure in alternate rounds only. Leave the original
    # sent packet count, application limits, assertion and draining time intact.
    worker=""
    if [[ ${QA_ALTERNATE_CPU:-0} == 1 ]] && (( i % 2 == 0 )); then
      python3 scripts/quality-phase-04/contend.py > "$D/$out/worker" &
      worker=$!
    fi
    bash scripts/quality-phase-03/run-udp.sh "$out" || failed=1
    if [[ -n $worker ]]; then kill -TERM "$worker"; wait "$worker"; fi
    cat "$g/cpu.stat" > "$D/$out/end"
    cat "$g/memory.events" > "$D/$out/memory"
  done
done
exit "$failed"
