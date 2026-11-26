# 第二阶段隔离部署准备

首轮需要主控 1 台（建议 2 核 4 GiB）、入口和出口各 1 台，Ubuntu 22.04/24.04，分别提供架构、测试用 IPv4、域名、约定的端口和授权方式。入口到出口线路和测试目标由用户明确指定，凭据通过安全渠道配置。主控只做控制和监控。

1. 在空白 VPS 核对系统、磁盘、时间、DNS A 记录和可用端口。从可信构建获取 v2.3.305 对应镜像并记录摘要。已拉取验证的上游多架构摘要为 `ghcr.io/poouo/forwardx@sha256:1502c87b102ab7dffbe80db62e4fa4b4a806b6e37ae7da6418d550ed0adb0622`。实验启动须显式设置 `FORWARDX_IMAGE` 为经审核的摘要。
2. 参考根目录 `.env.example` 和 `docker-compose.yml`。用独立的 `COMPOSE_PROJECT_NAME`、`FORWARDX_CONTAINER_NAME`、`PORT`；设置简体中文后使用 Compose 2.24.4 或更新版本加载 `-f docker-compose.yml -f deploy/compose.lab.yml`。先执行 `config --quiet`，再执行 `up -d`。后续 Compose 命令均保留这两个文件参数。以独立数据卷挂载 `/data`，保护数据库配置、密钥和证书。环境文件设置 0600。
3. 使用 HTTPS 域名和受信证书，限制后端端口绑定或在测试网络进行源地址访问控制。基本端口为主控 HTTPS TCP/443（ACME HTTP-01 时另需 TCP/80），以及按规则指定的入口业务端口、隧道节点间指定的 TCP/UDP 端口。主控默认映射 9810→3000，若采用反代，将该映射限制在回环。Agent 控制通信由节点发往主控 HTTPS，按实际运行配置开放数据端口。初始化时通过安装向导设置唯一强口令。
4. 启动后执行 `docker compose ps`、`docker compose logs --tail=100 forwardx`，检查 `/api/database-health` 并验证管理员登录。从面板生成独立测试节点安装指令，先审阅 `scripts/agent-discovery.sh`、`scripts/install-agent.sh` 与工件版本，经授权后部署。测试节点记录 Agent 状态及 journal 日志。
5. 升级前记录当前镜像摘要、Compose、环境、Agent 版本和校验／备份结果。SQLite 使用一致性备份或停止容器后备份持久卷，验证 `PRAGMA quick_check`。MySQL/PostgreSQL 使用各自备份工具并试恢复。切换到验证过的升级摘要后复测。升级失败时停止实验实例，恢复旧镜像与匹配的升级前配置和数据库，在隔离环境检查健康及注册后再恢复业务。

安装及管理脚本入口见 `scripts/install-panel-docker.sh` 和 `scripts/forwardx-manage.sh`。自定义挂载、网络和环境变量需手工合并回升级后的配置。完整机制见 [Docker 指南](../guide/deploy-docker.md)、[升级备份](../guide/upgrade-backup.md) 和 [Agent 指南](../guide/agent.md)。
