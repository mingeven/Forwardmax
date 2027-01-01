"""Prepare a 175 s prefix diagnosis in a disposable CI checkout only. No change to full-run results."""
import os, json, subprocess, sys
from pathlib import Path
work=Path(os.environ['RUNNER_TEMP'])
if sys.argv[1]=='overlay':
    overlay=work/'overlay.json'
    data=json.loads(overlay.read_text())
    path=work/'queue'
    subprocess.run(['python3','../scripts/quality-phase-05a/queue.py','build','.',str(path)],check=True)
    generated=path/'qa_queue_trace.go'
    generated.write_text(generated.read_text().replace('os.Getenv("QA_QUEUE_DIR")','"/tmp"'))
    data['Replace'].update(json.loads((path/'overlay.json').read_text())['Replace'])
    overlay.write_text(json.dumps(data))
elif sys.argv[1]=='prepare':
    assert os.environ.get("GITHUB_ACTIONS")=="true"
    old=Path('scripts/quality-phase-03')
    image=(old/'image.sh').read_text().replace('    CGO_ENABLED=', '    if [[ "$module" == forwardx-fxp ]];then python3 ../scripts/quality-phase-05b/burst.py overlay;fi\n    CGO_ENABLED=')
    (work/'instrument.sh').write_text(image)
    text=(old/'window.mjs').read_text()
    text=text.replace('assert([600,900].includes(seconds));','assert.equal(seconds,175);').replace('(seconds===600?7:3.5)','7')
    # Leave restart and reconnect to the 600 s acceptance. This trace is only about the 120–150 s burst.
    text=text.replace('assert(actualMs>=seconds*1000 && restart && reconnected);','assert(actualMs>=175000);')
    before='    evidence("flow-results",'
    assert text.count(before)==1
    text=text.replace(before,'''    const stats=(await lab.resources()).processes;
    const counts=[];
    for (const [host,list] of Object.entries(stats)) {
      const tmp="/proc/"+list[0].pid+"/root/tmp";
      if(!fs.existsSync(tmp)) continue;
      for (const file of fs.readdirSync(tmp).filter(f=>/^fxpq-\\d+-\\d+$/.test(f))) {
        const data=fs.readFileSync(tmp+"/"+file);
        assert.equal(data.length,6*15*64);
        const vector=Array.from({length:90},(_,i)=>Number(data.readBigUInt64LE(i*64)));
        if(vector.some(Boolean))counts.push({host,file,vector});
      }
    }
    evidence("diagnostic-queues",{counts});
    assert(counts.length>0);
''' +before)
    (old/'window.mjs').write_text(text)
else:
    raise ValueError('mode')
