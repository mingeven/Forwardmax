"""Create an offline qualification inventory. Never infer a registry digest from docker save."""
import hashlib, json, subprocess
from pathlib import Path
p = Path("docs/project/evidence/quality-phase-05b")
rev = "cca5ee7ece43b668d15e82d44cc5749407c133af"
tag = "v2.3.334-quality-rc."+rev[:8]
old = json.loads((p/'331.json').read_text())
assert hashlib.sha256((p/'331.sha256').read_bytes()).hexdigest()=='5b3129164ff594a18f7c3f5e9f80beecb5fed3dd19954544c47207b2fecbf848'
assert subprocess.check_output(['git','rev-parse',rev+':forwardx-fxp']) == subprocess.check_output(['git','rev-parse','HEAD:forwardx-fxp'])
inventory = dict(reserved=tag,source=rev,registryDigest=None,release=False,base=old,
                 versions=dict(panel='2.3.334',agent='2.2.234',fxp='2.2.127',gost='3.2.6-forwardx.2'),archives={})
for arch in ['amd64','arm64']:
    meta = json.loads((p/(arch+'.meta.json')).read_text())
    assert meta['head_sha']==rev and meta['conclusion']=='success'
    data=(p/(arch+'.manifest.txt')).read_bytes()
    assert hashlib.sha256(data).hexdigest()==meta['manifest.txt']
    lines=data.decode().splitlines(keepends=True)
    identity,platform,revision=lines[0].split()
    assert (platform,revision)==(arch,rev)
    checks={s.split()[1]:s.split()[0] for s in lines[1:]}
    assert hashlib.sha256(lines[0].encode()).hexdigest()==checks['identity']
    assert hashlib.sha256(''.join(lines[1:-3]).encode()).hexdigest()==checks['components']
    components={k:v for k,v in checks.items() if k.endswith(('-amd64','-arm64'))}
    assert len(components)==6 and inventory.setdefault('components',components)==components
    prefix='candidate-ubuntu-24.04'+('-arm' if arch=='arm64' else '')+'-'
    artifact,=[x for x in json.loads((p/'images.json').read_text()) if x['name']==prefix+rev]
    inventory['archives'][arch]=dict(dockerConfig=identity,archiveSHA256=checks['candidate.tar.gz'],actionsZip=artifact,run=meta['run_id'])
assert (p/'peers.txt').read_text().splitlines()[1].split()[0]==components['forwardx-fxp-linux-amd64']
(p/'candidate.json').write_text(json.dumps(inventory,indent=2)+'\n')
