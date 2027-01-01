"""Validate the forced quota challenge and account for logical messages."""
import csv
import hashlib
import json
from statistics import median
import sys
import tarfile

sys.dont_write_bytecode = True
import split_report as lab

lab.archive = lab.folder / "throttle.tgz"
lab.metadata = lab.folder / "throttle.meta.json"
if len(sys.argv) == 2:
    lab.fetch(sys.argv[1])
rows = lab.decode()
with tarfile.open(lab.archive) as t:
    manifest = t.extractfile('build.txt').read().decode()
    for path in ['queue.py','throttle.py']:
        assert hashlib.sha256((lab.Path(__file__).parent/path).read_bytes()).hexdigest() in manifest
    for v in lab.versions:
        for line in (lab.folder/(v+'.manifest')).read_text().splitlines():
            if line.endswith(('  queue','  plain')):
                name = v+('-trace' if line.endswith('queue') else '')
                assert f"{line.split()[0]}  {name}" in manifest.splitlines()
orders = ['ABC','BCA','CAB','ACB','CBA','BAC']
assert [(r['cycle'],r['version']) for r in rows] == [
    (i, lab.versions[ord(v)-65]+suffix) for i, order in enumerate(orders,1)
    for suffix in (['','-trace'] if i<=3 else ['']) for v in order]
table=[]
for r in rows:
    x=lab.inspect(r)
    workers=[r['workerWallCPU'],*r['extraWorkers']]
    assert len(workers)==3 and all(len(w)==2 and w[1]>0 for w in workers)
    x['workerSecs']=round(sum(w[1] for w in workers),4)
    x['fxpThrottlePeriods']=r['usage']['fxp']['nr_throttled']
    for k in ['entrySend','entryReturn','exitTarget','exitReturn','remaining']:
        x[k+'Loss']=None
    boundaries = ['beforeEntryQueue','betweenEntryExit','exitToEcho','echoToExit','betweenExitEntry','afterReturnQueue']
    for k in boundaries+['evictions','expirations','rejections','writesFailed']:
        x[k]=None
    if r['version'].endswith('-trace'):
        trace={k:v for p in r['queueTrace'] for k,v in p['stages'].items()}
        assert set(trace)=={'entrySend','entryReturn','exitTarget','exitReturn'}
        remaining=x['lost']-x['echoDrop']
        for name,s in trace.items():
            if name=='exitReturn':
                assert s['readTarget']==s['written']+s['sealError']+s['writeError']
            else:
                assert s['accepted']==s['dequeued']+s['evicted']+s['cleared']
                assert s['dequeued']==sum(s[k] for k in ('written','expired','expiredAfterWait','cancelled','sealError','writeError'))
            loss=sum(n for k,n in s.items() if k not in ('accepted','dequeued','written','readTarget'))
            x[name+'Loss']=loss
            remaining-=loss
        # Never subtract encrypted socket drops as if they were complete logical datagrams.
        x['remainingLoss']=remaining
        # This workload has no enqueue refusals. Accepted includes messages later evicted.
        x['evictions']=sum(s['evicted'] for s in trace.values())
        x['expirations']=sum(s['expired']+s['expiredAfterWait'] for s in trace.values())
        x['rejections']=sum(n for s in trace.values() for k,n in s.items() if k.startswith('reject'))
        x['writesFailed']=sum(s['writeError']+s['sealError'] for s in trace.values())
        assert not x['rejections']
        upstream,target,reverse,downstream=(trace[k] for k in ('entrySend','exitTarget','exitReturn','entryReturn'))
        assert upstream['written']==x['meterRx'] and downstream['written']==x['meterTx']
        gaps=[x['sent']-upstream['accepted'],
              upstream['written']-target['accepted'],
              target['written']-r['read']['n'],
              r['reply']['n']-reverse['readTarget'],
              reverse['written']-downstream['accepted'],
              downstream['written']-r['receive']['n']]
        assert min(gaps)>=0 and sum(gaps)==remaining+x['echoDrop']
        x.update(zip(boundaries,gaps))
    table.append(x)
with (lab.folder/'throttle.csv').open('w') as f:
    writer=csv.DictWriter(f,fieldnames=list(table[0]),lineterminator='\n')
    writer.writeheader()
    writer.writerows(table)
for suffix in ['','-trace']:
    for v in lab.versions:
        group=[r for r in table if r['version']==v+suffix]
        print(v+suffix,[r['lost'] for r in group],
              'p95/p99/cpu',[median(r[k] for r in group) for k in ('p95','p99','forwardTicks')],
              'throttled',[r['fxpThrottlePeriods'] for r in group],
              'lost/capture/echo/entry/exit/queue/residual',
              [sum(r[k] or 0 for r in group) for k in ('lost','captureDrops','echoDrop','entryDrop','exitDrop','entrySendLoss','exitTargetLoss','entryReturnLoss','remainingLoss')])
