#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID == 0 && -f /opt/forwardmax-lab/lab.env ]] ||
  { echo '需要已有 /opt/forwardmax-lab 实例和 root 维护权限。' >&2; exit 1; }
tag=${1:-}
sums=${2:-}
[[ -n "$tag" ]] || read -rp '已审核发布标签（保留候选后缀） ' tag </dev/tty
[[ -n "$sums" ]] || read -rp '已审核 SHA256SUMS 文件的 SHA-256 ' sums </dev/tty
[[ "$tag" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)(-[a-z0-9.-]+)?$ ]]
version=${BASH_REMATCH[1]}
[[ "$sums" =~ ^[a-f0-9]{64}$ ]]
archive="forwardmax-source-$version.tar.gz"
work=$(mktemp -d /var/tmp/forwardmax-upgrade.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
for file in SHA256SUMS forwardmax-release.json "$archive"; do
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/$file" -o "$file"
done
printf '%s  SHA256SUMS\n' "$sums" | sha256sum -c -
for file in forwardmax-release.json "$archive"; do
  awk -v name="$file" 'NF == 2 && $2 == name {print; n++} END {if (n != 1) exit 1}' SHA256SUMS |
    sha256sum -c --strict -
done
channel=stable
flags=()
if [[ "$tag" != "v$version" ]]; then channel=test; flags=(--candidate); fi
jq -e --arg version "$version" --arg channel "$channel" \
  '.panel_version == $version and .channel == $channel' forwardmax-release.json
tar -xzf "$archive" --strip-components=1 "Forwardmax-$version/scripts" "Forwardmax-$version/deploy"
bash scripts/forwardmax-delivery.sh "${flags[@]}" upgrade "$work" "$sums"
