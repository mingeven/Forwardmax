"""Render the measured data only. Run reduce.py before this script."""
import json
from pathlib import Path

root=Path(__file__).resolve().parents[2]/"docs/project/evidence/quality-phase-04"
rows=[]
for seconds in (600,900):
    for version in ("before","after","final"):
        name=version+str(seconds)
        data=json.loads((root/(name+".summary.json")).read_bytes())
        rows.append((name,data))
lines=[]
def emit(*fields):
    lines.append("| "+" | ".join(map(str,fields))+" |")
def header(txt):
    titles=txt.split()
    emit(*titles)
    emit(*["---"]*len(titles))
def note(txt):
    lines.extend(["",txt,""])
def pair(xs):
    return " / ".join(str(i) for i in xs)
def number(x):
    return f"{x:.2f}"
def triple(xs):
    return pair(number(x/1000) for x in xs)
def mib(n):
    return number(n/1048576)

lines.append("# 第四阶段持续负载实测")
note("""[审查报告](ENGINEERING_QUALITY_PHASE_04.md) · [复现及原始证据](evidence/quality-phase-04/README.md)

三批运行使用相同的测试脚本、时长和资源限额，每个作业在独立的 GitHub 托管运行机执行。硬件、调度与争用并不固定。before 对应 [5a525390](https://github.com/mingeven/Forwardmax/actions/runs/53069933669)，业务代码与第三阶段基准一致。after 对应 [db8bb6cf](https://github.com/mingeven/Forwardmax/actions/runs/53070937051)，含源地址修正、探测合并和首轮计量保护。final 对应 [ecaca793](https://github.com/mingeven/Forwardmax/actions/runs/53072206493)，含 FXP 会话键优化和主控 SQLite、历史缺口修复。随后 c2a2937a 补充的旧标记冲突分支用单独的实传和 race 验证，未再运行长窗口。

## 实际负载与断连

每组两入口、两出口、120 条配置，12 TCP、12 UDP，每种引擎各四条 TCP 和四条 UDP。入口 1 负责 TCP，入口 2 负责 UDP。每个应用帧或报文 1,250 B，全量回显。600 秒每路 7 Mbps，900 秒每路 3.5 Mbps，后者为 12 路 7 Mbps 等效总量。120–150 秒前 12 路升到 12 Mbps。约 190 秒重启主控，约 300 秒中断入口 2 控制网 15 秒。已登出，监控采样、后台数据库写入均开启。每约 30 秒另建四个短连接。

按发包序号切分 0、120、150、185、225、295、340 秒窗口，跨窗口迟到的回包按原发送区间归类。文件中 windows 分别列出 steady、burst、restart、control 的发送、接收和缺失。TCP 计应用帧，重传另列。""")
header("窗口 发流秒 TCP发/收 UDP发/收 异常断开 短连接成功/尝试 未发预算 恢复后新鲜规则")
for name,r in rows:
    def protocol(p):
        return pair(sum(f[k] for key,f in r["flows"].items() if key.startswith(p)) for k in ("tx","rx"))
    emit(name,number(r["actualMs"]/1000),protocol("tcp"),protocol("udp"),sum(f["breaks"] for f in r["flows"].values()),
         pair([r["churn"],r["churn"]+r["churnFailed"]]),r["unsentBudget"],r["statuses"].get("fresh",0))

note("""## 吞吐与时延

同引擎同协议四路合计 Mbps，按实际发流时长计算。RTT 和相邻 RTT 差的 P50/P95/P99 按每条流先计算，再逐列取最差值，单位 ms。直方图宽 10 µs，200 ms 封顶。缺失按目标收到前、回显端读写之间、回显发出后分列。""")
header("窗口 协议/引擎 发/收Mbps 缺失前/中/后 RTT 抖动")
for name,r in rows:
    for key,f in r["flows"].items():
        emit(name,key,pair(number(f[k]) for k in ("txMbps","rxMbps")),pair(f[k] for k in ("beforeEcho","echoGap","afterEcho")),triple(f["worstRttus"]),triple(f["worstJitterus"]))

note("""## 资源边界

四个节点的 Agent、Guard、GOST、FXP 共用 2 核、1 GiB、Swap 0。流量源含采样器另限 1.5 核、768 MiB，主控另限 1 核、512 MiB，两个回显进程各限 1 核、256 MiB。各组均禁用 Swap。每个原始文件的 cgroup 和每次采样的 res.isolated.groups 记录实际读数。与第三阶段共用资源的结果不作等价横比。

CPU 百分数以单核为 100%。限流为节点组 nr_throttled 增量和 throttled_usec 增量换算的毫秒。内存为节点组 memory.peak。重传取各命名空间 RetransSegs 的有效差分，顺序为入口 1、入口 2、出口 1、出口 2、主控，含控制连接及回显服务，跳过主控更换 PID 的区间。不能据此判定某条规则发生了重传。""")
header("窗口 节点CPU% 限流次/ms 峰值MiB OOM 重传 UDP接收错误 SQLite主文件增长KiB")
for name,r in rows:
    emit(name,number(r["cpuPct"]),pair([r["throttled"],number(r["throttledUs"]/1000)]),mib(r["memoryPeak"]),r["memEvents"]["oom"],
         pair(r["namespaceRetrans"][k] for k in ("entry1","entry2","exit1","exit2","panel")),sum(v["InErrors"] for v in r["kernelDeltas"].values()),
         int((r["db"][1]["db"]-r["db"][0]["db"])/1024))
note("""各列为独立进程组的单核 CPU 百分比和采样内存峰值 MiB。主控重启的缺口不外推，CPU 为下界。入口监控上报仅用 monitorBodyBytes 差分换算十进制 Kbps，已计入 presenceBodyBytes，不与其相加。控制网卡总量、TCPing 次数和网卡重建缺口保留在 summary 的 control 中。""")
header("窗口 流量源 主控 回显1 回显2 入口1/2监控Kbps")
for name,r in rows:
    def scope(role):
        g=r["scopes"][role]
        return pair([number(g["cpuPctLowerBound"]),mib(g["sampledMemoryMax"])])
    emit(name,*[scope(k) for k in ("source","panel","echo1","echo2")],
         pair(number(r["control"][role]["monitorBodyBytes"]*.008/r["observedSeconds"]) for role in ("entry1","entry2")))
note("""## 业务进程资源

以下为同主机同名进程合计。CPU 为窗口平均，其他列依次为负载中采样峰值、负载结束、关闭后约 16 秒。每约 30 秒采集进程数据，Agent 和 FXP 测试覆盖层每 15 秒记录 Go 堆和协程，未强制 GC。Guard 位于 Agent 进程内。GOST 未注入堆探针。未观测的指标显示为横线。各进程初始值、各时点的描述符、队列、内存、主控和回显进程详见原始 JSONL。""")
header("窗口 角色 进程 CPU% RSS(MiB) Go堆(MiB) 协程 FD")
for name,r in rows:
    for key,p in r["process"].items():
        role,proc=key.split("/")
        if proc in ("sleep","tini"):continue
        def series(k):
            if k not in p:return "—"
            return pair("—" if x is None else number(x/1024) if k=="rssKiB" else mib(x) if k=="heap" else x for x in p[k][1:])
        emit(name,role,{"forwardx-agent-":"Agent","forwardx-runtim":"GOST","forwardx-fxp":"FXP"}.get(proc,proc),number(p["cpuPct"]),*[series(k) for k in ("rssKiB","heap","goroutines","fds")])
note("""节点组的 CPU、限流和重传存在明显跨机差异。可比较的证据还包括同机轮换和每包分配基准。采样间隔内的瞬时排队可能未捕获，结束后仍有空闲会话、探针与缓存。不能从这些短窗口推断长期无泄漏。""")
(root.parent.parent/"QUALITY_04_WINDOWS.md").write_text("\n".join(lines).strip()+"\n")
