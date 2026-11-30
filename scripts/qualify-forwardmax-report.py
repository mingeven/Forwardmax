#!/usr/bin/env python3
"""Summarize the local qualification journal, including incomplete runs."""
import hashlib
import json
import sys
from collections import defaultdict
from pathlib import Path

PHASES = (("soak", 600, 26, 10), ("low-load", 900, 4, 14))


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def process_groups(sample):
    groups = defaultdict(dict)
    for container, processes in sample["resources"]["processes"].items():
        node = container.rsplit("-", 1)[-1]
        for process in processes:
            name = process.get("name") or ""
            role = next((role for prefix, role in (
                ("forwardx-agent", "Agent"),
                ("forwardx-fxp", "FXP"),
                ("forwardx-runtim", "GOST"),
            ) if name.startswith(prefix)), None)
            if name == "node" and node == "panel":
                role = "panel"
            if role:
                key = (process["pid"], process["startTick"])
                groups[f"{node}/{role}"][key] = process
    return groups


def summarize_processes(samples):
    result = {}
    readings = [(row["elapsed"], process_groups(row)) for row in samples]
    names = sorted({name for _, groups in readings for name in groups})
    for name in names:
        observed = [(time, groups[name]) for time, groups in readings if name in groups]
        total_cpu = 0
        measured_seconds = 0
        changes = 0
        for (before, previous), (after, current) in zip(observed, observed[1:]):
            if previous.keys() != current.keys():
                changes += 1
                continue
            deltas = [(previous[pid]["cpuSeconds"], process["cpuSeconds"]) for pid, process in current.items()]
            if any(a is None or b is None or b < a for a, b in deltas):
                continue
            total_cpu += sum(b - a for a, b in deltas)
            measured_seconds += after - before
        counts = []
        for _, group in observed:
            fds = [process.get("openFDs") for process in group.values()]
            if None not in fds:
                counts.append(sum(fds))
        result[name] = {
            "cpuPercentOfOneCore": 100 * total_cpu / measured_seconds if measured_seconds else None,
            "cpuMeasuredSeconds": measured_seconds,
            "observedProcessSetChanges": changes,
            "rssPeakMiB": max(sum(process["rssKiB"] for process in group.values()) for _, group in observed) / 1024,
            "fdFirst": counts[0] if counts else None,
            "fdLast": counts[-1] if counts else None,
            "fdPeak": max(counts, default=None),
            "fdSamples": len(counts),
        }
    return result


def communication(samples):
    result = {}
    window = samples[-1]["elapsed"] - samples[0]["elapsed"]
    first = samples[0]["resources"]["monitoring"]
    last = samples[-1]["resources"]["monitoring"]
    for node in first.keys() & last.keys():
        a, b = first[node], last[node]
        duration = b["sampledAt"] - a["sampledAt"]
        monitor_bytes = b["monitorBodyBytes"] - a["monitorBodyBytes"]
        same_process = (a["pid"], a["startedAt"]) == (b["pid"], b["startedAt"])
        interface_bytes = 0
        for before, after in zip(samples, samples[1:]):
            p = before["resources"]["control"][node]
            q = after["resources"]["control"][node]
            interface_bytes += q["rx"] + q["tx"]
            if p["ifindex"] == q["ifindex"]:
                interface_bytes -= p["rx"] + p["tx"]
        result[node] = {
            "monitorBodyKbps": monitor_bytes * 8 / duration if same_process and duration > 0 and monitor_bytes >= 0 else None,
            "controlInterfaceKbps": interface_bytes * 8 / (window * 1000) if window > 0 else None,
        }
    return result


def summarize_phase(rows, name, seconds, streams, probes):
    samples = rows[f"{name}-sample"]
    completion = rows[f"{name}-complete"]
    assignments = rows[f"{name}-exit-execution"]
    final = completion[-1] if completion else {}
    result = {
        "elapsedSeconds": final.get("elapsed"), "samples": len(samples), "minimumSeconds": seconds,
        "interruptedTCP": final.get("interruptedTCP"), "periodicExitChecks": len(assignments),
    }
    if len(samples) < 2:
        return result | {"passed": False}
    initial, latest = (row["resources"] for row in (samples[0], samples[-1]))
    processes = summarize_processes(samples)
    rates = communication(samples)
    entries = [processes.get(f"entry{i}/Agent", {}) for i in (1, 2)]
    fd_coverage = all((entry.get("fdSamples") or 0) == len(samples) for entry in entries)
    cpu_target = all(entry.get("cpuPercentOfOneCore") is not None and entry["cpuPercentOfOneCore"] < 3
                     for entry in entries)
    rss_target = all(entry.get("rssPeakMiB") is not None and entry["rssPeakMiB"] < 50 for entry in entries)
    monitor_target = all(rates.get(f"entry{i}", {}).get("monitorBodyKbps") is not None
                         and rates[f"entry{i}"]["monitorBodyKbps"] < 100 for i in (1, 2))
    unbroken = all(len(row["streams"]) == streams and all(stream["alive"] and stream["interrupted"] == 0
                   for stream in row["streams"]) for row in samples)
    oom = any(int(dict(line.split() for line in row["resources"]["memoryEvents"].splitlines()).get("oom_kill", 1))
              for row in samples)
    selected = all(entry["assignment"]["admittedOnBackup"] == 2 and entry["assignment"]["admittedOnPrimary"] == 0
                   for entry in assignments)
    gaps = [b["elapsed"] - a["elapsed"] for a, b in zip(samples, samples[1:])]
    cadence = max(gaps) <= 125 and (name != "low-load" or len(assignments) == len(samples))
    return result | {
        "passed": final.get("elapsed", 0) >= seconds and final.get("interruptedTCP") == 0
                  and unbroken and not oom and fd_coverage and selected and cadence and len(assignments) >= probes,
        "maximumSampleGapSeconds": max(gaps),
        "cpuTargetMet": cpu_target, "rssTargetMet": rss_target, "monitoringTrafficTargetMet": monitor_target,
        "agentFDComplete": fd_coverage, "groupMemoryPeakBytes": max((row["resources"]["peakMemory"] or 0) for row in samples),
        "sqliteFirst": initial["sqlite"], "sqliteLast": latest["sqlite"], "oomKillObserved": oom,
        "processes": processes, "communication": rates,
    }


def main(run):
    raw = run / "acceptance.jsonl"
    rows = defaultdict(list)
    malformed = 0
    with raw.open(encoding="utf-8") as handle:
        for line in handle:
            try:
                row = json.loads(line)
                rows[row["stage"]].append(row)
            except (ValueError, KeyError, TypeError):
                malformed += 1
    phases = {name: summarize_phase(rows, name, seconds, streams, probes) for name, seconds, streams, probes in PHASES}
    image_id, revision, version = (run / "image-identity.txt").read_text().splitlines()
    archive_sha = (run / "image.sha256").read_text().split()[0]
    workload_exit = int((run / "workload-exit.txt").read_text())
    cgroup = rows["cgroup"][-1] if rows["cgroup"] else {}
    limits = (cgroup.get("period", 0) > 0 and cgroup.get("quota") == 2 * cgroup["period"]
              and cgroup.get("memory") == 2**30 and cgroup.get("swapMax") == 0)
    terminal = rows["result"][-1] if rows["result"] else {}
    image = rows["image"][-1] if rows["image"] else {}
    qualified = (limits and malformed == 0 and workload_exit == 0 and terminal.get("result") == "passed"
                 and terminal.get("source") == revision and image.get("imageId") == image_id and image.get("version") == version
                 and all(row["passed"] for row in phases.values()))
    payload = {
        "schema": 1, "profile": "phase06-l3", "qualificationPassed": qualified, "workloadExit": workload_exit,
        "source": revision, "fixtureSource": (run / "fixture-source.txt").read_text().strip(),
        "archiveSha256": archive_sha, "imageId": image_id, "version": version, "rawSha256": sha256(raw),
        "cgroup": cgroup, "malformedLines": malformed, "terminal": terminal,
        "guardScope": "included in Agent process", "phases": phases,
    }
    temporary = run / "report.json.tmp"
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(run / "report.json")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
