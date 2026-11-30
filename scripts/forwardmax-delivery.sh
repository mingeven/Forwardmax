#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
installer="$here/install-forwardmax-lab.sh"
channel=stable
if [[ "${1:-}" == --candidate ]]; then channel=test; shift; fi
case "${1:-}" in
  install|upgrade|check)
    (( $# >= 3 )) || fail 'Usage: forwardmax-delivery.sh {check|install|upgrade} BUNDLE_DIR REVIEWED_SHA256SUMS [install options]'
    action=$1
    bundle=$(realpath -e -- "$2")
    checksum=$3
    shift 3
    [[ "$checksum" =~ ^[a-f0-9]{64}$ && -d "$bundle" ]] || fail 'Use the SHA-256 of the reviewed SHA256SUMS and its release directory.'
    if [[ "$action" != install && $# != 0 ]]; then fail 'Unexpected extra arguments.'; fi
    command -v jq >/dev/null || fail 'Install jq from your configured signed distribution repository.'
    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT
    cp -- "$bundle/SHA256SUMS" "$work/SHA256SUMS"
    (cd -- "$work"; printf '%s  SHA256SUMS\n' "$checksum" | sha256sum -c --status) ||
      fail 'Release checksum inventory does not match the reviewed SHA-256.'
    verify_asset() {
      local filename=$1 expected
      expected=$(awk -v name="$filename" '
        NF == 2 && $2 == name { print $1; matches++ }
        END { if (matches != 1) exit 1 }
      ' "$work/SHA256SUMS") || fail "Missing or ambiguous release entry: $filename"
      [[ "$expected" =~ ^[a-f0-9]{64}$ && -f "$bundle/$filename" && ! -L "$bundle/$filename" ]] ||
        fail "Invalid release asset: $filename"
      cp -- "$bundle/$filename" "$work/$filename"
      (cd -- "$work"; printf '%s  %s\n' "$expected" "$filename" | sha256sum -c --status) ||
        fail "Release asset checksum mismatch: $filename"
    }
    verify_asset forwardmax-release.json
    manifest="$work/forwardmax-release.json"
    [[ $(jq -er '.channel' "$manifest") == "$channel" ]] ||
      fail 'Release channel mismatch. Use --candidate explicitly for a reviewed candidate in an isolated environment.'
    version=$(jq -er '.panel_version' "$manifest")
    revision=$(jq -er '.source_sha' "$manifest")
    image=$(jq -er '.image' "$manifest")
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$revision" =~ ^[a-f0-9]{40}$ &&
       "$image" =~ ^ghcr\.io/mingeven/forwardmax@sha256:[a-f0-9]{64}$ ]] ||
      fail 'Invalid release version, repository digest or source revision.'
    verify_asset "forwardmax-source-$version.tar.gz"
    printf 'Verified Forwardmax %s source %s image %s\n' "$version" "$revision" "$image"
    [[ "$action" != check ]] || exit 0
    (( EUID == 0 )) || fail 'Run deployment with sudo.'
    case "$(uname -m)" in
      x86_64) arch=amd64 ;;
      aarch64) arch=arm64 ;;
      *) fail 'Unsupported CPU architecture.' ;;
    esac
    docker_cli=(docker --host unix:///var/run/docker.sock)
    if ! "${docker_cli[@]}" image inspect "$image" >/dev/null 2>&1; then
      "${docker_cli[@]}" pull --platform "linux/$arch" "$image"
    fi
    labels=$("${docker_cli[@]}" image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.version"}}' "$image")
    [[ "$labels" == "linux/$arch $revision $version" ]] || fail 'Image version, source or architecture does not match the release manifest.'
    if [[ "$action" == install ]]; then
      (( $# >= 3 )) || fail 'Supply DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 followed by installer options.'
      options=()
      domain=$1 bind=$2 admin=$3
      shift 3
      while (( $# )); do
        case "$1" in
          --mode|--port) (( $# >= 2 )) || fail "Missing value for $1"; options+=("$1" "$2"); shift 2 ;;
          --accept-test-risk) options+=("$1"); shift ;;
          *) fail "Unsupported install option: $1" ;;
        esac
      done
      bash "$installer" install "$domain" "$bind" "$admin" "$image" "${options[@]}"
    else
      FORWARDMAX_VERIFY_PUBLIC_HTTPS=1 FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$installer" upgrade "$image"
      bash "$installer" status
    fi
    ;;
  preflight|status|logs|open|backup|rollback|uninstall)
    exec bash "$installer" "$@"
    ;;
  *)
    printf '%s\n' 'Usage: forwardmax-delivery.sh [--candidate] {check|install|upgrade} BUNDLE_DIR REVIEWED_SHA256SUMS [DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 [--mode MODE] [--port PORT]]' \
      '       forwardmax-delivery.sh {preflight|status|logs|open|backup|rollback|uninstall} [installer arguments]' >&2
    exit 2
    ;;
esac
