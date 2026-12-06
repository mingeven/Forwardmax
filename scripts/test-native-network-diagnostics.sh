#!/usr/bin/env bash
set -euo pipefail
work=${1:?required test build directory}
build="$work/network-diagnostics.test"
(cd agent && go test -c -o "$build" .)
ns="fmx-diag-${GITHUB_RUN_ID:-$$}"
sudo ip netns add "$ns"
trap 'sudo ip netns del "$ns"' EXIT
sudo ip -n "$ns" link set lo up
sudo ip -n "$ns" link add fmx-uplink type veth peer name fmx-peer
sudo ip -n "$ns" link add fmx-down type veth peer name fmx-unused
sudo ip -n "$ns" address add 198.18.10.2/24 dev fmx-uplink
sudo ip -n "$ns" link set fmx-uplink up
sudo ip -n "$ns" link set fmx-peer up
sudo ip -n "$ns" route add default via 198.18.10.1 dev fmx-uplink
sudo ip -n "$ns" route add 198.18.10.0/24 dev fmx-uplink table 200
sudo ip -n "$ns" rule add from 198.18.10.2 lookup 200
sudo ip netns exec "$ns" env FORWARDMAX_DIAGNOSTIC_NAMESPACE=1 "$build" -test.v -test.run '^TestNativeNetworkDiagnosticsNamespace$'
