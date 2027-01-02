# 长期归档与离线恢复

## 保管哪些资料

- 项目公开源码、分支及发布标签归属 GitHub 的 `mingeven/Forwardmax`。镜像在 `ghcr.io/mingeven/forwardmax`，CI 用仓库的 `GITHUB_TOKEN` 权限构建推送和发布。工作流给发布作业配置仓库内容及包写权限。此前候选 CI 和发布可用于核对实际产出。账号管理员名单、包访问控制及账单设置由仓库所有者在 GitHub 核对。[发布记录](https://github.com/mingeven/Forwardmax/releases)
- 每个目标版本保留完整 Release。包括 `forwardmax-release.json`、`SHA256SUMS`、双架构镜像归档与 SPDX、AMD64/ARM64 Agent、GOST Runtime 和 FXP 工件、发布源码、安装及升级脚本、验收记录。另保存已经审核的清单摘要及对应提交。面板及源码的 AGPL-3.0 与第三方声明、GOST 对应源码补丁及许可证一起保留。[依赖及版本来源](DEPENDENCY_AUDIT.md)
- 已安装的主控、Agent、GOST 和 FXP 核心运行不需要原作者账号、临时授权服务或收费运行 API。HTTP 管理、证书/DNS 和系统软件源按运营环境配置。通知、外部 DNS、订阅接口等可选服务应按配置审计。GitHub Actions 使用标准构建步骤，重建依赖仍需可信的软件包和镜像缓存。[外联清单](EXTERNAL_CONNECTIONS.md) · [自有构建与发布](SELF_HOSTED_RELEASE.md)
- 另存每个实例的敏感资料。包括 SQLite、主控和反代配置、专用 Caddy 数据或共享反代持有的 TLS 状态、每个节点的本地身份和运行配置。保存在只有管理员能读取的加密介质，公开 Release 只放软件工件。

## 保存完整 Git 历史与发布包

在有联网权限的维护机运行。Release 文件夹使用已审核版本，校验值从独立审核记录取得。先下载完整 Release，包含对应架构以外的文件。也应把固定 GOST [运行时发布](https://github.com/mingeven/Forwardmax/releases/tag/runtime-v3.2.6-forwardx.2) 及其源码和许可证单独归档。私有业务文件不能放在这里。

```bash
(
  set -euo pipefail
  umask 077
  read -rp '已审核的候选发布标签 ' TAG
  read -rp 'SHA256SUMS 文件的审核摘要 ' SUMS
  [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9.-]+)?$ && "$SUMS" =~ ^[a-f0-9]{64}$ ]]
  REPO=https://github.com/mingeven/Forwardmax.git
  mkdir "Forwardmax-$TAG-archive"
  cd "Forwardmax-$TAG-archive"
  git clone --mirror "$REPO" Forwardmax.git
  git --git-dir=Forwardmax.git bundle create Forwardmax-history.bundle --all
  git --git-dir=Forwardmax.git bundle verify Forwardmax-history.bundle
  mkdir release
  gh release download "$TAG" --repo mingeven/Forwardmax --dir release
  cd release
  printf '%s  SHA256SUMS\n' "$SUMS" | sha256sum --check --strict -
  sha256sum --check --strict SHA256SUMS
  test "$(git --git-dir=../Forwardmax.git rev-list -n1 "$TAG")" = "$(jq -er '.source_sha' forwardmax-release.json)"
  cd ..
  sha256sum Forwardmax-history.bundle > GIT-SHA256SUMS
)
```

恢复 Git 时，在归档根目录执行 `sha256sum -c GIT-SHA256SUMS` 和 `git clone --mirror Forwardmax-history.bundle Forwardmax-recovered.git`。发布源包只能恢复提交中的文件。需要分支和提交历史时使用 Git bundle。

## 恢复面板镜像、数据和反代

离线主控预装 Docker、Compose 和工具。核对平台与归档一致。下面的脚本在归档的 `release` 目录以 root 执行，验证完整性后导入本地镜像并输出可信的本地镜像 ID。归档里的 `forwardmax:ci` 是工件标签，现场用审核后的镜像 ID 或发布摘要操作。

```bash
(
  set -euo pipefail
  read -rp 'SHA256SUMS 文件的审核摘要 ' SUMS
  [[ "$SUMS" =~ ^[a-f0-9]{64}$ ]]
  printf '%s  SHA256SUMS\n' "$SUMS" | sha256sum --check --strict -
  sha256sum --check --strict SHA256SUMS
  case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; *) exit 1 ;; esac
  docker image load --input "forwardmax-linux-$arch.tar.gz"
  revision=$(jq -er '.source_sha' forwardmax-release.json)
  version=$(jq -er '.panel_version' forwardmax-release.json)
  test "$(docker image inspect forwardmax:ci --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.version"}}')" = "linux/$arch $revision $version"
  docker image inspect forwardmax:ci --format '{{.Id}}'
)
```

1. 额外保存部署 Compose 中固定的 Caddy 镜像。联网时按架构拉取固定摘要，记下 <code v-pre>docker image inspect --format '{{.Id}}'</code>，用 `docker image save` 保存并生成 SHA256。离线通过校验后导入。在自己的恢复目录使用 Compose 文件副本，把 `https` 服务固定为已核对的本地 Caddy 镜像 ID。其他项目以及反代原配置保留。完全离线场景需恢复仍有效的已有证书或由受信任的现有代理终止 HTTPS，证书续期与 DNS/ACME 服务可达性按现场验证。
2. 从版本匹配的工具目录执行备份，保留输出的 ID。在线用注册表摘要部署。离线时现有主控的底层安装器 `upgrade` 接受已核验的本地镜像 ID。新建离线恢复机可恢复同一实例的数据目录及 `lab.env`、对应的 Compose 与反代文件，校验备份后使用部署流程的 `rollback`。迁移前确认实例独占路径，管理员来源和域名仍适用，仅恢复本项目站点。旧备份如果只有注册表引用，先在可联网环境核对并恢复相同镜像，或使用与旧版匹配且经过 CI 清单校验的本地归档。新版带 `image-id` 文件的备份可校验后使用归档中的本地镜像 ID 恢复。
3. 恢复后核对数据库、节点 ID、规则和历史。先让一台批准的节点连接，再验证 HTTPS、监控及一条受控规则。主控备份保存当时的数据，之后新增的数据须另行保留。

```bash
# 在已校验的发布源码工具目录，维护窗口执行
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash scripts/forwardmax-delivery.sh backup
read -rp '同一主控的备份 ID ' BACKUP_ID
sudo bash scripts/forwardmax-delivery.sh rollback "$BACKUP_ID"
sudo bash scripts/forwardmax-delivery.sh status
```

备份位于 `/opt/forwardmax-lab/backups`，可能包含节点凭据和业务历史。由管理员另行归档该项目的 HTTPS 配置和证书。节点备份、同一身份恢复及二进制回滚见面板「帮助文档 → 系统维护」或 [节点维护](DEPLOYMENT.md#systemd-测试节点升级与回滚)。

## 迁移下载位置

先把完整、经审核的 Release 工件按不可变版本目录镜像至自管 HTTPS 服务器。复制清单、签名或审核记录、工件及许可证，验证转移前后 SHA256 一致。节点继续从自己的已部署主控下载核心工件，无需更改节点配置。管理员可从自管服务器下载用于离线导入的归档，再用本地镜像 ID。现有面板一键在线升级封装固定使用原公开仓库的 Release 和 GHCR。若要让一键升级也改成自管源，在自己的源码分支一并更新 `scripts/panel-release-upgrade.sh`、`scripts/forwardmax-delivery.sh` 和 CI 的仓库/镜像约束，继续核对版本、源提交、平台和摘要。GOST 自管重建用 `FORWARDMAX_RUNTIME_LOCAL_DIR` 提供经源码固定哈希验证的工件。
