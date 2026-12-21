/**
 * ems__Bug 2da02a2a — an aggregate whose argument is a function or cast (not a variable) summed
 * to 0: SUM(xsd:decimal(?v)) evaluated each value to a Literal object, computeSum parsed
 * String(literal) (`"1.5"^^<…>`) as NaN and dropped it. Driven through parser → algebra → executor.
 */
import { InMemoryTripleStore } from "../../../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Literal } from "../../../../../src/domain/models/rdf/Literal";
import { SPARQLParser } from "../../../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../../../src/infrastructure/sparql/executors/QueryExecutor";

const XSD = "http://www.w3.org/2001/XMLSchema#";

describe("aggregate over a function argument (ems__Bug 2da02a2a)", () => {
  const parser = new SPARQLParser();
  const translator = new AlgebraTranslator();

  async function one(select: string): Promise<Record<string, string>> {
    const executor = new QueryExecutor(new InMemoryTripleStore());
    const ast = parser.parse(`PREFIX xsd: <${XSD}>
      SELECT ${select} WHERE { VALUES ?v { "1.5" "2.5" "6" } }`);
    const rows = await executor.executeAll(translator.translate(ast));
    expect(rows).toHaveLength(1);
    const out: Record<string, string> = {};
    for (const name of select.match(/\?\w+(?=\))/g) ?? []) {
      const v = rows[0].get(name.slice(1));
      out[name.slice(1)] = v instanceof Literal ? v.value : String(v);
    }
    return out;
  }

  it("A1 SUM of a cast", async () => {
    expect((await one("(SUM(xsd:decimal(?v)) AS ?s)")).s).toBe("10");
  });

  it("A2 AVG of a cast", async () => {
    expect(Number((await one("(AVG(xsd:double(?v)) AS ?a)")).a)).toBeCloseTo(10 / 3);
  });

  it("A3 control: SUM of arithmetic over a cast (arithmetic yields a JS number)", async () => {
    expect((await one("(SUM(xsd:decimal(?v) * 2) AS ?s)")).s).toBe("20");
  });

  it("A4 GROUP_CONCAT of a cast is the lexical forms, not N-Triples", async () => {
    const parts = (await one('(GROUP_CONCAT(xsd:decimal(?v); SEPARATOR=",") AS ?g)')).g.split(",").sort();
    expect(parts).toEqual(["1.5", "2.5", "6"]);
  });

  it("A6 HAVING over SUM of a cast keeps the group", async () => {
    const executor = new QueryExecutor(new InMemoryTripleStore());
    const ast = parser.parse(`PREFIX xsd: <${XSD}>
      SELECT (SUM(xsd:decimal(?v)) AS ?s) WHERE { VALUES ?v { "1.5" "2.5" "6" } } HAVING (SUM(xsd:decimal(?v)) > 3)`);
    const rows = await executor.executeAll(translator.translate(ast));
    expect(rows).toHaveLength(1);
    expect((rows[0].get("s") as Literal).value).toBe("10");
  });

  it("A7 SUM over dateTime casts is not the sum of their years", async () => {
    const executor = new QueryExecutor(new InMemoryTripleStore());
    const ast = parser.parse(`PREFIX xsd: <${XSD}>
      SELECT (SUM(xsd:dateTime(?d)) AS ?s) WHERE { VALUES ?d { "2026-01-01T00:00:00" "2023-05-05T00:00:00" } }`);
    const rows = await executor.executeAll(translator.translate(ast));
    expect((rows[0].get("s") as Literal).value).toBe("0");
  });

  it("A5 control: SUM of a variable is unchanged", async () => {
    expect((await one("(SUM(?v) AS ?s)")).s).toBe("10");
  });
});
