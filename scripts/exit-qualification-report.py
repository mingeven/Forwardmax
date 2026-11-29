import hashlib, json, math, sys
path = sys.argv[1]
with open(path,'rb') as fd:
    raw = fd.read()
rows = [json.loads(row) for row in raw.splitlines()]
stages = {}
for row in rows:
    stages.setdefault(row['stage'], []).append(row)
out = {'sha256': hashlib.sha256(raw).hexdigest(), 'image': stages['image'][-1], 'cgroup': stages['cgroup'][-1],
       'verdict': stages['result'][-1], 'netem': {key:value for key,value in stages['netem-classification'][-1].items() if key in
       ['truePositive','trueNegative','falsePositive','falseNegative','trials']}}
out["phase05"] = {key: stages.get(key, []) for key in (
    "phase05-runtime-fault", "phase05-runtime-recovered", "phase05-control-autonomy", "phase05-control-resynchronized", "burst-end",
    "phase051-exit-and-control-outage", "phase051-all-exits-unavailable", "phase051-shared-capacity")}
for phase, done in [('soak-sample','soak-complete'),('low-load-sample','low-load-complete')]:
    samples = stages.get(phase, [])
    completion = stages.get(done, [])
    if len(samples) < 2:
        continue
    terminal = completion[-1] if completion else {}
    out['checkpoints'] = {'terminalRecorded': bool(completion), 'lastRecordedStage': rows[-2]['stage'],
        'lastSampleSeconds': samples[-1]['elapsed'], 'lastSampleAt': samples[-1]['at'],
        'lastSampleStreams': len(samples[-1]['streams']),
        'lastSampleTCPInterruptions': sum(stream['interrupted'] for stream in samples[-1]['streams']),
        'windowCompleted': stages.get('soak-window-complete'),
        'finalRouteCheck': stages.get('soak-final-route-check')}
    selected = phase.replace('-sample','-exit-execution')
    assignments = [r['assignment'] for r in stages.get(selected, [])]
    assert all(a['admittedOnBackup'] == 2 and a['admittedOnPrimary'] == 0 for a in assignments)
    start = samples[0]['resources']
    end = samples[-1]['resources']
    count = len(samples)
    elapsed = samples[-1]['elapsed'] - samples[0]['elapsed']
    stats = {'elapsedSeconds': terminal.get('elapsed'), 'interruptedTCP': terminal.get('interruptedTCP'), 'probes': len(assignments),
             'samples': count, 'sampleSeconds':elapsed, 'peakMiB': max(s['resources']['peakMemory'] or 0 for s in samples) / 2**20,
             'sqliteDeltaBytes':end['sqlite']['db'] - start['sqlite']['db']}
    if terminal.get('mbps'):
        stats['minMbps'] = min(terminal['mbps']); stats['maxMbps'] = max(terminal['mbps'])
    def counters(text):
        return {key: int(value) for key, value in (line.split() for line in text.splitlines())}
    final_group = terminal.get('resources', end)
    cpu = (counters(end['cpu'])['usage_usec'] - counters(start['cpu'])['usage_usec']) / 1e6
    stats['groupCpuSeconds'] = cpu
    stats['groupCpuAveragePercentOfTwoCores'] = 100 * cpu / (2 * elapsed)
    stats['linuxPeakMiB'] = (final_group['peakMemory'] or 0) / 2**20
    stats['memoryEvents'] = counters(final_group['memoryEvents'])
    stats['sqliteWALBytesStart'] = start['sqlite']['-wal']
    stats['sqliteWALBytesEnd'] = end['sqlite']['-wal']
    stats['monitoring'] = {}
    for label, initial in start['monitoring'].items():
        final = end['monitoring'][label]
        assert (initial['pid'],initial['startedAt']) == (final['pid'],final['startedAt'])
        beat = final['sampledAt'] - initial['sampledAt']
        interface_bytes = 0
        for a, b in zip(samples,samples[1:]):
            prior = a['resources']['control'][label]
            current = b['resources']['control'][label]
            interface_bytes += (current['rx'] + current['tx'] - prior['rx'] - prior['tx']
                if prior['ifindex'] == current['ifindex'] else current['rx'] + current['tx'])
        stats['monitoring'][label] = {'controlInterfaceTotalKbps': 8 * interface_bytes / elapsed / 1000, 'monitoringBodyKbps':8*(final['monitorBodyBytes']-initial['monitorBodyBytes']) / beat,
            'presenceBodyKbps':8*(final['presenceBodyBytes']-initial['presenceBodyBytes']) / beat,
            'numberOfMonitoringWrites':final['monitorWrites']-initial['monitorWrites']}
    stats['processes'] = {}
    for container in start['processes']:
        history = {}
        for s in samples:
            counts = {}
            for proc in s['resources']['processes'][container]:
                name = proc.get('name') or ''
                for role, prefix in [('agent','forwardx-agent'),('fxp','forwardx-fxp'),('gost','forwardx-runtim'),('panel','node')]:
                    if name.startswith(prefix) and (role != 'panel' or container.endswith('-panel')):
                        counts.setdefault(role, {})[(proc['pid'],proc['startTick'])] = (proc['cpuSeconds'], proc['rssKiB'])
            for role, procs in counts.items():
                history.setdefault(role,[]).append((s['elapsed'],procs))
        for role,snapshots in history.items():
            rss = sorted(sum(data[1] for data in p.values()) / 1024 for _,p in snapshots)
            cpu = seconds = 0
            for (previous, before), (now, after) in zip(snapshots,snapshots[1:]):
                for same in before.keys() & after.keys():
                    a,b = before[same][0],after[same][0]
                    if a is not None and b is not None and a <= b:
                        cpu += b - a
                seconds += now-previous
            suffix = container.rsplit('-',1)[-1]
            stats['processes'][suffix + '/' + role] = {'cpuAveragePercentOfOneCore':100*cpu/seconds if seconds else None,
                'peakRSSMiB':max(rss), 'p95RSSMiB':rss[math.ceil(len(rss)*0.95)-1]}
    if any('attempts' in sample for sample in stages.get(selected, [])):
        stats['periodicChecksRequiringRetry'] = sum(p.get('attempts', 1) > 1 for p in stages[selected])
    stats['guardScope'] = 'in-process, included in Agent'
    out[phase] = stats
print(json.dumps(out, ensure_ascii=False, indent=2))
