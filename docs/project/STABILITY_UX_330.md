# v2.3.330 使用体验与独立维护

迭代分支 `fix/stability-ux-330` 从 `46dc5fdb47ab14f2f81a192ac3a4be9e9f764c1d` 建立。远程 `main` 在 `fad87f16d2e3886a2d4aad7f8af7c9f7176cecad`，`develop` 尚未建立。最新已发布候选为 `v2.3.329-stability-rc.f643cd0c`。

| 需求 | 本轮交付状态 |
| --- | --- |
| UX-001～003 | 同一规则的卡片、列表及资源内列表分别复制地址、端口和完整端点。多入口整组复制继续提供地址与端口。 |
| UX-004～005 | 主机详情返回主机列表，保留主动编辑深链接、原有分页并在当前会话记住搜索及分组。查看全部主机进入监控总览。 |
| UX-006～010 | 内置文档扩展 HTTPS 代理、监控口径和 TCPing。PROXY Protocol 高级字段旁补充 V1/V2、接收、发送及两端要求。 |
| UX-011 | 继续复用已有版本检查和 30 分钟缓存。更新视图标记正式版本和推荐 Agent，提供候选发布、备份与维护说明。 |
| UX-012～015 | 设置中明确授权 ipapi.co，默认关闭，兼容旧环境变量。授权写入当前数据库，支持单节点及本页最多 16 台刷新。公网 IPv4 查询、异常和限流状态分开。实际第三方地理精度仍需现场核对。 |
| UX-014、UX-016 | 地球继续使用实际坐标与现有资源。缺少坐标的规则可点击查看；明确区分配置别名和实际线路。多入口以逻辑关联画支线，排行与规则数量按逻辑规则计算。 |
| UX-017～018 | IEPL 多入口、线缆/路径责任边界及 HTTPS 分享和手动连接说明在当前帮助中心提供。 |
| UX-019～020 | 继续用固定来源发布清单和安装器，实例独立维护，分支与正式发布流程见下文。 |
| UX-021 | 网卡独立高频采样与回环实际证据已取得，完整进程 A/B 和发行门槛仍见专项报告。 |

## 独立实例

每个使用者用自己的域名、服务器和数据库进行初始化，生成该实例独立的管理员、节点注册身份与备份。新装从经过审核的 Release 取得 `forwardmax-release.json`、`SHA256SUMS` 及同版本源码档案。核对清单并解出其中的 `scripts/`、`deploy/`。目前可部署的固定发布和逐步命令见 [v2.3.329 部署](TARGETED_ROLLBACK_DEPLOYMENT.md)。

已下载并校验 Release 的维护工具后，现有安装器支持下面的调用。候选安装需要明确选用 `--candidate`。正式工件省略该参数。管理来源可以填写管理员公网 IPv4。共享反向代理配置和其他项目沿用现有安装器机制。

```bash
read -rp '已审核的发布工件目录 ' RELEASE_DIRECTORY
read -rp '已审核的 SHA256SUMS 摘要 ' RELEASE_SHA256
read -rp '面板域名 ' PANEL_DOMAIN
read -rp '主控监听 IPv4 ' PANEL_IPV4
read -rp '管理员访问来源 IPv4 ' ADMIN_IPV4
sudo bash ./scripts/forwardmax-delivery.sh --candidate install "$RELEASE_DIRECTORY" "$RELEASE_SHA256" \
  "$PANEL_DOMAIN" "$PANEL_IPV4" "$ADMIN_IPV4" --mode shared --port 9810
```

SQLite 维护沿用同一实例的备份编号执行回滚。手动升级及节点升级需采用同版本工件。生产升级由各自管理员决定。仓库继续提供 AGPL-3.0 对应源码和第三方声明。

## 合入与发布

`main` 保留现有历史并承载经人工验收的正式稳定代码。`develop` 计划从经审查的共同基线建立用于后续集成。`feature/*` 与 `fix/*` 用于独立变更，`release/*` 用于候选验收与修正。候选验收后由仓库管理者审查分支差异，通过 PR 保留历史合入。用户实际使用验收、带宽专项和完整性核对齐备后，再生成新的正式标签及镜像；已发布标签继续保留。

[带宽专项](BANDWIDTH_ACCURACY_330.md) · [部署手册](DEPLOYMENT.md)
