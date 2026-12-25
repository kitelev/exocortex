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
 * Bug 91bed780: GROUP_CONCAT of a group with no value answered a single space instead of the
 * empty string (SPARQL 1.1 §18.5.1.7), and SEPARATOR="" joined with a space. Revert-verify:
 * the old line (`separator || " "`, `concat || " "`) → G1, G2, G3, G5 red; G4 (non-empty group,
 * default separator) is the control.
 */
describe("GROUP_CONCAT: empty group and empty separator (bug 91bed780)", () => {
  let executor: QueryExecutor;
  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    await store.addAll([
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}l`), new Literal("x")),
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}l`), new Literal("y")),
    ]);
  });
  const text = (v: unknown) => (v instanceof Literal ? v.value : String(v));
  const run = async (q: string, optimise = false) => {
    let algebra = new AlgebraTranslator().translate(
      new SPARQLParser().parse(`PREFIX ex: <${EX}> ${q}`),
    );
    if (optimise) algebra = new AlgebraOptimizer().optimize(algebra);
    return executor.executeAll(algebra);
  };

  it("G1 — a group without values gives the empty string", async () => {
    const rows = await run(
      "SELECT ?s (GROUP_CONCAT(?nope) AS ?g) WHERE { ?s ex:l ?l OPTIONAL { ?s ex:z ?nope } } GROUP BY ?s",
    );
    expect(rows).toHaveLength(1);
    expect(text(rows[0].get("g"))).toBe("");
  });

  it("G2 — the implicit group over no match gives one row with the empty string", async () => {
    const rows = await run(
      "SELECT (GROUP_CONCAT(?nope) AS ?g) WHERE { ?s ex:z ?nope }",
    );
    expect(rows).toHaveLength(1);
    expect(text(rows[0].get("g"))).toBe("");
  });

  it('G3 — the empty result compares equal to "" and has length 0', async () => {
    const rows = await run(
      'SELECT (STRLEN(GROUP_CONCAT(?nope)) AS ?n) (GROUP_CONCAT(?nope) = "" AS ?eq) WHERE { ?s ex:l ?l OPTIONAL { ?s ex:z ?nope } }',
    );
    expect(Number(text(rows[0].get("n")))).toBe(0);
    expect(text(rows[0].get("eq"))).toBe("true");
  });

  it("G4 — a non-empty group keeps the default single-space separator and xsd:string", async () => {
    const rows = await run(
      "SELECT (GROUP_CONCAT(?l) AS ?g) WHERE { ?s ex:l ?l }",
    );
    const g = rows[0].get("g") as Literal;
    expect(g).toBeInstanceOf(Literal);
    expect(g.value.split(" ").sort()).toEqual(["x", "y"]);
    expect(g.datatype?.value).toBe("http://www.w3.org/2001/XMLSchema#string");
  });

  it('G5 — SEPARATOR="" joins with nothing (also through the optimiser)', async () => {
    for (const optimise of [false, true]) {
      const rows = await run(
        'SELECT (GROUP_CONCAT(?l; SEPARATOR="") AS ?g) WHERE { ?s ex:l ?l }',
        optimise,
      );
      expect(["xy", "yx"]).toContain(text(rows[0].get("g")));
    }
  });
});
