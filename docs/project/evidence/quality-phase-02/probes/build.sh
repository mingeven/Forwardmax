#!/bin/bash
set -eu
mkdir -p "$D/bin"
for m in forwardx-fxp agent; do
  (cd "$m"
   go mod verify
   for arch in amd64 arm64; do CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -o "$D/bin/$m-$arch" .; file "$D/bin/$m-$arch"; done
   go vet ./...
   printf 'vet ok %s\n' "$m")
done
(cd "$D/bin"; sha256sum *)
