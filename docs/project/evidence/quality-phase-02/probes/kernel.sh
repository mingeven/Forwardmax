#!/bin/bash
set -euo pipefail
# Never execute firewall commands outside a fresh user/network namespace.
: "${D:?}"
node --import tsx --input-type=module -e 'import {buildIptablesTransitionCleanupCmds as clean} from "./server/agentActionCommands.ts"; console.log(clean({id:42,sourcePort:22022,protocol:"both",targetIp:"192.0.2.1",targetPort:443}).join("\n"))' > "$D/clean.sh"
unshare -Urn bash -euc '
export XTABLES_LOCKFILE="$D/lock"
ip link set lo up
iptables -t nat -A PREROUTING -p tcp --dport 22022 -j DNAT --to-destination 192.0.2.1:443
for label in fwx-port-rule-420-22022 fwx-port-rule-42-22022-other fwx-port-rule-42-22022; do
 iptables -t nat -A PREROUTING -p tcp --dport 22022 -m comment --comment "$label" -j DNAT --to-destination 192.0.2.1:443
done
iptables -t nat -S PREROUTING | tee "$D/all"
bash -e "$D/clean.sh"
iptables -t nat -S PREROUTING | tee "$D/rest"
grep -v "fwx-port-rule-42-22022\"\? -j" "$D/all" | diff - "$D/rest"
echo PASS'
