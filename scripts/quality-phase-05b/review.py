"""Reduce without relaxing any workload verdict. Run at the repository root."""
import csv
import gzip
import hashlib
import json
import runpy
from collections import Counter, defaultdict
from pathlib import Path

root = Path('docs/project/evidence/quality-phase-05b')
trace = runpy.run_path('scripts/quality-phase-05a/queue.py')
events, stages = trace['EVENTS'], trace['STAGES']
for variant in ('split','matched','active'):
    records=list(csv.DictReader((root / f'{variant}.csv').open()))
    print(variant, 'strictPass',sum(not r['flags'] for r in records), 'of',len(records))
    for version in ('III','IV','VA'):
        rows=[r for r in records if r['version']==version and r['profile']=='contend']
        print(version,'contention', {k:sum(int(x[k]) for x in rows) for k in
              'lost submit entryWire targetWire read reply returnWire clientWire receive echoDrop otherDrop entryDrop exitDrop'.split()})
        for r in rows:
            if r['meterMatchesPath']!='True' or r['meterMonotonicAndScaled']!='True':
                print('meter discrepancy',r['cycle'],[(k,r[k]) for k in ('sent','lost','meterRx','meterTx','meterMonotonicAndScaled','meterMatchesPath')])
for label in ('final600','diag'):
    path=root / f'{label}.jsonl.gz'
    assert hashlib.sha256(path.read_bytes()).hexdigest()==json.loads((root/f'{label}.meta.json').read_text())['jsonl.gz']
    logs=list(map(json.loads,gzip.open(path)))
    def item(stage):
        result,=[x for x in logs if x['stage']==stage]
        return result
    flows=item('flow-results')['flows']
    print(label,json.loads((root/(label+'.meta.json')).read_text())['conclusion'], 'unsent',item('flow-results')['throttle'])
    for udp in (False, True):
        rows=[r for r in flows if r['udp']==udp]
        print('udp' if udp else 'tcp',len(rows),{k:sum(f[k] for f in rows) for k in ['tx','rx','missing','errors','dup','invalid','breaks']},
              'worst RTT us', [max(f['rttUs'][i] for f in rows) for i in range(3)])
        for f in rows:
            n,replies=f["exitReceived"]//1250,f["exitSent"]//1250
            if f['missing']: print(f['index'],f['source'],'pre/echo/post',f['tx']-n,n-replies,replies-f['rx'])
    samples=defaultdict(list)
    for x in logs:
        if x['stage']!='window-sample':continue
        for name,rows in x['res']['processes'].items():
            for r in rows:
                if r.get('go'):
                    samples[name.split('-')[-1],r['name'],r['pid']].append(r['go'])
    for (where,name,pid),values in sorted(samples.items()):
        print(where,name,pid,'N',len(values),'GC delta',values[-1][5]-values[0][5],
              'pause ms',round((values[-1][6]-values[0][6])/1e6,2),
              'goroutines min/max/end',min(v[4] for v in values),max(v[4] for v in values),values[-1][4])
    if label=='diag':
        count=Counter()
        for proc in item('diagnostic-queues')['counts']:
            v=proc['vector']
            assert len(v)==len(events)*len(stages)
            for i,n in enumerate(v):
                if n: count[stages[i//len(events)],events[i%len(events)]]+=n
        print('diagnostic counters including warmups',dict(count))
