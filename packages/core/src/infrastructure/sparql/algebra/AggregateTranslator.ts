
import { AlgebraTranslatorError } from "./AlgebraTranslatorError";
import type {
  ArithmeticExpression,
  Expression,
  OrderComparator,
  AggregateBinding,
  AggregateExpression,
} from "./AlgebraOperation";
import type {
  SparqljsExpression,
  SparqljsAggregateExpression,
  OperationExpression,
  Grouping,
  Ordering,
  Variable as SparqljsVariable,
} from "../SparqljsTypes";
import { isVariableExpression, isFunctionCallExpression } from "../SparqljsTypes";
import { CustomAggregateRegistry } from "../aggregates/CustomAggregateRegistry";
import { BUILT_IN_AGGREGATES, EXO_AGGREGATE_NS } from "../aggregates/BuiltInAggregates";
import { unaryArithmeticOperator, unaryToArithmetic } from "./ExpressionTranslator";

/**
 * Translates SPARQL aggregate-related constructs from the sparqljs AST
 * into the internal algebra representation.
 *
 * This module handles:
 * - Aggregate expressions (COUNT, SUM, AVG, MIN, MAX, GROUP_CONCAT, SAMPLE)
 * - Custom aggregates (SPARQL 1.2)
 * - GROUP BY variable extraction
 * - HAVING expression extraction and transformation
 * - Nested aggregate collection within arithmetic expressions
 * - Expression transformation with pre-computed aggregate variables
 * - ORDER BY comparator translation
 */
export class AggregateTranslator {
  /**
   * Counter for generating unique aggregate variable names.
   */
  private aggregateCounter = 0;

  private readonly translateExpressionFn: (expr: SparqljsExpression) => Expression;

  constructor(deps: {
    translateExpression: (expr: SparqljsExpression) => Expression;
  }) {
    this.translateExpressionFn = deps.translateExpression;
  }

  /** Reset the aggregate counter for each query translation. */
  resetCounter(): void {
    this.aggregateCounter = 0;
  }

  /**
   * Extract all aggregate bindings from SELECT variables with mapping.
   */
  extractAggregatesWithMapping(
    variables: SparqljsVariable[],
    aggregateVarMap: Map<SparqljsExpression, string>
  ): AggregateBinding[] {
    if (!variables) return [];

    const aggregates: AggregateBinding[] = [];

    for (const v of variables) {
      if (!isVariableExpression(v)) continue;

      if ("type" in v.expression && v.expression.type === "aggregate") {
        aggregates.push({
          variable: v.variable.value,
          expression: this.translateAggregateExpression(v.expression as SparqljsAggregateExpression),
        });
        aggregateVarMap.set(v.expression, v.variable.value);
      } else {
        const customIri = this.customAggregateIri(v.expression);
        if (customIri) {
          aggregates.push({
            variable: v.variable.value,
            expression: this.translateCustomAggregateFunctionCall(v.expression, customIri),
          });
          aggregateVarMap.set(v.expression, v.variable.value);
        } else {
          this.collectNestedAggregates(v.expression, aggregates, aggregateVarMap);
        }
      }
    }

    return aggregates;
  }

  extractGroupVariables(group: Grouping[] | undefined): string[] {
    if (!group) return [];

    return group
      .filter((g: Grouping) => g.expression && "termType" in g.expression && g.expression.termType === "Variable")
      .map((g: Grouping) => (g.expression as { value: string }).value);
  }

  /**
   * Extract and translate HAVING expressions.
   */
  extractHavingExpressions(
    having: SparqljsExpression[] | undefined,
    aggregates: AggregateBinding[],
    aggregateVarMap: Map<SparqljsExpression, string>
  ): Expression[] {
    if (!having || having.length === 0) return [];

    for (const expr of having) {
      this.collectNestedAggregates(expr, aggregates, aggregateVarMap);
    }

    return having.map((expr) =>
      this.transformExpressionWithAggregateVars(expr, aggregateVarMap)
    );
  }

  /**
   * Transform an expression by replacing aggregate sub-expressions with
   * variable references to their pre-computed values.
   */
  transformExpressionWithAggregateVars(
    expr: SparqljsExpression,
    aggregateVarMap: Map<SparqljsExpression, string>
  ): Expression {
    const mappedVar = aggregateVarMap.get(expr);
    if (mappedVar !== undefined) {
      return { type: "variable", name: mappedVar };
    }

    if ("type" in expr && expr.type === "operation" && "args" in expr) {
      const opExpr = expr as OperationExpression;

      // EXISTS / NOT EXISTS take a graph pattern, not expressions, and an
      // aggregate of this query level cannot occur inside it — the full
      // expression translator owns it. Through the argument filter below the
      // pattern was dropped or rejected ("Unsupported expression structure"), so
      // EXISTS failed in HAVING and in SELECT expressions (ems__Bug 2653916f).
      if (opExpr.operator === "exists" || opExpr.operator === "notexists") {
        return this.translateExpressionFn(expr);
      }

      // IN / NOT IN carry their list as an array argument, which the filter below
      // dropped — the condition then held for no group (ems__Bug 2f27f300).
      if ((opExpr.operator === "in" || opExpr.operator === "notin") && Array.isArray(opExpr.args[1])) {
        return {
          type: "in",
          expression: this.transformExpressionWithAggregateVars(opExpr.args[0] as SparqljsExpression, aggregateVarMap),
          list: (opExpr.args[1] as SparqljsExpression[]).map((item) =>
            this.transformExpressionWithAggregateVars(item, aggregateVarMap)
          ),
          negated: opExpr.operator === "notin",
        };
      }

      const transformedArgs = opExpr.args
        .filter((arg): arg is SparqljsExpression => !Array.isArray(arg) && !("patterns" in arg))
        .map((arg: SparqljsExpression) =>
          this.transformExpressionWithAggregateVars(arg, aggregateVarMap)
        );

      const comparisonOps = ["=", "!=", "<", ">", "<=", ">="];
      const logicalOps = ["&&", "||", "!"];
      const arithmeticOps = ["+", "-", "*", "/"];

      if (comparisonOps.includes(opExpr.operator)) {
        return {
          type: "comparison",
          operator: opExpr.operator as "=" | "!=" | "<" | ">" | "<=" | ">=",
          left: transformedArgs[0],
          right: transformedArgs[1],
        };
      }

      if (logicalOps.includes(opExpr.operator)) {
        return {
          type: "logical",
          operator: opExpr.operator as "&&" | "||" | "!",
          operands: transformedArgs,
        };
      }

      if (arithmeticOps.includes(opExpr.operator)) {
        return {
          type: "arithmetic",
          operator: opExpr.operator as ArithmeticExpression["operator"],
          left: transformedArgs[0],
          right: transformedArgs[1],
        };
      }

      const unaryOperator = unaryArithmeticOperator(opExpr.operator);
      if (unaryOperator !== undefined) {
        return unaryToArithmetic(unaryOperator, transformedArgs[0]);
      }

      return {
        type: "function",
        function: opExpr.operator,
        args: transformedArgs,
      };
    }

    // A function call (xsd:integer(COUNT(*)), STR(MAX(?x))) whose argument holds an
    // aggregate of this level reads the aggregate's variable (ems__Bug 2f27f300).
    const callType = "type" in expr ? (expr as { type: string }).type : undefined;
    if (callType === "functionCall" || callType === "functioncall") {
      const call = expr as import("sparqljs").FunctionCallExpression;
      return {
        type: "functionCall",
        function: call.function,
        args: call.args.map((a: SparqljsExpression) => this.transformExpressionWithAggregateVars(a, aggregateVarMap)),
      };
    }

    return this.translateExpressionFn(expr);
  }

  /**
   * Translate an ORDER BY condition. With `aggregateVarMap` the condition holds an
   * aggregate of this query level, which reads its group's pre-computed value
   * (SPARQL 1.1 §18.2.4.1 replaces it with aggi); without, the condition is an
   * ordinary expression (ems__Bug 2653916f).
   */
  translateOrderComparator(
    order: Ordering,
    aggregateVarMap?: Map<SparqljsExpression, string>
  ): OrderComparator {
    return {
      expression: aggregateVarMap
        ? this.transformExpressionWithAggregateVars(order.expression, aggregateVarMap)
        : this.translateExpressionFn(order.expression),
      descending: order.descending || false,
    };
  }

  /**
   * Collect the aggregates of `expr` (HAVING / ORDER BY condition) into
   * `aggregates`, each under a fresh variable recorded in `aggregateVarMap`.
   * Returns how many were added — an aggregate anywhere in SELECT, HAVING or
   * ORDER BY makes the query level grouped (SPARQL 1.1 §18.2.4.1).
   */
  collectAggregates(
    expr: SparqljsExpression,
    aggregates: AggregateBinding[],
    aggregateVarMap: Map<SparqljsExpression, string>
  ): number {
    const before = aggregates.length;
    this.collectNestedAggregates(expr, aggregates, aggregateVarMap);
    return aggregates.length - before;
  }

  /**
   * Translate an aggregate expression from sparqljs to our algebra format.
   */
  translateAggregateExpression(expr: SparqljsAggregateExpression): AggregateExpression {
    const aggregation = expr.aggregation;

    const translateInnerExpr = (): Expression | undefined => {
      if (!expr.expression) return undefined;
      if ("termType" in expr.expression && expr.expression.termType === "Wildcard") return undefined;
      return this.translateExpressionFn(expr.expression as SparqljsExpression);
    };

    if (typeof aggregation === "string") {
      const lowerAgg = aggregation.toLowerCase();
      const standardAggregations = ["count", "sum", "avg", "min", "max", "group_concat", "sample"];

      if (standardAggregations.includes(lowerAgg)) {
        return {
          type: "aggregate",
          aggregation: lowerAgg as AggregateExpression["aggregation"],
          expression: translateInnerExpr(),
          distinct: expr.distinct || false,
          separator: expr.separator,
        };
      }

      return {
        type: "aggregate",
        aggregation: { type: "custom", iri: aggregation },
        expression: translateInnerExpr(),
        distinct: expr.distinct || false,
        separator: expr.separator,
      };
    }

    const aggObj = aggregation as unknown;
    if (aggObj && typeof aggObj === "object") {
      let iri: string;
      const aggRecord = aggObj as Record<string, unknown>;

      if (aggRecord.termType === "NamedNode" && typeof aggRecord.value === "string") {
        iri = aggRecord.value;
      } else if ("value" in aggRecord) {
        iri = String(aggRecord.value);
      } else {
        throw new AlgebraTranslatorError(
          `Invalid custom aggregate: expected IRI but got ${JSON.stringify(aggObj)}`
        );
      }

      return {
        type: "aggregate",
        aggregation: { type: "custom", iri },
        expression: translateInnerExpr(),
        distinct: expr.distinct || false,
        separator: expr.separator,
      };
    }

    throw new AlgebraTranslatorError(
      `Unknown aggregate format: ${JSON.stringify(aggregation)}`
    );
  }

  /**
   * If `expr` is a function-call to a registered custom aggregate, return its IRI.
   *
   * sparqljs only tags the built-in SPARQL aggregates (COUNT/SUM/AVG/MIN/MAX/
   * GROUP_CONCAT/SAMPLE) as `type:"aggregate"`. A prefixed IRI call such as
   * `agg:median(?x)` is parsed as a plain `functionCall`, so without this bridge it
   * never reaches the aggregate path and its projection variable is silently dropped
   * (issue #3942). The `agg:median`/`agg:stddev`/`agg:variance`/`agg:mode`/
   * `agg:percentileNN` implementations already exist in BUILT_IN_AGGREGATES and the
   * AggregateExecutor computes them — this recognizes the call so they are reachable.
   *
   * @returns the aggregate IRI if the call targets a registered custom aggregate
   *          (built-in or user-registered), else null.
   */
  private customAggregateIri(expr: SparqljsExpression): string | null {
    if (!isFunctionCallExpression(expr)) return null;
    const fn = (expr as { function?: unknown }).function;
    let iri: string | null = null;
    if (typeof fn === "string") {
      iri = fn;
    } else if (fn && typeof fn === "object" && "value" in fn) {
      iri = String((fn as { value: unknown }).value);
    }
    if (!iri) return null;
    const registered =
      iri in BUILT_IN_AGGREGATES ||
      CustomAggregateRegistry.getInstance().get(iri) !== undefined;
    if (registered) return iri;

    // Polarity is INVERTED on purpose: inside the `agg:` namespace we enumerate what
    // is SAFE (registered) and treat everything else as an error, rather than listing
    // known-bad names. A typo (`agg:medain`) used to fall through to `null` here, be
    // re-read as an ordinary function call, and therefore never aggregate at all — the
    // query then returned one empty solution per row (`[{},{},{}…]`), which reads as
    // data, not as a failure. Outside the namespace nothing changes: a non-`agg:` IRI
    // is a normal function call and must keep flowing to collectNestedAggregates.
    if (iri.startsWith(EXO_AGGREGATE_NS)) {
      const known = [
        ...Object.keys(BUILT_IN_AGGREGATES),
        ...CustomAggregateRegistry.getInstance().getRegisteredIris(),
      ]
        .filter((k) => k.startsWith(EXO_AGGREGATE_NS))
        .map((k) => k.slice(EXO_AGGREGATE_NS.length))
        .sort();
      throw new Error(
        `Unknown aggregate agg:${iri.slice(EXO_AGGREGATE_NS.length)}. ` +
          `Registered: ${known.length > 0 ? known.map((k) => `agg:${k}`).join(", ") : "(none)"}.`,
      );
    }
    return null;
  }

  /**
   * Translate a `functionCall` node targeting a registered custom aggregate into an
   * aggregate expression (mirrors the IRI branch of translateAggregateExpression).
   */
  private translateCustomAggregateFunctionCall(
    expr: SparqljsExpression,
    iri: string
  ): AggregateExpression {
    const fc = expr as unknown as {
      args?: SparqljsExpression[];
      distinct?: boolean;
    };
    // Every registered aggregate accumulates ONE value per solution, so a call with
    // more arguments cannot mean what it looks like. Before this guard the extra
    // arguments were silently dropped and `agg:median(?x, ?y)` returned the median of
    // ?x alone — indistinguishable from a working two-column statistic. That is the
    // exact shape a user writes for `agg:corr(?x, ?y)` (#3994), so the failure had to
    // become loud BEFORE the two-column aggregates land, not after.
    // Arity is a property of the AGGREGATE, not a constant: `agg:median` consumes one
    // column, `agg:corr` two. Before #3994 the check was a hard `> 1` because nothing
    // took two; keeping it that way would now reject the very aggregates being added.
    const definition =
      CustomAggregateRegistry.getInstance().get(iri) ?? BUILT_IN_AGGREGATES[iri];
    const arity = definition?.arity ?? 1;
    const argc = fc.args?.length ?? 0;
    if (argc !== arity) {
      const local = iri.startsWith(EXO_AGGREGATE_NS)
        ? `agg:${iri.slice(EXO_AGGREGATE_NS.length)}`
        : iri;
      throw new Error(
        `${local} takes exactly ${arity} argument${arity === 1 ? "" : "s"}, got ${argc}.`,
      );
    }
    const arg = argc > 0 ? fc.args?.[0] : undefined;
    const arg2 = arity === 2 ? fc.args?.[1] : undefined;
    return {
      type: "aggregate",
      aggregation: { type: "custom", iri },
      expression: arg ? this.translateExpressionFn(arg) : undefined,
      expression2: arg2 ? this.translateExpressionFn(arg2) : undefined,
      distinct: fc.distinct || false,
    };
  }

  /**
   * Recursively collect all aggregate expressions nested within an expression tree.
   */
  private collectNestedAggregates(
    expr: SparqljsExpression,
    aggregates: AggregateBinding[],
    aggregateVarMap: Map<SparqljsExpression, string>
  ): void {
    if (!expr) return;

    if ("type" in expr && expr.type === "aggregate") {
      const varName = `__agg${this.aggregateCounter++}`;
      aggregates.push({
        variable: varName,
        expression: this.translateAggregateExpression(expr as SparqljsAggregateExpression),
      });
      aggregateVarMap.set(expr, varName);
      return;
    }

    const customIri = this.customAggregateIri(expr);
    if (customIri) {
      const varName = `__agg${this.aggregateCounter++}`;
      aggregates.push({
        variable: varName,
        expression: this.translateCustomAggregateFunctionCall(expr, customIri),
      });
      aggregateVarMap.set(expr, varName);
      return;
    }

    if ("type" in expr && expr.type === "operation" && "args" in expr) {
      const opExpr = expr as OperationExpression;
      for (const arg of opExpr.args) {
        if (Array.isArray(arg)) {
          // the list of IN / NOT IN (ems__Bug 2f27f300)
          for (const item of arg as SparqljsExpression[]) {
            this.collectNestedAggregates(item, aggregates, aggregateVarMap);
          }
        } else if ("type" in arg && !("patterns" in arg)) {
          this.collectNestedAggregates(arg as SparqljsExpression, aggregates, aggregateVarMap);
        } else if ("termType" in arg) {
          this.collectNestedAggregates(arg as SparqljsExpression, aggregates, aggregateVarMap);
        }
      }
    }

    const nodeType = "type" in expr ? (expr as { type: string }).type : undefined;
    if (nodeType === "functionCall" || nodeType === "functioncall") {
      for (const arg of (expr as import("sparqljs").FunctionCallExpression).args) {
        this.collectNestedAggregates(arg as SparqljsExpression, aggregates, aggregateVarMap);
      }
    }
  }
}
