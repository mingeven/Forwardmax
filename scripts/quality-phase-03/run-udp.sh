#!/bin/bash
# Discard the namespace after every case, including failures.
set -eu
out="${D:?}/${1:-udp}"
mkdir -p "$out"
for profile in ${PROFILES:-sparse steady upload burst hold-default hold-large}; do
 for engine in ${ENGINES:-direct guard gost fxp}; do
  file="$out/$engine-$profile"
  status=0
  QA_ENGINE=$engine QA_PROFILE=$profile unshare -Urn bash -ec '
    ip link set lo up
    group=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
    cat "$group"/{cpu.max,memory.max,memory.swap.max}
    exec "$D/agent.test" -test.v -test.timeout 15s -test.run "^TestPath3$"
  ' >"$file.log" 2>&1 || status=$?
  echo "$engine $profile $status" | tee -a "$out/status"
 done
done
! grep -vq ' 0$' "$out/status"
