"""Recheck the same raw observations. 331 has aggregate counters only."""
import csv,gzip,json
from pathlib import Path
p=Path('docs/project/evidence/quality-phase-05b')
rows=[]
for path in sorted((p/'compat').glob('*.log.gz')):
    raw=gzip.decompress(path.read_bytes())
    x,=[json.loads(l) for l in raw.splitlines() if l.startswith(b'{"after"')]
    m,=x['meter']
    valid=b'--- PASS: TestPath3' in raw and not x['captureDrops'] and not x['captureErr']
    valid &= all(s['n']==2100 and s['duplicate']==0 for s in x['stages'].values())
    valid &= m['rx']==m['tx']==2625000 and m['udpAssociations']==1 and m['failures']==0
    if path.name.split('-')[1]=='334':
        valid &= m.get('udp')==dict(rx=2625000,tx=2625000,packetsIn=2100,packetsOut=2100)
    rows.append([path.name.split('.')[0],valid,x['stages']['receive']['n'],m['rx'],m['tx'],'udp' in m,x['rttUs'][1],x['rttUs'][2],max(s[-1] for s in x['queues'].values()),raw.count(b'expired')])
with (p/'peers.csv').open('w') as f:
    w=csv.writer(f,lineterminator='\n')
    w.writerow('cycle-entry-exit,pass,received,rx,tx,protocolFields,p95us,p99us,socketDropsMax,expiryWarnings'.split(','))
    w.writerows(rows)
assert len(rows)==16 and all(r[1] for r in rows)
