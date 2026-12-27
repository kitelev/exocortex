import { describe, it, expect } from "@jest/globals";
import { ExoQLParser } from "@kitelev/exocortex-core";
import { isDemandReadBGP } from "../../../src/commands/query-demand-read.js";
import { isCanonicalSerializedTriple } from "../../../src/cache/tripleSerialization.js";

const REQ = "@req:62f84af3-51b3-4666-a3af-1623ad3ab55a";
const parser = new ExoQLParser();
describe("conservative demand-read admission", () => {
  it("U1 " + REQ + " allows ordinary variable projection, wildcard and ASK with named predicate", () => {
    for (const query of [
      "SELECT ?s WHERE { ?s <urn:test:p> ?o }",
      "SELECT * WHERE { ?s <urn:test:p> ?o }",
      'ASK { <urn:test:s> <urn:test:p> "x"@en }',
    ]) expect(isDemandReadBGP(parser.parse(query))).toBe(true);
  });
  it("U2 " + REQ + " refuses projections, variable predicates, modifiers, unknown fields and RDF-star", () => {
    for (const query of [
      "SELECT DISTINCT ?s WHERE { ?s <urn:test:p> ?o }",
      "SELECT ?p WHERE { ?s ?p ?o }",
      "SELECT ?s WHERE { ?s <urn:test:p> ?o } LIMIT 1",
      "SELECT ?s WHERE { ?s <urn:test:p> ?o OPTIONAL { ?s <urn:test:q> ?x } }",
    ]) expect(isDemandReadBGP(parser.parse(query))).toBe(false);
    const ast = parser.parse("SELECT ?s WHERE { ?s <urn:test:p> ?o }") as any;
    ast.where[0].triples[0].predicate.unknownFeature = true;
    expect(isDemandReadBGP(ast)).toBe(false);
  });
  it("U3 " + REQ + " canonical records accepted but invalid unrelated or unknown terms conservatively refused", () => {
    const valid = { subject: { type: "IRI" as const, value: "urn:test:s" },
      predicate: { type: "IRI" as const, value: "urn:test:p" },
      object: { type: "Literal" as const, value: "x", datatype: "http://www.w3.org/2001/XMLSchema#string" } };
    expect(isCanonicalSerializedTriple(valid)).toBe(true);
    expect(isCanonicalSerializedTriple({ ...valid, object: { type: "IRI", value: "not an IRI" } })).toBe(false);
    expect(isCanonicalSerializedTriple({ ...valid, object: { type: "Literal", value: "" } })).toBe(false);
    expect(isCanonicalSerializedTriple({ ...valid, object: { ...valid.object, language: "en" } })).toBe(false);
    expect(isCanonicalSerializedTriple({ ...valid, predicate: { type: "BlankNode", value: "p" } })).toBe(false);
    expect(isCanonicalSerializedTriple({ ...valid, subject: { type: "BlankNode", value: "s|i:urn:test:p" } })).toBe(false);
  });
});
