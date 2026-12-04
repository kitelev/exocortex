/**
 * ems__Bug ffa387eb — `create --validate` over vault-exodev ran out of the
 * default 4 GB heap: `runShapesValidation` indexed ALL 1 347 529 vault triples
 * into an `InMemoryTripleStore` (+1.69 GB retained) only so `ShapeLoader`
 * could read the TBox from it, and `validate()` judged all 76 622 subjects to
 * keep the verdict of one.
 *
 * Two core pieces make that scoping exact, and these axes pin both:
 *
 *  - `ShapeLoader.shapeGraphTriples` — the sub-graph `loadFromRDFGraph` reads.
 *    F1 pins that the predicate set covers EVERY `match` the loader issues
 *    (drift guard: a new `match` with a new predicate must extend the set).
 *    F2 pins that the shapes loaded from the cut graph EQUAL those from the
 *    whole graph on a fixture carrying every resolution path (label-resolved
 *    file IRIs, uid-synth IRIs through the uid index, a whitespace-padded
 *    label, a property typed by a SUBCLASS metaclass). F3 pins that the cut
 *    graph does not grow with the number of ordinary assets.
 *  - `validate(..., { focusNodes })` — F4 pins that the focus report equals
 *    the full report restricted to the focus (sh:class against a typed
 *    non-focus value, through a uid twin, a datatype failure); F5 that no
 *    non-focus subject is judged.
 *
 * Revert-verify: mutants in `shacl-scope-ffa387eb.loader.spec.json` and
 * `shacl-scope-ffa387eb.validator.spec.json` (mutant-driver), one per guard.
 */
import { ShapeLoader } from "../../../src/services/ShapeLoader";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { Namespace } from "../../../src/domain/models/rdf/Namespace";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import {
  validate,
  ShapeRegistry,
  type ClassHierarchy,
} from "../../../src/services/ShaclLiteValidator";
import type { Triple as AlgebraTriple } from "../../../src/infrastructure/sparql/algebra/AlgebraOperation";

const EXO = "https://exocortex.my/ontology/exo#";
const EMS = "https://exocortex.my/ontology/ems#";
const RDF_TYPE = Namespace.RDF.term("type").value;
const RDFS_LABEL = Namespace.RDFS.term("label").value;
const EXO_LABEL = `${EXO}Asset_label`;
const SUPER = `${EXO}Class_superClass`;
const P_DOMAIN = `${EXO}Property_domain`;
const P_RANGE = `${EXO}Property_range`;
const P_MIN = `${EXO}Property_minCount`;
const P_SEV = `${EXO}Property_severity`;
const P_CARD = `${EXO}Property_cardinality`;
const INSTANCE_CLASS = `${EXO}Instance_class`;

const f = (path: string): string => `obsidian://vault/${path}`;

function iri(s: string, p: string, o: string): Triple {
  return new Triple(new IRI(s), new IRI(p), new IRI(o));
}
function lit(s: string, p: string, v: string): Triple {
  return new Triple(new IRI(s), new IRI(p), new Literal(v));
}

const TASK_CLASS = f("tbox/1b20a8f0-d745-4e93-91db-4531b3df120e.md");
const PERSON_CLASS = f("tbox/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa.md");
const TS_METACLASS = f("tbox/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb.md");
const DT_METACLASS = f("tbox/cccccccc-3333-4333-8333-cccccccccccc.md");
const OWNER_PROP = f("tbox/dddddddd-4444-4444-8444-dddddddddddd.md");
const COUNT_PROP = f("tbox/eeeeeeee-5555-4555-8555-eeeeeeeeeeee.md");
const STAMP_PROP = f("tbox/ffffffff-6666-4666-8666-ffffffffffff.md");

/** A TBox that exercises every resolution path of `loadFromRDFGraph`. */
function tbox(): Triple[] {
  return [
    // Class defs, label-resolved file IRIs.
    lit(TASK_CLASS, EXO_LABEL, "ems__Task"),
    lit(PERSON_CLASS, RDFS_LABEL, "ems__Person"),
    // A SUBCLASS property metaclass (ticket 84bb4d08): TimestampProperty ⊂
    // DatatypeProperty ⊂ exo:Property, the edges through file IRIs, and the
    // middle label whitespace-padded so only the TRIMMED uid index resolves it.
    lit(TS_METACLASS, EXO_LABEL, "exo__TimestampProperty"),
    lit(DT_METACLASS, EXO_LABEL, "  exo__DatatypeProperty  "),
    iri(TS_METACLASS, SUPER, `obsidian://vault/cccccccc-3333-4333-8333-cccccccccccc.md`),
    iri(DT_METACLASS, SUPER, `${EXO}Property`),
    // Object property: domain via uid-synth IRI (uid index), range by label.
    iri(OWNER_PROP, RDF_TYPE, `${EXO}ObjectProperty`),
    iri(OWNER_PROP, INSTANCE_CLASS, `${EXO}ObjectProperty`),
    lit(OWNER_PROP, EXO_LABEL, "ems__Task_owner"),
    iri(OWNER_PROP, P_DOMAIN, "obsidian://vault/1b20a8f0-d745-4e93-91db-4531b3df120e.md"),
    iri(OWNER_PROP, P_RANGE, PERSON_CLASS),
    iri(OWNER_PROP, P_CARD, `${EXO}PropertyCardinalitySingle`),
    // Datatype property with minCount + severity.
    iri(COUNT_PROP, RDF_TYPE, `${EXO}Property`),
    lit(COUNT_PROP, EXO_LABEL, "ems__Task_count"),
    iri(COUNT_PROP, P_DOMAIN, TASK_CLASS),
    lit(COUNT_PROP, P_RANGE, "http://www.w3.org/2001/XMLSchema#integer"),
    lit(COUNT_PROP, P_MIN, "1"),
    lit(COUNT_PROP, P_SEV, "sh:Violation"),
    // A property typed by the SUBCLASS metaclass, via its symbolic IRI.
    iri(STAMP_PROP, RDF_TYPE, `${EXO}TimestampProperty`),
    lit(STAMP_PROP, EXO_LABEL, "ems__Task_stamp"),
    iri(STAMP_PROP, P_DOMAIN, TASK_CLASS),
  ];
}

/** `n` ordinary assets: human labels, typed, with values. */
function abox(n: number): Triple[] {
  const out: Triple[] = [];
  for (let i = 0; i < n; i++) {
    const s = f(`data/task-${i}.md`);
    out.push(iri(s, RDF_TYPE, `${EMS}Task`));
    out.push(iri(s, INSTANCE_CLASS, `${EMS}Task`));
    out.push(lit(s, EXO_LABEL, `Купить молоко ${i}`));
    out.push(lit(s, RDFS_LABEL, `Купить молоко ${i}`));
    out.push(lit(s, `${EMS}Task_count`, String(i)));
  }
  return out;
}

async function storeOf(triples: Triple[]): Promise<InMemoryTripleStore> {
  const store = new InMemoryTripleStore();
  await store.addAll(triples);
  return store;
}

function shapesJson(reg: { getAll(): unknown[] }): string {
  const all = reg.getAll() as Array<{ propertyIRI: string }>;
  return JSON.stringify(
    [...all].sort((a, b) => a.propertyIRI.localeCompare(b.propertyIRI)),
  );
}

describe("ems__Bug ffa387eb — ShapeLoader.shapeGraphTriples", () => {
  it("F1 every predicate loadFromRDFGraph passes to match() is in SHAPE_GRAPH_PREDICATES", async () => {
    const store = await storeOf([...tbox(), ...abox(5)]);
    const seen = new Set<string>();
    const original = store.match.bind(store);
    store.match = (async (s?: unknown, p?: unknown, o?: unknown) => {
      if (p instanceof IRI) seen.add(p.value);
      else seen.add("<unbound predicate>");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return original(s as any, p as any, o as any);
    }) as typeof store.match;
    await ShapeLoader.loadFromRDFGraph(store);
    // Canary: the loader really walked the property loop (else seen is tiny).
    expect(seen.has(P_MIN)).toBe(true);
    const outside = [...seen].filter((p) => !ShapeLoader.SHAPE_GRAPH_PREDICATES.has(p));
    expect(outside).toEqual([]);
  });

  it("F2 shapes from the cut graph equal shapes from the whole graph", async () => {
    const all = [...tbox(), ...abox(20)];
    const full = await ShapeLoader.loadFromRDFGraph(await storeOf(all));
    const cut = await ShapeLoader.loadFromRDFGraph(
      await storeOf(await ShapeLoader.shapeGraphTriples(all)),
    );
    // Canary: every resolution path produced a shape (else equality is vacuous).
    const owner = full.get(`${EMS}Task_owner`);
    expect(owner?.domain).toEqual([`${EMS}Task`]);
    expect(owner?.range).toEqual([`${EMS}Person`]);
    expect(full.get(`${EMS}Task_count`)?.minCount).toBe(1);
    expect(full.get(`${EMS}Task_stamp`)).toBeDefined();
    expect(shapesJson(cut)).toBe(shapesJson(full));
  });

  it("F6 two subjects sharing a uid keep their order: the first-wins uid label is unchanged (review #4683, probe PA1)", async () => {
    const U = "abcdef01-2345-4678-89ab-cdef01234567";
    const A = f(`a/${U}.md`);
    const B = f(`b/${U}.md`);
    const PROP = f("tbox/0f0f0f0f-0000-4000-8000-0f0f0f0f0f0f.md");
    const graph = [
      lit(A, RDFS_LABEL, "Человек номер"), // A is first under rdfs:label …
      lit(B, RDFS_LABEL, "ems__Y"),
      lit(A, RDFS_LABEL, "ems__X"), // … so A's resolvable label wins the uid
      iri(PROP, RDF_TYPE, `${EXO}Property`),
      lit(PROP, EXO_LABEL, "ems__Thing_prop"),
      iri(PROP, P_DOMAIN, `obsidian://vault/${U}.md`),
    ];
    const full = await ShapeLoader.loadFromRDFGraph(await storeOf(graph));
    const cut = await ShapeLoader.loadFromRDFGraph(
      await storeOf(await ShapeLoader.shapeGraphTriples(graph)),
    );
    // Canary: the full graph resolves the uid-synth domain through A's label.
    expect(full.get(`${EMS}Thing_prop`)?.domain).toEqual([`${EMS}X`]);
    expect(shapesJson(cut)).toBe(shapesJson(full));
  });

  it("F3 the cut graph does not grow with the number of ordinary assets", async () => {
    const small = await ShapeLoader.shapeGraphTriples([...tbox(), ...abox(10)]);
    const large = await ShapeLoader.shapeGraphTriples([...tbox(), ...abox(1000)]);
    expect(large.length).toBe(small.length);
    // and it is the TBox side only: no ordinary asset survives
    expect(large.filter((t) => (t.subject as IRI).value.includes("/data/"))).toEqual([]);
  });
});

// ── validate(..., { focusNodes }) ────────────────────────────────────────────

function a(t: Triple): AlgebraTriple {
  const node = (n: unknown) =>
    n instanceof IRI
      ? { type: "iri" as const, value: n.value }
      : { type: "literal" as const, value: (n as Literal).value };
  return {
    subject: node(t.subject),
    predicate: node(t.predicate),
    object: node(t.object),
  } as unknown as AlgebraTriple;
}

const flat: ClassHierarchy = { isSubClassOf: () => false };

describe("ems__Bug ffa387eb — validate() with focusNodes", () => {
  const registry = new ShapeRegistry([
    {
      propertyIRI: `${EMS}Task_owner`,
      domain: [`${EMS}Task`],
      range: [`${EMS}Person`],
      severity: "sh:Violation",
    },
    {
      propertyIRI: `${EMS}Task_count`,
      domain: [`${EMS}Task`],
      range: ["http://www.w3.org/2001/XMLSchema#integer"],
      severity: "sh:Violation",
      minCount: 1,
    },
  ]);
  const TYPE = registry.typePredicateIRI;
  const PERSON = f("people/11111111-aaaa-4aaa-8aaa-111111111111.md");
  const OTHER_TASK = f("data/22222222-bbbb-4bbb-8bbb-222222222222.md");
  const FOCUS = f("new/33333333-cccc-4ccc-8ccc-333333333333.md");
  const graph: AlgebraTriple[] = ([
    iri(PERSON, TYPE, `${EMS}Person`),
    iri(OTHER_TASK, TYPE, `${EMS}Task`),
    lit(OTHER_TASK, `${EMS}Task_count`, "not-a-number"), // its own violation
    iri(OTHER_TASK, `${EMS}Task_owner`, OTHER_TASK), // wrong class (Task)
    iri(FOCUS, TYPE, `${EMS}Task`),
    lit(FOCUS, `${EMS}Task_count`, "also-bad"),
    // through the uid twin: synth IRI without directory → PERSON's classes
    iri(FOCUS, `${EMS}Task_owner`, "obsidian://vault/11111111-aaaa-4aaa-8aaa-111111111111.md"),
    // a wrong-class reference to a typed NON-focus subject
    iri(FOCUS, `${EMS}Task_owner`, OTHER_TASK),
  ] as Triple[]).map(a);

  it("F4 the focus report equals the full report restricted to the focus", () => {
    const full = validate(graph, registry, flat);
    const focused = validate(graph, registry, flat, { focusNodes: new Set([FOCUS]) });
    const expected = full.violations.filter((v) => v.focusNode === FOCUS);
    // Canary: the focus really has a datatype AND a class violation, and the
    // uid-twin reference resolved (no unresolvable-ref warning).
    expect(expected.map((v) => v.constraint).sort()).toEqual(["class", "datatype"]);
    expect(expected.every((v) => v.severity === "sh:Violation")).toBe(true);
    expect(focused.violations).toEqual(expected);
    expect(focused.conforms).toBe(false);
  });

  it("F5 no subject outside the focus is judged", () => {
    const full = validate(graph, registry, flat);
    // Canary: the non-focus subject DOES violate in a full run.
    expect(full.violations.some((v) => v.focusNode === OTHER_TASK)).toBe(true);
    const focused = validate(graph, registry, flat, { focusNodes: new Set([FOCUS]) });
    expect(focused.violations.filter((v) => v.focusNode !== FOCUS)).toEqual([]);
    const none = validate(graph, registry, flat, { focusNodes: new Set(["obsidian://vault/absent.md"]) });
    expect(none.violations).toEqual([]);
  });

  it("F7 a focus node absent from the graph is not judged, even by a domainless shape (review #4683, PX1)", () => {
    const domainless = new ShapeRegistry([
      { propertyIRI: `${EMS}anything`, domain: [], severity: "sh:Violation", minCount: 1 },
    ]);
    // Canary: the domainless minCount shape applies to every PRESENT subject.
    const present = validate(graph, domainless, flat, { focusNodes: new Set([FOCUS]) });
    expect(present.violations.map((v) => `${v.focusNode} ${v.constraint}`)).toEqual([
      `${FOCUS} minCount`,
    ]);
    const absent = validate(graph, domainless, flat, {
      focusNodes: new Set(["obsidian://vault/absent.md"]),
    });
    expect(absent.violations).toEqual([]);
  });
});
