#!/usr/bin/env bash
set -euo pipefail
umask 077

output=$1
version=26.11.9
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$output"
for arch in amd64 arm64; do
  case "$arch" in
    amd64)
      archive=Xray-linux-64.zip
      archive_sha=b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82
      binary_sha=e87bce586acdb9136aa5b1f1d9c8db9f1ea1d145b6d86368c7f6f662f9f6a66d ;;
    arm64)
      archive=Xray-linux-arm64-v8a.zip
      archive_sha=64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be
      binary_sha=c2d1e66a130556d32089adcf38202fcb6f9027e41fb456cc2cda9a5fabdc093a ;;
  esac
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 180 \
    "https://github.com/XTLS/Xray-core/releases/download/v$version/$archive" -o "$work/$archive"
  printf '%s  %s\n' "$archive_sha" "$work/$archive" | sha256sum -c -
  python3 - "$work/$archive" "$work/xray" "$work/XRAY_LICENSE.txt" <<'PY'
from pathlib import Path
from shutil import copyfileobj
from sys import argv
from zipfile import ZipFile
with ZipFile(argv[1]) as archive:
    with archive.open("xray") as binary, open(argv[2], "wb") as target:
        copyfileobj(binary, target)
    Path(argv[3]).write_bytes(archive.read("LICENSE"))
PY
  printf '%s  %s\n' "$binary_sha" "$work/xray" | sha256sum -c -
  install -m 0755 "$work/xray" "$output/forwardmax-xray-linux-$arch"
  rm -f -- "$work/$archive" "$work/xray"
done
install -m 0644 "$work/XRAY_LICENSE.txt" "$output/XRAY_LICENSE.txt"
