#!/bin/bash
# From repo root. D is a new, absolute scratch directory. No host network changes.
set -euo pipefail
S=$PWD/scripts/quality-phase-05a
T=$PWD/scripts/quality-phase-03
P="$PWD/docs/project/evidence/quality-phase-05a"
export GOMAXPROCS=2 ENGINES=fxp QA_PRIMARY=1
root=${D:?}
if [[ ! -e $D/lab/agent.test ]]; then D="$root/lab" bash "$T/compile.sh"; fi
for v in "$@"; do
 dir="$root/$v"
 mkdir -p "$dir"
 case $v in
  III) ref=fdf7ab3351386b960edd28f4f5045198466cbfb3;;
  IV) ref=52d50a5ee7dab0dd98e940a4c2da1409e5519ece;;
  VA) ref=HEAD;;
  *) exit 1;;
 esac
 git archive "$ref" forwardx-fxp |tar xf - -C "$dir"
 src="$dir/forwardx-fxp"
 (cd "$src"; CGO_ENABLED=0 go build -trimpath -o "$dir/plain" .)
 python3 "$S/queue.py" build "$src" "$dir/ov"
 (cd "$src"; CGO_ENABLED=0 go build -trimpath -overlay "$dir/ov/overlay.json" -o "$dir/queue" .)
 cp "$S/profile.go.txt" "$src/qa_profile.go"
 (cd "$src"; CGO_ENABLED=0 go build -trimpath -o "$dir/prof" .)
 (cd "$dir"; git -C "$S" rev-parse "$ref"; go version; sha256sum prof plain queue) > "$P/$v.manifest"
done
export D=$root/profiler
if [[ ! -e $D/agent.test ]]; then
 bash "$T/compile.sh"
 sed -i 's/12, 300/12, 900/;s/total += 500/total += 1500/;s/tick >= 100 \&\& tick < 200/tick%300 >= 100 \&\& tick%300 < 200/' "$D/udp_test.go"
 (cd agent;go test -overlay "$D/agent.json" -c -o "$D/agent.test" .)
fi
for v in "$@"; do
 export QA_PROFILE_DIR=$P/profile/$v
 mkdir -p "$QA_PROFILE_DIR"
 cp "$root/$v/prof" "$D/fxp"
 PROFILES=burst bash "$T/run-udp.sh" "$v" || echo "retain $v failure"
 gzip -nc "$D/$v/fxp-burst.log" >"$QA_PROFILE_DIR/run.log.gz"
 for name in cpu alloc; do
  flags=()
  if [[ $name == alloc ]]; then flags=(-alloc_space); fi
  go tool pprof -top -nodecount=60 "${flags[@]}" "$QA_PROFILE_DIR/"*."$name" >"$QA_PROFILE_DIR/$name.txt"
 done
done
