"""python3 scripts/quality-phase-05a/split_report.py [ACTIONS_JOB_ID] from repo root."""
import base64
import csv
import hashlib
import json
from pathlib import Path
from statistics import median
import subprocess
import sys
import tarfile

folder = Path('docs/project/evidence/quality-phase-05a')
archive, metadata = folder / 'split.tgz', folder / 'split.meta.json'
revisions = ['fdf7ab3351386b960edd28f4f5045198466cbfb3', '52d50a5ee7dab0dd98e940a4c2da1409e5519ece']
stages = 'submit entryWire targetWire read reply returnWire clientWire receive'.split()
versions = ['III', 'IV', 'VA']
profiles = ['steady', 'burst', 'contend', 'pause']


def api(path):
    return json.loads(subprocess.check_output(['gh', 'api', 'repos/mingeven/Forwardmax/' + path]))


def fetch(job_id):
    job = api('actions/jobs/' + job_id)
    notes = api(f'check-runs/{job_id}/annotations?per_page=100')
    digest, = [x['message'] for x in notes if x['title'] == 'digest']
    pieces = {int(x['title'].split('.')[1]): x['message'] for x in notes
              if (x['title'] or '').startswith('piece.')}
    raw = base64.b64decode(''.join(pieces[i + 1] for i in range(len(pieces))), validate=True)
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError('split archive hash mismatch')
    info = {k: job[k] for k in ['id', 'run_id', 'head_sha', 'html_url', 'conclusion', 'started_at', 'completed_at']}
    folder.mkdir(parents=True, exist_ok=True)
    metadata.write_text(json.dumps(dict(info, sha256=digest), indent=2) + '\n')
    archive.write_bytes(raw)


def decode():
    meta = json.loads(metadata.read_text())
    if hashlib.sha256(archive.read_bytes()).hexdigest() != meta['sha256']:
        raise ValueError('archive checksum mismatch')
    with tarfile.open(archive) as t:
        manifest = t.extractfile('build.txt').read().decode()
        print(manifest)
        for v, rev in zip(versions, revisions + [meta['head_sha']]):
            local = (folder / f'{v}.manifest').read_text().splitlines()
            plain, = [line.split()[0] for line in local if line.endswith('  plain')]
            if local[0] != rev:
                # A later workflow-only commit must still use the identical module tree.
                trees = [subprocess.check_output(['git','rev-parse',x+':forwardx-fxp']) for x in (local[0],rev)]
                if trees[0] != trees[1]:
                    raise ValueError('module revision mismatch')
            if f'{plain}  {v}' not in manifest.splitlines():
                raise ValueError('profile and CI binary mismatch')
            if f'{v} {rev}' not in manifest.splitlines():
                raise ValueError('revision mismatch')
        for part in ('quality-phase-05a/split.py', 'quality-phase-05a/split.go.txt', 'quality-phase-04/contend.py'):
            if hashlib.sha256(Path('scripts', part).read_bytes()).hexdigest() not in manifest:
                raise ValueError('fixture mismatch')
        return [json.loads(line) for line in t.extractfile('split.jsonl')]


def inspect(row):
    n = row['expected']
    if n != (25200 if row['profile'] == 'steady' else 31200):
        raise ValueError('wrong workload')
    for role in ['source', 'echo', 'observer', 'fxp']:
        expected = [200000, 100000, 1 << 30, 0] if role == 'fxp' else [100000, 100000, 1 << 28, 0]
        if row['groups'][role][1:] != expected:
            raise ValueError('quota mismatch')
    # Preserve the first missing boundary per datagram. Capture drops invalidate wire attribution.
    gone = set()
    disjoint = {}
    for stage in stages:
        data = row[stage]
        missed = {i for a, b in data['missing'] or [] for i in range(a, b + 1)}
        if len(missed) + data['n'] - data['duplicate'] != n or any(i < 0 or i >= n for i in missed):
            raise ValueError('invalid sequence ranges')
        disjoint[stage] = len(missed - gone)
        if not row['captureDrops'] and gone - missed:
            raise ValueError('sequence reappeared after a gap')
        gone = missed
    u = row['usage']
    q = row['queues']
    meter = row['meter']['udp']
    # Preserve the strict CI verdict even when a smaller reply count correctly
    # accounts for drops at the destination process.
    samples = row['monitor'] + [row['meter']]
    prior = (0, 0)
    valid = True
    for sample in samples:
        m = sample['udp']
        current = m['packetsIn'], m['packetsOut']
        valid &= (m['rx'], m['tx']) == (1250*current[0], 1250*current[1])
        valid &= all(a <= b for a, b in zip(prior, current))
        prior = current
    per = n // 12
    at_peak = sum(700 <= seq % per < 1900 for seq in gone) if per == 2600 else 0
    return dict(profile=row['profile'], version=row['version'], cycle=row['cycle'], expected=n,
                sent=row['submit']['n'], lost=len(gone), captureDrops=row['captureDrops'],
                flags='|'.join(row['errors']), **(disjoint if not row['captureDrops'] else dict.fromkeys(stages)),
                entryDrop=q['21000'][2], exitDrop=q['22000'][2], echoDrop=q['31000'][2],
                otherDrop=sum(v[2] for k, v in q.items() if k not in ('21000', '22000', '31000')),
                echoQueueRxMax=q['31000'][1], entryQueueRxMax=q['21000'][1], exitQueueRxMax=q['22000'][1],
                lostAtPeak=at_peak, lostOffPeak=len(gone)-at_peak,
                matchedEchoDrop=not row['captureDrops'] and disjoint['read']==len(gone)==q['31000'][2],
                snapshots=len(samples), associationsMin=min(m['udpAssociations'] for m in samples),
                associationsMax=max(m['udpAssociations'] for m in samples),
                failuresMax=max(m['failures'] for m in samples),
                meterMonotonicAndScaled=valid,
                meterMatchesPath=(meter['packetsIn']==row['targetWire']['n']
                                  and meter['packetsOut']==row['clientWire']['n']) if not row['captureDrops'] else None,
                rxBytes=meter['rx'], txBytes=meter['tx'],
                meterRx=meter['packetsIn'], meterTx=meter['packetsOut'],
                p95=row['rttUs'][1], p99=row['rttUs'][2], lag99=row['startLagUs'][2],
                submitMbps=round(row['submit']['n']*10000/row['lastSendUs'], 4),
                rssPeakSum=sum(row['rssPeak'].values()),
                cfsPeriodsThrottled=sum(u[k]['nr_throttled'] for k in row['groups']),
                oomEvents=sum(u[k]['oom'] + u[k]['oom_kill'] for k in row['groups']),
                lastSendUs=row['lastSendUs'], forwardTicks=sum(u[p]['utime'] + u[p]['stime'] for p in ['entry', 'exit']),
                **{r + 'CPUus': u[r]['usage_usec'] for r in row['groups']},
                **{r + 'ThrottledUs': u[r]['throttled_usec'] for r in row['groups']})


if __name__ == '__main__':
    if len(sys.argv) == 2:
        fetch(sys.argv[1])
    rows = [inspect(r) for r in decode()]
    orders = ['ABC', 'BCA', 'CAB', 'ACB', 'CBA', 'BAC']
    expected = [(p, versions[ord(v)-65], i) for i, order in enumerate(orders, 1)
                for p in (profiles if i <= 3 else profiles[1:3]) for v in order]
    if [(r['profile'], r['version'], r['cycle']) for r in rows] != expected:
        raise ValueError('incomplete or out-of-order rotation')
    with (folder / 'split.csv').open('w', newline='') as out:
        table = csv.DictWriter(out, fieldnames=rows[0].keys(), lineterminator='\n')
        table.writeheader()
        table.writerows(rows)
    print('isolated echo boundary match', sum(r['matchedEchoDrop'] for r in rows),
          'scaled monotonic counters', sum(r['meterMonotonicAndScaled'] for r in rows),
          'meter agrees with wire', sum(bool(r['meterMatchesPath']) for r in rows))
    for p in profiles:
        for v in versions:
            group = [x for x in rows if x['version'] == v and x['profile'] == p]
            print(p, v, [x['lost'] for x in group],
                  [median(x[k] for x in group) for k in ['p95', 'p99', 'forwardTicks', 'fxpThrottledUs']])
    print(len(rows), 'windows, strict failures', sum(bool(r['flags']) for r in rows))
