/** #4592 phase 3 – independent full inference oracle, exact ordered legacy cache identity.
 * Requirement: 6d261893-b778-4c51-ab20-d57d45d38447. No external data.
 * Revert-verified: baseline full-store allocation fails five axes; the
 * ten targeted mutations in materialize-inference-6d261893.spec.json all
 * fail their stated behavioral/working-set axis, restored tests GREEN
 * (2026-12-27, isolated synthetic fixture, base 4c933395). */
import { describe, expect, it, jest } from "@jest/globals";
import {
  IRI, BlankNode, Literal, Triple, QuotedTriple, InMemoryTripleStore, RDFSInferenceEngine,
  NonInheritablePropertyRegistry, PropertyCardinalityRegistry, PrototypeChainMaterializer,
} from "@kitelev/exocortex-core";
import { materializeInferredTriples, tripleKey } from "../../../src/cache/materializeInferred.js";

const E = "https://exocortex.my/ontology/exo#";
const u = (x: string) => new IRI(`urn:4592:${x}`);
const p = (x: string) => new IRI(`${E}${x}`);
const t = (s: string, predicate: IRI, o: IRI | Literal | BlankNode) => new Triple(u(s), predicate, o);
const unrelated = (n = 300) => Array.from({ length: n }, (_, i) => t(`unrelated${i}`, p("Unrelated_value"), new Literal(`value${i}`)));
const fixture = () => [
  t("a", p("Class_superClass"), u("b")), t("a", p("Class_superClass"), u("d")),
  t("b", p("Class_superClass"), u("c")), t("d", p("Class_superClass"), u("c")),
  t("c", p("Class_superClass"), u("a")), t("x", p("Instance_class"), u("a")),
  t("x", p("Asset_prototype"), u("y")), t("y", p("Asset_prototype"), u("z")),
  t("z", p("Asset_prototype"), u("y")), t("y", p("Asset_description"), new Literal("near")),
  t("z", p("Asset_description"), new Literal("far")), t("x", p("Asset_tag"), new Literal("own")),
  t("y", p("Asset_tag"), new Literal("inherited")), t("z", p("Asset_tag"), new Literal("inherited")),
  t("z", p("Asset_tag"), new Literal("far")), t("y", p("Asset_label"), new Literal("prototype")),
  t("y", p("Asset_secret"), new Literal("hidden")),
  t("nonInherit", p("Asset_label"), new Literal("exo__NonInheritableProperty")),
  t("secretProperty", p("Instance_class"), u("nonInherit")),
  t("secretProperty", p("Asset_label"), new Literal("exo__Asset_secret")),
  t("multi", p("Asset_label"), new Literal("exo__PropertyCardinalityMultiple")),
  t("tagProperty", p("Property_cardinality"), u("multi")),
  t("tagProperty", p("Asset_label"), new Literal("exo__Asset_tag")),
  t("unused", p("Asset_prototype"), u("unused")),
];
/** Keep original full implementation as independent test oracle. */
async function fullOracle(explicit: Triple[]) {
  const store = new InMemoryTripleStore(); await store.addAll(explicit);
  const rdfs = new RDFSInferenceEngine(); let inferredCount = await rdfs.materialize(store);
  const n = new NonInheritablePropertyRegistry(); await n.initialize(store);
  const c = new PropertyCardinalityRegistry(); await c.initialize(store);
  inferredCount += await new PrototypeChainMaterializer(n, c).materialize(store);
  if (inferredCount <= 0) return { inferred: [], inferredCount: 0 };
  const keys = new Set(explicit.map(tripleKey));
  return { inferred: (await store.match()).filter(triple => !keys.has(tripleKey(triple))), inferredCount };
}
const normalized = (r: Awaited<ReturnType<typeof fullOracle>>) => ({ inferredCount: r.inferredCount, keys: r.inferred.map(tripleKey) });
async function assertOracle(explicit: Triple[], expectedInputSize: number) {
  const expected = await fullOracle(explicit);
  const spy = jest.spyOn(InMemoryTripleStore.prototype, "addAll");
  try {
    const actual = await materializeInferredTriples(explicit);
    expect(normalized(actual)).toEqual(normalized(expected));
    expect(spy.mock.calls[0]?.[0]).toHaveLength(expectedInputSize);
    return actual;
  } finally { spy.mockRestore(); }
}

describe("bounded inference working set", () => {
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I01 exact sparse dependency projection with real RDFS/prototype/registry values", async () => {
    const core = fixture(); const explicit = [...core, ...unrelated()];
    const result = await assertOracle(explicit, core.length);
    expect(result.inferredCount).toBeGreaterThan(0);
    expect(result.inferred.some(x => x.predicate.equals(p("Asset_description")) && x.subject instanceof IRI && x.subject.equals(u("x")) && x.object instanceof Literal && x.object.value === "near")).toBe(true);
    expect(result.inferred.some(x => x.predicate.equals(p("Asset_secret")))).toBe(false);
    expect(result.inferred.some(x => x.predicate.equals(p("Asset_tag")) && x.subject instanceof IRI && x.subject.equals(u("x")) && x.object instanceof Literal && x.object.value === "far")).toBe(true);
  });
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I03 exact order including alternate fuzzy discovery and last-edge-wins duplicate", async () => {
    const core = fixture();
    const extra = [t("x", p("Asset_prototype"), u("z")), t("x", p("Asset_tag"), new Literal("own")), t("y", p("Asset_tag"), new Literal("inherited"))];
    const alias = [t("x", p("First_Asset_prototype_alias"), u("alt")), t("alt", p("Asset_description"), new Literal("alternate")), t("x", p("First_Instance_class_alias"), u("a"))];
    for (const chosen of [[...core,...extra],[...alias,...core],[...core,...alias]]) {
      await assertOracle([...chosen,...unrelated()], chosen.length);
    }
  });
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I01 ambiguous family introduced by RDFS preserves newly selected prototype endpoint", async () => {
    const core = [t("a",p("Class_superClass"),u("b")),t("x",p("Instance_class_Asset_prototype"),u("a")),t("b",p("Asset_description"),new Literal("fromB"))];
    const explicit = [...core,...unrelated()]; const r = await assertOracle(explicit, explicit.length);
    expect(r.inferred.some(x=>x.subject instanceof IRI && x.subject.equals(u("x")) && x.predicate.equals(p("Asset_description")) && x.object instanceof Literal && x.object.value === "fromB")).toBe(true);
  });
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I01 malformed runtime subject, delimiter hazards and dense input keep full pipeline", async () => {
    const core = fixture();
    for (const extra of [new Triple(new Literal("unsafe|subject") as unknown as IRI,p("Unrelated_value"),new Literal("value")),new Triple(new BlankNode("s|i:urn:4592:p|l:x"),p("Unrelated_value"),new Literal("y")),new Triple(new QuotedTriple(u("s"),p("Unrelated_value"),u("o")),p("Asset_tag"),new Literal("rdf-star"))]) {
      const explicit=[...core,extra,...unrelated()];await assertOracle(explicit,explicit.length);
    }
    await assertOracle(core, core.length);
    const denseBoundary = Array.from({length:3},(_,i)=>t(`b${i}`,p("Asset_label"),new Literal(`b${i}`)));
    await assertOracle([...denseBoundary,...unrelated(1)],3);
    const above = [...denseBoundary,t("b3",p("Asset_label"),new Literal("b3")),...unrelated(1)];
    await assertOracle(above, above.length);
  });
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I02 legacy serialized key collision filters generated candidate, not materialization count", async () => {
    const core=[t("x",p("Asset_prototype"),u("y")),t("x",p("Asset_tag"),new Literal("x",undefined,"y||z")),t("y",p("Asset_tag"),new Literal("x||y",undefined,"z")),t("multi",p("Asset_label"),new Literal("exo__PropertyCardinalityMultiple")),t("tagProperty",p("Property_cardinality"),u("multi")),t("tagProperty",p("Asset_label"),new Literal("exo__Asset_tag"))];
    const result=await assertOracle([...core,...unrelated()],core.length);
    expect(result.inferredCount).toBe(1);expect(result.inferred).toHaveLength(0);
  });
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I02 sparse extraction includes exactly 25 percent inferred count and dense output falls back", async () => {
    const core = [t("x",p("Instance_class"),u("a")),t("a",p("Class_superClass"),u("b")),t("b",p("Class_superClass"),u("c")),t("c",p("Class_superClass"),u("d"))];
    const explicitKey=tripleKey(core[0]);
    for (const [filler, sparse] of [[8,true],[7,false]] as const) {
      const explicit=[...core,...unrelated(filler)];const expected=await fullOracle(explicit);expect(expected.inferredCount).toBe(3);
      const spy=jest.spyOn(Set.prototype,"delete");
      try {
        const actual=await materializeInferredTriples(explicit);
        expect(normalized(actual)).toEqual(normalized(expected));
        expect(spy.mock.calls.some(args=>args[0]===explicitKey)).toBe(sparse);
      } finally {spy.mockRestore()}
    }
  });
  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I01 sparse no-inference graph still yields empty ordered layer and exact zero count", async () => {
    const result=await assertOracle(unrelated(300),0);expect(result).toEqual({inferred:[],inferredCount:0});
  });

  it("@req:6d261893-b778-4c51-ab20-d57d45d38447 I03 plain typed directional language and duplicated structural identity keep exact inferred layer", async () => {
    const core=[...fixture(),t("x",p("Asset_tag"),new Literal("typed")),t("x",p("Asset_tag"),new Literal("typed",new IRI("http://www.w3.org/2001/XMLSchema#string"))),t("y",p("Asset_tag"),new Literal("typed")),t("x",p("Asset_tag"),new Literal("direction",undefined,"en","rtl")),t("y",p("Asset_tag"),new Literal("direction",undefined,"en","ltr"))];
    await assertOracle([...core,...unrelated()],core.length);
  });
});
