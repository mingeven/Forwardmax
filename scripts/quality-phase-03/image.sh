#!/bin/bash
# CI-only disposable derivative. No push, no release credentials.
set -euo pipefail
base=ghcr.io/mingeven/forwardmax@sha256:c12d1be2a11492a7bc3bce4dfb71afe5ae2afafb5849a1c76edcb68098c662d1
: "${RUNNER_TEMP:?}" "${GITHUB_SHA:?}"
dir=$(mktemp -d "$RUNNER_TEMP/quality.XXXXXXXX")
docker pull "$base"
docker run --rm --network none --entrypoint sha256sum "$base" /app/dist/agent/forwardx-runtime-linux-amd64 |
  grep '^232a3bd87722085d213f716358ead57ae08e64b903e35b7b520d2f4402547b41 '
pnpm install --frozen-lockfile
node esbuild.config.mjs
cp dist/index.js "$dir/"
cp scripts/quality-phase-03/runtime.go.txt "$RUNNER_TEMP/runtime.go"
for module in agent forwardx-fxp; do
  (
    cd "$module"
    printf '{"Replace":{"%s/quality_observe.go":"%s/runtime.go"}}\n' "$PWD" "$RUNNER_TEMP" > "$RUNNER_TEMP/overlay.json"
    CGO_ENABLED=0 go build -trimpath -overlay "$RUNNER_TEMP/overlay.json" -o "$dir/${module/agent/forwardx-agent}-linux-amd64" .
  )
done
cat >"$dir/Dockerfile" <<DOCKER
FROM $base
LABEL org.opencontainers.image.revision=$GITHUB_SHA
COPY index.js /app/dist/
COPY *-linux-amd64 /app/dist/agent/
DOCKER
(cd "$dir" && sha256sum index.js *-linux-amd64 && docker build -t quality:isolated .)
