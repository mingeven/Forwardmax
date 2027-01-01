"""Linux CI only. Four independent resource envelopes in an uplink-free namespace."""
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve()
ROOT = Path(sys.argv[1]).resolve()
STAGES = 'submit entryWire targetWire read reply returnWire clientWire receive'.split()
SCOPES = ['source', 'echo', 'fxp', 'observer']


def scope():
    return Path('/sys/fs/cgroup' + Path('/proc/self/cgroup').read_text().strip().split(':')[2])


def mark(name, value):
    tmp = Path(name + '.tmp')
    tmp.write_text(str(value))
    tmp.replace(name)


def until(condition, procs, limit):
    deadline = time.monotonic() + limit
    while not condition():
        if time.monotonic() > deadline or any(p.poll() is not None for p in procs):
            raise RuntimeError('participant exited or timed out')
        time.sleep(0.005)


def finish(procs):
    for p in procs:
        if p.poll() is None:
            p.terminate()
    for p in procs:
        try:
            p.wait(timeout=2)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def child(kind, version, profile):
    mark(kind + '.cg', scope())
    if kind != 'fxp':
        os.execv(ROOT / 'driver', ['driver', profile, kind])
    procs = []
    try:
        for role in ['exit', 'entry']:
            p = subprocess.Popen([ROOT / version, '-config', role], stderr=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL)
            procs.append(p)
            mark(role + '.pid', p.pid)
        if profile == 'contend':
            with open('worker', 'w') as f:
                procs.append(subprocess.Popen([sys.executable, HERE.parents[1] / 'quality-phase-04/contend.py'],
                                              stdout=f))
        until(lambda: Path('stop').exists(), procs, 14)
    finally:
        finish(procs)


def counters():
    conn = http.client.HTTPConnection('localhost', timeout=1)
    conn.sock = socket.socket(socket.AF_UNIX)
    conn.sock.settimeout(1)
    conn.sock.connect('entry.monitor.sock')
    try:
        conn.request('GET', '/counters')
        resp = conn.getresponse()
        if resp.status != 200:
            raise RuntimeError('monitor unavailable')
        data, = json.load(resp)
        return {k: data[k] for k in ('udp', 'udpAssociations', 'failures')}
    finally:
        conn.close()


def quotas(groups):
    if len(set(groups.values())) != 4:
        raise ValueError('shared cgroup')
    result = {}
    for name, path in groups.items():
        fields = [int(x) for f in ('cpu.max', 'memory.max', 'memory.swap.max')
                  for x in (path / f).read_text().split()]
        expect = [200000, 100000, 1 << 30, 0] if name == 'fxp' else [100000, 100000, 1 << 28, 0]
        if fields != expect:
            raise ValueError((name, fields))
        result[name] = [path.name, *fields]
    return result


def resources(groups):
    snapshot = {}
    for name, path in groups.items():
        out = {}
        for stat in ['cpu.stat', 'memory.events']:
            for line in (path / stat).read_text().splitlines():
                k, v = line.split()
                if k in ['usage_usec', 'user_usec', 'system_usec', 'nr_periods', 'nr_throttled',
                         'throttled_usec', 'oom', 'oom_kill']:
                    out[k] = int(v)
        snapshot[name] = out
    for role in ['entry', 'exit']:
        path = Path('/proc/' + Path(role + '.pid').read_text())
        if path.joinpath('cgroup').read_text().strip().split('/')[-1] != groups['fxp'].name:
            raise ValueError('FXP outside its cgroup')
        stat = (path / 'stat').read_text().split()
        snapshot[role] = {'utime': int(stat[13]), 'stime': int(stat[14])}
    return snapshot


def queues(maxima):
    for line in Path('/proc/net/udp').read_text().splitlines()[1:]:
        cols = line.split()
        port = int(cols[1].split(':')[1], 16)
        tx, rx = [int(x, 16) for x in cols[4].split(':')]
        old = maxima.get(port, [0, 0, 0])
        maxima[port] = [max(a, b) for a, b in zip(old, [tx, rx, int(cols[-1])])]


def sample(groups):
    maxima, rss, monitor = {}, {}, []
    before = resources(groups)
    mark('start', time.time_ns() + 100_000_000)
    start = time.monotonic()
    scans = 0
    # Retain each socket's queue and drops peak, not a sum of repeated observations.
    while time.monotonic() - start < 3.55:
        queues(maxima)
        scans += 1
        for role in ('entry', 'exit'):
            pid = Path(role + '.pid').read_text()
            pages = int(Path('/proc', pid, 'statm').read_text().split()[1])
            rss[role] = max(rss.get(role, 0), pages * os.sysconf('SC_PAGE_SIZE'))
        if time.monotonic() - start > len(monitor) + 1.1:
            monitor.append(counters())
        time.sleep(.01)
    after = resources(groups)
    for name, stats in after.items():
        for k in stats:
            stats[k] -= before[name][k]
        if name in groups:
            stats['memoryNow'] = int((groups[name] / 'memory.current').read_text())
    return dict(usage=after, sampleSec=round(time.monotonic() - start, 5),
                rssPeak=rss, queues=maxima, scans=scans, monitor=monitor)


def run(version, profile, cycle):
    key = secrets.token_hex(32)
    for role in ['entry', 'exit']:
        target = dict(ruleId=1, targetIp='127.0.0.4', targetPort=31000)
        config = dict(role=role, transportVersion='v1', tunnelId=10, protocol='udp',
                      key=key, listenPort=22000, udpTargets=[target], **target)
        if role == 'entry':
            config.update(listenPort=21000, exitHost='127.0.0.1', exitPort=22000)
        Path(role).write_text(json.dumps(config))
    mark('observer.cg', scope())
    procs = []
    try:
        for name in ['fxp', 'echo', 'source']:
            cpu, mem = ('200%', '1G') if name == 'fxp' else ('100%', '256M')
            procs.append(subprocess.Popen(['systemd-run', '--quiet', '--scope',
                                           '-p', 'CPUQuota=' + cpu, '-p', 'MemoryMax=' + mem,
                                           '-p', 'MemorySwapMax=0', sys.executable, HERE,
                                           ROOT, name, version, profile]))
        procs.append(subprocess.Popen([ROOT / 'driver', profile, 'wire']))
        until(lambda: all(Path(f).exists() for f in ['entry.monitor.sock', 'source.ready',
                                                    'echo.ready', 'wire.ready']), procs, 5)
        time.sleep(.30)
        groups = {name: Path(Path(name + '.cg').read_text()) for name in SCOPES}
        n = 25200 if profile == 'steady' else 31200
        result = dict(version=version, profile=profile, cycle=cycle, expected=n,
                      groups=quotas(groups), **sample(groups))
        for p in procs[1:]:
            if p.wait(timeout=2):
                raise RuntimeError('traffic participant failed')
        for name in ['source', 'echo', 'wire']:
            result.update(json.loads(Path(name + '.json').read_text()))
        result['meter'] = counters()
        mark('stop', 1)
        if procs[0].wait(timeout=2):
            raise RuntimeError('FXP group failed')
        if profile == 'contend':
            result['workerWallCPU'] = [float(x) for x in Path('worker').read_text().split()]
        errors = [k for k in STAGES if result[k]['n'] != n or result[k]['duplicate']]
        if result['captureDrops']:
            errors.append('captureDrops')
        if any(result['usage'][g]['oom'] for g in SCOPES):
            errors.append('oom')
        if result['meter']['udp'] != dict(rx=n*1250, tx=n*1250, packetsIn=n, packetsOut=n):
            errors.append('meter')
        if any(q[2] for q in result['queues'].values()):
            errors.append('socketDrops')
        result['errors'] = errors
        return result
    finally:
        mark('stop', 1)
        finish(procs)


def main():
    orders = [('III', 'IV', 'VA'), ('IV', 'VA', 'III'), ('VA', 'III', 'IV'),
              ('III', 'VA', 'IV'), ('VA', 'IV', 'III'), ('IV', 'III', 'VA')]
    failures = 0
    with open(ROOT / 'split.jsonl', 'w') as out:
        for cycle, order in enumerate(orders, 1):
            profiles = ['steady', 'burst', 'contend', 'pause'] if cycle <= 3 else ['burst', 'contend']
            for profile in profiles:
                for version in order:
                    with tempfile.TemporaryDirectory(dir=ROOT) as d:
                        os.chdir(d)
                        try:
                            r = run(version, profile, cycle)
                        finally:
                            os.chdir(ROOT)
                    print(json.dumps(r, separators=(',', ':')), file=out, flush=True)
                    print(cycle, profile, version, r['receive']['n'], r['expected'], r['rttUs'],
                          r['errors'], flush=True)
                    failures += bool(r['errors'])
    # Every observation keeps its own strict status, including intentional injections.
    sys.exit(int(failures > 0))


if __name__ == '__main__':
    if socket.if_nameindex() != [(1, 'lo')]:
        raise RuntimeError('requires a disposable private network namespace with only lo')
    if len(sys.argv) == 2:
        main()
    else:
        child(*sys.argv[2:])
