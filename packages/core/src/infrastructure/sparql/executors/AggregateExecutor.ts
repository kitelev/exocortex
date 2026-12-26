import type { GroupOperation, AggregateBinding, AggregateExpression, Expression, CustomAggregation, StandardAggregation } from "../algebra/AlgebraOperation";
// Value import (not `import type`): the class is instantiated below. Previously a
// lazy `require("../SolutionMapping")` fetched the runtime class — a workaround
// (Issue #534) that is now vestigial: `SolutionMapping` imports only rdf domain
// models, so there is no cycle back here. `require` is `undefined` under ESM
// (the CLI package's jest runs `--experimental-vm-modules`), which broke any
// aggregate query executed from a CLI test; the top-level import fixes that
// while staying behavior-preserving in the bundled CJS build.
import { SolutionMapping } from "../SolutionMapping";
import { Literal } from "../../../domain/models/rdf/Literal";
import { IRI } from "../../../domain/models/rdf/IRI";
import { BlankNode } from "../../../domain/models/rdf/BlankNode";
import { QuotedTriple } from "../../../domain/models/rdf/QuotedTriple";
import type { Object as RDFObject } from "../../../domain/models/rdf/Triple";
import { FilterExecutor } from "./FilterExecutor";
import { CustomAggregateRegistry, type Term } from "../aggregates/CustomAggregateRegistry";
import { BUILT_IN_AGGREGATES } from "../aggregates/BuiltInAggregates";

const XSD_INTEGER = new IRI("http://www.w3.org/2001/XMLSchema#integer");
const XSD_DECIMAL = new IRI("http://www.w3.org/2001/XMLSchema#decimal");
const XSD_DOUBLE = new IRI("http://www.w3.org/2001/XMLSchema#double");
const XSD_INTEGER_FAMILY = new Set(
  [
    "integer", "nonPositiveInteger", "negativeInteger", "long", "int", "short", "byte",
    "nonNegativeInteger", "unsignedLong", "unsignedInt", "unsignedShort", "unsignedByte", "positiveInteger",
  ].map((t) => `http://www.w3.org/2001/XMLSchema#${t}`),
);
const XSD_STRING = new IRI("http://www.w3.org/2001/XMLSchema#string");
/** Hex / binary / octal: numbers to Number(), not to XSD (req a38c0b2f). */
const JS_ONLY_NUMBER_PREFIX = /^0[xXbBoO]/; // Number() rejects a signed hex / binary / octal itself

/**
 * Type guard to check if an aggregation is a custom aggregation.
 */
function isCustomAggregation(agg: StandardAggregation | CustomAggregation): agg is CustomAggregation {
  return typeof agg === "object" && agg.type === "custom";
}

/**
 * One value of a MIN / MAX / SAMPLE argument: what the group holds (`term` — an RDF
 * term, or the JS primitive a BIND / expression produced) and what MIN / MAX compare
 * (`key` — the term's text; for a variable, the value the other aggregates read).
 */
interface GroupValue {
  term: unknown;
  key: unknown;
}

/**
 * How many values one SUM / AVG of a query left out (req a38c0b2f): values that are not
 * numbers, infinite values, and solutions whose argument expression failed — over all
 * groups. A plain variable argument that is unbound on a solution is absent, not skipped.
 */
export interface AggregateSkip {
  aggregation: "sum" | "avg";
  /** The variable the aggregate is bound to — `__aggN` for one inside an expression. */
  variable: string;
  /** The argument as the notice names it: `?v`, `DISTINCT ?v`, `expression`, `DISTINCT expression`. */
  argument: string;
  skipped: number;
}

export class AggregateExecutorError extends Error {
  constructor(message: string, cause?: Error) {
    super(message, cause ? { cause } : undefined);
    this.name = "AggregateExecutorError";
  }
}

export class AggregateExecutor {
  private readonly filterExecutor: FilterExecutor;
  /**
   * Skipped values per SUM / AVG of the query (req a38c0b2f), in the order the SELECTs give
   * them. A record is keyed by the aggregate's structure (function, DISTINCT, argument) and
   * its SELECT name, not by its binding object: the engine clones a subquery per outer
   * solution (EXISTS, a bind join, LATERAL). The unit is a RUN of a group step — its
   * operation after substitution, hashed: an uncorrelated clone repeats the same run and
   * adds nothing, a correlated clone is a run of its own (independent review, two rounds:
   * counting per solution undercounted rows with equal bindings). Within a run every
   * skipped value counts. HAVING / ORDER BY repeating a SELECT aggregate under an internal
   * `__aggN` is not counted again. `resetAggregateSkips` starts a new query.
   */
  private readonly skips = new Map<string, { entry: AggregateSkip; runs: Set<string> }>();
  /**
   * The SUM / AVG bindings of the group step being executed, with their record and whether
   * this run counts (undecided until the binding first skips — the run key is computed only
   * then, so a query that skips nothing never serialises its operation).
   */
  private counting: Map<AggregateBinding, { record: { entry: AggregateSkip; runs: Set<string> }; counts?: boolean }> | null =
    null;
  private runOperation: GroupOperation | null = null;
  private runKey: string | null = null;

  constructor() {
    this.filterExecutor = new FilterExecutor();
  }

  /** The SUM / AVG of the executed query that skipped at least one value (req a38c0b2f). */
  aggregateSkips(): AggregateSkip[] {
    return [...this.skips.values()].filter(({ entry }) => entry.skipped > 0).map(({ entry }) => ({ ...entry }));
  }

  /** Forget the record of the previous query (req a38c0b2f). */
  resetAggregateSkips(): void {
    this.skips.clear();
  }

  private static structureKey(binding: AggregateBinding): string | null {
    const expr = binding.expression;
    if (expr.aggregation !== "sum" && expr.aggregation !== "avg") return null;
    return JSON.stringify([expr.aggregation, expr.distinct === true, expr.expression ?? null]);
  }

  /**
   * Register the SUM / AVG of a group step in SELECT order and pick the bindings that count
   * in this run: none when the same run (same substituted operation) was counted before, and
   * never an internal `__aggN` that repeats a SELECT aggregate of the same step.
   */
  private beginSkipRun(operation: GroupOperation): void {
    const sumAvg = operation.aggregates.filter((aggregate) => AggregateExecutor.structureKey(aggregate) !== null);
    this.runOperation = operation;
    this.runKey = null;
    if (sumAvg.length === 0) {
      this.counting = null;
      return;
    }
    const named = new Set(
      sumAvg.filter((a) => !a.variable.startsWith("__agg")).map((a) => AggregateExecutor.structureKey(a)),
    );
    const counting = new Map<AggregateBinding, { record: { entry: AggregateSkip; runs: Set<string> }; counts?: boolean }>();
    for (const binding of sumAvg) {
      const structure = AggregateExecutor.structureKey(binding) as string;
      const internal = binding.variable.startsWith("__agg");
      if (internal && named.has(structure)) continue;
      const key = JSON.stringify([structure, internal ? null : binding.variable]);
      let record = this.skips.get(key);
      if (record === undefined) {
        const expr = binding.expression;
        const argExpr = expr.expression;
        const arg =
          argExpr?.type === "variable"
            ? `?${(argExpr as import("../algebra/AlgebraOperation").VariableExpression).name}`
            : "expression";
        record = {
          entry: {
            aggregation: expr.aggregation as "sum" | "avg",
            variable: binding.variable,
            argument: expr.distinct ? `DISTINCT ${arg}` : arg,
            skipped: 0,
          },
          runs: new Set<string>(),
        };
        this.skips.set(key, record);
      }
      counting.set(binding, { record });
    }
    this.counting = counting;
  }

  private recordSkips(binding: AggregateBinding | undefined, skipped: number): void {
    if (binding === undefined || skipped === 0) return;
    const slot = this.counting?.get(binding);
    if (slot === undefined) return;
    if (slot.counts === undefined) {
      // A run seen before (the same substituted operation) adds nothing.
      if (this.runKey === null) this.runKey = AggregateExecutor.hash(JSON.stringify(this.runOperation));
      slot.counts = !slot.record.runs.has(this.runKey);
      slot.record.runs.add(this.runKey);
    }
    if (slot.counts) slot.record.entry.skipped += skipped;
  }

  /** cyrb53 — a 53-bit string hash; the run set keeps it instead of the operation's JSON. */
  private static hash(text: string): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  execute(
    operation: GroupOperation,
    inputSolutions: SolutionMapping[]
  ): SolutionMapping[] {
    // req a38c0b2f — the record lists SUM / AVG in their SELECT order, whichever skips first.
    this.beginSkipRun(operation);

    // SPARQL 1.1 §18.2.4.1: GROUP BY over an empty input has no group, so no row;
    // only the implicit group of an aggregate without GROUP BY exists over an
    // empty input (COUNT(*) = 0). With a GROUP BY variable `groupSolutions` finds
    // no group by itself. Since ems__Bug 38328fc every GROUP BY key — an expression
    // too — yields a group variable, so this guard is defensive: kept for a group
    // built without variables (it would fall into the implicit single group).
    // An empty group built for any GROUP BY used to answer a phantom row with an
    // unbound key (ems__Bug 2653916f).
    if (operation.explicit === true && inputSolutions.length === 0) {
      return [];
    }

    const groups = this.groupSolutions(inputSolutions, operation.variables);
    const results: SolutionMapping[] = [];

    for (const [_groupKey, groupSolutions] of groups.entries()) {
      const resultBindings: Map<string, unknown> = new Map();

      for (const varName of operation.variables) {
        if (groupSolutions.length > 0) {
          const term = groupSolutions[0].get(varName);
          if (term !== undefined && term !== null) {
            resultBindings.set(varName, term);
          }
        }
      }

      for (const aggregate of operation.aggregates) {
        const value = this.computeAggregate(
          aggregate.expression,
          groupSolutions,
          aggregate,
        );
        resultBindings.set(aggregate.variable, value);
      }

      // Create a fresh result with ONLY GROUP BY variables and aggregate results
      // Per SPARQL 1.1 spec: aggregated results should contain only:
      // 1. Variables from GROUP BY clause
      // 2. Variables bound to aggregate expressions
      // This fixes Issue #534 Blocker 1: aggregate functions returning extra variables
      const result = new SolutionMapping();
      for (const [key, value] of resultBindings.entries()) {
        // `resultBindings` is `Map<string, unknown>`; the lazy `require`
        // previously typed the class as `any`, silently accepting these values.
        // Runtime behaviour is unchanged — cast to the set() param type.
        // An unbound aggregate (MIN / MAX of no values) is absent from the row, not
        // an `undefined` entry — otherwise it reads as bound (ems__Bug 37c80e59).
        if (value === undefined) continue;
        result.set(key, value as Parameters<typeof result.set>[1]);
      }
      results.push(result);
    }

    return results;
  }

  private groupSolutions(
    solutions: SolutionMapping[],
    groupVariables: string[]
  ): Map<string, SolutionMapping[]> {
    const groups = new Map<string, SolutionMapping[]>();

    if (groupVariables.length === 0) {
      groups.set("", solutions);
      return groups;
    }

    for (const solution of solutions) {
      const key = this.computeGroupKey(solution, groupVariables);
      const existing = groups.get(key);
      if (existing) {
        existing.push(solution);
      } else {
        groups.set(key, [solution]);
      }
    }

    return groups;
  }

  private computeGroupKey(solution: SolutionMapping, variables: string[]): string {
    return variables
      .map((v) => {
        const term = solution.get(v);
        if (term === undefined || term === null) return "";
        return this.termToString(term);
      })
      .join("|");
  }

  /**
   * Group key of one bound term: its RDF identity, not its text (SPARQL 1.1 §18.5 — a group is
   * the solutions with the same TERM). `1` and `"1"`, an IRI and the string of its text,
   * `"x"@en` and `"x"@de` are different groups (ems__Bug da2d78ac). A plain literal and
   * `xsd:string` are one term (RDF 1.1; Literal already lower-cases a language tag). The
   * engine's own JS values key as the literal they stand for — a string as a plain literal, a
   * number and a boolean in their XSD type (0, false and "" included — ems__Bug fc7c54c7).
   */
  private termToString(term: unknown): string {
    const XSD = "http://www.w3.org/2001/XMLSchema#";
    if (term instanceof Literal) {
      if (term.language) return `L@${term.language}--${term.direction ?? ""}\u0000${term.value}`;
      const dt = term.datatype?.value ?? `${XSD}string`;
      return `L^${dt}\u0000${term.value}`;
    }
    if (term instanceof IRI) return `I\u0000${term.value}`;
    if (term instanceof BlankNode) return `B\u0000${term.id}`;
    if (term instanceof QuotedTriple) return `Q\u0000${term.toString()}`;
    if (typeof term === "string") return `L^${XSD}string\u0000${term}`;
    if (typeof term === "number") {
      return `L^${XSD}${Number.isInteger(term) ? "integer" : "decimal"}\u0000${String(term)}`;
    }
    if (typeof term === "boolean") return `L^${XSD}boolean\u0000${String(term)}`;
    if (term && typeof term === "object") {
      if ("value" in term) return `O\u0000${String(term.value)}`;
      if ("id" in term) return `O\u0000${String(term.id)}`;
    }
    return `O\u0000${String(term)}`;
  }

  private computeAggregate(
    expr: AggregateExpression,
    solutions: SolutionMapping[],
    binding?: AggregateBinding,
  ): RDFObject | string | undefined {
    // Handle custom aggregates first
    if (isCustomAggregation(expr.aggregation)) {
      return this.computeCustomAggregate(expr, solutions);
    }

    const aggregation = expr.aggregation;
    if (aggregation === "min" || aggregation === "max" || aggregation === "sample") {
      return this.computeGroupTermAggregate(aggregation, this.extractGroupValues(expr, solutions));
    }

    if (aggregation === "sum" || aggregation === "avg") {
      return this.computeSumOrAvg(aggregation, expr, solutions, binding);
    }

    const values = this.extractValues(expr, solutions);

    switch (aggregation) {
      case "count": {
        const count = this.computeCount(values, expr.distinct);
        return new Literal(String(count), XSD_INTEGER);
      }

      case "group_concat": {
        // SPARQL 1.1 §18.5.1.7: the separator defaults to one space only when it is absent —
        // SEPARATOR="" joins with nothing — and an empty multiset gives the empty string. It
        // used to answer a lone space, the stand-in for a Literal that could not be empty
        // (ems__Bug 91bed780).
        const concat = this.computeGroupConcat(values, expr.separator ?? " ", expr.distinct);
        return concat.length > 0 ? new Literal(concat, XSD_STRING) : Literal.emptyString(XSD_STRING);
      }

      default: {
        // This ensures exhaustive check - if we get here, TypeScript knows aggregation is never
        const _exhaustiveCheck: never = aggregation;
        throw new AggregateExecutorError(`Unknown aggregation function: ${_exhaustiveCheck}`);
      }
    }
  }

  /**
   * SUM / AVG over the numbers of the group (req a38c0b2f, founder decision 26.12.2026):
   * a value that is not a number and a solution whose argument fails are skipped — the
   * answer is computed over the rest, a deliberate deviation from SPARQL 1.1 §18.5.1,
   * where they make the aggregate unbound — and every skipped value is counted, so the
   * CLI can say how many were left out. The answers are otherwise those of before.
   */
  private computeSumOrAvg(
    aggregation: "sum" | "avg",
    expr: AggregateExpression,
    solutions: SolutionMapping[],
    binding: AggregateBinding | undefined,
  ): RDFObject {
    const { items, failed } = this.extractNumericArgument(expr, solutions);
    // DISTINCT: the same key COUNT(DISTINCT) dedups by (the value's text), first kept.
    const kept = expr.distinct ? this.distinctItems(items) : items;
    const { nums, dropped, skipped } = this.numericValues(kept);
    this.recordSkips(binding, failed.length + skipped.length);

    if (aggregation === "sum") {
      if (nums.length === 0 && dropped > 0) return new Literal("NaN", XSD_DOUBLE);
      const sum = nums.reduce((acc, n) => acc + n, 0);
      // op:numeric-add keeps integers integer (SPARQL 1.1 §18.5.1.3): a sum over a variable
      // bound only to xsd:integer-family literals is xsd:integer (ems__Bug 5108e43) — and only
      // while the arithmetic is exact: every partial sum a safe integer, else the value may be
      // rounded and must not wear a type that promises precision. An empty group keeps the
      // historical "0"^^xsd:decimal.
      if (nums.length > 0 && this.exactIntegerSum(nums) && this.variableBoundToIntegersOnly(expr, solutions)) {
        return new Literal(String(sum), XSD_INTEGER);
      }
      return this.finiteDecimal(sum);
    }

    if (nums.length === 0) return dropped > 0 ? new Literal("NaN", XSD_DOUBLE) : new Literal("0", XSD_DECIMAL);
    // Σ/n as before; only when the sum overflows (finite values ~1e308) fall back to a
    // running mean, so ordinary groups keep byte-identical results.
    const sum = nums.reduce((acc, n) => acc + n, 0);
    if (Number.isFinite(sum)) return this.finiteDecimal(sum / nums.length);
    // Σ(x/n): each term is bounded by |x|, so neither huge same-sign nor mixed-sign
    // values overflow (a running mean x − mean does, review of PR #4785).
    const n = nums.length;
    return this.finiteDecimal(nums.reduce((acc, x) => acc + x / n, 0));
  }

  /**
   * The values of a SUM / AVG argument, and how many solutions failed to give one
   * (req a38c0b2f). A plain variable argument unbound on a solution is absent — not a
   * failure; any other argument that throws or yields nothing is a failed solution.
   * The values are unwrapped as extractValues does: a variable to its lexical value, a
   * term from a function or cast (xsd:decimal(?v)) to its value (ems__Bug 2da02a2a).
   */
  private extractNumericArgument(
    expr: AggregateExpression,
    solutions: SolutionMapping[],
  ): { items: Array<{ value: unknown; solution: SolutionMapping }>; failed: SolutionMapping[] } {
    const argument = expr.expression;
    if (!argument) return { items: solutions.map((solution) => ({ value: 1, solution })), failed: [] };
    const isVariable = argument.type === "variable";
    const items: Array<{ value: unknown; solution: SolutionMapping }> = [];
    const failed: SolutionMapping[] = [];
    for (const solution of solutions) {
      let value = this.evaluateExpression(argument, solution);
      if (value !== null && typeof value === "object" && "value" in value) {
        value = (value as { value: unknown }).value;
      }
      if (value === undefined || value === null) {
        if (!isVariable) failed.push(solution);
        continue;
      }
      items.push({ value, solution });
    }
    return { items, failed };
  }

  /**
   * SUM(DISTINCT) / AVG(DISTINCT): the key COUNT(DISTINCT) dedups by (the value's text), first
   * occurrence kept. Before, sum/avg ignored DISTINCT (ems__Bug fca69faa).
   */
  private distinctItems<T extends { value: unknown }>(items: T[]): T[] {
    const seen = new Set<string>();
    return items.filter((item) => {
      const key = String(item.value);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * MIN / MAX / SAMPLE answer one of the group's values — the RDF term itself, with its
   * datatype, language and IRI-ness (SPARQL 1.1 §18.5.1.5–§18.5.1.8). They used to build
   * a NEW literal from the JS value: `"42"^^xsd:integer` came out as `"42"^^xsd:decimal`,
   * an IRI or a date as an xsd:string, and SAMPLE ran parseFloat over text
   * ("2026-10-06T09:35" → 2026) (ems__Bug 2e597cb5, ems__Bug 03904911).
   *
   * Which value MIN / MAX pick is unchanged for a variable or a JS value — the same
   * comparison of its text as before; a term yielded by an expression (COALESCE(?n, 0))
   * is now compared by its text too, not by its N-Triples string. The answer is the
   * chosen value's own term. SAMPLE (with or without DISTINCT) answers the first value
   * of the group; SPARQL allows any.
   */
  private computeGroupTermAggregate(
    aggregation: "min" | "max" | "sample",
    values: GroupValue[]
  ): RDFObject | string | undefined {
    const chosen = aggregation === "sample" ? values[0] : this.computeExtreme(values, aggregation);
    // A group with no values has an unbound MIN / MAX / SAMPLE (SPARQL 1.1 §18.5.1).
    // MIN / MAX used to build Literal(""), which throws and failed the whole query
    // (ems__Bug 37c80e59); SAMPLE answered a lone space (ems__Bug 03904911).
    if (chosen === undefined) return undefined;
    return this.groupValueTerm(chosen.term);
  }

  /**
   * The value MIN / MAX choose: the least / greatest `key` — compared as before. Equal
   * keys from DIFFERENT terms (5 and "5", "42"^^xsd:integer and "42.0"^^xsd:decimal)
   * are ordered by the term's N-Triples form, so the answer does not depend on the
   * order the solutions arrive in (a pruned and a full store give the same term).
   */
  private computeExtreme(values: GroupValue[], aggregation: "min" | "max"): GroupValue | undefined {
    if (values.length === 0) return undefined;
    // Numeric comparison only when EVERY key is numeric — see asAllNumeric.
    const nums = this.asAllNumeric(values.map((v) => v.key));
    const keys = nums ?? values.map((v) => String(v.key));
    const ties = values.map((v) => String(this.groupValueTerm(v.term) ?? ""));
    let best = 0;
    for (let i = 1; i < keys.length; i++) {
      const order =
        keys[i] < keys[best] ? -1 : keys[i] > keys[best] ? 1 : ties[i] < ties[best] ? -1 : ties[i] > ties[best] ? 1 : 0;
      if (aggregation === "min" ? order < 0 : order > 0) best = i;
    }
    return values[best];
  }

  /**
   * The term an aggregate answers for a group value: an RDF term as it is. A JS value
   * (of a BIND or an expression) carries no RDF type the engine knows (ems__Bug
   * 864dc82a), so it answers as before: a number as xsd:decimal, anything else as its
   * text in xsd:string. ⛔ Not "the literal of its JS kind" (integer / boolean): a whole
   * result of a division — ROUND(?marked * 1000 / ?days) / 10, xsd:decimal by SPARQL —
   * would turn xsd:integer in stored queries that answer right today. The price: sameTerm
   * applies the JS-kind rule, so HAVING (sameTerm(MAX(?n + 1), 43)) is false, as before.
   * The empty string answers as the JS string "" — the form an expression yields it in;
   * bound, it becomes the empty literal (SolutionMapping.set, ems__Bug 91bed780). It used
   * to fail the whole query.
   */
  private groupValueTerm(term: unknown): RDFObject | string | undefined {
    if (term instanceof Literal || term instanceof IRI || term instanceof BlankNode || term instanceof QuotedTriple) {
      return term;
    }
    if (typeof term === "number") return new Literal(String(term), XSD_DECIMAL);
    const text = String(term);
    if (text === "") return "";
    return new Literal(text, XSD_STRING);
  }

  /**
   * Compute a custom aggregate function.
   *
   * First checks the CustomAggregateRegistry for user-registered aggregates,
   * then falls back to built-in aggregates (median, variance, etc.).
   *
   * @param expr - The aggregate expression with custom aggregation
   * @param solutions - The solution mappings in the group
   * @returns The computed aggregate result as a Literal
   * @throws AggregateExecutorError if the custom aggregate is not found
   */
  private computeCustomAggregate(
    expr: AggregateExpression,
    solutions: SolutionMapping[]
  ): Literal {
    const customAgg = expr.aggregation as CustomAggregation;
    const iri = customAgg.iri;

    // First check user-registered aggregates
    const registry = CustomAggregateRegistry.getInstance();
    let aggregate = registry.get(iri);

    // Fall back to built-in aggregates
    if (!aggregate) {
      aggregate = BUILT_IN_AGGREGATES[iri];
    }

    if (!aggregate) {
      throw new AggregateExecutorError(
        `Unknown custom aggregate function: ${iri}. ` +
        `Register it with CustomAggregateRegistry.getInstance().register() or use a built-in aggregate.`
      );
    }

    // Initialize accumulator state
    const state = aggregate.init();

    // DISTINCT: each value (each pair, for a two-argument aggregate) reaches step once,
    // keyed by String(value) — the lexical text for a variable, the N-Triples form for a
    // term an expression yields; an unbound value gets its own key, so it cannot collide
    // with the literal "null". Aggregates get no distinct flag, so they cannot honour it
    // themselves (ems__Bug c53550cd).
    const seen = expr.distinct ? new Set<string>() : null;

    // Extract and process values
    for (const solution of solutions) {
      let value: Term = null;

      if (expr.expression) {
        const evaluated = this.evaluateExpression(expr.expression, solution);
        if (evaluated !== undefined) {
          value = evaluated as Term;
        }
      } else {
        // COUNT(*) style - pass a marker value
        value = 1;
      }

      // Second column for a two-argument aggregate. Evaluated per solution like the
      // first, and left undefined when the aggregate takes one column — so every
      // existing aggregate sees exactly the call it saw before #3994.
      let value2: Term | undefined = undefined;
      if (expr.expression2) {
        const evaluated2 = this.evaluateExpression(expr.expression2, solution);
        value2 = evaluated2 === undefined ? null : (evaluated2 as Term);
      }

      if (seen) {
        const keyOf = (v: unknown): string => (v === null || v === undefined ? "\u0000unbound" : String(v));
        const key = expr.expression2 ? JSON.stringify([keyOf(value), keyOf(value2)]) : keyOf(value);
        if (seen.has(key)) continue;
        seen.add(key);
      }

      aggregate.step(state, value, value2);
    }

    // Finalize and return result
    return aggregate.finalize(state);
  }

  /** Every partial sum of the integers is a safe integer, so the result is exact. */
  private exactIntegerSum(nums: number[]): boolean {
    let acc = 0;
    for (const n of nums) {
      acc += n;
      if (!Number.isSafeInteger(n) || !Number.isSafeInteger(acc)) return false;
    }
    return true;
  }

  /**
   * True when the aggregate argument is a variable and every solution that binds it binds an
   * xsd:integer (or a type derived from it). Computed expressions yield untyped JS values
   * (ems__Bug 864dc82a), so they keep the decimal result.
   */
  private variableBoundToIntegersOnly(expr: AggregateExpression, solutions: SolutionMapping[]): boolean {
    if (!expr.expression || expr.expression.type !== "variable") return false;
    const name = (expr.expression as import("../algebra/AlgebraOperation").VariableExpression).name;
    let bound = 0;
    for (const solution of solutions) {
      const term = solution.get(name);
      if (term == null) continue; // unbound: not part of the sum
      if (!(term instanceof Literal) || !XSD_INTEGER_FAMILY.has(term.datatype?.value ?? "")) return false;
      // An ill-formed lexical form ("abc", "1.5" under xsd:integer) is not an integer value.
      if (!/^\s*[+-]?[0-9]+\s*$/.test(term.value) || !Number.isSafeInteger(Number(term.value))) return false;
      bound++;
    }
    return bound > 0;
  }

  private extractValues(expr: AggregateExpression, solutions: SolutionMapping[]): unknown[] {
    if (!expr.expression) {
      return solutions.map(() => 1);
    }

    const values: unknown[] = [];
    for (const solution of solutions) {
      let value = this.evaluateExpression(expr.expression, solution);
      // A function or cast argument (SUM(xsd:decimal(?v)), AVG(xsd:double(?v))) evaluates to
      // an RDF term object, while a variable argument is already unwrapped to its lexical
      // value above. Unwrap the term the same way: numericValues parses
      // String(value), and String(Literal) is `"1.5"^^<…#decimal>` — parseFloat gave NaN,
      // the value was dropped, and SUM answered 0 (ems__Bug 2da02a2a).
      if (value !== null && typeof value === "object" && "value" in value) {
        value = (value as { value: unknown }).value;
      }
      if (value !== undefined && value !== null) {
        values.push(value);
      }
    }

    return values;
  }

  /**
   * The values of a MIN / MAX / SAMPLE argument, each with the term it came from.
   * A variable gives its bound term; any other expression the value FilterExecutor
   * evaluates it to — a term (COALESCE(?n, 0), "x"@en) or a JS primitive. `key` is the
   * term's text — what evaluateExpression gives a variable — so MIN / MAX compare
   * "42"^^xsd:integer as 42, not as its N-Triples string.
   */
  private extractGroupValues(expr: AggregateExpression, solutions: SolutionMapping[]): GroupValue[] {
    const argument = expr.expression;
    if (!argument) return solutions.map(() => ({ term: 1, key: 1 }));

    const values: GroupValue[] = [];
    for (const solution of solutions) {
      let term: unknown;
      if (argument.type === "variable") {
        term = solution.get((argument as import("../algebra/AlgebraOperation").VariableExpression).name);
      } else {
        try {
          term = this.filterExecutor.evaluateExpression(argument, solution);
        } catch {
          // An evaluation error leaves the value out (SPARQL 1.1 §18.5.1).
          term = undefined;
        }
      }
      if (term === undefined || term === null) continue;
      const key = typeof term === "object" && "value" in term ? (term as { value: unknown }).value : term;
      values.push({ term, key });
    }
    return values;
  }

  /**
   * Evaluate an expression against a solution mapping.
   * Supports all expression types including arithmetic, function calls, and BIND-computed values.
   *
   * This enables aggregate functions to work with:
   * - Simple variables: AVG(?duration) where ?duration is BIND-computed
   * - Arithmetic expressions: SUM(?end - ?start)
   * - Function calls: AVG(HOURS(?end) - HOURS(?start))
   * - Nested expressions: SUM((?end - ?start) / 60000)
   */
  private evaluateExpression(expr: Expression, solution: SolutionMapping): unknown {
    // For variable expressions, we need special handling to extract values properly
    if (expr.type === "variable") {
      const term = solution.get((expr as import("../algebra/AlgebraOperation").VariableExpression).name);
      if (term === undefined || term === null) return undefined;

      // Handle raw primitive values (from BIND computations)
      if (typeof term === "number") {
        return term;
      }
      if (typeof term === "string") {
        return term;
      }
      if (typeof term === "boolean") {
        return term;
      }

      // Handle RDF terms with .value property (Literal, IRI)
      if (typeof term === "object" && "value" in term) {
        return (term as { value: string }).value;
      }

      // Fallback: return as-is
      return term;
    }

    // For literal expressions, return the value directly
    if (expr.type === "literal") {
      return (expr as import("../algebra/AlgebraOperation").LiteralExpression).value;
    }

    // For all other expression types (arithmetic, function, comparison, etc.),
    // delegate to FilterExecutor which has full expression evaluation support
    try {
      const value = this.filterExecutor.evaluateExpression(expr, solution);
      // A language-tagged constant now evaluates to its Literal (ems__Bug 97ebe042);
      // the aggregates read its text, as they do for a variable bound to one.
      if (value instanceof Literal && value.language) return value.value;
      return value;
    } catch {
      // If evaluation fails (e.g., missing variable, type error), return undefined
      // This matches SPARQL semantics where errors result in unbound values
      return undefined;
    }
  }

  private computeCount(values: unknown[], distinct: boolean): number {
    if (distinct) {
      return new Set(values.map((v) => String(v))).size;
    }
    return values.length;
  }

  /**
   * ⛔ Number(), not parseFloat: parseFloat takes the numeric PREFIX, so a sum over
   * xsd:dateTime values answered the sum of their YEARS — a plausible wrong number rather
   * than no number (review of ems__Bug 2da02a2a; the same rule asAllNumeric applies to
   * MIN/MAX). A non-numeric value is skipped, an empty string is not a zero.
   *
   * req a38c0b2f: every skipped item is returned (`skipped`) — infinite ones (`dropped`, as
   * before) and the non-numbers: a text that is not wholly a number («12кг», a date, "true", "", "NaN"),
   * a JS NaN, and the JS-only prefixed forms 0x…/0b…/0o… — Number() reads "0x1F" as 31,
   * but it is no numeric lexical form of XSD, so it is not a number here.
   */
  private numericValues<T extends { value: unknown }>(items: T[]): { nums: number[]; dropped: number; skipped: T[] } {
    // ⛔ Finite only (bug 5e003fec): "Infinity" and "1e309" passed the isNaN filter and
    // SUM/AVG answered "Infinity"^^xsd:decimal, which is no valid decimal. An infinite
    // value is skipped like a non-numeric one and counted, so a group of only infinite
    // values answers NaN^^xsd:double rather than the empty-group 0.
    const nums: number[] = [];
    let dropped = 0;
    const skipped: T[] = [];
    const take = (item: T, n: number) => {
      if (Number.isFinite(n)) {
        nums.push(n);
        return;
      }
      if (!Number.isNaN(n)) dropped++;
      skipped.push(item);
    };
    for (const item of items) {
      const v = item.value;
      if (typeof v === "number") {
        take(item, v);
        continue;
      }
      const text = String(v).trim();
      if (text === "" || JS_ONLY_NUMBER_PREFIX.test(text)) {
        skipped.push(item);
        continue;
      }
      // xsd:double spells infinity "INF" / "+INF" / "-INF"; Number() reads those as NaN.
      take(item, text === "INF" || text === "+INF" ? Infinity : text === "-INF" ? -Infinity : Number(text));
    }
    return { nums, dropped, skipped };
  }

  /** A decimal result, or NaN^^xsd:double when it overflowed (finite input, e.g. 1e308 + 1e308). */
  private finiteDecimal(v: number): Literal {
    return Number.isFinite(v) ? new Literal(String(v), XSD_DECIMAL) : new Literal("NaN", XSD_DOUBLE);
  }

  /**
   * Strict numeric coercion for MIN/MAX (computeExtreme).
   *
   * ⛔ `parseFloat` takes the NUMERIC PREFIX of a string, so every ISO-8601 timestamp
   *    parsed as its year and MIN/MAX silently answered `"2026"^^xsd:decimal` instead of
   *    the timestamp (task 0c24668f, measured on the live graph):
   *
   *      parseFloat("2026-08-02T20:07:15")  →  2026   (isNaN: false)   ⛔
   *      Number("2026-08-02T20:07:15")      →  NaN                     ✅
   *
   * ⛤ `Number()` requires the WHOLE string to be numeric, which is exactly the question
   *    being asked. Its one quirk — `Number("") === 0` — is excluded explicitly, otherwise
   *    an empty binding would join the numeric branch as a zero.
   *
   * ⛔ Returns null unless EVERY value is numeric. A single number among timestamps used to
   *    flip the whole set into the numeric branch, collapsing the dates to years AND dropping
   *    the non-numeric ones through the `isNaN` filter — the aggregate then answered over a
   *    subset nobody asked for. Mixed sets therefore fall through to lexical comparison,
   *    which for ISO-8601 coincides with chronological order (the same property that makes
   *    `ORDER BY DESC(?dateTime)` correct today).
   */
  private asAllNumeric(values: unknown[]): number[] | null {
    const nums: number[] = [];
    for (const v of values) {
      if (typeof v === "number") {
        nums.push(v);
        continue;
      }
      const text = String(v).trim();
      if (text === "") return null;
      const n = Number(text);
      if (Number.isNaN(n)) return null;
      nums.push(n);
    }
    return nums.length > 0 ? nums : null;
  }

  private computeGroupConcat(values: unknown[], separator: string, distinct: boolean): string {
    let strs = values.map((v) => String(v));

    if (distinct) {
      strs = [...new Set(strs)];
    }

    return strs.join(separator);
  }
}
