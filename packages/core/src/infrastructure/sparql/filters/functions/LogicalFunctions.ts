import type { RDFTerm } from "./types";

import { IRI } from "../../../../domain/models/rdf/IRI";
import { Literal } from "../../../../domain/models/rdf/Literal";
import { BlankNode } from "../../../../domain/models/rdf/BlankNode";
import { DateTimeFunctions } from "./DateTimeFunctions";

export class LogicalFunctions {

  static compare(a: RDFTerm | string | number, b: RDFTerm | string | number, operator: string): boolean {
    // SPARQL 1.1 operator mapping uses dateTime value equality, not term
    // identity, for paired typed xsd:dateTime operands. Keep the existing
    // comparison behavior outside the supported explicit-zone lexical subset.
    if ((operator === "=" || operator === "!=") &&
        a instanceof Literal && b instanceof Literal &&
        a.datatype?.value === "http://www.w3.org/2001/XMLSchema#dateTime" &&
        b.datatype?.value === "http://www.w3.org/2001/XMLSchema#dateTime") {
      const ai = LogicalFunctions.explicitDateTimeInstant(a.value);
      const bi = LogicalFunctions.explicitDateTimeInstant(b.value);
      if (ai !== undefined && bi !== undefined) {
        const equal = ai.seconds === bi.seconds && ai.fraction === bi.fraction;
        return operator === "=" ? equal : !equal;
      }
    }

    // Check if both values are xsd:dayTimeDuration for special comparison
    if (LogicalFunctions.isDayTimeDurationValue(a) && LogicalFunctions.isDayTimeDurationValue(b)) {
      return DateTimeFunctions.compareDurations(
        a instanceof Literal ? a : String(a),
        b instanceof Literal ? b : String(b),
        operator
      );
    }

    // Handle mixed duration comparison: one side is a duration Literal,
    // the other is a raw duration string (from literal expression evaluation)
    if (LogicalFunctions.isDayTimeDurationValue(a) && typeof b === "string" && /^-?P/.test(b)) {
      return DateTimeFunctions.compareDurations(
        a instanceof Literal ? a : String(a),
        b,
        operator
      );
    }
    if (typeof a === "string" && /^-?P/.test(a) && LogicalFunctions.isDayTimeDurationValue(b)) {
      return DateTimeFunctions.compareDurations(
        a,
        b instanceof Literal ? b : String(b),
        operator
      );
    }

    const aValue = LogicalFunctions.toComparableValue(a);
    const bValue = LogicalFunctions.toComparableValue(b);

    // A language-tagged literal equals only a literal with the same text, language
    // tag and base direction (RDFterm-equal, SPARQL 1.1 §17.4.1.7; SPARQL 1.2): its
    // value alone made "x"@en = "x", "x"@en = "x"@de and a stored "x"@ru = "x" true
    // (ems__Bug 97ebe042, 0b24c745). `<` / `>` / `<=` / `>=` do not take this branch
    // and keep comparing the text — SPARQL does not order a language-tagged literal.
    // One class of ordering answers still changes, upstream of this branch — a tagged
    // duration-like constant against an xsd:dayTimeDuration (all four operators,
    // either operand order): a tagged constant now arrives as a Literal, so the
    // mixed-duration branches above no longer read it as a raw duration string, and
    // `"PT1H"@en < "PT2H"^^xsd:dayTimeDuration` is now false (a type error by
    // SPARQL), where it used to compare the two durations.
    if ((operator === "=" || operator === "!=") && (LogicalFunctions.isLanguageTagged(a) || LogicalFunctions.isLanguageTagged(b))) {
      const equal = aValue === bValue && LogicalFunctions.languageKey(a) === LogicalFunctions.languageKey(b);
      return operator === "=" ? equal : !equal;
    }

    switch (operator) {
      case "=":
        return aValue === bValue;
      case "!=":
        return aValue !== bValue;
      case "<":
        return aValue < bValue;
      case ">":
        return aValue > bValue;
      case "<=":
        return aValue <= bValue;
      case ">=":
        return aValue >= bValue;
      default:
        throw new Error(`Unknown comparison operator: ${operator}`);
    }
  }

  /**
   * Exact explicit-zone instant in the positive four-digit Gregorian subset.
   * Do not use Date.parse: it accepts normalized invalid dates, uses host TZ
   * for missing offsets, and loses fractional precision beyond milliseconds.
   * Unsupported/invalid lexical forms return undefined; the caller preserves
   * the existing lexical comparison (not a claim of full XSD conformance).
   */
  private static explicitDateTimeInstant(value: string): { seconds: number; fraction: string } | undefined {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!m || m[0] !== value) return undefined;
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
    const digits = m[7] ?? "";
    // Scan from the end once; an unanchored zero-run regex can rescan long suffixes.
    let end = digits.length;
    while (end > 0 && digits.charCodeAt(end - 1) === 48) end--;
    const fraction = digits.slice(0, end);
    const zone = m[8];
    if (year < 1 || month < 1 || month > 12 || day < 1 ||
        hour > 24 || minute > 59 || second > 59 ||
        (hour === 24 && (minute !== 0 || second !== 0 || fraction !== ""))) return undefined;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (day > days[month - 1]) return undefined;
    let offsetMinutes = 0;
    if (zone !== "Z") {
      const zh = Number(zone.slice(1, 3)), zm = Number(zone.slice(4, 6));
      if (zh > 14 || zm > 59 || (zh === 14 && zm !== 0)) return undefined;
      offsetMinutes = (zone[0] === "+" ? 1 : -1) * (zh * 60 + zm);
    }
    // UTC setters avoid both host TZ and Date.UTC's special handling of 0..99.
    const utc = new Date(0);
    utc.setUTCFullYear(year, month - 1, day);
    utc.setUTCHours(hour, minute, second, 0);
    return { seconds: utc.getTime() / 1000 - offsetMinutes * 60, fraction };
  }

  /**
   * Check if a value is or represents an xsd:dayTimeDuration.
   * Used internally by compare() to detect duration comparisons.
   */
  private static isDayTimeDurationValue(value: RDFTerm | string | number): boolean {
    if (value instanceof Literal) {
      const datatypeValue = value.datatype?.value || "";
      return datatypeValue === "http://www.w3.org/2001/XMLSchema#dayTimeDuration";
    }
    return false;
  }

  private static isLanguageTagged(value: RDFTerm | string | number): boolean {
    return value instanceof Literal && !!value.language;
  }

  /** Language tag and base direction of a literal; "" for anything else. */
  private static languageKey(value: RDFTerm | string | number): string {
    return value instanceof Literal && value.language ? `${value.language}--${value.direction ?? ""}` : "";
  }

  private static toComparableValue(value: RDFTerm | string | number): string | number {
    if (typeof value === "string" || typeof value === "number") {
      return value;
    }

    if (value instanceof Literal) {
      const datatype = value.datatype?.value;
      if (datatype?.includes("#integer") || datatype?.includes("#decimal") || datatype?.includes("#double") || datatype?.includes("#float")) {
        // xsd:float ranks with xsd:double (ems__Bug ecb79d14: the xsd:float() cast produced the
        // first such values, and `xsd:float("2.5") = 2.5` compared the text "2.5" with 2.5).
        // INF / -INF are the XSD spellings of the infinities; parseFloat reads neither.
        const lexical = value.value.trim();
        if (lexical === "INF" || lexical === "+INF") return Infinity;
        if (lexical === "-INF") return -Infinity;
        const num = parseFloat(lexical);
        if (!isNaN(num)) {
          return num;
        }
      }
      // For xsd:dayTimeDuration, convert to milliseconds for numeric comparison
      if (datatype === "http://www.w3.org/2001/XMLSchema#dayTimeDuration") {
        try {
          return DateTimeFunctions.parseDayTimeDuration(value.value);
        } catch {
          return value.value;
        }
      }
      return value.value;
    }

    if (value instanceof IRI) {
      return value.value;
    }

    if (value instanceof BlankNode) {
      return value.id;
    }

    return String(value);
  }

  static logicalAnd(operands: boolean[]): boolean {
    return operands.every((op) => op === true);
  }

  static logicalOr(operands: boolean[]): boolean {
    return operands.some((op) => op === true);
  }

  static logicalNot(operand: boolean): boolean {
    return !operand;
  }

  // SPARQL 1.1 Conditional Functions
  // https://www.w3.org/TR/sparql11-query/#func-coalesce
  // https://www.w3.org/TR/sparql11-query/#func-if

  /**
   * SPARQL 1.1 COALESCE function.
   * Returns the first non-error, non-unbound argument.
   *
   * Per SPARQL spec, COALESCE evaluates arguments lazily and returns
   * the first one that does not raise an error or is not unbound.
   *
   * @param values - Array of values to check
   * @returns First non-null/non-undefined value, or undefined if all are unbound/errors
   */
  static coalesce<T>(values: (T | undefined | null)[]): T | undefined {
    for (const value of values) {
      if (value !== undefined && value !== null) {
        return value;
      }
    }
    return undefined;
  }

  /**
   * SPARQL 1.1 IF function.
   * Returns one of two values based on a boolean condition.
   *
   * IF(condition, thenExpr, elseExpr) returns:
   * - thenExpr if condition is true
   * - elseExpr if condition is false
   * - error if condition raises an error
   *
   * @param condition - Boolean condition
   * @param thenValue - Value to return if condition is true
   * @param elseValue - Value to return if condition is false
   * @returns thenValue if condition is true, otherwise elseValue
   */
  static if<T>(condition: boolean, thenValue: T, elseValue: T): T {
    return condition ? thenValue : elseValue;
  }
}
