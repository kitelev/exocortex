/** req 62f84af3: every fixture is disposable synthetic cache; no private vault. */
import { jest, describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from "@jest/globals";
import fs from "fs-extra";
import path from "path";
import os from "os";
import { CacheManager, cacheFileIO } from "../../src/cache/CacheManager.js";
import { loadVaultTriples } from "../../src/cache/loadVaultTriples.js";
import { isDemandReadBGP, demandReadPlanForAst } from "../../src/commands/query-demand-read.js";
import { sparqlQueryCommand } from "../../src/commands/sparql-query.js";
import { ExoQLParser } from "@kitelev/exocortex-core";
import { injectExocortexPrefixes, transformShorthandNotation } from "../../src/utils/QueryPrefixInjector.js";
import { isCanonicalSerializedTriple } from "../../src/cache/tripleSerialization.js";

const REQ = "@req:62f84af3-51b3-4666-a3af-1623ad3ab55a";
const P = "https://exocortex.my/ontology/perf#";
const uid = "62f84af3-0000-4000-8000-000000000001";
const s = "urn:synthetic:subject", p = P + "owner", filler = P + "filler";
const iri = (value: string) => ({ type: "IRI" as const, value });
const lit = (value: string) => ({ type: "Literal" as const, value });
const t = (subject: string, predicate: string, object: string) => ({ subject: iri(subject), predicate: iri(predicate), object: lit(object) });
const query = "PREFIX perf: <" + P + "> SELECT ?o WHERE { <" + s + "> perf:owner ?o }";
const askTrue = "ASK { <" + s + "> <" + p + '> "derived" }';
const askFalse = "ASK { <" + s + "> <" + p + '> "missing" }';
const flags = ["--read-only", "--use-cache", "--output", "json"];
const cutSpy = () => jest.spyOn(CacheManager.prototype as unknown as {
  loadFreshPredicateCut: (...args: unknown[]) => Promise<unknown>;
}, "loadFreshPredicateCut");
const materializeSpy = () => jest.spyOn(CacheManager.prototype as unknown as {
  materializeTriples: (...args: unknown[]) => unknown;
}, "materializeTriples");
const demand = (q: string, ns = () => true) => () => demandReadPlanForAst(parse(q), ns);

let root: string, vault: string, note: string, cache: string, seed: any;
const stable = (doc: any) => {
  const { durationMs, loadDurationMs, execDurationMs, ...meta } = doc.meta ?? {};
  return { ...doc, meta };
};
const count = (data: any) => data.files.reduce((n: number, f: any) => n + f.triples.length, 0) + data.inferred.length;
function write(data: any) {
  data.metadata.tripleCount = count(data);
  data.metadata.inferredCount = data.inferred.length;
  fs.writeJsonSync(cache, data);
}
function fixture(n = 32_000) {
  const d = structuredClone(seed);
  d.files[0].triples = [
    t(s, p, "explicit-a"), t(s, p, "explicit-b"), t(s, p, "explicit-a"),
    ...Array.from({ length: n - 4 }, () => t(s, filler, "unrelated")),
  ];
  d.inferred = [t(s, p, "derived")];
  write(d);
  return d;
}
function parse(q: string) {
  return new ExoQLParser().parse(injectExocortexPrefixes(transformShorthandNotation(q)));
}
async function cli(q: string, extra: string[] = [], mode = flags) {
  const out: string[] = [], err: string[] = [];
  const a = jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
  const b = jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.join(" ")); });
  const c = jest.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error("exit:" + code); }) as never);
  let failure: string | null = null;
  try { await sparqlQueryCommand().parseAsync(["node", "query", q, ...mode, ...extra, "--vault", vault]); }
  catch (error) { failure = (error as Error).message; }
  finally { a.mockRestore(); b.mockRestore(); c.mockRestore(); }
  return { doc: JSON.parse(out.join("\n")), err, failure };
}
describe("fresh demand read", () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "exo-demand-read-"));
    vault = path.join(root, "vault");
    fs.ensureDirSync(vault);
    note = path.join(vault, uid + ".md");
    fs.writeFileSync(note, "---\nexo__Asset_uid: " + uid + '\nexo__Instance_class: "[[ems__Task]]"\nexo__Asset_label: "Synthetic"\n---\n');
    const m = new CacheManager(vault);
    await m.loadOrBuild();
    cache = m.getCachePath();
    seed = fs.readJsonSync(cache);
  });
  beforeEach(() => fixture());
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(() => fs.removeSync(root));

  it("D1 " + REQ + " canonical actual command parses once, default is full, opt-in cut exact incl inferred and ordered binding", async () => {
    const load = jest.spyOn(CacheManager.prototype, "loadOrBuild");
    const cut = cutSpy();
    const parser = jest.spyOn(ExoQLParser.prototype, "parse");
    const full = materializeSpy();
    const bytes = fs.readFileSync(cache);
    const baseline = await cli(query);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cut).not.toHaveBeenCalled();
    expect(full).toHaveBeenCalledTimes(1);
    parser.mockClear(); load.mockClear(); full.mockClear();
    const actual = await cli(query, ["--demand-read"]);
    expect(cut).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(full).not.toHaveBeenCalled();
    expect(parser).toHaveBeenCalledTimes(1);
    expect(stable(actual.doc)).toEqual(stable(baseline.doc));
    expect(actual.failure).toBeNull();
    expect(actual.doc.data.count).toBe(3);
    expect(actual.doc.data.bindings.map((b: Record<string, string>) => b.o)).toEqual(['"explicit-a"', '"explicit-b"', '"derived"']);
    expect(actual.doc.meta.triplesScanned).toBe(32_000);
    expect(fs.readFileSync(cache)).toEqual(bytes);
  });

  it("D2 " + REQ + " true and false ASK use real narrow graph", async () => {
    for (const [q, expected] of [[askTrue, true], [askFalse, false]] as const) {
      const a = await cli(q);
      const b = await cli(q, ["--demand-read"]);
      expect(b.doc.data.result).toBe(expected);
      expect(stable(b.doc)).toEqual(stable(a.doc));
    }
  });

  // Keep each ordinary/opt-in pair in one test and give it the same fresh
  // fixture via beforeEach. D3 previously budgeted fifteen real CLI calls
  // collectively against one Jest timeout, making coverage CI load a
  // timing-dependent failure even when every case behaved correctly.
  it("D3 " + REQ + " invalid mode fails before loading", async () => {
    const load = jest.spyOn(CacheManager.prototype, "loadOrBuild");
    const cut = cutSpy();
    const invalid = await cli(query, ["--demand-read"], ["--read-only", "--output", "json"]);
    expect(invalid.doc.success).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(cut).not.toHaveBeenCalled();
  });

  it.each([
    ["limit", query + " LIMIT 1", true],
    ["variable predicate", "SELECT ?p WHERE { <" + s + "> ?p ?o }", true],
    ["SERVICE", "SELECT ?s WHERE { SERVICE <http://127.0.0.1:9/sparql> { ?s ?p ?o } }", false],
    ["FROM", "SELECT ?s FROM <urn:synthetic:g> WHERE { ?s ?p ?o }", false],
    ["INSERT", "INSERT DATA { <urn:synthetic:s> <urn:synthetic:p> <urn:synthetic:o> }", false],
  ] as const)("D3 " + REQ + " unsupported/refused %s retains ordinary behavior", async (_name, q, mustLoad) => {
    const load = jest.spyOn(CacheManager.prototype, "loadOrBuild");
    const cut = cutSpy();
    const a = await cli(q);
    const b = await cli(q, ["--demand-read"]);
    expect(stable(b.doc)).toEqual(stable(a.doc));
    expect(b.failure).toEqual(a.failure);
    expect(cut).not.toHaveBeenCalled();
    if (mustLoad) expect(load).toHaveBeenCalled();
  });

  it.each([
    ["max rows", ["--max-rows", "1"]],
    ["stats", ["--stats"]],
  ])("D3 " + REQ + " fallback flag %s retains ordinary behavior", async (_name, extra) => {
    const load = jest.spyOn(CacheManager.prototype, "loadOrBuild");
    const cut = cutSpy();
    const a = await cli(query, extra);
    const b = await cli(query, [...extra, "--demand-read"]);
    expect(stable(b.doc)).toEqual(stable(a.doc));
    expect(b.failure).toEqual(a.failure);
    expect(cut).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalled();
  });

  it("D4 " + REQ + " strict grammar rejects unsupported and unknown AST fields", () => {
    expect(isDemandReadBGP(parse(query))).toBe(true);
    expect(isDemandReadBGP(parse(askTrue))).toBe(true);
    for (const q of [
      "SELECT ?p WHERE { ?s ?p ?o }", query + " LIMIT 1", query + " ORDER BY ?o",
      "SELECT ?s WHERE { ?s <" + p + ">+ ?o }",
      "SELECT ?s WHERE { ?s <" + p + "> ?o OPTIONAL { ?s <" + filler + "> ?x } }",
      "SELECT ?s WHERE { { ?s <" + p + "> ?o } UNION { ?s <" + filler + "> ?o } }",
      "SELECT ?s WHERE { ?s <" + p + '> ?o FILTER(?o = "x") }',
      "SELECT (COUNT(*) AS ?n) WHERE { ?s <" + p + "> ?o }",
    ]) expect(isDemandReadBGP(parse(q))).toBe(false);
    expect(isDemandReadBGP({ ...parse(query), unknownFeature: true })).toBe(false);
    const unknownTerm = parse(query) as any;
    unknownTerm.where[0].triples[0].predicate.unknownFeature = true;
    expect(isDemandReadBGP(unknownTerm)).toBe(false);
    const pipeTerm = parse(query) as any;
    pipeTerm.where[0].triples[0].predicate.value = "urn:test:p|q";
    expect(isDemandReadBGP(pipeTerm)).toBe(false);
  });

  it("D5 " + REQ + " cost gate uses raw record count not predicates; inclusive half and 32000 boundaries", async () => {
    const manager = () => new CacheManager(vault);
    fixture(31_999);
    expect((await manager().loadOrBuild(demand(query))).totalScanned).toBeUndefined();
    const d = fixture();
    d.files[0].triples = [...Array.from({ length: 15_999 }, () => t(s, p, "explicit")),
      ...Array.from({ length: 16_000 }, () => t(s, filler, "unrelated"))];
    write(d);
    expect((await manager().loadOrBuild(demand(query))).triples.length).toBe(16_000);
    d.files[0].triples[16_000] = t(s, p, "extra");
    write(d);
    expect((await manager().loadOrBuild(demand(query))).totalScanned).toBeUndefined();
    const child = P + "child";
    const c = fixture();
    c.files[0].triples = [t(s,p,"explicit"),
      { subject: iri(child), predicate: iri("https://exocortex.my/ontology/exo#Property_superProperty"), object: iri(p) },
      ...Array.from({length: 16_001}, () => t(s,child,"derived-child")),
      ...Array.from({length: 15_996}, () => t(s,filler,"unrelated"))];
    write(c);
    expect((await manager().loadOrBuild(demand(query))).totalScanned).toBeUndefined();
  });

  it("D6 " + REQ + " same manager fallback reads one unchanged cache, including invalid format", async () => {
    const d = fixture();
    const read = jest.spyOn(cacheFileIO, "read");
    const m = new CacheManager(vault);
    const full = await loadVaultTriples(vault, { useCache: true, cacheManager: m,
      prepareDemandRead: demand("SELECT ?o WHERE { <" + s + "> <" + filler + "> ?o }") });
    expect(full.totalScanned).toBeUndefined();
    expect(full.cacheManager).toBe(m);
    expect(read).toHaveBeenCalledTimes(1);
    d.metadata.formatVersion = -1; write(d); read.mockClear();
    const invalid = new CacheManager(vault);
    const prepare = jest.fn(demand(query));
    expect((await loadVaultTriples(vault, { useCache: true, cacheManager: invalid, prepareDemandRead: prepare })).mode).toBe("rebuild");
    expect(prepare).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    fs.removeSync(cache); read.mockClear(); prepare.mockClear();
    const missing = await loadVaultTriples(vault, { useCache: true, prepareDemandRead: prepare });
    expect(missing.mode).toBe("rebuild");
    expect(prepare).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("D7 " + REQ + " malformed unrelated term cannot be hidden by a cut", async () => {
    const d = fixture();
    const bad = { ...t(s, filler, "bad"), object: iri("invalid IRI") };
    expect(isCanonicalSerializedTriple(bad)).toBe(false);
    d.files[0].triples[10] = bad; write(d);
    const bytes = fs.readFileSync(cache);
    const a = await cli(query);
    const b = await cli(query, ["--demand-read"]);
    expect(a.doc.success).toBe(false);
    expect(stable(b.doc)).toEqual(stable(a.doc));
    expect(b.failure).toEqual(a.failure);
    expect(fs.readFileSync(cache)).toEqual(bytes);
  });

  it("D8 " + REQ + " snapshot replacement, source modification and namespace drift discard cut", async () => {
    const plan = () => ({ mode: "prune" as const, predicates: new Set([p]), sources: new Map() });
    const prepare = (analyze = plan, namespaceStillCurrent = () => true) =>
      () => ({ directPredicates: new Set([p]), analyze, namespaceStillCurrent });
    const a = new CacheManager(vault);
    const result = await a.loadOrBuild(prepare(() => {
      const changed = fs.readJsonSync(cache);
      changed.inferred.push(t(s, p, "new")); write(changed);
      return plan();
    }));
    expect(result.totalScanned).toBeUndefined();
    expect(result.triples.length).toBe(32_001);
    fixture();
    const b = new CacheManager(vault);
    const old = fs.readFileSync(note), st = fs.statSync(note);
    try {
      expect((await b.loadOrBuild(prepare(() => {
        fs.appendFileSync(note, "\nchanged\n"); return plan();
      }))).totalScanned).toBeUndefined();
    } finally { fs.writeFileSync(note, old); fs.utimesSync(note, st.atime, st.mtime); }
    seed.files[0].mtimeMs = fs.statSync(note).mtimeMs;
    seed.files[0].size = fs.statSync(note).size;
    fixture();
    expect((await new CacheManager(vault).loadOrBuild(prepare(plan, () => false))).totalScanned).toBeUndefined();
    expect((await new CacheManager(vault).loadOrBuild(prepare(plan, () => { throw new Error("namespace scan failed"); }))).totalScanned).toBeUndefined();
  });

  it("D9 " + REQ + " full declaration skeleton keeps transitive subproperties and class file/symbolic bridge", async () => {
    const d = fixture();
    const exo = "https://exocortex.my/ontology/exo#";
    const rel = (subj: string, pred: string, obj: string) =>
      ({ subject: iri(subj), predicate: iri(pred), object: iri(obj) });
    const fileClass = "obsidian://vault/synthetic/gadget.md";
    const edges = [
      rel(P + "child", exo + "Property_superProperty", P + "parent"),
      rel(P + "deep", exo + "Property_superProperty", P + "child"),
      t(s, P + "deep", "deep-value"),
      t(fileClass, "http://www.w3.org/2000/01/rdf-schema#label", "perf__Gadget"),
      rel(s, exo + "Instance_class", fileClass),
    ];
    d.files[0].triples.splice(10, edges.length, ...edges);
    write(d);
    const qs = [
      ["SELECT ?o WHERE { <" + s + "> <" + P + "parent> ?o }", '"deep-value"'],
      ["SELECT ?s WHERE { ?s <" + exo + "Instance_class> <" + P + "Gadget> }", s],
    ];
    const cut = cutSpy();
    const full = materializeSpy();
    for (const [q, expected] of qs) {
      const a = await cli(q);
      expect({ query: q, count: a.doc.data.count }).toEqual({ query: q, count: 1 });
      full.mockClear(); cut.mockClear();
      const b = await cli(q, ["--demand-read"]);
      expect(full).not.toHaveBeenCalled();
      expect(cut).toHaveBeenCalledTimes(1);
      expect(stable(b.doc)).toEqual(stable(a.doc));
      expect(Object.values(b.doc.data.bindings[0])).toEqual([expected]);
    }
  });

  it("D10 " + REQ + " initial stale probe reuses same cache read, but ordinary re-walk catches subsequent source change", async () => {
    const before = fs.readFileSync(note), st = fs.statSync(note);
    // Ensure ordinary loader chooses a delta, NOT a full rebuild which
    // would accidentally discover the source even with a broken manifest.
    const previousSeed = seed;
    const support = Array.from({ length: 5 }, (_, i) => path.join(vault, "zz-support-" + i + ".md"));
    for (const f of support) fs.writeFileSync(f, "Synthetic support note");
    await new CacheManager(vault).loadOrBuild();
    seed = fs.readJsonSync(cache);
    fixture();
    const m = new CacheManager(vault);
    const second = path.join(vault, "62f84af3-0000-4000-8000-000000000002.md");
    const originalRead = cacheFileIO.read;
    const read = jest.spyOn(cacheFileIO, "read").mockImplementation(async (...args) => {
      const data = await originalRead(...args);
      // New source during the one cache read, before ordinary manifest walk.
      fs.writeFileSync(second, '---\nexo__Asset_uid: 62f84af3-0000-4000-8000-000000000002\nexo__Instance_class: "[[ems__Task]]"\nexo__Asset_label: "Second source"\n---\n');
      return data;
    });
    const prepare = jest.fn(demand(query));
    try {
      fs.appendFileSync(note, "\nstale change\n");
      const loaded = await loadVaultTriples(vault, { useCache: true, cacheManager: m, prepareDemandRead: prepare });
      expect(prepare).not.toHaveBeenCalled();
      expect(loaded.mode).toBe("delta");
      expect(loaded.cacheManager).toBe(m);
      expect(read).toHaveBeenCalledTimes(1);
      expect(fs.readJsonSync(cache).files.map((f: any) => f.path)).toContain(path.basename(second));
      expect(loaded.triples.some(t => t.object.toString().includes("Second source"))).toBe(true);
    } finally {
      fs.removeSync(second);
      for (const f of support) fs.removeSync(f);
      seed = previousSeed;
      fs.writeFileSync(note, before); fs.utimesSync(note, st.atime, st.mtime);
      seed.files[0].mtimeMs = fs.statSync(note).mtimeMs;
      seed.files[0].size = fs.statSync(note).size;
      fixture();
    }
  });

  it("D11 " + REQ + " cross-predicate store key collision requires ordinary fallback", async () => {
    const d = fixture();
    const x = "urn:test:p", y = "urn:test:q";
    const blank = (value: string) => ({ type: "BlankNode" as const, value });
    // These serialize to the same existing store key; full load retains
    // the first record. A demand cut selecting y alone must not expose t2.
    d.files[0].triples[10] = { subject: blank("s"), predicate: iri(x), object: lit("x|i:" + y + "|l:y") };
    d.files[0].triples[11] = { subject: blank("s|i:" + x + "|l:x"), predicate: iri(y), object: lit("y") };
    write(d);
    const q = "SELECT ?s WHERE { ?s <" + y + "> ?o }";
    const a = await cli(q);
    const full = materializeSpy();
    const b = await cli(q, ["--demand-read"]);
    expect(full).toHaveBeenCalledTimes(1);
    expect(a.doc.data.count).toBe(0);
    expect(stable(b.doc)).toEqual(stable(a.doc));
  });

  it("D12 " + REQ + " direct dense lower bound avoids declaration analysis, small cache avoids preparation", async () => {
    fixture(31_999);
    const prepare = jest.fn(demand(query));
    expect((await new CacheManager(vault).loadOrBuild(prepare)).totalScanned).toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
    fixture();
    const analyze = jest.fn(() => ({mode: "prune" as const,predicates: new Set([filler]),sources: new Map()}));
    const result = await new CacheManager(vault).loadOrBuild(() => ({
      directPredicates: new Set([filler]), analyze, namespaceStillCurrent: () => true,
    }));
    expect(result.totalScanned).toBeUndefined();
    expect(analyze).not.toHaveBeenCalled();
  });
});
