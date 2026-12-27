/**
 * ems__Bug e739587b — BNODE, STRDT and STRLANG (SPARQL 1.1 §17.4.2.9, §17.4.3.12, §17.4.3.13)
 * had implementations but no registry entry: every call left the projected variable unbound.
 * Driven through the real parser → algebra → executor, the same path as `exocortex-cli query`.
 */
import { InMemoryTripleStore } from "../../../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../../../src/domain/models/rdf/Literal";
import { BlankNode } from "../../../../../src/domain/models/rdf/BlankNode";
import { SPARQLParser } from "../../../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../../../src/infrastructure/sparql/executors/QueryExecutor";

const XSD = "http://www.w3.org/2001/XMLSchema#";

describe("BNODE / STRDT / STRLANG (ems__Bug e739587b)", () => {
  let executor: QueryExecutor;
  const parser = new SPARQLParser();
  const translator = new AlgebraTranslator();

  beforeEach(async () => {
    const store = new InMemoryTripleStore();
    await store.add(new Triple(new IRI("http://example.org/s"), new IRI("http://example.org/n"), new Literal("bonjour")));
    executor = new QueryExecutor(store);
  });

  async function bind(expr: string): Promise<unknown> {
    const ast = parser.parse(`PREFIX xsd: <${XSD}>
      SELECT ?x WHERE { <http://example.org/s> <http://example.org/n> ?n . BIND(${expr} AS ?x) }`);
    const rows = await executor.executeAll(translator.translate(ast));
    expect(rows).toHaveLength(1);
    return rows[0].get("x");
  }

  it("T1 STRDT builds a typed literal", async () => {
    const v = (await bind('STRDT("42", xsd:integer)')) as Literal;
    expect(v).toBeInstanceOf(Literal);
    expect([v.value, v.datatype?.value]).toEqual(["42", `${XSD}integer`]);
  });

  it("T2 STRLANG builds a language-tagged literal", async () => {
    const v = (await bind('STRLANG("bonjour", "fr")')) as Literal;
    expect(v).toBeInstanceOf(Literal);
    expect([v.value, v.language]).toEqual(["bonjour", "fr"]);
  });

  it("T3 STRLANG over a variable and over STR()", async () => {
    const v = (await bind('STRLANG(STR(?n), "fr")')) as Literal;
    expect([v.value, v.language]).toEqual(["bonjour", "fr"]);
  });

  it("T4 BNODE() is a blank node, BNODE(label) too", async () => {
    expect(await bind("BNODE()")).toBeInstanceOf(BlankNode);
    expect(await bind('BNODE("x")')).toBeInstanceOf(BlankNode);
    expect(await bind("isBlank(BNODE())")).toBe(true);
  });

  it("T5 invalid arguments stay a type error (unbound)", async () => {
    expect(await bind('STRDT(STRLANG("a", "en"), xsd:string)')).toBeUndefined();
    expect(await bind('STRLANG("a", "")')).toBeUndefined();
  });
});
