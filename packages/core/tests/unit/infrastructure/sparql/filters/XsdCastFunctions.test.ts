/**
 * ems__Bug ecb79d14 — XPath constructor casts of SPARQL 1.1 §17.5 that the engine did not know:
 * xsd:double, xsd:float, xsd:boolean, xsd:string. Before the fix every call left the variable unbound.
 * Driven through the real parser → algebra → executor, the same path as `exocortex-cli query`.
 */
import { InMemoryTripleStore } from "../../../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../../../src/domain/models/rdf/Literal";
import { SPARQLParser } from "../../../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../../../src/infrastructure/sparql/executors/QueryExecutor";

const XSD = "http://www.w3.org/2001/XMLSchema#";

describe("xsd constructor casts (ems__Bug ecb79d14)", () => {
  let executor: QueryExecutor;
  const parser = new SPARQLParser();
  const translator = new AlgebraTranslator();

  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    await store.add(new Triple(new IRI("http://example.org/s"), new IRI("http://example.org/n"),
      new Literal("7", new IRI(`${XSD}integer`))));
    executor = new QueryExecutor(store);
  });

  async function bind(expr: string): Promise<unknown> {
    const ast = parser.parse(`PREFIX xsd: <${XSD}>
      SELECT ?x WHERE { <http://example.org/s> <http://example.org/n> ?n . BIND(${expr} AS ?x) }`);
    const rows = await executor.executeAll(translator.translate(ast));
    expect(rows).toHaveLength(1);
    return rows[0].get("x");
  }

  function lit(v: unknown): { value: string; dt?: string } {
    expect(v).toBeInstanceOf(Literal);
    const l = v as Literal;
    return { value: l.value, dt: l.datatype?.value };
  }

  it("X1 xsd:double of a string literal", async () => {
    expect(lit(await bind('xsd:double("1.5")'))).toEqual({ value: "1.5", dt: `${XSD}double` });
  });

  it("X2 xsd:float of a string literal", async () => {
    expect(lit(await bind('xsd:float("2.5")'))).toEqual({ value: "2.5", dt: `${XSD}float` });
  });

  it("X3 xsd:double of an integer variable", async () => {
    expect(lit(await bind("xsd:double(?n)"))).toEqual({ value: "7", dt: `${XSD}double` });
  });

  it("X4 xsd:double result takes part in arithmetic", async () => {
    const v = await bind('xsd:double("1.5") + 1');
    expect(Number((v as Literal).value ?? v)).toBe(2.5);
  });

  it("X5 xsd:boolean of lexical forms", async () => {
    expect(await bind('xsd:boolean("true")')).toBe(true);
    expect(await bind('xsd:boolean("0")')).toBe(false);
  });

  it("X6 xsd:string of an integer variable — its lexical form", async () => {
    const v = await bind("xsd:string(?n)");
    expect(v instanceof Literal ? (v as Literal).value : v).toBe("7");
  });

  it("X7 invalid lexical form ⇒ cast error ⇒ unbound, not a partial number", async () => {
    expect(await bind('xsd:double("1.5abc")')).toBeUndefined();
    expect(await bind('xsd:boolean("yes")')).toBeUndefined();
  });

  it("X8 special values of the double lexical space", async () => {
    expect(lit(await bind('xsd:double("INF")')).value).toBe("INF");
    expect(lit(await bind('xsd:double("-INF")')).value).toBe("-INF");
    expect(lit(await bind('xsd:double("NaN")')).value).toBe("NaN");
  });

  it("X10 xsd:float compares with a number by value, like xsd:double", async () => {
    const eq = await bind('IF(xsd:float("2.5") = 2.5, "eq", "ne")');
    expect(eq instanceof Literal ? (eq as Literal).value : eq).toBe("eq");
    const ne = await bind('IF(xsd:float("2.5") != 3, "ne", "eq")');
    expect(ne instanceof Literal ? (ne as Literal).value : ne).toBe("ne");
  });

  it("X11 overflow is spelled INF, negative zero keeps its sign, INF orders above numbers", async () => {
    expect(lit(await bind('xsd:double("1e400")')).value).toBe("INF");
    expect(lit(await bind('xsd:double("-1e400")')).value).toBe("-INF");
    expect(lit(await bind('xsd:double("-0")')).value).toBe("-0");
    const gt = await bind('IF(xsd:double("INF") > 1, "gt", "no")');
    expect(gt instanceof Literal ? (gt as Literal).value : gt).toBe("gt");
    const lt = await bind('IF(xsd:double("-INF") < -1, "lt", "no")');
    expect(lt instanceof Literal ? (lt as Literal).value : lt).toBe("lt");
  });

  it("X9 control: xsd:decimal and xsd:integer unchanged", async () => {
    expect(lit(await bind('xsd:decimal("1.5")'))).toEqual({ value: "1.5", dt: `${XSD}decimal` });
    expect(lit(await bind('xsd:integer("7")'))).toEqual({ value: "7", dt: `${XSD}integer` });
  });
});
