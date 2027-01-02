"""Validate CI archives and partition missing sequences using Phase A's unmodified reducer."""
import subprocess, sys, csv, hashlib, json, tarfile
from pathlib import Path
from statistics import median
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'quality-phase-05a'))
import split_report as va

root = va.folder.with_name('quality-phase-05b')
for label in sys.argv[1:] or ['split','matched','active']:
    path = root / (label+'.tgz')
    assert hashlib.sha256(path.read_bytes()).hexdigest() == json.loads((root/(label+'.meta.json')).read_text())['tgz']
    with tarfile.open(path) as archive:
        build = archive.extractfile('build.txt').read().decode()
        for v,rev in zip(va.versions,va.revisions+["e456f8e57a77d59e46ce7d4450fcb7544bddd8c9"]):
            lines = (va.folder/(v+'.manifest')).read_text().splitlines()
            plain, = [s.split()[0] for s in lines if s.endswith('  plain')]
            assert f"{plain}  {v}" in build.splitlines() and f"{v} {rev}" in build.splitlines()
            subprocess.run(["git","diff","--quiet",lines[0],rev,"--","forwardx-fxp"],check=True)
        rows = []
        for line in archive.extractfile('split.jsonl'):
            r = json.loads(line)
            x = va.inspect(r)
            x.update({k:r[k] for k in ['peak100us','peak1ms','readP99us','readMaxUs','rcvbuf']})
            if label in ('matched','active'):
                assert x['rcvbuf']==212992
            rows.append(x)
    with (root/(label+'.csv')).open('w') as out:
        w=csv.DictWriter(out,fieldnames=list(rows[0]),lineterminator="\n")
        w.writeheader()
        w.writerows(rows)
    print(label,'version case sent missing echoDrops captureDrops unaccounted meterMismatch OOM | median p95 p99 peak100us peak1ms readP99us fxpCPUus')
    for case in va.profiles:
        for v,rev in zip(va.versions,va.revisions+["e456f8e57a77d59e46ce7d4450fcb7544bddd8c9"]):
            group=[r for r in rows if r['version']==v and r['profile']==case]
            assert len({r['cycle'] for r in group}) == len(group) == (3 if case in ('steady','pause') else 6)
            print(v,case,*(sum(r[k] for r in group) for k in ['sent','lost','echoDrop','captureDrops']),
                  sum(not r['matchedEchoDrop'] for r in group),
                  sum(not (r['meterMatchesPath'] and r['meterMonotonicAndScaled']) for r in group),
                  sum(r['oomEvents'] for r in group),'|',
                  *(median(r[k] for r in group) for k in ['p95','p99','peak100us','peak1ms','readP99us','fxpCPUus']))
