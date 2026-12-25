import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";
const AGG = "https://exocortex.my/ontology/agg#";
const XSD_DECIMAL = new IRI("http://www.w3.org/2001/XMLSchema#decimal");
const XSD_DOUBLE = "http://www.w3.org/2001/XMLSchema#double";

const term = (t: unknown) => t as { value: string; datatype?: { value: string } };

/**
 * Bug 8bb5e8ac: single-column aggregates let Infinity (and "1e309", which parseFloat turns
 * into Infinity) through the isNaN filter. An infinite value is now skipped like a
 * non-numeric one, and a variance that overflows on finite input is NaN^^xsd:double, not
 * a decimal Infinity/NaN.
 * Revert-verify: each step site back to isNaN reddens its axis (median F1, variance and
 * stddev F2, percentile F3); finiteDecimal back to createDecimalLiteral reddens F4.
 */
describe("single-column aggregates skip non-finite values (bug 8bb5e8ac)", () => {
  let parser: SPARQLParser;
  let translator: AlgebraTranslator;
  let executor: QueryExecutor;
  let store: InMemoryTripleStore;

  beforeEach(() => {
    parser = new SPARQLParser();
    translator = new AlgebraTranslator();
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
  });

  const seed = async (values: string[]) => {
    let i = 0;
    for (const v of values) {
      await store.addAll([new Triple(new IRI(`${EX}s${i++}`), new IRI(`${EX}v`), new Literal(v, XSD_DECIMAL))]);
    }
  };
  const run = async (fn: string) =>
    term(
      (
        await executor.executeAll(
          translator.translate(
            parser.parse(`PREFIX ex: <${EX}> PREFIX agg: <${AGG}> SELECT (${fn} AS ?r) WHERE { ?s ex:v ?v }`),
          ),
        )
      )[0].get("r"),
    );

  it("F1 — median ignores Infinity and 1e309", async () => {
    await seed(["1", "2", "3", "Infinity", "1e309"]);
    expect(Number((await run("agg:median(?v)")).value)).toBe(2);
  });

  it("F2 — variance and stddev ignore Infinity", async () => {
    await seed(["1", "2", "3", "Infinity"]);
    expect(Number((await run("agg:variance(?v)")).value)).toBeCloseTo(2 / 3, 12);
    expect(Number((await run("agg:stddev(?v)")).value)).toBeCloseTo(Math.sqrt(2 / 3), 12);
  });

  it("F3 — percentiles ignore ±Infinity", async () => {
    await seed(["1", "2", "3", "-Infinity", "Infinity"]);
    expect(Number((await run("agg:percentile90(?v)")).value)).toBeCloseTo(2.8, 12);
    expect(Number((await run("agg:percentile25(?v)")).value)).toBeCloseTo(1.5, 12);
  });

  it("F5 — median of two huge finite values does not overflow (review of PR #4784)", async () => {
    await seed(["1e308", "1e308"]);
    expect(Number((await run("agg:median(?v)")).value)).toBe(1e308);
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await seed(["-1e308", "1e308"]);
    expect(Number((await run("agg:median(?v)")).value)).toBe(0);
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await seed(["5e-324", "5e-324"]);
    expect(Number((await run("agg:median(?v)")).value)).toBe(5e-324);
  });

  it("F6 — a group of only infinite values is NaN^^xsd:double, not the empty-group 0", async () => {
    await seed(["Infinity", "1e309"]);
    for (const fn of ["agg:median(?v)", "agg:variance(?v)", "agg:stddev(?v)", "agg:percentile90(?v)"]) {
      const r = await run(fn);
      expect(r.value).toBe("NaN");
      expect(r.datatype?.value).toBe(XSD_DOUBLE);
    }
  });

  it("F7 — a truly empty group keeps the historical 0", async () => {
    await seed(["not-a-number"]);
    expect(Number((await run("agg:median(?v)")).value)).toBe(0);
  });

  it("F8 — xsd:double INF / -INF count as infinite (review of PR #4785)", async () => {
    const dbl = new IRI(XSD_DOUBLE);
    for (const lex of ["INF", "+INF", "-INF"]) {
      store = new InMemoryTripleStore();
      executor = new QueryExecutor(store);
      await store.addAll([new Triple(new IRI(`${EX}a`), new IRI(`${EX}v`), new Literal(lex, dbl))]);
      const r = await run("agg:median(?v)");
      expect([lex, r.value, r.datatype?.value]).toEqual([lex, "NaN", XSD_DOUBLE]);
    }
  });

  it("F4 — a variance that overflows on finite values is NaN^^xsd:double", async () => {
    await seed(["1e200", "2e200", "3e200"]);
    for (const fn of ["agg:variance(?v)", "agg:stddev(?v)"]) {
      const r = await run(fn);
      expect(r.value).toBe("NaN");
      expect(r.datatype?.value).toBe(XSD_DOUBLE);
    }
  });
});
