/**
 * ems__Bug f4821091 — xsd:integer(…) took the numeric PREFIX of its text (parseInt):
 * xsd:integer("2026-11-11 Сводка") gave 2026 instead of a cast error.
 */
import { RDFTermFunctions } from "../../../../../src/infrastructure/sparql/filters/functions/RDFTermFunctions";

describe("xsd:integer cast (ems__Bug f4821091)", () => {
  it("I1 text with a numeric prefix is a cast error", () => {
    expect(() => RDFTermFunctions.xsdInteger("2026-11-11 Сводка")).toThrow();
    expect(() => RDFTermFunctions.xsdInteger("7abc")).toThrow();
    expect(() => RDFTermFunctions.xsdInteger("1e3")).toThrow();
  });

  it("I2 integer and decimal lexical forms (decimal truncated)", () => {
    expect(RDFTermFunctions.xsdInteger("42").value).toBe("42");
    expect(RDFTermFunctions.xsdInteger(" -7 ").value).toBe("-7");
    expect(RDFTermFunctions.xsdInteger("42.9").value).toBe("42");
    expect(RDFTermFunctions.xsdInteger("-0.5").value).toBe("0");
    expect(RDFTermFunctions.xsdInteger("+5").value).toBe("5");
    expect(RDFTermFunctions.xsdInteger(".5").value).toBe("0");
  });

  it("I3 boolean lexical forms", () => {
    expect(RDFTermFunctions.xsdInteger("true").value).toBe("1");
    expect(RDFTermFunctions.xsdInteger("false").value).toBe("0");
  });
});
