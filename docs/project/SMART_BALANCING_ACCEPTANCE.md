# Phase 04 验收

正式基线为 [v2.3.314](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.314)，继承其四节点实测和 60 分钟资源标准。候选 v2.3.315 的发布任务需要两架构原生构建、Linux 兼容性和完整隔离工件通过后才生成测试版。

本地回归覆盖证据有效性、指标缺失、路径 IPv4 和成员校验、共享上游预留、并发请求超额、保留现有连接、回放以及防抖。回环和单元测试见仓库测试代码。

首轮试验的两条 FXP 连接在故障注入前已中断，两条规则同属夹具改写协议的隧道。复测去掉了协议改写和手动链路探测调用。第二轮试验的拥塞分类正确，但一轮快速预警在 3.582 秒才出现，超过原有 3 秒门限。样本显示在 0.771 秒内已出现规则级单次重传、RTT 升高、发送队列约 47 KB 及吞吐骤降。监控补充了这组联合信号触发的快速预警，持续拥塞仍需连续两个强证据样本确认。门限保持不变。[中断记录](https://github.com/mingeven/Forwardmax/actions/runs/46138959532) · [快速预警采样](https://github.com/mingeven/Forwardmax/actions/runs/46140469958)

## v2.3.315 候选实测

验收在 GitHub 的 Ubuntu 24.04 AMD64 独立 runner 上执行。测试使用两台入口和两台出口，控制网与业务网各自隔离，核对各容器拥有不同网络命名空间，且无全局 IPv6 地址或默认 IPv6 路由。使用实际 Agent、FXP、GOST 和 Guard。ARM64 执行原生构建、IPv4 回环、入网与监控冒烟，四节点长跑在 AMD64 进行。[完整 CI](https://github.com/mingeven/Forwardmax/actions/runs/46140624210)

| 验收项 | 结果 |
| --- | --- |
| 规则计量与路径 | 120 条双协议规则分别执行真实 TCP 和 UDP。GOST、FXP、Guard 各 40 条，独立接收端核对的两方向累计有效负载均一致。长跑前执行的单规则路径变更已单独记录。 |
| 长连接与突增 | SQLite 下 24 条原始 TCP 连接持续 3,600.37 秒，零中断。出口侧单路平均 7.000–7.053 Mbps。7→12 Mbps 的真实突增达到 11.9998 Mbps。管理员退出登录且无浏览器，带宽事件仍入库。 |
| 拥塞与常态 | 两轮严重 netem 拥塞及两轮非拥塞正确分类。快速预警为 0.776、1.535 秒，持续确认分别为 1.796、2.557 秒。实测记录包含规则 TCP RTT、重传和发送队列。此轮四次试验中，误报和漏报各为零。 |
| 影子决策 | 同一批 120 条规则中，9 条得到基于实时 TCP 探测的建议。使用收紧的容量策略重放后，120 条均无推荐。达到 16 条滚动日志上限，规则与隧道关键配置指纹前后一致。 |
| 故障与恢复 | 主控重启后原连接继续收发。Agent 控制网断开后，决策记录确认其离线并排除相关路径，控制网恢复后重新记录在线。影子配置解析失败期间暂停决策写入，恢复后继续生成日志。 |
| 兼容与界面 | 41 项本地相关回归、类型与版本检查通过。真实 SQLite→MySQL 8.0、SQLite→PostgreSQL 18 回归在提交 `1bfa7b3` 验证监控和影子策略保留，目标库可重新持久化决策。Chromium 在独立空库的本地面板打开桌面和移动视口的七个调度页，验证模式保存与后台日志。 |

原始记录包含 CPU 和内存 cgroup、SQLite、两端流量、每个 Agent 控制接口及镜像 ID。CPU 限额为 `200000 100000`，内存上限为 `1073741824` 字节，`memory.swap.max` 为 `0`。[原始 JSONL](https://github.com/mingeven/Forwardmax/releases/download/v2.3.315/phase04-acceptance.jsonl) · [详细资源](RESOURCE_BENCHMARK.md#phase-04-影子资源边界) · [跨库 CI](https://github.com/mingeven/Forwardmax/actions/runs/46139211944)

## 发布工件

候选 v2.3.315 的源码、Git 标签、发布清单，以及 AMD64 和 ARM64 镜像的 OCI revision 均核对为 `8a585b03e70abc45a571a356f7f5950c6dea5baa`。测试记录中的 AMD64 镜像 ID 与发布平台清单的 config 摘要一致。已核对源码归档、原始 JSONL 和发布清单的 SHA-256。GitHub 正式版仍为 v2.3.314。[测试版](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.315) · [发布清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.315/forwardmax-release.json) · [校验清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.315/SHA256SUMS)

| 镜像 | 摘要 |
| --- | --- |
| 多架构索引 | `sha256:a1b7e590c4c14f9ee321f78b9ebe5543bededc39e93582d4978b206cb4aa8660` |
| Linux AMD64 | `sha256:a681ac78dc5a48af3bf7c643ee2d4d879b1865bd748fccdaa395cc7686dcb2a3` |
| Linux ARM64 | `sha256:274b6af77fb07638b1c3b233805b0cb061ac8a3e54734f4d5a77ff4315c95eb4` |

推荐范围为具备新鲜 TCP 探测证据的固定 FXP v1 IPv4 路径。无独立证据的 UDP 可达性、GOST UDP 会话数及实际下一跳保留未知。四次 netem 试验的结果限于该隔离环境。连接恢复仍沿用现有转发逻辑，保留存量连接的影子建议不执行迁移。[调度设计与边界](SMART_BALANCING.md) · [候选升级与回滚](DEPLOYMENT.md#phase-04-候选测试与回滚)
