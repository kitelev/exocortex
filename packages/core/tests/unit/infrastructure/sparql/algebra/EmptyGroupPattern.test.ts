/**
 * ems__Bug 38f11cb4 — an empty group pattern is one empty solution (SPARQL 1.1 §18.2.2), at the
 * top level and nested. Before the fix the translator refused all nine forms below.
 */
import { InMemoryTripleStore } from "../../../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Literal } from "../../../../../src/domain/models/rdf/Literal";
import { SPARQLParser } from "../../../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../../../src/infrastructure/sparql/executors/QueryExecutor";

const parser = new SPARQLParser();
const translator = new AlgebraTranslator();

async function rows(query: string) {
  const executor = new QueryExecutor(new InMemoryTripleStore());
  return executor.executeAll(translator.translate(parser.parse(query)));
}

describe("empty group pattern (ems__Bug 38f11cb4)", () => {
  it.each([
    ["E1 SELECT … WHERE {}", "SELECT (1 AS ?x) WHERE {}"],
    ["E2 SELECT … {} (no WHERE keyword)", "SELECT (1 AS ?x) {}"],
    ["E3 nested { }", "SELECT (1 AS ?x) WHERE { { } }"],
    ["E4 OPTIONAL { }", "SELECT (1 AS ?x) WHERE { VALUES ?one { 1 } OPTIONAL { } }"],
    ["E5 MINUS { }", "SELECT (1 AS ?x) WHERE { VALUES ?one { 1 } MINUS { } }"],
    ["E6 UNION { } adds one empty solution", "SELECT (1 AS ?x) WHERE { { VALUES ?one { 1 } } UNION { } }"],
    ["E7 FILTER EXISTS { }", "SELECT (1 AS ?x) WHERE { VALUES ?one { 1 } FILTER EXISTS { } }"],
  ])("%s", async (_name, query) => {
    const result = await rows(query);
    expect(result.length).toBe(_name.startsWith("E6") ? 2 : 1);
    for (const r of result) {
      const x = r.get("x");
      expect(x instanceof Literal ? x.value : String(x)).toBe("1");
    }
  });

  it("E10 MINUS { } that opens the group removes nothing", async () => {
    expect(await rows("SELECT (1 AS ?x) WHERE { MINUS { } }")).toHaveLength(1);
  });

  it("E11 FILTER NOT EXISTS { } removes every solution", async () => {
    expect(await rows("SELECT (1 AS ?x) WHERE { VALUES ?one { 1 } FILTER NOT EXISTS { } }")).toHaveLength(0);
  });

  it("E8 SELECT * WHERE {} is one solution with no bindings", async () => {
    const result = await rows("SELECT * WHERE {}");
    expect(result).toHaveLength(1);
  });

  it("E9 CONSTRUCT … WHERE {} instantiates the template once", async () => {
    const executor = new QueryExecutor(new InMemoryTripleStore());
    const op = translator.translate(parser.parse("CONSTRUCT { <urn:a> <urn:b> 1 } WHERE {}"));
    const triples = await executor.executeConstruct(op as never);
    expect(triples).toHaveLength(1);
  });
});
