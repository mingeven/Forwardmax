"""Only the exact published source digest gets the additional restore path."""
import runpy,json,tempfile
from pathlib import Path
m=runpy.run_path('scripts/lib/forwardmax-recovery.py')
with tempfile.TemporaryDirectory() as d:
    for src,v,rev,ok in [(m['LEGACY_331'],'2.3.334','1'*40,True),
                         (m['LEGACY_331'],'2.3.332','2'*40,True),
                         (m['LEGACY_331'],'2.3.334','',False),
                         (m['LEGACY_331'],'2.3.335','2'*40,False),
                         (m['LEGACY_331'][:-1]+'0','2.3.334','1'*40,False)]:
        try:
            m['compatible'](Path(d),src,'isolated',json.dumps({'org.opencontainers.image.version':v,'org.opencontainers.image.revision':rev}))
            allow=True
        except ValueError:
            allow=False
        print('pinned',src==m['LEGACY_331'],v,'revision',bool(rev),'accepted',allow,'expected',ok,flush=True)
        assert allow==ok
