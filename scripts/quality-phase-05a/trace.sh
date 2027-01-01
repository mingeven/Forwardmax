#!/bin/bash
# Diagnostic only. Two-CPU affinity is intentionally distinct from the CI quota.
# With profile.sh's lab/<agent.test> and plain/queue binaries, D absolute.
set -euo pipefail
S=$PWD/scripts/quality-phase-05a
T=$PWD/scripts/quality-phase-03
P=$PWD/docs/project/evidence/quality-phase-05a/trace
mkdir -p "$P"
root=${D:?}
export GOMAXPROCS=2 QA_PRIMARY=1 ENGINES=fxp PROFILES=burst D="$root/lab"
cpus=$(python3 -c 'import os;print(",".join(map(str,sorted(os.sched_getaffinity(0))[:2])))')
{
 taskset -pc "$cpus" $$
 cat /sys/fs/cgroup/{cpu.max,memory.max,memory.swap.max}
 sha256sum "$D/agent.test"
 cat /proc/sys/net/core/{rmem_default,wmem_default}
} > "$P/machine"
orders=("III IV VA" "VA IV III" "IV VA III" "III VA IV")
failed=0
for i in 1 2 3 4; do
 kind=queue
 if (( i == 2 || i == 3 )); then kind=plain; fi
 for v in ${orders[i-1]}; do
  id="$i-$v-$kind"
  cp "$root/$v/$kind" "$D/fxp"
  export QA_QUEUE_DIR="$root/trace-$id"
  mkdir "$QA_QUEUE_DIR"
  cat /sys/fs/cgroup/cpu.stat > "$P/$id.cpu"
  python3 scripts/quality-phase-04/contend.py > "$P/$id.worker" &
  worker=$!
  bash "$T/run-udp.sh" "$id" || failed=1
  kill -TERM "$worker"
  wait "$worker"
  cat /sys/fs/cgroup/cpu.stat >> "$P/$id.cpu"
  gzip -nc "$D/$id/fxp-burst.log" >"$P/$id.log.gz"
  if [[ $kind == queue ]]; then
   python3 "$S/queue.py" read "$QA_QUEUE_DIR" > "$P/$id.queue"
  fi
 done
done
exit "$failed"
