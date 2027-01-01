"""Fetch verified Q13 records by job ID, or recheck the stored archive offline."""
import base64
import csv
import hashlib
import json
from pathlib import Path
from statistics import median
import subprocess
import sys
import tarfile

folder = Path("docs/project/evidence/quality-phase-05a")
archive, meta = folder / "q13.tgz", folder / "q13.meta.json"
versions = ["fdf7ab3351386b960edd28f4f5045198466cbfb3", "52d50a5ee7dab0dd98e940a4c2da1409e5519ece"]


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", "repos/mingeven/Forwardmax/" + path]))


def fetch(job_id):
    job = api("actions/jobs/" + job_id)
    notes = api(f"check-runs/{job_id}/annotations?per_page=100")
    digest, = [x["message"] for x in notes if x["title"] == "digest"]
    parts = {int(x["title"].split(".")[1]): x["message"] for x in notes
             if (x["title"] or "").startswith("piece.")}
    raw = base64.b64decode("".join(parts[i + 1] for i in range(len(parts))), validate=True)
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("unexpected Q13 archive hash")
    info = {k: job[k] for k in ["id", "run_id", "head_sha", "html_url", "conclusion", "started_at", "completed_at"]}
    folder.mkdir(parents=True, exist_ok=True)
    meta.write_text(json.dumps(dict(info, sha256=digest), indent=2) + "\n")
    archive.write_bytes(raw)


def parse(tar, metadata):
    def read(name):
        return tar.extractfile("records/" + name).read().decode()

    manifest = read("manifest")
    if not all(v in manifest for v in versions + [metadata["head_sha"]]):
        raise ValueError("source revision mismatch")
    for name in ("udp", "edges", "idle"):
        source = Path("scripts/quality-phase-03") / f"{name}.go.txt"
        if hashlib.sha256(source.read_bytes()).hexdigest() not in manifest:
            raise ValueError(f"fixture changed since Q13 run: {source}")
    print(manifest, read("fixture"), read("start"), read("finish"), sep="\n")
    if read("start").splitlines()[:3] != ["200000 100000", "1073741824", "0"]:
        raise ValueError("resource limits do not match")
    rows = {}
    for block in range(1, 13):
        for pos, version in enumerate("ABBA", 1):
            name = f"{block:02}-{pos}-{version}.log"
            data = read(name)
            samples = [json.loads(x) for x in data.splitlines() if x.startswith("{")]
            if not data.endswith("PASS\n") or data.count("PASS: TestOutage3/") != 8 or len(samples) != 8:
                raise ValueError(f"Q13 failed or incomplete: {name}")
            for sample in samples:
                n = sample["concurrent"]
                if sample["breaks"] or sample["recovered"] != n or sample["outageOK"]:
                    raise ValueError(f"recovery contract failed: {name}")
                if version == "B" and sample["peakHealth"] > 1:
                    raise ValueError(f"parallel health checks: {name}")
                for label, quantiles in zip(["primary", "backup", "unrelated"], sample["oldFlowRTTsUs"]):
                    sample[label + "P99Us"] = quantiles[2]
                rows[sample["slowProbe"], n, block, pos] = sample
    return rows


def summarize(rows):
    with (folder / "q13.csv").open("w", newline="") as f:
        table = csv.writer(f, lineterminator="\n")
        table.writerow(["delayMs", "concurrent", "metric", "medianA", "medianB", "maxA", "maxB",
                        "matchedPairs", "positiveDelta", "medianDeltaAB", "medianDeltaBA",
                        "fullBlocks", "medianBlockDelta", "lower96", "upper96"])
        for slow in [False, True]:
            for n in [1, 12, 24, 48]:
                for key in ["singleFailureBackupUs", "bothFailureObservedUs", "outageExtra", "peakHealth",
                            "outageWaveUs", "outageTimeUs", "recoveryWaveUs", "recoveryTimeUs",
                            "primaryP99Us", "backupP99Us", "unrelatedP99Us", "recoveryExtra",
                            "allTrafficBytes", "breaks", "recovered", "outageOK"]:
                    a, b, order, blocks = [], [], [[], []], []
                    for block in range(1, 13):
                        pair = []
                        for j, (i1, i2) in enumerate([(1, 2), (4, 3)]):
                            v = [rows[slow, n, block, i][key] for i in (i1, i2)]
                            x, y = (t[2] if isinstance(t, list) else t for t in v)
                            if min(x, y) < 0:  # -1 = not observed; keep the missing count visible
                                continue
                            a.append(x)
                            b.append(y)
                            pair.append(y - x)
                            order[j].append(y - x)
                        if len(pair) == 2:
                            blocks.append(sum(pair) / 2)
                    blocks.sort()
                    # Exact central order statistics for 12 complete ABBA blocks.
                    bounds = [blocks[2], blocks[-3]] if len(blocks) == 12 else ["", ""]
                    name = key.replace("TimeUs", "P99Us")
                    table.writerow([25 if slow else 0, n, name, median(a), median(b), max(a), max(b),
                                    len(a), sum(y > x for x, y in zip(a, b)),
                                    *(median(t) if t else "" for t in order), len(blocks),
                                    median(blocks) if blocks else "", *bounds])


if __name__ == "__main__":
    if len(sys.argv) == 2:
        fetch(sys.argv[1])
    metadata = json.loads(meta.read_text())
    if hashlib.sha256(archive.read_bytes()).hexdigest() != metadata["sha256"]:
        raise ValueError("archive checksum mismatch")
    with tarfile.open(archive) as source:
        measurements = parse(source, metadata)
    summarize(measurements)
    for name, positions in [("A", [1, 4]), ("B", [2, 3])]:
        rows = [r for (*_, pos), r in measurements.items() if pos in positions]
        totals = {k: sum(r[k] for r in rows) for k in
                  ("outageExtra", "outageOK", "recoveryExtra", "recovered", "breaks")}
        print(name, len(rows), totals, "peak", max(r["peakHealth"] for r in rows))
