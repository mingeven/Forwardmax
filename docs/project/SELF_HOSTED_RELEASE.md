# Forwardmax 自有构建与发布

发布和运行位置归属 [mingeven/Forwardmax](https://github.com/mingeven/Forwardmax/releases)。在开发分支完成审查及测试后，从相同提交推出匹配面板版本的 `release/autonomy-X.Y.Z` 分支。原生 AMD64/ARM64 Build、Linux 用户态兼容性、隔离面板注册均为专项发布门槛。工作流以 prerelease 发布测试版本，稳定版更新检查保持独立。

1. 检查 GitHub Release 的 `forwardmax-release.json`，核对源码 SHA、版本、测试运行链接和镜像摘要。
2. 保留 `SHA256SUMS`、架构对应的签名软件源配置、二进制、SPDX 清单和对应源码归档。校验从可信 HTTPS 下载的资产与发布清单一致。
3. 在有访问权的仓库镜像中以 OCI 摘要复制镜像，或从经校验的镜像执行 `docker image save` 后校验归档并妥善保管。把 Agent 工件和部署文件一同归档。对应架构的 OCI 归档可离线导入。编译时也可设置 `FORWARDMAX_RUNTIME_LOCAL_DIR` 使用自管归档，校验仍使用源码固定摘要。
4. 部署端记录核对过的镜像摘要及源提交。面板从镜像内目录提供版本化 Agent、FXP、GOST 资产和校验值。

完整性依赖仓库权限、GitHub HTTPS、固定 OCI 摘要和 SHA-256。工作流尝试为 `SHA256SUMS` 生成 GitHub 构建来源证明。此流程没有配置独立离线签名根，不能据此验证拥有仓库写权限的攻击者造成的替换。旧目录上的额外历史版本需经运营者校验后写入对应版本目录。核心安装失败会报告缺失资产。

GOST 镜像托管使用 [runtime-v3.2.6-forwardx.2](https://github.com/mingeven/Forwardmax/releases/tag/runtime-v3.2.6-forwardx.2)。两个原始 Linux 二进制、构建记录和许可证均已从新地址下载并对照锁定摘要。该发布还附带 GOST 固定源码归档及补丁文件。

## Phase 06 候选发布

同一源码的 AMD64 与 ARM64 原生构建、Linux 兼容性、交付专项及 L3 通过后，CI 以 `vX.Y.Z-phase06-rc.<源码短 SHA>` 发布 GitHub prerelease。仓库索引按不可变摘要固定，发布前核对两个平台镜像的配置摘要、OCI 源码标签和清单。候选的 `forwardmax-release.json`、源码归档、双架构 SPDX SBOM、`SHA256SUMS` 及 L3 原始 JSONL 一同留档。稳定更新通道保持独立。

正式版本由人工核对来源、候选 L3 结果和运营授权后处理。历史长测保留为证据。现行发布不要求另购机器执行 24 小时验收。[快速验收和交付清单](PHASE_06_DELIVERY.md)
