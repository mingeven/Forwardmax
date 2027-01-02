"""Fetch authenticated check annotations without using log redirect URLs."""
import base64,gzip,hashlib,json,subprocess,sys
from pathlib import Path
root=Path("docs/project/evidence/quality-phase-05b")
def api(p):
    return json.loads(subprocess.check_output(["gh","api","repos/mingeven/Forwardmax/"+p]))
for job,label in zip(sys.argv[1::2],sys.argv[2::2]):
    j=api("actions/jobs/"+job)
    assert j['status']=='completed'
    data=api("check-runs/"+job+"/annotations?per_page=100")
    notes={a["title"]:a["message"] for a in data}
    info={k:j[k] for k in ['id','run_id','head_sha','name','conclusion','started_at','completed_at','html_url']}
    info["steps"]=[[x["name"],x["conclusion"]] for x in j["steps"]]
    info["errors"]=[a["message"][:250] for a in data if a['annotation_level']=='failure']
    info["images"]=[a["message"] for a in data if a['title']=='image']
    def save(ext,raw,digest):
        actual=hashlib.sha256(raw).hexdigest()
        if digest: assert digest==actual
        (root/(label+"."+ext)).write_bytes(raw)
        info[ext]=actual
    if 'digest' in notes:
        xs={int(k.split('.')[1]):v for k,v in notes.items() if k.startswith('piece.')}
        raw=base64.b64decode(''.join(xs[i+1] for i in range(len(xs))),validate=True)
        gzip.decompress(raw)
        save('report.gz' if label=='retest' else 'jsonl.gz' if label in ('final600','diag') else 'tgz',raw,notes["digest"])
    for key in ['staged','mysql','postgres','ack-mysql','ack-postgres','manifest','report','mixed']:
        if key not in notes: continue
        pair=notes[key].split()
        save(key+'.txt',gzip.decompress(base64.b64decode(pair[-1],validate=True)),pair[0] if len(pair)==2 else None)
    if label=='ci' and 'report.txt' in info:
        raw=(root/'ci.report.txt').read_bytes()
        (root/'ci.report.raw.gz').write_bytes(gzip.compress(raw,mtime=0))
        info['uncompressedOriginalSHA256']=info['report.txt']
        save('report.txt', b''.join(line.rstrip()+b'\n' for line in raw.splitlines()), None)
    (root/(label+'.meta.json')).write_text(json.dumps(info,indent=2)+'\n')
    print(label,info["conclusion"],info["errors"][:3],list(notes)[:8])
