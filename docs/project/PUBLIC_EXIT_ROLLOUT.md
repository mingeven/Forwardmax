# 公网 IPv4 出口灰度

本页面向已取得主控、入口、出口和目标服务操作授权的运营者。主控默认关闭实际调度。首轮使用一条已批准的测试业务、一个固定入口、两个出口及独立的新隧道。验证静态转发和回退路径后再拨入灰度流量。

现有测试主控的固定版本升级、入口和出口统一接入及灰度核对见配套操作单。[测试主控操作单](TEST_PANEL_ROLLOUT.md)

## 版本及安装

灰度预发布版本为 `v2.3.316-production-rc.24a51c3d`。已核对 AMD64、ARM64 OCI 工件、源码、双架构 SBOM 及 SHA-256。镜像为 `ghcr.io/mingeven/forwardmax@sha256:a8204bc2c93e4494de6f6ceace2a67dd03b7903877f04b07f9c0765a91446482`。[发布包](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.316-production-rc.24a51c3d)

在变更单中记录候选标签、源码、审核通过的 `SHA256SUMS` 摘要、主控及节点备份编号。在授权维护窗口运行固定版本命令。新主控须先完成 SQLite 管理员初始化，再执行 `open`。

```bash
VERSION=2.3.316
RELEASE_TAG=v2.3.316-production-rc.24a51c3d
SOURCE_SHA=24a51c3db3585664eda7c18272565828492d96fd
REVIEWED_SUMS=551b7d590e7971a1c25c8f17ad8aa04a6e5c98691c6a221f65e55a8b6500216a
git clone --branch "$RELEASE_TAG" --depth 1 https://github.com/mingeven/Forwardmax.git Forwardmax-rollout
cd Forwardmax-rollout
test "$(git rev-parse HEAD)" = "$SOURCE_SHA" || exit 1
BUNDLE="$(mktemp -d)"
for file in SHA256SUMS forwardmax-release.json "forwardmax-source-$VERSION.tar.gz"; do
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$RELEASE_TAG/$file" -o "$BUNDLE/$file" || exit 1
done
scripts/forwardmax-delivery.sh --candidate check "$BUNDLE" "$REVIEWED_SUMS"
```

新装使用共享反向代理。将生成的专用站点交由现有代理管理员应用，按初始管理员来源 IPv4 完成登录并核验 HTTPS。独立 Caddy 模式使用 `--mode standalone`。

```bash
sudo scripts/forwardmax-delivery.sh --candidate install "$BUNDLE" "$REVIEWED_SUMS" \
  "$PANEL_DOMAIN" "$BIND_IPV4" "$ADMIN_SOURCE_IPV4" --mode shared --port 9810
sudo scripts/forwardmax-delivery.sh open
```

已有主控先核对升级备份、镜像快照和运行状态。用新脚本执行升级并记录输出的备份编号。

```bash
sudo scripts/forwardmax-delivery.sh backup
sudo scripts/forwardmax-delivery.sh --candidate upgrade "$BUNDLE" "$REVIEWED_SUMS"
sudo scripts/forwardmax-delivery.sh status
```

## 节点接入及升级

采用面板中「智能调度 → 入口出口组管理 → 出口组统一安装」签发的组接入密钥。每台节点需要独立身份。root 将短期组密钥安全保存到 `/root/forwardmax-exit-group.key`，权限为 0600。接入完成后轮换或关闭组登记。在与发布镜像一致的 HTTPS 面板上审查两个脚本的内容和 SHA-256，填写审核记录中的 `REVIEWED_INSTALLER_SHA` 和 `REVIEWED_DISCOVERY_SHA`。

```bash
sudo scripts/forwardmax-agent-delivery.sh enroll "$HTTPS_PANEL" "$VERSION" \
  "$REVIEWED_INSTALLER_SHA" "$REVIEWED_DISCOVERY_SHA" "$EXIT_GROUP_ID" /root/forwardmax-exit-group.key
sudo scripts/forwardmax-agent-delivery.sh status
```

已有入口和出口先按节点备份流程保存工件、身份和状态，再逐台执行固定版本升级。新入口使用面板签发的单节点凭据，把已审核的 `/api/agent/install.sh` 下载到受限目录、核对 SHA-256 后执行 `PANEL_URL="$HTTPS_PANEL" FORWARDX_AGENT_RELEASE_VERSION="$VERSION" bash install.sh install "$NODE_TOKEN"`，凭据只在受限维护会话中使用。升级及开通后核对面板 2.3.316、Agent 2.2.223 和 **实际运行** 的 FXP 2.2.125。[节点备份及回滚命令](DEPLOYMENT.md#systemd-测试节点升级与回滚)

```bash
sudo scripts/forwardmax-agent-delivery.sh upgrade "$HTTPS_PANEL" "$VERSION" "$REVIEWED_INSTALLER_SHA"
sudo scripts/forwardmax-agent-delivery.sh info
```

## 人工授权及灰度启用

1. 先批准变更单，记录授权编号、隧道 ID、入口主机 ID、出口设备组、每个出口主机及准确的公网 IPv4 监听端口、每条 TCP 规则及准确的公网 IPv4 目标端口。确认面板域名有 IPv4 A 记录、HTTPS 代理可信、节点采用各自凭据，IPv4 传输、目标和静态回退路径已经独立测通。
2. 使用前向、直连、无中继的 FXP v1 平衡隧道。入口固定为一台。先保存停用的灰度隧道和规则以取得 ID，通过授权核对后再启用。智能执行仅管理该隧道内已批准的 TCP 新连接，同一 FXP 入口运行时的全部 TCP 规则都要列入授权。面板中的转发类型为 `gost` 时，智能执行仍发生在 FXP 隧道中。独立 GOST、Guard、UDP 和其他 FXP 版本保持原有转发方式。
3. 填写每个出口上下行容量、安全预留、共享上游组和每条业务预计峰值。首次启用建议以备用节点较低优先级、零自治时间开始，验证出口组和规则已同步。容量证据缺失或探测失败会停止接纳相应新连接。部署或改动授权文件需要重建相关进程，使用空载的专用灰度隧道并安排维护窗口。

下例生成一条规则的授权记录。所有 ID 和端点必须替换为同一变更单批准的值。IPv4 地址必须是公网字面量，端口不可省略。以同一内容和校验值分发给主控、入口和两个出口，权限 0600，所有者为对应进程用户。由 root 运行的默认部署使用 root 所有。

```bash
umask 077
jq -n --arg id "$AUTHORIZATION_ID" --argjson tunnel "$TUNNEL_ID" --argjson entry "$ENTRY_ID" \
  --argjson group "$EXIT_GROUP_ID" --argjson a "$EXIT_A_ID" --argjson b "$EXIT_B_ID" \
  --arg epA "$EXIT_A_IPV4_PORT" --arg epB "$EXIT_B_IPV4_PORT" \
  --argjson rule "$RULE_ID" --arg target "$TARGET_IPV4_PORT" '
  {authorizationId:$id,tunnels:[{tunnelId:$tunnel,entryHostId:$entry,deviceGroupId:$group,
    exits:[{hostId:$a,endpoint:$epA},{hostId:$b,endpoint:$epB}],rules:[{id:$rule,target:$target}]}]}
' > production-exit.json
sha256sum production-exit.json
```

主控侧安装只读挂载配置。共享部署选 `lab-panel.shared.compose.yml`，独立部署选 `lab-panel.compose.yml`。只重建面板容器。

```bash
BASE_COMPOSE=lab-panel.shared.compose.yml
sudo install -o root -g root -m 0600 production-exit.json /opt/forwardmax-lab/production-exit.json
sudo install -o root -g root -m 0600 deploy/production-exit.override.yml /opt/forwardmax-lab/production-exit.override.yml
sudo docker --host unix:///var/run/docker.sock compose --project-name forwardmax-lab \
  --project-directory /opt/forwardmax-lab --env-file /opt/forwardmax-lab/lab.env \
  -f "/opt/forwardmax-lab/$BASE_COMPOSE" -f /opt/forwardmax-lab/production-exit.override.yml up -d --no-deps panel
sudo scripts/forwardmax-delivery.sh status
```

在专用的已授权入口和出口上添加以下 systemd 配置。面板与节点均保持隔离测试开关关闭。仅在批准的节点维护窗口重启 Agent，随后启用预先登记的空载灰度隧道，让新启动的 FXP 进程继承授权环境。已有被 Agent 接管的 FXP 进程仍使用启动时的环境。

```bash
sudo install -D -o root -g root -m 0600 production-exit.json /etc/forwardx-agent/production-exit.json
sudo install -d -m 0755 /etc/systemd/system/forwardx-agent.service.d
printf '%s\n' '[Service]' 'Environment=FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE=/etc/forwardx-agent/production-exit.json' |
  sudo tee /etc/systemd/system/forwardx-agent.service.d/60-production-exit.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl restart forwardx-agent.service
```

经再次核对静态路径后，用以下命令生成策略 JSON。首个授权出口应为静态主出口。由面板管理员在「智能调度 → 调度策略 → 生产出口执行」核对生成结果并保存。保存后确认审计记录及入口、出口状态，先建立一条长 TCP，确认规则 Mbps、RTT、重传、实际出口，再将灰度主出口设为排空并建立新连接验证备用出口。确认原连接持续收发后恢复原设置。灰度阶段只观察授权业务。

```bash
jq --argjson peak "$APPROVED_PEAK_MBPS" '
  {mode:"production",authorizationId,peakMbps:$peak,resilience:{autonomySeconds:0},
   tunnels:[.tunnels[] | {tunnelId,entryHostId,deviceGroupId,rules:[.rules[] | {id}],
     members:[.exits | to_entries[] | {hostId:.value.hostId,state:"eligible",weight:50,priority:(10*.key)}]}]}
' production-exit.json
```

从实时监控对照原本的可用性、吞吐及丢包。触发拒收、目标漂移、容量不足、持续拥塞或监控归属异常时停止扩量，核对「故障管理」后回到已审核的静态路径。长连接正常期间保持原出口；故障连接需要由客户端重新建立。

## 紧急停止与版本回滚

主控在线时在「调度策略」点击「关闭出口执行」，确认入口报告退出受管状态、健康连接继续收发及新连接走审批过的静态路径。主控失联时在授权入口先建立持久停用标记，再清除当前 FXP 策略。标记会拒绝后续租约，即使主控恢复。保留标记直至新的变更批准并再次核对静态路径及容量。命令成功且静态路径验证通过后，该节点已退出智能入口配额，预先确认静态路径容量足以承载回退业务。

```bash
[[ "$TUNNEL_ID" =~ ^[1-9][0-9]*$ ]] || exit 2
FXP_SOCKET="/run/forwardx-agent/fxp-entry-group-v1-$TUNNEL_ID.json.sock"
sudo install -m 0600 /dev/null /etc/forwardx-agent/production-exit.json.stop
sudo curl -fsS --unix-socket "$FXP_SOCKET" -H 'Content-Type: application/json' \
  --data '{}' http://localhost/tcp-exit-policy
sudo curl -fsS --unix-socket "$FXP_SOCKET" http://localhost/tcp-exit-faults
```

版本回滚前关闭面板策略，确认所有受管入口均已回到静态转发，再移走面板授权覆盖文件和节点环境覆盖文件，安排维护窗口恢复版本。回滚命令使用同一实例的升级前备份，核对 HTTPS、SQLite 账号、节点上线、实际转发及规则级计量。回滚节点前验证已保存的工件校验和并逐台执行，维护期间受影响的节点连接需重连。[节点完整回滚命令](DEPLOYMENT.md#systemd-测试节点升级与回滚)

```bash
sudo mv -- /opt/forwardmax-lab/production-exit.override.yml /opt/forwardmax-lab/production-exit.override.disabled
sudo scripts/forwardmax-delivery.sh rollback "$BACKUP_ID"
sudo scripts/forwardmax-delivery.sh status
```


节点回滚使用该节点在升级前保存的 `NODE_BACKUP`，保留策略停用标记和授权记录供审计。

```bash
sudo mv -- /etc/systemd/system/forwardx-agent.service.d/60-production-exit.conf \
  /etc/systemd/system/forwardx-agent.service.d/60-production-exit.disabled
sudo systemctl daemon-reload
sudo bash -euc '
  cd "$1"
  sha256sum --check --strict SHA256SUMS
  for name in forwardx-agent forwardx-runtime forwardx-fxp; do
    install -m 0755 "$name" "/usr/local/bin/.$name.rollback"
    mv -fT "/usr/local/bin/.$name.rollback" "/usr/local/bin/$name"
  done
  systemctl restart forwardx-agent.service
  systemctl is-active forwardx-agent.service
' bash "$NODE_BACKUP"
```


## 快速验收记录

原生 AMD64、ARM64 构建和 Linux 用户态兼容性通过。面板授权配置及 Agent 认证回归通过，旧版 SQLite、节点身份、浏览器页面与回滚通过。公网格式 IPv4 专项在无默认路由、仅回环接口的独立 Linux 网络命名空间实测。使用两个 FXP 出口监听及一个受控目标，验证不匹配授权、探测身份及越权规则被拒绝，合法 TCP 新连接切换至备用出口，停用标记阻止重发租约，静态回退后健康连接持续收发。该专项耗时 17.86 秒。实际运营线路需按本指南灰度观测。[完整 CI](https://github.com/mingeven/Forwardmax/actions/runs/46360253965) · [专项记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.316-production-rc.24a51c3d/production-exit-qualification.txt) · [哈希清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.316-production-rc.24a51c3d/SHA256SUMS)
