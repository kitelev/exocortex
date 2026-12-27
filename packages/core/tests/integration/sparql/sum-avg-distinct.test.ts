import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";
const XSD_DECIMAL = new IRI("http://www.w3.org/2001/XMLSchema#decimal");

/**
 * Bug fca69faa: SUM(DISTINCT) / AVG(DISTINCT) ignored DISTINCT — {1, 1, 2} gave 4 and 1.33…
 * while COUNT(DISTINCT) gave 2. Values are now deduplicated by the same key COUNT(DISTINCT)
 * uses before summing. Revert-verify: drop the dedup in sum → D1 red; in avg → D2 red; D3
 * (plain SUM/AVG keep duplicates) is the control.
 */
describe("SUM / AVG honour DISTINCT (bug fca69faa)", () => {
  let executor: QueryExecutor;

  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    let i = 0;
    for (const v of ["1", "1", "2"]) {
      await store.addAll([new Triple(new IRI(`${EX}s${i++}`), new IRI(`${EX}v`), new Literal(v, XSD_DECIMAL))]);
    }
  });
  const run = async (fn: string) => {
    const q = new AlgebraTranslator().translate(
      new SPARQLParser().parse(`PREFIX ex: <${EX}> SELECT (${fn} AS ?r) WHERE { ?s ex:v ?v }`),
    );
    return Number(((await executor.executeAll(q))[0].get("r") as { value: string }).value);
  };

  it("D1 — SUM(DISTINCT) sums each value once", async () => {
    expect(await run("SUM(DISTINCT ?v)")).toBe(3);
  });

  it("D2 — AVG(DISTINCT) averages each value once", async () => {
    expect(await run("AVG(DISTINCT ?v)")).toBe(1.5);
  });

  it("D4 — DISTINCT holds per group and in HAVING", async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    const rows: Array<[string, string]> = [["a", "1"], ["a", "1"], ["a", "2"], ["b", "5"], ["b", "5"]];
    let i = 0;
    for (const [g, v] of rows) {
      const s = new IRI(`${EX}r${i++}`);
      await store.addAll([
        new Triple(s, new IRI(`${EX}g`), new Literal(g)),
        new Triple(s, new IRI(`${EX}v`), new Literal(v, XSD_DECIMAL)),
      ]);
    }
    const q = new AlgebraTranslator().translate(
      new SPARQLParser().parse(
        `PREFIX ex: <${EX}> SELECT ?g (SUM(DISTINCT ?v) AS ?s) (AVG(DISTINCT ?v) AS ?a) WHERE { ?r ex:g ?g ; ex:v ?v } GROUP BY ?g HAVING (SUM(DISTINCT ?v) = 3)`,
      ),
    );
    const out = (await executor.executeAll(q)).map((b) => [
      (b.get("g") as { value: string }).value,
      Number((b.get("s") as { value: string }).value),
      Number((b.get("a") as { value: string }).value),
    ]);
    expect(out).toEqual([["a", 3, 1.5]]);
  });

  it("D3 — plain SUM / AVG still count duplicates", async () => {
    expect(await run("SUM(?v)")).toBe(4);
    expect(await run("AVG(?v)")).toBeCloseTo(4 / 3, 12);
    expect(await run("COUNT(DISTINCT ?v)")).toBe(2);
  });
});
