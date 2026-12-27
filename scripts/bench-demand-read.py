#!/usr/bin/env python3
"""Requirement 62f84af3: bounded synthetic fresh-cache CLI RSS and correctness.

Linux ru_maxrss via a fresh Python process per invocation. Both bundles must correspond to same baseline source
plus the change. No input vault accepted, only generated notes and public test
fixture. Sequential 384MiB old-space, 16MiB semi-space, 90s per invocation.
"""
import argparse, importlib.util, json, os, pathlib, subprocess, tempfile, statistics, resource, sys, time
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("fixture",ROOT/"scripts/bench-compact-triple-indexes.py")
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
PFX="PREFIX perf: <https://exocortex.my/ontology/perf#>\nPREFIX synthetic: <https://exocortex.my/ontology/synthetic#>\n"
def build(vault,n):
 fixture.create_vault(vault,n)
 for i in range(n):
  p=vault/"synthetic"/(fixture.uid(i)+".md")
  text=p.read_text();head,tail=text.rsplit("---",1)
  status="Backlog" if i%10==0 else "Done"
  p.write_text(head+f'ems__Effort_status: "{status}"\nems__Effort_plannedStartTimestamp: "2026-12-27T12:00:00"\n---'+tail)
 u=lambda i:f'4592d000-0000-4000-8000-{i:012x}'
 tbox=vault/"perf-tbox";tbox.mkdir()
 def put(i,fm):
  (tbox/(u(i)+".md")).write_text("---\n"+f'exo__Asset_uid: "{u(i)}"\n'+"".join(k+": "+json.dumps(v,ensure_ascii=False)+"\n" for k,v in fm.items())+"---\n")
 def cls(i,label,parent=None):
  d={"exo__Asset_label":label,"aliases":[label],"exo__Instance_class":["[[exo__Class]]"]}
  if parent:d["exo__Class_superClass"]=f"[[{u(parent)}]]"
  put(i,d)
 def prop(i,label,parent=None):
  d={"exo__Asset_label":label,"aliases":[label],"exo__Instance_class":["[[exo__ObjectProperty]]"]}
  if parent:d["exo__Property_superProperty"]=f"[[{u(parent)}]]"
  put(i,d)
 cls(1,"perf__Thing");cls(2,"perf__Device",1);cls(3,"perf__Gadget",2)
 prop(4,"perf__rootRel");prop(5,"perf__childRel",4);prop(6,"perf__deepRel",5)
 put(10,{"exo__Asset_label":"Synthetic gadget one","exo__Instance_class":[f"[[{u(3)}]]"],"perf__childRel":f"[[{u(11)}]]"})
 put(11,{"exo__Asset_label":"Synthetic gadget two","exo__Instance_class":["[[perf__Gadget]]"],"perf__rootRel":f"[[{u(10)}]]"})
 put(12,{"exo__Asset_label":"Synthetic gadget three","exo__Instance_class":["[[exo__Asset]]"],"perf__deepRel":f"[[{u(11)}]]"})
 return [
  {"name":"uid-label","sparql":f'SELECT ?l WHERE {{ ?s exo:Asset_uid "{fixture.uid(0)}"; exo:Asset_label ?l }}'},
  {"name":"status-label","sparql":'SELECT ?l WHERE { ?s ems:Effort_status "Backlog"; exo:Asset_label ?l }'},
  {"name":"class-bridge","sparql":PFX+"SELECT ?s WHERE { ?s exo:Instance_class perf:Gadget }"},
  {"name":"sub-property","sparql":PFX+"SELECT ?s ?o WHERE { ?s perf:rootRel ?o }"},
  {"name":"variable-predicate","sparql":"SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }"},
  {"name":"optional","sparql":PFX+'SELECT ?l ?v WHERE { ?s exo:Asset_uid "'+fixture.uid(0)+'"; exo:Asset_label ?l OPTIONAL { ?s synthetic:status ?v } }'},
  {"name":"union","sparql":PFX+'SELECT ?l WHERE { { ?s exo:Asset_uid "'+fixture.uid(0)+'"; exo:Asset_label ?l } UNION { ?s exo:Asset_uid "'+fixture.uid(1)+'"; exo:Asset_label ?l } }'},
  {"name":"bound-path","sparql":PFX+"SELECT ?x WHERE { perf:Gadget exo:Class_superClass* ?x }"},
  {"name":"filter","sparql":'SELECT ?s WHERE { ?s exo:Asset_label ?l FILTER(STR(?l) = "synthetic asset 0") }'},
  {"name":"slice","sparql":"SELECT ?l WHERE { ?s exo:Asset_label ?l } LIMIT 1"},
  {"name":"empty","sparql":'SELECT ?s WHERE { ?s exo:Asset_label "synthetic absent" }'},
 ]

def child(argv):
 pin=os.environ.get("DEMAND_BENCH_CPU")
 if pin is not None:
  os.sched_setaffinity(0,{int(pin)})
 start=time.monotonic()
 p=subprocess.run(argv,capture_output=True,text=True,timeout=85)
 usage=resource.getrusage(resource.RUSAGE_CHILDREN)
 print(json.dumps({"rc":p.returncode,"rssKiB":usage.ru_maxrss,
  "cpuMs":round((usage.ru_utime+usage.ru_stime)*1000,2),
  "wallMs":round((time.monotonic()-start)*1000,2),"stdout":p.stdout,"stderr":p.stderr}))
def run(bundle,root,vault,args):
 env={"PATH":os.environ["PATH"],"HOME":str(root/"home"),"XDG_CACHE_HOME":str(root/"home"/"cache")}
 if "DEMAND_BENCH_CPU" in os.environ:env["DEMAND_BENCH_CPU"]=os.environ["DEMAND_BENCH_CPU"]
 p=subprocess.run([sys.executable,__file__,"--child","node","--max-old-space-size=384","--max-semi-space-size=16",
                   str(bundle),*args,"--vault",str(vault)],env=env,capture_output=True,text=True,timeout=90)
 if p.returncode: raise RuntimeError(p.stderr[-1000:])
 r=json.loads(p.stdout)
 if r["rc"]: raise RuntimeError(f"rc={r['rc']} {r['stderr'][-1000:]}")
 doc=json.loads(r["stdout"])
 assert doc["success"],doc
 return {"rssKiB":r["rssKiB"],"wallMs":r["wallMs"],"cpuMs":r["cpuMs"],"answer":doc}
def stable(x):
 d=x["answer"].copy(); d["meta"]={k:v for k,v in d.get("meta",{}).items() if not k.endswith("Ms")}
 return d
def main():
 a=argparse.ArgumentParser();a.add_argument("--baseline",type=pathlib.Path,required=True);a.add_argument("--candidate",type=pathlib.Path,required=True)
 a.add_argument("--notes",type=int,choices=[300,2000,4000,8000],required=True);a.add_argument("--reps",type=int,choices=[1,3,9],default=3);a.add_argument("--fallback",action="store_true");a.add_argument("--aa-control",action="store_true",help="both arms use ordinary loader, same executable required; diagnostic only");a.add_argument("--cpu-pin",type=int,help="pin both arms to one permitted Linux CPU for controlled diagnostic");a.add_argument("--scenario",help="run one named scenario as an explicitly reported diagnostic")
 a=a.parse_args();baseline=a.baseline.resolve();candidate=a.candidate.resolve()
 if a.aa_control and baseline!=candidate:raise ValueError("A/A requires exactly the same executable")
 if a.cpu_pin is not None:
  if a.cpu_pin not in os.sched_getaffinity(0):raise ValueError("CPU pin not permitted")
  os.environ["DEMAND_BENCH_CPU"]=str(a.cpu_pin)
 with tempfile.TemporaryDirectory(prefix="exo-demand-read-bench-") as temp:
  root=pathlib.Path(temp);vault=root/"vault";vault.mkdir();(root/"home").mkdir()
  entries=build(vault,a.notes)
  entries=[x for x in entries if x["name"] in {"uid-label","status-label","class-bridge","sub-property"}]
  entries.append({"name":"ask-false","sparql":'ASK { ?s exo:Asset_label "synthetic absent" }'})
  if a.notes==300:entries=[entries[0]]
  if a.fallback and a.notes>=2000:
   q=entries[0]["sparql"]
   entries=[
    {"name":"unsupported-order","sparql":q+" ORDER BY ?l"},
    {"name":"dense","sparql":PFX+'ASK { ?s exo:Asset_uid "synthetic absent"; exo:Asset_label ?a; exo:Asset_description ?b; exo:Asset_createdAt ?c; ems:Task_name ?d; ems:Task_count ?e; synthetic:status ?f; synthetic:group ?g; synthetic:link ?h; ems:Effort_status ?i; ems:Effort_plannedStartTimestamp ?j }'},
    {"name":"stale","sparql":q},
    {"name":"invalid-format","sparql":q},
    {"name":"missing","sparql":q},
   ]
  if a.scenario:
   entries=[e for e in entries if e["name"]==a.scenario]
   if not entries:raise ValueError("unknown scenario: "+a.scenario)
  indexed=run(baseline,root,vault,["index","--force","--output","json"])
  cache=vault/".exocortex/cache/triples.json";blob=cache.read_bytes()
  raw=indexed["answer"]["data"]["cache"]["tripleCount"]
  print(json.dumps({"notes":a.notes,"rawTriples":raw,"cacheBytes":len(blob),"cpuPin":a.cpu_pin,"scenario":a.scenario}),flush=True)
  failures=[]
  target=vault/"synthetic"/(fixture.uid(0)+".md")
  orig=target.read_bytes()
  original_stamp=target.stat()
  for entry in entries:
   results=[]
   if entry["name"]=="stale":
    target.write_bytes(orig.replace(b"synthetic asset 0",b"synthetic changed 0"))
   else:
    if target.read_bytes()!=orig:
     target.write_bytes(orig)
     os.utime(target,ns=(original_stamp.st_atime_ns,original_stamp.st_mtime_ns))
   altered=json.loads(blob)
   if entry["name"]=="invalid-format":altered["metadata"]["formatVersion"]=-1
   def reset():
    if entry["name"]=="missing":
     cache.unlink(missing_ok=True)
    elif entry["name"]=="invalid-format":
     cache.write_text(json.dumps(altered))
    else:cache.write_bytes(blob)
   def stable_cache():
    data=json.loads(cache.read_bytes());data["metadata"].pop("timestamp",None);return data
   for i in range(a.reps):
    ab=[(baseline,False),(candidate,True)]
    if i%2:ab.reverse()
    out={}; cache_after={}
    for bundle,candidateFlag in ab:
     if a.fallback:reset()
     args=["query",entry["sparql"],"--read-only","--use-cache","--output","json"]
     if candidateFlag and not a.aa_control:args.append("--demand-read")
     out[candidateFlag]=run(bundle,root,vault,args)
     if entry["name"] in {"stale","invalid-format","missing"}:
      cache_after[candidateFlag]=stable_cache()
     else:assert cache.read_bytes()==blob, "fresh cache modified"
    if cache_after:assert cache_after[False]==cache_after[True], "fallback cache parity failure"
    assert stable(out[False])==stable(out[True]), "exact answer mismatch"
    x,y=out[False],out[True]
    row={"name":entry["name"],"rep":i,"baseRSSKiB":x["rssKiB"],"cutRSSKiB":y["rssKiB"],"baseMs":x["wallMs"],"cutMs":y["wallMs"],"baseCpuMs":x["cpuMs"],"cutCpuMs":y["cpuMs"],"exact":True}
    print(json.dumps(row),flush=True);results.append(row)
   med={k:statistics.median(r[k] for r in results) for k in ("baseRSSKiB","cutRSSKiB","baseMs","cutMs","baseCpuMs","cutCpuMs")}
   good=(med["cutRSSKiB"]<=med["baseRSSKiB"]*(0.85 if raw>=32000 and not a.fallback and not a.aa_control else 1.10) and med["cutMs"]<=med["baseMs"]*1.10)
   print(json.dumps({"name":entry["name"],"median":med,"gatePassed":good}),flush=True)
   if not good:failures.append(entry["name"])
  print(json.dumps({"failedGates":failures,"aaControl":a.aa_control}),flush=True)
  if failures:raise SystemExit(1)
if __name__=="__main__":
 if len(sys.argv)>1 and sys.argv[1]=="--child":child(sys.argv[2:])
 else:main()
