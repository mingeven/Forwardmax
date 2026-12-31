#!/bin/bash
set -euo pipefail
# Arguments are the path to a disposable pre-fix agent tree and the path to the current agent tree.
root=$(cd "$(dirname "$0")" && pwd)
mkdir -p "${D:?}"
for label in before after;do
 if [[ $label == before ]]; then src=$1; else src=$2; fi
 (cd "$src"
  cp "$root/load.go.txt" "$D/$label.go"
  if grep -q 'func collectMonitoringSample(states \[\]localRuleState, nextSocket' monitoring.go; then
    sed -i 's/collectMonitoringSample(states)/collectMonitoringSample(states, new(int))/' "$D/$label.go"
  fi
  printf '{"Replace":{"%s/quality_load_test.go":"%s/%s.go"}}\n' "$PWD" "$D" "$label" >"$D/$label.json"
  go test -overlay="$D/$label.json" -c -o "$D/$label.test" .)
done
