# 测试主控升级与公网灰度操作单

本操作单使用冻结版 `v2.3.316-production-rc.24a51c3d`。主控地址为 `https://fx.mingkuajing.ccwu.cc`，升级段适用于该服务器上已经初始化的 `/opt/forwardmax-lab` SQLite 实例。命令会核对保存的域名及目录，再按现有配置保留共享反代和内部端口。主控安装形态由命令现场确认。[发布包](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.316-production-rc.24a51c3d) · [公网授权技术说明](PUBLIC_EXIT_ROLLOUT.md)

按顺序执行主控升级、节点接入和静态路径验收。实际出口调度保持关闭，取得具体隧道、节点及目标的灰度批准后才执行授权段。所有命令在对应机器的维护终端执行。

## 1. 测试主控一键升级

整段粘贴到 **主控** 的 FinalShell 终端。需要已有 Docker Compose 及 `curl`、`jq`、`tar`、`sha256sum`，并为候选镜像和旧镜像快照留出磁盘空间。升级会短暂停止面板，自动创建升级前备份，失败时尝试恢复。若命令报告当前已是同一摘要，本次无需重启，也不会生成新备份。保留输出中的 `Pre-upgrade backup ID`。

```bash
sudo bash <<'FORWARDMAX_PANEL'
set -euo pipefail
umask 077
lab=/opt/forwardmax-lab
toolkit=/opt/forwardmax-rollout/24a51c3
version=2.3.316
tag=v2.3.316-production-rc.24a51c3d
source_sha=24a51c3db3585664eda7c18272565828492d96fd
sums=551b7d590e7971a1c25c8f17ad8aa04a6e5c98691c6a221f65e55a8b6500216a
image=ghcr.io/mingeven/forwardmax@sha256:a8204bc2c93e4494de6f6ceace2a67dd03b7903877f04b07f9c0765a91446482
[[ -f "$lab/lab.env" && -d "$lab/data" ]] || { echo '未找到现有测试实例，终止升级'; exit 1; }
grep -Fxq 'DOMAIN=fx.mingkuajing.ccwu.cc' "$lab/lab.env" || { echo '保存的域名与本操作单不符'; exit 1; }
[[ ! -e "$lab/production-exit.override.yml" ]] || { echo '检测到已有公网授权，请在关闭并核对静态路径后按授权回滚段处理'; exit 1; }
command -v jq >/dev/null
docker --host unix:///var/run/docker.sock compose version
df -h "$lab" /var/tmp
work=$(mktemp -d /var/tmp/forwardmax-2316.XXXXXX)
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
install -d -m 0755 "$toolkit"
tar -xzf "$archive" --strip-components=1 -C "$toolkit" "Forwardmax-$version/scripts" "Forwardmax-$version/deploy"
bash "$toolkit/scripts/forwardmax-delivery.sh" --candidate upgrade "$work" "$sums"
curl -q -4fsS --proto '=https' --max-time 15 https://fx.mingkuajing.ccwu.cc/api/database-health
printf '\n面板地址 https://fx.mingkuajing.ccwu.cc/\n'
FORWARDMAX_PANEL
```

使用现有管理员登录，在「主机管理」核对在线节点，在「实时监控 → 转发监控」核对已有规则。升级前备份只覆盖本实例，已使用中的 NY、LiveStage 和其他站点继续使用各自的运维流程。若旧安装找不到指定目录，先确定该实例的部署方式和数据路径。

## 2. 主控备份与回滚

升级块已经保存 SQLite、部署环境和原镜像。单独制作备份时执行这一行。备份过程会短暂停止面板，所有备份位于 `/opt/forwardmax-lab/backups`，仅保留在受限位置。授权文件和共享反代站点由各自的变更单另行保存。

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash /opt/forwardmax-rollout/24a51c3/scripts/forwardmax-delivery.sh backup
```

回滚会以该备份替换面板 SQLite，之后产生的数据库变更需事先保留。若已启用公网灰度，先停止实际调度并核对入口已经回到静态路径，再执行此块。程序验证备份校验和并恢复旧镜像和数据库。

```bash
sudo bash <<'FORWARDMAX_ROLLBACK'
set -euo pipefail
lab=/opt/forwardmax-lab
delivery=/opt/forwardmax-rollout/24a51c3/scripts/forwardmax-delivery.sh
read -rp '粘贴升级前的备份 ID ' backup </dev/tty
[[ "$backup" =~ ^[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{6}$ ]]
(cd "$lab/backups/$backup" && sha256sum --check --strict SHA256SUMS)
if [[ -f "$lab/production-exit.override.yml" ]]; then
  mv -- "$lab/production-exit.override.yml" "$lab/production-exit.override.disabled-$(date -u +%Y%m%dT%H%M%S%NZ)"
fi
bash "$delivery" rollback "$backup"
bash "$delivery" status
FORWARDMAX_ROLLBACK
```

回滚后从原管理员 IPv4 登录，核对账号、规则和隧道。确认恢复正确后重新开放节点接入。

```bash
sudo bash /opt/forwardmax-rollout/24a51c3/scripts/forwardmax-delivery.sh open
```

## 3. 入口安装与出口组统一安装

面板升级通过后，先从已核对镜像的 HTTPS 主控取得两段安装脚本的 SHA-256。脚本根据面板 URL 和设置生成，主控地址或安装设置变化后重新核对。把两行哈希复制到节点维护终端即可。

```bash
(
  set -euo pipefail
  panel=https://fx.mingkuajing.ccwu.cc
  for script in install.sh discovery.sh; do
    hash=$(curl -q -4fsS --proto '=https' --max-time 30 "$panel/api/agent/$script" | sha256sum)
    printf '%s %s\n' "$script" "${hash%% *}"
  done
)
```

- **入口**在「主机管理 → 添加主机」选择当前 HTTPS 地址，临时开启「允许新机器自动注册」，从统一安装命令复制最后的接入密钥。安装注册时面板会为这台入口签发独立节点凭据。确认入口上线后关闭自动发现。
- **出口组**先在「主机管理 → 分组」新建并启用出口分组，随后到「智能调度 → 入口出口组管理 → 出口组统一安装」，选定该组并点击「生成安装命令」。从面板生成的命令记录 `FORWARDMAX_EXIT_GROUP_ID` 的数值和组接入密钥。两台新出口使用同一组编号和接入密钥，分别注册各自节点身份。
- **已有节点**保留现有凭据，先备份再选升级。将已经注册的出口通过面板加入目标分组。退出维护前在面板确认两个出口均在线，再关闭统一安装或轮换接入密钥。

每台节点粘贴同一个命令块。按提示选择 `entry`、`exit` 或 `upgrade`。令牌和组密钥采用静默输入。命令需要 Linux systemd、`curl`、`jq` 和到主控的 IPv4 HTTPS。入口填自动发现接入密钥，出口填对应出口组的接入密钥。

```bash
sudo bash <<'FORWARDMAX_NODE'
set -euo pipefail
umask 077
panel=https://fx.mingkuajing.ccwu.cc
version=2.3.316
source_sha=24a51c3db3585664eda7c18272565828492d96fd
delivery_sha=dcc34d78cf717ab16c132e2afa4832108a4d7b6807bc48acdc56999c05782660
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
read -rp '操作 entry / exit / upgrade ' role </dev/tty
case "$role" in entry|exit|upgrade) ;; *) exit 2 ;; esac
if [[ "$role" != upgrade ]]; then
  [[ ! -f /etc/forwardx/agent/config.json && ! -f /etc/forwardx-agent/config.json ]] ||
    { echo '已有节点配置，请在管理后台核对身份并选 upgrade'; exit 1; }
fi
read -rp '主控给出的 install.sh SHA-256 ' installer_sha </dev/tty
[[ "$installer_sha" =~ ^[a-f0-9]{64}$ ]]
curl -q -4fsSL --proto '=https' --proto-redir '=https' --max-time 60 \
  "https://raw.githubusercontent.com/mingeven/Forwardmax/$source_sha/scripts/forwardmax-agent-delivery.sh" \
  -o "$work/forwardmax-agent-delivery.sh"
printf '%s  %s\n' "$delivery_sha" "$work/forwardmax-agent-delivery.sh" | sha256sum -c -
export FORWARDX_INSTALL_MIMIC=no
case "$role" in
  entry)
    read -rp '主控给出的 discovery.sh SHA-256 ' discovery_sha </dev/tty
    read -rsp '添加主机页面的自动发现接入密钥 ' credential </dev/tty
    printf '\n'
    [[ "$credential" =~ ^[a-f0-9]{64}$ && "$discovery_sha" =~ ^[a-f0-9]{64}$ ]]
    curl -q -4fsS --proto '=https' --max-time 90 "$panel/api/agent/discovery.sh" -o "$work/discovery.sh"
    printf '%s  %s\n' "$discovery_sha" "$work/discovery.sh" | sha256sum -c -
    grep -Fq FORWARDMAX_NODE_INSTALLER_SHA256 "$work/discovery.sh"
    bash -n "$work/discovery.sh"
    PANEL_URL="$panel" FORWARDMAX_AGENT_RELEASE_VERSION="$version" \
      FORWARDMAX_EXIT_GROUP_ID=0 FORWARDMAX_NODE_INSTALLER_SHA256="$installer_sha" \
      bash "$work/discovery.sh" "$credential" </dev/tty
    ;;
  exit)
    read -rp '出口组编号 ' group </dev/tty
    read -rp '主控给出的 discovery.sh SHA-256 ' discovery_sha </dev/tty
    read -rsp '出口组接入密钥 ' credential </dev/tty
    printf '\n'
    printf '%s\n' "$credential" > "$work/group.key"
    bash "$work/forwardmax-agent-delivery.sh" enroll "$panel" "$version" "$installer_sha" "$discovery_sha" "$group" "$work/group.key" </dev/tty
    ;;
  upgrade)
    bash "$work/forwardmax-agent-delivery.sh" upgrade "$panel" "$version" "$installer_sha" </dev/tty
    ;;
esac
systemctl is-active forwardx-agent.service
fwxm agent info
FORWARDMAX_NODE
```

节点在线后核对 Agent `2.2.223`。隧道启动后核对实际运行的 FXP `2.2.125`，并确认主控只使用 IPv4 HTTPS。保留各节点独立的安装身份和规则绑定。

## 4. 节点备份与回滚

在节点的维护窗口执行备份。它暂停 Agent 以保存身份、配置及持久状态，同时保存 Agent、GOST 和 FXP 二进制。仅在已有 Agent 的节点使用。新节点接入后也可用它保存初始身份。

```bash
sudo bash <<'FORWARDMAX_NODE_BACKUP'
set -euo pipefail
umask 077
systemctl is-active --quiet forwardx-agent.service
backup=$(mktemp -d /var/backups/forwardmax-node.XXXXXX)
for bin in forwardx-agent forwardx-runtime forwardx-fxp; do
  cp -aL "/usr/local/bin/$bin" "$backup/$bin"
done
trap 'systemctl start forwardx-agent.service' EXIT
systemctl stop forwardx-agent.service
paths=()
for path in etc/forwardx/agent etc/forwardx-agent var/lib/forwardx-agent; do
  [[ ! -e /$path ]] || paths+=("$path")
done
(( ${#paths[@]} > 0 ))
tar -C / -czf "$backup/node-state.tar.gz" "${paths[@]}"
(cd "$backup" && sha256sum forwardx-agent forwardx-runtime forwardx-fxp node-state.tar.gz > SHA256SUMS)
printf '节点备份目录 %s\n' "$backup"
FORWARDMAX_NODE_BACKUP
```

执行节点版本回滚前关闭面板调度，确认新连接使用已批准的静态路径。先选 `binaries` 以保留当前身份和规则状态。节点身份或状态损坏时才选 `full`，并使用同一台机器的备份。按提示保存该节点当前必要状态后在维护窗口执行。

```bash
sudo bash <<'FORWARDMAX_NODE_ROLLBACK'
set -euo pipefail
umask 077
read -rp '该节点的完整备份目录 ' backup </dev/tty
read -rp '恢复范围 binaries / full ' scope </dev/tty
[[ "$backup" =~ ^/var/backups/forwardmax-node\.[A-Za-z0-9]+$ ]]
[[ "$scope" == binaries || "$scope" == full ]]
cd "$backup"
sha256sum --check --strict SHA256SUMS
systemctl stop forwardx-agent.service
if [[ "$scope" == full ]]; then
  tar -C / -xzf node-state.tar.gz
fi
profile=/etc/systemd/system/forwardx-agent.service.d/60-production-exit.conf
if [[ -f "$profile" ]]; then
  mv -- "$profile" "$profile.disabled-$(date -u +%Y%m%dT%H%M%S%NZ)"
fi
systemctl daemon-reload
for bin in forwardx-agent forwardx-runtime forwardx-fxp; do
  install -m 0755 "$bin" "/usr/local/bin/.$bin.rollback"
  mv -fT "/usr/local/bin/.$bin.rollback" "/usr/local/bin/$bin"
done
systemctl start forwardx-agent.service
systemctl is-active forwardx-agent.service
fwxm agent info
FORWARDMAX_NODE_ROLLBACK
```

回滚后核对运行进程版本，尤其是 Agent 接管的 FXP 进程。仍在运行的 FXP 保留原二进制和启动环境。需要更换时只在获批的维护窗口排空并重启专用隧道。避免用其他节点的备份恢复本机身份。

## 5. 面板内配置出口负载均衡

1. 在「主机管理 → 分组」确认专用出口组已启用，顺序为主出口 A、备用出口 B，灰度推荐选择「主备模式 - 自上而下」作为静态回退策略。两台出口在线并配置同步。在各组成员的连接地址中填写其公网 IPv4，核对每个出口的主机 ID。
2. 在「链路管理」新建专用隧道。只选一台固定入口，选择上一步的「出口组」，使用 ForwardX、V1、正向直连和两跳拓扑。选择含多个成员的出口组启用隧道既有出口选择能力。将连接地址明确填写为每个出口的公网 IPv4，并逐一记录入口实际拨号使用的端口和出口监听端口。留在停用状态直到灰度准备完成。
3. 在「转发规则」新增一条专用规则，类型选 GOST、协议选 TCP，绑定上一步的唯一隧道。输入入口业务监听端口、最终目标公网 IPv4 和目标 TCP 端口，先保存后停用。记下隧道 ID、规则 ID、入口与出口主机 ID 及出口组 ID。
4. 在「实时监控 → 主机监控」的主机设置中，为入口和出口选业务网卡并保存实际上下行容量。共享链路在「智能调度 → 容量管理」填写一个真实的共享上游组及对应方向限额。同一出口只属于一个共享上游组。保留现有容量 JSON 的其他条目。容量缺失、探测过期、状态不就绪或没有剩余配额时，先修正对应数据。
5. 启用专用隧道和规则，保持「生产出口执行」为 `off`，先从授权客户端建立 IPv4 TCP，记录静态路径上的实际出口、Mbps、丢包和重传。需要安装授权环境时，再停用这条空载专用隧道，为节点启动新 FXP 进程留出维护窗口。
6. 「智能调度 → 调度策略」的普通调度模式提供关闭和影子评估。实际公网切换由同页独立的「生产出口执行」控制。实际执行只覆盖该 FXP v1 隧道的新 TCP；独立 GOST、Guard、UDP 按原规则转发。首轮策略把 A 的 `priority` 设为 0，B 设为 10，均为 `eligible`。

共享上游 JSON 格式如下。替换编号和实测容量，保存前合并已有条目。按独享带宽配置的节点无需为它创建共享上游。

```json
{"reservePercent":25,"upstreams":[{"id":1,"name":"本次灰度的共享上游","hosts":[21,22],"uploadMbps":100,"downloadMbps":100}]}
```

## 6. 一次录入公网授权

先确认已经批准这条隧道、规则和端点的真实灰度。以下块在 **主控** 执行，输入一次审批号及面板 ID，生成权限为 0600 的授权 JSON、对应 SHA-256 及策略 JSON。要填写的是隧道连接地址和目标服务端口，入口的业务监听端口无需写入白名单。每份授权文件应使用独立审批号。

```bash
(
  set -euo pipefail
  umask 077
  work=$(mktemp -d "${HOME}/forwardmax-pilot.XXXXXX")
  read -rp '审批号 ' approval
  [[ "$approval" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]
  read -rp '隧道ID 入口ID 出口组ID 主出口ID 备用出口ID 规则ID（用空格分开） ' tunnel entry group a b rule
  for id in "$tunnel" "$entry" "$group" "$a" "$b" "$rule"; do [[ "$id" =~ ^[1-9][0-9]{0,9}$ && "$id" -le 2147483647 ]]; done
  [[ "$entry" != "$a" && "$entry" != "$b" && "$a" != "$b" ]]
  read -rp '主出口公网 IPv4:隧道端口 ' ep_a
  read -rp '备用出口公网 IPv4:隧道端口 ' ep_b
  read -rp '最终目标公网 IPv4:TCP端口 ' target
  for endpoint in "$ep_a" "$ep_b" "$target"; do
    [[ "$endpoint" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}:[1-9][0-9]{0,4}$ ]]
    ip=${endpoint%:*}
    IFS=. read -r x y z w <<< "$ip"
    for octet in "$x" "$y" "$z" "$w"; do
      [[ "$octet" =~ ^(0|[1-9][0-9]{0,2})$ && "$octet" -le 255 ]]
    done
    port=${endpoint##*:}
    (( port <= 65535 ))
    (( x > 0 && x < 224 && x != 10 && x != 127 &&
       !(x == 100 && y >= 64 && y <= 127) && !(x == 169 && y == 254) &&
       !(x == 172 && y >= 16 && y <= 31) &&
       !(x == 192 && (y == 168 || (y == 0 && (z == 0 || z == 2)) || (y == 88 && z == 99))) &&
       !(x == 198 && (y == 18 || y == 19 || (y == 51 && z == 100))) &&
       !(x == 203 && y == 0 && z == 113) )) || { echo "非可授权的公网 IPv4 $endpoint"; exit 1; }
  done
  [[ "$ep_a" != "$ep_b" ]]
  read -rp '已审批峰值 Mbps（留空为 12） ' peak
  peak=${peak:-12}
  jq -en --argjson p "$peak" '$p > 0 and $p <= 10000' >/dev/null
  cd "$work"
  jq -n --arg approval "$approval" --argjson t "$tunnel" --argjson e "$entry" --argjson g "$group" \
    --argjson a "$a" --argjson b "$b" --argjson r "$rule" --arg epA "$ep_a" --arg epB "$ep_b" --arg target "$target" '
    {authorizationId:$approval,tunnels:[{tunnelId:$t,entryHostId:$e,deviceGroupId:$g,
    exits:[{hostId:$a,endpoint:$epA},{hostId:$b,endpoint:$epB}],rules:[{id:$r,target:$target}]}]}
  ' > production-exit.json
  jq --argjson peak "$peak" '
    {mode:"production",authorizationId,peakMbps:$peak,resilience:{autonomySeconds:0},
    tunnels:[.tunnels[] | {tunnelId,entryHostId,deviceGroupId,rules:[.rules[] | {id}],
    members:[.exits | to_entries[] | {hostId:.value.hostId,state:"eligible",weight:50,priority:(10*.key)}]}]}
  ' production-exit.json > panel-policy.json
  sha256sum production-exit.json > production-exit.sha256
  cat production-exit.sha256
  printf '授权目录 %s\n' "$PWD"
)
```

将 `production-exit.json` 和 `production-exit.sha256` 从该目录原样交付给入口和两台出口。先通过审批记录核对摘要，再在每台机器的文件目录执行对应块。策略 JSON 留在主控。面板和节点均关闭隔离测试开关。

**主控**安装只读授权文件。此步骤只重建面板容器，按已有配置自动识别共享或独立反代。

```bash
(
  set -euo pipefail
  sha256sum --check --strict production-exit.sha256
  lab=/opt/forwardmax-lab
  toolkit=/opt/forwardmax-rollout/24a51c3
  mode=$(sudo awk -F= '$1=="DEPLOY_MODE" {print $2}' "$lab/lab.env")
  case "${mode:-standalone}" in
    shared) manifest=lab-panel.shared.compose.yml ;;
    standalone) manifest=lab-panel.compose.yml ;;
    *) exit 2 ;;
  esac
  sudo install -o root -g root -m 0600 production-exit.json "$lab/production-exit.json"
  sudo install -o root -g root -m 0600 "$toolkit/deploy/production-exit.override.yml" "$lab/production-exit.override.yml"
  sudo docker --host unix:///var/run/docker.sock compose --project-name forwardmax-lab \
    --project-directory "$lab" --env-file "$lab/lab.env" \
    -f "$lab/$manifest" -f "$lab/production-exit.override.yml" up -d --no-deps panel
  sudo bash "$toolkit/scripts/forwardmax-delivery.sh" status
)
```

**入口及两台出口**在各自维护窗口粘贴以下块。授权路径与紧急停用标记均在本机受限目录。重启 Agent 后启用空载专用隧道和规则，确保新 FXP 进程继承授权配置。

```bash
(
  set -euo pipefail
  sha256sum --check --strict production-exit.sha256
  sudo install -D -o root -g root -m 0600 production-exit.json /etc/forwardx-agent/production-exit.json
  sudo install -d -m 0755 /etc/systemd/system/forwardx-agent.service.d
  printf '%s\n' '[Service]' 'Environment=FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE=/etc/forwardx-agent/production-exit.json' |
    sudo tee /etc/systemd/system/forwardx-agent.service.d/60-production-exit.conf >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl restart forwardx-agent.service
  sudo systemctl is-active forwardx-agent.service
)
```

保持策略关闭，复核启用后的静态路径和节点状态。从主控查看 `cat panel-policy.json` 的内容，在「智能调度 → 调度策略 → 生产出口执行」粘贴并保存。确认「故障管理」的入口租约、出口探测与实际规则一致后，再增加新连接。首轮设置零自治时间。主控失联后策略可使用现有租约直至到期，随后受管新连接停止接纳。已有健康连接持续转发。[授权与静态回退机制](PUBLIC_EXIT_ROLLOUT.md#人工授权及灰度启用)

## 7. 紧急停用与实际业务灰度清单

主控在线时点击「生产出口执行 → 关闭出口执行」，确认静态路径仍健康。主控失联时在授权入口粘贴下面的命令。标记持续拦截该节点上后续生产租约。先核对本入口其余获批隧道的影响范围。只有明确批准恢复、面板仍处于关闭状态且静态路径核对通过后，才由入口管理员移除停用标记。确认回退后再按第 2 节或第 4 节做版本回滚。

```bash
(
  set -euo pipefail
  read -rp '灰度隧道 ID ' tunnel
  [[ "$tunnel" =~ ^[1-9][0-9]*$ ]]
  socket="/run/forwardx-agent/fxp-entry-group-v1-$tunnel.json.sock"
  sudo test -S "$socket"
  sudo install -m 0600 /dev/null /etc/forwardx-agent/production-exit.json.stop
  sudo curl -q -fsS --max-time 5 --unix-socket "$socket" -H 'Content-Type: application/json' \
    --data '{}' http://localhost/tcp-exit-policy
  sudo curl -q -fsS --max-time 5 --unix-socket "$socket" http://localhost/tcp-exit-faults
)
```

| 顺序 | 核对项 |
| --- | --- |
| 开始前 | 记录备份 ID、审批号、主控及节点版本、受影响的一条规则、操作人和回退条件。确认面板 A 记录、HTTPS、实际 TCP 两跳和目标均走 IPv4。 |
| 静态对照 | 仅接一条授权测试业务，记录吞吐、RTT、重传、规则实际出口和源端应用状态。检查主备静态容量都能承受回退流量。 |
| 启用后 | 确认有效租约、组成员、出口探测、共享上游剩余容量和实际出口归属。逐条建立新 TCP，核对主出口可用且没有异常拒收。 |
| 温和切换 | 保留一条健康长连接，把主出口的策略状态改成 `drain`。确认原连接持续收发，新连接走备用出口，再恢复主出口 `eligible`。 |
| 停用 | 关闭生产出口执行并核对新连接的静态路径。授权的隔离入口可核对本地紧急停用命令，保持健康长连接收发。 |
| 停止条件 | 实际出口不符、指标过期、持续拥塞、意外拒收、健康连接断开或容量证据缺失时，停止扩量并回退。记录时间、规则 ID、连接与指标，应用端掉帧从应用自身记录。 |

可在入口或出口的授权维护终端使用以下只读命令核对实际主控对端及套接字地址族。对照灰度端口逐条核对，`ss -6tn` 中其他服务的连接不计入这次灰度。浏览器及应用端另行记录推流状态。

```bash
curl -q -4fsS --proto '=https' --max-time 10 -o /dev/null \
  -w '主控 IPv4 %{remote_ip} HTTP %{http_code}\n' https://fx.mingkuajing.ccwu.cc/api/database-health
sudo ss -4tn
sudo ss -6tn
```

测试结束保持自动调度关闭。经批准扩大范围前，逐条核对新规则和实际端口是否纳入授权。当前操作单复用冻结版既有专项证据。[已通过的 CI](https://github.com/mingeven/Forwardmax/actions/runs/46360253965)
