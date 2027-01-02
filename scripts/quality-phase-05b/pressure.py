"""Private namespace only. Use release assets checked by peers.sh. No real destinations."""
import json,os,secrets,socket,struct,subprocess,sys,tempfile,threading,time
from pathlib import Path
from contextlib import ExitStack
assert socket.if_nameindex()==[(1,'lo')]
root=Path(os.environ['D'])
pin=sorted(os.sched_getaffinity(0))
assert len(pin)>=4
bind='127.0.0.4'
def echo(s):
    conn,_=s.accept()
    with conn:
        while True:
            data=conn.recv(4096)
            if not data:return
            conn.sendall(data)
def datagrams(s):
    while True:
        pkt,a=s.recvfrom(2048)
        s.sendto(pkt,a)
def close(p):
    if p.poll() is None:p.terminate()
    p.wait(timeout=6)
def resources(p):
    d=Path('/proc',str(p.pid))
    return [int((d/'statm').read_text().split()[1])*os.sysconf("SC_PAGE_SIZE"),len(list((d/'fd').iterdir()))]
def trial(old,new):
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        def sock(kind):
            s=stack.enter_context(socket.socket(socket.AF_INET,kind))
            s.settimeout(3)
            return s
        tcp=sock(socket.SOCK_STREAM)
        udp=sock(socket.SOCK_DGRAM)
        tcp.bind((bind,31000)); tcp.listen()
        udp.bind((bind,31000)); udp.settimeout(None)
        for fn,arg in [(echo,tcp),(datagrams,udp)]:threading.Thread(target=fn,args=(arg,),daemon=True).start()
        key=secrets.token_hex(32)
        children=[]
        def start(*args):
            p=subprocess.Popen(['taskset','-c',','.join(map(str,pin[:2])),*args],stdout=subprocess.DEVNULL)
            stack.callback(close,p)
            return p
        for version,role in [(new,'exit'),(old,'entry')]:
            target=dict(ruleId=1,targetIp=bind,targetPort=31000)
            cfg=dict(role=role,transportVersion="v1",tunnelId=10,protocol="both",key=key,
                     listenPort=22000,udpTargets=[target],**target)
            if role=='entry':cfg.update(listenPort=21000,exitHost='127.0.0.1',exitPort=22000)
            path=Path(tmp,role)
            path.write_text(json.dumps(cfg))
            children.append(start(root/version/'plain','-config',path))
        time.sleep(.45)
        addr=('127.0.0.1',21000)
        c=sock(socket.SOCK_STREAM);c.connect(addr)
        u=sock(socket.SOCK_DGRAM);u.connect(addr)
        seen=set()
        def read():
            while True:
                try:d=u.recv(2048)
                except (TimeoutError,OSError):return
                seen.add(struct.unpack('!I',d[:4])[0])
        threading.Thread(target=read,daemon=True).start()
        seq=0
        for phase,ticks in [('before',100),('overload',300),('recovered',150)]:
            ps=[start(sys.executable,'scripts/quality-phase-04/contend.py') for _ in range(4)] if phase=='overload' else []
            first=seq
            started=time.monotonic()
            times=[];res=[]
            for i in range(ticks):
                time.sleep(max(0,started+i*.01-time.monotonic()))
                for _ in range(12 if ps else 7):
                    u.send(struct.pack('!I',seq)+bytes(1246));seq+=1
                if i%5==0:
                    packet=struct.pack('!I',seq)
                    t=time.monotonic()
                    c.sendall(packet)
                    assert c.recv(4,socket.MSG_WAITALL)==packet
                    times.append(round(1e6*(time.monotonic()-t)))
                if i%50==0:res.append([resources(p) for p in children])
            elapsed=time.monotonic()-started
            for p in ps:close(p)
            time.sleep(.4)
            missed=[i for i in range(first,seq) if i not in seen]
            print(json.dumps(dict(entry=old,exit=new,phase=phase,seconds=elapsed,sent=seq-first,
                  missing=missed,tcpSamples=len(times),maxUs=max(times),rssFd=res,cpus=pin[:2])),flush=True)
            if missed and not ps: raise RuntimeError("non-injected loss")
trial(*sys.argv[1:3])
