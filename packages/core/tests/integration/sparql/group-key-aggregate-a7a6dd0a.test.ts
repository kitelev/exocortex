import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";
const translate = (q: string) =>
  new AlgebraTranslator().translate(
    new SPARQLParser().parse(`PREFIX ex: <${EX}> ${q}`),
  );
const MESSAGE = "GROUP BY: an aggregate is not allowed in a grouping key";

/**
 * Bug a7a6dd0a (second half): an aggregate inside a GROUP BY key is not allowed (SPARQL 1.1
 * §11.2), but the translator answered with a parser-level "Unsupported expression structure".
 * It now names the cause. Revert-verify: the guard removed → A1, A2, A3 red; A4 (a key
 * without an aggregate) and A5 (an aggregate inside EXISTS's subquery) are controls.
 */
describe("GROUP BY key with an aggregate is refused with its cause (bug a7a6dd0a)", () => {
  it("A1 — GROUP BY (COUNT(?l) AS ?k)", () => {
    expect(() =>
      translate("SELECT ?k WHERE { ?s ex:l ?l } GROUP BY (COUNT(?l) AS ?k)"),
    ).toThrow(MESSAGE);
  });

  it("A2 — an aggregate nested in a function of the key", () => {
    expect(() =>
      translate("SELECT ?k WHERE { ?s ex:l ?l } GROUP BY (STR(MAX(?l)) AS ?k)"),
    ).toThrow(MESSAGE);
  });

  it("A3 — an aggregate inside an IN list of the key", () => {
    expect(() =>
      translate(
        "SELECT ?k WHERE { ?s ex:l ?l } GROUP BY (?l IN (MIN(?l)) AS ?k)",
      ),
    ).toThrow(MESSAGE);
  });

  it("A4 — a key without an aggregate still groups", async () => {
    const store = new InMemoryTripleStore();
    await store.addAll([
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}l`), new Literal("ab")),
      new Triple(new IRI(`${EX}b`), new IRI(`${EX}l`), new Literal("ac")),
    ]);
    const rows = await new QueryExecutor(store).executeAll(
      translate(
        "SELECT ?k (COUNT(*) AS ?n) WHERE { ?s ex:l ?l } GROUP BY (SUBSTR(?l, 1, 1) AS ?k)",
      ),
    );
    expect(rows).toHaveLength(1);
  });

  it("A5 — an aggregate inside EXISTS's subquery is not the key's own", () => {
    expect(() =>
      translate(
        "SELECT ?k WHERE { ?s ex:l ?l } GROUP BY (EXISTS { { SELECT (COUNT(?x) AS ?c) WHERE { ?x ex:l ?y } } } AS ?k)",
      ),
    ).not.toThrow();
  });
});
