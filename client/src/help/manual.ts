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
        steps: ["安装主控。用浏览器从批准的来源 IPv4 打开 HTTPS，选择 SQLite 并初始化管理员。", "安装入口和出口 Agent，等节点上线。先配置一条测试隧道、一条 TCP 规则及一个有权限的受控目标。", "从客户端连入口，再到「实时监控」确认流量。保留备份。需要多个出口时，再按第 05 章使用原生出口组。"],
        check: "管理员可登录、节点在线、测试 TCP 可收发，规则入站和出站有新鲜样本。",
        troubleshoot: "从管理、隧道、规则、目标四段顺着查。第 07 章有对应命令。",
      },
    ],
  },
  {
    id: "deployment", title: "安装与部署", intro: "按发布标签校验工件，保留 SQLite、节点身份和回滚备份。",
    topics: [
      {
        id: "managed-cli", title: "用统一命令维护主控",
        purpose: "安装工具从 ForwardMax 发布清单获取固定镜像摘要。它校验版本、SHA256 和本机架构。",
        menu: "ForwardMax GitHub Release → forwardmax.sh；主控终端",
        steps: ["从已审核的 Release 下载 forwardmax.sh，用该版本发布的 SHA256SUMS 校验脚本。准备面板域名、服务器绑定的 IPv4，以及管理员浏览器的公网出口 IPv4。",
          "按下方命令新装或升级。候选版填写完整标签。省略版本时查询正式版本，已有更高版本会拒绝降级。共享代理模式按输出接入独立站点配置，再检查 HTTPS。",
          "从初始管理员 IPv4 登录并设置管理员。公网登录所需的 open 命令在初始化后执行。要保留管理 IPv4 限制时维持现状。"],
        check: "status 显示镜像和程序健康、域名 HTTPS 检查通过。管理员初始化和业务验收仍须各自核对。",
        troubleshoot: "镜像不存在时核对标签和 GHCR。80 或 443 有其他服务时用共享代理模式。证书失败时检查 A 记录、端口和代理日志。",
        commands: [
          { label: "校验已下载的安装工具", text: "awk '$2==\"forwardmax.sh\"' SHA256SUMS | sha256sum --check --strict" },
          { label: "全新安装", text: 'read -rp "已审核的发布标签 " TAG\nsudo bash ./forwardmax.sh install --version "$TAG" panel.example.com 192.0.2.10 198.51.100.20' },
          { label: "主控升级", text: 'read -rp "已审核的发布标签 " TAG\nsudo bash ./forwardmax.sh upgrade --version "$TAG"' },
          { label: "检查与开启登录入口", text: "sudo forwardmax status\nsudo forwardmax logs\n# 完成管理员初始化后按需执行\n# sudo forwardmax open" },
        ],
      },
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
        steps: ["确认域名有 IPv4 A 记录，准备服务器绑定 IPv4 和首次访问管理员的公网来源 IPv4。已有 Caddy 或 Nginx 就用共享模式。", "执行命令前替换示例值并完成上一节。共享模式由现有代理管理员应用安装器生成的专用站点配置。", "打开 HTTPS，选择 SQLite 默认路径并创建管理员。管理员和 SQLite 初始化成功后，节点接入所需地址自动可用；面板仍保留原来的访问限制。"],
        check: "HTTPS 正常，管理员可登录，数据库健康，反代和其他站点正常。",
        troubleshoot: "先看 status 和 logs。端口冲突时确认反代模式及本机回环业务端口。",
        commands: [
          { label: "共享代理安装", text: `test -n "\${FMX_WORK:-}" && ${delivery} --candidate install "$FMX_WORK" "$FMX_SUMS" panel.example.com 192.0.2.10 198.51.100.20 --mode shared --port 9810` },
        ],
      },
      {
        id: "panel-upgrade", title: "已有主控一键升级",
        purpose: "保留现有 SQLite、代理配置、管理员和规则，升级时自动备份旧镜像及数据。",
        menu: "主控终端 → 主机管理和实时监控",
        steps: ["使用 /opt/forwardmax-lab 管理的实例时，先在维护窗口准备固定工件。升级前确认当前镜像和备份可恢复。", "执行升级命令并记下 Pre-upgrade backup ID。主控会短暂停止，升级后登录核对规则和节点。"],
        check: "面板显示批准的目标版本，原管理员、规则、隧道和节点仍在。HTTPS 健康返回成功。",
        troubleshoot: "看到升级失败时先看日志并核对是否已自动恢复旧版本。手工恢复见第 08 章。",
        commands: [{ label: "升级并核对主控", text: `test -n "\${FMX_WORK:-}" && ${delivery} --candidate upgrade "$FMX_WORK" "$FMX_SUMS" && ${delivery} status` }],
      },
      {
        id: "entry-enroll", title: "入口安装和已有节点升级",
        purpose: "让一个入口按独立身份上线，已有节点保留原凭据和绑定。",
        menu: "主机管理 → 添加主机 → 允许新机器自动注册",
        steps: ["在已审核的 HTTPS 主控上核对安装脚本哈希。新入口临时打开自动发现，使用面板命令末尾的接入密钥。节点上线后关闭自动发现。", "把两个脚本的已审核 SHA-256、面板 HTTPS 地址和版本号带到节点。下例使用已审核的 discovery.sh，二阶段会再次校验 install.sh。节点升级需要在该节点终端运行本章的「准备固定版本工件」。", "已有节点先备份并逐台安排维护，在维护窗口使用升级命令。Agent 或运行时更换可能影响该节点的已有连接。"],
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
        id: "mainland-enrollment", title: "国内入口安装与管理代理",
        purpose: "从自己的 HTTPS 主控安装 Agent、GOST 和 FXP。节点可以无法直连 GitHub。",
        menu: "主机管理 → 复制自动发现命令",
        steps: ["确认主控已初始化。在国内节点用 IPv4 验证主控 HTTPS。先检查本机系统软件源能否下载 jq、curl 和证书。", "主控能直连时沿用本章接入方式。需要代理时，从可访问主控的维护终端下载并校验脚本，然后安全传给节点。以 root 执行时用临时环境变量 FORWARDX_AGENT_PROXY 提供批准的代理地址；可以用 Bash 的 read -rs 隐藏输入。", "查看 Agent 状态及脱敏后的代理设置，再到主机管理确认持续上线。已接入节点升级时使用审核过的新版本工具，由工具读取之前保存的代理。"],
        check: "主机显示在线，出现持续刷新的样本。Agent、FXP 和 GOST 均安装就绪。",
        troubleshoot: "HTTP 403 时检查主控是否已初始化、是否复用正确站点和当前反向代理配置。核心组件缺失会停止安装，请核对主控版本和架构。Realm、Mimic、Nginx 保持按需安装。",
        commands: [{ label: "查看状态、代理与已装工具", text: "sudo fwxm agent status\nsudo fwxm agent proxy show\nsudo fwxm agent tools status" }],
      },
      {
        id: "exit-enroll", title: "出口设备组统一安装",
        purpose: "两台或多台出口用同一个组接入配置，各自获得独立节点身份。",
        menu: "链路管理 → 出口组 → 复制部署命令",
        steps: ["新建一个出口组。可以先留空，保留默认轮询。", "用管理员账号从 HTTPS 面板打开出口组，在该组的操作区点击「复制部署命令」，在每台新出口的终端执行同一条命令。只把命令交给有权限的节点管理员。", "等每台节点在主机管理里上线，再检查这个出口组的成员。已有主机仍可从组的编辑界面添加。"],
        check: "每台机器以不同主机身份上线，并出现在同一个原生出口组里。没有组成员时先等节点注册完成。",
        troubleshoot: "安装返回 403 时先检查主控是否完成 SQLite 和管理员初始化，再核对 HTTPS 地址和设备组是否启用。已经接入的机器用编辑组成员来调整归属。",
      },
    ],
  },
  {
    id: "forwarding", title: "转发规则配置", intro: "一台固定入口、一组出口、一条规则对应一个主播或业务。",
    topics: [
      {
        id: "direct-gost", title: "案例一 · 单机直接转发",
        purpose: "让客户端通过一台入口服务器的端口直达目标，适合先验证一条最简单的规则。",
        menu: "主机管理 → 链路管理 → 端口转发 → 转发规则",
        steps: ["按第 02 章安装一台入口 Agent，等待主机上线。准备一个有权限使用的 IPv4 目标和端口。", "在「链路管理 → 端口转发」新增资源，选择这台入口。转发工具默认选择 GOST，也可选 Realm、nftables、iptables、socat 和 Nginx Stream。Nginx Stream 需先在「系统设置」启用 Nginx。限速 0 表示不限速，流量倍率默认 1。「高级设置」中的接收 PROXY 和发送 PROXY 默认都关闭。旧资源保留原工具和设置。已有业务的资源无法直接换工具。需要更换时，先新建资源并用独立端口验证，再安排迁移。", "在「转发规则」新增规则，选这项端口转发资源和可用协议。socat 新规则仅支持 TCP，其他工具提供 TCP、UDP 和 TCP + UDP。填写入口端口，或留空让系统随机分配，再填写目标 IPv4 和端口，保存并启用。用测试客户端连接入口的 IPv4 和规则端口。", "在「实时监控 → 转发监控」按规则名称查看入向、出向和历史。每位主播分别建一条规则，使用不同监听端口。"],
        check: "入口 TCP 端口能够收发业务，主机管理和转发监控分别显示真实的主机及规则 Mbps。",
        troubleshoot: "如果入口缺工具，按表单提示在对应节点安装。新增 nftables 或 iptables 规则需要 Agent 2.2.232 及已启用的 IPv4 转发。PO0 等托管入口先向服务商核实防火墙策略、允许端口及出站源地址。PROXY 头仅在双方都支持的 GOST 或 Realm TCP 上启用。",
        commands: [
          { label: "检查入口已有工具和 IPv4 转发", text: "sudo fwxm agent tools status\nsysctl -n net.ipv4.ip_forward" },
          { label: "安装所选工具（以 nftables 为例）", text: "sudo fwxm agent tools install nftables\nsudo fwxm agent tools status" },
          { label: "查看 IPv4 监听和连接", text: sockets },
        ],
      },
      {
        id: "port-tool-maintenance", title: "在维护窗口更换转发工具",
        purpose: "用新规则接管一条业务，保留旧规则配置和历史数据。",
        menu: "链路管理 → 端口转发，再到 转发规则",
        steps: [
          "新建端口转发资源，选择新工具。在独立 IPv4 端口创建测试规则，核对收发和实时 Mbps。",
          "如果需要沿用原入口端口，安排维护窗口。停用旧规则并保留配置。在入口 Agent 确认该端口的转发已停止。GOST、Realm、socat、Nginx Stream 可检查 IPv4 监听。nftables 和 iptables 要检查旧的内核 DNAT 规则及实际转发。",
          "用新资源在原入口端口新建规则并启用。该条业务会短暂中断，客户端需要重新连接。",
        ],
        check: "用客户端连接原端口并验证 IPv4 双向收发。在「实时监控 → 转发监控」核对新规则。新规则从自己的计数开始，旧规则的历史数据留在原规则。",
        troubleshoot: "如需恢复，先停用新规则并确认端口释放，再启用原规则。验证原端口收发与计数恢复。",
        commands: [
          { label: "检查 IPv4 TCP 和 UDP 监听", text: "sudo ss -4 -lntup" },
          { label: "查看 IPv4 内核转发配置", text: "sudo nft list ruleset\nsudo iptables -t nat -S" },
        ],
      },
      {
        id: "multi-ingress", title: "单机三网入口与 IPv4 专线",
        purpose: "让电信、联通、移动和可选域名使用同一台主机的同一条规则。双机专线仍在现有链路管理创建隧道。",
        menu: "主机管理 → 编辑主机 → 多入口地址模式；链路管理 → 端口转发 → 转发规则",
        steps: ["普通单 IP 主机保持关闭。开启后添加服务商提供的 IPv4 或域名，设置默认连接地址和顺序。域名的 A 记录在自己的 DNS 控制台手动设置，IPv4 入口域名避免配置 AAAA。",
          "在端口转发新建单机 GOST 资源，在全局转发规则中选择该资源，新建一条规则。目标和备用目标填写 IPv4，TCP 入口端口留空可按主机允许的范围随机分配。",
          "在资源页点「转发规则」，可就地编辑或启停。默认入口排在最前，可分别复制或点「复制全部地址」。停用资源前先关闭关联规则，删除资源前先清空关联规则。"],
        check: "分别从实际入口测试同一业务端口，确认目标收发正常，实时监控只对应一条逻辑规则。",
        troubleshoot: "同一个服务商映射 IP 可以不在本机网卡上。检查映射实际落到哪个监听、回程规则及目标是否正确。更改展示地址不改变监听，已有规则沿用原监听。"
      },
      {
        id: "readonly-network-diagnostics", title: "检查网卡、路由和实际监听",
        purpose: "区分配置地址、实际本机监听与公网连通情况。",
        menu: "主机管理 → 编辑主机 → 只读网络诊断",
        steps: ["展开诊断并点击「采集诊断」。需要 Agent 2.2.229 和 HTTPS 认证接入。", "检查网卡的 UP/DOWN 与链路、IPv4 地址和前缀、默认出站网卡、策略表、rp_filter 与业务实际监听。公网出口是本次 IPv4 回显看到的值。",
          "核对各客户端地址属于本机、服务商映射或域名。从实际客户端验证访问与回程。点「复制脱敏诊断」，复核内容后再分享给服务商。"],
        check: "诊断显示采集时间。遇到离线、不支持、过期或回显失败会单独提示，可用实际流量确认规则。",
        troubleshoot: "网卡 UP、已配置路由和端口监听分别只说明本机状态。端到端异常时核对服务商映射、回程、开放端口和目标状态。",
        commands: [{ label: "检查 IPv4 路由和监听", text: "ip -br -4 address\nip -4 rule show\nip -4 route show table all\nss -H -n -4 -l -t -u" }],
      },
      {
        id: "fxp-tunnel", title: "案例二 · 两台服务器通过隧道转发",
        purpose: "让客户端固定接入一台入口，再经隧道由指定出口连接最终目标。",
        menu: "链路管理 → 隧道；转发规则 → 新增",
        steps: ["分别安装入口与出口 Agent，确认两个独立主机均在线。", "新建隧道，选择固定入口和一台出口。隧道类型选 ForwardX，版本选 V1。用正向直连和 IPv4 端点。", "保存，等待隧道同步。新增一条 TCP 转发规则，选这条隧道，填入口端口和最终目标 IP:端口，保存并启用。", "从测试客户端连接入口 IPv4 和规则端口。到「实时监控 → 转发监控」核对规则流量，通过「链路监控」查看隧道探测。"],
        check: "客户端收发正常，隧道和规则在线，规则有新鲜的计量样本。",
        troubleshoot: "依次检查入口监听、出口的隧道监听及出口到最终目标的连通性。探测路径与实际出口分别查看。",
        commands: [{ label: "查看 IPv4 TCP 监听", text: "sudo ss -4lntp" }],
      },
      {
        id: "groups-and-po0", title: "入口组、出口组、转发组和 Po0 内网",
        purpose: "选对日常拓扑，避免改变服务商交付的路由。",
        menu: "主机管理 → 主机详情/编辑；链路管理 → 隧道 / 入口组 / 出口组 / 转发组",
        steps: ["入口组是可选项，用来共享入口配置和域名，不按实时带宽选入口。出口组为隧道提供出口，固定出口直接放在隧道主机链路中。转发组用于管理转发资源及其成员。", "Po0 新测试节点使用服务商分配的内网 IPv4。先向服务商核对两端私网、允许端口和源地址要求。新建 ForwardX V1 正向隧道，填写香港侧允许连接的内网 IPv4。", "在入口用 ip -4 route get 核对实际网卡和源地址。单独验证 Agent 到主控的 IPv4 HTTPS；管理代理只传管理通信。", "通过测试规则让香港出口连接受控目标。核对目标端来源、实际出口和 Agent 在授权重启后的恢复。"],
        check: "出口端监听正确的测试端口，入口走服务商批准的网卡和源 IPv4，目标看到香港出口的来源 IPv4。",
        troubleshoot: "若系统选错源地址或服务商限制端口，先暂停。ForwardX V1 使用系统 IPv4 出口路由。现有租用线路现场参数及真实 Po0 路径仍需单独验收。",
        commands: [{ label: "查看路由和 IPv4 套接字", text: "ip -4 address show\nread -rp '香港内网 IPv4 ' HK_IPV4; ip -4 route get \"$HK_IPV4\"\nsudo ss -4lntp\nsudo ss -4tn" }],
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
    id: "https-proxy", title: "HTTPS 代理", intro: "为支持 HTTP 代理的客户端建立带证书与认证的 IPv4 代理。GOST 端口转发用于把既有服务接到另一个地址和端口。",
    topics: [
      {
        id: "https-proxy-quick-start", title: "HTTPS 代理快速使用",
        purpose: "在已接入的 VPS 上创建带 TLS 和用户名密码的 IPv4 正向代理。",
        menu: "HTTPS 代理 → 创建代理",
        steps: ["先在「主机管理」添加 VPS、安装 Agent 并确认在线。自定义域名要在 DNS 服务商添加指向 VPS 公网 IPv4 的 A 记录，可用 sg01.proxy.example.com 这样的多级域名。选择仅 DNS 解析并移除代理域名的 AAAA。", "选择在线且支持 HTTPS 代理的 Agent。证书名称填写代理域名，端口填写客户端实际连接的监听端口。默认端口为 443，留空的用户名或密码由系统生成。点击检测配置，核对 DNS 和节点端口。", "放行代理监听端口，并允许证书验证所需的 TCP 80 或 443。点击创建代理，等证书和真实连通性验证完成。", "节点显示已运行后打开「查看与复制」。使用 v2rayN 7.25.6 时点击「复制 v2rayN 专用链接」，回到客户端主窗口按 Ctrl+V 导入。其他兼容客户端使用「复制标准 HTTPS 链接」或选择 HTTP 出站并启用 TLS，填写完整域名、端口、用户名和密码。SNI 使用同一域名，保留证书校验。链接包含密码，请妥善保管。"],
        check: "代理显示已运行，并显示实际 IPv4 出站地址。curl 使用可信证书连接并收到真实 IPv4 响应。",
        troubleshoot: "DNS 不匹配时先核对 A 记录及 CDN。证书异常时检查 TCP 80/443 与 CAA，保留原有服务。测试 CA 的证书不用于日常连接。",
        commands: [{ label: "验证 HTTPS 代理", text: `read -rp '代理域名和端口（如 sg01.proxy.example.com:443） ' PROXY_ADDR
read -rp '代理用户名 ' PROXY_USER
curl -4 --proxy "https://$PROXY_ADDR" --proxy-user "$PROXY_USER" https://api.ipify.org` }],
      },
      {
        id: "https-proxy-public-domains", title: "自动配置平台公共域名",
        purpose: "在已授权域名下自动为新代理添加仅 DNS 解析的 IPv4 A 记录。",
        menu: "HTTPS 代理 → 公共域名与授权 → 保存公共域名",
        steps: ["初始超级管理员在 Cloudflare 的「我的个人资料 → API 令牌」创建仅限对应 Zone 的 API Token，授予 Zone / Zone / Read 和 Zone / DNS / Edit。在域名概述页的 API 区域复制 Zone ID。", "添加授权范围，例如 proxy.example.com，填 Zone ID 和 Token，启用后保存。连接测试会检查 Zone 和 DNS 读取。需要委派时，在公共域名授权中选择已有管理员。", "获得权限后在「创建代理」选择平台公共域名、已纳管主机和监听端口。输入节点名称和一段子域名前缀，确认完整域名后创建。", "等待 A 记录解析、端口检查及 TLS 部署。详情出现 DNS 错误时，核对 Cloudflare 记录并点击「重试域名处理」。停用代理会保留对应记录，删除代理后按记录 ID 清理。"],
        check: "部署完成后状态为已运行。Cloudflare 中该名称为 DNS Only 的 A 记录，地址和选中主机的公网 IPv4 相同。",
        troubleshoot: "已有记录须先核对归属。面板不会覆盖或误删它。停用公共域名或撤销权限后，已经运行的代理继续服务。",
      },
      {
        id: "https-proxy-usage-probes", title: "查看代理流量和连通性",
        purpose: "按单个代理查看今日、本月和历史用量，并区分主控与国内观测结果。",
        menu: "HTTPS 代理 → 查看与复制 / 检测",
        steps: ["列表显示今日及本月用量，详情显示今日入向、今日出向和历史累计。统计以北京时间分日，以转发数据为准。HTTPS CONNECT 会计入隧道内的加密数据。", "Agent 2.2.225 起支持代理用量，约每分钟通过现有 Agent 连接上报。旧 Agent 和未上报节点会显示对应状态；旧版期间的用量无法补算。", "点「检测」执行 IPv4 TCP、TLS 和实际代理请求。证书必须可信并与域名匹配。", "超级管理员可以在「主机管理 → 服务管理」设置 TCPing，目标填代理公网 IPv4 和实际端口，范围只选一台独立且经授权的国内主机。建议每 300 秒检测。再从代理详情的「国内观测点」选择该服务。"],
        check: "TCP、TLS 和出站检测分别有结果，国内观测同时显示来源及时间。主控或观测主机离线时核对最后检测时间。",
        troubleshoot: "看到国内可达性异常或原因未知时，先核对观测主机在线和 DNS，再对比主控检测。服务商网卡账单含额外协议开销，金额或总量可能与代理用量不同。",
      },
    ],
  },
  {
    id: "monitoring", title: "实时监控", intro: "先看数据新不新，再用带宽、连接状态和路径一起判断。", diagram: "monitoring",
    topics: [
      {
        id: "traffic", title: "看实时 Mbps、历史带宽和规则归属",
        purpose: "分清整台主机流量和单条主播规则的流量。",
        menu: "主机管理 / 实时监控 → 转发监控",
        steps: ["在「主机管理」的「网络流量」区域看实时入向、出向 Mbps 及系统累计入向、出向。点下方「查看带宽详情」看业务网卡和历史趋势。", "在「转发监控」按规则名、入口或出口筛选。保存规则后会自动列出，以规则名为主。打开详情，默认看综合带宽，切换 TCP 或 UDP 可看该协议的实时上下行、本次运行累计和历史趋势。分类历史每五分钟汇总，旧数据保留原综合曲线。横线表示缺少可靠计数。UDP 会话数与带宽分开统计。软路由直连的流量不会出现在规则里。外部 TCP 隧道内的 UDP 按外层 TCP 计一次。", "配置出口是计划路径。实际出口来自规则的实测连接证据，缺失时界面显示未知、缺失或过期。"],
        check: "有业务时采样时间持续更新，规则 Mbps 与业务负载相符，实际出口可沿详情跳转。",
        troubleshoot: "采样过期先查节点在线及上报；固定零值和缺失值的含义不同。无法归属的引擎指标保留未知。",
      },
      {
        id: "bandwidth-measurement", title: "为什么网卡、业务和计费带宽会不同",
        purpose: "比较不同面板时，先选择同一台入口的同一张网卡、同一方向和同一时间窗。",
        menu: "主机管理 → 查看带宽详情；实时监控 → 主机监控 / 转发监控",
        steps: [
          "主机实时入向、出向是选定网卡的接收、发送。未指定时采用 IPv4 默认路由网卡。桥接、网卡绑定或 IEPL 映射场景，请在主机的带宽容量设置中选择要对照的实际业务网卡。",
          "新版 Agent 约每秒读取累计字节，约每两秒成批发给主控。Mbps 使用相邻样本的字节差乘 8，再除以真实秒差与 1,000,000。主机曲线保留最近约 70 秒的短窗口，峰值在此窗口内计算。",
          "规则实时上传和下载按入口的一处计量。GOST 和 FXP 使用运行时统计。nftables、iptables、Realm、socat 和 Nginx Stream 使用节点成批读取的内核字节，包含协议开销，双向计数齐全后才显示。三网地址共享同一条规则。倍率只用于计费。长期历史显示时间桶平均速率。",
        ],
        check: "相同方向和时间窗内对照网卡累计字节差。规则业务字节与网卡字节之间可相差协议开销、重传、同机其他进程流量。",
        troubleshoot: "先确认网卡名称、采样时间、Agent 是否在线，以及有无旧版回退标记。缺失、过期、刚重启或计数器刚清零时先等待新样本。只有两个连续样本均有效且计数不变才显示 0。",
        commands: [{ label: "查看网卡计数器", text: "ip -4 route show default\nip -s link" }],
      },
      {
        id: "tcping-sampling", title: "怎样读懂 TCPing 延迟和稳定性",
        purpose: "了解入口或隧道节点向下一跳建立 TCP 连接的情况。",
        menu: "转发规则 → 延迟探测",
        steps: [
          "单机转发从入口 Agent 探测实际目标的 TCP 端口；隧道或转发链按页面展示的各段探测。",
          "任务少时约每 60 秒调度一轮，任务多时采用动态周期、分批轮询。常规 TCP 探测每次向同一目标并发连接 3 次，共用 2 秒超时。稳定规则约 5 分钟上报，隧道段约 1 分钟上报，状态变化可提前上报。",
          "稳定性评分按 TCP 失败率 40%、抖动 20%、尖峰 18%、延迟 17%、连续性 5% 组合。样本或计数不足时由面板标记数据不足。",
        ],
        check: "核对探测来源、下一跳、时间和有效次数。图表会分桶或平滑，曲线上相邻两个点之间没有逐秒探测。",
        troubleshoot: "探测失败可能是端口关闭、超时或线路不可达；失败率只有 TCP 建连含义。实际业务丢包及直播质量应查运行时和业务工具。",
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
        menu: "主机管理 → 主机设置 → 带宽容量",
        steps: ["选择业务网卡，填额定上下行和保守可用容量。共享带宽填实际限制，避免按独享总量高估。", "填业务固定预留、容量预警或突增阈值等当前表单提供的字段；首次使用可保留默认值。", "若多个出口共用一段上游线路，核对运营商实际限额。原生轮询按连接分配，后续复核每个出口的实际流量。"],
        check: "面板采样新鲜并显示可用容量。预警阈值与业务峰值相符。",
        troubleshoot: "容量未知先检查网卡、上下行数值和采样。没有可靠数据时先保留未知。",
      },
    ],
  },
  {
    id: "balancing", title: "出口组与负载均衡", intro: "固定入口，多台出口共享新连接。默认使用原生轮询。", diagram: "balancing",
    topics: [
      {
        id: "native-multi-exit", title: "案例三 · 原生出口组负载均衡",
        purpose: "用同一条部署命令接入多台出口，再由现有 ForwardX 隧道为新连接分配出口。",
        menu: "链路管理 → 出口组 / 隧道；转发规则",
        steps: ["安装入口 Agent。在「链路管理 → 出口组」新增一组，保留默认「轮询」，保存后点击「复制部署命令」。", "在两台出口上分别执行这条命令。等两台独立节点上线，再回到出口组核对组成员。原有出口也可以在组内手动添加。", "创建 ForwardX V1 隧道，选择固定入口。在出口组一栏选刚保存的组。新增 TCP 转发规则，绑定这条隧道，填写入口端口和最终目标 IPv4:端口。", "从测试客户端建立多条独立 TCP 连接。核对目标端所见源 IPv4 和规则监控中的实际出口。单条持续连接会沿用已选出口。"],
        check: "主机管理可见每台独立节点，隧道关联正确出口组，新测试连接按组策略分配。",
        troubleshoot: "只有一个出口时只用该成员。全部不可用时查看隧道探测和目标端。新出口加入后，新建的隧道可使用它。需要更新已启用的隧道时，先安排维护窗口，再编辑隧道、重新选择出口组并保存。GOST 下一跳或 UDP 会话缺证时显示未知。",
      },
      {
        id: "manual-exit-replacement", title: "分批替换固定出口",
        purpose: "人工把选定固定隧道改到另一台出口。经过这条隧道的连接可能中断。",
        menu: "链路管理 → 隧道 → 批量替换出口",
        steps: ["在维护窗口选择新旧出口，点击预览。先看端口、协议、受影响规则和阻断原因。多出口组及有执行策略的隧道按原链路维护。",
          "先选一条可更换的隧道，确认影响后应用。用独立客户端建立新连接，再继续下一批。",
          "有异常时保留同样的新旧出口，预览回滚，选中相关隧道并应用。配置已再编辑的记录需要手动核对。"],
        check: "列表显示配置提交结果。Agent 实际同步和新连接验证仍要在监控及客户端检查。",
        troubleshoot: "确认目标出口在线、端口可用、内网连接地址正确。故障连接需要客户端重连。",
      },
      {
        id: "primary-backup", title: "选择轮询或主备",
        purpose: "按业务需要选择分摊新连接，或让备用出口在主出口故障时接入。",
        menu: "链路管理 → 出口组 → 编辑",
        steps: ["新组默认轮询。如果需要主备，选「主备模式 - 自上而下」，把主出口排在备用前面。已有组保留现有策略。", "保存后核对隧道引用该组。只用无业务的测试规则核对新连接出口及故障避让。"],
        check: "轮询的多条新连接可从不同健康出口到达目标，主备的正常新连接优先使用前序出口。",
        troubleshoot: "检查出口是否同步、隧道版本、正反向和监听地址。现有普通 TCP 连接在自身路径断开后需要客户端重连。",
      },
    ],
  },
  {
    id: "resilience", title: "故障处理", intro: "先检查业务通路，再处理离线节点。", topics: [
      {
        id: "failover", title: "出口故障和恢复",
        purpose: "确认故障的是业务链路还是 Agent，再用新连接核对候选出口。",
        menu: "链路管理 → 隧道 / 出口组；实时监控 → 异常事件",
        steps: ["查看出口组成员和隧道探测。Agent 离线时，用测试客户端确认业务是否仍可收发。", "检查同一组其他出口的隧道端口及目标地址是否可达。用一条新连接核对原生故障避让，持续观察原来走健康出口的连接。", "故障修复后从测试端重连，确认这个节点重新可用。测不出实际下一跳时，看目标端接收的 IPv4 来源。"],
        check: "健康出口能接收新的测试连接，未碰到故障的原连接持续收发。",
        troubleshoot: "没有可用出口时先修复链路或目标。涉及切换运行时、重启和节点升级时，安排维护窗口。",
      },
      {
        id: "panel-offline", title: "主控失联怎么处理",
        purpose: "区分主控访问故障和业务转发故障。",
        menu: "主机管理；入口终端；实时监控 → 异常事件",
        steps: ["先检查面板 IPv4 HTTPS 和 Agent 状态，再验证实际业务。", "主控恢复后检查节点、隧道和规则的同步及最新采样。业务仍在转发时先保留正在工作的进程。"],
        check: "控制链路恢复后节点重新在线，规则有最新采样。",
        troubleshoot: "用下方命令记录状态，再按「常见问题」章节定位反代、数据库或 Agent 问题。",
        commands: [{ label: "检查面板 IPv4 HTTPS 与 Agent", text: `${health}
${service}` }],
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
        troubleshoot: "初始化或回滚后确认自己的 IPv4 在允许范围，再核对 SQLite 和管理员初始化状态。",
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
        steps: ["核对规则运行状态和入口 TCP 端口。", "从入口检查出口隧道端口，出口核对规则里的目标 IPv4 和端口。比较静态路径和实际下一跳。"],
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
        menu: "主机管理 / 实时监控 → 转发监控",
        steps: ["核对面板读取时间、主机所选业务网卡以及规则上下行。", "对照系统网卡计数器与同一窗口，检查已知缺失、过期或不可观测提示。"],
        check: "正确网卡与规则数据方向和采样时间能对上。",
        troubleshoot: "指标缺失时先恢复上报，不手工把未知当作 0。",
        commands: [{ label: "查看网卡流量计数和 Agent 日志", text: `ip -s link\n${service}` }],
      },
      {
        id: "exit-no-switch", title: "出口无法切换", purpose: "找到备用出口没有入选的原因。",
        menu: "链路管理 → 出口组 / 隧道",
        steps: ["确认是新连接，检查隧道绑定的原生出口组、策略和成员状态。", "对照各成员隧道探测、FXP 版本及最终目标的连通性。"],
        check: "备用出口就绪，新的测试 TCP 能选中它，原健康连接仍保持。",
        troubleshoot: "不要用断开健康业务来验证切换。先在专用规则观察切换效果。",
        commands: [{ label: "查看入口 Agent 日志", text: service }],
      },
      {
        id: "new-connection-rejected", title: "新连接被拒绝", purpose: "检查入口、隧道、目标和端口。",
        menu: "链路管理；转发规则",
        steps: ["看出口是否全部不可用，目标是否可达，入口是否监听。", "核对规则是否启用，以及隧道关联的是哪一个出口组。"],
        check: "定位到拒收原因后，批准的健康路径可接收一条测试新连接。",
        troubleshoot: "情况不明时停止增加流量，先恢复一条经过验证的转发路径。",
        commands: [{ label: "查看节点与 TCP 状态", text: `${service}\n${sockets}` }],
      },
      {
        id: "resources", title: "CPU 或内存占用异常", purpose: "分清面板、Agent 和转发进程的资源开销。",
        menu: "主机管理；主控或节点终端",
        steps: ["先记时间、主机负载、连接数和实际业务。使用系统状态查看 Agent、FXP 或 GOST 的进程。", "核对容器资源和系统内存限制，保留 OOM、重启或错误日志。"],
        check: "能说清是哪类进程在何时变化，并与业务流量或事件对应。",
        troubleshoot: "保留监控证据，先停止扩量。需要重启时逐台安排维护窗口。",
        commands: [
          { label: "节点资源与进程", text: "free -m\nps -C forwardx-agent,forwardx-fxp,forwardx-runtime -o pid,comm,%cpu,rss\nsudo systemctl status forwardx-agent.service --no-pager" },
          { label: "主控容器用量", text: "sudo docker stats --no-stream" },
        ],
      },
    ],
  },
  {
    id: "maintenance", title: "系统维护", intro: "先保留校验过的备份，再修改服务。直播期间安排独立维护窗口。",
    topics: [
      {
        id: "location-and-entry", title: "设置主机位置和客户端入口",
        purpose: "让地图显示实际机房，并在转发界面自动带入客户端连接地址。",
        menu: "主机管理 → 编辑主机；系统设置 → IP 地理定位；链路管理或转发规则",
        steps: ["在主机基本设置选择自动或手动位置。专线、PO0 或 NAT 节点可用手动模式填实际城市和坐标。自动查找时可启用备用服务，缓存默认七天。",
          "在主机设置多个入口时，分别命名并选择默认地址。创建规则或隧道时，客户端入口地址随所选资源更新。选择其他地址或直接输入域名及 IPv4 可保存覆盖值。",
          "自动解析默认为关闭。需要维护组的 IPv4 A 记录时，先核对目标域名和授权，再打开自动解析。"],
        check: "地图显示手动、自动、缓存或未知。规则卡片可分开复制入口地址、端口及完整地址。",
        troubleshoot: "限流或失联时优先查看缓存。地址只用于客户端展示，检查实际路由和 DNS 请查看主机、隧道及 DNS 托管配置。",
      },
      {
        id: "quota-accounting", title: "设置服务器流量额度",
        purpose: "在面板对照服务商套餐，按选定网卡的 IPv4 主机监控数据估算余量。",
        menu: "主机管理 → 编辑主机 → 流量额度",
        steps: ["选择固定总量、每月指定日、按购买日每月重置、自定义周期或不限流量。按账单选择入站、出站、合计或取较大值。",
          "选择账单单位。GB 和 TB 以 1000 为进位，GiB 和 TiB 以 1024 为进位。校准已用值时输入当前账单读数，留空则保留当前统计。",
          "默认阈值是 80%、90%、95% 和 100%。先配置管理员通知渠道，再开启推送。"],
        check: "可查看余量、日用量和周期，数据充足时才显示预测。新额度触发提示，转发状态继续由已有规则控制。",
        troubleshoot: "核对监控网卡、Agent 样本和账单时区。此统计包含网卡上的其他服务。样本不全、接口变化或服务重启后查看部分计量提示。",
      },
      {
        id: "disaster-recovery", title: "迁移到新主控和安全清理",
        purpose: "从可信的离线备份恢复同一批节点身份、账户、规则和历史。",
        menu: "原主控和新主控终端",
        steps: ["原主控在维护窗口执行备份交接，单独保存输出的 SHA256SUMS 摘要。用加密传输把整个备份编号目录交给新主控管理员。",
          "新主控用 --prepare-restore 安装兼容版本并配置自己的 IPv4 和端口。把备份放在 /opt/forwardmax-lab/backups 下，目录及文件仅允许 root 访问。确认旧主控已停下。",
          "恢复后将相同域名的 A 记录切到新机器并执行 activate。使用新主控的管理员来源 IPv4 登录，再核对 Agent 重连与实际转发。反代和证书沿用新主控配置或重新申请。"],
        check: "原账号可登录，旧 Agent 身份未变化，转发和监控恢复。首次验收前保留原服务器和可信备份。",
        troubleshoot: "真实跨服务器恢复先在备用环境演练。恢复失败先看日志和回滚结果。固定镜像和备份保留，避免同时启动两套主控。",
        commands: [
          { label: "保存并停止旧主控", text: "sudo forwardmax backup --handover" },
          { label: "新主控预备安装", text: 'read -rp "已审核的发布标签 " TAG\nsudo bash ./forwardmax.sh install --version "$TAG" panel.example.com 192.0.2.10 198.51.100.20 --prepare-restore' },
          { label: "新主控恢复", text: 'read -rp "备份编号 " ID\nread -rp "独立保存的 SHA256SUMS 摘要 " SUM\nsudo forwardmax restore "$ID" "$SUM" --source-offline' },
          { label: "切换 DNS 后检查并启用入口", text: "sudo forwardmax activate\nsudo forwardmax status" },
          { label: "列出可清理文件", text: "sudo forwardmax cleanup\n# 审核后执行 sudo forwardmax cleanup --apply" },
        ],
      },
      {
        id: "host-operations-mail", title: "服务器续费和剩余流量邮件",
        purpose: "通过既有 SMTP 发送运维提醒，可与 Telegram 或 Discord 分别使用。",
        menu: "系统设置 → 邮箱设置；主机管理 → 编辑主机 → 其他配置",
        steps: ["设置 SMTP 主机、端口、加密方式、账户和发件人。保存后填写测试收件邮箱并点击「发送测试」。", "初始超级管理员在「主机运维邮件」保存默认运维收件邮箱，多个地址用逗号分隔。收件人应有权限查看启用提醒的主机。", "编辑主机，设置停止日期、续费提醒天数、套餐流量及剩余阈值。按需要开启续费或流量的「邮件」开关，保存。机器人通知开关独立。"],
        check: "SMTP 测试成功且收件人收到邮件。主机达到阈值后由后台巡检发送，发送记录会防止同一周期重复发送。",
        troubleshoot: "检查「SMTP 已配置」、收件邮箱和垃圾邮件。面板日志搜索 HostEmail，可看到失败类型及有限重试。SMTP 成功响应表示服务已接收邮件，最终投递仍由邮件服务商完成。",
      },
      {
        id: "panel-backup", title: "主控备份、恢复和版本回滚",
        purpose: "保存 SQLite、部署元数据、旧镜像和校验清单。",
        menu: "主控终端",
        steps: ["使用第 02 章的已校验工具。在维护窗口备份并保留输出编号，存放在仅管理员可访问的位置。", "回滚前核验现用路径，选择同一实例的备份编号。", "恢复后先从管理员 IPv4 登录并确认数据，再核对节点能否重新上线。"],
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
        steps: ["维护窗口内暂停专用节点的 Agent 以备份 /etc/forwardx/agent、/etc/forwardx-agent 及 /var/lib/forwardx-agent 中实际存在的路径。", "把 Agent、GOST、FXP 二进制和配置存入受限目录并生成 SHA256SUMS。节点升级或重启前记下备份路径。", "回滚使用同一节点自己的备份。优先恢复二进制，身份或状态损坏时按审批恢复状态归档。"],
        check: "Agent 在线，实际运行的 FXP、规则、独立节点身份和静态 IPv4 转发正常。",
        troubleshoot: "旧进程可能仍在运行。需要更换时在授权窗口重启相应专用隧道。",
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
          { label: "校验并回滚节点二进制，维护窗口内运行", text: `read -rp '同一节点的备份绝对路径 ' NODE_BACKUP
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
        steps: ["日常先看状态和日志，定位受影响的实例。直播期间避免更改承载现有连接的运行时。", "卸载前保存备份并清除该站点的共享代理路由。只卸载已经批准的实例。", "节点卸载会移除 Agent 及其本地配置，先核对独立节点备份和关联入口、出口与规则。"],
        check: "其他应用仍可访问，必要备份可校验，相关节点或实例按运维计划下线。",
        troubleshoot: "仍有业务或备份缺失时先停止维护。",
        commands: [
          { label: "主控和节点日志", text: `${panelLogs}\n${service}` },
          { label: "共享部署移除反代站点后卸载专属实例", text: `${delivery} uninstall --proxy-detached` },
          { label: "授权节点卸载，可能中断该节点的连接", text: "sudo fwxm agent uninstall" },
        ],
      },
      {
        id: "offline-archive", title: "离线归档和恢复",
        purpose: "把软件、历史和业务数据分开备份，GitHub 暂时不可达时仍可恢复。",
        menu: "帮助文档 → 系统维护；命令行按仓库《离线归档与恢复》操作",
        steps: ["保存发布清单、SHA256SUMS、双架构镜像、Agent、GOST、FXP、部署脚本、源代码和第三方许可证。用 Git bundle 额外备份历史。", "另行加密保存 SQLite、主控配置、反代配置和每台节点自己的身份及状态。", "在恢复机核对 SHA-256 后 docker load，检查镜像平台、版本和源码 SHA。复用已备份的代理和证书，先在隔离环境恢复，再让节点重连。"],
        check: "镜像可从本地导入，使用与版本对应的 SQLite 备份，原有节点和规则仍在。",
        troubleshoot: "镜像与数据版本不一致时用同一备份版本。完全离线时提前保存 Caddy 镜像与有效证书。",
      },
    ],
  },
  {
    id: "release-notes", title: "版本更新记录", intro: `当前面板 v${APP_VERSION} · Agent v${AGENT_VERSION}`,
    topics: [
      {
        id: "current-release", title: "这次更新了什么",
        purpose: "查看 HTTPS 代理、主机管理及邮件提醒更新。",
        menu: "帮助文档；GitHub Release",
        steps: ["本次修复 HTTPS 代理定期连通性检测、公共域名暂时失败重试和 SMTP 临时解析失败。", "主控备份含专属反向代理配置和完整校验清单。回滚还会恢复该次备份的数据库，晚于备份的变更需要单独保留。", "使用当前 Agent 的节点可直接继续运行，代理用量仍要求 Agent 2.2.225。"],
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
