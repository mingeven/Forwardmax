import json, sys
from collections import defaultdict

def grouped(sample):
    groups = defaultdict(dict)
    for container, processes in sample['resources']['processes'].items():
        node = container.rsplit('-', 1)[-1]
        for p in processes:
            for role, kind in [('agent','forwardx-agent'),('fxp','forwardx-fxp'),('gost','forwardx-runtim'),('panel','node')]:
                if p['name'].startswith(kind) and (role != 'panel' or node == 'panel'):
                    groups[node + '/' + role][(p['pid'], p['startTick'])] = p['cpuSeconds']
    return groups

for file in sys.argv[1:]:
    with open(file) as f:
        rows = list(map(json.loads, f))
    samples = [r for r in rows if r['stage'] == 'profile-sample']
    image = next(r for r in rows if r['stage'] == 'image')
    terminal = next(r for r in rows if r['stage'] == 'profile-only')
    first, last = grouped(samples[0]), grouped(samples[-1])
    elapsed = samples[-1]['elapsed'] - samples[0]['elapsed']
    assert elapsed >= 160 and terminal['connections'] == 26
    cpu = {}
    for key, before in first.items():
        after = last[key]
        assert before.keys() == after.keys(), (key, before, after)
        cpu[key] = round(sum(v-before[p] for p,v in after.items())*100/elapsed, 3)
    print(json.dumps({'source':image['source'],'imageId':image['imageId'],
          'scope':'160 second resource profile only', 'seconds':elapsed, 'cpuPercentOfOneCore':cpu}))
