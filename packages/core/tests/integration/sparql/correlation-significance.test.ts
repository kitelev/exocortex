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

const val = (t: unknown): string | undefined =>
  t && typeof t === "object" && "value" in t ? (t as { value: string }).value : undefined;
const num = (t: unknown): number => Number(val(t));

// Bedtime (hours after 20:00) vs next-day mood — values repeat in both columns.
const X = [3.5, 4.25, 5.0, 3.75, 4.5, 4.5, 5.5, 3.0, 4.75, 6.0, 4.0, 5.25, 3.25, 4.5, 5.0, 4.75, 6.5, 4.25, 3.5, 5.0, 4.5, 5.75, 4.0, 5.25, 4.75];
const Y = [6, 7, 5, 6, 8, 7, 4, 6, 7, 5, 8, 6, 7, 7, 6, 5, 4, 8, 7, 6, 7, 5, 8, 6, 6];

// Reference values: scipy 1.15.3 on the same arrays.
//   pearsonr  → statistic −0.6195218247958244, pvalue 0.0009581109541649803
//   spearmanr → statistic −0.6462516704831686, pvalue 0.0004830033444856472
//   (df = n instead of n − 2 would give p = 0.000569; 1 − 6Σd²/(n(n²−1)) gives −0.588)
const PEARSON_P = 0.0009581109541649803;
const SPEARMAN = -0.6462516704831686;
const SPEARMAN_P = 0.0004830033444856472;

/**
 * @req:49391b6e-6704-41c0-b17d-b65dd0fee622
 *
 * Significance of Pearson's r and Spearman's rank correlation (RFC ee363d41 Ф2).
 * Revert-verify — each mutant reddens its own axis:
 *   • df = n instead of n − 2 in correlationPValue       → C1, C1b, S1 red
 *   • drop the n < 3 guard                               → C2 red
 *   • ranks without averaging ties (position order)      → S1, S2, S3 red
 *   • Spearman as 1 − 6Σd²/(n(n²−1))                      → S1, S2, S3 red
 *   • drop the perfect-line branch (1 − r² ≤ 1e-12 ⇒ 0)  → C3 red (rounding leaves
 *     r = 0.9999999999999998 and p ≈ 4e-24)
 */
describe("correlation significance: corrP / spearman / spearmanP", () => {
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

  const seed = async (xs: number[], ys: number[]) => {
    for (let i = 0; i < xs.length; i++) {
      await store.addAll([
        new Triple(new IRI(`${EX}s${i}`), new IRI(`${EX}x`), new Literal(String(xs[i]), XSD_DECIMAL)),
        new Triple(new IRI(`${EX}s${i}`), new IRI(`${EX}y`), new Literal(String(ys[i]), XSD_DECIMAL)),
      ]);
    }
  };
  const run = async (fn: string) =>
    (
      await executor.executeAll(
        translator.translate(
          parser.parse(`
    PREFIX ex: <${EX}>
    PREFIX agg: <${AGG}>
    SELECT (${fn} AS ?r) WHERE { ?s ex:x ?x . ?s ex:y ?y }`),
        ),
      )
    )[0].get("r");

  it("C1 @req:49391b6e-6704-41c0-b17d-b65dd0fee622 — corrP matches scipy pearsonr within 1e-6", async () => {
    await seed(X, Y);
    expect(Math.abs(num(await run("agg:corrP(?x, ?y)")) - PEARSON_P)).toBeLessThan(1e-6);
  });

  it("C1b — corrP is exact at n = 3, df = 1 (scipy 2/3)", async () => {
    await seed([1, 2, 3], [1, 3, 2]);
    expect(num(await run("agg:corrP(?x, ?y)"))).toBeCloseTo(2 / 3, 9);
  });

  it("C2 — corrP is NaN below three pairs and on a constant column", async () => {
    await seed([1, 2], [3, 5]);
    expect(val(await run("agg:corrP(?x, ?y)"))).toBe("NaN");
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await seed([24.216666666666665, 24.216666666666665, 24.216666666666665, 24.216666666666665], [1, 2, 3, 4]);
    expect(val(await run("agg:corrP(?x, ?y)"))).toBe("NaN");
  });

  it("C3 — a perfect line has p-value 0", async () => {
    await seed([1, 2, 3, 4, 5], [3, 5, 7, 9, 11]);
    expect(num(await run("agg:corrP(?x, ?y)"))).toBe(0);
  });

  it("S1 @req:49391b6e-6704-41c0-b17d-b65dd0fee622 — spearman and spearmanP match scipy spearmanr with ties", async () => {
    await seed(X, Y);
    expect(Math.abs(num(await run("agg:spearman(?x, ?y)")) - SPEARMAN)).toBeLessThan(1e-6);
    expect(Math.abs(num(await run("agg:spearmanP(?x, ?y)")) - SPEARMAN_P)).toBeLessThan(1e-6);
  });

  it("S2 — spearman is invariant to a monotone transform of y", async () => {
    await seed(X, Y.map((v) => v ** 3));
    expect(Math.abs(num(await run("agg:spearman(?x, ?y)")) - SPEARMAN)).toBeLessThan(1e-9);
  });

  it("S4 — an infinite value is skipped by corrP and spearman (bug 38793ea7)", async () => {
    await seed([...X, Infinity], [...Y, 6]);
    expect(Math.abs(num(await run("agg:corrP(?x, ?y)")) - PEARSON_P)).toBeLessThan(1e-6);
    expect(Math.abs(num(await run("agg:spearman(?x, ?y)")) - SPEARMAN)).toBeLessThan(1e-6);
  });

  it("S3 — spearman is NaN for one pair and for an all-ties column", async () => {
    await seed([1], [2]);
    expect(val(await run("agg:spearman(?x, ?y)"))).toBe("NaN");
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await seed([1, 2, 3, 4], [5, 5, 5, 5]);
    expect(val(await run("agg:spearman(?x, ?y)"))).toBe("NaN");
    expect(val(await run("agg:spearmanP(?x, ?y)"))).toBe("NaN");
  });
});
