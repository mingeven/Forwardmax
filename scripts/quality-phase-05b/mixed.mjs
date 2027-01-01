// Called only from the disposable 331 -> 334 fixture. The original node is already upgraded.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {writeFileSync} from "node:fs";
import net from "node:net";
import {once} from "node:events";
import {setTimeout as sleep} from "node:timers/promises";
import {retry} from "../phase031-workload.mjs";
export async function mixed({rpc,origin,file,address,launch,baseline,arch,query,docker,agentIP,caddy,networkIP,controlRequests}){
  const socket=net.createConnection({family:4,host:agentIP,port:19888});
  socket.setTimeout(60000,()=>socket.destroy());
  await once(socket,"connect");
  let ack=0;
  const ping=async()=>{
    assert.ok(!socket.destroyed);
    const pending=once(socket,"data");
    socket.write(Buffer.from([++ack]));
    const [msg]=await pending;
    assert.deepEqual(msg,Buffer.from([ack]));
  };
  try{
    await ping();
    const {key}=await rpc("agentTokens.configureDiscovery",{enabled:true});
    const response=await fetch(origin+"/api/agent/discover",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+key},
      body:JSON.stringify({registrationId:randomBytes(32).toString("hex"),hostname:"old-batch"})});
    assert.ok(response.ok);
    const {token}=await response.json();
    await rpc("agentTokens.configureDiscovery",{enabled:false});
    writeFileSync(file("old.json"),JSON.stringify({token,panelUrl:"https://ops.fixture.test"}),{mode:0o600});
    const old=launch("old","--add-host","ops.fixture.test:"+address,"-v",file("ca.crt")+":/tmp/root.crt:ro","-v",file("old.json")+":/tmp/old.json:ro",
       "-e","SSL_CERT_FILE=/tmp/root.crt","--entrypoint","/app/dist/agent/forwardx-agent-linux-"+arch,baseline,"-config","/tmp/old.json");
    const oldIP=networkIP(old);
    const oldRequests=()=>docker("exec",caddy,"cat","/tmp/requests.log").split("\n").filter(Boolean).map(x=>JSON.parse(x))
      .filter(e=>e.status===200 && e.request?.remote_ip===oldIP && e.request.method==="POST" && /^\/api\/sync(?:\?|$)/.test(e.request.uri)).length;
    const versions=()=>query('SELECT "agentVersion" AS v FROM hosts WHERE "lastHeartbeat" IS NOT NULL').map(r=>r.v).sort();
    await retry(()=>{assert.deepEqual(versions(),["2.2.232","2.2.234"]);assert.ok(oldRequests()>0);},40,750);
    await ping();
    docker("stop","-t","1",caddy);
    for(let i=0;i<6;i++){await sleep(1000);await ping();}
    docker("start",caddy);
    const counts=await retry(()=>[controlRequests(),oldRequests()],20,500);
    await retry(()=>{assert.ok(controlRequests()>counts[0] && oldRequests()>counts[1]);},55,750);
    await ping();
    docker("restart","-t","1",old);
    await retry(()=>assert.ok(oldRequests()>counts[1]+1),40,750);
    await ping();
    return {versions:versions(),sameStreamEchoes:ack,oldSync:oldRequests(),newSync:controlRequests(),privateControlRestart:true};
  }finally{socket.destroy();}
}
