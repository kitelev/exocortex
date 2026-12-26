import "reflect-metadata";
import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { AlgebraOptimizer } from "../../../src/infrastructure/sparql/algebra/AlgebraOptimizer";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { BuiltInFunctions } from "../../../src/infrastructure/sparql/filters/BuiltInFunctions";
import { modeAggregate } from "../../../src/infrastructure/sparql/aggregates/BuiltInAggregates";
import { NoteToRDFConverter } from "../../../src/services/NoteToRDFConverter";
import type { IVaultAdapter, IFile, IFrontmatter } from "../../../src/interfaces/IVaultAdapter";
import type { ILogger } from "../../../src/interfaces/ILogger";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { BlankNode } from "../../../src/domain/models/rdf/BlankNode";

/**
 * ems__Bug 91bed780 — the empty string is a real literal in the SPARQL engine.
 *
 * `Literal` refused an empty value, so the engine had no empty-string term: GROUP_CONCAT of an
 * empty group answered a lone space, SEPARATOR="" joined with a space, and SUBSTR / REPLACE /
 * CONCAT / BIND("") left the JS string "" in the binding — which the engine reads as "no
 * value": ORDER BY put it after "a", a join on it lost the row, CONSTRUCT dropped the triple,
 * DATATYPE was unbound and isLiteral false, VALUES ?x { "" } failed the whole query.
 *
 * The fix is the factory `Literal.emptyString()` used by the engine only; `new Literal("")` still
 * throws, so the vault loader's emission is unchanged (E16 — a frontmatter `key: ""` still
 * fails its file, loader decision #4274).
 *
 * Axis ids come FIRST in each title (the mutant driver keys on them).
 */

const EX = "http://example.org/";
const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";

/** A bound value as [kind, text, datatype]: the term the engine binds, not only its text. */
function term(v: unknown): unknown {
  if (v === undefined) return "unbound";
  if (v instanceof IRI) return ["iri", v.value];
  if (v instanceof BlankNode) return ["bnode"];
  if (v instanceof Literal) {
    if (v.language) return ["lit", v.value, `@${v.language}`];
    return ["lit", v.value, v.datatype ? v.datatype.value : XSD_STRING];
  }
  return ["js", typeof v, String(v)];
}

const EMPTY = ["lit", "", XSD_STRING];
const text = (v: unknown) => (v instanceof Literal ? v.value : String(v));

describe("the empty string is a real literal in the engine (ems__Bug 91bed780)", () => {
  let store: InMemoryTripleStore;
  let executor: QueryExecutor;

  beforeEach(async () => {
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await store.addAll([
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}l`), new Literal("x")),
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}l`), new Literal("y")),
      new Triple(new IRI(`${EX}b`), new IRI(`${EX}l`), new Literal("z")),
    ]);
  });

  const algebraOf = (q: string, optimise: boolean) => {
    const a = new AlgebraTranslator().translate(new SPARQLParser().parse(`PREFIX ex: <${EX}> ${q}`));
    return optimise ? new AlgebraOptimizer().optimize(a) : a;
  };
  const run = (q: string, optimise = false) => executor.executeAll(algebraOf(q, optimise));
  const construct = (q: string, optimise = false) =>
    executor.executeConstruct(algebraOf(q, optimise) as Parameters<QueryExecutor["executeConstruct"]>[0]);

  // First in the file: before any test has called the factory. Separates "the constructor
  // accepts \"\"" (red here) from "the factory leaves the constructor open" (green here, red in E15).
  it('E0 new Literal("") throws before the factory is ever used', () => {
    expect(() => new Literal("")).toThrow("Literal value cannot be empty");
  });

  it("E1 GROUP_CONCAT of a group without values is the empty string (both paths)", async () => {
    for (const optimise of [false, true]) {
      const rows = await run(
        "SELECT ?s (GROUP_CONCAT(?nope) AS ?g) WHERE { ?s ex:l ?l OPTIONAL { ?s ex:z ?nope } } GROUP BY ?s ORDER BY ?s",
        optimise,
      );
      expect(rows.map((r) => term(r.get("g")))).toEqual([EMPTY, EMPTY]);
    }
  });

  it("E2 the implicit group over no match gives one row with the empty string", async () => {
    const rows = await run("SELECT (GROUP_CONCAT(?nope) AS ?g) WHERE { ?s ex:z ?nope }");
    expect(rows.map((r) => term(r.get("g")))).toEqual([EMPTY]);
  });

  it('E3 SEPARATOR="" joins with nothing (both paths)', async () => {
    for (const optimise of [false, true]) {
      const rows = await run('SELECT (GROUP_CONCAT(?l; SEPARATOR="") AS ?g) WHERE { ex:a ex:l ?l }', optimise);
      expect(["xy", "yx"]).toContain(text(rows[0].get("g")));
    }
  });

  it("E4 control — a group with values keeps the single-space default and xsd:string", async () => {
    const rows = await run("SELECT (GROUP_CONCAT(?l) AS ?g) WHERE { ex:a ex:l ?l }");
    const g = rows[0].get("g") as Literal;
    expect(g).toBeInstanceOf(Literal);
    expect(g.value.split(" ").sort()).toEqual(["x", "y"]);
    expect(g.datatype?.value).toBe(XSD_STRING);
  });

  it('E5 the empty GROUP_CONCAT has length 0, equals "", adds nothing to CONCAT and passes HAVING', async () => {
    const rows = await run(
      'SELECT (STRLEN(GROUP_CONCAT(?nope)) AS ?n) (GROUP_CONCAT(?nope) = "" AS ?eq) (CONCAT(GROUP_CONCAT(?nope), "x") AS ?c) WHERE { ?s ex:z ?nope }',
    );
    expect(Number(text(rows[0].get("n")))).toBe(0);
    expect(text(rows[0].get("eq"))).toBe("true");
    expect(text(rows[0].get("c"))).toBe("x");
    const kept = await run(
      'SELECT ?s WHERE { ?s ex:l ?l OPTIONAL { ?s ex:z ?nope } } GROUP BY ?s HAVING (GROUP_CONCAT(?nope) = "") ORDER BY ?s',
    );
    expect(kept.map((r) => term(r.get("s")))).toEqual([["iri", `${EX}a`], ["iri", `${EX}b`]]);
  });

  it("E6 the MODE aggregate of an empty group is the empty string", async () => {
    const empty = modeAggregate.finalize(modeAggregate.init());
    expect(term(empty)).toEqual(EMPTY);
    const rows = await run(
      "PREFIX agg: <https://exocortex.my/ontology/agg#> SELECT (agg:mode(?nope) AS ?m) WHERE { ?s ex:z ?nope }",
    );
    expect(rows.map((r) => term(r.get("m")))).toEqual([EMPTY]);
  });

  it('E7 SUBSTR past the end, REPLACE to nothing, CONCAT("", ""), STRBEFORE without a match, BIND("") and ("" AS ?x) bind the empty literal', async () => {
    const forms = [
      'SUBSTR("abc", 5)',
      'REPLACE("abc", "abc", "")',
      'CONCAT("", "")',
      'STRBEFORE("abc", "z")',
      '""',
    ];
    for (const f of forms) {
      for (const optimise of [false, true]) {
        const rows = await run(`SELECT ?x WHERE { BIND(${f} AS ?x) }`, optimise);
        expect([f, term(rows[0].get("x"))]).toEqual([f, EMPTY]);
      }
    }
    const projected = await run('SELECT ("" AS ?x) (SUBSTR("abc", 5) AS ?y) WHERE { ex:a ex:l "x" }');
    expect([term(projected[0].get("x")), term(projected[0].get("y"))]).toEqual([EMPTY, EMPTY]);
  });

  it('E8 ORDER BY puts "" before "a", and last under DESC', async () => {
    const q = (dir: string) =>
      `SELECT ?x WHERE { VALUES ?v { "b" "a" "abc" } BIND(IF(?v = "abc", SUBSTR(?v, 5), ?v) AS ?x) } ORDER BY ${dir}(?x)`;
    expect((await run(q(""))).map((r) => text(r.get("x")))).toEqual(["", "a", "b"]);
    expect((await run(q("DESC"))).map((r) => text(r.get("x")))).toEqual(["b", "a", ""]);
  });

  it('E9a a join on "" keeps the row — two BINDs', async () => {
    for (const optimise of [false, true]) {
      const both = await run('SELECT ?x WHERE { { BIND(SUBSTR("abc", 5) AS ?x) } { BIND("" AS ?x) } }', optimise);
      expect(both).toHaveLength(1);
    }
  });

  it('E9b a join on "" keeps the row — a BIND with VALUES', async () => {
    for (const optimise of [false, true]) {
      const values = await run('SELECT ?x WHERE { { BIND(SUBSTR("abc", 5) AS ?x) } VALUES ?x { "" } }', optimise);
      expect(values).toHaveLength(1);
    }
  });

  it('E10a CONSTRUCT keeps the triple of a bound ""', async () => {
    const bound = await construct('CONSTRUCT { ?s ex:out ?x } WHERE { ?s ex:l "x" BIND(SUBSTR("abc", 5) AS ?x) }');
    expect(bound.map((t) => term(t.object))).toEqual([EMPTY]);
  });

  it('E10b CONSTRUCT keeps the triple of a "" in the template', async () => {
    const constant = await construct('CONSTRUCT { ?s ex:out "" } WHERE { ?s ex:l "x" }');
    expect(constant.map((t) => term(t.object))).toEqual([EMPTY]);
  });

  it('E11 a bound "" is a literal: DATATYPE xsd:string, isLiteral, STRLEN 0, STR "", BOUND, EBV false, sameTerm with ""', async () => {
    const rows = await run(
      'SELECT ?d ?il ?n ?s ?b ?ebv ?st WHERE { BIND(SUBSTR("abc", 5) AS ?x) BIND(DATATYPE(?x) AS ?d) BIND(isLiteral(?x) AS ?il) BIND(STRLEN(?x) AS ?n) BIND(STR(?x) AS ?s) BIND(BOUND(?x) AS ?b) BIND(IF(?x, "t", "f") AS ?ebv) BIND(sameTerm(?x, "") AS ?st) }',
    );
    const r = rows[0];
    expect(text(r.get("d"))).toBe(XSD_STRING);
    expect(text(r.get("il"))).toBe("true");
    expect(Number(text(r.get("n")))).toBe(0);
    expect(text(r.get("s"))).toBe("");
    expect(text(r.get("b"))).toBe("true");
    expect(text(r.get("ebv"))).toBe("f");
    expect(text(r.get("st"))).toBe("true");
  });

  it('E12 VALUES ?x { "" } binds the empty string instead of failing the query', async () => {
    const rows = await run('SELECT ?x (STRLEN(?x) AS ?n) WHERE { VALUES ?x { "" } }');
    expect(term(rows[0].get("x"))).toEqual(EMPTY);
    expect(Number(text(rows[0].get("n")))).toBe(0);
  });

  it('E13 GROUP BY and DISTINCT over "" give one group keyed by the empty literal; COUNT counts it', async () => {
    const grouped = await run("SELECT ?x (COUNT(*) AS ?c) WHERE { ?s ex:l ?l BIND(SUBSTR(?l, 5) AS ?x) } GROUP BY ?x");
    expect(grouped.map((r) => [term(r.get("x")), text(r.get("c"))])).toEqual([[EMPTY, "3"]]);
    const distinct = await run("SELECT DISTINCT ?x WHERE { ?s ex:l ?l BIND(SUBSTR(?l, 5) AS ?x) }");
    expect(distinct.map((r) => term(r.get("x")))).toEqual([EMPTY]);
    const counted = await run("SELECT (COUNT(?x) AS ?c) WHERE { ?s ex:l ?l BIND(SUBSTR(?l, 5) AS ?x) }");
    expect(text(counted[0].get("c"))).toBe("3");
  });

  it('E14a NORMALIZE("") gives the empty string instead of throwing', () => {
    expect(term(BuiltInFunctions.normalize(""))).toEqual(EMPTY);
  });

  it('E14b FOLD("") gives the empty string instead of throwing', () => {
    expect(term(BuiltInFunctions.fold(""))).toEqual(EMPTY);
  });

  it("E15 the model — emptyString is one term with and without xsd:string; new Literal(\"\") still throws; another datatype is refused", () => {
    // Reached through a cast so that on a revision without the factory only this axis fails.
    const emptyString = (Literal as unknown as { emptyString?: (dt?: IRI) => Literal }).emptyString;
    const make = (dt?: IRI) => (emptyString as (dt?: IRI) => Literal).call(Literal, dt);
    const plain = make();
    const typed = make(new IRI(XSD_STRING));
    expect(plain.value).toBe("");
    expect(plain.datatype).toBeUndefined();
    expect(plain.equals(typed)).toBe(true);
    expect(plain.equals(new Literal("x"))).toBe(false);
    expect(() => new Literal("")).toThrow("Literal value cannot be empty");
    expect(() => make(new IRI("http://www.w3.org/2001/XMLSchema#integer"))).toThrow(/xsd:string/);
    // The factory does not leave the constructor open after it returns.
    expect(() => new Literal("", new IRI(XSD_STRING))).toThrow("Literal value cannot be empty");
  });

  it('E16 the loader is unchanged — a frontmatter value "" still fails its file', async () => {
    const uid = "91bed780-0000-4000-8000-000000000001";
    const fm: IFrontmatter = {
      exo__Asset_uid: uid,
      exo__Asset_label: "Spec",
      exo__Instance_class: ["[[exo__Asset]]"],
      exo__DisplayNameSpec_separator: "",
    };
    const file: IFile = { path: `assetspaces/t/${uid}.md`, basename: uid, name: `${uid}.md`, parent: null };
    const vault: Partial<IVaultAdapter> = {
      getAllFiles: jest.fn(() => [file]),
      getFrontmatter: jest.fn(() => fm),
      read: jest.fn().mockResolvedValue(""),
      getFirstLinkpathDest: jest.fn(() => null),
    };
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as ILogger;
    const converter = new NoteToRDFConverter(vault as IVaultAdapter, logger);
    await expect(converter.convertNote(file)).rejects.toThrow("Literal value cannot be empty");
  });

  // E18–E20: forms the code review of the first edition found worse than base — the bound
  // empty literal is an object, so the paths that skipped the JS "" no longer skipped it.
  it('E18a a bound "" before a pattern is not a failure — BIND("" AS ?x) ?s ex:l ?x gives no row', async () => {
    for (const optimise of [false, true]) {
      const rows = await run('SELECT ?s WHERE { BIND("" AS ?x) ?s ex:l ?x }', optimise);
      expect(rows).toHaveLength(0);
    }
  });

  it('E18b a bound "" substituted into NOT EXISTS keeps the rows', async () => {
    const rows = await run('SELECT ?o WHERE { ?s ex:l ?o BIND("" AS ?x) FILTER NOT EXISTS { ?t ex:l ?x } }');
    expect(rows).toHaveLength(3);
  });

  it('E18c a computed "" behaves as any computed string under LATERAL — a subquery that does not project ?x keeps its own ?x', async () => {
    const rows = await run('SELECT ?s WHERE { BIND("" AS ?x) LATERAL { SELECT ?s WHERE { ?s ex:l ?x } } }');
    const control = await run('SELECT ?s WHERE { BIND("q" AS ?x) LATERAL { SELECT ?s WHERE { ?s ex:l ?x } } }');
    expect(control).toHaveLength(3);
    expect(rows).toHaveLength(3);
  });

  it('E18e a bound "" in subject position under NOT EXISTS keeps the rows and raises no literal guard', async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const rows = await run('SELECT ?o WHERE { ?s ex:l ?o BIND("" AS ?x) FILTER NOT EXISTS { ?x ex:l ?o } }');
      expect(rows).toHaveLength(3);
      const guard = errors.mock.calls.filter((c) => c.map(String).join(" ").includes("literal-safety guard"));
      expect(guard).toHaveLength(0);
    } finally {
      errors.mockRestore();
    }
  });

  it('E18d the empty GROUP_CONCAT of a subquery substituted into NOT EXISTS keeps the rows', async () => {
    const rows = await run(
      "SELECT ?o WHERE { { SELECT (GROUP_CONCAT(?nope) AS ?x) WHERE { ?z ex:z ?nope } } ?s ex:l ?o FILTER NOT EXISTS { ?t ex:l ?x } }",
    );
    expect(rows).toHaveLength(3);
  });

  it('E19 the right operand of a join does not see a "" bound on the left (ems__Bug 37c80e59)', async () => {
    const rows = await run('SELECT ?x ?y WHERE { { BIND("" AS ?x) } { BIND(CONCAT(?x, "!") AS ?y) } }');
    expect(rows.map((r) => [term(r.get("x")), term(r.get("y"))])).toEqual([[EMPTY, "unbound"]]);
    const triples = await construct('CONSTRUCT { ex:s ex:p ?y } WHERE { { BIND("" AS ?x) } { BIND(CONCAT(?x, "!") AS ?y) } }');
    expect(triples).toHaveLength(0);
  });

  it('E20a ! of a bound "" is true — FILTER(!?x) keeps the row, BIND(!?x) is true', async () => {
    const kept = await run('SELECT ?l WHERE { ex:a ex:l ?l BIND(SUBSTR(?l, 5) AS ?x) FILTER(!?x) } ORDER BY ?l');
    expect(kept.map((r) => text(r.get("l")))).toEqual(["x", "y"]);
    const b = await run('SELECT ?b WHERE { BIND(SUBSTR("abc", 5) AS ?x) BIND(!?x AS ?b) }');
    expect(text(b[0].get("b"))).toBe("true");
    const control = await run('SELECT ?l WHERE { ex:a ex:l ?l FILTER(!?l) }');
    expect(control).toHaveLength(0);
  });

  it('E20b ! of a bound "" is true when its operand holds EXISTS (the asynchronous path)', async () => {
    const kept = await run(
      'SELECT ?l WHERE { ex:a ex:l ?l BIND(SUBSTR(?l, 5) AS ?x) FILTER(!IF(EXISTS { ex:a ex:l ?l }, ?x, "z")) } ORDER BY ?l',
    );
    expect(kept.map((r) => text(r.get("l")))).toEqual(["x", "y"]);
  });

  // E17a / E17b are boundary axes: a language-tagged constant reaches VALUES and CONSTRUCT with
  // datatype rdf:langString, so the datatype check, the language check and the factory's own
  // xsd:string check each keep it away from the empty literal — no single-point mutant opens it.
  it('E17a VALUES ?x { ""@en } is still refused, not silently bound as a plain ""', async () => {
    await expect(run('SELECT ?x WHERE { VALUES ?x { ""@en } }')).rejects.toThrow();
  });

  it('E17b a ""@en in a CONSTRUCT template still gives no triple, not a plain ""', async () => {
    const triples = await construct('CONSTRUCT { ?s ex:out ""@en } WHERE { ?s ex:l "x" }');
    expect(triples).toHaveLength(0);
  });
});
