#!/bin/bash
set -u
run(){
  out=$1;shift
  "$@" >"$D/after/$out" 2>&1; echo "$out status=$?"; tail -6 "$D/after/$out"
}
run ops bash scripts/test-operations-332.sh
run panel node --import tsx --test --test-concurrency=2 server/{scheduledTask,agentCrypto,monitoringEncoding,agentTrafficRoute,trafficAccountingBatch,agentInstallScripts,dashboardTrafficIdentity,agentGuardRecovery}.test.ts server/smartBalancing/*.test.ts
run tsc env NODE_OPTIONS=--max-old-space-size=6144 node_modules/.bin/tsc --noEmit --pretty false -p tsconfig.json
run recovery bash scripts/test-lab-recovery.sh
run maintenance bash scripts/test-lab-maintenance.sh
run script bash scripts/test-forwardmax-ops.sh
