#!/usr/bin/env bash
set -euo pipefail

version=1.24.13
case "$(uname -s):$(uname -m)" in
  Linux:x86_64)
    arch=amd64
    checksum=1fc94b57134d51669c72173ad5d49fd62afb0f1db9bf3f798fd98ee423f8d730
    ;;
  Linux:aarch64)
    arch=arm64
    checksum=74d97be1cc3a474129590c67ebf748a96e72d9f3a2b6fef3ed3275de591d49b3
    ;;
  *) echo 'This setup script supports Linux amd64 and arm64.' >&2; exit 1 ;;
esac

tools_dir="${FORWARDMAX_TOOLS_DIR:-/workspace/.forwardmax-tools}"
destination="$tools_dir/go-$version"
if [[ -e "$destination" ]]; then
  if [[ "$("$destination/bin/go" version)" != "go version go$version linux/$arch" ]]; then
    echo "Review the existing Go installation at $destination." >&2
    exit 1
  fi
else
  mkdir -p "$tools_dir"
  staging="$(mktemp -d "$tools_dir/.go-setup.XXXXXX")"
  trap 'rm -rf -- "$staging"' EXIT
  archive="go$version.linux-$arch.tar.gz"
  curl --fail --silent --show-error --location "https://go.dev/dl/$archive" -o "$staging/$archive"
  (cd "$staging" && printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check)
  mkdir "$staging/go"
  tar -xzf "$staging/$archive" -C "$staging/go" --strip-components=1
  mv -T -- "$staging/go" "$destination"
fi

"$destination/bin/go" version
printf 'Go binary directory: %s/bin\n' "$destination"
