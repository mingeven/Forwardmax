"""Reuse the archived DDL/rollback assertions with two IPv4 aliases and a real port pair."""
from pathlib import Path
import subprocess
base = Path('docs/project/evidence/quality-phase-02/probes/schema.mjs').read_text()
mark = 'if(c.name==="role"'
assert base.count(mark)==1
extra = """
          if(name==="hosts" && c.name==="clientEntryAddresses") return JSON.stringify({enabled:true,defaultIndex:1,
            entries:["192.0.2.11","192.0.2.12"].map(address=>({label:address,address,enabled:true}))});
          if(name==="forward_rules" && c.name==="sourcePort") return 19888;
          if(name==="forward_rules" && c.name==="targetPort") return 19889;
"""
verify = """
    const addresses = sql.prepare('select clientEntryAddresses from hosts').get().clientEntryAddresses;
    assert.deepEqual(JSON.parse(addresses).entries.map(x=>x.address),["192.0.2.11","192.0.2.12"]);
    assert.deepEqual(sql.prepare("select sourcePort,targetPort from forward_rules").get(),{sourcePort:19888,targetPort:19889});
    console.log(JSON.stringify({addresses,ports:[19888,19889]}));
"""
script=base.replace(mark,extra+mark).replace('    sql.close(); reverted.close();',verify+'    sql.close(); reverted.close();')
assert verify in script
subprocess.run(['node','--import','tsx','--input-type=module'],input=script,text=True,check=True)
