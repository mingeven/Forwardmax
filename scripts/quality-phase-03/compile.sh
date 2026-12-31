#!/bin/bash
set -euo pipefail
dir=$PWD/scripts/quality-phase-03
mkdir -p "${D:?}"
(cd forwardx-fxp && CGO_ENABLED=0 go build -trimpath -o "$D/fxp" .)
(cd agent
 for name in "$dir"/*.go.txt; do
  [[ ${name##*/} != runtime.go.txt ]] || continue
  cp "$name" "$D/$(basename "$name" .go.txt)_test.go"
 done
 python3 - <<'PY'
import json,os,pathlib
p=pathlib.Path(os.environ['D'])
(p/"agent.json").write_text(json.dumps({"Replace":{str(pathlib.Path.cwd()/f.name):str(f) for f in p.glob("*_test.go")}}))
PY
 go test -overlay "$D/agent.json" -c -o "$D/agent.test" .)
