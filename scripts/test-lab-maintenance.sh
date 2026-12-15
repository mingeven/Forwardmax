#!/usr/bin/env bash
set -euo pipefail
umask 077

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
script_dir="$repo/scripts"
lab="$(mktemp -d)"
trap 'rm -rf -- "$lab"' EXIT
sed -n '/^backup_stopped()/,/^install_lab() {/p' "$repo/scripts/install-forwardmax-lab.sh" |
  sed '$d' > "$lab/maintenance.sh"
# Exercise the actual backup and restore functions with a temporary dataset.
source "$lab/maintenance.sh"
mkdir "$lab/data" "$lab/backups"
if [[ "${FORWARDMAX_TEST_SQLITE:-0}" == 1 ]]; then
  cd "$repo"
  node -e 'const db=require("better-sqlite3")(process.argv[1]);db.pragma("journal_mode=WAL");db.exec("CREATE TABLE fixture (value TEXT)");db.prepare("INSERT INTO fixture VALUES (?)").run("original admin database");db.close()' "$lab/data/forwardx.db"
else
  python3 - "$lab/data/forwardx.db" <<'PYTHON'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("CREATE TABLE fixture (value TEXT)")
    db.execute("INSERT INTO fixture VALUES (?)", ("original admin database",))
PYTHON
fi
printf '%s\n' '{"type":"sqlite","sqlite":{"path":"/data/forwardx.db"}}' > "$lab/data/database.json"
printf 'original panel configuration\n' > "$lab/lab.env"
printf 'forwardmax-only proxy fixture\n' > "$lab/lab-panel.host.Caddyfile"
old_image="sha256:$(printf '%064d' 1)"
new_image="sha256:$(printf '%064d' 2)"
image="$old_image"
export FORWARDMAX_SAVE_ROLLBACK_IMAGE=1

docker_fixture() {
  case "$1/$2" in
    image/inspect)
      if [[ "$4" == '{{json .Config.Labels}}' ]]; then printf '{}\n'; else printf '%s\n' "$old_image"; fi
      ;;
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
[[ "${backup##*/}" =~ ^[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{6}$ ]]
tar -xOf "$backup/ingress.tar" lab-panel.host.Caddyfile | grep -Fxq "forwardmax-only proxy fixture"
cp "$backup/SHA256SUMS" "$lab/sums.saved"
sed -i '/  data.tar$/d' "$backup/SHA256SUMS"
if verify_backup "$backup"; then
  printf '%s\n' 'A backup with unverified database data was accepted.' >&2
  exit 1
fi
mv "$lab/sums.saved" "$backup/SHA256SUMS"
if (docker_cli=(false); backup_stopped) >/dev/null; then
  printf '%s\n' 'An incomplete backup was accepted.' >&2
  exit 1
fi
test -z "$(find "$lab/backups" -name '.partial-*' -print -quit)"
grep -Fxq "$old_image" "$backup/image-id"
grep -Fxq 'original panel configuration' "$backup/lab.env"
gzip -dc -- "$backup/previous-image.tar.gz" | grep -Fxq "image archive $old_image"
printf 'new data\n' > "$lab/data/forwardx.db"
image="$new_image"
restore_stopped "$backup"
if [[ "${FORWARDMAX_TEST_SQLITE:-0}" == 1 ]]; then
  node -e 'const db=require("better-sqlite3")(process.argv[1],{readonly:true});const assert=require("node:assert/strict");assert.equal(db.pragma("quick_check",{simple:true}),"ok");assert.equal(db.prepare("SELECT value FROM fixture").pluck().get(),"original admin database")' "$lab/data/forwardx.db"
else
  python3 - "$lab/data/forwardx.db" <<'PYTHON'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("SELECT value FROM fixture").fetchone() == ("original admin database",)
PYTHON
fi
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

# A staged restore must neither require ACME nor start ingress before cutover.
action=restore
admin=192.0.2.7
allowed="$admin"
printf 'PANEL_IMAGE=%s\n' "$old_image" > "$lab/lab.env"
image="$old_image"
# The earlier backup was deliberately damaged. Build a new verified snapshot.
staged="$(backup_stopped)"
staged_pin="$(cat "$lab/backup-seals/${staged##*/}")"
touch "$lab/.awaiting-cutover"
compose_fixture() {
  printf '%s\n' "$*" >> "$lab/stage-actions"
  [[ "$*" != *https* ]]
}
compose=(compose_fixture)
check_image() { [[ "$1" == "$old_image" ]]; }
wait_panel() { [[ "$1" == "initialized" ]]; }
wait_ingress() { return 1; }
restore_panel "${staged##*/}" "$staged_pin" --source-offline
grep -Fxq 'up -d --no-deps --force-recreate panel' "$lab/stage-actions"
if grep -q https "$lab/stage-actions"; then exit 1; fi
test -f "$lab/.awaiting-cutover"
printf 'Verified staged restore with the public ingress stopped.\n'
