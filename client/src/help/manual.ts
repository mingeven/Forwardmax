import { APP_VERSION, AGENT_VERSION } from "@shared/versions";

export type Tutorial = {
  id: string;
  title: string;
  purpose: string;
  menu: string;
  steps: string[];
  check: string;
  troubleshoot: string;
  commands?: { label: string; text: string }[];
};

export type Chapter = {
  id: string;
  title: string;
  intro: string;
  diagram?: "topology" | "balancing" | "monitoring";
  topics: Tutorial[];
};

const service = "sudo systemctl is-active forwardx-agent.service\nsudo journalctl -u forwardx-agent.service --since '15 minutes ago' --no-pager";
const health = "curl -q -4fsS --proto '=https' --max-time 10 -o /dev/null -w '%{remote_ip} HTTP %{http_code}\\n' https://panel.example.com/api/database-health";
const sockets = "sudo ss -4lntp\nsudo ss -4tn";
const delivery = 'sudo bash "$FMX_WORK/scripts/forwardmax-delivery.sh"';
const nodeDelivery = 'sudo bash "$FMX_WORK/scripts/forwardmax-agent-delivery.sh"';
const panelLogs = `${delivery} status\n${delivery} logs`;
const installerHashes = `(
  set -euo pipefail
  panel=https://panel.example.com
  for name in install.sh discovery.sh; do
    curl -q -4fsS --proto '=https' "$panel/api/agent/$name" | sha256sum
  done
)`;
const bundle = `read -rp '已审批的候选标签 ' FMX_TAG
read -rp '已独立核对的 SHA256SUMS 摘要 ' FMX_SUMS
FMX_WORK=$(mktemp -d)
(
  set -euo pipefail
  cd "$FMX_WORK"
  [[ "$FMX_TAG" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+-[a-z0-9.-]+$ && "$FMX_SUMS" =~ ^[a-f0-9]{64}$ ]]
  version=\${FMX_TAG%%-*}; version=\${version#v}
  archive="forwardmax-source-$version.tar.gz"
  for name in SHA256SUMS forwardmax-release.json "$archive"; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \\
      "https://github.com/mingeven/Forwardmax/releases/download/$FMX_TAG/$name" -o "$name"
  done
  printf '%s  SHA256SUMS\\n' "$FMX_SUMS" | sha256sum -c -
  for name in forwardmax-release.json "$archive"; do
    awk -v file="$name" 'NF==2 && $2==file {print; count++} END {if(count!=1) exit 1}' SHA256SUMS |
      sha256sum -c --strict -
  done
  jq -e --arg version "$version" '.channel=="test" and .panel_version==$version' forwardmax-release.json
  tar -xzf "$archive" --strip-components=1 "Forwardmax-$version/scripts" "Forwardmax-$version/deploy"
  bash scripts/forwardmax-delivery.sh --candidate check "$FMX_WORK" "$FMX_SUMS"
) || unset FMX_WORK`;

export const helpManual: Chapter[] = [
  {
    id: "getting-started", title: "快速入门", intro: "先把一条测试规则跑通，再接入更多主播。", diagram: "topology",
    topics: [
      {
        id: "roles", title: "主控、入口、出口和落地分别做什么",
        purpose: "Forwardmax 在一个面板里管理节点、隧道、规则和流量。",
        menu: "主机管理、链路管理、转发规则",
        steps: ["主控保存配置并通过 Agent 收集监控。入口提供主播侧连接的地址和端口。", "出口接收入口送来的流量，再拨到规则指定的最终目标。目标也叫落地，可以和出口在同一台机器。", "主控只走管理通信。实际直播流量沿入口、隧道、出口、目标传输。业务地址都用 IPv4。"],
        check: "能说清主播连哪个入口端口，以及出口最终拨到哪个 IPv4 和端口。",
        troubleshoot: "IP 或端口不确定时，先在「转发规则」核对最终目标，再在「链路管理」核对入口和出口。",
      },
      {
        id: "first-flow", title: "首次使用的顺序",
        purpose: "用最少的节点验证一条完整链路。",
        menu: "主机管理 → 链路管理 → 转发规则 → 实时监控",
        steps: ["安装主控。用浏览器从批准的来源 IPv4 打开 HTTPS，选择 SQLite 并初始化管理员。", "安装入口和出口 Agent，等节点上线。先配置一条测试隧道、一条 TCP 规则及一个有权限的受控目标。", "从客户端连入口，再到「实时监控」确认流量。保留备份。需要公网灰度时，再按第 05 章审批和启用。"],
        check: "管理员可登录、节点在线、测试 TCP 可收发，规则入站和出站有新鲜样本。",
        troubleshoot: "从管理、隧道、规则、目标四段顺着查。第 07 章有对应命令。",
      },
    ],
  },
  {
    id: "deployment", title: "安装与部署", intro: "按发布标签校验工件，保留 SQLite、节点身份和回滚备份。",
    topics: [
      {
        id: "release-bundle", title: "下载和校验候选安装包",
        purpose: "先取得已批准版本的脚本、清单和固定镜像引用。后续安装块沿用当前 Bash 会话中的变量。",
        menu: "版本更新记录 → GitHub Release",
        steps: ["在有权限的维护终端安装或确认 curl、jq、tar、sha256sum。记录已批准的候选标签和从独立审核记录核对的 SHA256SUMS 摘要。", "执行下方命令。在这一个 Bash 会话中继续操作，签核摘要由审批记录提供。"],
        check: "输出 Verified Forwardmax 及已审核的版本、源提交和镜像摘要。",
        troubleshoot: "哈希、标签或版本不匹配时停止。向变更审批者核对发布工件。",
        commands: [{ label: "准备固定版本工件", text: bundle }],
      },
      {
        id: "panel-install", title: "主控一键安装",
        purpose: "在授权服务器安装自己独立的 Forwardmax 实例。",
        menu: "服务器终端 → 浏览器首次设置",
        steps: ["确认域名有 IPv4 A 记录，准备服务器绑定 IPv4 和首次访问管理员的公网来源 IPv4。已有 Caddy 或 Nginx 就用共享模式。", "执行命令前替换示例值并完成上一节。共享模式由现有代理管理员应用安装器生成的专用站点配置。", "打开 HTTPS，选择 SQLite 默认路径并创建管理员。确认设置成功后执行 open，允许已批准节点接入。"],
        check: "HTTPS 正常，管理员可登录，数据库健康，反代和其他站点正常。",
        troubleshoot: "先看 status 和 logs。端口冲突时确认反代模式及本机回环业务端口。",
        commands: [
          { label: "共享代理安装", text: `test -n "\${FMX_WORK:-}" && ${delivery} --candidate install "$FMX_WORK" "$FMX_SUMS" panel.example.com 192.0.2.10 198.51.100.20 --mode shared --port 9810` },
          { label: "初始化完成后开放接入", text: `${delivery} open` },
        ],
      },
      {
        id: "panel-upgrade", title: "已有主控一键升级",
        purpose: "保留现有 SQLite、代理配置、管理员和规则，升级时自动备份旧镜像及数据。",
        menu: "主控终端 → 主机管理和实时监控",
        steps: ["使用 /opt/forwardmax-lab 管理的实例时，先在维护窗口准备固定工件。已启用实际调度的灰度实例先停止出口执行并核对静态路径。", "执行升级命令并记下 Pre-upgrade backup ID。主控会短暂停止，升级后登录核对规则和节点。"],
        check: "面板显示批准的目标版本，原管理员、规则、隧道和节点仍在。HTTPS 健康返回成功。",
        troubleshoot: "看到升级失败时先看日志并核对是否已自动恢复旧版本。手工恢复见第 08 章。",
        commands: [{ label: "升级并核对主控", text: `test -n "\${FMX_WORK:-}" && ${delivery} --candidate upgrade "$FMX_WORK" "$FMX_SUMS" && ${delivery} status` }],
      },
      {
        id: "entry-enroll", title: "入口安装和已有节点升级",
        purpose: "让一个入口按独立身份上线，已有节点保留原凭据和绑定。",
        menu: "主机管理 → 添加主机 → 允许新机器自动注册",
        steps: ["在已审核的 HTTPS 主控上核对安装脚本哈希。新入口临时打开自动发现，使用面板命令末尾的接入密钥。节点上线后关闭自动发现。", "把两个脚本的已审核 SHA-256、面板 HTTPS 地址和版本号带到节点。下例使用已审核的 discovery.sh，二阶段会再次校验 install.sh。节点升级和出口组命令需要在该节点终端运行本章的「准备固定版本工件」。", "已有节点先做备份并逐台排空，在维护窗口使用升级命令。Agent 或运行时更换可能影响该节点的已有连接。"],
        check: `主机管理出现独立节点，Agent 显示 ${AGENT_VERSION}。启用隧道后再确认实际运行的 FXP 版本和静态转发。`,
        troubleshoot: "确认 HTTPS、节点登记开关、安装脚本哈希和 systemd 状态。已有节点升级时使用其原配置的面板地址。",
        commands: [
          { label: "从审核过的面板计算脚本哈希", text: installerHashes },
          { label: "新入口接入，先填面板地址和两段审核哈希", text: `(
  set -euo pipefail
  panel=https://panel.example.com
  read -rp 'install.sh 已核对的 SHA-256 ' installer_sha
  read -rp 'discovery.sh 已核对的 SHA-256 ' discovery_sha
  read -rsp '面板自动发现接入密钥 ' key; printf '\\n'
  [[ "$installer_sha" =~ ^[a-f0-9]{64}$ && "$discovery_sha" =~ ^[a-f0-9]{64}$ && "$key" =~ ^[a-f0-9]{64}$ ]]
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  curl -q -4fsS --proto '=https' "$panel/api/agent/discovery.sh" -o "$work/discovery.sh"
  printf '%s  %s\\n' "$discovery_sha" "$work/discovery.sh" | sha256sum -c -
  sudo env PANEL_URL="$panel" FORWARDMAX_EXIT_GROUP_ID=0 FORWARDX_INSTALL_MIMIC=no \\
    FORWARDX_AGENT_RELEASE_VERSION=${APP_VERSION} FORWARDMAX_NODE_INSTALLER_SHA256="$installer_sha" \\
    bash "$work/discovery.sh" "$key"
)` },
          { label: "已有节点升级，替换面板地址与审核哈希", text: `${nodeDelivery} upgrade https://panel.example.com ${APP_VERSION} "$INSTALLER_SHA"\nsudo fwxm agent info` },
        ],
      },
      {
        id: "exit-enroll", title: "出口设备组统一安装",
        purpose: "两台或多台出口用同一个组接入配置，各自获得独立节点身份。",
        menu: "智能调度 → 入口出口组管理 → 出口组统一安装",
        steps: ["先在「主机管理 → 分组」新建并启用出口组。回到统一安装卡片选组并点击「生成安装命令」，记录组 ID 和接入密钥。", "在每台出口保留已校验的脚本副本和两段审核哈希。用静默输入把组密钥保存在 root 所有、权限 0600 的文件，然后执行组接入脚本。", "全部节点注册完成后关闭统一安装或更换接入密钥。已注册节点正常使用各自凭据。"],
        check: "同一出口组出现不同主机 ID，所有成员均在线并完成隧道配置同步。",
        troubleshoot: "若节点已接入另一个组，核对现有配置并在面板中调整组成员。",
        commands: [
          { label: "保存组密钥，终端不回显", text: `sudo bash -c 'umask 077; read -rsp "出口组接入密钥 " key; printf "\\n"; [[ "$key" =~ ^[a-f0-9]{64}$ ]] && printf "%s\\n" "$key" > /root/forwardmax-exit-group.key'` },
          { label: "出口组统一接入，替换地址及审核变量", text: `${nodeDelivery} enroll https://panel.example.com ${APP_VERSION} "$INSTALLER_SHA" "$DISCOVERY_SHA" "$EXIT_GROUP_ID" /root/forwardmax-exit-group.key\nsudo fwxm agent status` },
        ],
      },
    ],
  },
  {
    id: "forwarding", title: "转发规则配置", intro: "一台固定入口、一组出口、一条规则对应一个主播或业务。",
    topics: [
      {
        id: "exit-group", title: "整理入口、出口和出口设备组",
        purpose: "把角色分清，给隧道提供明确的主出口和备用出口。",
        menu: "主机管理 → 分组",
        steps: ["先完成第 02 章。用容易辨认的主机名区分入口、主出口和备用出口。", "新建并启用出口分组，按 A、B 顺序排列成员。灰度静态回退建议选「主备模式 - 自上而下」。在成员连接地址中填写出口公网 IPv4。", "记下入口、出口、组的 ID，检查节点均在线。"],
        check: "出口组首个成员是预期主出口，每个成员连接地址和实际端点一致。",
        troubleshoot: "节点位置或连接地址不对时，先改组成员，再核对绑定该组的隧道。",
      },
      {
        id: "fxp-tunnel", title: "创建 FXP v1 隧道",
        purpose: "用一个固定入口连接主备出口组。",
        menu: "链路管理 → 新建隧道",
        steps: ["选择一台入口和已保存的出口组。隧道类型选择 ForwardX，版本选 V1。", "保持正向、入口主动连出口、无中转的两跳拓扑。使用 IPv4 连接地址，记录实际监听及拨号端口。", "保存并等待配置同步。准备公网授权时先保留一条空载专用隧道。"],
        check: "实际隧道中能看到固定入口、主出口、备用出口，探测和同步正常。",
        troubleshoot: "探测失败时从入口对各出口的隧道端口逐个检查；在出口确认对应 TCP 监听。",
        commands: [{ label: "查看 IPv4 TCP 监听", text: "sudo ss -4lntp" }],
      },
      {
        id: "tcp-rules", title: "创建 TCP 规则和多个主播独立转发",
        purpose: "给每个主播独立入口端口和监控记录。",
        menu: "转发规则 → 新增",
        steps: ["以主播或业务命名，选择 TCP、GOST 类型并绑定唯一的 FXP v1 隧道。实际隧道选路发生在 FXP。", "填写入口业务端口，再填最终目标的 IPv4 和端口。启用前核对端口占用及目标归属。", "其他主播分别建规则，入口业务端口不冲突。只用测试客户端先验证一个端口。"],
        check: "规则显示运行，客户端进入对应目标。规则监控按指定主播或规则显示数据。",
        troubleshoot: "目标端口写错或规则绑错隧道时，先纠正单条规则。监控归属见第 04 章。",
      },
      {
        id: "passwall", title: "与 PassWall 对接",
        purpose: "客户端使用已批准的既有代理服务，Forwardmax 提供入口到该服务的 TCP 传输。",
        menu: "转发规则 → 目标；OpenWrt 的 PassWall 节点设置",
        steps: ["如果最终目标是你管理的代理服务，先确认服务的真实协议、认证、服务端名称或 TLS 校验要求。", "在 PassWall 中按该代理服务的实际协议建节点，把连接地址和端口填成 Forwardmax 入口的 IPv4 和规则端口。认证仍来自目标代理服务。", "仅让测试设备或测试流量使用该节点，验证业务链路没有 AAAA 或 IPv6 出站。普通 TCP 映射继续使用业务客户端本身。"],
        check: "PassWall 节点可用，测试流量通过正确规则，独立核对最终出站 IPv4。",
        troubleshoot: "检查协议、TLS 服务名、认证及 IPv4 地址。不同 PassWall 版本字段可能有差异。",
      },
    ],
  },
  {
    id: "monitoring", title: "实时监控", intro: "先看数据新不新，再用带宽、连接状态和路径一起判断。", diagram: "monitoring",
    topics: [
      {
        id: "traffic", title: "看实时 Mbps、历史带宽和规则归属",
        purpose: "分清整台主机流量和单条主播规则的流量。",
        menu: "实时监控 → 主机监控 / 转发监控",
        steps: ["在「主机监控」选主机和业务网卡，看入站和出站 Mbps。点主机详情看接口历史趋势。", "在「转发监控」按主播、规则、入口或出口筛选，打开规则详情看实时上下行和历史趋势。", "配置出口是计划路径。实际出口来自规则的实测连接证据，缺失时界面显示未知、缺失或过期。"],
        check: "有业务时采样时间持续更新，规则 Mbps 与业务负载相符，实际出口可沿详情跳转。",
        troubleshoot: "采样过期先查节点在线及上报；固定零值和缺失值的含义不同。无法归属的引擎指标保留未知。",
      },
      {
        id: "quality", title: "看延迟、TCP 重传、连接数和拥塞",
        purpose: "区分正常加码和真实网络堵塞。",
        menu: "实时监控 → 转发监控 / 链路监控 / 异常事件",
        steps: ["规则详情查看可归属的 TCP 连接数、RTT、重传和发送队列。链路页查看探测延迟，主机级统计只作对照。", "带宽预警是第一份异常样本，流量突增表示持续变化；TCP 拥塞另有预警和恢复。正常增长时质量往往稳定。", "出现持续排队、重传和 RTT 升高时，结合实际出口、上游剩余容量和事件时间定位。主播应用掉帧由应用自行记录。"],
        check: "同一时间窗口里，规则样本和异常事件能对上。不可观测的 UDP 会话、下一跳或丢帧保留未知。",
        troubleshoot: "缺证时比较入口、出口和同组规则。单用 Ping 或主机重传无法判定某个主播的连接质量。",
        commands: [{ label: "查看本机 IPv4 TCP 连接质量", text: "sudo ss -4tin" }],
      },
      {
        id: "capacity", title: "设置服务器容量和预警阈值",
        purpose: "让面板按实际可用带宽预警并给新连接留余量。",
        menu: "实时监控 → 主机监控 → 主机设置 → 带宽容量；智能调度 → 容量管理",
        steps: ["选择业务网卡，填额定上下行和保守可用容量。共享带宽填实际限制，避免按独享总量高估。", "填业务固定预留、容量预警或突增阈值等当前表单提供的字段；首次使用可保留默认值。", "所有共用一段上游的出口放入一个真实容量分组。安全预留默认 25%，保存时保留其他分组。"],
        check: "面板采样新鲜并显示可用容量。预警阈值与业务峰值相符。",
        troubleshoot: "容量未知先检查网卡、上下行数值和采样。没有可靠数据时先保留未知。",
      },
    ],
  },
  {
    id: "balancing", title: "出口智能负载均衡", intro: "以新连接为单位调度。公网启用需要运营审批和管理员确认。", diagram: "balancing",
    topics: [
      {
        id: "primary-backup", title: "主备、智能分配和安全预留",
        purpose: "让新建 TCP 优先使用符合健康和容量要求的出口。",
        menu: "智能调度 → 入口出口组管理 / 容量管理 / 调度策略",
        steps: ["先建有两个成员的出口组和 FXP v1 正向直连隧道。已有隧道静态主备选主出口在前。", "为出口填实际上下行和共享上游容量。峰值和安全预留一起决定可接纳的新连接数。", "在获批的生产策略里把两成员设为 eligible，主出口 priority 为 0，备用为 10。数值越小优先级越高。相同优先级按剩余容量及权重选择。"],
        check: "主、备的探测、容量和状态有效且能在策略卡片看见。",
        troubleshoot: "容量未知、已排空、探测失败、拥塞或配额不足时，节点的新连接名额可能为零。",
      },
      {
        id: "public-ipv4-grant", title: "公网 IPv4 授权、启用与关闭",
        purpose: "只让被批准的隧道、节点、规则和目标参与公网调度。",
        menu: "智能调度 → 调度策略 → 生产出口执行",
        steps: ["批准一条空载专用隧道、一台固定入口、至少两台出口及全部 TCP 规则。记录审批号、隧道和节点 ID、出口组 ID、各出口 IPv4:端口、每条规则目标 IPv4:端口。", "创建授权 JSON。把同一份 0600 文件安装到主控和相关节点。主控使用已核对工件里的 production-exit.override.yml 只读挂载。节点以 systemd drop-in 指定 FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE，需经维护窗口重启 Agent；旧进程保留启动时环境。", "先保持 off 并验证静态路径。管理员再在「生产出口执行」粘贴审批相同的 JSON 并保存。首次可使用 autonomySeconds: 0。普通「调度模式」的影子选项只用于评估。", "停止时点击「关闭出口执行」，查看入站状态并用一个新连接验证静态路径。其他隧道或目标变更走新的批准流程。"],
        check: "策略和授权编号一致，故障页可见健康探测、实际出口与规则，测试新连接可收发。",
        troubleshoot: "生产卡片缺失先核对文件权限、进程环境、HTTPS 和版本。出口不可用时继续使用已批准的静态回退路径。",
        commands: [
          { label: "授权 JSON 结构，全部端点为文档占位符，替换后再使用", text: `{
  "authorizationId": "APPROVAL-ID",
  "tunnels": [{
    "tunnelId": 1, "entryHostId": 2, "deviceGroupId": 3,
    "exits": [{"hostId":4,"endpoint":"192.0.2.20:443"},{"hostId":5,"endpoint":"198.51.100.30:443"}],
    "rules": [{"id":6,"target":"203.0.113.40:443"}]
  }]
}` },
          { label: "主控安装只读授权，经审批后只重建面板", text: `(
  set -euo pipefail
  lab=/opt/forwardmax-lab
  test -n "\${FMX_WORK:-}"
  mode=$(sudo awk -F= '$1=="DEPLOY_MODE" {print $2}' "$lab/lab.env")
  case "\${mode:-standalone}" in
    shared) manifest=lab-panel.shared.compose.yml ;;
    standalone) manifest=lab-panel.compose.yml ;;
    *) exit 2 ;;
  esac
  sudo install -o root -g root -m 0600 production-exit.json "$lab/production-exit.json"
  sudo install -o root -g root -m 0600 "$FMX_WORK/deploy/production-exit.override.yml" "$lab/production-exit.override.yml"
  sudo docker --host unix:///var/run/docker.sock compose --project-name forwardmax-lab \\
    --project-directory "$lab" --env-file "$lab/lab.env" \\
    -f "$lab/$manifest" -f "$lab/production-exit.override.yml" up -d --no-deps panel
)` },
          { label: "入口和出口安装相同授权，维护窗口操作", text: `(
  set -euo pipefail
  sudo install -D -o root -g root -m 0600 production-exit.json /etc/forwardx-agent/production-exit.json
  sudo install -d -m 0755 /etc/systemd/system/forwardx-agent.service.d
  printf '%s\\n' '[Service]' 'Environment=FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE=/etc/forwardx-agent/production-exit.json' |
    sudo tee /etc/systemd/system/forwardx-agent.service.d/60-production-exit.conf >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl restart forwardx-agent.service
)` },
          { label: "从审批文件生成面板策略", text: `jq --argjson peak "$APPROVED_PEAK_MBPS" '
  {mode:"production",authorizationId,peakMbps:$peak,resilience:{autonomySeconds:0},
   tunnels:[.tunnels[] | {tunnelId,entryHostId,deviceGroupId,rules:[.rules[] | {id}],
    members:[.exits | to_entries[] | {hostId:.value.hostId,state:"eligible",weight:50,priority:(10*.key)}]}]}
' production-exit.json` },
        ],
      },
      {
        id: "drain", title: "出口排空、恢复和长连接保护",
        purpose: "维护前先暂停该出口接入新连接，让已有连接自然结束。",
        menu: "智能调度 → 调度策略 / 故障管理",
        steps: ["先建立一条健康测试 TCP，记录实际出口。在生产策略中把指定出口的 state 改为 drain 并保存。", "用另外一条新连接观察备用出口。通过实时监控确认原连接继续收发。", "维护完成后改回 eligible 并等待探测通过与权重渐进恢复。"],
        check: "健康长连接保留原出口，新连接到可用备用出口。恢复节点经过探测后重新接入。",
        troubleshoot: "无健康备用、容量不足或目标不可达时，新连接会被拒绝。普通 TCP 长连接跨服务器故障后需要客户端重连。",
      },
      {
        id: "supported-protocols", title: "当前支持的协议和限制",
        purpose: "判断一条规则是否适合加入实际调度。",
        menu: "链路管理 → 隧道详情；转发规则 → 规则详情",
        steps: ["选前向直连、固定单入口、带出口组的 FXP v1 隧道。公网端点使用精确 IPv4 字面量与端口。", "实际智能执行仅覆盖 FXP v1 的 TCP 新连接。普通 UDP、独立 GOST 和 Guard 继续按各自规则转发。", "试运行从一条已授权规则开始，逐步验证后再扩大。"],
        check: "规则、隧道和审批里记录的端点完全一致。",
        troubleshoot: "不符合条件的规则留在原有转发模式。未知路径以监控观测为准。",
      },
    ],
  },
  {
    id: "resilience", title: "智能容灾", intro: "先保护健康连接，再恢复新连接。区分控制链路和业务链路。",
    topics: [
      {
        id: "failover", title: "故障摘除、备用接入与节点恢复",
        purpose: "故障出口暂停接收新连接，符合条件的备用出口才能接替。",
        menu: "智能调度 → 故障管理；实时监控 → 异常事件",
        steps: ["看出口数据路径、控制链路、目标和容量。标记离线的 Agent 仍可能有正常的业务连接。", "业务出口失败时，看入口是否摘除了该出口，再用新客户端连接核对备用出口。原来健康的长连接应继续收发。", "节点恢复后观察连续成功样本、冷却和渐进恢复。节点频繁异常时先保留排空或维护状态。"],
        check: "故障页有对应时间和规则，备用出口接收通过的新连接，健康连接维持。",
        troubleshoot: "备用也异常时先停止扩量，确认目标可达及共享容量。全部出口不可用时新连接拒绝。",
      },
      {
        id: "panel-offline", title: "主控失联怎么处理",
        purpose: "控制面失联期间维持健康连接，限制新增分配。",
        menu: "故障管理；入口终端",
        steps: ["先检查面板 IPv4 HTTPS 和 Agent 状态，再从客户端验证实际业务。", "已有 TCP 保持原路径。受管新连接受最后租约、获批自治时长和容量限制。自治为 0 时，租约到期后拒绝新增。", "主控恢复后检查策略重新同步及当前容量，旧策略不得覆盖新租约。"],
        check: "控制链路恢复后故障页重新显示有效策略，容量和节点状态回到正常。",
        troubleshoot: "无法恢复时，使用已审批的紧急停用和静态回退。",
        commands: [{ label: "检查控制面 IPv4 HTTPS 与 Agent", text: `${health}\n${service}` }],
      },
      {
        id: "emergency-stop", title: "紧急停止和静态路径回退",
        purpose: "停止给新连接分配智能出口，恢复预先批准的静态路径。",
        menu: "智能调度 → 调度策略 → 关闭出口执行；必要时授权入口终端",
        steps: ["先核对静态路径容量和目标。主控在线时关闭出口执行并等待入口收到清除态。", "主控失联时在授权入口输入隧道 ID，创建持久停用标记，再调用本地 Unix socket 清除当前策略。标记拦截该入口后续公网租约。", "验证健康连接继续收发、新连接回到静态路径。审批通过并检查面板仍关闭后，再处理停用标记及恢复。"],
        check: "故障页或本地接口为关闭，测试新连接使用允许的静态出口。",
        troubleshoot: "若找不到 socket，检查当前隧道 ID、实际 FXP 进程和 Agent 日志。涉及版本回滚见第 08 章。",
        commands: [{ label: "授权入口的紧急停用", text: `(
  set -euo pipefail
  read -rp '已授权的灰度隧道 ID ' id
  [[ "$id" =~ ^[1-9][0-9]*$ ]]
  socket="/run/forwardx-agent/fxp-entry-group-v1-$id.json.sock"
  sudo test -S "$socket"
  sudo install -m 0600 /dev/null /etc/forwardx-agent/production-exit.json.stop
  sudo curl -q -fsS --max-time 5 --unix-socket "$socket" -H 'Content-Type: application/json' \\
    --data '{}' http://localhost/tcp-exit-policy
  sudo curl -q -fsS --max-time 5 --unix-socket "$socket" http://localhost/tcp-exit-faults
)` }],
      },
    ],
  },
  {
    id: "troubleshooting", title: "常见问题与排查", intro: "先做只读检查，拿到故障证据后再决定是否变更。", topics: [
      {
        id: "panel-down", title: "主控无法访问", purpose: "定位 DNS、HTTPS 反代、容器或数据库故障。",
        menu: "主控终端；既有 Caddy 或 Nginx 的 Forwardmax 站点",
        steps: ["把例子中的域名换成面板域名，从授权 IPv4 检查 A 记录及 HTTPS。", "如果握手成功但面板错误，查看面板容器健康和日志。共享模式核对原回环端口。"],
        check: "curl 返回预期主控 IPv4 和成功状态，浏览器能打开登录页。",
        troubleshoot: "初始化或回滚后确认自己的 IPv4 在允许范围，再按 SQLite 和管理员步骤开放。",
        commands: [{ label: "DNS、HTTPS 和主控日志", text: `getent ahostsv4 panel.example.com\n${health}\n${panelLogs}` }],
      },
      {
        id: "agent-offline", title: "Agent 离线", purpose: "区分控制通信、进程和节点身份问题。",
        menu: "主机管理 → 节点详情；节点终端",
        steps: ["核对 Agent 面板连接地址、最近上线时间和节点身份。", "在节点检查 systemd 与 IPv4 HTTPS，再查看认证和重连错误。"],
        check: "服务 active，节点在线并回报最新采样。",
        troubleshoot: "节点配置的面板地址须与已审批 HTTPS 一致。已有身份使用对应节点备份或专属恢复命令。",
        commands: [{ label: "Agent 状态、日志和 HTTPS", text: `${service}\n${health}` }],
      },
      {
        id: "rule-down", title: "转发规则不通", purpose: "找到失败发生在入口、隧道、出口还是目标。",
        menu: "转发规则 → 规则详情；链路管理 → 对应隧道",
        steps: ["核对规则运行状态和入口 TCP 端口。", "从入口检查出口隧道端口，出口核对最终目标和授权白名单。比较静态路径和实际下一跳。"],
        check: "入口监听存在，隧道在线，从批准客户端连接能完成业务收发。",
        troubleshoot: "只对出问题的规则和授权节点排查，先检查目标服务再改策略。",
        commands: [{ label: "查看 IPv4 监听和已连接端口", text: sockets }],
      },
      {
        id: "stream-slow", title: "主播突然掉速", purpose: "用规则质量数据找出拥塞或应用侧问题。",
        menu: "实时监控 → 转发监控 / 异常事件",
        steps: ["记下掉速的规则、时间、Mbps、RTT、重传、发送队列和实际出口。", "同时看同一出口的其他业务及共享容量。只有应用端记录能确认实际掉帧。"],
        check: "能把异常和对应路径、时间窗口联系起来。",
        troubleshoot: "路由健康时检查主播局域网和应用编码。持续拥塞时停止扩量并记录证据。",
        commands: [{ label: "查看规则端口对应的本地 TCP 状态", text: "sudo ss -4tin" }],
      },
      {
        id: "bandwidth-wrong", title: "带宽显示异常", purpose: "辨别方向、网卡、计量范围和数据缺失。",
        menu: "实时监控 → 主机监控 / 转发监控",
        steps: ["核对面板读取时间、主机所选业务网卡以及规则上下行。", "对照系统网卡计数器与同一窗口，检查已知缺失、过期或不可观测提示。"],
        check: "正确网卡与规则数据方向和采样时间能对上。",
        troubleshoot: "指标缺失时先恢复上报，不手工把未知当作 0。",
        commands: [{ label: "查看网卡流量计数和 Agent 日志", text: `ip -s link\n${service}` }],
      },
      {
        id: "exit-no-switch", title: "出口无法切换", purpose: "找到备用出口没有入选的原因。",
        menu: "智能调度 → 调度策略 / 故障管理",
        steps: ["确认是新连接，检查模式、授权范围、主备优先级和成员状态。", "对照隧道探测、FXP 版本、备机配额与共享上游。"],
        check: "备用出口就绪，新的测试 TCP 能选中它，原健康连接仍保持。",
        troubleshoot: "不要用断开健康业务来验证切换。先在专用规则观察排空效果。",
        commands: [{ label: "查看入口 Agent 日志", text: service }],
      },
      {
        id: "new-connection-rejected", title: "新连接被拒绝", purpose: "判断是容量、探测、租约还是授权拒绝。",
        menu: "智能调度 → 故障管理 / 容量管理；链路管理",
        steps: ["看出口是否全部不可用，目标是否可达，候选是否被排空或已无剩余容量。", "核对实际规则端点和授权。主控失联时看最后租约、自治时间和停用状态。"],
        check: "定位到拒收原因后，批准的健康路径可接收一条测试新连接。",
        troubleshoot: "情况不明时停止增加流量，核对已批准的静态回退。",
        commands: [{ label: "查看节点与 TCP 状态", text: `${service}\n${sockets}` }],
      },
      {
        id: "resources", title: "CPU 或内存占用异常", purpose: "分清面板、Agent 和转发进程的资源开销。",
        menu: "实时监控 → 主机监控；主控或节点终端",
        steps: ["先记时间、主机负载、连接数和实际业务。使用系统状态查看 Agent、FXP 或 GOST 的进程。", "核对容器资源和系统内存限制，保留 OOM、重启或错误日志。"],
        check: "能说清是哪类进程在何时变化，并与业务流量或事件对应。",
        troubleshoot: "保留监控证据，先停止扩量。需要重启时逐台排空并安排维护窗口。",
        commands: [
          { label: "节点资源与进程", text: "free -m\nps -C forwardx-agent,forwardx-fxp,forwardx-runtime -o pid,comm,%cpu,rss\nsudo systemctl status forwardx-agent.service --no-pager" },
          { label: "主控容器用量", text: "sudo docker stats --no-stream" },
        ],
      },
    ],
  },
  {
    id: "maintenance", title: "系统维护", intro: "先保留校验过的备份，再修改服务。直播期间先排空或另约窗口。",
    topics: [
      {
        id: "panel-backup", title: "主控备份、恢复和版本回滚",
        purpose: "保存 SQLite、部署元数据、旧镜像和校验清单。",
        menu: "主控终端",
        steps: ["使用第 02 章的已校验工具。在维护窗口备份并保留输出编号，存放在仅管理员可访问的位置。", "回滚前关闭实际调度并核验静态路径。若使用了公网授权，先按维护审批移走授权覆盖文件。选择同一实例的备份编号。", "恢复后先从管理员 IPv4 登录并确认数据，再使用 open 恢复节点接入。"],
        check: "版本、管理员、规则、监控和节点恢复到预期状态。",
        troubleshoot: "保存校验失败或恢复报错时保留原目录和日志，避免重复覆盖数据库。",
        commands: [
          { label: "备份数据库与旧镜像", text: 'sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_WORK/scripts/forwardmax-delivery.sh" backup' },
          { label: "验证并回滚现有备份", text: `read -rp '同一实例的备份 ID ' BACKUP_ID\n${delivery} rollback "$BACKUP_ID" && ${delivery} status` },
        ],
      },
      {
        id: "node-backup", title: "节点备份、恢复和版本回滚",
        purpose: "保留同一节点的身份、配置、持久状态与三个二进制。",
        menu: "授权 Linux 节点终端",
        steps: ["维护窗口内排空专用节点，暂停 Agent 以备份 /etc/forwardx/agent、/etc/forwardx-agent 及 /var/lib/forwardx-agent 中实际存在的路径。", "把 Agent、GOST、FXP 二进制和配置存入受限目录并生成 SHA256SUMS。节点升级或重启前记下备份路径。", "回滚先关闭实际调度，使用同一节点自己的备份。优先恢复二进制；身份或状态损坏时按审批恢复状态归档，确认公网环境覆盖文件已退出。"],
        check: "Agent 在线，实际运行的 FXP、规则、独立节点身份和静态 IPv4 转发正常。",
        troubleshoot: "旧进程可能仍在运行。需要更换时在授权窗口排空并重启相应专用隧道。",
        commands: [
          { label: "节点备份，维护窗口执行", text: `sudo bash -euc '
  umask 077
  systemctl is-active --quiet forwardx-agent.service
  backup=$(mktemp -d /var/backups/forwardmax-node.XXXXXX)
  for name in forwardx-agent forwardx-runtime forwardx-fxp; do
    cp -aL "/usr/local/bin/$name" "$backup/$name"
  done
  trap "systemctl start forwardx-agent.service" EXIT
  systemctl stop forwardx-agent.service
  paths=()
  for path in etc/forwardx/agent etc/forwardx-agent var/lib/forwardx-agent; do
    [[ ! -e /$path ]] || paths+=("$path")
  done
  tar -C / -czf "$backup/node-state.tar.gz" "\${paths[@]}"
  (cd "$backup" && sha256sum forwardx-agent forwardx-runtime forwardx-fxp node-state.tar.gz > SHA256SUMS)
  printf "%s\\n" "$backup"
'` },
          { label: "校验并回滚节点二进制，已退出公网执行后运行", text: `read -rp '同一节点的备份绝对路径 ' NODE_BACKUP
sudo bash -euc '
  cd "$1"; sha256sum -c --strict SHA256SUMS
  systemctl stop forwardx-agent.service
  for name in forwardx-agent forwardx-runtime forwardx-fxp; do
    install -m 0755 "$name" "/usr/local/bin/.$name.rollback"
    mv -fT "/usr/local/bin/.$name.rollback" "/usr/local/bin/$name"
  done
  systemctl start forwardx-agent.service
  systemctl is-active forwardx-agent.service
' bash "$NODE_BACKUP"` },
        ],
      },
      {
        id: "status-uninstall", title: "查看状态、日志与安全卸载",
        purpose: "在维护窗口处理单个服务，避免影响其他项目或直播。",
        menu: "主控及节点终端",
        steps: ["日常先看状态和日志，定位受影响的实例。直播期间避免更改承载现有连接的运行时。", "卸载前保存备份、停止调度并清除该站点的共享代理路由。只卸载已经批准的实例。", "节点卸载会移除 Agent 及其本地配置，先核对独立节点备份和关联入口、出口与规则。"],
        check: "其他应用仍可访问，必要备份可校验，相关节点或实例按运维计划下线。",
        troubleshoot: "发现未排空的业务或备份缺失时先停止维护。",
        commands: [
          { label: "主控和节点日志", text: `${panelLogs}\n${service}` },
          { label: "共享部署移除反代站点后卸载专属实例", text: `${delivery} uninstall --proxy-detached` },
          { label: "授权节点卸载，可能中断该节点的连接", text: "sudo fwxm agent uninstall" },
        ],
      },
    ],
  },
  {
    id: "release-notes", title: "版本更新记录", intro: `当前面板 v${APP_VERSION} · Agent v${AGENT_VERSION}`,
    topics: [
      {
        id: "current-release", title: "这次更新了什么",
        purpose: "在后台直接查中文帮助、搜索步骤和复制命令。",
        menu: "帮助文档；GitHub Release",
        steps: ["v2.3.317 加入本地中文帮助中心、章节定位、命令复制及双主题和移动端布局。使用教程从旧外链切到面板内。", "v2.3.316 增加经授权的公网 IPv4 出口执行、端口级白名单和静态回退。", "实际调度默认关闭，已验证的智能执行范围是 FXP v1 TCP 新连接。历史 IPv4 快速验收和工件校验记录随发布附带。"],
        check: "帮助中心显示面板版本。升级使用已审核的候选标签、镜像摘要及工件清单。",
        troubleshoot: "升级尚未完成时核对面板版本和 HTTPS。已公开的工件及更早修复参见发布记录。",
      },
    ],
  },
];

export function searchHelp(query: string, manual: Chapter[] = helpManual) {
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
  const terms = normalize(query.trim()).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return manual.flatMap(chapter => chapter.topics.flatMap(topic => {
    const text = normalize([chapter.title, topic.title, topic.purpose, topic.menu, ...topic.steps,
      topic.check, topic.troubleshoot, ...topic.commands?.flatMap(command => [command.label, command.text]) ?? []].join(" "));
    return terms.every(term => text.includes(term)) ? [{ chapter, topic }] : [];
  }));
}

export function locateHelp(anchor: string, manual: Chapter[] = helpManual) {
  const id = anchor.replace(/^#/, "");
  const chapter = manual.find(item => item.id === id || item.topics.some(topic => topic.id === id)) ?? manual[0];
  return { chapter, topic: chapter.topics.find(topic => topic.id === id) };
}
