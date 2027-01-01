#!/bin/bash
# Run after profile.sh III IV VA. Separate networks for every pair, original strict client.
set -euo pipefail
P=$PWD/docs/project/evidence/quality-phase-05a
T=$PWD/scripts/quality-phase-03
root=${D:?}
export D=$root/compat QA_PRIMARY=1 ENGINES=fxp GOMAXPROCS=2 PROFILES=sparse
mkdir -p "$D" "$P/compat"
cp "$root/lab/agent.test" "$D"
cat >"$D/fxp" <<'SCRIPT'
#!/bin/bash
set -eu
case ${2##*/} in
  entry) exec "$D/../$ENTRY/${BUILD:-plain}" "$@";;
  exit) exec "$D/../$EXIT/${BUILD:-plain}" "$@";;
  *) exit 1;;
esac
SCRIPT
chmod 700 "$D/fxp"
failed=0
for pair in ${PAIRS:-III-VA VA-III IV-VA VA-IV VA-VA}; do
 export ENTRY=${pair%-*} EXIT=${pair#*-}
 id="${PREFIX:-}$pair"
 export QA_QUEUE_DIR="$root/tr-$id"
 mkdir "$QA_QUEUE_DIR"
 cat /sys/fs/cgroup/cpu.stat > "$P/compat/$id.stat"
 bash "$T/run-udp.sh" "$id" || failed=1
 gzip -nc "$D/$id/fxp-sparse.log" >"$P/compat/$id.log.gz"
 cat /sys/fs/cgroup/cpu.stat >> "$P/compat/$id.stat"
 if [[ ${BUILD:-plain} == queue ]]; then
   python3 "$PWD/scripts/quality-phase-05a/queue.py" read "$QA_QUEUE_DIR" > "$P/compat/$id.queue"
 fi
 python3 - "$D/$id/fxp-sparse.log" <<'PY' || failed=1
import json,sys
r,=[json.loads(line) for line in open(sys.argv[1]) if line.startswith('{"after"')]
print(r["meter"][0]["udp"])
assert r["meter"][0]["udp"]==dict(rx=2625000,tx=2625000,packetsIn=2100,packetsOut=2100)
PY
done
exit "$failed"
