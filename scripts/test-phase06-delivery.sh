#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd -- "$work"
printf '%s\n' fixture > forwardmax-source-2.3.314.tar.gz
printf '{"channel":"stable","panel_version":"2.3.314","source_sha":"%040d","image":"ghcr.io/mingeven/forwardmax@sha256:%064d"}\n' 1 2 > forwardmax-release.json
index_release() {
  sha256sum forwardmax-release.json forwardmax-source-2.3.314.tar.gz > SHA256SUMS
  sha256sum SHA256SUMS | cut -d ' ' -f 1
}
pin=$(index_release)
delivery() { bash "$root/scripts/forwardmax-delivery.sh" check "$work" "$@"; }
must_fail() {
  if "$@" >/dev/null 2>&1; then printf 'Unexpected success: %s\n' "$1" >&2; exit 1; fi
}
delivery "$pin"
must_fail delivery "$(printf '%064d' 0)"
printf '%s\n' changed >> forwardmax-source-2.3.314.tar.gz
must_fail delivery "$pin"
sed -i 's/"stable"/"test"/' forwardmax-release.json
must_fail delivery "$(index_release)"
: > acceptance.jsonl
printf 'sha256:%064d\n%040d\n2.3.315\n' 1 2 > image-identity.txt
printf '%064d  image.tar\n' 3 > image.sha256
printf '%040d\n' 4 > fixture-source.txt
printf '%s\n' 1 > workload-exit.txt
python3 "$root/scripts/qualify-forwardmax-report.py" .
jq -e '.qualificationPassed == false and .phases.soak.passed == false and .phases["low-load"].passed == false' report.json
# Unit-test report accounting with an in-memory fixture only.
PYTHONDONTWRITEBYTECODE=1 python3 - "$root" <<'PY'
import importlib.util, sys
from collections import defaultdict
from pathlib import Path
path = Path(sys.argv[1]) / 'scripts/qualify-forwardmax-report.py'
spec = importlib.util.spec_from_file_location('qualification', path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def sample(elapsed, fds, pid=1):
    return {'elapsed': elapsed, 'streams': [{'alive': True, 'interrupted': 0}], 'resources': {
        'processes': {f'fixture-entry{i}': [{'name': 'forwardx-agent', 'pid': pid, 'startTick': 1,
            'cpuSeconds': elapsed * 0.02, 'rssKiB': 24576, 'openFDs': fds}] for i in (1, 2)},
        'monitoring': {f'entry{i}': {'sampledAt': elapsed*1000, 'monitorBodyBytes': elapsed*500,
            'pid': 1, 'startedAt': 0} for i in (1, 2)},
        'control': {f'entry{i}': {'ifindex': 1, 'rx': elapsed*1000, 'tx': elapsed*1000} for i in (1, 2)},
        'memoryEvents': 'oom_kill 0', 'peakMemory': 1000000, 'sqlite': {'db': elapsed * 200},
    }}

rows = defaultdict(list, {
    'low-load-sample': [sample(0, 10), sample(60, 12)],
    'low-load-complete': [{'elapsed': 60, 'interruptedTCP': 0}],
    'low-load-exit-execution': [{'assignment': {'admittedOnBackup': 2, 'admittedOnPrimary': 0}}] * 2,
})
phase = m.summarize_phase(rows, 'low-load', 60, 1, 2)
assert phase['passed'] and phase['cpuTargetMet']
assert phase['processes']['entry1/Agent']['fdPeak'] == 12
assert phase['communication']['entry1']['monitorBodyKbps'] == 4
rows['low-load-sample'][1] = sample(60, None, pid=2)
assert not m.summarize_phase(rows, 'low-load', 60, 1, 2)['passed']
PY
