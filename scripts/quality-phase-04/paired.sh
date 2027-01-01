#!/bin/bash
# Build the Phase III overlay on both trees (including concurrency=24 for the baseline).
set -euo pipefail
for run in {1..5}; do
 for version in before final; do
  GOMAXPROCS=2 unshare -Urn bash -ec 'ip link set lo up; exec "$1" -test.v -test.timeout 25s -test.run "^TestOutage3$"' _ "${D:?}/$version/agent.test" >> "${P:?}/q13-paired-$version.txt"
 done
done
gzip -n "$P"/q13-paired-*.txt
