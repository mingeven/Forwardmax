#!/bin/bash
set -u
cd agent
export FORWARDX_TEST_GOST_BINARY=/tmp/fmaudit/forwardx-runtime-linux-amd64 FORWARDX_SPEED_FIXTURES_DIR="$D/speed" FORWARDX_SPEED_RUNTIME_TEST_BIN=/tmp/fmaudit/forwardx-runtime-linux-amd64 FORWARDX_SPEED_FXP_TEST_BIN="$D/bin/forwardx-fxp-amd64"
go test -race -timeout=180s -count=1 -v -run '^Test(Monitoring|Guard|ProtocolGuard|TCPingReport|GOSTNativeTraffic|WireGuardUDPProxy|IPLimit|AgentAuthProof|TrafficState|Failover|RelayTCP|QualityIPv4|SpeedIPv4|LegacyCleanup|ManagedPortCleanup|IptablesTargetCleanup|Persisted|ManagedConfig|GostIncremental|GostRetirement|FXPTransition|AuthProof|AgentHTTP|UpgradeProxy|TCPingCounters|NetworkTargetDNSCache)' . >$D/after/agent 2>&1
go test -race -count=1 -v ./httpsproxy >$D/after/https 2>&1
go test -race -timeout=120s -count=1 -v -run '^TestLinkSpeedActualRuntimePaths$' . >$D/after/speed 2>&1
grep -E '^ok|^--- (FAIL|SKIP)' $D/after/{agent,https,speed}
