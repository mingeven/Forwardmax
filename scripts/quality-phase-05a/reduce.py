"""Offline reconstruction of Phase IV and VA short tests. Does not redefine PASS."""
import csv
import gzip
import hashlib
import json
import statistics
import tarfile
from collections import Counter, defaultdict
from pathlib import Path

root = Path(__file__).resolve().parents[2]/"docs/project/evidence/quality-phase-05a"
stages = "submit entryWire targetWire read reply returnWire clientWire receive".split()


def write(name, rows):
    with (root/name).open("w") as f:
        w = csv.DictWriter(f, fieldnames=rows[0], lineterminator="\n")
        w.writeheader()
        w.writerows(rows)


def reduce_log(key, raw):
    r, = [json.loads(line) for line in raw.splitlines() if line.startswith(b'{"after"')]
    s = r["stages"]
    n = r["expected"]
    absent = {}
    for step in stages:
        missing = {i for lo, hi in s[step]["missing"] or [] for i in range(lo, hi+1)}
        assert len(missing) == n-s[step]["n"]
        absent[step] = missing
    # Incomplete wire capture cannot localize a packet to an adjacent hop.
    valid = not (r["captureDrops"] or r["captureErr"])
    q = r["queues"]
    a = r["after"]
    b = r["before"]
    meter, = r["meter"]
    udp = meter["udp"]
    assert udp["rx"] == udp["packetsIn"]*1250 and udp["tx"] == udp["packetsOut"]*1250
    out = dict(run=key, strictPass=int(b"--- PASS: TestPath3" in raw), expected=n,
               **{name:s[name]["n"] for name in stages}, lost=len(absent["receive"]),
               **{right+"Gap":len(absent[right]-absent[left]) if valid else ""
                  for left,right in zip(stages,stages[1:])},
               dup=sum(t["duplicate"] for t in s.values()),
               meterPacketsIn=udp["packetsIn"], meterPacketsOut=udp["packetsOut"],
               wireCaptureDrops=r["captureDrops"], wireErrors=r["captureErr"],
               queueWarnings=raw.count(b"queue congested"),expiredWarnings=raw.count(b"expired"),
               rtt95us=r["rttUs"][1], rtt99us=r["rttUs"][2], rttMaxUs=r["rttUs"][3],
               lag99us=r["startLagUs"][2],lagMaxUs=r["startLagUs"][3],
               echoDrops=q["31000"][2], entryDrops=q["21000"][2],exitDrops=q["22000"][2],
               socketDrops=sum(v[2] for v in q.values()))
    for role in ("entry","exit","client+target+observer"):
        out[role+"Ticks"] = sum(int(a[role][k])-int(b[role][k]) for k in ("userTicks","sysTicks"))
    if valid:
        assert all(absent[left] <= absent[right] for left,right in zip(stages,stages[1:]))
    return out


def shared(folder, versions):
    p = folder/"contention.tgz"
    assert hashlib.sha256(p.read_bytes()).hexdigest() == json.loads((folder/"contention.meta.json").read_bytes())["digest"]
    rows = []
    with tarfile.open(p) as archive:
        for i in range(1,7):
            for name,v in zip(("before","after","final"), versions):
                key=f"{name}-{i}"
                def read(file):
                    return archive.extractfile(key+"/"+file).read()
                r=reduce_log(key, read("fxp-burst.log"))
                r.update(version=v, worker=i%2==0)
                for which in ("start","end"):
                    c={k:int(v) for k,v in (line.split() for line in read(which).decode().splitlines())}
                    if which=="start":
                        old=c
                    else:
                        for col in ("usage_usec","nr_throttled","throttled_usec"):
                            r[col]=c[col]-old[col]
                rows.append(r)
    return rows


def local():
    for group in ("profile","trace","compat"):
        rows=[]
        for file in sorted((root/group).rglob("*.log.gz")):
            case = file.parent.name if group=="profile" else file.name.split(".")[0]
            row=reduce_log(case,gzip.decompress(file.read_bytes()))
            rows.append(row)
        write(group+".csv",rows)
    rows=[]
    for file in sorted(root.rglob("*.queue")):
        detail={}
        for r in map(json.loads,file.read_text().splitlines()):
            for stage, stats in r["stages"].items():
                assert stage not in detail
                detail[stage]=stats
                if stage=="exitReturn":
                    assert stats["readTarget"]==sum(stats[k] for k in ("written","sealError","writeError"))
                else:
                    assert stats["accepted"]==sum(stats[k] for k in ("evicted","cleared","dequeued"))
                    assert stats["dequeued"]==sum(stats[k] for k in ("expired","expiredAfterWait","cancelled","sealError","writeError","written"))
        assert set(detail)==set(["exitTarget","entryReturn","entrySend","exitReturn"])
        counts=Counter()
        for v in detail.values():
            counts.update(v)
        qty=reduce_log(file.stem,gzip.decompress(file.with_suffix(".log.gz").read_bytes()))
        loss=sum(value for key,value in counts.items() if key not in ("written","readTarget","accepted","dequeued"))
        rows.append(dict(run=file.stem,lost=qty["lost"],echoDrops=qty["echoDrops"],queueLoss=loss,
                         unattributed=qty["lost"]-loss-qty["echoDrops"],**counts))
    write("queues.csv",rows)


if __name__=="__main__":
    local()
    current=shared(root,["III","IV","VA"])
    old=shared(root.with_name("quality-phase-04"),["III","IV-first","IV"])
    write("shared.csv",current)
    write("shared-historical.csv",old)
    for src,data in [("IV",old),("VA",current)]:
        groups=defaultdict(list)
        for x in data:
            groups[(x["worker"],x["version"])].append(x)
        for k,l in groups.items():
            sums=[sum(x[field] for x in l) for field in ("lost","wireCaptureDrops","socketDrops","echoDrops","nr_throttled","throttled_usec")]
            med=[statistics.median(x[field] for x in l) for field in ("rtt95us","rtt99us","lag99us")]
            print(src,*k,*sums,*med)
