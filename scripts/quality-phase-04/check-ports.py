"""Validate fail-closed accounting. Does not supersede the old independent-port test."""
from pathlib import Path
import json
root=Path("docs/project/evidence")
for phase,inputs in [(3,["Port.txt","udp-port.txt"]),(4,["ports-guard.txt"]),(4,["ports-marker.txt"])]:
    records=[json.loads(line) for name in inputs for line in (root/f"quality-phase-0{phase}"/name).read_text().splitlines() if line.startswith("{")]
    assert len(records)==6
    for i,row in enumerate(records):
        assert row["samePort"]==bool(i%2)
        assert row["separate"]=={"1":64000,"2":128000}
        expected=row["separate"] if not i%2 else ({"2":128000} if phase==3 else {})
        assert row["combined"]==expected
    print(phase,inputs,"TCP, UDP, mixed",len(records),"traces match")
