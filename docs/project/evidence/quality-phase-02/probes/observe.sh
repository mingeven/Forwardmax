#!/bin/bash
set -eu
for side in before after; do
 src="$R/agent"; if test "$side" = before; then src="$D/agent";fi
 (cd "$src"; printf '{"Replace":{"%s/observe_test.go":"%s/docs/project/evidence/quality-phase-02/probes/observe.go.txt","%s/quality_load_test.go":"%s/%s.go"}}\n' "$PWD" "$R" "$PWD" "$D" "$side" >"$D/$side-obs.json"
 go test -overlay="$D/$side-obs.json" -c -o "$D/$side-obs.test" .)
done
