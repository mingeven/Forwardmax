"""Check recorded findings, including expected and unexpected failures, offline."""
import csv, gzip, json, tarfile
from collections import Counter
from pathlib import Path

root=Path(__file__).resolve().parents[2]/"docs/project/evidence/quality-phase-04"

def rows(name):
    with (root/name).open() as f:
        return list(csv.DictReader(f))

def jsonlines(path):
    data=(root/path).read_bytes()
    if path.endswith(".gz"):
        data=gzip.decompress(data)
    return [json.loads(x) for x in data.splitlines() if x.startswith(b"{")]

runs=json.loads((root/"runs.json").read_bytes())
assert all(r["status"]=="completed" for r in runs)
failures={r["databaseId"] for r in runs if r["conclusion"]!="success"}
assert failures=={53072206291,53071788475,53070937146,53102970462}
print("CI job sets by conclusion",dict(Counter(r["conclusion"] for r in runs)))

baseline={r["case"]:r for r in jsonlines("dual-before-pair.txt.gz")}
assert baseline["secondary"]["received"]==baseline["second-nic"]["received"]==0
assert baseline["same-client"]["wrong"]==1050
for name in ("dual-after-pair","dual-final"):
    data=jsonlines(name+".txt.gz")
    assert len(data)==8 and set(baseline)=={r["case"] for r in data}
    for r in data:
        assert baseline[r["case"]]["sent"]==r["sent"]==r["received"]==r["echoed"]
        assert not r["wrong"] and not r["invalid"]
    print(name,"cases",len(data),"valid",sum(r["received"] for r in data))

for label in ("before","after","final"):
    for duration in (600,900):
        name=label+str(duration)
        s=json.loads((root/(name+".summary.json")).read_bytes())
        assert s["ci"]["conclusion"]=="success" and s["actualMs"]>=duration*1000
        assert s["churnFailed"]==s["unsentBudget"]==s["memEvents"]["oom"]==0
        assert s["hosts"]==4 and s["statuses"]=={"fresh":24}
        assert len(s["windows"])==24
        assert all(x["tx"]>0 and x["tx"]==x["rx"] for x in s["windows"].values())
        for r in s["flows"].values():
            assert r["tx"]==r["rx"] and r["tx"]*1250==r["exitReceived"]==r["exitSent"]
            assert r["breaks"]==r["errors"]==r["invalid"]==r["dup"]==0
        for k,v in s["scopes"].items():
            assert v["limits"]==([1.5,805306368,0] if k=="source" else [1,536870912 if k=="panel" else 268435456,0])
        meta=json.loads((root/(name+".meta.json")).read_bytes())
        assert any(v.startswith("232a3bd87722085d213f716358ead57ae08e64b903e35b7b520d2f4402547b41 ") for v in meta["image"])
print("6 windows: app sequence, byte boundaries, limits, GOST digest and reconnect verified")

short=rows("datagrams.csv")
assert len(short)==48
for control in (False,True):
    subset=[r for r in short if r["profile"].startswith("hold-")==control]
    bad=[(r["archive"],r["profile"]) for r in subset if r["pass"]!="True"]
    if control:
        assert len(bad)==16
    else:
        assert bad==[("udp-fxp-after","burst")]
    print("paused receiver" if control else "unpaused","failed",len(bad),"of",len(subset))

for name,count in (("pairs",8),("triples",18),("contention",18)):
    data=rows("fxp-"+name+".csv")
    assert len(data)==count
    missing=Counter()
    for r in data:
        assert int(r["submitted"])==int(r["received"])+int(r["missing"])==31200
        version,i=r["round"].split("-")
        added=float(r["extraWorkerCpuSeconds"])>0
        assert added==(name=="contention" and int(i)%2==0)
        missing[version+("-pressure" if added else "")]+=int(r["missing"])
    print(name,"actual client losses",dict(missing),"observer drops",sum(int(r["captureDrops"]) for r in data))

for r in rows("q13.csv"):
    assert int(r["outageSuccess"])==int(r["breaks"])==0
    assert int(r["recovered"])==int(r["repeats"])*int(r["n"])
    if r["version"]=="before":
        assert all(int(x)==2*int(r["n"]) for x in r["extra"].split("/"))
    else:
        assert int(r["peak"])==1
        if r["slow"]=="1" and r["set"]=="CI":
            assert all(int(x)==2 for x in r["extra"].split("/"))
with tarfile.open(root/"recovery.tgz") as a:
    for path in ("monitoring","authorization"):
        log=a.extractfile("records/"+path+".log").read()
        assert b"--- SKIP" not in log and log.rstrip().endswith(b"PASS")
print("Q13 recovery, conditional fixtures and authorization verified")
for kind in ("mysql","postgres"):
    data=jsonlines(kind+".txt")
    assert [r["source"] for r in data]==[331,332]
    assert all(r["injected"] and r["oldRestored"] and r["reentry"] and r["orderedShapeMatch"] for r in data)
for kind in ("mysql","postgresql","final"):
    log=(root/("ack-"+kind+".txt")).read_text()
    assert "duplicate=true" in log and "quotaUsedIn: 1750000" in log and "quality-report-2" in log
staged=jsonlines("staged.txt")
assert all(r["actualTcp"] and r["identityPreserved"] and r["internalIPv4"] and r["tls"] for r in staged)
assert [r["agentVersion"] for r in staged]==["2.2.232","2.2.232","2.2.233","2.2.232"]
print("Synthetic migration, replay and rollback verified. No production qualification.")
