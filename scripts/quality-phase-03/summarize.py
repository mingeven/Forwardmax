"""Offline, deterministic reduction of Third Phase traces. No access to production."""
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path
import csv, gzip, json, tarfile

root = Path(__file__).resolve().parents[2]/"docs/project/evidence/quality-phase-03"


def socket_table():
    with (root/"datagrams.csv").open("w", newline="") as out:
        writer = csv.writer(out, lineterminator="\n")
        stages = "submit entryWire targetWire read reply returnWire clientWire receive".split()
        writer.writerow(["archive","engine","profile","expected",*stages,"captureDrops","captureErr",
                         "entryDrops","targetDrops","clientDrops","otherDrops","entryPeakRxQ","targetPeakRxQ",
                         "rttP50us","rttP95us","rttP99us","jitterP99us","senderLagP99us","pass"])
        for path in sorted([*root.glob("udp-*.tgz"), *root.glob("local-*.tgz")]):
            with tarfile.open(path) as archive:
                for f in sorted(archive.getmembers(), key=lambda f:f.name):
                    if not f.name.endswith(".log"):
                        continue
                    lines=archive.extractfile(f).read().splitlines()
                    rows=[json.loads(line) for line in lines if line.startswith(b'{"after"')]
                    if not rows:
                        raise ValueError((path,f.name,"missing trace"))
                    row,=rows
                    ports=row["queues"]
                    clients=sum(v[2] for k,v in ports.items() if 24000<=int(k)<24012)
                    other=sum(v[2] for k,v in ports.items() if k not in ("21000","31000"))-clients
                    entry=ports.get("21000",[None]*3)
                    target=ports["31000"]
                    writer.writerow([path.stem,row["kind"],row["profile"],row["expected"],
                        *(row["stages"].get(k,{}).get("n") for k in stages),
                        row["captureDrops"],row["captureErr"],entry[2],target[2],clients,other,
                        entry[1],target[1],*(row["rttUs"] or [None]*3)[:3],(row["jitterUs"] or [None]*3)[2],
                        row["startLagUs"][2],b"PASS" in lines])


def values(text):
    return {k:int(v) for k,v in (line.split() for line in text.splitlines())}


def groups(sample):
    totals=defaultdict(Counter)
    for container,rows in sample["res"]["processes"].items():
        for r in rows:
            name=container.rsplit("-",1)[1]+"/"+r["name"]
            go=r.get("go")
            totals[name].update(rssKiB=r["rssKiB"],fds=r["openFDs"])
            if go:
                totals[name].update(heap=go[1],goroutines=go[4])
    return dict(totals)


def reduce_window(seconds, source=None):
    with gzip.open(source or root/f"window{seconds}.jsonl.gz") as inp:
        logs=list(map(json.loads,inp))
    def stage(key):
        row,=[s for s in logs if s["stage"]==key]
        return row
    limits=stage("cgroup")
    assert limits["quota"]==limits["period"]*2 and limits["memory"]==2**30 and limits["swapMax"]==0
    result=stage("flow-results")
    samples=[s for s in logs if s["stage"]=="window-sample"]
    assert samples[-1]["elapsed"]==seconds+16 and samples[-2]["elapsed"]==seconds
    active=samples[:-1]
    first,last=active[0],active[-1]
    period=(datetime.fromisoformat(last["at"])-datetime.fromisoformat(first["at"])).total_seconds()
    out=dict(verdict=stage("result") if not source or any(r["stage"]=="result" for r in logs) else None,seconds=seconds,actualMs=result["actualMs"],observedSeconds=period,
             elapsedSamples=[s["elapsed"] for s in samples],churn=result["churn"],churnFailed=result["churnFailed"],
             lagMax=result["lagMax"],unsentBudget=result["throttle"],hosts=stage("after-reconnect")["hosts"],
             statuses=Counter(r["status"] for r in stage("after-reconnect")["rows"]))
    byFlow=defaultdict(list)
    for f in result["flows"]:
        byFlow[("udp/" if f["udp"] else "tcp/")+f["source"]].append(f)
    out["flows"]={}
    for name,fs in sorted(byFlow.items()):
        a={k:sum(f[k] for f in fs) for k in ("tx","rx","exitReceived","exitSent","breaks","dup","errors","invalid")}
        assert a["exitReceived"]%1250==a["exitSent"]%1250==0 and len(fs)==4
        a.update(missing=a["tx"]-a["rx"],beforeEcho=a["tx"]-a["exitReceived"]//1250,
                 afterEcho=a["exitSent"]//1250-a["rx"],echoGap=(a["exitReceived"]-a["exitSent"])//1250)
        for field in ("tx","rx"):
            a[field+"Mbps"]=round(a[field]*10/result["actualMs"],5)
        for field in ("rttUs","jitterUs"):
            a["worst"+field.title()]=[max(f[field][i] for f in fs) for i in range(3)]
        out["flows"][name]=a
    procCpu=Counter()
    control=defaultdict(Counter)
    retrans=Counter()
    def processes(sample):
        return {(container.rsplit("-",1)[1]+"/"+p["name"],p["pid"],p["startTick"]):p["cpuSeconds"]
                for container,rows in sample["res"]["processes"].items() for p in rows}
    for left,right in zip(active,active[1:]):
        a,b=left["res"],right["res"]
        old=processes(left)
        for key,val in processes(right).items():
            if key in old:
                procCpu[key[0]]+=val-old[key]
        for role,values2 in b["control"].items():
            values1=a["control"].get(role)
            if values1 and values1["ifindex"]==values2["ifindex"]:
                for k in ["rx","tx"]:
                    control[role][k]+=max(0,values2[k]-values1[k])
            else:
                control[role]["skippedIntervals"]+=1
        for role,y in b["monitoring"].items():
            x=a["monitoring"].get(role)
            if x and x["startedAt"]==y["startedAt"]:
                for k in ["monitorBodyBytes","presenceBodyBytes","monitorWrites"]:
                    control[role][k]+=y[k]-x[k]
                control[role]["tcpingAttempts"]+=y["probes"]["tcpingAttempts"]-x["probes"]["tcpingAttempts"]
        for name,kernel in right["kernel"].items():
            if a["processes"][name][0]["pid"]==b["processes"][name][0]["pid"]:
                retrans[name.split("-")[-1]]+=kernel["RetransSegs"]-left["kernel"][name]["RetransSegs"]
    out["control"]=dict(control)
    out["namespaceRetrans"]=dict(retrans)
    out["maxQueues"]={name.split("-")[-1]:{k:[max(s["kernel"][name][k][i] for s in active)
                    for i in range(4)] for k in ["tcp","udp"]} for name in first["kernel"]}
    stats=[groups(s) for s in samples]
    out["process"]={}
    for role,time in sorted(procCpu.items()):
        fields={k for g in stats for k in g.get(role,{})}
        out["process"][role]={"cpuPct":round(time*100/period,3)}
        for k in sorted(fields):
            v=[g.get(role,{}).get(k) for g in stats]
            out["process"][role][k]=[v[0],max(x for x in v[:-1] if x is not None),v[-2],v[-1]]
    before,after=[values(t["res"]["cpu"]) for t in (first,last)]
    out.update(cpuPct=round((after["usage_usec"]-before["usage_usec"])/1e4/period,3),
               throttled=after["nr_throttled"]-before["nr_throttled"],
               memory=[s["res"]["memory"] for s in (first,last,samples[-1])],
               memoryPeak=samples[-1]["res"]["peakMemory"],memEvents=values(samples[-1]["res"]["memoryEvents"]),
               db=[s["res"]["sqlite"] for s in (first,last,samples[-1])],
               clientCpuPct=round((last["client"]["cpuUs"]-first["client"]["cpuUs"])/1e4/period,3),
               clientRssPeak=max(s["client"]["rss"] for s in active),clientFdPeak=max(s["client"]["fd"] for s in active))
    if source:
        return out
    (root/f"summary{seconds}.json").write_text(json.dumps(out,indent=2,sort_keys=True)+"\n")


if __name__=="__main__":
    socket_table()
    for seconds in [600,900]:
        reduce_window(seconds)
