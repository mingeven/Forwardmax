#!/bin/bash
# D is a fresh scratch directory containing verified assets in old/.
set -eu
P=docs/project/evidence/quality-phase-05b
root=${D:?}
mkdir -p "$D/331" "$D/334"
echo "5b3129164ff594a18f7c3f5e9f80beecb5fed3dd19954544c47207b2fecbf848  $D/old/SHA256SUMS" | sha256sum -c -
(cd "$D/old"; grep '  forwardx-fxp-linux-amd64$' SHA256SUMS |sha256sum -c -)
install -m 700 "$D/old/forwardx-fxp-linux-amd64" "$D/331/plain"
(cd forwardx-fxp; CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags '-s -w' -o "$D/334/plain" .)
D="$root/lab" bash scripts/quality-phase-03/compile.sh
(cd "$D"; sha256sum 331/plain 334/plain lab/agent.test) > "$P/peers.txt"
sed 's,docs/project/evidence/quality-phase-05a,docs/project/evidence/quality-phase-05b,' scripts/quality-phase-05a/compat.sh > "$D/peer-lab"
sed -i "/^ python3 - /,/^PY$/d" "$D/peer-lab"  # 331 exports aggregate bytes only, verify both schemas offline
failed=0
for i in 1 2 3 4; do
 pairs='331-334 334-331 334-334 331-331'
 if (( i%2==0 )); then pairs='331-331 334-334 334-331 331-334';fi
 PREFIX="$i-" PAIRS="$pairs" bash "$D/peer-lab" || failed=1
done
python3 scripts/quality-phase-05b/peers.py
exit "$failed"
