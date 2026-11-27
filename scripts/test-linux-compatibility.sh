#!/usr/bin/env bash
set -euo pipefail

bundle="${1:?Pass the verified compatibility bundle directory}"
expected_os="${2:?Pass the expected distribution ID}"
expected_version="${3:?Pass the expected distribution version}"
arch="${4:?Pass the expected architecture}"

source /etc/os-release
if [[ "$ID" != "$expected_os" || "$VERSION_ID" != "$expected_version" ]]; then
  printf 'Expected %s %s, found %s %s\n' "$expected_os" "$expected_version" "$ID" "$VERSION_ID" >&2
  exit 1
fi
case "$(uname -s):$(uname -m):$arch" in
  Linux:x86_64:amd64|Linux:aarch64:arm64) ;;
  *) printf 'Unexpected architecture %s for %s\n' "$(uname -m)" "$arch" >&2; exit 1 ;;
esac
printf 'Testing %s %s / %s container userland on Linux kernel %s\n' "$ID" "$VERSION_ID" "$arch" "$(uname -r)"

cd "$bundle"
sha256sum --check SHA256SUMS
"./forwardx-agent-linux-$arch" -h
"./forwardx-fxp-linux-$arch" -h
runtime_version="$("./forwardx-runtime-linux-$arch" -V)"
printf '%s\n' "$runtime_version"
grep -Fq "linux/$arch)" <<< "$runtime_version"

export FORWARDX_TEST_GOST_BINARY="$PWD/forwardx-runtime-linux-$arch"
export FORWARDX_SPEED_RUNTIME_TEST_BIN="$FORWARDX_TEST_GOST_BINARY"
export FORWARDX_SPEED_FXP_TEST_BIN="$PWD/forwardx-fxp-linux-$arch"
export FORWARDX_SPEED_FIXTURES_DIR="$PWD/fixtures"

for mode in tls wss mtls tcp v1 v3; do
  for protocol in tcp udp; do
    test -s "fixtures/$mode-$protocol.json"
  done
done

tests=(
  TestLinkSpeedActualRuntimePaths
  TestLinkSpeedTCPTraversesEveryHopAndReportsReceiverBytes
  TestGostRealRuntimeAddAndPortConflictPreserveEstablishedConnections
  TestGuardNativeTrafficCountsLiveTCP
  TestGuardNativeTrafficCountsLiveUDP
  TestAgentInstallationPersistsAcrossRestartAndTokenChange
  TestPersistedRestoreRechecksSnapshotsBeforeStarting
  TestRuntimeStopPreservesSnapshotsUntilExplicitRemoval
  TestManagedConfigRollbackRestoresPreviousContent
  TestCountingChainStateRestoresOnlyWithinTheSameSystemBoot
  TestNativeTrafficBaselinePersistsAcrossRetryAndAgentRestart
  TestPostNegotiatesChallengeAuthAndRetriesWithoutClockSync
  TestChallengeFetchFailureFallsBackToV1
  TestPostRefreshesCachedChallengesAfterPanelRestart
  TestChallengeEndpointRollbackClearsCapability
)
test_pattern="$(IFS='|'; printf '%s' "${tests[*]}")"
output="$(mktemp)"
trap 'rm -f -- "$output"' EXIT
./agent.test -test.v -test.timeout=3m -test.run "^($test_pattern)$" | tee "$output"

for test_name in "${tests[@]}"; do
  grep -Fq -- "--- PASS: $test_name (" "$output"
done
for mode in tls wss mtls tcp v1 v3; do
  for protocol in tcp udp; do
    grep -Fq -- "--- PASS: TestLinkSpeedActualRuntimePaths/$mode-$protocol.json (" "$output"
  done
done
