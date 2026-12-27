/**
 * ems__Bug 8e8f7662 — xsd:decimal(…) took the numeric PREFIX of its text (parseFloat):
 * xsd:decimal("12кг") gave "12"^^xsd:decimal instead of a cast error, so a SUM over values written
 * as text took "12кг" in as 12. The neighbour xsd:integer had the same defect (f4821091, fixed).
 * D3 and D5 drive the real parser → algebra → executor, the same path as `exocortex-cli query`.
 */
import { InMemoryTripleStore } from "../../../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../../../src/domain/models/rdf/Literal";
import { SPARQLParser } from "../../../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../../../src/infrastructure/sparql/executors/QueryExecutor";
import { RDFTermFunctions } from "../../../../../src/infrastructure/sparql/filters/functions/RDFTermFunctions";

const XSD = "http://www.w3.org/2001/XMLSchema#";
const EX = "http://example.org/";

describe("xsd:decimal cast (ems__Bug 8e8f7662)", () => {
  it("D1 text that is not a whole numeric lexical form is a cast error", () => {
    for (const t of [
      "12кг", "12 кг", "7abc", "1.5abc", "12,5", "1 000", "0x10", "0b101", "0o7", "1_000",
      "", "   ", "+", "-", ".", "e3", "1e", "1e+", "true", "false", "http://example.org/s",
    ]) {
      expect(() => RDFTermFunctions.xsdDecimal(t)).toThrow("xsd:decimal: cannot convert");
    }
  });

  it("D1b a value that is not finite is a cast error — xsd:decimal has no INF, NaN or overflow", () => {
    for (const t of ["Infinity", "-Infinity", "INF", "-INF", "NaN", "1e400", "-1e400"]) {
      expect(() => RDFTermFunctions.xsdDecimal(t)).toThrow("xsd:decimal: cannot convert");
    }
  });

  it("D2 numeric lexical forms, surrounding whitespace allowed", () => {
    const cases: Array<[string, string]> = [
      ["12", "12"], [" 12 ", "12"], ["\t12\n", "12"], ["+5", "5"], ["-0", "0"], [".5", "0.5"],
      ["5.", "5"], ["-3.25", "-3.25"], ["1e3", "1000"], ["1.5E3", "1500"], ["2.5e-1", "0.25"],
      ["007", "7"],
    ];
    for (const [input, out] of cases) {
      const l = RDFTermFunctions.xsdDecimal(input);
      expect([input, l.value, l.datatype?.value]).toEqual([input, out, `${XSD}decimal`]);
    }
  });

  describe("through the query engine", () => {
    let executor: QueryExecutor;
    const parser = new SPARQLParser();
    const translator = new AlgebraTranslator();

    beforeEach(async () => {
      const store = new InMemoryTripleStore();
      const s = new IRI(`${EX}s`);
      await store.add(new Triple(s, new IRI(`${EX}int`), new Literal("7", new IRI(`${XSD}integer`))));
      await store.add(new Triple(s, new IRI(`${EX}dbl`), new Literal("1.5e0", new IRI(`${XSD}double`))));
      await store.add(new Triple(s, new IRI(`${EX}bool`), new Literal("true", new IRI(`${XSD}boolean`))));
      await store.add(new Triple(s, new IRI(`${EX}ref`), new IRI(`${EX}o`)));
      executor = new QueryExecutor(store);
    });

    async function rows(q: string) {
      return executor.executeAll(translator.translate(parser.parse(`PREFIX xsd: <${XSD}>\n${q}`)));
    }

    it("D3 the text with a prefix stays unbound, its neighbours keep their value", async () => {
      const r = await rows(`SELECT ?t ?d WHERE { VALUES ?t { "12кг" "12" " 4.5 " } BIND(xsd:decimal(?t) AS ?d) }`);
      const got = r.map((row) => {
        const t = (row.get("t") as Literal).value;
        const d = row.get("d") as Literal | undefined;
        return [t, d ? `${d.value}^^${d.datatype?.value}` : null];
      });
      expect(got).toEqual([
        ["12кг", null],
        ["12", `12^^${XSD}decimal`],
        [" 4.5 ", `4.5^^${XSD}decimal`],
      ]);
    });

    it("D4 numeric literals of other types cast; a boolean and an IRI do not (as before)", async () => {
      const r = await rows(`SELECT ?i ?f ?b ?o WHERE {
        <${EX}s> <${EX}int> ?n ; <${EX}dbl> ?x ; <${EX}bool> ?y ; <${EX}ref> ?z .
        BIND(xsd:decimal(?n) AS ?i) BIND(xsd:decimal(?x) AS ?f) BIND(xsd:decimal(?y) AS ?b) BIND(xsd:decimal(?z) AS ?o) }`);
      expect(r).toHaveLength(1);
      expect((r[0].get("i") as Literal).value).toBe("7");
      expect((r[0].get("f") as Literal).value).toBe("1.5");
      expect(r[0].get("b")).toBeUndefined();
      expect(r[0].get("o")).toBeUndefined();
    });

    it("D5 SUM over values written as text leaves out the one with a unit", async () => {
      const r = await rows(`SELECT (SUM(?x) AS ?s) WHERE {
        VALUES ?t { "12кг" "3" "4.5" } BIND(xsd:decimal(STR(?t)) AS ?x) }`);
      expect(r).toHaveLength(1);
      expect(Number((r[0].get("s") as Literal).value)).toBe(7.5);
    });
  });

  it("D6 every text the cast accepts, the base accepted with the same output — the fix only rejects", () => {
    // Deterministic LCG, so a failure reproduces; its HIGH bits are drawn — the low bits of a
    // power-of-two LCG repeat with a short period and would never compose some strings.
    let seed = 0x8e8f7662;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16;
    const alphabet = ["0", "1", "5", "9", "+", "-", ".", "e", "E", " ", "x", "b", "o", "к", ",", "_", "I", "N"];
    const fixed = ["0x10", "0b101", "0o7", "  0x1f ", "Infinity", "1e400", "12кг", "", "-0", ".5", "5."];
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 40000 + fixed.length; i++) {
      let s = "";
      if (i < fixed.length) s = fixed[i];
      else for (let j = 0, len = next() % 7; j < len; j++) s += alphabet[next() % alphabet.length];
      let out: string | undefined;
      try {
        out = RDFTermFunctions.xsdDecimal(s).value;
      } catch {
        rejected++;
        continue;
      }
      accepted++;
      const base = parseFloat(s);
      // Same lexical output as the base produced (String(parseFloat(s))), "-0" → "0" included.
      expect([s, Number.isFinite(base), out]).toEqual([s, true, String(base)]);
    }
    // Canary: both outcomes were exercised.
    expect(accepted).toBeGreaterThan(100);
    expect(rejected).toBeGreaterThan(100);
  });
});
