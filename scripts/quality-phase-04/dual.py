"""Exercise an actual FXP binary. Only launch with dual.sh."""
import json, os, pathlib, secrets, socket, struct, subprocess, sys, tempfile, threading, time

def udp(ip,port):
    s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
    s.bind((ip,port))
    return s

def client():
    src,ips,count=sys.argv[2],json.loads(sys.argv[3]),int(sys.argv[4])
    with udp(src,0) as u:
        if len(ips)==1:
            u.connect(tuple(ips[0]))
        received=set()
        peers={}
        mismatches=0
        def listen():
            nonlocal mismatches
            u.settimeout(.5)
            while True:
                try:
                    data,addr=u.recvfrom(2048)
                except (TimeoutError,ConnectionRefusedError):
                    return
                i=struct.unpack_from("!I",data)[0]
                peer="%s:%d"%addr
                peers[peer]=peers.get(peer,0)+1
                if i>=count or addr!=tuple(ips[i%len(ips)]) or data!=struct.pack("!I",i)+bytes(1246):
                    mismatches+=1
                else:
                    received.add(i)
                if len(received)==count:
                    return
        reader=threading.Thread(target=listen)
        reader.start()
        t=time.monotonic()
        for i in range(count):
            if i%7==0:time.sleep(max(0,t+i/700-time.monotonic()))
            data=struct.pack("!I",i)+bytes(1246)
            if len(ips)==1:u.send(data)
            else:u.sendto(data,tuple(ips[i%len(ips)]))
        reader.join()
        print(json.dumps(dict(sent=count,received=len(received),wrong=mismatches,peers=peers)))

if sys.argv[1]=="client":
    client()
    sys.exit(0)

binfile,ns=sys.argv[1:]
assert len(os.popen("ip -o link show").readlines())==3
assert os.readlink("/proc/self/ns/net")!=os.readlink("/proc/"+ns+"/ns/net")
sink=udp("10.74.1.1",31000)
echoes=invalid=0
def echo():
    global echoes,invalid
    while True:
        data,addr=sink.recvfrom(2048)
        if len(data)!=1250:
            # Count unexpected frames, but never reflect them back into a loop.
            invalid+=1
            continue
        sink.sendto(data,addr)
        echoes+=1

threading.Thread(target=echo,daemon=True).start()
failed=0
with tempfile.TemporaryDirectory() as d:
    children=[]
    def spawn(role,port,upstream="",fixed=""):
        obj=dict(role=role,transportVersion="v1",tunnelId=10,ruleId=1,protocol="udp",
                 listenPort=port,listenHost=fixed,key=key,targetIp="10.74.1.1",targetPort=31000,
                 udpTargets=[dict(ruleId=1,targetIp="10.74.1.1",targetPort=31000)])
        if upstream:obj.update(exitHost=upstream,exitPort=22001 if port==21003 else 22000)
        if role=="relay":obj.update(relayExitHost="10.74.2.11",relayExitPort=22000,relayKey=key)
        path=pathlib.Path(d,str(port))
        path.write_text(json.dumps(obj))
        children.append(subprocess.Popen([binfile,"-config",str(path)]))
    def check(case,src,ips,n):
        global failed
        before,bad=echoes,invalid
        cmd=[sys.executable,__file__,"client",src,json.dumps(ips),str(n)]
        if src!="127.0.0.1":cmd=["nsenter","--net=/proc/"+ns+"/ns/net","--"]+cmd
        result=json.loads(subprocess.check_output(cmd,timeout=10))
        result.update(case=case,echoed=echoes-before,invalid=invalid-bad)
        print(json.dumps(result),flush=True)
        if result["invalid"] or result["echoed"]!=n or result["received"]!=n or result["wrong"]:failed+=1
    try:
        key=secrets.token_hex(32)
        spawn("exit",22000)
        spawn("entry",21000,"10.74.2.1")
        spawn("entry",21001,"10.74.2.11")
        spawn("entry",21002,"10.74.2.1","127.0.0.1")
        spawn("relay",22001)
        spawn("entry",21003,"10.74.1.11")
        time.sleep(.5)
        assert all(p.poll() is None for p in children)
        check("primary","10.74.1.2",[["10.74.1.1",21000]],210)
        check("secondary","10.74.1.2",[["10.74.1.11",21000]],2100)
        check("second-nic","10.74.2.2",[["10.74.2.11",21000]],2100)
        check("same-client","10.74.1.2",[["10.74.1.1",21000],["10.74.1.11",21000]],2100)
        check("dnat","10.74.1.2",[["198.18.3.200",25000]],210)
        check("secondary-exit","10.74.1.2",[["10.74.1.1",21001]],210)
        check("fixed","127.0.0.1",[["127.0.0.1",21002]],210)
        check("relay","10.74.2.2",[["10.74.2.11",21003]],210)
    finally:
        for p in children:p.terminate()
        for p in children:p.wait(timeout=5)
sys.exit(int(failed>0))
