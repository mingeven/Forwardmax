"""Fetch an approved, pinned Forwardmax release into a private scratch directory."""
import hashlib
import json
import re
import subprocess
import sys
import tarfile
from pathlib import Path

REPO = "mingeven/Forwardmax"
API = "https://api.github.com/repos/" + REPO
ROOT = "https://github.com/" + REPO + "/releases/download/"
TAG = re.compile(r"v(\d+\.\d+\.\d+)(?:-[a-z0-9.-]+-rc\.([a-f0-9]{8}))?")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def download(url, destination):
    # Ignore per-user .curlrc settings. Never allow a redirect downgrade.
    subprocess.run(["curl", "-q", "-4fsSL", "--proto", "=https", "--proto-redir", "=https",
                    "--connect-timeout", "10", "--max-time", "180", "--retry", "2",
                    "-o", str(destination), url], check=True)


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(256 * 1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def fetch(directory, requested, pinned):
    require(not requested or TAG.fullmatch(requested), "请指定完整的 ForwardMax 发布标签")
    require(not pinned or re.fullmatch("[0-9a-f]{64}", pinned), "SHA256SUMS 的摘要格式无效")
    info = directory / "release-info.json"
    download(API + "/releases/" + ("tags/" + requested if requested else "latest"), info)
    release = json.loads(info.read_text())
    tag = release["tag_name"]
    match = TAG.fullmatch(tag)
    require(match and (not requested or tag == requested), "版本标签不匹配")
    version, short = match.groups()
    channel = "test" if short else "stable"
    require(release["draft"] is False and release["prerelease"] is bool(short) and (requested or not short),
            "未找到已审核的正式发布，请明确选择所需 RC 标签")
    require(release["author"]["login"] == "github-actions[bot]", "仅支持本仓库 Actions 构建的发行包")
    download(API + "/git/ref/tags/" + tag, directory / "tag.json")
    obj = json.loads((directory / "tag.json").read_text())["object"]
    revision = obj["sha"]
    require(obj["type"] == "commit" and re.fullmatch("[a-f0-9]{40}", revision)
            and revision.startswith(short or "") and release["target_commitish"] == revision,
            "标签和发布记录指向不同的源码")
    source = "forwardmax-source-" + version + ".tar.gz"
    base = ROOT + tag + "/"
    sums = directory / "SHA256SUMS"
    for name in (sums.name, "forwardmax-release.json", source):
        assets = [asset for asset in release["assets"] if asset["name"] == name]
        require(len(assets) == 1 and assets[0]["browser_download_url"] == base + name, "发布文件缺失或来源不一致 " + name)
        path = directory / name
        download(base + name, path)
        checksum = digest(path)
        require(assets[0]["digest"] == "sha256:" + checksum, "GitHub 工件摘要不匹配 " + name)
        if name == sums.name:
            require(not pinned or pinned == checksum, "SHA256SUMS 与指定的审核摘要不一致")
        else:
            entries = [line.split() for line in sums.read_text().splitlines() if line.split()[-1:] == [name]]
            require(entries == [[checksum, name]], "校验清单缺失、重复或不匹配 " + name)
    manifest = json.loads((directory / "forwardmax-release.json").read_text())
    require(manifest["panel_version"] == version and manifest["channel"] == channel
            and manifest["source_sha"] == revision and manifest["ci"].startswith(
                "https://github.com/" + REPO + "/actions/runs/"), "发布清单与版本、渠道或源码不一致")
    # The source archive is never extracted or executed as root.
    with tarfile.open(directory / source, "r|gz") as archive:
        require(archive.pax_headers.get("comment") == revision, "源码归档未绑定到发布提交")
    (directory / "review").write_text(channel + " " + digest(sums) + "\n")
    print("ForwardMax", tag, "SHA256SUMS", digest(sums))


if __name__ == "__main__":
    try:
        fetch(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError, subprocess.CalledProcessError) as error:
        sys.exit("无法核验 ForwardMax 发布，请检查 GitHub、版本和清单。 " + str(error))
