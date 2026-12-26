import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { AlgebraOptimizer } from "../../../src/infrastructure/sparql/algebra/AlgebraOptimizer";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";
const XSD = "http://www.w3.org/2001/XMLSchema#";

/**
 * Bug da2d78ac: GROUP BY keyed a group by the term's TEXT, so different RDF terms with the same
 * text (1 and "1", an IRI and its string, "x"@en and "x"@de) fell into one group. A group is the
 * solutions with the same TERM (SPARQL 1.1 §18.5). Revert-verify: the text key → K1, K2, K3 red;
 * K4–K7 are controls (equal terms still group together).
 */
describe("GROUP BY keys by RDF term, not by text (bug da2d78ac)", () => {
  let executor: QueryExecutor;
  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await store.addAll([
      new Triple(
        new IRI(`${EX}d`),
        new IRI(`${EX}t`),
        new Literal("x", undefined, "en"),
      ),
      new Triple(
        new IRI(`${EX}e`),
        new IRI(`${EX}t`),
        new Literal("x", undefined, "de"),
      ),
      new Triple(
        new IRI(`${EX}f`),
        new IRI(`${EX}u`),
        new Literal("x", undefined, "en"),
      ),
      new Triple(
        new IRI(`${EX}g`),
        new IRI(`${EX}u`),
        new Literal("x", undefined, "EN"),
      ),
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}l`), new Literal("x")),
      new Triple(
        new IRI(`${EX}b`),
        new IRI(`${EX}l`),
        new Literal("x", new IRI(`${XSD}string`)),
      ),
      new Triple(
        new IRI(`${EX}c`),
        new IRI(`${EX}n`),
        new Literal("1", new IRI(`${XSD}integer`)),
      ),
    ]);
  });
  const counts = async (q: string, optimise = false) => {
    let algebra = new AlgebraTranslator().translate(
      new SPARQLParser().parse(`PREFIX ex: <${EX}> ${q}`),
    );
    if (optimise) algebra = new AlgebraOptimizer().optimize(algebra);
    const rows = await executor.executeAll(algebra);
    return rows.map((r) => Number((r.get("n") as Literal).value)).sort();
  };

  it('K1 — the number 1 and the string "1" are two groups', async () => {
    expect(
      await counts(
        'SELECT ?v (COUNT(*) AS ?n) WHERE { VALUES ?v { 1 "1" } } GROUP BY ?v',
      ),
    ).toEqual([1, 1]);
  });

  it("K2 — an IRI and the string of its text are two groups (also through the optimiser)", async () => {
    for (const optimise of [false, true]) {
      expect(
        await counts(
          'SELECT ?v (COUNT(*) AS ?n) WHERE { VALUES ?v { <https://x.y/z> "https://x.y/z" } } GROUP BY ?v',
          optimise,
        ),
      ).toEqual([1, 1]);
    }
  });

  it("K3 — the same text with different language tags is two groups", async () => {
    expect(
      await counts(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { ?s ex:t ?v } GROUP BY ?v",
      ),
    ).toEqual([1, 1]);
  });

  it("K4 — a plain literal and xsd:string with the same text are one group", async () => {
    expect(
      await counts(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { ?s ex:l ?v } GROUP BY ?v",
      ),
    ).toEqual([2]);
  });

  it("K5 — a stored integer and the computed number 1 are one group", async () => {
    expect(
      await counts(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { { ?s ex:n ?v } UNION { BIND(0 + 1 AS ?v) } } GROUP BY ?v",
      ),
    ).toEqual([2]);
  });

  it("K6 — language tags differing only in case are one group", async () => {
    expect(
      await counts(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { ?s ex:u ?v } GROUP BY ?v",
      ),
    ).toEqual([2]);
  });

  it("K7 — equal values still group together", async () => {
    expect(
      await counts(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { VALUES ?v { 1 1 2 } } GROUP BY ?v",
      ),
    ).toEqual([1, 2]);
  });
});
