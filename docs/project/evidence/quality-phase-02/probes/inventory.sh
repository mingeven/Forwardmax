#!/bin/bash
set -eu
base=$(mktemp -d)
cd "$1"
for f in main metrics; do sed "s|/var/lib/forwardx-agent|$base/state|g" "$f.go" >"$base/$f.go"; done
mkdir "$base/state"
cat >"$base/window.go" <<'GO'
package main
import ("os";"fmt";"testing")
func TestQualityInventory(t *testing.T){
for i:=1;i<=513;i++ {
 path:=fmt.Sprintf("%s/port_%d",agentStateDir,10000+i)
 if err:=os.WriteFile(path+".rule",[]byte(fmt.Sprint(i)),0600);err!=nil{t.Fatal(err)}
 if err:=os.WriteFile(path+".fwtype",[]byte("fxp"),0600);err!=nil{t.Fatal(err)}
}
seen:=map[int]bool{}
// CURSOR
for i:=0;i<3;i++{
 states:=monitoringRuleStates()
 for _,s:=range states {seen[s.RuleID]=true}
 t.Logf("round=%d size=%d covered=%d",i,len(states),len(seen))
 if len(states)>512 {t.Error("budget exceeded")}
}
if len(seen)!=513{t.Error("tail never read")}
}
GO
if grep -q 'type monitoringCursor struct' monitoring.go; then sed -i 's|// CURSOR|var c monitoringCursor|;s/states:=monitoringRuleStates()/states,_:=c.window(monitoringRuleStates())/' "$base/window.go"; fi
printf '{"Replace":{"%s/main.go":"%s/main.go","%s/metrics.go":"%s/metrics.go","%s/window_quality_test.go":"%s/window.go"}}\n' "$PWD" "$base" "$PWD" "$base" "$PWD" "$base" >"$base/overlay.json"
go test -count=1 -run '^TestQualityInventory$' -overlay="$base/overlay.json" -v .
