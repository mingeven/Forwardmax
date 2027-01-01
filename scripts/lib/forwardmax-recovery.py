"""Validate a stopped Forwardmax SQLite snapshot. Never run code from a backup."""
import hashlib
import json
import os
import re
import resource
import shutil
import sqlite3
import stat
import sys
import tarfile
from contextlib import closing
from pathlib import Path

IMAGE = r"(?:[a-z0-9]+(?:[._:-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@)?sha256:[0-9a-f]{64}"
REQUIRED = {"image", "data.tar", "lab.env"}
OPTIONAL = {"ingress.tar", "image-id", "previous-image.tar.gz", "release.json"}
LEGACY_331 = "ghcr.io/mingeven/forwardmax@sha256:68fa36b2c3f17ff8b281d708b2f8cc75c4e94f5bbb1d43f509d09e10960b957f"


def check(ok, message):
    if not ok:
        raise ValueError(message)


def digest(file):
    h = hashlib.sha256()
    with file.open("rb") as reader:
        for chunk in iter(lambda: reader.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify(folder, expected=""):
    check(folder.is_dir() and not folder.is_symlink() and not folder.parent.is_symlink(),
          "备份必须是独立目录")
    names = {p.name for p in folder.iterdir()}
    check(REQUIRED <= names <= REQUIRED | OPTIONAL | {"SHA256SUMS"} and "SHA256SUMS" in names,
          "备份目录文件缺失或存在未知文件")
    check(("image-id" in names) == ("previous-image.tar.gz" in names), "离线镜像不完整")
    for p in [folder, *folder.iterdir()]:
        info = p.lstat()
        check(info.st_uid == os.geteuid() and not info.st_mode & 0o077,
              "备份须属于当前管理员且不允许其他用户访问")
        if p != folder:
            check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "备份仅允许独立普通文件")
            if p.name not in {"data.tar", "previous-image.tar.gz", "ingress.tar"}:
                check(0 < info.st_size <= 65536, "备份元数据大小异常")
    manifest = folder / "SHA256SUMS"
    check(not expected or digest(manifest) == expected, "清单与独立保存的 SHA256 不一致")
    names.remove(manifest.name)
    for line in manifest.read_text().splitlines():
        entry = re.fullmatch(r"([0-9a-f]{64})  ([a-zA-Z0-9.-]+)", line)
        check(entry and entry[2] in names, "清单包含非法、缺失或重复文件名")
        names.remove(entry[2])
        check(digest(folder / entry[2]) == entry[1], "备份文件 SHA256 不匹配")
    check(not names, "存在未校验的备份文件")
    image = (folder / "image").read_text().rstrip("\n")
    check(re.fullmatch(IMAGE, image), "备份的镜像引用无效")
    if (folder / "image-id").exists():
        check(re.fullmatch(r"sha256:[0-9a-f]{64}\n?", (folder / "image-id").read_text()), "备份镜像 ID 无效")
    return image


def sqlite(data):
    check((data / "database.json").stat().st_size <= 65536, "数据库配置过大")
    cfg = json.loads((data / "database.json").read_text())
    check(cfg.get("type") == "sqlite" and cfg["sqlite"]["path"] == "/data/forwardx.db",
          "此恢复入口仅支持默认 SQLite 路径。外部数据库需要独立备份和恢复")
    db = data / "forwardx.db"
    check(db.is_file() and db.stat().st_size > 0, "缺少 SQLite 数据库")
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        conn.execute("PRAGMA trusted_schema=OFF")
        check(conn.execute("PRAGMA quick_check").fetchone() == ("ok",), "SQLite 文件完整性检查失败")


def release(image, labels):
    labels = json.loads(labels) or {}
    version = labels.get("org.opencontainers.image.version", "")
    revision = labels.get("org.opencontainers.image.revision", "")
    return {"image": image,
            "panel_version": version if re.fullmatch(r"\d+\.\d+\.\d+", version) else None,
            "source_sha": revision if re.fullmatch(r"[a-f0-9]{40}", revision) else None}


def compatible(folder, source, local_image, labels):
    # Never execute a transferred Docker image or automatically downgrade B.
    target = release(local_image, labels)
    if source == local_image:
        return
    if (folder / "release.json").is_file():
        archived = json.loads((folder / "release.json").read_text())
        check(archived["image"] == source, "备份镜像与版本元数据不一致")
        if archived == release(source, labels) and target["source_sha"]:
            return
    else:
        archived = {}
    if (source == "ghcr.io/mingeven/forwardmax@sha256:05e771114a58f3577587fd6f0a9c4d5a7cd779271561780b1c06c15186a47d55"
            and target["panel_version"] == "2.3.333" and target["source_sha"]):
        return
    if source == LEGACY_331 and target["panel_version"] == "2.3.334" and target["source_sha"]:
        return
    check((source == LEGACY_331 or archived.get("source_sha") == "23cc533979b34e03520d973e27650e8aa6a51acd")
          and target["panel_version"] == "2.3.332" and target["source_sha"],
          "目标版本不匹配。请先安装已核验的原版本，再按受支持的路径升级")


def extract(folder, stage):
    # Only copy regular file bytes into a private, empty directory. No tar
    # permissions, ownership, links, devices, extended attributes or scripts.
    check(not any(stage.iterdir()) and not stage.is_symlink(), "暂存目录必须为空")
    archive = folder / "data.tar"
    budget = shutil.disk_usage(stage).free - 32 * 1024 * 1024
    check(archive.stat().st_size <= budget, "目标可用磁盘空间不足")
    seen = set()
    with tarfile.open(archive, "r:") as tar:
        for entry in tar:
            path = Path(entry.name)
            check(path.parts[:1] == ("data",) and ".." not in path.parts and str(path) == entry.name
                  and len(entry.name) <= 4096 and len(path.parts) <= 128
                  and not re.search(r"[\\\x00-\x1f\x7f]", entry.name), "归档路径不安全")
            check(path not in seen and len(seen) < 100000, "归档数量异常或路径重复")
            seen.add(path)
            out = stage / path
            if entry.isdir() and entry.size == 0:
                out.mkdir(mode=0o700, parents=True, exist_ok=True)
                continue
            check(entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not entry.issparse()
                  and 0 <= entry.size <= budget, "不允许链接、特殊文件或超出磁盘容量的文件")
            budget -= entry.size
            out.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tar.extractfile(entry) as src, out.open("xb") as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
                check(dst.tell() == entry.size, "归档数据不完整")
    sqlite(stage / "data")


def main():
    os.umask(0o077)
    # Bound memory even for an archive with forged extended header lengths.
    resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 * 1024, resource.getrlimit(resource.RLIMIT_AS)[1]))
    action, path, *args = sys.argv[1:]
    folder = Path(path)
    if action == "metadata":
        data = folder / "data"
        check(data.is_dir() and not data.is_symlink(), "数据目录无效")
        for item in data.rglob("*"):
            info = item.lstat()
            check(stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                  "数据目录包含链接或特殊文件，已拒绝备份")
        sqlite(data)
        print(json.dumps(release(*args)))
    elif action == "verify":
        verify(folder, *args)
    elif action == "extract":
        stage, expected, *target = args
        image = verify(folder, expected)
        if target:
            compatible(folder, image, *target)
        extract(folder, Path(stage))
    else:
        raise ValueError("无效恢复操作")


if __name__ == "__main__":
    try:
        main()
    except ValueError as e:
        print("[ERROR] " + (str(e) if type(e) is ValueError else "备份元数据无效"), file=sys.stderr)
        sys.exit(1)
    except Exception as e:
        # Never log raw archive paths, credentials or database output.
        print("[ERROR] 备份校验失败，请检查目录、磁盘空间和数据库完整性。", type(e).__name__, file=sys.stderr)
        sys.exit(1)
