#!/usr/bin/env bash
set -euo pipefail
umask 077

output=$1
version=2.14.0
source=c2b181e0b0e72b077e4b0b7297735af14d1f9929
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$output"
fetch() {
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 180 "$1" -o "$2"
}
for arch in amd64 arm64; do
  case "$arch" in
    amd64) digest=fc25edff9948708cb00a4ff01f3bccde677660aca050133bb1ad46c6860362d2 ;;
    arm64) digest=e7c52241299fe85aba11e9d36e85d8d88ddbb5799ac0e33d272219d20e313bab ;;
  esac
  fetch "https://github.com/apernet/hysteria/releases/download/app/v$version/hysteria-linux-$arch" "$work/hysteria"
  printf '%s  %s\n' "$digest" "$work/hysteria" | sha256sum -c -
  install -m 0755 "$work/hysteria" "$output/forwardmax-hysteria-linux-$arch"
done
fetch "https://raw.githubusercontent.com/apernet/hysteria/$source/LICENSE.md" "$work/LICENSE.md"
printf '%s  %s\n' b279cfdac4db4b077f0660b5d8156d50a8bc7bd410036dc356499af43c4e84f5 "$work/LICENSE.md" | sha256sum -c -
install -m 0644 "$work/LICENSE.md" "$output/HYSTERIA_LICENSE.txt"
