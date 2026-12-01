# 面板内置中文帮助

登录面板后，从左侧「帮助文档」或页脚的「帮助文档」进入。帮助内容在发布时打包进面板。普通登录用户可以阅读，后台配置仍使用原有权限。「系统设置」的侧栏开关可隐藏导航入口。

九个章节覆盖快速入门、安装部署、转发规则、实时监控、原生出口组、故障处理、常见问题、系统维护及版本更新。新版示例覆盖单机直转、双机隧道及多出口轮询。见 [简化版部署](SIMPLIFIED_OPERATIONS.md)。手机使用章节下拉列表，桌面使用左侧章节导航。搜索可以查教程正文、菜单名或命令，搜索结果链接能直接定位小节。

日常维护修改 [教程源文件](../../client/src/help/manual.ts)。每篇教程依次设置用途、菜单位置、步骤、成功判断和故障排查。命令参数使用示例域名、文档保留地址或用户现场输入值。真实凭据、业务地址和授权信息放在对应的变更记录。技术资料仍保留在 [中文用户手册](USER_MANUAL.md) 与 [公网灰度](PUBLIC_EXIT_ROLLOUT.md)。

## 候选版一键升级

适用于已初始化的 `/opt/forwardmax-lab` SQLite 主控。在授权维护窗口执行整块命令。升级会短暂停止面板。旧镜像和数据库由现有安装器自动保存，请保留升级前备份编号。若实例已启用公网出口执行，先按灰度手册关闭并确认静态路径。

```bash
sudo bash <<'FMX_HELP_UPGRADE'
set -euo pipefail
umask 077
tag=v2.3.317-help-rc.ae991f00
source_sha=ae991f004cf0a5d612826f232131f83f0334c987
sums=58ca49632dc2333acd0fbd7ca28f96d5c7f8bc01d3d3928f8b73fa6b948f92f1
image=ghcr.io/mingeven/forwardmax@sha256:68c1b7de2993f0326cea3bf7c95ab54bdb577f9c0ea7159e074e2f8a388e63a6
version=2.3.317
lab=/opt/forwardmax-lab
[[ -f "$lab/lab.env" && -d "$lab/data" ]] || { echo '未找到已初始化的 Forwardmax 实例'; exit 1; }
command -v jq >/dev/null
work=$(mktemp -d /var/tmp/forwardmax-help.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
archive="forwardmax-source-$version.tar.gz"
for file in SHA256SUMS forwardmax-release.json "$archive"; do
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/$file" -o "$file"
done
printf '%s  SHA256SUMS\n' "$sums" | sha256sum -c -
for file in forwardmax-release.json "$archive"; do
  awk -v name="$file" 'NF==2 && $2==name {print; n++} END {if (n != 1) exit 1}' SHA256SUMS |
    sha256sum -c --strict -
done
jq -e --arg version "$version" --arg sha "$source_sha" --arg image "$image" \
  '.panel_version==$version and .source_sha==$sha and .image==$image and .channel=="test"' forwardmax-release.json
toolkit=/opt/forwardmax-rollout/2.3.317-help
install -d -m 0755 "$toolkit"
tar -xzf "$archive" --strip-components=1 -C "$toolkit" "Forwardmax-$version/scripts" "Forwardmax-$version/deploy"
bash "$toolkit/scripts/forwardmax-delivery.sh" --candidate upgrade "$work" "$sums"
FMX_HELP_UPGRADE
```

升级后用现有账号打开面板，点击「帮助文档」。手动回滚前核对备份编号和现有业务状态，使用已经校验过的同一实例工具与备份。若主控挂载了公网授权覆盖文件，按 [公网灰度回滚步骤](PUBLIC_EXIT_ROLLOUT.md#紧急停止与版本回滚) 处理后再执行下面命令。

```bash
read -rp '升级前的备份 ID ' BACKUP_ID
sudo bash /opt/forwardmax-rollout/2.3.317-help/scripts/forwardmax-delivery.sh rollback "$BACKUP_ID"
sudo bash /opt/forwardmax-rollout/2.3.317-help/scripts/forwardmax-delivery.sh status
# 从原管理员 IPv4 核对数据后，再开放已授权节点接入。
# sudo bash /opt/forwardmax-rollout/2.3.317-help/scripts/forwardmax-delivery.sh open
```

## 页面验收

v2.3.317 帮助候选版核对了原生 AMD64、ARM64 镜像、源码提交、清单、SBOM 和截图 SHA-256。初次浏览器检查的侧栏定位与现有按钮不符。在同一份 AMD64 镜像上修正浏览器夹具并完成复测，覆盖登录访问、普通用户配置接口拒绝、导航、搜索、剪贴板、浅色和深色主题、移动端及返回顶部。测试页面访问时阻断外部 HTTPS。原有转发、规则监控、出口调度和容灾沿用冻结版，无需重跑网络压力测试。[原生镜像构建](https://github.com/mingeven/Forwardmax/actions/runs/46396926132) · [浏览器复测](https://github.com/mingeven/Forwardmax/actions/runs/46398831638) · [发布工作流](https://github.com/mingeven/Forwardmax/actions/runs/46399347072)

- 桌面浅色及网络拓扑（1440 × 980）。[截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.317-help-rc.ae991f00/help-desktop.png)
- 桌面深色及出口智能负载均衡（1440 × 980）。[截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.317-help-rc.ae991f00/help-dark.png)
- 手机视口及实时监控（390 × 844）。[截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.317-help-rc.ae991f00/help-mobile.png)
- 浏览器验证摘要。[验收记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.317-help-rc.ae991f00/help-review.txt) · [SHA-256 清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.317-help-rc.ae991f00/SHA256SUMS)

