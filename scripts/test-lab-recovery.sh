#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
python3 -I - "$work" scripts/lib/forwardmax-recovery.py <<'PY'
import hashlib, io, json, os, sqlite3, subprocess, sys, tarfile
from pathlib import Path
root, script = Path(sys.argv[1]), sys.argv[2]
backup = root / "A"
backup.mkdir(mode=0o700)
image = "ghcr.io/mingeven/forwardmax@sha256:" + "a"*64
(backup / "image").write_text(image+"\n")
(backup / "lab.env").write_text("BIND_IPV4=192.0.2.22\n")
db = root / "forwardx.db"
with sqlite3.connect(db) as conn:
    conn.execute("create table hosts(id, name)")
    conn.execute("insert into hosts values (1, 'preserved')")
sha = lambda filename: hashlib.sha256(filename.read_bytes()).hexdigest()
def seal():
    (backup / "SHA256SUMS").write_text("".join(sha(backup/f)+"  "+f+"\n" for f in ("image","lab.env","data.tar")))
    return sha(backup/"SHA256SUMS")
def archive(extra=None):
    with tarfile.open(backup/"data.tar","w") as tar:
        config = json.dumps({"type":"sqlite","sqlite":{"path":"/data/forwardx.db"}}).encode()
        info = tarfile.TarInfo("data/database.json")
        info.size = len(config)
        tar.addfile(info,io.BytesIO(config))
        tar.add(db, arcname="data/forwardx.db")
        if extra:
            tar.addfile(extra)
def run(name, seal_value, ok):
    dest = root / name
    dest.mkdir()
    result = subprocess.run([sys.executable,"-I",script,"extract",str(backup),str(dest),seal_value,image,"{}"])
    assert (result.returncode == 0) == ok, name
    return dest
archive()
pinned = seal()
with sqlite3.connect(run("B",pinned,True)/"data/forwardx.db") as conn:
    assert conn.execute("select id,name from hosts").fetchall() == [(1,"preserved")]
(backup / "lab.env").write_text("modified")
run("bad-hash", pinned, False)
for path in ("data/../../../outside","/root/forwardmax-intrusion"):
    archive(tarfile.TarInfo(path))
    run("bad-"+str(len(path)),seal(),False)
link = tarfile.TarInfo("data/unsafe")
link.type = tarfile.SYMTYPE
link.linkname = "/nonexistent"
archive(link)
run("bad-link",seal(),False)
assert not (root / "outside").exists()
PY
printf 'PASS: Independent restore directory, SQLite rows, corrupted inventory, unsafe paths and links.\n'
