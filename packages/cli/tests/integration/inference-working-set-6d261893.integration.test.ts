/** Real CLI command/serialized cache boundary; req 6d261893, synthetic fixture only. */
import { describe, it, expect, jest } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import {
  Triple, IRI, InMemoryTripleStore, RDFSInferenceEngine,
  NonInheritablePropertyRegistry, PropertyCardinalityRegistry, PrototypeChainMaterializer,
} from "@kitelev/exocortex-core";
import { CacheManager, type CacheFileEntry } from "../../src/cache/CacheManager.js";
import { serializeNode, deserializeNode, type SerializedTriple } from "../../src/cache/tripleSerialization.js";
import { tripleKey } from "../../src/cache/materializeInferred.js";
import { sparqlIndexCommand } from "../../src/commands/sparql-index.js";
import { sparqlQueryCommand } from "../../src/commands/sparql-query.js";
import { applyCommand } from "../../src/commands/apply.js";
import { buildVault, REL, STATUS_BACKLOG, FROZEN } from "./fixtures/use-cache-4264-vault.js";

type Cache = { metadata: { inferredCount: number; inferenceEnabled: boolean }; files: CacheFileEntry[]; inferred: SerializedTriple[] };
const readCache = (root: string): Cache => JSON.parse(fs.readFileSync(path.join(root, REL.cache), "utf8"));
async function fullOracle(cache: Cache) {
  const explicit = cache.files.flatMap(f => f.triples.map(r =>
    new Triple(deserializeNode(r.subject) as IRI, deserializeNode(r.predicate) as IRI, deserializeNode(r.object))));
  const store = new InMemoryTripleStore(); await store.addAll(explicit);
  let count = await new RDFSInferenceEngine().materialize(store);
  const n = new NonInheritablePropertyRegistry(); await n.initialize(store);
  const c = new PropertyCardinalityRegistry(); await c.initialize(store);
  count += await new PrototypeChainMaterializer(n,c).materialize(store);
  const keys = new Set(explicit.map(tripleKey));
  const inferred = count <= 0 ? [] : (await store.match()).filter(t=>!keys.has(tripleKey(t))).map(t=>({subject:serializeNode(t.subject),predicate:serializeNode(t.predicate),object:serializeNode(t.object)}));
  expect(cache.metadata.inferenceEnabled).toBe(true);
  expect(cache.inferred).toEqual(inferred);
  expect(cache.metadata.inferredCount).toBe(inferred.length);
  expect(inferred.length).toBeGreaterThan(0);
  return inferred;
}

async function run(command: () => Promise<unknown>) {
  const codes: number[] = []; const output: string[] = [];
  const exit = jest.spyOn(process,"exit").mockImplementation(((n?:number)=>{codes.push(n??0)}) as never);
  const log = jest.spyOn(console,"log").mockImplementation((...args:unknown[]) => {output.push(args.map(String).join(" "))});
  const err = jest.spyOn(console,"error").mockImplementation(()=>{});
  const stdout = jest.spyOn(process.stdout,"write").mockImplementation(((x:string|Uint8Array)=>{output.push(x.toString());return true}) as never);
  const stderr = jest.spyOn(process.stderr,"write").mockImplementation((()=>true) as never);
  try { await command(); expect(codes.filter(x=>x!==0)).toEqual([]);return output.join("\n"); }
  finally { exit.mockRestore();log.mockRestore();err.mockRestore();stdout.mockRestore();stderr.mockRestore(); }
}
function edit(root:string,rel:string,old:string,replacement:string) {
  const f=path.join(root,rel);const src=fs.readFileSync(f,"utf8");expect(src).toContain(old);
  fs.writeFileSync(f,src.replace(old,replacement));const stamp=fs.statSync(f);fs.utimesSync(f,stamp.atime,new Date(stamp.mtimeMs+1000));
}

describe("inference working-set actual command boundary",()=>{
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I03 index, stale ordinary and inherited prototype, fresh query, dry-run and write-through preserve full persisted inference oracle",async()=>{
    const root=buildVault();
    try {
      const filler=path.join(root,"filler");fs.mkdirSync(filler);
      for(let i=0;i<160;i++){const uid=`4592cafe-0000-4000-8000-${i.toString(16).padStart(12,"0")}`;fs.writeFileSync(path.join(filler,`${uid}.md`),`---\nexo__Asset_uid: ${uid}\nexo__Asset_label: "unrelated synthetic ${i}"\ntest__Unrelated: "other ${i}"\n---\n`)}
      const index=await run(()=>sparqlIndexCommand().parseAsync(["node","index","--vault",root,"--force","--output","json"]));
      expect(JSON.parse(index).success).toBe(true);
      const first=await fullOracle(readCache(root));
      expect(first.some(x=>x.predicate.value.includes("Owner")&&x.object.value==="Alice")).toBe(true);
      const query="SELECT ?o WHERE { ?s <https://exocortex.my/ontology/test#Owner> ?o }";
      const queryRun=()=>run(()=>sparqlQueryCommand().parseAsync(["node","query",query,"--vault",root,"--read-only","--use-cache","--output","json"]));
      const fresh=await queryRun();expect(JSON.parse(fresh).success).toBe(true);expect(fresh).toContain("Alice");
      const hit=await new CacheManager(root).loadOrBuild();expect(hit.mode).toBe("hit");
      edit(root,REL.otherTask,"Other task","Other task changed");
      const ordinary=await new CacheManager(root).loadOrBuild();expect(ordinary.mode).toBe("delta");expect(await fullOracle(readCache(root))).toEqual(first);
      edit(root,REL.proto,"Alice","Barbara");const after=await queryRun();expect(JSON.parse(after).success).toBe(true);expect(after).toContain("Barbara");expect(after).not.toContain("Alice");
      const changed=await fullOracle(readCache(root));expect(changed.some(x=>x.predicate.value.includes("Owner")&&x.object.value==="Barbara")).toBe(true);
      const target=path.join(root,REL.protoInstance);const before=fs.readFileSync(target,"utf8");const cacheBefore=fs.readFileSync(path.join(root,REL.cache),"utf8");
      await run(()=>applyCommand().parseAsync(["node","apply","move-to-backlog-4264",REL.protoInstance,"--vault",root,"--dry-run","--use-cache"]));
      expect(fs.readFileSync(target,"utf8")).toBe(before);expect(fs.readFileSync(path.join(root,REL.cache),"utf8")).toBe(cacheBefore);
      await run(()=>applyCommand().parseAsync(["node","apply","move-to-backlog-4264",REL.protoInstance,"--vault",root,"--json","--use-cache","--write-through","--frozen-clock",FROZEN]));
      expect(fs.readFileSync(target,"utf8")).toContain(STATUS_BACKLOG);
      await fullOracle(readCache(root));expect((await new CacheManager(root).loadOrBuild()).mode).toBe("hit");
    } finally {fs.rmSync(root,{recursive:true,force:true})}
  },30000);
});
