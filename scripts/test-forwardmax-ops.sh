#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
bash scripts/build-forwardmax-ops.sh > "$work/forwardmax.sh"
bash -n "$work/forwardmax.sh"
bash "$work/forwardmax.sh" help > "$work/help"
grep -F 'cleanup [--apply]' "$work/help"
if bash "$work/forwardmax.sh" check --version 'v2.3.331; bad' >/dev/null 2>&1; then
  exit 1
fi
python3 -I - "$work" scripts/lib/forwardmax-cleanup.py <<'PY'
import importlib.util, os, sys
sys.dont_write_bytecode = True
from pathlib import Path
spec = importlib.util.spec_from_file_location("cleanup", sys.argv[2])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
root = Path(sys.argv[1])
lab = root / "forwardmax-lab"
backups = lab / "backups"
ops = root / "forwardmax-ops"
for path in [lab, backups, ops]:
    path.mkdir(mode=0o700)
for name in (lab / "data", lab / ".restore.abcd12", backups / "20261215T010203Z-abc012", backups / ".partial-20261215T010203Z-abc012", ops / ".work.abc012AB"):
    name.mkdir(mode=0o700)
    (name / "fixture").write_text("keep unless recognized temporary")
    os.utime(name, (0, 0))
partial = backups / ".partial-20261215T010203Z-abc012"
staged = ops / ".work.abc012AB"
(backups / ".partial-20261215T010203Z-linked").symlink_to(lab / "data")
module.cleanup(root, ops / ".work.other", False)
assert partial.exists() and staged.exists()
module.cleanup(root, ops / ".work.other", True)
assert not partial.exists() and not staged.exists()
assert (lab / "data" / "fixture").exists()
assert (lab / ".restore.abcd12" / "fixture").exists()
assert (backups / "20261215T010203Z-abc012").exists()
PY
printf 'PASS: Read-only cleanup preview and scope; foreign resources and rollback data preserved.\n'
