"""Verify and reduce 600s/900s traces using the original counters and cut points."""
import hashlib
import gzip
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent.parent/"quality-phase-03"))
import summarize

root = summarize.root.with_name("quality-phase-05a")
ci, = [r for r in json.loads((root/"runs.json").read_text()) if "separated windows" in r["name"]]
for seconds in [600, 900]:
    label = f"final{seconds}"
    path = root/f"{label}.jsonl.gz"
    meta = json.loads((root/f"{label}.meta.json").read_text())
    assert hashlib.sha256(path.read_bytes()).hexdigest() == meta["digest"]
    logs = list(map(json.loads, gzip.open(path)))

    def get(key):
        r, = [r for r in logs if r["stage"] == key]
        return r

    assert get("image")["source"] == ci["headSha"]
    assert len(get("configured")["rules"]) == 120 and len(get("configured")["hosts"]) == 4
    flows = get("flow-results")["flows"]
    assert len(flows) == 24 and sum(f["udp"] for f in flows) == 12
    out = summarize.reduce_window(seconds, path)
    out.update(source=get("image"), ci=ci, cgroup=get("cgroup"))
    counts = defaultdict(Counter)
    for f in flows:
        key = ("udp/" if f["udp"] else "tcp/")+f["source"]
        assert len(f["cuts"]) == len(f["delivered"]) == 7 and sum(f["delivered"]) == f["rx"]
        for i, name in enumerate(["steady", "burst", "steady", "restart", "steady", "control", "steady"]):
            tx = (f["cuts"]+[f["tx"]])[i+1]-f["cuts"][i]
            rx = f["delivered"][i]
            counts[name+"/"+key].update(tx=tx, rx=rx, missing=tx-rx)
    out["windows"] = counts
    samples = [r for r in logs if r["stage"] == "window-sample"][:-1]
    scopes = [r["res"]["isolated"]["groups"] for r in samples]
    out["scopes"] = {}
    for key in scopes[0]:
        vals = [s[key] for s in scopes]
        assert all(v[:3] == vals[0][:3] for v in vals)
        pairs = [(a, b) for a, b in zip(vals, vals[1:]) if b[3] >= a[3]]
        out["scopes"][key] = dict(limits=vals[0][:3], skippedIntervals=len(vals)-1-len(pairs),
            sampledMemoryMax=max(v[5] for v in vals),
            cpuPctLowerBound=round(sum(b[3]-a[3] for a,b in pairs)/1e4/out["observedSeconds"],3),
            throttleLowerBound=sum(b[4]-a[4] for a,b in pairs))
    out["kernelDeltas"] = defaultdict(Counter)
    for a,b in zip(samples, samples[1:]):
        for name in a["kernel"]:
            if a["res"]["processes"][name][0]["pid"] != b["res"]["processes"][name][0]["pid"]:
                continue
            for k in ("RcvbufErrors","SndbufErrors","InErrors"):
                out["kernelDeltas"][name.split("-")[-1]][k] += b["kernel"][name][k]-a["kernel"][name][k]
    times = [summarize.values(s["res"]["cpu"]) for s in samples]
    out["throttledUs"] = times[-1]["throttled_usec"]-times[0]["throttled_usec"]
    print(label, "miss", sum(f["missing"] for f in flows), "break", sum(f["breaks"] for f in flows),
          "unsent", out["unsentBudget"], "cpu", out["cpuPct"], "throttle", out["throttled"], "OOM", out["memEvents"]["oom"])
    (root/f"{label}.summary.json").write_text(json.dumps(out, indent=2, sort_keys=True)+"\n")
