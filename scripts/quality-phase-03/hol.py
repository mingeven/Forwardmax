"""Create ONLY an ephemeral Go overlay to inject a slow Guard session setup."""
import json, os
from pathlib import Path
d=Path(os.environ["D"])
src=Path("agent/main.go").resolve()
old='net.DialTimeout("udp4", net.JoinHostPort(s.rule.TargetIP, strconv.Itoa(s.rule.TargetPort)), 10*time.Second)'
text=src.read_text()
assert text.count(old)==1
(d/"delay.go").write_text(text.replace(old,old[:-1].replace("net.DialTimeout","delayedDial3")+",clientAddr)"))
(d/"hol.json").write_text(json.dumps({"Replace":{
    str(src):str(d/"delay.go"),str(src.with_name("hol_test.go")):str(Path(__file__).with_name("hol.txt").resolve())}}))
