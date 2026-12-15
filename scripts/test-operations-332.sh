#!/usr/bin/env bash
set -euo pipefail
node scripts/check-versions.mjs
node --import tsx --test --test-concurrency=3 \
  server/{operationsUpgrade,operationsFeatures,hostGeo,hostMultiIp,hostDdns,forwardGroupDdns,hostTrafficPolicy,hostTrafficShutdown,forwardGroupRename,tunnelExitStrategy,portEntryGroup,panelAgentCompatibility,legacyForwarding,managementPermissions,databaseTransaction,ruleResourceAuthorization,httpsProxyPhase02,monitoringLive,monitoringSchema,agentRuntimeRecovery}.test.ts \
  client/src/components/rules/RuleEntryAddresses.test.tsx
