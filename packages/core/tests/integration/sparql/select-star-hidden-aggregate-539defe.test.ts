import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { AlgebraOptimizer } from "../../../src/infrastructure/sparql/algebra/AlgebraOptimizer";

const EX = "http://example.org/";

/**
 * Bug 539defe: SELECT * with an aggregate in HAVING (or ORDER BY) leaked the engine's own
 * __agg<N> variables into the answer. SELECT * with GROUP BY is rejected by the parser, so such
 * a level is the implicit group with no keys: it now projects no variable at all.
 * Revert-verify: the projection removed → H1, H2, H3, H5 red; H4 (SELECT * without grouping
 * keeps every variable) is the control.
 */
describe("SELECT * over a grouped level hides engine variables (bug 539defe)", () => {
  let executor: QueryExecutor;
  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await store.addAll([
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}l`), new Literal("Asset A")),
      new Triple(
        new IRI(`${EX}b`),
        new IRI(`${EX}l`),
        new Literal("Asset Bbb"),
      ),
    ]);
  });
  const names = async (q: string) => {
    const rows = await executor.executeAll(
      new AlgebraTranslator().translate(
        new SPARQLParser().parse(`PREFIX ex: <${EX}> ${q}`),
      ),
    );
    return {
      count: rows.length,
      vars: [
        ...new Set(rows.flatMap((r) => [...r.getBindings().keys()])),
      ].sort(),
    };
  };

  it("H1 — HAVING aggregate: one row, no __agg column", async () => {
    expect(
      await names("SELECT * WHERE { ?s ex:l ?l } HAVING (COUNT(*) > 0)"),
    ).toEqual({ count: 1, vars: [] });
  });

  it("H2 — two HAVING aggregates: still no engine column", async () => {
    expect(
      await names(
        'SELECT * WHERE { ?s ex:l ?l } HAVING (COUNT(*) > 0 && MAX(?l) != "")',
      ),
    ).toEqual({
      count: 1,
      vars: [],
    });
  });

  it("H3 — aggregate only in ORDER BY", async () => {
    const r = await names(
      "SELECT * WHERE { ?s ex:l ?l } ORDER BY DESC(COUNT(*))",
    );
    expect(r).toEqual({ count: 1, vars: [] });
  });

  it("H5 — through the optimiser (CLI query / plugin path): still one row, no engine column", async () => {
    const algebra = new AlgebraOptimizer().optimize(
      new AlgebraTranslator().translate(
        new SPARQLParser().parse(
          `PREFIX ex: <${EX}> SELECT * WHERE { ?s ex:l ?l } HAVING (COUNT(*) > 0)`,
        ),
      ),
    );
    const rows = await executor.executeAll(algebra);
    expect(rows).toHaveLength(1);
    expect([...rows[0].getBindings().keys()]).toEqual([]);
  });

  it("H4 — SELECT * without grouping keeps every variable", async () => {
    expect(await names("SELECT * WHERE { ?s ex:l ?l }")).toEqual({
      count: 2,
      vars: ["l", "s"],
    });
  });
});
