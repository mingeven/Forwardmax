#!/usr/bin/env bash
set -euo pipefail
umask 077

# Maintains an initialized Forwardmax lab without rewriting its reverse proxy.
[[ $# == 2 ]] || { echo "Usage: sudo bash $0 IMAGE_DIGEST SOURCE_COMMIT" >&2; exit 2; }
(( EUID == 0 )) || { echo "Run with sudo." >&2; exit 1; }
image="$1"
revision="$2"
[[ "$image" =~ ^ghcr\.io/mingeven/forwardmax@sha256:[a-f0-9]{64}$ && "$revision" =~ ^[a-f0-9]{40}$ ]] ||
  { echo "Use the Forwardmax image digest and source commit published together in the release manifest." >&2; exit 1; }
[[ -f /opt/forwardmax-lab/lab.env ]] ||
  { echo "Existing Forwardmax installation metadata is missing." >&2; exit 1; }
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) echo "Unsupported CPU architecture." >&2; exit 1 ;;
esac
if ! docker image inspect "$image" >/dev/null 2>&1; then
  docker pull --platform "linux/$arch" "$image"
fi
actual="$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")"
[[ "$actual" == "linux/$arch $revision" ]] ||
  { echo "Image platform or revision label does not match the reviewed release." >&2; exit 1; }
export FORWARDMAX_VERIFY_PUBLIC_HTTPS=1 FORWARDMAX_SAVE_ROLLBACK_IMAGE=1
installer="$(dirname -- "${BASH_SOURCE[0]}")/install-forwardmax-lab.sh"
bash "$installer" upgrade "$image"
bash "$installer" status
