import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { CustomAggregateRegistry } from "../../../src/infrastructure/sparql/aggregates/CustomAggregateRegistry";

const EX = "http://example.org/";
const AGG = "https://exocortex.my/ontology/agg#";
const XSD_DECIMAL = new IRI("http://www.w3.org/2001/XMLSchema#decimal");

/**
 * Bug c53550cd: agg: aggregates ignored DISTINCT — agg:median(DISTINCT ?v) over {1, 1, 2}
 * answered 1. DISTINCT now dedups values (pairs, for two-argument aggregates) before step.
 * Revert-verify: drop the dedup → C1, C2 red; key the pair by its first column only → C2
 * red; C3 (no DISTINCT keeps duplicates) is the control.
 */
describe("agg: aggregates honour DISTINCT (bug c53550cd)", () => {
  let executor: QueryExecutor;

  const seed = async (rows: Array<[string, string]>) => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    let i = 0;
    for (const [x, y] of rows) {
      const s = new IRI(`${EX}r${i++}`);
      await store.addAll([
        new Triple(s, new IRI(`${EX}x`), new Literal(x, XSD_DECIMAL)),
        new Triple(s, new IRI(`${EX}y`), new Literal(y, XSD_DECIMAL)),
      ]);
    }
  };
  const run = async (fn: string) => {
    const q = new AlgebraTranslator().translate(
      new SPARQLParser().parse(
        `PREFIX ex: <${EX}> PREFIX agg: <${AGG}> SELECT (${fn} AS ?r) WHERE { ?s ex:x ?x ; ex:y ?y }`,
      ),
    );
    return Number(((await executor.executeAll(q))[0].get("r") as { value: string }).value);
  };

  it("C1 — agg:median(DISTINCT) takes each value once", async () => {
    await seed([["1", "0"], ["1", "0"], ["2", "0"]]);
    expect(await run("agg:median(DISTINCT ?x)")).toBe(1.5);
  });

  it("C2 — a two-argument aggregate dedups by the PAIR, not by one column", async () => {
    // (1,1) twice and (1,3): by pair → slope over {(1,1),(1,3),(2,2)}; by x alone → (1,3) lost.
    await seed([["1", "1"], ["1", "1"], ["1", "3"], ["2", "2"]]);
    // Pairs {(1,1),(1,3),(2,2)}: x̄=4/3, ȳ=2, Sxy=0, slope 0.
    expect(await run("agg:slope(DISTINCT ?x, ?y)")).toBeCloseTo(0, 12);
    // Without DISTINCT the duplicate (1,1) counts: slope ≠ 0.
    expect(await run("agg:slope(?x, ?y)")).not.toBeCloseTo(0, 6);
  });

  it("C4 — an unbound value and the literal \"null\" are distinct (review of PR #4787)", async () => {
    const SPY = "http://example.org/spy";
    const seenBySpy: unknown[] = [];
    CustomAggregateRegistry.getInstance().register(SPY, {
      init: () => ({}),
      step: (_state, value) => {
        seenBySpy.push(value);
      },
      finalize: () => new Literal(String(seenBySpy.length)),
    });
    try {
      const store = new InMemoryTripleStore();
      executor = new QueryExecutor(store);
      await store.addAll([
        new Triple(new IRI(`${EX}a`), new IRI(`${EX}k`), new Literal("1")),
        new Triple(new IRI(`${EX}b`), new IRI(`${EX}k`), new Literal("2")),
        new Triple(new IRI(`${EX}b`), new IRI(`${EX}v`), new Literal("null")),
      ]);
      const q = new AlgebraTranslator().translate(
        new SPARQLParser().parse(
          `PREFIX ex: <${EX}> SELECT (<${SPY}>(DISTINCT ?v) AS ?r) WHERE { ?s ex:k ?k OPTIONAL { ?s ex:v ?v } } ORDER BY ?k`,
        ),
      );
      await executor.executeAll(q);
      expect(seenBySpy).toHaveLength(2);
    } finally {
      CustomAggregateRegistry.getInstance().unregister(SPY);
    }
  });

  it("C3 — without DISTINCT duplicates still count", async () => {
    await seed([["1", "0"], ["1", "0"], ["2", "0"]]);
    expect(await run("agg:median(?x)")).toBe(1);
  });
});
