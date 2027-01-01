"""Recover only the named synthetic records, verify bytes before saving."""
from pathlib import Path
import base64,gzip,json,hashlib,sys,subprocess
job,name=sys.argv[1:3]
p=Path("docs/project/evidence/quality-phase-05a")
annotations=json.loads(subprocess.check_output(["gh","api","repos/mingeven/Forwardmax/check-runs/"+job+"/annotations?per_page=100"]))
notes={x["title"]:x["message"] for x in annotations}
if name.startswith("ack-") or name in ["staged","mysql","postgres"]:
    digest,payload=notes[name].split()
    raw=gzip.decompress(base64.b64decode(payload,validate=True))
    path=name+".txt"
else:
    digest=notes["digest"]
    parts={int(k.split(".")[1]):v for k,v in notes.items() if k.startswith("piece.")}
    raw=base64.b64decode("".join(parts[i+1] for i in range(len(parts))),validate=True)
    gzip.decompress(raw)
    path=name+(".tgz" if name.startswith("udp-") or name in ("pairs","triples","recovery","contention") else ".jsonl.gz")
assert hashlib.sha256(raw).hexdigest()==digest
(p/path).write_bytes(raw)
(p/(name+".meta.json")).write_text(json.dumps(dict(job=job,digest=digest,image=[x['message'] for x in annotations if x['title']=='image']),indent=2)+"\n")
print(job,path,len(raw),digest)
