"""Remove only expired ForwardMax transient files. Preserve recovery points."""
import os
import re
import shutil
import stat
import sys
import time
from pathlib import Path


def owned_dir(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077


def cleanup(root, work, apply):
    ttl = time.time() - 7 * 86400
    locations = [
        (root / "forwardmax-ops", r"\.work\.[a-zA-Z0-9]{8}"),
        (root / "forwardmax-lab" / "backups", r"\.partial-\d{8}T\d{6}Z-[a-zA-Z0-9]{6}"),
        (root / "forwardmax-lab", r"\.restore\.[a-zA-Z0-9]{6}"),
    ]
    for parent, pattern in locations:
        if not owned_dir(parent) or not owned_dir(parent.parent) and parent.parent != root:
            continue
        for item in sorted(parent.iterdir()):
            if item == work or not re.fullmatch(pattern, item.name) or not owned_dir(item):
                continue
            # Failed restore staging can hold the only prior database or state.
            if item.name.startswith(".restore.") and any(item.iterdir()):
                continue
            if item.stat().st_mtime >= ttl:
                continue
            print(item, flush=True)
            if apply:
                shutil.rmtree(item)
    print("已保留数据库、配置、证书、有效备份和所有 Docker 镜像。")


if __name__ == "__main__":
    cleanup(Path("/opt"), Path(sys.argv[1]), sys.argv[2:] == ["--apply"])
