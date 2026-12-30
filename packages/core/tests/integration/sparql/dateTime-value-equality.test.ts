import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { AlgebraOptimizer } from "../../../src/infrastructure/sparql/algebra/AlgebraOptimizer";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { BuiltInFunctions } from "../../../src/infrastructure/sparql/filters/BuiltInFunctions";

const XSD = "http://www.w3.org/2001/XMLSchema#";
const dt = (s: string) => new Literal(s, new IRI(XSD + "dateTime"));
const equalPairs = [
  ["2030-01-02T03:04:05Z", "2030-01-02T03:04:05.000Z"],
  ["2030-01-02T00:04:05+05:30", "2030-01-01T18:34:05Z"],
  ["2030-01-01T23:30:00-02:00", "2030-01-02T01:30:00Z"],
  ["2000-02-29T24:00:00.000Z", "2000-03-01T00:00:00Z"],
  ["0099-12-31T23:30:00-01:00", "0100-01-01T00:30:00Z"],
  ["2030-01-02T03:04:05.0000000012300+00:00", "2030-01-02T03:04:05.00000000123Z"],
  ["2030-01-02T03:04:05-00:00", "2030-01-02T03:04:05Z"],
  ["2030-01-02T14:00:00+14:00", "2030-01-02T00:00:00Z"],
];
const distinctPairs = [
  ["2030-01-02T03:04:05.000000001Z", "2030-01-02T03:04:05.000000002Z"],
  ["2030-01-02T03:04:05.000Z", "2030-01-02T03:04:05.0001Z"],
  ["2030-01-02T03:04:05+01:00", "2030-01-02T03:04:05Z"],
  // Legacy fallback, deliberately not normalized into a valid instant.
  ["1900-02-29T00:00:00Z", "1900-03-01T00:00:00Z"],
  ["2030-01-02T00:00:00+14:01", "2030-01-01T09:59:00Z"],
  ["2030-01-02T24:00:00.01Z", "2030-01-03T00:00:00.01Z"],
  ["2030-01-02T03:04:05", "2030-01-02T03:04:05Z"],
];

describe("paired explicit-zone xsd:dateTime value equality", () => {
  it.each(equalPairs)("same instant %s / %s", (a, b) => {
    expect(BuiltInFunctions.compare(dt(a), dt(b), "=")).toBe(true);
    expect(BuiltInFunctions.compare(dt(b), dt(a), "!=")).toBe(false);
    expect(BuiltInFunctions.sameTerm(dt(a), dt(b))).toBe(false);
  });
  it.each(distinctPairs)("distinct or outside admitted subset %s / %s", (a, b) => {
    expect(BuiltInFunctions.compare(dt(a), dt(b), "=")).toBe(false);
    expect(BuiltInFunctions.compare(dt(b), dt(a), "!=")).toBe(true);
  });
  it("preserves precision after long zero runs without suffix rescans", () => {
    const zeros = "0".repeat(10000);
    const start = "2030-01-02T03:04:05.";
    expect(BuiltInFunctions.compare(dt(start + "1" + zeros + "Z"), dt(start + "1Z"), "=")).toBe(true);
    expect(BuiltInFunctions.compare(dt(start + zeros + "1Z"), dt(start + zeros + "2Z"), "!=")).toBe(true);
    expect(BuiltInFunctions.compare(dt(start + zeros + "1Z"), dt(start + "0Z"), "=")).toBe(false);
  });
  it("preserves existing string, mixed datatype, tag, numeric, duration and ordering paths", () => {
    const [a, b] = equalPairs[0];
    const str = (s: string) => new Literal(s, new IRI(XSD + "string"));
    expect(BuiltInFunctions.compare(str(a), str(b), "=")).toBe(false);
    expect(BuiltInFunctions.compare(dt(a), str(b), "=")).toBe(false);
    expect(BuiltInFunctions.compare(new Literal(a, undefined, "en"), new Literal(a, undefined, "de"), "=")).toBe(false);
    expect(BuiltInFunctions.compare(new Literal("2", new IRI(XSD + "integer")), 2, "=")).toBe(true);
    expect(BuiltInFunctions.compare(new Literal("PT60M", new IRI(XSD + "dayTimeDuration")), new Literal("PT1H", new IRI(XSD + "dayTimeDuration")), "=")).toBe(true);
    expect(BuiltInFunctions.compare(dt(a), dt(b), ">")).toBe(a > b);
    // Both unzoned remain lexical; no implicit host timezone introduced.
    expect(BuiltInFunctions.compare(dt("2030-01-02T03:04:05"), dt("2030-01-02T03:04:05.000"), "=")).toBe(false);
  });
  it("uses value equality through parser, translation, optimizer and query executor for RDF terms and typed constants", async () => {
    const store = new InMemoryTripleStore();
    const subject = new IRI("http://example.test/fixture");
    const property = new IRI("http://example.test/time");
    await store.addAll([new Triple(subject, property, dt("2030-01-02T03:04:05.000Z"))]);
    const parser = new SPARQLParser();
    const translator = new AlgebraTranslator();
    const optimizer = new AlgebraOptimizer();
    const executor = new QueryExecutor(store);
    async function count(expr: string): Promise<number> {
      const parsed = parser.parse(`PREFIX xsd: <${XSD}> SELECT ?s WHERE { ?s <http://example.test/time> ?t . FILTER(${expr}) }`);
      const result = await executor.executeAll(optimizer.optimize(translator.translate(parsed)));
      return result.length;
    }
    expect(await count('?t = "2030-01-02T03:04:05Z"^^xsd:dateTime')).toBe(1);
    expect(await count('?t != "2030-01-02T03:04:05Z"^^xsd:dateTime')).toBe(0);
    expect(await count('"2030-01-02T03:04:05Z"^^xsd:dateTime = "2030-01-02T03:04:05.000Z"^^xsd:dateTime')).toBe(1);
    expect(await count('"2030-01-02T03:04:05.000000001Z"^^xsd:dateTime != "2030-01-02T03:04:05.000000002Z"^^xsd:dateTime')).toBe(1);
    expect(await count('sameTerm(?t, "2030-01-02T03:04:05Z"^^xsd:dateTime)')).toBe(0);
  });
});
