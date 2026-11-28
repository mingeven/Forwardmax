import json, pathlib, sys, collections
rows=[json.loads(line) for line in pathlib.Path(sys.argv[1]).read_text().splitlines() if line.strip()]
stages=collections.defaultdict(list)
for row in rows: stages[row["stage"]].append(row)
for name in ("result","image","cgroup","scoped-exit-enrollment","netem-classification","exit-execution-live","panel-restart","control-disconnected"):
 if stages[name]:
  latest=stages[name][-1]
  print(json.dumps({k:v for k,v in latest.items() if k!="streams"},ensure_ascii=False,separators=(",",":")))
if stages["soak-complete"]:
 latest=stages["soak-complete"][-1]
 print(json.dumps(dict(stage="soak-summary",elapsed=latest["elapsed"],broken=latest["interruptedTCP"],minimum=min(latest["mbps"]),maximum=max(latest["mbps"]),
                       burstMbps=stages["burst-end"][-1]["peakMbps"]),separators=(",",":")))
if stages["independent-counters"]:
 checks=stages["independent-counters"][-1]["rules"]
 counts=collections.Counter(row["source"] for row in checks)
 discrepancies=sum(row["measured"]!=row["expected"] for row in checks)
 print(json.dumps(dict(stage="independent-counter-summary",counts=counts,nonzeroDiscrepancies=discrepancies),separators=(",",":")))
samples=stages["soak-sample"]
if len(samples)>1:
 elapsed=samples[-1]["elapsed"]-samples[0]["elapsed"]
 control=collections.defaultdict(int)
 process=collections.defaultdict(lambda:{"cpuSeconds":0.0,"maxRssKiB":0})
 for before,after in zip(samples,samples[1:]):
  old,new=before["resources"],after["resources"]
  for node, coun in new["control"].items():
   prev=old["control"][node]
   control[node] += sum(max(0,coun[d]-prev[d]) if prev["ifindex"]==coun["ifindex"] else coun[d] for d in ("rx","tx"))
  for node,rows in new["processes"].items():
   nodeLabel=node.split("-",1)[1]
   prev={(row.get("pid"),row.get("startTick")):row for row in old["processes"][node]}
   for row in rows:
    field=f'{nodeLabel}/{row["name"]}'
    data=process[field]
    data["maxRssKiB"]=max(data["maxRssKiB"],row["rssKiB"])
    oldRow=prev.get((row.get("pid"),row.get("startTick")))
    if oldRow and oldRow.get("cpuSeconds") is not None and row.get("cpuSeconds") is not None:
     data["cpuSeconds"]+=max(0,row["cpuSeconds"]-oldRow["cpuSeconds"])
 for field,value in process.items():
  if value["maxRssKiB"]==0: continue
  print(json.dumps(dict(stage="process",kind=field,meanCpuPctSingleCore=round(value["cpuSeconds"]*100/elapsed,3),
                        largestRssMiB=round(value["maxRssKiB"]/1024,3)),separators=(",",":")))
 print(json.dumps(dict(stage="resource-summary",sampledSeconds=elapsed,samples=len(samples),
                       memPeakMiB=max(row["resources"]["peakMemory"] or 0 for row in samples)/2**20,
                       nodeControlKbps={n:round(v*8/elapsed/1000,3) for n,v in control.items()}),separators=(",",":")))
