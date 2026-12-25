import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";
const XSD_DECIMAL = new IRI("http://www.w3.org/2001/XMLSchema#decimal");
const XSD_DOUBLE = "http://www.w3.org/2001/XMLSchema#double";

const term = (t: unknown) => t as { value: string; datatype?: { value: string } };

/**
 * Bug 5e003fec: built-in SUM / AVG let "Infinity" and "1e309" through the isNaN filter and
 * answered "Infinity"^^xsd:decimal; 1e308 + 1e308 overflowed to the same. Infinite values are
 * skipped and counted; a non-finite result, and a group of only infinite values, are
 * NaN^^xsd:double; an empty group keeps 0.
 * Revert-verify: origin/main → S1–S3 red, S4 green (control); finite filter → S1;
 * finiteDecimal → S2; overflow fallback → S2b/S5; dropped count → S3; INF spelling → S3b.
 */
describe("built-in SUM / AVG skip non-finite values (bug 5e003fec)", () => {
  let store: InMemoryTripleStore;
  let executor: QueryExecutor;

  const seed = async (values: string[]) => {
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    let i = 0;
    for (const v of values) {
      await store.addAll([new Triple(new IRI(`${EX}s${i++}`), new IRI(`${EX}v`), new Literal(v, XSD_DECIMAL))]);
    }
  };
  const run = async (fn: string) => {
    const q = new AlgebraTranslator().translate(
      new SPARQLParser().parse(`PREFIX ex: <${EX}> SELECT (${fn} AS ?r) WHERE { ?s ex:v ?v }`),
    );
    return term((await executor.executeAll(q))[0].get("r"));
  };
  const isNaNDouble = (r: { value: string; datatype?: { value: string } }) =>
    r.value === "NaN" && r.datatype?.value === XSD_DOUBLE;

  it("S1 — SUM and AVG ignore Infinity and 1e309", async () => {
    await seed(["1", "2", "3", "Infinity", "1e309"]);
    expect(Number((await run("SUM(?v)")).value)).toBe(6);
    expect(Number((await run("AVG(?v)")).value)).toBe(2);
  });

  it("S2 — SUM that overflows on finite values is NaN^^xsd:double", async () => {
    await seed(["1e308", "1e308"]);
    expect(isNaNDouble(await run("SUM(?v)"))).toBe(true);
  });

  it("S2b — AVG of huge finite values does not overflow", async () => {
    await seed(["1e308", "1e308"]);
    expect(Number((await run("AVG(?v)")).value)).toBe(1e308);
  });

  it("S3 — a group of only infinite values is NaN^^xsd:double, not 0", async () => {
    await seed(["Infinity", "-Infinity"]);
    expect(isNaNDouble(await run("SUM(?v)"))).toBe(true);
    expect(isNaNDouble(await run("AVG(?v)"))).toBe(true);
  });

  it("S3b — xsd:double INF / -INF count as infinite (review of PR #4785)", async () => {
    const dbl = new IRI(XSD_DOUBLE);
    for (const lex of ["INF", "+INF", "-INF"]) {
      store = new InMemoryTripleStore();
      executor = new QueryExecutor(store);
      await store.addAll([new Triple(new IRI(`${EX}a`), new IRI(`${EX}v`), new Literal(lex, dbl))]);
      expect([lex, isNaNDouble(await run("SUM(?v)")), isNaNDouble(await run("AVG(?v)"))]).toEqual([lex, true, true]);
    }
  });

  it("S5 — AVG of huge values of mixed sign does not overflow", async () => {
    await seed(["1.7e308", "1.7e308", "-1.7e308", "-1.7e308"]);
    expect(Number((await run("AVG(?v)")).value)).toBe(0);
    await seed(["1e308", "1e308", "-1e308"]);
    expect(Number((await run("AVG(?v)")).value)).toBeCloseTo(1e308 / 3, -300);
  });

  it("S4 — a group without numeric values keeps 0^^xsd:decimal", async () => {
    // Object-prototype words are text too (review round 2: a lookup table matched them).
    await seed(["not-a-number", "toString", "constructor", "__proto__"]);
    for (const fn of ["SUM(?v)", "AVG(?v)"]) {
      const r = await run(fn);
      expect(r.value).toBe("0");
      expect(r.datatype?.value).toBe(XSD_DECIMAL.value);
    }
  });
});
