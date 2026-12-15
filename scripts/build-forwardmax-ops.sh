#!/usr/bin/env bash
# Pack the reviewed CLI and its templates. Downloaded releases are data, never root scripts.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
payload=$(tar --format=ustar --mtime=@0 --owner=0 --group=0 --mode=0600 -cf - \
  scripts/{install-forwardmax-lab,forwardmax-delivery}.sh \
  scripts/lib/forwardmax-{lab-host.sh,lab-proxy.sh,release.py,cleanup.py,recovery.py} \
  deploy/lab-panel.* | gzip -n | base64 -w0)
head -n 2 scripts/forwardmax.sh
printf "payload='%s'\n" "$payload"
tail -n +3 scripts/forwardmax.sh
