import collections, json, statistics, sys
rows = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
by_stage = collections.defaultdict(list)
for row in rows:
    by_stage[row['stage']].append(row)
report = {}
for name in ('image', 'cgroup', 'result', 'netem-classification'):
    report[name] = by_stage[name][-1] if by_stage[name] else None
if by_stage['independent-counters']:
    rules = by_stage['independent-counters'][-1]['rules']
    groups = collections.defaultdict(list)
    for rule in rules:
        groups[rule['source']].append(rule)
    report['accounting'] = {
        name: {'rules':len(group), 'entry_ids':sorted({row['entry'] for row in group}),
               'exit_ids':sorted({row['exit'] for row in group}),
               'max_upload_counter_error_pct':max(abs(row['measured'][0]-row['expected'][0])/row['expected'][0]*100 for row in group),
               'max_download_counter_error_bytes':max(abs(row['measured'][1]-row['expected'][1]) for row in group)}
        for name, group in groups.items()
    }
if by_stage['accounting-readiness']:
    readiness = by_stage['accounting-readiness']
    report['accounting_readiness_last_sample'] = readiness[-1]
samples = by_stage['soak-sample']
if samples:
    first = samples[0]['resources']
    last = samples[-1]['resources']
    elapsed = samples[-1]['elapsed'] - samples[0]['elapsed']
    if elapsed > 0:
        cpu_first, cpu_last = (int(dict(line.split() for line in item['cpu'].splitlines())['usage_usec']) for item in (first,last))
        control = collections.defaultdict(lambda: {'rx':0,'tx':0,'ifindex_changes':0})
        for before, after in zip(samples,samples[1:]):
            previous = before['resources']['control']
            for node, counters in after['resources']['control'].items():
                series = control[node]
                same = previous[node]['ifindex'] == counters['ifindex']
                series['ifindex_changes'] += not same
                for field in ('rx','tx'):
                    series[field] += max(0, counters[field] - previous[node][field]) if same else counters[field]
        report['resources'] = {
            'sampled_seconds':elapsed, 'samples':len(samples), 'cpu_seconds':(cpu_last-cpu_first)/1_000_000,
            'cgroup_memory_max_sample_bytes':max(row['resources']['memory'] for row in samples),
            'cgroup_memory_peak_bytes':max(row['resources']['peakMemory'] or 0 for row in samples),
            'combined_max_sampled_rss_kib':max(sum(p['rssKiB'] for container in row['resources']['processes'].values() for p in container) for row in samples),
            'storage_first_bytes':first['sqlite'], 'storage_last_bytes':last['sqlite'],
            'control_link_bytes':dict(control),
        }
if by_stage['soak-complete']:
    soak = by_stage['soak-complete'][-1]
    report['soak'] = {'seconds':soak['elapsed'], 'minimum_flow_mbps':min(soak['mbps']), 'maximum_flow_mbps':max(soak['mbps']),
        'median_flow_mbps':statistics.median(soak['mbps']), 'interrupted_tcp':soak['interruptedTCP'],
        'burst_event':soak['burst'], 'exit_side_burst':by_stage['burst-end'][-1]['peakMbps']}
for name in ('panel-restart','control-disconnected','manual-route-change'):
    if by_stage[name]:
        report[name] = {'event_count':len(by_stage[name]), 'recorded_at':by_stage[name][-1]['at']}
print(json.dumps(report, indent=2, ensure_ascii=False))
