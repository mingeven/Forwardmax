#!/bin/bash
# Build and run on an isolated Actions VM. Never modify the checkout's Agent files.
set -euo pipefail
: "${D:?absolute scratch directory required}"
if [[ "${1:-}" == build ]]; then
  A=fdf7ab3351386b960edd28f4f5045198466cbfb3
  B=52d50a5ee7dab0dd98e940a4c2da1409e5519ece
  git diff --exit-code "$B" HEAD -- agent
  mkdir -p "$D"
  {
    git rev-parse HEAD
    go version
    sha256sum scripts/quality-phase-03/{edges,idle,udp}.go.txt
    for v in A B; do
      printf '%s %s\n' "$v" "${!v}"
      mkdir -p "$D/src$v"
      git archive "${!v}" agent | tar -x -C "$D/src$v"
      for f in edges idle udp; do
        cp "scripts/quality-phase-03/$f.go.txt" "$D/src$v/agent/${f}_test.go"
      done
      (cd "$D/src$v/agent" && go test -mod=readonly -trimpath -c -o "$D/$v" .)
      (cd "$D" && sha256sum "$v")
    done
  } | tee "$D/manifest"
  exit
fi
test "${1:-}" = run
test "$(ip -o link show | wc -l)" = 1
ip link set lo up
test -z "$(ip -4 route list default)"
cd "$D"
g=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
mkdir records
cp manifest records/
cat "$g"/{cpu.max,memory.max,memory.swap.max,cpu.stat} >records/start
grep -qx "200000 100000" "$g/cpu.max"
grep -qx 1073741824 "$g/memory.max"
grep -qx 0 "$g/memory.swap.max"
ip -4 -br addr >records/fixture
export GOMAXPROCS=2
failed=0
for block in {01..12}; do
  i=0
  for v in A B B A; do
    i=$((i+1))
    log="records/$block-$i-$v.log"
    "./$v" -test.v -test.timeout 20s -test.run '^TestOutage3$' >"$log" 2>&1 || failed=1
    test "$(grep -c 'PASS: TestOutage3/' "$log")" = 8 || failed=1
    printf '%s %s\n' "$log" "$(tail -1 "$log")"
    { echo "$log"; cat "$g/cpu.stat"; } >>records/cpu
  done
done
cat "$g"/{cpu.stat,memory.events} >records/finish
exit "$failed"
