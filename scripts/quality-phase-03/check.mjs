// Offline trace checks. These check the evidence, including failures.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {hostStats} from "./window.mjs";

const sample=hostStats(123,p=>p.endsWith("snmp")
  ? "Tcp: RetransSegs\nTcp: 2\nUdp: InErrors RcvbufErrors\nUdp: 500 400\nUdpLite: InErrors RcvbufErrors\nUdpLite: 0 0\n"
  : "");
assert.equal(sample.RetransSegs,2);
assert.equal(sample.RcvbufErrors,400);
assert.equal(sample.InErrors,500);
console.log("parser fixture",sample);

const input=name=>readFileSync(new URL("../../docs/project/evidence/quality-phase-03/"+name,import.meta.url));
for(const seconds of [600,900]){
  const rows=gunzipSync(input("window"+seconds+".jsonl.gz")).toString().trim().split("\n").map(line=>JSON.parse(line));
  const one=label=>rows.find(row=>row.stage===label);
  assert.equal(one("result").result,"failed");
  assert.equal(one("configured").rules.length,120);
  assert.equal(one("after-reconnect").hosts,4);
  assert.ok(one("panel-restart")&&one("entry-control-reconnected"));
  const end=one("flow-results");
  assert.ok(end.actualMs>=seconds*1000);
  assert.equal(end.flows.length,24);
  const summary=JSON.parse(input("summary"+seconds+".json"));
  let deficit=0;
  for(const [key,a] of Object.entries(summary.flows)){
    const f=end.flows.filter(f=>(f.udp?"udp/":"tcp/")+f.source===key);
    assert.equal(f.length,4);
    assert.equal(a.beforeEcho+a.echoGap+a.afterEcho,f.reduce((sum,x)=>sum+x.missing,0));
    deficit+=a.missing;
  }
  const samples=rows.filter(row=>row.stage==="window-sample"&&row.elapsed<=seconds);
  const gaps=[];
  for(const [j,s] of samples.slice(1).entries()){
    s.traffic.forEach((flow,i)=>{if(flow[1]<=samples[j].traffic[i][1])gaps.push([s.elapsed,i]);});
  }
  console.log({seconds,deficit,churnFailed:end.churnFailed,nonIncreasingReceives:gaps,verdict:summary.verdict.result});
  assert.equal(deficit,seconds===600?5020:37);
}
