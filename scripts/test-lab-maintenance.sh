#!/usr/bin/env bash
set -euo pipefail
umask 077

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
lab="$(mktemp -d)"
trap 'rm -rf -- "$lab"' EXIT
sed -n '/^backup_stopped() {/,/^install_lab() {/p' "$repo/scripts/install-forwardmax-lab.sh" |
  sed '$d' > "$lab/maintenance.sh"
# Exercise the actual backup and restore functions with a temporary dataset.
source "$lab/maintenance.sh"
mkdir "$lab/data" "$lab/backups"
printf 'original admin database\n' > "$lab/data/forwardx.db"
printf 'original panel configuration\n' > "$lab/lab.env"
old_image="sha256:$(printf '%064d' 1)"
new_image="sha256:$(printf '%064d' 2)"
image="$old_image"
export FORWARDMAX_SAVE_ROLLBACK_IMAGE=1

docker_fixture() {
  case "$1/$2" in
    image/inspect) printf '%s\n' "$old_image" ;;
    image/save) [[ "$3" == "$old_image" ]] && printf 'image archive %s\n' "$3" ;;
    *) return 1 ;;
  esac
}
docker_cli=(docker_fixture)

write_state() {
  printf 'PANEL_IMAGE=%s\n' "$image" > "$lab/lab.env"
}

backup="$(backup_stopped)"
verify_backup "$backup"
grep -Fxq "$old_image" "$backup/image-id"
grep -Fxq 'original panel configuration' "$backup/lab.env"
gzip -dc -- "$backup/previous-image.tar.gz" | grep -Fxq "image archive $old_image"
printf 'new data\n' > "$lab/data/forwardx.db"
image="$new_image"
restore_stopped "$backup"
grep -Fxq 'original admin database' "$lab/data/forwardx.db"
grep -Fxq "PANEL_IMAGE=$old_image" "$lab/lab.env"
test "$image" = "$old_image"
printf 'changed checksum input\n' >> "$backup/lab.env"
if verify_backup "$backup"; then
  echo "A corrupted backup was accepted." >&2
  exit 1
fi
printf 'Verified lab backup, image archive, data restoration and checksum rejection.\n'

source <(sed -n '/^update_agent_ingress_template() {/,/^usage() {/p' "$repo/scripts/install-forwardmax-lab.sh" | sed '$d')
mode=shared
template=lab-panel.shared.Caddyfile
source_dir="$lab/release"
mkdir "$source_dir"
printf 'previous proxy\n' > "$lab/$template"
printf 'updated proxy\n' > "$source_dir/$template"
proxy_fixture() { [[ "$*" == 'up -d --no-deps --force-recreate https' ]]; }
compose=(proxy_fixture)
wait_ingress() { return 1; }
if update_agent_ingress_template; then
  echo 'A failed proxy upgrade was accepted.' >&2
  exit 1
fi
grep -Fxq 'previous proxy' "$lab/$template"
wait_ingress() { return 0; }
update_agent_ingress_template
grep -Fxq 'updated proxy' "$lab/$template"
printf 'Verified failed upgrades restore the previous proxy configuration.\n'
