#!/bin/bash
set -eu
export GOMAXPROCS=2
P=docs/project/evidence/quality-phase-05b
failed=0
for pair in 331-334 334-331 334-334; do
 unshare -Urn bash -ec 'ip link set lo up; exec python3 scripts/quality-phase-05b/pressure.py "$@"' _ "${pair%-*}" "${pair#*-}" > "$P/$pair.jsonl" 2>"$P/$pair.txt" || failed=1
done
exit "$failed"
