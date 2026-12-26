import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";

const EX = "http://example.org/";
const XSD = "http://www.w3.org/2001/XMLSchema#";

/**
 * Bug fc7c54c7: a GROUP BY key computed as 0, false or "" (an engine JS value) was taken for
 * "unbound": it shared the unbound group and its value was dropped from the row. Revert-verify:
 * the truthy checks back → F1, F2, F3 red; F4 (unbound alone) is the control.
 */
describe('GROUP BY: 0, false and "" are bound keys (bug fc7c54c7)', () => {
  let executor: QueryExecutor;
  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    const int = (v: string) => new Literal(v, new IRI(`${XSD}integer`));
    await store.addAll([
      new Triple(new IRI(`${EX}a`), new IRI(`${EX}w`), int("1")),
      new Triple(new IRI(`${EX}b`), new IRI(`${EX}w`), int("2")),
      new Triple(new IRI(`${EX}c`), new IRI(`${EX}z`), int("5")),
      new Triple(new IRI(`${EX}d`), new IRI(`${EX}z`), int("6")),
    ]);
  });
  const groups = async (q: string) => {
    const rows = await executor.executeAll(
      new AlgebraTranslator().translate(
        new SPARQLParser().parse(`PREFIX ex: <${EX}> ${q}`),
      ),
    );
    return rows
      .map((r) => {
        const v = r.get("v");
        const shown =
          v === undefined
            ? "UNBOUND"
            : v instanceof Literal
              ? v.value
              : String(v);
        return `${shown}:${(r.get("n") as Literal).value}`;
      })
      .sort();
  };

  it("F1 — a computed false is its own group and keeps its value", async () => {
    expect(
      await groups(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { ?s ex:w ?w } GROUP BY (?w > 1 AS ?v)",
      ),
    ).toEqual(["false:1", "true:1"]);
  });

  it("F2 — a computed 0 does not merge with unbound solutions", async () => {
    expect(
      await groups(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { { ?s ex:w ?w BIND(?w - 1 AS ?v) } UNION { ?s ex:z ?z } } GROUP BY ?v",
      ),
    ).toEqual(["0:1", "1:1", "UNBOUND:2"]);
  });

  it("F3 — a computed empty string does not merge with unbound solutions", async () => {
    const r = await groups(
      'SELECT ?v (COUNT(*) AS ?n) WHERE { { ?s ex:w ?w BIND(SUBSTR("abc", 9) AS ?v) } UNION { ?s ex:z ?z } } GROUP BY ?v',
    );
    expect(r).toHaveLength(2);
    expect(r).toContain("UNBOUND:2");
  });

  it("F4 — unbound solutions alone still form one group", async () => {
    expect(
      await groups(
        "SELECT ?v (COUNT(*) AS ?n) WHERE { ?s ex:z ?z OPTIONAL { ?s ex:nope ?v } } GROUP BY ?v",
      ),
    ).toEqual(["UNBOUND:2"]);
  });
});
