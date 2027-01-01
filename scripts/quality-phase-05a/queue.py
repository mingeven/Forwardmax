#!/usr/bin/env python3
"""Linux test overlay for Phase 03/04/05A FXP direct UDP. Never ship this build.

python3 queue.py build /path/to/forwardx-fxp /tmp/overlay
(cd /path/to/forwardx-fxp && go build -overlay=/tmp/overlay/overlay.json -o "$D/fxp" .)
# Use a fresh directory per case. Wait for both child processes to exit.
export QA_QUEUE_DIR="$(mktemp -d)"
ENGINES=fxp PROFILES=burst bash scripts/quality-phase-03/run-udp.sh
python3 queue.py read "$QA_QUEUE_DIR"

The unit is one logical datagram. accepted includes replacements. After draining:
accepted = evicted + cleared + dequeued
dequeued = expired + expiredAfterWait + cancelled + sealError + writeError + written
exitReturn bypasses the queue. readTarget = sealError + writeError + written
Residuals may include queued/in-flight packets at SIGKILL. Reject counters only
describe the enqueue boundary. Check socket drops separately. No counter here
can attribute authentication, fragment or replay losses to the queue.
Only stages with activity are printed. A file with no activity yields stages={}.
"""

import argparse
import json
import struct
from pathlib import Path

STAGES = ("entrySend", "entryReturn", "exitTarget", "relayDown", "relayUp", "exitReturn")
EVENTS = ("rejectClosed", "rejectOversize", "rejectCapacity", "rejectBudget", "evicted",
          "accepted", "cleared", "dequeued", "expired", "expiredAfterWait", "cancelled",
          "sealError", "writeError", "written", "readTarget")
STRIDE = 64  # avoid sharing cache lines between reader and writer
# The fixture SIGKILLs both child processes. MAP_SHARED retains the counts without
# background polling, per-packet syscalls, per-packet logs or signal handlers.
GO = """
package main

import (
    "os"
    "strconv"
    "sync/atomic"
    "syscall"
    "unsafe"
)

var qaCounters []byte

func init() {
    dir := os.Getenv("QA_QUEUE_DIR")
    if dir == "" { panic("test-only binary requires QA_QUEUE_DIR") }
    f, err := os.CreateTemp(dir, "fxpq-"+strconv.Itoa(os.Getpid())+"-*")
    if err != nil { panic(err) }
    defer f.Close()
    if err := f.Truncate(qaLength); err != nil { panic(err) }
    qaCounters, err = syscall.Mmap(int(f.Fd()), 0, qaLength, syscall.PROT_READ | syscall.PROT_WRITE, syscall.MAP_SHARED)
    if err != nil { panic(err) }
}

func qaQueue(tag int, q *fxpUDPQueue) *fxpUDPQueue {
    q.qaTag = tag
    return q
}

func qaCount(tag, event int, n int) {
    if tag > 0 {
        offset := ((tag-1)*qaWidth + event)*qaStride
        atomic.AddUint64((*uint64)(unsafe.Pointer(&qaCounters[offset])), uint64(n))
    }
}
"""


def once(text, marker, replacement):
    if text.count(marker) != 1:
        raise ValueError(f"expected a unique hook for {marker!r}")
    return text.replace(marker, replacement)


def hook(text, function, marker, stage, event, *, before=False, n="1"):
    start = text.index("func " + function + "(")
    end = text.index("\n}", start)
    count = f"qaCount({stage}, {EVENTS.index(event)}, {n})"
    change = count + "\n" + marker if before else marker + "\n" + count
    return text[:start] + once(text[start:end], marker, change) + text[end:]


def tuning(text):
    text = once(text, "type fxpUDPQueue struct {", "type fxpUDPQueue struct {\nqaTag int")
    for cond, event in [
        ("q.closed", "rejectClosed"),
        ("packetBytes > q.maxBytes", "rejectOversize"),
        ("remainingPackets >= len(q.packets) || remainingBytes+packetBytes > q.maxBytes", "rejectCapacity"),
        ("q.budget != nil && !q.budget.replace(releaseBytes, packetBytes)", "rejectBudget"),
    ]:
        text = hook(text, "(q *fxpUDPQueue) enqueue", f"if {cond} {{", "q.qaTag", event)
    text = hook(text, "(q *fxpUDPQueue) enqueue", "q.popOldestLocked(false)", "q.qaTag", "evicted")
    text = hook(text, "(q *fxpUDPQueue) enqueue", "q.size++", "q.qaTag", "accepted")
    text = hook(text, "(q *fxpUDPQueue) nextTracked", "packet := q.popOldestLocked(false)", "q.qaTag", "dequeued")
    for method in ("clear", "close"):
        text = hook(text, "(q *fxpUDPQueue) " + method, "for q.size > 0 {", "q.qaTag", "cleared", n="q.size", before=True)
    return text


def direct(text):
    for stage, constructor, field in [
        ("entrySend", "Entry", "send"), ("entryReturn", "Entry", "recv"),
        ("exitTarget", "Exit", "send"), ("relayDown", "Relay", "downstreamSend"),
        ("relayUp", "Relay", "upstreamSend"),
    ]:
        f = text.index(f"func newUDPDirect{constructor}Session(")
        end = text.index("\n}", f)
        part = text[f:end]
        line = next(line for line in part.splitlines() if line.strip().startswith(field + ":"))
        call = "newFXPUDPQueueWithBudget(fxpUDPDirectQueueSize, fxpUDPQueueMaxBytes, queueBudget)"
        wrapped = once(line, call, f"qaQueue({STAGES.index(stage)+1}, {call})")
        text = text[:f] + once(part, line, wrapped) + text[end:]

    for i, (role, worker, helper, log_prefix, success) in enumerate([
        ("Entry", "writeLoop", "writeLoop", "entry udp direct queued packet", "s.counter.addIn("),
        ("Entry", "clientWriteLoop", "writeResponse", "entry udp direct response", "s.counter.addOut("),
        ("Exit", "writeTargetLoop", "writeTarget", "exit udp direct target packet", "s.touch()"),
        ("Relay", "downstreamWriteLoop", "writeDownstream", "relay udp direct downstream packet", "s.touch()"),
        ("Relay", "upstreamWriteLoop", "writeUpstream", "relay udp direct upstream packet", "s.touch()"),
        ("Exit", None, "readTargetLoop", None, None),
    ], 1):
        method = f"(s *udpDirect{role}Session) "
        if worker:
            text = hook(text, method + worker, f'fxpUDPDropLog.Printf("{log_prefix} expired tunnel=', i, "expired", before=True)
        if helper == "writeLoop":
            text = hook(text, method + helper, f'fxpUDPDropLog.Printf("{log_prefix} expired after wait', i, "expiredAfterWait", before=True)
        if role == "Entry":
            limiter = "in" if i == 1 else "out"
            text = hook(text, method + helper, f"if !s.{limiter}Limiter.waitDone(s.done, len(payload)) {{", i, "cancelled")
        if helper == "readTargetLoop":
            text = hook(text, method + helper, "packets, err := sealFXPUDPDatagramsWithCodec", i, "readTarget", before=True)
            text = hook(text, method + helper, "\t\ts.touch()\n\t}", i, "written", before=True)
        else:
            text = hook(text, method + helper, success, i, "written", before=True)
        if helper not in ("writeTarget", "writeResponse"):
            prefix = {"writeLoop": "entry udp direct", "readTargetLoop": "exit udp direct",
                      "writeDownstream": "relay udp direct downstream",
                      "writeUpstream": "relay udp direct upstream"}[helper]
            text = hook(text, method + helper, f'log.Printf("{prefix} seal failed', i, "sealError", before=True)
        # Match the socket write guard, including closed sockets whose errors are not logged.
        start = text.index("func " + method + helper + "(")
        body = text[start:text.index("\n}", start)]
        write, = (line for line in body.splitlines() if line.lstrip().startswith("if _, err :=") and line.endswith("; err != nil {"))
        text = hook(text, method + helper, write, i, "writeError")
    return text


def build(module, out):
    out.mkdir(parents=True, exist_ok=True)
    generated = GO + f"\nconst qaLength = {len(STAGES)*len(EVENTS)*STRIDE}\nconst qaWidth = {len(EVENTS)}\nconst qaStride = {STRIDE}\n"
    files = {"udp_tuning.go": tuning((module / "udp_tuning.go").read_text()),
             "udp_direct.go": direct((module / "udp_direct.go").read_text()),
             "qa_queue_trace.go": generated}
    replace = {}
    for name, text in files.items():
        if (out / name).resolve() == (module / name).resolve():
            raise ValueError("use a separate overlay directory")
        (out / name).write_text(text)
        replace[str(module / name)] = str(out / name)
    (out / "overlay.json").write_text(json.dumps({"Replace": replace}) + "\n")


def read(out):
    files = sorted(out.glob("fxpq-*-*"))
    if not files:
        raise ValueError("no queue trace files")
    for file in files:
        raw = file.read_bytes()
        if len(raw) != len(STAGES)*len(EVENTS)*STRIDE:
            raise ValueError("invalid trace size")
        result = {"pid": int(file.name.split("-")[1]), "stages": {}}
        for i, stage in enumerate(STAGES):
            row = {e: struct.unpack_from("=Q", raw, (i * len(EVENTS) + j) * STRIDE)[0]
                   for j, e in enumerate(EVENTS)}
            if any(row.values()):
                result["stages"][stage] = row
        print(json.dumps(result))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    b = sub.add_parser("build")
    b.add_argument("module", type=Path)
    b.add_argument("out", type=Path)
    sub.add_parser("read").add_argument("out", type=Path)
    args = parser.parse_args()
    if args.action == "build":
        build(args.module.resolve(), args.out.resolve())
    else:
        read(args.out)
