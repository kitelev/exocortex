import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { AlgebraOptimizer } from "../../../src/infrastructure/sparql/algebra/AlgebraOptimizer";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";

/**
 * Bug 2f27f300: HAVING (COUNT(?l) IN (1, 2)) passed no group — the IN list was dropped — and an
 * aggregate inside a function call (xsd:integer(COUNT(*)) = 2) failed with "Unsupported
 * expression structure". Revert-verify: on origin/main H1, H2, H3, H4, H6 red; H5 (plain
 * comparison) is the control.
 */
describe("HAVING with IN and with an aggregate inside a function call (bug 2f27f300)", () => {
  let executor: QueryExecutor;
  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await store.addAll([
      new Triple(
        new IRI(`${EX}a`),
        new IRI(`${EX}l`),
        new Literal("Asset One"),
      ),
      new Triple(
        new IRI(`${EX}b`),
        new IRI(`${EX}l`),
        new Literal("Asset Two"),
      ),
      new Triple(
        new IRI(`${EX}b`),
        new IRI(`${EX}l`),
        new Literal("Asset Two bis"),
      ),
    ]);
  });
  const rows = async (q: string, optimise = false) => {
    let algebra = new AlgebraTranslator().translate(
      new SPARQLParser().parse(
        `PREFIX ex: <${EX}> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ${q}`,
      ),
    );
    if (optimise) algebra = new AlgebraOptimizer().optimize(algebra);
    return executor.executeAll(algebra);
  };
  const subjects = async (q: string, optimise = false) =>
    (await rows(q, optimise))
      .map((r) => String((r.get("s") as IRI).value))
      .sort();

  it("H1 — HAVING (COUNT IN (1, 2)) keeps the groups whose count is in the list", async () => {
    expect(
      await subjects(
        "SELECT ?s WHERE { ?s ex:l ?l } GROUP BY ?s HAVING (COUNT(?l) IN (1, 2))",
      ),
    ).toEqual([`${EX}a`, `${EX}b`]);
    expect(
      await subjects(
        "SELECT ?s WHERE { ?s ex:l ?l } GROUP BY ?s HAVING (COUNT(?l) IN (2))",
      ),
    ).toEqual([`${EX}b`]);
  });

  it("H2 — HAVING (COUNT NOT IN (…)) keeps the others (also through the optimiser)", async () => {
    for (const optimise of [false, true]) {
      expect(
        await subjects(
          "SELECT ?s WHERE { ?s ex:l ?l } GROUP BY ?s HAVING (COUNT(?l) NOT IN (2))",
          optimise,
        ),
      ).toEqual([`${EX}a`]);
    }
  });

  it("H3 — an aggregate inside the IN list is collected too", async () => {
    expect(
      await subjects(
        "SELECT ?s WHERE { ?s ex:l ?l } GROUP BY ?s HAVING (2 IN (COUNT(?l)))",
      ),
    ).toEqual([`${EX}b`]);
  });

  it("H4 — an aggregate inside a function call: xsd:integer(COUNT(*)) = 2", async () => {
    expect(
      await subjects(
        "SELECT ?s WHERE { ?s ex:l ?l } GROUP BY ?s HAVING (xsd:integer(COUNT(*)) = 2)",
      ),
    ).toEqual([`${EX}b`]);
    const r = await rows(
      "SELECT (COUNT(*) AS ?n) WHERE { ?s ex:l ?l } HAVING (xsd:integer(COUNT(*)) = 3)",
    );
    expect(r).toHaveLength(1);
  });

  it("H5 — a plain comparison in HAVING is unchanged", async () => {
    expect(
      await subjects(
        "SELECT ?s WHERE { ?s ex:l ?l } GROUP BY ?s HAVING (COUNT(?l) = 1)",
      ),
    ).toEqual([`${EX}a`]);
  });

  it("H7 — SELECT expressions: IN without aggregates, IN over an aggregate, an aggregate inside a function call", async () => {
    const t = (
      await rows(
        "SELECT ?s (COUNT(?l) IN (1) AS ?one) WHERE { ?s ex:l ?l } GROUP BY ?s ORDER BY ?s",
      )
    ).map((r) =>
      String(
        (r.get("one") as unknown as { value?: unknown })?.value ?? r.get("one"),
      ),
    );
    expect(t).toEqual(["true", "false"]);
    const plain = await rows(
      'SELECT (?l IN ("Asset One") AS ?t) WHERE { ?s ex:l ?l }',
    );
    expect(plain.map((r) => String(r.get("t"))).sort()).toEqual([
      "false",
      "false",
      "true",
    ]);
    const n = await rows(
      "SELECT (xsd:integer(COUNT(*)) AS ?n) WHERE { ?s ex:l ?l }",
    );
    expect(n).toHaveLength(1);
    expect(
      Number(
        String(
          (n[0].get("n") as unknown as { value?: unknown })?.value ??
            n[0].get("n"),
        ),
      ),
    ).toBe(3);
  });

  it("H6 — ASK takes the same HAVING", async () => {
    const ask = (q: string) =>
      executor.executeAsk(
        new AlgebraTranslator().translate(
          new SPARQLParser().parse(
            `PREFIX ex: <${EX}> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ${q}`,
          ),
        ) as never,
      );
    expect(
      await ask("ASK { ?s ex:l ?l } GROUP BY ?s HAVING (COUNT(?l) IN (2))"),
    ).toBe(true);
    expect(
      await ask(
        "ASK { ?s ex:l ?l } GROUP BY ?s HAVING (xsd:integer(COUNT(?l)) = 5)",
      ),
    ).toBe(false);
  });
});
