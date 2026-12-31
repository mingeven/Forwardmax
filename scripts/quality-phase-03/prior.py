"""Use Phase II workload unmodified except the sampler signature and diagnostic timings/attribution."""
from pathlib import Path
import os

p = Path("docs/project/evidence/quality-phase-02/probes/load.go.txt")
s = p.read_text().replace("collectMonitoringSample(states)", "collectMonitoringSample(states,new(int))")
needle = "if strings.HasPrefix(f[1],"
assert s.count(needle)==1
s=s.replace(needle,'''if drops>0{
 role:="guard-backend"
 if strings.HasPrefix(f[1],"0400007F:")||strings.HasPrefix(f[1],"0500007F:"){role="fixture-echo"}
 for _,c:=range clients{
 if addr,ok:=c.LocalAddr().(*net.UDPAddr);ok&&strings.HasSuffix(f[1],fmt.Sprintf(":%04X",addr.Port)){role="fixture-client"}
 }
 for _,s:=range states{
 if strings.HasSuffix(f[1],fmt.Sprintf(":%04X",parseStatePort(s.Port)))&&(strings.HasPrefix(f[1],"0200007F:")||strings.HasPrefix(f[1],"0300007F:")){role="guard-entry"}
 }
 t.Logf("drop phase=%s inode=%s role=%s local=%s peer=%s queue=%s drops=%d",c.kind,f[9],role,f[1],f[2],f[4],drops)
 }
 '''+needle)
if os.environ.get("Q17")=="1":
    s=s.replace('"encoding/binary"', '"encoding/binary"; "encoding/json"')
    marker="data := enc.encode(sample)"
    assert s.count(marker)==1
    s=s.replace(marker, 'encodeStart:=time.Now(); '+marker).replace("cost := time.Since(sampleStart)", """
                elapsed:=time.Since(encodeStart)
                cost:=time.Since(sampleStart)
                raw,err:=json.Marshal(sample)
                if err!=nil{t.Fatal(err)}
                t.Logf("Q17 %s collectUs=%d encodeUs=%d raw=%d gzipB64=%d",c.kind,encodeStart.Sub(sampleStart).Microseconds(),elapsed.Microseconds(),len(raw),len(data))""")
Path(os.environ["D"],"prior_test.go").write_text(s)
