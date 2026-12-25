import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";

/**
 * Bug 38328fc: GROUP BY (expr AS ?k) did not group — every solution fell into one group and
 * ?k stayed unbound. The key expression is now evaluated before grouping. Revert-verify: the
 * extend removed (expression keys dropped) → E1–E5 red; E6 (a plain variable key) is the
 * control.
 */
describe("GROUP BY an expression groups by its value (bug 38328fc)", () => {
  let executor: QueryExecutor;

  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    let i = 0;
    for (const l of ["apple", "avocado", "banana", "blueberry", "cherry"]) {
      await store.addAll([new Triple(new IRI(`${EX}s${i++}`), new IRI(`${EX}l`), new Literal(l))]);
    }
  });
  const rows = async (sparql: string, cols: string[]) => {
    const parsed = new SPARQLParser().parse(`PREFIX ex: <${EX}> ${sparql}`);
    const out = await executor.executeAll(new AlgebraTranslator().translate(parsed));
    return out
      .map((b) =>
        cols.map((c) => {
          const v = b.get(c) as unknown;
          if (v === undefined || v === null) return null;
          return typeof v === "object" ? String((v as { value: unknown }).value) : String(v);
        }),
      )
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  };

  it("E1 — (expr AS ?k) groups by the value and binds ?k", async () => {
    expect(
      await rows("SELECT ?k (COUNT(*) AS ?n) WHERE { ?s ex:l ?l } GROUP BY (SUBSTR(STR(?l), 1, 1) AS ?k)", ["k", "n"]),
    ).toEqual([["a", "2"], ["b", "2"], ["c", "1"]]);
  });

  it("E2 — a bare expression key groups too", async () => {
    const out = await rows("SELECT (COUNT(*) AS ?n) WHERE { ?s ex:l ?l } GROUP BY (STRLEN(?l))", ["n"]);
    // lengths: apple 5, avocado 7, banana 6, blueberry 9, cherry 6 → groups {5:1, 6:2, 7:1, 9:1}
    expect(out.map((r) => r[0]).sort()).toEqual(["1", "1", "1", "2"]);
  });

  it("E3 — HAVING sees the expression groups", async () => {
    expect(
      await rows(
        "SELECT ?k WHERE { ?s ex:l ?l } GROUP BY (SUBSTR(STR(?l), 1, 1) AS ?k) HAVING (COUNT(*) > 1)",
        ["k"],
      ),
    ).toEqual([["a"], ["b"]]);
  });

  it("E4 — inside a subquery", async () => {
    expect(
      await rows(
        "SELECT ?k ?n WHERE { { SELECT ?k (COUNT(*) AS ?n) WHERE { ?s ex:l ?l } GROUP BY (SUBSTR(STR(?l), 1, 1) AS ?k) } FILTER(?n = 1) }",
        ["k", "n"],
      ),
    ).toEqual([["c", "1"]]);
  });

  it("E5 — ASK with an expression key and HAVING", async () => {
    const ask = (q: string) =>
      executor.executeAsk(
        new AlgebraTranslator().translate(new SPARQLParser().parse(`PREFIX ex: <${EX}> ${q}`)) as Parameters<
          QueryExecutor["executeAsk"]
        >[0],
      );
    // groups a:2, b:2, c:1 — one group has a single member, none has three.
    expect(await ask("ASK { ?s ex:l ?l } GROUP BY (SUBSTR(STR(?l), 1, 1) AS ?k) HAVING (COUNT(*) = 1)")).toBe(true);
    expect(await ask("ASK { ?s ex:l ?l } GROUP BY (SUBSTR(STR(?l), 1, 1) AS ?k) HAVING (COUNT(*) = 3)")).toBe(false);
  });

  it("E6 — a variable key behaves as before", async () => {
    expect(
      await rows("SELECT ?k (COUNT(*) AS ?n) WHERE { ?s ex:l ?l BIND(SUBSTR(STR(?l), 1, 1) AS ?k) } GROUP BY ?k", ["k", "n"]),
    ).toEqual([["a", "2"], ["b", "2"], ["c", "1"]]);
  });
});
