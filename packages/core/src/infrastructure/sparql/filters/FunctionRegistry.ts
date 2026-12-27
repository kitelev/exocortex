/**
 * Function Registry for SPARQL built-in functions.
 *
 * This module reduces cyclomatic complexity in FilterExecutor by organizing
 * SPARQL function handlers into a registry pattern.
 *
 * Each handler receives:
 * - args: Array of evaluated argument values
 * - rawArgs: Original expression arguments (for lazy evaluation)
 * - context: Evaluation context with helper methods
 *
 * @module FunctionRegistry
 */

import { BuiltInFunctions, type RDFTerm } from "./BuiltInFunctions";
import { Literal } from "../../../domain/models/rdf/Literal";
import { IRI } from "../../../domain/models/rdf/IRI";
import type { SolutionMapping } from "../SolutionMapping";
import type { Expression, LiteralExpression } from "../algebra/AlgebraOperation";

// Helper type for casting - matches runtime types from BuiltInFunctions
type DurationArg = string | Literal;

/**
 * Context passed to function handlers for argument evaluation.
 */
export interface FunctionContext {
  /** Evaluate an expression and get the result */
  evaluateExpression: (expr: Expression, solution: SolutionMapping) => unknown;
  /** Get term from expression (for RDF term functions) */
  getTermFromExpression: (
    expr: Expression,
    solution: SolutionMapping,
  ) => unknown;
  /** Convert value to string */
  getStringValue: (value: unknown) => string;
  /** Current solution mapping */
  solution: SolutionMapping;
  /** Check if value is xsd:yearMonthDuration */
  isYearMonthDurationValue: (value: unknown) => boolean;
  /** Check if value is xsd:dayTimeDuration */
  isDayTimeDurationValue: (value: unknown) => boolean;
}

/**
 * Function handler type.
 * @param args - Raw expression arguments from the parser
 * @param ctx - Evaluation context with helper methods
 * @returns The function result
 */
export type FunctionHandler = (
  args: Expression[],
  ctx: FunctionContext,
) => unknown;

/**
 * Registry of SPARQL function handlers.
 * Maps function names (lowercase) to their handler implementations.
 */
export const functionHandlers: Map<string, FunctionHandler> = new Map();

// =============================================================================
// String Functions
// =============================================================================

functionHandlers.set("str", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.str(term);
});

functionHandlers.set("lang", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.lang(term);
});

functionHandlers.set("langmatches", (args, ctx) => {
  const langTag = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const langRange = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.langMatches(langTag, langRange);
});

functionHandlers.set("contains", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  const substr = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.contains(str, substr);
});

functionHandlers.set("strstarts", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  const prefix = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.strStarts(str, prefix);
});

functionHandlers.set("strends", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  const suffix = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.strEnds(str, suffix);
});

functionHandlers.set("strlen", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.strlen(str);
});

/**
 * A string function returns a literal of the same kind as its first argument — the
 * language tag and the base direction stay (SPARQL 1.1 §17.4.3.1.3, 1.2 §17.4.3):
 * UCASE("x"@en) is "X"@en. Needed since `=` compares the tag (ems__Bug 97ebe042):
 * without it LCASE(?o) = ?o is false for a stored "x"@ru. An empty result stays the
 * JS string "" — `Literal` rejects it — as STRBEFORE / STRAFTER without a match
 * return the empty simple literal anyway.
 */
function sameKind(arg: unknown, result: unknown): unknown {
  if (typeof result !== "string" || result === "" || !(arg instanceof Literal) || !arg.language) return result;
  return new Literal(result, undefined, arg.language, arg.direction);
}

functionHandlers.set("ucase", (args, ctx) => {
  const arg = ctx.evaluateExpression(args[0], ctx.solution);
  return sameKind(arg, BuiltInFunctions.ucase(ctx.getStringValue(arg)));
});

functionHandlers.set("lcase", (args, ctx) => {
  const arg = ctx.evaluateExpression(args[0], ctx.solution);
  return sameKind(arg, BuiltInFunctions.lcase(ctx.getStringValue(arg)));
});

functionHandlers.set("substr", (args, ctx) => {
  const arg = ctx.evaluateExpression(args[0], ctx.solution);
  const str = ctx.getStringValue(arg);
  const start = Number(ctx.evaluateExpression(args[1], ctx.solution));
  if (args[2]) {
    const length = Number(ctx.evaluateExpression(args[2], ctx.solution));
    return sameKind(arg, BuiltInFunctions.substr(str, start, length));
  }
  return sameKind(arg, BuiltInFunctions.substr(str, start));
});

functionHandlers.set("strbefore", (args, ctx) => {
  const arg = ctx.evaluateExpression(args[0], ctx.solution);
  const sep = ctx.getStringValue(ctx.evaluateExpression(args[1], ctx.solution));
  return sameKind(arg, BuiltInFunctions.strBefore(ctx.getStringValue(arg), sep));
});

functionHandlers.set("strafter", (args, ctx) => {
  const arg = ctx.evaluateExpression(args[0], ctx.solution);
  const sep = ctx.getStringValue(ctx.evaluateExpression(args[1], ctx.solution));
  return sameKind(arg, BuiltInFunctions.strAfter(ctx.getStringValue(arg), sep));
});

functionHandlers.set("concat", (args, ctx) => {
  const values = args.map((arg) => ctx.evaluateExpression(arg, ctx.solution));
  const result = BuiltInFunctions.concat(...values.map((v) => ctx.getStringValue(v)));
  // The tag and direction survive only when every argument carries the same ones
  // (SPARQL 1.1 §17.4.3.12, 1.2 §17.4.3.10).
  const first = values[0];
  const common =
    first instanceof Literal &&
    !!first.language &&
    values.every(
      (v) => v instanceof Literal && v.language === first.language && v.direction === first.direction,
    );
  return common ? sameKind(first, result) : result;
});

functionHandlers.set("replace", (args, ctx) => {
  const arg = ctx.evaluateExpression(args[0], ctx.solution);
  const str = ctx.getStringValue(arg);
  const pattern = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  const replacement = ctx.getStringValue(
    ctx.evaluateExpression(args[2], ctx.solution),
  );
  const flags = args[3]
    ? ctx.getStringValue(ctx.evaluateExpression(args[3], ctx.solution))
    : undefined;
  return sameKind(arg, BuiltInFunctions.replace(str, pattern, replacement, flags));
});

functionHandlers.set("regex", (args, ctx) => {
  const text = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const pattern = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  const flags = args[2]
    ? ctx.getStringValue(ctx.evaluateExpression(args[2], ctx.solution))
    : undefined;
  return BuiltInFunctions.regex(text, pattern, flags);
});

functionHandlers.set("encode_for_uri", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.encodeForUri(str);
});

// =============================================================================
// RDF Type Functions
// =============================================================================

functionHandlers.set("datatype", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.datatype(term).value;
});

functionHandlers.set("bound", (args, ctx) => {
  const arg = args[0] as Expression & { type: string; name?: string };
  if (arg.type === "variable" && arg.name) {
    const term = ctx.solution.get(arg.name) as RDFTerm | undefined;
    return BuiltInFunctions.bound(term);
  }
  return true;
});

// Register both isiri and isuri (aliases)
const isIriHandler: FunctionHandler = (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.isIRI(term);
};
functionHandlers.set("isiri", isIriHandler);
functionHandlers.set("isuri", isIriHandler);

// SPARQL 1.1 §17.4.2.8 IRI / URI. The argument is an IRI or a simple literal; a
// string function (STR, CONCAT, REPLACE …) yields a plain JS string here, so that is
// accepted too. ⛔ Not registered before req 60ed88e7: `IRI(…)` threw «Unknown
// function», and `BIND(IRI(CONCAT(…)) AS ?p)` left ?p UNBOUND — the later
// `?s ?p ?o` then ran as a scan of every triple (#4551, second case).
const iriHandler: FunctionHandler = (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution);
  if (typeof value === "string") {
    return BuiltInFunctions.iri(new Literal(value));
  }
  return BuiltInFunctions.iri(value as RDFTerm | undefined);
};
functionHandlers.set("iri", iriHandler);
functionHandlers.set("uri", iriHandler);

// SPARQL 1.1 §17.4.2.9 BNODE, §17.4.3.12 STRDT, §17.4.3.13 STRLANG (ems__Bug e739587b). The
// implementations existed (RDFTermFunctions) but were never registered: every call threw
// «Unknown function», and the projection left the variable unbound. A string function
// (STR, CONCAT …) yields a plain JS string here, so that is read as a simple literal.
const termArgument = (expr: Expression, ctx: FunctionContext): RDFTerm | undefined => {
  const value = ctx.evaluateExpression(expr, ctx.solution);
  return typeof value === "string" ? new Literal(value) : (value as RDFTerm | undefined);
};
functionHandlers.set("bnode", (args, ctx) =>
  BuiltInFunctions.bnode(args.length === 0 ? undefined : termArgument(args[0], ctx))
);
functionHandlers.set("strdt", (args, ctx) =>
  BuiltInFunctions.strdt(termArgument(args[0], ctx), termArgument(args[1], ctx))
);
functionHandlers.set("strlang", (args, ctx) =>
  BuiltInFunctions.strlang(termArgument(args[0], ctx), termArgument(args[1], ctx))
);

functionHandlers.set("isblank", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.isBlank(term);
});

functionHandlers.set("isliteral", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.isLiteral(term);
});

functionHandlers.set("isnumeric", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.isNumeric(term);
});

functionHandlers.set("haslangdir", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.hasLangdir(term);
});

functionHandlers.set("istriple", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.isTriple(term);
});

const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";

/**
 * A constant the engine cannot build as a term — `""^^xsd:integer`, `""@en`, a
 * datatype or an IRI with a scheme the engine's IRI rejects (`<tag:…>`). The store
 * cannot hold such a term, and an expression yields at most its JS value
 * (`LCASE(""@en)`, a BIND of the constant), which sameTerm takes for a literal of
 * its JS kind (ems__Bug 864dc82a) — so it is the same term only as the identical
 * constant written again. In the plan's prototype it fell back to its JS value,
 * and `sameTerm(?l, "Asset Two"^^<tag:…>)` was true for the label "Asset Two"
 * (review of the specification, ems__Bug 290965dd).
 */
class UnbuildableConstant {
  constructor(readonly key: string) {}
}

/**
 * The RDF term a constant written in the query stands for, or undefined when
 * `expr` is not one. Evaluating a constant yields its JS value (`"Asset Two"` → a
 * string, `42.0` → 42, `<https://…>` → a string), which drops what tells terms
 * apart — the datatype, the lexical form, the language tag, IRI-ness; sameTerm
 * compares terms (ems__Bug 290965dd). The same node shape carries a value
 * substituted into EXISTS (`QueryExecutor.termToAlgebraNode`). A node without a
 * datatype (the async evaluator's wrapper of a computed value, a simple literal
 * substituted into EXISTS, a BIND string) keeps the old path.
 */
function constantTerm(expr: Expression): IRI | Literal | UnbuildableConstant | undefined {
  if (expr.type !== "literal") return undefined;
  const node = expr as LiteralExpression;
  const lexical = node.lexical ?? String(node.value);
  try {
    if (node.namedNode) return new IRI(String(node.value));
    // Language first: a language-tagged value substituted into EXISTS carries a
    // language and no datatype. Defensive since ems__Bug 0b24c745 — the old path now
    // evaluates such a node to the same Literal (FilterExecutor).
    if (node.language) return new Literal(lexical, undefined, node.language, node.direction);
    if (!node.datatype) return undefined;
    return new Literal(lexical, new IRI(node.datatype));
  } catch {
    // `Literal` throws on "" and `IRI` on a scheme its validator rejects. The empty
    // simple literal is a term the engine keeps as the JS string "" — it stays on
    // the old path, where STR("") meets it.
    if (lexical === "" && !node.namedNode && !node.language && node.datatype === XSD_STRING) return undefined;
    return new UnbuildableConstant(
      JSON.stringify([node.namedNode === true, lexical, node.datatype ?? null, node.language ?? null, node.direction ?? null]),
    );
  }
}

/**
 * sameTerm's view of one argument: the exact term of a constant; for DATATYPE(…)
 * the IRI it names — the handler yields the IRI's string (`=`, IN and the other
 * callers read it as one), and against an IRI constant that string would be a
 * simple literal, so the idiom `sameTerm(DATATYPE(?x), xsd:integer)` would always be
 * false (review of the specification, ems__Bug 290965dd); else the evaluated value
 * (an unbound one is an evaluation error).
 */
function sameTermArgument(expr: Expression, ctx: FunctionContext): unknown {
  const constant = constantTerm(expr);
  if (constant !== undefined) return constant;
  const value = ctx.getTermFromExpression(expr, ctx.solution);
  if (typeof value === "string" && expr.type === "function" && expr.function === "datatype") {
    try {
      return new IRI(value);
    } catch {
      return value;
    }
  }
  return value;
}

functionHandlers.set("sameterm", (args, ctx) => {
  const term1 = sameTermArgument(args[0], ctx);
  const term2 = sameTermArgument(args[1], ctx);
  if (term1 instanceof UnbuildableConstant || term2 instanceof UnbuildableConstant) {
    return term1 instanceof UnbuildableConstant && term2 instanceof UnbuildableConstant && term1.key === term2.key;
  }
  return BuiltInFunctions.sameTerm(term1 as RDFTerm | undefined, term2 as RDFTerm | undefined);
});

// =============================================================================
// Numeric Functions
// =============================================================================

functionHandlers.set("abs", (args, ctx) => {
  const num = Number(
    ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution)),
  );
  return BuiltInFunctions.abs(num);
});

functionHandlers.set("round", (args, ctx) => {
  const num = Number(
    ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution)),
  );
  return BuiltInFunctions.round(num);
});

functionHandlers.set("ceil", (args, ctx) => {
  const num = Number(
    ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution)),
  );
  return BuiltInFunctions.ceil(num);
});

functionHandlers.set("floor", (args, ctx) => {
  const num = Number(
    ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution)),
  );
  return BuiltInFunctions.floor(num);
});

functionHandlers.set("rand", () => {
  // SPARQL 1.1 RAND() function - uses pseudo-random for query logic (sampling, shuffling).
  // NOT for security purposes. See W3C spec: https://www.w3.org/TR/sparql11-query/#func-rand
  return BuiltInFunctions.rand();
});

// =============================================================================
// Date/Time Functions
// =============================================================================

functionHandlers.set("parsedate", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.parseDate(str);
});

functionHandlers.set("datebefore", (args, ctx) => {
  const date1 = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const date2 = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.dateBefore(date1, date2);
});

functionHandlers.set("dateafter", (args, ctx) => {
  const date1 = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const date2 = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.dateAfter(date1, date2);
});

functionHandlers.set("dateinrange", (args, ctx) => {
  const date = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const start = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  const end = ctx.getStringValue(ctx.evaluateExpression(args[2], ctx.solution));
  return BuiltInFunctions.dateInRange(date, start, end);
});

functionHandlers.set("datediffminutes", (args, ctx) => {
  const date1 = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const date2 = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.dateDiffMinutes(date1, date2);
});

functionHandlers.set("datediffhours", (args, ctx) => {
  const date1 = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const date2 = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  return BuiltInFunctions.dateDiffHours(date1, date2);
});

// Date/Time accessor functions with duration overloading
const createDateTimeAccessor = (
  dateTimeFn: (s: string) => number,
  yearMonthDurFn: ((v: DurationArg) => number) | null,
  dayTimeDurFn: ((v: DurationArg) => number) | null,
): FunctionHandler => {
  return (args, ctx) => {
    const value = ctx.evaluateExpression(args[0], ctx.solution);
    if (yearMonthDurFn && ctx.isYearMonthDurationValue(value)) {
      return yearMonthDurFn(value as DurationArg);
    }
    if (dayTimeDurFn && ctx.isDayTimeDurationValue(value)) {
      return dayTimeDurFn(value as DurationArg);
    }
    return dateTimeFn(ctx.getStringValue(value));
  };
};

// year/years - can work on dateTime or yearMonthDuration
// Note: static methods use `this` to reference other static methods (e.g., parseDurationComponents),
// so they must be bound to the BuiltInFunctions class to preserve the correct `this` context.
const yearHandler = createDateTimeAccessor(
  BuiltInFunctions.year.bind(BuiltInFunctions),
  BuiltInFunctions.durationYears.bind(BuiltInFunctions),
  null,
);
functionHandlers.set("year", yearHandler);
functionHandlers.set("years", yearHandler);

// month/months - can work on dateTime or yearMonthDuration
const monthHandler = createDateTimeAccessor(
  BuiltInFunctions.month.bind(BuiltInFunctions),
  BuiltInFunctions.durationMonths.bind(BuiltInFunctions),
  null,
);
functionHandlers.set("month", monthHandler);
functionHandlers.set("months", monthHandler);

// day/days - can work on dateTime or dayTimeDuration
const dayHandler = createDateTimeAccessor(
  BuiltInFunctions.day.bind(BuiltInFunctions),
  null,
  BuiltInFunctions.durationDays.bind(BuiltInFunctions),
);
functionHandlers.set("day", dayHandler);
functionHandlers.set("days", dayHandler);

// hours - can work on dateTime or dayTimeDuration
functionHandlers.set(
  "hours",
  createDateTimeAccessor(
    BuiltInFunctions.hours.bind(BuiltInFunctions),
    null,
    BuiltInFunctions.durationHours.bind(BuiltInFunctions),
  ),
);

// minutes - can work on dateTime or dayTimeDuration
functionHandlers.set(
  "minutes",
  createDateTimeAccessor(
    BuiltInFunctions.minutes.bind(BuiltInFunctions),
    null,
    BuiltInFunctions.durationMinutes.bind(BuiltInFunctions),
  ),
);

// seconds - can work on dateTime or dayTimeDuration
functionHandlers.set(
  "seconds",
  createDateTimeAccessor(
    BuiltInFunctions.seconds.bind(BuiltInFunctions),
    null,
    BuiltInFunctions.durationSeconds.bind(BuiltInFunctions),
  ),
);

functionHandlers.set("timezone", (args, ctx) => {
  const date = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  return BuiltInFunctions.timezone(date);
});

functionHandlers.set("tz", (args, ctx) => {
  const date = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  return BuiltInFunctions.tz(date);
});

functionHandlers.set("adjust", (args, ctx) => {
  const dateTime = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  const timezone =
    args.length > 1
      ? (ctx.evaluateExpression(args[1], ctx.solution) as
          | DurationArg
          | undefined)
      : undefined;
  return BuiltInFunctions.adjust(dateTime, timezone);
});

functionHandlers.set("now", () => {
  return BuiltInFunctions.now();
});

// =============================================================================
// XSD Type Casting Functions
// =============================================================================

// datetime/xsd:datetime
const dateTimeHandler: FunctionHandler = (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution);
  return BuiltInFunctions.xsdDateTime(ctx.getStringValue(value));
};
functionHandlers.set("datetime", dateTimeHandler);
functionHandlers.set("xsd:datetime", dateTimeHandler);

// integer/xsd:integer
const integerHandler: FunctionHandler = (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution);
  return BuiltInFunctions.xsdInteger(ctx.getStringValue(value));
};
functionHandlers.set("integer", integerHandler);
functionHandlers.set("xsd:integer", integerHandler);

// decimal/xsd:decimal
const decimalHandler: FunctionHandler = (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution);
  return BuiltInFunctions.xsdDecimal(ctx.getStringValue(value));
};
functionHandlers.set("decimal", decimalHandler);
functionHandlers.set("xsd:decimal", decimalHandler);

// double, float, boolean, string — XPath constructor functions of SPARQL 1.1 §17.5 (ems__Bug ecb79d14).
// Голое имя обязательно: вызов `xsd:double(…)` приходит IRI-функцией, и extractFunctionName
// (FilterExecutor) оставляет от неё локальное имя «double» — так же, как у integer/decimal выше.
const castHandler = (cast: (v: string) => unknown): FunctionHandler => (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution);
  return cast(ctx.getStringValue(value));
};
for (const [name, cast] of [
  ["double", (v: string) => BuiltInFunctions.xsdDouble(v)],
  ["float", (v: string) => BuiltInFunctions.xsdFloat(v)],
  ["boolean", (v: string) => BuiltInFunctions.xsdBoolean(v)],
  ["string", (v: string) => BuiltInFunctions.xsdString(v)],
] as const) {
  functionHandlers.set(name, castHandler(cast));
  functionHandlers.set(`xsd:${name}`, castHandler(cast));
}

// daytimeduration/xsd:daytimeduration
const dayTimeDurationHandler: FunctionHandler = (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution);
  return BuiltInFunctions.xsdDayTimeDuration(ctx.getStringValue(value));
};
functionHandlers.set("daytimeduration", dayTimeDurationHandler);
functionHandlers.set("xsd:daytimeduration", dayTimeDurationHandler);

// =============================================================================
// Duration Functions
// =============================================================================

functionHandlers.set("durationtodays", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationToDays(value);
});

functionHandlers.set("durationtohours", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationToHours(value);
});

functionHandlers.set("durationtominutes", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationToMinutes(value);
});

functionHandlers.set("durationtoseconds", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationToSeconds(value);
});

// Duration component accessors
functionHandlers.set("durationdays", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationDays(value);
});

functionHandlers.set("durationhours", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationHours(value);
});

functionHandlers.set("durationminutes", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationMinutes(value);
});

functionHandlers.set("durationseconds", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationSeconds(value);
});

functionHandlers.set("durationyears", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationYears(value);
});

functionHandlers.set("durationmonths", (args, ctx) => {
  const value = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  return BuiltInFunctions.durationMonths(value);
});

functionHandlers.set("datetimediff", (args, ctx) => {
  const dt1 = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  const dt2 = ctx.evaluateExpression(args[1], ctx.solution) as DurationArg;
  return BuiltInFunctions.dateTimeDiff(dt1, dt2);
});

functionHandlers.set("datetimeadd", (args, ctx) => {
  const dt = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  const dur = ctx.evaluateExpression(args[1], ctx.solution) as DurationArg;
  return BuiltInFunctions.dateTimeAdd(dt, dur);
});

functionHandlers.set("datetimesubtract", (args, ctx) => {
  const dt = ctx.evaluateExpression(args[0], ctx.solution) as DurationArg;
  const dur = ctx.evaluateExpression(args[1], ctx.solution) as DurationArg;
  return BuiltInFunctions.dateTimeSubtract(dt, dur);
});

functionHandlers.set("mstominutes", (args, ctx) => {
  const ms = Number(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.msToMinutes(ms);
});

functionHandlers.set("mstohours", (args, ctx) => {
  const ms = Number(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.msToHours(ms);
});

functionHandlers.set("mstoseconds", (args, ctx) => {
  const ms = Number(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.msToSeconds(ms);
});

// =============================================================================
// Hash Functions
// =============================================================================

functionHandlers.set("md5", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.md5(str);
});

functionHandlers.set("sha1", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.sha1(str);
});

functionHandlers.set("sha256", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.sha256(str);
});

functionHandlers.set("sha384", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.sha384(str);
});

functionHandlers.set("sha512", (args, ctx) => {
  const str = ctx.getStringValue(ctx.evaluateExpression(args[0], ctx.solution));
  return BuiltInFunctions.sha512(str);
});

// =============================================================================
// RDF-Star Functions
// =============================================================================

functionHandlers.set("subject", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.subject(term);
});

functionHandlers.set("predicate", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.predicate(term);
});

functionHandlers.set("object", (args, ctx) => {
  const term = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.object(term);
});

functionHandlers.set("triple", (args, ctx) => {
  const subject = ctx.getTermFromExpression(args[0], ctx.solution) as
    | RDFTerm
    | undefined;
  const predicate = ctx.getTermFromExpression(args[1], ctx.solution) as
    | RDFTerm
    | undefined;
  const object = ctx.getTermFromExpression(args[2], ctx.solution) as
    | RDFTerm
    | undefined;
  return BuiltInFunctions.triple(subject, predicate, object);
});

// =============================================================================
// Conditional Functions (special handling required)
// Note: COALESCE and IF require lazy evaluation and are handled directly
// in FilterExecutor.evaluateFunction() rather than through this registry.
// =============================================================================

// COALESCE and IF are NOT in this registry because they need lazy evaluation
// (evaluating arguments only when needed). They remain in FilterExecutor.

// =============================================================================
// RFC-013 Temporal Functions
// =============================================================================

// DAYS_BETWEEN(a, b) → integer: days between two dateTimes
functionHandlers.set("days_between", (args, ctx) => {
  const date1 = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const date2 = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  const d1 = new Date(date1);
  const d2 = new Date(date2);
  return Math.floor((d2.getTime() - d1.getTime()) / (24 * 60 * 60 * 1000));
});

// MINUTES_BETWEEN(a, b) → integer: minutes between two dateTimes
functionHandlers.set("minutes_between", (args, ctx) => {
  const date1 = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const date2 = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  const d1 = new Date(date1);
  const d2 = new Date(date2);
  return Math.floor((d2.getTime() - d1.getTime()) / (60 * 1000));
});

// HOURS_BETWEEN(a, b) → decimal: hours between two dateTimes
functionHandlers.set("hours_between", (args, ctx) => {
  const date1 = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const date2 = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  const d1 = new Date(date1);
  const d2 = new Date(date2);
  return (d2.getTime() - d1.getTime()) / (60 * 60 * 1000);
});

// AGE_DAYS(dateTime) → integer: days from dateTime to NOW()
functionHandlers.set("age_days", (args, ctx) => {
  const dateStr = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const d = new Date(dateStr);
  const now = new Date();
  return Math.floor((now.getTime() - d.getTime()) / (24 * 60 * 60 * 1000));
});

// WEEK_NUMBER(dateTime) → integer: ISO week number
functionHandlers.set("week_number", (args, ctx) => {
  const dateStr = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const d = new Date(dateStr);
  // ISO 8601 week number calculation
  const tmp = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  tmp.setUTCDate(tmp.getUTCDate() + 4 - (tmp.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  return Math.ceil(
    ((tmp.getTime() - yearStart.getTime()) / (24 * 60 * 60 * 1000) + 1) / 7,
  );
});

// FORMAT_DATE(dateTime, pattern) → string: format date with pattern
// Supported patterns: YYYY, MM, DD, HH, mm, ss
functionHandlers.set("format_date", (args, ctx) => {
  const dateStr = ctx.getStringValue(
    ctx.evaluateExpression(args[0], ctx.solution),
  );
  const pattern = ctx.getStringValue(
    ctx.evaluateExpression(args[1], ctx.solution),
  );
  const d = new Date(dateStr);
  return pattern
    .replace("YYYY", String(d.getFullYear()))
    .replace("MM", String(d.getMonth() + 1).padStart(2, "0"))
    .replace("DD", String(d.getDate()).padStart(2, "0"))
    .replace("HH", String(d.getHours()).padStart(2, "0"))
    .replace("mm", String(d.getMinutes()).padStart(2, "0"))
    .replace("ss", String(d.getSeconds()).padStart(2, "0"));
});

// =============================================================================
// exo:eval — RFC c78cc5c8 Phase 1a (PR2 inert)
// =============================================================================
//
// Registered so the symbol exists in the SPARQL filter dispatcher (drift-guard
// + visibility for downstream tooling), but the handler itself throws
// `ExoQLEvalDisabledError` until PR3 (T4) flips `exoql.eval.enabled` and wires
// the recursive engine through `evaluateWithExoEval`. Calling `exo:eval` from
// a regular ExoQL.query path on PR2 surfaces the disabled-error so users see
// an explicit signal instead of a silent no-op.
functionHandlers.set("exo:eval", () => {
  // Imported lazily to avoid a circular dependency between
  // `infrastructure/sparql/filters` and `exoql/`.
  const { ExoQLEvalDisabledError } = require("../../../exoql/eval-errors") as {
    ExoQLEvalDisabledError: new () => Error;
  };
  throw new ExoQLEvalDisabledError();
});
