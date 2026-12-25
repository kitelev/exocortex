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
 * Bug 5108e43: SUM over xsd:integer values answered xsd:decimal ("49"^^xsd:decimal for 42 + 7).
 * SPARQL 1.1 §18.5.1.3 adds by op:numeric-add, so integers stay integer. Revert-verify: the
 * integer branch removed → I1, I2 red; the type check accepting any literal → I3 red; I4 (an
 * unsafe-integer sum stays decimal) and I5 (AVG stays decimal) are controls.
 */
describe("SUM keeps xsd:integer for integer values (bug 5108e43)", () => {
  let executor: QueryExecutor;
  const seed = async (values: Array<[string, string]>) => {
    const store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    let i = 0;
    for (const [v, t] of values) {
      await store.addAll([new Triple(new IRI(`${EX}s${i++}`), new IRI(`${EX}v`), new Literal(v, new IRI(XSD + t)))]);
    }
  };
  const run = async (fn: string) => {
    const q = new AlgebraTranslator().translate(
      new SPARQLParser().parse(`PREFIX ex: <${EX}> SELECT (${fn} AS ?r) WHERE { ?s ex:v ?v }`),
    );
    const r = (await executor.executeAll(q))[0].get("r") as { value: string; datatype?: { value: string } };
    return [r.value, r.datatype?.value];
  };

  it("I1 — SUM of xsd:integer values is xsd:integer", async () => {
    await seed([["42", "integer"], ["7", "integer"]]);
    expect(await run("SUM(?v)")).toEqual(["49", XSD + "integer"]);
  });

  it("I2 — derived integer types (int, long, nonNegativeInteger) count as integer", async () => {
    await seed([["1", "int"], ["2", "long"], ["3", "nonNegativeInteger"]]);
    expect(await run("SUM(?v)")).toEqual(["6", XSD + "integer"]);
  });

  it("I3 — one decimal value makes the sum decimal", async () => {
    await seed([["1", "integer"], ["2", "decimal"]]);
    expect(await run("SUM(?v)")).toEqual(["3", XSD + "decimal"]);
  });

  it("I4 — a sum beyond the safe-integer range stays decimal", async () => {
    await seed([["9007199254740991", "integer"], ["2", "integer"]]);
    expect((await run("SUM(?v)"))[1]).toBe(XSD + "decimal");
  });

  it("I6 — SUM(DISTINCT) of integers is xsd:integer", async () => {
    await seed([["5", "integer"], ["5", "integer"], ["3", "integer"]]);
    expect(await run("SUM(DISTINCT ?v)")).toEqual(["8", XSD + "integer"]);
  });

  it("I7 — an ill-formed xsd:integer lexical form keeps the sum decimal (review of PR #4788)", async () => {
    for (const bad of ["abc", "1.5", "1e2"]) {
      await seed([[bad, "integer"], ["5", "integer"]]);
      expect([bad, (await run("SUM(?v)"))[1]]).toEqual([bad, XSD + "decimal"]);
    }
  });

  it("I8 — an inexact running sum stays decimal (9007199254740991 + 2 − 2)", async () => {
    await seed([["9007199254740991", "integer"], ["2", "integer"], ["-2", "integer"]]);
    expect((await run("SUM(?v)"))[1]).toBe(XSD + "decimal");
  });

  it("I5 — AVG of integers stays decimal", async () => {
    await seed([["1", "integer"], ["2", "integer"]]);
    expect(await run("AVG(?v)")).toEqual(["1.5", XSD + "decimal"]);
  });
});
