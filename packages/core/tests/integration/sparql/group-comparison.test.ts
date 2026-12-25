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
// NaN must come as xsd:double: "NaN"^^xsd:decimal is no valid decimal (bug 38793ea7).
const isNaNDouble = (t: unknown): boolean =>
  val(t) === "NaN" &&
  (t as { datatype?: { value: string } }).datatype?.value === "http://www.w3.org/2001/XMLSchema#double";

// Mood on days without ("no") and with ("yes") a workout — ties in both groups.
const NO = [6, 7, 5, 6, 8, 7, 4, 6, 7, 5, 8, 6];
const YES = [7, 8, 8, 6, 7, 9, 8, 7, 6, 9, 8];
// scipy 1.15.3: mannwhitneyu(YES, NO).pvalue, ttest_ind(YES, NO, equal_var=False).pvalue
const MW_P = 0.01928983295984314;
const WELCH_P = 0.011818886031139795;
const MEAN_DIFF = 1.2954545454545459;
// Small groups, no ties ⇒ exact distribution of U.
const SMALL_A = [1.5, 2.25, 3.0, 4.75];
const SMALL_B = [2.0, 5.5, 6.25, 7.0, 8.5];
const EXACT_P = 0.1111111111111111;
const WELCH_SMALL_P = 0.056842096369945035;
// One small group against a large one, no ties ⇒ still exact (scipy: a group ≤ 8).
const BIG = [3.2383, 1.5085, 6.5093, 0.7244, 5.3588, 3.6569, 0.58, 5.0744, 0.375, 4.3365, 0.6986, 0.9071, 4.2452, 8.2685, 1.238, 2.2324, 6.2743, 9.4771, 5.771, 3.9668, 9.7626, 0.4658, 8.5847, 2.8961, 1.4426, 1.1779, 3.0848, 8.1613, 1.8073, 5.816];
const LITTLE = [2.11, 3.37, 8.91, 9.42, 9.73];
const EXACT_BIG_P = 0.0950553241824589;

/**
 * @req:f4b3a126-ddec-4027-bd91-ed4f4532aea4
 *
 * Two-group comparison (RFC ee363d41 Ф3). Revert-verify — mutants:
 *   • Welch df = n1 + n2 − 2 (pooled)               → G1 red
 *   • Mann–Whitney without the tie correction        → G2 red
 *   • Mann–Whitney without the continuity correction → G2 red
 *   • always the normal approximation (no exact)     → G3, G3b red
 *   • meanDiff in insertion order instead of by key  → G4 red
 *   • accept more than two groups                    → G5 red
 *   • Welch guards removed AND raw decimal result     → G6 red (each guard alone is
 *     defensive: NaN still reaches finiteDecimal)
 */
describe("group comparison: meanDiff / mannWhitneyP / welchP", () => {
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

  let id = 0;
  const seed = async (group: string, values: number[]) => {
    for (const v of values) {
      const s = new IRI(`${EX}s${id++}`);
      await store.addAll([
        new Triple(s, new IRI(`${EX}g`), new Literal(group)),
        new Triple(s, new IRI(`${EX}v`), new Literal(String(v), XSD_DECIMAL)),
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
    SELECT (${fn} AS ?r) WHERE { ?s ex:g ?g . ?s ex:v ?v }`),
        ),
      )
    )[0].get("r");

  it("G1 @req:f4b3a126-ddec-4027-bd91-ed4f4532aea4 — welchP matches scipy ttest_ind(equal_var=False) within 1e-6", async () => {
    // "yes" seeded first: the order of insertion must not matter.
    await seed("yes", YES);
    await seed("no", NO);
    expect(Math.abs(num(await run("agg:welchP(?g, ?v)")) - WELCH_P)).toBeLessThan(1e-6);
  });

  it("G1b — welchP on small groups", async () => {
    await seed("a", SMALL_A);
    await seed("b", SMALL_B);
    expect(Math.abs(num(await run("agg:welchP(?g, ?v)")) - WELCH_SMALL_P)).toBeLessThan(1e-6);
  });

  it("G2 @req:f4b3a126-ddec-4027-bd91-ed4f4532aea4 — mannWhitneyP with ties matches scipy within 1e-6", async () => {
    await seed("no", NO);
    await seed("yes", YES);
    expect(Math.abs(num(await run("agg:mannWhitneyP(?g, ?v)")) - MW_P)).toBeLessThan(1e-6);
  });

  it("G3 — mannWhitneyP on small groups without ties is exact", async () => {
    await seed("a", SMALL_A);
    await seed("b", SMALL_B);
    expect(Math.abs(num(await run("agg:mannWhitneyP(?g, ?v)")) - EXACT_P)).toBeLessThan(1e-9);
  });

  it("G3b — one group of ≤ 8 against 30 values is still exact", async () => {
    await seed("big", BIG);
    await seed("little", LITTLE);
    expect(Math.abs(num(await run("agg:mannWhitneyP(?g, ?v)")) - EXACT_BIG_P)).toBeLessThan(1e-9);
  });

  it("G7 — exact path for 8 values against 5000 matches scipy and stays fast (review of PR #4782)", async () => {
    await seed("ordinary", Array.from({ length: 5000 }, (_, i) => i + 0.5));
    await seed("rare", [10.25, 100.25, 999.25, 2500.25, 3000.25, 4999.75, 4999.85, 4999.95]);
    const t0 = Date.now();
    const p = num(await run("agg:mannWhitneyP(?g, ?v)"));
    // did-it-hang guard, not a benchmark: the 2-D recurrence took 3.3 s and 2.8 GB here
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(Math.abs(p - 0.6990824143310842)).toBeLessThan(1e-9);
  });

  it("G7b — the far tail keeps relative accuracy (8 vs 5000 and 3 vs 20000 at extreme U)", async () => {
    // Every rare value above every ordinary one ⇒ U at its maximum; scipy mannwhitneyu: 2.05e-25 (= 2 / C(5008, 8)).
    await seed("ordinary", Array.from({ length: 5000 }, (_, i) => i + 0.5));
    await seed("rare", [6000, 6001, 6002, 6003, 6004, 6005, 6006, 6007]);
    const p = num(await run("agg:mannWhitneyP(?g, ?v)"));
    expect(Math.abs(p / 2.049582171044961e-25 - 1)).toBeLessThan(1e-6);
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await seed("ordinary", Array.from({ length: 20000 }, (_, i) => i + 0.5));
    await seed("rare", [30000, 30001, 30002]);
    const p3 = num(await run("agg:mannWhitneyP(?g, ?v)"));
    expect(Math.abs(p3 / 1.4995500937331279e-12 - 1)).toBeLessThan(1e-6);
  });

  it("G8 — every value tied gives p = 1, as scipy", async () => {
    await seed("a", [2, 2]);
    await seed("b", [2, 2, 2]);
    expect(num(await run("agg:mannWhitneyP(?g, ?v)"))).toBe(1);
  });

  it("G9 — a row with an unbound group is skipped; an IRI works as the key", async () => {
    for (const [g, v] of [["no", 4], ["no", 5], ["yes", 8], ["yes", 9]] as const) {
      const s = new IRI(`${EX}s${id++}`);
      await store.addAll([
        new Triple(s, new IRI(`${EX}g`), new IRI(`${EX}${g}`)),
        new Triple(s, new IRI(`${EX}v`), new Literal(String(v), XSD_DECIMAL)),
      ]);
    }
    const orphan = new IRI(`${EX}s${id++}`);
    await store.addAll([new Triple(orphan, new IRI(`${EX}v`), new Literal("100", XSD_DECIMAL))]);
    const r = (
      await executor.executeAll(
        translator.translate(
          parser.parse(`
    PREFIX ex: <${EX}>
    PREFIX agg: <${AGG}>
    SELECT (agg:meanDiff(?g, ?v) AS ?r) WHERE { ?s ex:v ?v . OPTIONAL { ?s ex:g ?g } }`),
        ),
      )
    )[0].get("r");
    expect(num(r)).toBeCloseTo(4, 12);
  });

  it("G4 — meanDiff is the second key's mean minus the first's (yes − no), whatever the insertion order", async () => {
    await seed("yes", YES);
    await seed("no", NO);
    expect(num(await run("agg:meanDiff(?g, ?v)"))).toBeCloseTo(MEAN_DIFF, 12);
  });

  it("G5 — not exactly two groups is NaN for all three", async () => {
    await seed("only", NO);
    for (const fn of ["agg:meanDiff(?g, ?v)", "agg:mannWhitneyP(?g, ?v)", "agg:welchP(?g, ?v)"]) {
      expect(isNaNDouble(await run(fn))).toBe(true);
    }
    await seed("yes", YES);
    await seed("maybe", [5, 6]);
    for (const fn of ["agg:meanDiff(?g, ?v)", "agg:mannWhitneyP(?g, ?v)", "agg:welchP(?g, ?v)"]) {
      expect(isNaNDouble(await run(fn))).toBe(true);
    }
  });

  it("G6 — welchP needs two values per group and some spread", async () => {
    await seed("a", [5]);
    await seed("b", [6, 7, 8]);
    expect(isNaNDouble(await run("agg:welchP(?g, ?v)"))).toBe(true);
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await seed("a", [5, 5, 5]);
    await seed("b", [6, 6]);
    expect(isNaNDouble(await run("agg:welchP(?g, ?v)"))).toBe(true);
  });
});
