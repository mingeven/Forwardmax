# 测试计划

在工作区检出根执行 `pnpm install --frozen-lockfile`、`pnpm exec tsc --noEmit`、`pnpm check:versions`、`pnpm test:server`、`pnpm build` 和 `pnpm docs:build`。采用 Node.js 22.23.5、pnpm 10.28.1 和 Go 1.24.13。用 `bash scripts/setup-baseline-go.sh` 安装校验过的 Go，将输出的 bin 目录加入 PATH；云端将 GOPATH 和 GOCACHE 指向工作区内可写缓存。用 `bash scripts/fetch-runtime.sh all` 下载并校验双架构运行时。将 amd64 二进制路径分别赋给 `FORWARDX_RUNTIME_TEST_BINARY` 和 `FORWARDX_TEST_GOST_BINARY`，前者运行 `node --import tsx --test server/runtimeFailoverIntegration.test.ts`，后者在 Agent 执行现有 Go 测试。各 Go 模块运行 `go test ./...`、`go vet ./...` 和 Linux amd64/arm64 的 `CGO_ENABLED=0 GOOS=linux GOARCH=<arch> go build .`。交叉编译及 ELF 检查后还需在目标架构执行。

隔离 VPS 测试采用主控、入口、出口各一台，外加测试客户端及接收端。在单入口/单出口后扩展多入单出、单入多出、多入多出和链式。每种拓扑执行 TCP、UDP、A/AAAA、仅 AAAA、IPv6 字面量拒绝和最终出口抓包。独立验证 PassWall/Xray/3x-ui。记录版本、拓扑、计数边界、抓包地址族、预期与实际。

长连接按 1、6、12、24 路、每路约 7 Mbps 分级加压。24 路约 168 Mbps，仅在有足够线路余量时执行。记录源与目的吞吐、重传、错误、延迟分位、断连以及规则/主机计量；在晚高峰重复。正式验收执行 72 小时真实线路连续稳定性试验，事先约定异常预算、停止条件及保留证据。

对主控、Agent、入口、出口、进程退出、延迟、丢包、带宽饱和、配额、下发失败、单规则变更和服务器重启分别注入单一变量。以测试连接持续测量检测、隔离、新连接恢复的时间，单独记录存量 TCP 是否断开。更换规则目标/删除/启停时持续观测无关规则连接。针对排空验证停止分配和存量结束两个时点。规则变更失败时比对磁盘、版本、进程及监听。仅授权独立环境做故障注入。
