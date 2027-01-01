"""Reduce unmodified Phase IV traces. Success means parseable, not loss-free."""
import collections, csv, gzip, hashlib, json, statistics, sys, tarfile
from pathlib import Path

sys.dont_write_bytecode=True
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/"quality-phase-03"))
import summarize as previous

root=previous.root.with_name("quality-phase-04")
previous.root=root
previous.socket_table()

def save(name,data):
    (root/name).write_text(json.dumps(data,indent=2,sort_keys=True)+"\n")

def read(path):
    return [json.loads(l) for l in gzip.open(path) if l.startswith(b"{")]

def window(label,seconds):
    path=root/f"{label}{seconds}.jsonl.gz"
    records=read(path)
    out=previous.reduce_window(seconds,path)
    def one(key):
        r,=[r for r in records if r["stage"]==key]
        return r
    samples=[r for r in records if r["stage"]=="window-sample"][:-1]
    configured=one("configured")
    assert len(configured["rules"])==120 and len(configured["hosts"])==4
    flows=one("flow-results")["flows"]
    assert len(flows)==24 and sum(f["udp"] for f in flows)==12
    out["source"]=one("image")
    run,=[r for r in json.loads((root/"runs.json").read_bytes())
          if r["headSha"]==out["source"]["source"] and "separated windows" in r["name"]]
    out["ci"]={"url":run["url"],"conclusion":run["conclusion"]}
    # Successful jobs do not emit an in-band result record.
    if out["verdict"] is None:
        del out["verdict"]
    counts=collections.defaultdict(collections.Counter)
    for f in flows:
        key=("udp/" if f["udp"] else "tcp/")+f["source"]
        assert len(f["cuts"])==len(f["delivered"])==7 and sum(f["delivered"])==f["rx"]
        for i,name in enumerate(["steady","burst","steady","restart","steady","control","steady"]):
            tx=(f["cuts"]+[f["tx"]])[i+1]-f["cuts"][i]
            rx=f["delivered"][i]
            counts[name+"/"+key].update(tx=tx,rx=rx,missing=tx-rx)
    out["windows"]=counts
    scopes=[r["res"]["isolated"]["groups"] for r in samples]
    out["scopes"]={}
    for key in scopes[0]:
        vals=[s[key] for s in scopes]
        assert all(v[:3]==vals[0][:3] for v in vals)
        pairs=[(a,b) for a,b in zip(vals,vals[1:]) if b[3]>=a[3]]
        out["scopes"][key]=dict(limits=vals[0][:3],skippedIntervals=len(vals)-1-len(pairs),
             sampledMemoryMax=max(v[5] for v in vals),cpuPctLowerBound=round(sum(b[3]-a[3] for a,b in pairs)/1e4/out["observedSeconds"],3),
             throttleLowerBound=sum(b[4]-a[4] for a,b in pairs))
    out["retransIntervals"]=[]
    for a,b in zip(samples,samples[1:]):
        delta={}
        for name in a["kernel"]:
            same=a["res"]["processes"][name][0]["pid"]==b["res"]["processes"][name][0]["pid"]
            delta[name.split("-")[-1]]=b["kernel"][name]["RetransSegs"]-a["kernel"][name]["RetransSegs"] if same else None
        out["retransIntervals"].append([a["elapsed"],b["elapsed"],delta])
    out["kernelDeltas"]={}
    for name in samples[0]["kernel"]:
        ctr=collections.Counter()
        for a,b in zip(samples,samples[1:]):
            if a["res"]["processes"][name][0]["pid"]!=b["res"]["processes"][name][0]["pid"]:continue
            for k in ("RcvbufErrors","SndbufErrors","InErrors"):
                ctr[k]+=b["kernel"][name][k]-a["kernel"][name][k]
        out["kernelDeltas"][name.split("-")[-1]]=ctr
    events=[previous.values(s["res"]["cpu"]) for s in samples]
    out["throttledUs"]=events[-1]["throttled_usec"]-events[0]["throttled_usec"]
    print(path.name,"miss",sum(f["missing"] for f in flows),"break",sum(f["breaks"] for f in flows),"unsent",out["unsentBudget"],"cpu",out["cpuPct"],"throttle",out["throttled"],"OOM",out["memEvents"]["oom"])
    save(path.name.split(".")[0]+".summary.json",out)

def outage():
    with tarfile.open(root/"recovery.tgz") as archive:
        assert archive.extractfile("records/start").read().splitlines()[:3]==[b"200000 100000",b"1073741824",b"0"]
        controlled={build:[json.loads(l) for l in archive.extractfile("records/"+build+".log") if l.startswith(b"{")]
                    for build in ("before","final")}
    with (root/"q13.csv").open("w") as out:
        w=csv.writer(out,lineterminator="\n")
        w.writerow("set,slow,n,version,repeats,extra,peak,singleUs,detectedUs,failureP99us,recoveryP99us,recoveryWaveUs,oldWorstP99us,outageSuccess,recovered,breaks".split(","))
        for pair,nruns in [("",3),("paired-",5),("ci",8)]:
            for slow in (False,True):
                for n in (1,12,24,48):
                    for build in ("before","final" if pair else "after"):
                        source=controlled[build] if pair=="ci" else read(root/f"q13-{pair}{build}.txt.gz")
                        rows=[r for r in source if r["concurrent"]==n and r["slowProbe"]==slow]
                        assert len(rows)==nruns
                        def mid(name,idx=None):
                            return statistics.median(r[name] if idx is None else r[name][idx] for r in rows)
                        w.writerow(["CI" if pair=="ci" else "alternate" if pair else "initial",int(slow),n,build,len(rows),"/".join(str(r["outageExtra"]) for r in rows),max(r["peakHealth"] for r in rows),
                          mid("singleFailureBackupUs"),mid("bothFailureObservedUs"),mid("outageTimeUs",2),mid("recoveryTimeUs",2),mid("recoveryWaveUs"),max(a[2] for r in rows for a in r["oldFlowRTTsUs"]),
                          *[sum(r[k] for r in rows) for k in ("outageOK","recovered","breaks")]])

def pairs(name,versions,rounds):
    with tarfile.open(root/(name+".tgz")) as archive,(root/("fxp-"+name+".csv")).open("w") as out:
        w=csv.writer(out,lineterminator="\n")
        w.writerow("round,submitted,target,received,missing,queueWarnings,expiredWarnings,kernelDrops,captureDrops,throttled,throttledUs,lagP99us,rttP99us,extraWorkerCpuSeconds".split(","))
        for i in range(1,rounds+1):
            for version in versions:
                key=f"{version}-{i}"
                def get(file):return archive.extractfile(key+"/"+file).read().decode()
                a,b=map(previous.values,[get("start"),get("end")])
                text=get("fxp-burst.log")
                row,=[json.loads(l) for l in text.splitlines() if l.startswith('{"after"')]
                t=row["stages"]
                w.writerow([key,t["submit"]["n"],t["read"]["n"],t["receive"]["n"],row["expected"]-t["receive"]["n"],text.count("queue congested"),text.count("expired"),sum(v[2] for v in row["queues"].values()),row["captureDrops"],b["nr_throttled"]-a["nr_throttled"],b["throttled_usec"]-a["throttled_usec"],row["startLagUs"][2],row["rttUs"][2],get("worker").split()[1] if key+"/worker" in archive.getnames() else 0])

outage()
pairs("pairs",["before","after"],4)
pairs("triples",["before","after","final"],6)
pairs("contention",["before","after","final"],6)
for meta in root.glob("*.meta.json"):
    label=meta.name.split(".")[0]
    path=next(p for ext in (".tgz",".jsonl.gz",".txt") if (p:=root/(label+ext)).exists())
    assert hashlib.sha256(path.read_bytes()).hexdigest()==json.loads(meta.read_bytes())["digest"],label
for label in ["before","after","final"]:
    for n in [600,900]:
        window(label,n)
