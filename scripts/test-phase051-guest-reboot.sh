#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stage=preflight
trap 'printf "::error title=Phase 05.1 guest reboot::Failed in %s (line %s)\n" "$stage" "$LINENO"' ERR
source_sha="${1:?Expected tested source revision}"
evidence="${2:?Evidence directory}"
[[ "$source_sha" =~ ^[a-f0-9]{40}$ ]]
mkdir -p "$evidence"
evidence=$(realpath "$evidence")
cd "$(dirname "$0")/.."
script=$(realpath scripts/test-phase051-guest-reboot.py)
if [[ ${FORWARDMAX_GUEST_FIXTURE_REVISION:-} ]]; then
  [[ "$(git rev-parse HEAD)" == "$FORWARDMAX_GUEST_FIXTURE_REVISION" ]]
  git diff --quiet "$source_sha" -- Dockerfile package.json pnpm-lock.yaml agent client drizzle forwardx-fxp server shared
else
  [[ "$(git rev-parse HEAD)" == "$source_sha" ]]
fi
image=forwardmax:ci
[[ "$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" == "$source_sha" ]]
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
payload="$work/payload"
mkdir -p "$payload/app"
container=$(docker create "$image")
trap 'docker rm -v "$container" >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
docker cp "$container:/app/." "$payload/app"
docker cp "$container:/usr/local/bin/node" "$payload/node"
for file in forwardx-agent forwardx-fxp; do
  install -m 0755 "$payload/app/dist/agent/$file-linux-amd64" "$payload/$file"
done
install -m 0755 "$payload/forwardx-fxp" "$work/forwardx-fxp"
install -m 0755 scripts/phase051-guest-bootstrap.sh "$payload/bootstrap.sh"
if [[ ${FORWARDMAX_PORT_ENGINES_GUEST:-0} == 1 ]]; then
  install -m 0755 "${FORWARDMAX_GUEST_REALM:?verified Realm binary required}" "$payload/realm"
  install -m 0755 scripts/port-engines-guest-network.sh "$payload/port-engines-network.sh"
fi
truncate -s 1400M "$work/payload.ext4"
mkfs.ext4 -q -d "$payload" "$work/payload.ext4"
release=https://cloud-images.ubuntu.com/noble/current
key_id=D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81
stage=ubuntu-image-signature
export GNUPGHOME="$work/gnupg"
mkdir -m 0700 "$GNUPGHOME"
curl -4fsSL --retry 3 "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x$key_id" -o "$work/vendor.asc"
[[ "$(gpg --show-keys --with-colons "$work/vendor.asc" | awk -F: '$1 == "fpr" { print $10; exit }')" == "$key_id" ]]
gpg --batch --dearmor -o "$work/vendor.gpg" "$work/vendor.asc"
for name in SHA256SUMS SHA256SUMS.gpg noble-server-cloudimg-amd64.img; do
  curl -4fsSL --retry 3 "$release/$name" -o "$work/$name"
done
gpgv --keyring "$work/vendor.gpg" "$work/SHA256SUMS.gpg" "$work/SHA256SUMS"
(cd "$work" && grep -E '^[a-f0-9]{64} [ *]noble-server-cloudimg-amd64\.img$' SHA256SUMS | sha256sum -c -)
printf '%s\n' "$source_sha" >"$evidence/source-sha.txt"
docker image inspect "$image" --format '{{.Id}}' >"$evidence/image-id.txt"
sha256sum "$work/noble-server-cloudimg-amd64.img" | awk '{print $1}' >"$evidence/guest-sha256.txt"
stage=guest-runtime
PHASE051_SOURCE_SHA="$source_sha" python "$script" "$work" "$work/noble-server-cloudimg-amd64.img" "$work/payload.ext4" "$evidence/guest-reboots.jsonl"
