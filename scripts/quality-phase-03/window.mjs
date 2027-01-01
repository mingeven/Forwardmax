// Runs only inside the existing synthetic 4-node lab.
import net from "node:net";
import dgram from "node:dgram";
import fs from "node:fs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";

const size = 1250;
const read = p => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
export function hostStats(pid, readFile = read) {
  const root = "/proc/"+pid+"/net/";
  const snmp = readFile(root+"snmp").trim().split("\n");
  const totals = {};
  for (let i=0;i<snmp.length-1;i+=2) {
    if (!/^(Tcp|Udp):/.test(snmp[i])) continue; // UdpLite repeats the UDP field names.
    const values=snmp[i+1].split(/ +/);
    snmp[i].split(/ +/).forEach((key,j)=>{
      if (["RetransSegs","InErrors","RcvbufErrors","SndbufErrors","OutDatagrams","InDatagrams"].includes(key)) totals[key]=Number(values[j]);
    });
  }
  for (const key of ["tcp","udp"]) {
    let tx=0,rx=0,drops=0,largest=0;
    for(const line of readFile(root+key).trim().split("\n").slice(1)){
      const f=line.trim().split(/ +/);
      const [a,b]=f[4].split(":").map(x=>parseInt(x,16));
      tx+=a; rx+=b; largest=Math.max(largest,b);
      if(key==="udp")drops+=Number(f.at(-1));
    }
    totals[key]=[tx,rx,largest,drops];
  }
  return totals;
}
function histogram(){
  const hist = new Uint32Array(20001); let count=0;
  return {
    add(us){hist[Math.min(hist.length-1,Math.max(0,Math.ceil(us/10)))]++;count++;},
    values(){return [.50,.95,.99].map(q=>{
      let n=0;
      if (!count) return null;
      return 10*hist.findIndex(v=>(n+=v)>=count*q);
    });}
  };
}
async function connect(rule,address) {
  const udp=rule.index%2===1;
  const opts={host:rule.entry.ip,port:rule.sourcePort,localAddress:address,family:4};
  assert(net.isIPv4(opts.host)&&net.isIPv4(address));
  const s=udp?dgram.createSocket("udp4"):net.connect(opts);
  if(udp){
    s.bind(0,address); await once(s,"listening");
    s.connect(opts.port,opts.host); await once(s,"connect");
  }else{
    s.setNoDelay(true);
    s.setTimeout(2500,()=>s.destroy(new Error("connect timeout")));
    await once(s,"connect"); s.setTimeout(0);
  }
  const cuts=[];
  const x={index:rule.index,source:rule.source,udp,tx:0,rx:0,dup:0,errors:0,breaks:0,invalid:0};
  const seen=new Uint8Array(1300000), latency=histogram(), jitter=histogram();
  let carry=Buffer.alloc(0),last=null,ended=false;
  s.on("close",()=>{ if(!ended)x.breaks++; });
  s.on("error",()=>{x.errors++;});
  s.on(udp?"message":"data",chunk=>{
    let b=carry.length ? Buffer.concat([carry,chunk]) : chunk;
    if(udp && b.length!==size){x.invalid++;return;}
    while(b.length>=size){
      const seq=b.readUInt32BE(0), rtt=(performance.now()-b.readDoubleBE(4))*1000;
      if(seq>=x.tx || b.readUInt32BE(12)!==rule.index)x.invalid++;
      else if(seen[seq])x.dup++;
      else {
        seen[seq]=1;x.rx++;latency.add(rtt);
        if(last!==null) jitter.add(Math.abs(rtt-last));
        last=rtt;
      }
      b=b.subarray(size);
    }
    carry=b;
  });
  return {
    x, send(){
      if(s.destroyed || (!udp && s.writableNeedDrain)) return false;
      const b=Buffer.alloc(size);b.writeUInt32BE(x.tx++);b.writeDoubleBE(performance.now(),4);b.writeUInt32BE(x.index,12);
      if(udp)s.send(b);else s.write(b);
      return true;
    },
    cut(){cuts.push(x.tx);},
    report:()=>({...x,...(cuts.length?{cuts,delivered:cuts.map((begin,i)=>seen.subarray(begin,cuts[i+1]??x.tx).reduce((a,b)=>a+b,0))}:{}),missing:x.tx-x.rx,rttUs:latency.values(),jitterUs:jitter.values()}),
    close(){ended=true;if(udp)s.close();else s.destroy();}
  };
}

export async function measure({lab,rules,evidence,readings,snapshot,docker,retry,rpc,post,admin,roundTripUDP}){
  const seconds=Number(process.env.FORWARDMAX_QUALITY_WINDOW);
  assert([600,900].includes(seconds));
  const links=[];
  let timer;
  const sample=async elapsed=>{
    const res=await lab.resources(),kernel={};
    for(const [key,rows] of Object.entries(res.processes)){
      kernel[key]=hostStats(rows[0].pid);
      for(const row of rows){
        const ns=read("/proc/"+row.pid+"/status").match(/^NSpid:\s+(.+)$/m)?.[1].trim().split(/\s+/).at(-1);
        const prefix="/proc/"+row.pid+"/root/tmp/qa-"+ns;
        const data=read(prefix);
        if(data)row.go=JSON.parse(data);
        const cmd=read("/proc/"+row.pid+"/cmdline");
        if(cmd.includes("phase031-exit-probe"))row.name="echo";
      }
    }
    if (process.env.FORWARDMAX_QUALITY_SPLIT==="1") {
      res.isolated=(await import("../quality-phase-04/observe.mjs")).fixtures(res.processes);
      // Echo containers share the exit network namespace. Never sum their kernel counters twice.
      for (const key of Object.keys(kernel)) if (/-echo[12]$/.test(key)) delete kernel[key];
    }
    const p=process.resourceUsage();
    evidence("window-sample",{elapsed,client:{cpuUs:p.userCPUTime+p.systemCPUTime,rss:process.memoryUsage().rss,fd:fs.readdirSync("/proc/self/fd").length},res,kernel,
      traffic:links.map(l=>[l.x.tx,l.x.rx,l.x.breaks,l.x.errors])});
  };
  try {
    for(const r of rules.slice(0,24)){
      await retry(()=>roundTripUDP(r,lab.clientAddress),50);
      links.push(await retry(()=>connect(r,lab.clientAddress),20));
    }
    const before=await readings();
    await post("auth.logout",{});
    await sample(0);
    const start=performance.now(), due=links.map(()=>0);
    let prev=start,lagMax=0,throttle=0;
    const boundaries=process.env.FORWARDMAX_QUALITY_SPLIT==="1"?[0,120,150,185,225,295,340]:[];
    timer=setInterval(()=>{
      const now=performance.now(), dt=now-prev;
      if(now-start>=seconds*1000)return;
      while(boundaries.length && now-start>=boundaries[0]*1000){
        boundaries.shift();
        for (const link of links) link.cut();
      }
      prev=now;lagMax=Math.max(lagMax,dt);
      for(const [i,l] of links.entries()){
        const mbps=now-start>=120000 && now-start<150000 && i<12?12:(seconds===600?7:3.5);
        due[i]+=dt*mbps/10;
        if(due[i]>50){throttle+=Math.floor(due[i]-50);due[i]=50;}
        while(due[i]>=1 && l.send())due[i]--;
      }
    },4);
    let restart=false,reconnected=false,next=30,churn=0,churnFailed=0;
    while(performance.now()-start<seconds*1000){
      const elapsed=(performance.now()-start)/1000;
      if(!restart&&elapsed>=190){
        restart=true;
        await docker("restart",lab.panel);await retry(()=>rpc("setup.status"),45);
        evidence("panel-restart",{elapsed});
      }
      if(!reconnected&&elapsed>=300){
        await lab.reconnect(lab.entry[1],()=>wait(15000));
        reconnected=true;
        evidence("entry-control-reconnected",{elapsed});
      }
      if(elapsed>=next){
        await sample(elapsed);next+=30;
        const r=rules[24];
        for(let k=0;k<4;k++){
          try{
            const c=await connect(r,lab.clientAddress);
            c.send();await wait(50);if (c.x.rx===1)churn++;else churnFailed++;c.close();
          } catch {churnFailed++;}
        }
      }
      await wait(200);
    }
    clearInterval(timer);
    const actualMs=performance.now()-start;
    await wait(2000);
    const after=await readings();
    const flows=links.map(l=>{
      const r=rules[l.x.index], key=l.x.udp?"udp":"tcp";
      const b=before[r.exitIndex][r.index],a=after[r.exitIndex][r.index];
      return {...l.report(),exitReceived:a[key+"Bytes"]-b[key+"Bytes"],exitSent:a[key+"Sent"]-b[key+"Sent"]};
    });
    evidence("flow-results",{seconds,actualMs,lagMax,throttle,flows,churn,churnFailed});
    await sample(seconds);
    await post("auth.login",admin);
    await retry(async()=>{
      const {hosts}=await rpc("monitoring.snapshot",{view:"hosts"});
      assert(lab.nodes.every(n=>hosts.some(h=>h.id===n.id&&h.online)));
    },40);
    const rows=(await snapshot()).rules;
    evidence("after-reconnect",{hosts:4,rows:rows.filter(r=>rules.slice(0,24).some(x=>x.id===r.id)).map(({id,source,status,rx,tx})=>({id,source,status,rx,tx}))});
    for(const l of links)l.close();
    links.length=0;
    await wait(16000);
    await sample(seconds+16);
    assert(actualMs>=seconds*1000 && restart && reconnected);
    assert(flows.every(f=>f.breaks===0 && f.invalid===0 && !f.dup && !f.errors && f.tx>0 && f.rx===f.tx && f.exitReceived===size*f.tx && f.exitSent===size*f.tx),"sequence or accounting discrepancy");
    assert.equal(churnFailed,0);
  }finally{
    clearInterval(timer);
    for(const l of links)l.close();
  }
}
