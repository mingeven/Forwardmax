"""Forced overload only. Keep split.py's exact load, scopes, monitors and verdict."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile

import split

HERE = split.HERE = Path(__file__).resolve()
ROOT = split.ROOT
worker = HERE.parents[1]/'quality-phase-04/contend.py'


def participant(kind, version, profile):
    extra = []
    try:
        if kind == 'fxp':
            os.environ["QA_QUEUE_DIR"] = str(Path.cwd())
            # Two additional workers plus the original contend worker, same FXP scope.
            for i in range(2):
                with open(f"extra{i}", "w") as out:
                    extra.append(subprocess.Popen([sys.executable, worker], stdout=out))
        split.child(kind, version, profile)
    finally:
        split.finish(extra)


def main():
    orders = [('III', 'IV', 'VA'), ('IV', 'VA', 'III'), ('VA', 'III', 'IV'),
              ('III', 'VA', 'IV'), ('VA', 'IV', 'III'), ('IV', 'III', 'VA')]
    failed = 0
    with open(ROOT / 'split.jsonl', 'w') as out:
        for i, order in enumerate(orders, 1):
            for suffix in (['', '-trace'] if i <= 3 else ['']):
                for v in order:
                    with tempfile.TemporaryDirectory(dir=ROOT) as d:
                        os.chdir(d)
                        try:
                            r = split.run(v+suffix, 'contend', i)
                            r['extraWorkers'] = [list(map(float, Path(f"extra{j}").read_text().split())) for j in range(2)]
                            if suffix:
                                data = subprocess.check_output([sys.executable, HERE.with_name('queue.py'), 'read', d])
                                r['queueTrace'] = list(map(json.loads, data.splitlines()))
                        finally:
                            os.chdir(ROOT)
                    if r['usage']['fxp']['nr_throttled'] == 0:
                        r['errors'].append('noThrottle')
                    print(json.dumps(r, separators=(',', ':')), file=out, flush=True)
                    print(i, v+suffix, r['receive']['n'], r['usage']['fxp']['nr_throttled'], r['errors'], flush=True)
                    failed += bool(r['errors'])
    return int(failed > 0)


if __name__ == '__main__':
    if socket.if_nameindex() != [(1, 'lo')]:
        raise RuntimeError('requires a disposable private network namespace with only lo')
    if len(sys.argv) == 2:
        sys.exit(main())
    participant(*sys.argv[2:])
