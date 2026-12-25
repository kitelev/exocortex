import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";
const AGG = "https://exocortex.my/ontology/agg#";
const XSD_INTEGER = new IRI("http://www.w3.org/2001/XMLSchema#integer");

const val = (t: unknown): string | undefined =>
  t && typeof t === "object" && "value" in t ? (t as { value: string }).value : undefined;
const num = (t: unknown): number => Number(val(t));

/**
 * @req:6609ac35-4f62-41e9-9b3c-1efdec1fefa8
 *
 * Two-column aggregates (#3994). Fixtures carry a KNOWN closed-form answer, so an
 * assertion cannot pass on a plausible-but-wrong number:
 *
 *   y = 2x + 1 exactly  →  corr = 1,  slope = 2,  intercept = 1
 *   y = -x + 10 exactly →  corr = -1, slope = -1, intercept = 10
 *
 * Revert-verify — each mutant drops EXACTLY its own axis:
 *   • make bivariateStep ignore value2 (the pre-#3994 shape) → axes 1-3 RED
 *   • drop the `vx <= 0` guard                              → axis 5 RED (0/0 = NaN)
 *   • drop the `n < 2` guard                                → axis 4 RED
 *   • axis 6 is the non-vacuity control: single-column aggregates unchanged.
 */
describe("bivariate aggregates: corr / slope / intercept (#3994)", () => {
  let parser: SPARQLParser;
  let translator: AlgebraTranslator;
  let executor: QueryExecutor;
  let store: InMemoryTripleStore;

  const pair = (i: number, x: number, y: number): Triple[] => [
    new Triple(new IRI(`${EX}s${i}`), new IRI(`${EX}x`), new Literal(String(x), XSD_INTEGER)),
    new Triple(new IRI(`${EX}s${i}`), new IRI(`${EX}y`), new Literal(String(y), XSD_INTEGER)),
  ];

  beforeEach(async () => {
    parser = new SPARQLParser();
    translator = new AlgebraTranslator();
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
  });

  const run = async (q: string) => executor.executeAll(translator.translate(parser.parse(q)));

  const q = (fn: string) => `
    PREFIX ex: <${EX}>
    PREFIX agg: <${AGG}>
    SELECT (${fn} AS ?r) WHERE { ?s ex:x ?x . ?s ex:y ?y }
  `;

  const seedPerfect = async () => {
    // y = 2x + 1 on x = 1..5
    for (let i = 0; i < 5; i++) await store.addAll(pair(i, i + 1, 2 * (i + 1) + 1));
  };

  it("axis 1 — agg:corr returns exactly 1 on a perfectly increasing line", async () => {
    await seedPerfect();
    const rows = await run(q("agg:corr(?x, ?y)"));
    expect(rows).toHaveLength(1);
    expect(num(rows[0].get("r"))).toBeCloseTo(1, 10);
  });

  it("axis 2 — agg:slope and agg:intercept recover y = 2x + 1", async () => {
    await seedPerfect();
    expect(num((await run(q("agg:slope(?x, ?y)")))[0].get("r"))).toBeCloseTo(2, 10);
    expect(num((await run(q("agg:intercept(?x, ?y)")))[0].get("r"))).toBeCloseTo(1, 10);
  });

  it("axis 3 — a DECREASING line gives corr = -1, slope = -1, intercept = 10", async () => {
    // Sign is the half a one-column fallback cannot fake: ignoring ?y would make all
    // three depend on ?x alone and lose the direction entirely.
    for (let i = 0; i < 5; i++) await store.addAll(pair(i, i + 1, 10 - (i + 1)));
    expect(num((await run(q("agg:corr(?x, ?y)")))[0].get("r"))).toBeCloseTo(-1, 10);
    expect(num((await run(q("agg:slope(?x, ?y)")))[0].get("r"))).toBeCloseTo(-1, 10);
    expect(num((await run(q("agg:intercept(?x, ?y)")))[0].get("r"))).toBeCloseTo(10, 10);
  });

  it("axis 4 — a single pair yields NaN, not 0 (n < 2 is undefined, not 'no correlation')", async () => {
    await store.addAll(pair(0, 1, 3));
    const r = (await run(q("agg:corr(?x, ?y)")))[0].get("r");
    expect(val(r)).toBe("NaN");
  });

  it("axis 5 — a CONSTANT column yields NaN, not 0 (zero variance is unanswerable)", async () => {
    // Reporting 0 here would read as "measured, no correlation" — a different and
    // false claim than "the question has no answer".
    for (let i = 0; i < 4; i++) await store.addAll(pair(i, 7, i + 1));
    expect(val((await run(q("agg:corr(?x, ?y)")))[0].get("r"))).toBe("NaN");
    expect(val((await run(q("agg:slope(?x, ?y)")))[0].get("r"))).toBe("NaN");
  });

  it("axis 6 — single-column aggregates are unaffected (non-vacuity control)", async () => {
    await seedPerfect();
    const rows = await run(`
      PREFIX ex: <${EX}>
      PREFIX agg: <${AGG}>
      SELECT (agg:median(?x) AS ?m) WHERE { ?s ex:x ?x }
    `);
    expect(num(rows[0].get("m"))).toBe(3);
  });

  it("axis 7 — wrong arity still raises, now against the aggregate's own arity", async () => {
    await seedPerfect();
    await expect(run(q("agg:corr(?x)"))).rejects.toThrow(/takes exactly 2 arguments, got 1/);
    await expect(run(q("agg:median(?x, ?y)"))).rejects.toThrow(/takes exactly 1 argument, got 2/);
  });

  // Bug fa99d5b4: a constant column of a value NOT exactly representable in binary
  // (24.2166… h = 24:13) leaves a rounding residue in n·Σx² − (Σx)², so the old
  // `vx <= 0` test passed and corr came out ≈ −2.5e-9 at n = 24 instead of NaN.
  const XSD_DECIMAL = new IRI("http://www.w3.org/2001/XMLSchema#decimal");
  const dpair = (i: number, x: number, y: number): Triple[] => [
    new Triple(new IRI(`${EX}s${i}`), new IRI(`${EX}x`), new Literal(String(x), XSD_DECIMAL)),
    new Triple(new IRI(`${EX}s${i}`), new IRI(`${EX}y`), new Literal(String(y), XSD_DECIMAL)),
  ];
  const ys = (i: number) => (i % 7) - 3;

  it("axis 8 — a constant FRACTIONAL ?x column yields NaN for corr, slope and intercept (fa99d5b4)", async () => {
    for (let i = 0; i < 24; i++) await store.addAll(dpair(i, 24.216666666666665, ys(i)));
    expect(val((await run(q("agg:corr(?x, ?y)")))[0].get("r"))).toBe("NaN");
    expect(val((await run(q("agg:slope(?x, ?y)")))[0].get("r"))).toBe("NaN");
    expect(val((await run(q("agg:intercept(?x, ?y)")))[0].get("r"))).toBe("NaN");
  });

  it("axis 9 — a constant FRACTIONAL ?y column yields NaN for corr (fa99d5b4)", async () => {
    for (let i = 0; i < 24; i++) await store.addAll(dpair(i, ys(i), 24.216666666666665));
    expect(val((await run(q("agg:corr(?x, ?y)")))[0].get("r"))).toBe("NaN");
  });

  it("axis 10 — a NEARLY constant column still yields a number (the guard is equality, not a tolerance)", async () => {
    // x alternates 24.2166… and 24.2166…+1e-6; y follows x exactly ⇒ r = 1.
    for (let i = 0; i < 24; i++) {
      const x = 24.216666666666665 + (i % 2) * 1e-6;
      await store.addAll(dpair(i, x, i % 2));
    }
    const r = num((await run(q("agg:corr(?x, ?y)")))[0].get("r"));
    expect(Number.isNaN(r)).toBe(false);
    expect(r).toBeCloseTo(1, 4);
    expect(r).toBeLessThanOrEqual(1); // rounding must not push |r| past 1
  });

  it("axis 12 — an infinite value is skipped like a non-numeric one, not turned into NaN^^xsd:decimal (bug 38793ea7)", async () => {
    for (let i = 0; i < 5; i++) await store.addAll(dpair(i, i + 1, 2 * (i + 1) + 1));
    await store.addAll(dpair(9, Infinity, 7));
    await store.addAll(dpair(10, 4, -Infinity));
    expect(num((await run(q("agg:corr(?x, ?y)")))[0].get("r"))).toBeCloseTo(1, 9);
    expect(num((await run(q("agg:slope(?x, ?y)")))[0].get("r"))).toBeCloseTo(2, 9);
    expect(num((await run(q("agg:intercept(?x, ?y)")))[0].get("r"))).toBeCloseTo(1, 9);
  });

  it("axis 13 — finite values whose squares overflow give NaN, never a wrong 0 (bug 38793ea7)", async () => {
    for (let i = 1; i <= 3; i++) await store.addAll(dpair(i, i * 1e200, i));
    for (const fn of ["agg:corr(?x, ?y)", "agg:slope(?x, ?y)", "agg:intercept(?x, ?y)", "agg:corrP(?x, ?y)"]) {
      const r = (await run(q(fn)))[0].get("r") as { value: string; datatype?: { value: string } };
      expect(r.value).toBe("NaN");
    }
  });

  it("axis 14 — a quotient that overflows from finite moments is NaN, not Infinity^^xsd:decimal (bug 38793ea7)", async () => {
    for (let i = 0; i < 3; i++) await store.addAll(dpair(i, i * 1e-160, i * 1e150));
    expect(val((await run(q("agg:slope(?x, ?y)")))[0].get("r"))).toBe("NaN");
    expect(val((await run(q("agg:intercept(?x, ?y)")))[0].get("r"))).toBe("NaN");
  });

  it("axis 11 — the mirror: a NEARLY constant column falling with y stays at r >= -1", async () => {
    for (let i = 0; i < 24; i++) {
      const x = 24.216666666666665 + (i % 2) * 1e-6;
      await store.addAll(dpair(i, x, -(i % 2)));
    }
    const r = num((await run(q("agg:corr(?x, ?y)")))[0].get("r"));
    expect(r).toBeCloseTo(-1, 4);
    expect(r).toBeGreaterThanOrEqual(-1);
  });
});
