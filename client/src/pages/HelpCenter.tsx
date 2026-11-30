import { useEffect, useState, type MouseEvent } from "react";
import { ArrowDown, ArrowRight, ArrowUp, BookOpen, Check, Copy, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { copyTextToClipboard } from "@/lib/clipboard";
import { helpManual, locateHelp, searchHelp, type Chapter, type Tutorial } from "@/help/manual";
import { APP_VERSION } from "@shared/versions";

const releaseUrl = "https://github.com/mingeven/Forwardmax/releases";

function CopyCommand({ label, text }: NonNullable<Tutorial["commands"]>[number]) {
  const [status, setStatus] = useState("");
  return (
    <div className="min-w-0 rounded-lg border border-border bg-muted/30">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 gap-1.5"
          onClick={async () => setStatus(await copyTextToClipboard(text) ? "已复制" : "复制失败，请手动选中命令。")}>
          {status === "已复制" ? <Check className="size-4" /> : <Copy className="size-4" />}
          {status === "已复制" ? "已复制" : "复制命令"}
        </Button>
        <span role="status" className={status === "已复制" ? "sr-only" : "w-full text-xs text-muted-foreground empty:hidden"}>{status}</span>
      </div>
      <pre tabIndex={0} aria-label={label} className="m-0 max-w-full overflow-x-auto px-3 py-3 text-xs leading-relaxed">
        <code>{text}</code>
      </pre>
    </div>
  );
}

function HelpDiagram({ kind }: { kind: NonNullable<Chapter["diagram"]> }) {
  if (kind === "monitoring") {
    return (
      <figure className="rounded-xl border border-border bg-card p-4 sm:p-5">
        <figcaption className="mb-3 text-sm font-medium">面板位置示意</figcaption>
        <div className="grid gap-2 sm:grid-cols-2">
          {[
            ["主机监控", "网卡入站 / 出站 Mbps · 采样时间"],
            ["转发监控", "主播和规则 · 实际出口 · TCP 质量"],
            ["链路监控", "隧道探测 · RTT · 入口和出口"],
            ["异常事件", "流量突增 · TCP 拥塞 · 恢复"],
          ].map(([title, detail]) => (
            <div key={title} className="rounded-lg border border-border bg-muted/30 p-3">
              <span className="block text-sm font-medium">{title}</span>
              <span className="text-xs text-muted-foreground">{detail}</span>
            </div>
          ))}
        </div>
      </figure>
    );
  }

  const topology = kind === "topology";
  const nodes = topology
    ? ["主播电脑 / PassWall", "固定入口", "FXP 隧道", "出口组", "最终目标（落地）"]
    : ["新建 TCP", "授权与健康探测", "容量和优先级", "可用出口"];
  return (
    <figure className="space-y-3 rounded-xl border border-border bg-card p-4 sm:p-5">
      <figcaption className="text-sm font-medium">{topology ? "业务链路与主控" : "新连接如何选择出口"}</figcaption>
      <ol className="flex flex-col items-stretch gap-2 md:flex-row md:items-stretch">
        {nodes.map((node, index) => (
          <li key={node} className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 md:flex-row">
            {index > 0 && <>
              <ArrowDown aria-hidden className="size-4 shrink-0 text-muted-foreground md:hidden" />
              <ArrowRight aria-hidden className="hidden size-4 shrink-0 text-muted-foreground md:block" />
            </>}
            <div className="flex min-h-11 w-full flex-1 items-center justify-center rounded-lg border border-primary/20 bg-primary/5 px-2.5 py-2 text-center text-xs font-medium text-foreground">
              {node}
            </div>
          </li>
        ))}
      </ol>
      <p className="border-t border-dashed border-border pt-3 text-xs leading-relaxed text-muted-foreground">
        {topology ? "主控通过 IPv4 HTTPS 与入口、出口的 Agent 交换配置和监控数据。实际业务走上述 IPv4 路径。"
          : "已有 TCP 在原出口继续收发。主出口不可用或排空时，符合条件的新连接可走备用出口。"}
      </p>
    </figure>
  );
}

function HelpTopic({ topic }: { topic: Tutorial }) {
  return (
    <section id={topic.id} tabIndex={-1} className="min-w-0 scroll-mt-20 space-y-3 rounded-xl border border-border bg-card p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:p-5">
      <h3 className="text-lg font-semibold">{topic.title}</h3>
      <p className="text-sm leading-relaxed text-muted-foreground">{topic.purpose}</p>
      <p className="rounded-md bg-muted/60 px-3 py-2 text-sm leading-relaxed"><span className="mr-2 font-medium">位置</span>{topic.menu}</p>
      <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed marker:text-muted-foreground">
        {topic.steps.map(step => <li key={step}>{step}</li>)}
      </ol>
      <dl className="grid gap-2 border-t border-border pt-3 text-sm leading-relaxed">
        <div><dt className="mr-2 inline font-medium">怎么确认</dt><dd className="inline text-muted-foreground">{topic.check}</dd></div>
        <div><dt className="mr-2 inline font-medium">出问题时</dt><dd className="inline text-muted-foreground">{topic.troubleshoot}</dd></div>
      </dl>
      {topic.commands?.map(command => <CopyCommand key={command.label} {...command} />)}
    </section>
  );
}

export default function HelpCenter() {
  const [anchor, setAnchor] = useState(() => window.location.hash);
  const [query, setQuery] = useState("");
  const { chapter, topic } = locateHelp(anchor);
  const results = searchHelp(query);
  const searching = Boolean(query.trim());

  useEffect(() => {
    const readAnchor = () => setAnchor(window.location.hash);
    window.addEventListener("hashchange", readAnchor);
    return () => window.removeEventListener("hashchange", readAnchor);
  }, []);

  useEffect(() => {
    if (!anchor || searching) return;
    const element = document.getElementById(topic?.id ?? chapter.id);
    element?.scrollIntoView({ block: "start" });
    element?.focus({ preventScroll: true });
  }, [anchor, chapter, topic, searching]);

  function jump(event: MouseEvent<HTMLAnchorElement>, id: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setQuery("");
    if (window.location.hash === "#" + id) {
      const target = document.getElementById(id);
      target?.scrollIntoView({ block: "start" });
      target?.focus({ preventScroll: true });
    } else {
      window.location.hash = id;
      setAnchor("#" + id);
    }
  }

  return (
    <div className="mx-auto w-full max-w-6xl min-w-0 space-y-5" data-help-center>
      <header id="help-top" tabIndex={-1} className="scroll-mt-20 rounded-xl border border-border bg-card p-4 outline-none sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
              <BookOpen className="size-5 text-primary" aria-hidden />帮助文档
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">Forwardmax 中文操作手册</p>
          </div>
          <span className="text-xs text-muted-foreground">面板 v{APP_VERSION}</span>
        </div>
        <div className="relative mt-4 max-w-xl">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={event => setQuery(event.target.value)} type="search" aria-label="搜索帮助"
            placeholder="搜索规则、排空、Agent 离线…" className="bg-background pl-9 pr-11 [&::-webkit-search-cancel-button]:hidden" />
          {query && <Button size="icon" variant="ghost" className="absolute right-1 top-1 h-7 w-7" aria-label="清除搜索" onClick={() => setQuery("")}><X className="size-4" /></Button>}
        </div>
      </header>

      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="章节导航" className="min-w-0 rounded-xl border border-border bg-card p-3 lg:sticky lg:top-5">
          <label className="grid gap-1.5 text-sm font-medium lg:hidden">
            章节
            <select aria-label="移动端章节" value={chapter.id} onChange={event => {
              setQuery("");
              window.location.hash = event.target.value;
            }} className="h-10 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-foreground">
              {helpManual.map((item, index) => <option key={item.id} value={item.id}>{String(index + 1).padStart(2, "0")} {item.title}</option>)}
            </select>
          </label>
          <ol className="hidden space-y-1 lg:block">
            {helpManual.map((item, index) => (
              <li key={item.id}>
                <a href={"#" + item.id} onClick={event => jump(event, item.id)} aria-current={chapter.id === item.id ? "location" : undefined}
                  className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm transition-colors hover:bg-muted aria-[current=location]:bg-primary/10 aria-[current=location]:font-medium aria-[current=location]:text-primary">
                  <span className="text-xs tabular-nums text-muted-foreground">{String(index + 1).padStart(2, "0")}</span>{item.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <div className="min-w-0 space-y-4">
          {searching ? <section aria-label="搜索结果" className="space-y-3 rounded-xl border border-border bg-card p-4 sm:p-5">
            <h2 className="text-lg font-semibold">搜索结果</h2>
            <p role="status" className="text-sm text-muted-foreground">{results.length ? `找到 ${results.length} 篇教程` : "没有找到教程。可以换个关键词试试。"}</p>
            {results.length > 0 && <ul className="divide-y divide-border">
              {results.map(({ chapter: foundChapter, topic: foundTopic }) => (
                <li key={foundTopic.id}>
                  <a href={"#" + foundTopic.id} onClick={event => jump(event, foundTopic.id)} className="group flex items-center justify-between gap-3 rounded-md px-1 py-3 hover:bg-muted/40">
                    <span><span className="block text-sm font-medium group-hover:text-primary">{foundTopic.title}</span><span className="mt-0.5 block text-xs text-muted-foreground">{foundChapter.title} · {foundTopic.menu}</span></span>
                    <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </a>
                </li>
              ))}
            </ul>}
          </section> : <>
            <header id={chapter.id} tabIndex={-1} className="scroll-mt-20 space-y-2 outline-none">
              <h2 className="text-xl font-semibold sm:text-2xl">{chapter.title}</h2>
              <p className="text-sm leading-relaxed text-muted-foreground">{chapter.intro}</p>
              <nav aria-label="本章小节" className="flex flex-wrap gap-2">
                {chapter.topics.map(item => <a key={item.id} href={"#" + item.id} onClick={event => jump(event, item.id)}
                  className="rounded-md border border-border bg-card px-2.5 py-1.5 text-xs hover:bg-muted">{item.title}</a>)}
              </nav>
            </header>
            {chapter.diagram && <HelpDiagram kind={chapter.diagram} />}
            {chapter.topics.map(item => <HelpTopic key={item.id} topic={item} />)}
            {chapter.id === "release-notes" && <a href={releaseUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline">
              GitHub Release <ArrowRight className="size-4" aria-hidden />
            </a>}
          </>}
          <Button variant="outline" size="sm" className="gap-2" onClick={() => {
            const top = document.getElementById("help-top");
            top?.scrollIntoView({ block: "start" });
            top?.focus({ preventScroll: true });
          }}><ArrowUp className="size-4" aria-hidden />返回顶部</Button>
        </div>
      </div>
    </div>
  );
}
