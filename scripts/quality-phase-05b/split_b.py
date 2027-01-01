import os
from pathlib import Path
import socket
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'quality-phase-05a'))
import split

# Identical cgroup limits. Reserve processor 3 for the one unmodified-size echo socket.
if socket.if_nameindex()!=[(1,'lo')] or not set(range(4)).issubset(os.sched_getaffinity(0)):
    raise RuntimeError('fixture needs isolated loopback and 4 logical processors')
split.HERE=Path(__file__).resolve()
if len(sys.argv)==2:
    old_sample=split.sample
    def sample(groups):
        # The observer and its wire reader use CPU 0, as does the source in its own cgroup.
        for pid in (groups['observer']/'cgroup.procs').read_text().split():
            for task in Path('/proc',pid,'task').iterdir():
                try: os.sched_setaffinity(int(task.name),{0})
                except ProcessLookupError: pass
        try:
            return old_sample(groups)
        finally:
            os.sched_setaffinity(0,{0,1,2,3})
    split.sample=sample
    split.main()
else:
    os.sched_setaffinity(0,{'source':{0},'fxp':{1,2},'echo':{3}}[sys.argv[2]])
    split.child(*sys.argv[2:])
