import type { ITripleStore } from "../../../interfaces/ITripleStore";
import type {
  AlgebraOperation,
  BGPOperation,
  FilterOperation,
  JoinOperation,
  LeftJoinOperation,
  LateralJoinOperation,
  UnionOperation,
  MinusOperation,
  ValuesOperation,
  ProjectOperation,
  OrderByOperation,
  SliceOperation,
  DistinctOperation,
  ReducedOperation,
  GroupOperation,
  ExtendOperation,
  SubqueryOperation,
  ConstructOperation,
  AskOperation,
  ServiceOperation,
  GraphOperation,
} from "../algebra/AlgebraOperation";
import type { SolutionMapping } from "../SolutionMapping";
import type { Triple } from "../../../domain/models/rdf/Triple";
import { BGPExecutor } from "./BGPExecutor";
import { FilterExecutor } from "./FilterExecutor";
import { OptionalExecutor } from "./OptionalExecutor";
import { UnionExecutor } from "./UnionExecutor";
import { MinusExecutor } from "./MinusExecutor";
import { ValuesExecutor } from "./ValuesExecutor";
import { AggregateExecutor, type AggregateSkip } from "./AggregateExecutor";
import { ConstructExecutor } from "./ConstructExecutor";
import { ServiceExecutor, ServiceExecutorConfig } from "./ServiceExecutor";
import { GraphExecutor } from "./GraphExecutor";
import { ClassHierarchyResolvingStore } from "../ClassHierarchyResolvingStore";
import { PropertyHierarchyResolvingStore } from "../PropertyHierarchyResolvingStore";
import { SPARQLGenerator } from "../algebra/SPARQLGenerator";
import { IRI } from "../../../domain/models/rdf/IRI";
import { Literal } from "../../../domain/models/rdf/Literal";
import { DateTimeFunctions } from "../filters/functions/DateTimeFunctions";

/** What variable substitution reads from a solution — just the lookup. */
type BindingLookup = Pick<SolutionMapping, "get">;

/**
 * Why a solution is substituted into a pattern, which decides what a SLICED
 * subquery (LIMIT / OFFSET) receives:
 * - `"join"` — the bind-join optimisation. Both operands of a join are evaluated
 *   independently (SPARQL 1.1 §18.5), so substituting before the slice would change
 *   WHICH rows the slice keeps: a sliced subquery receives nothing.
 * - `"correlated"` — EXISTS (§18.6 `substitute`) and LATERAL evaluate the pattern
 *   WITH the outer solution in it, and the slice applies afterwards: a sliced
 *   subquery receives its projected variables like any other.
 *
 * ⛔ The slice rule lived in the shared path first and broke `FILTER EXISTS { SELECT
 * ?x … LIMIT 1 }`, NOT EXISTS, `IF(EXISTS …)` and LATERAL top-N (PR #4557 review
 * round 3, H1).
 */
type SubstitutionScope = "join" | "correlated";

const XSD = "http://www.w3.org/2001/XMLSchema#";
const XSD_NUMERIC_DATATYPES: ReadonlySet<string> = new Set([
  `${XSD}integer`,
  `${XSD}decimal`,
  `${XSD}float`,
  `${XSD}double`,
  `${XSD}nonPositiveInteger`,
  `${XSD}negativeInteger`,
  `${XSD}long`,
  `${XSD}int`,
  `${XSD}short`,
  `${XSD}byte`,
  `${XSD}nonNegativeInteger`,
  `${XSD}unsignedLong`,
  `${XSD}unsignedInt`,
  `${XSD}unsignedShort`,
  `${XSD}unsignedByte`,
  `${XSD}positiveInteger`,
]);

export class QueryExecutorError extends Error {
  constructor(message: string, cause?: Error) {
    super(message, cause ? { cause } : undefined);
    this.name = "QueryExecutorError";
  }
}

/**
 * Executes SPARQL algebra operations against a triple store.
 * Coordinates all specialized executors (BGP, Filter, Join, etc.)
 * to produce query results.
 */
/**
 * Configuration options for QueryExecutor.
 */
export interface QueryExecutorConfig {
  /**
   * Configuration for the ServiceExecutor (federated queries).
   */
  serviceConfig?: ServiceExecutorConfig;

  /**
   * Query-time class-hierarchy resolution (RFC 78572fa9 Candidate B Phase 0,
   * req `9fddda62`). When enabled (the default), the triple store is wrapped in a
   * {@link ClassHierarchyResolvingStore} decorator that bridges the symbolic↔file
   * IRI seam for `exo__Class_superClass` / `rdfs:subClassOf` at match-time, so a
   * pure-SPARQL transitive walk `?c exo:Class_superClass* <X>` resolves for the
   * ~99.8% of instances whose `exo__Instance_class` object is the symbolic class
   * IRI — with zero store growth (nothing is materialized).
   *
   * Set to `false` to disable the decorator entirely and restore the baseline
   * behaviour (the reversibility / revert-verify axis).
   */
  resolveClassHierarchy?: boolean;

  /**
   * Query-time sub-property resolution (req `8a0ed10b`, RFC 14217015 decision №7).
   * When enabled (the default), a triple pattern with a constant exocortex-ontology
   * predicate P also matches the triples of P's sub-properties
   * (`exo__Property_superProperty`, transitive) — see
   * {@link PropertyHierarchyResolvingStore}. Set to `false` to restore the
   * baseline (direct matches only).
   */
  resolvePropertyHierarchy?: boolean;
}

export class ExoQLQueryExecutor {
  private readonly tripleStore: ITripleStore;
  private readonly bgpExecutor: BGPExecutor;
  private readonly filterExecutor: FilterExecutor;
  private readonly optionalExecutor: OptionalExecutor;
  private readonly unionExecutor: UnionExecutor;
  private readonly minusExecutor: MinusExecutor;
  private readonly valuesExecutor: ValuesExecutor;
  private readonly aggregateExecutor: AggregateExecutor;
  private readonly constructExecutor: ConstructExecutor;
  private readonly serviceExecutor: ServiceExecutor;
  private readonly graphExecutor: GraphExecutor;
  private readonly sparqlGenerator: SPARQLGenerator;

  /** Current graph context for GRAPH clause execution */
  private currentGraphContext?: IRI;

  constructor(tripleStore: ITripleStore, config: QueryExecutorConfig = {}) {
    // Query-time class-hierarchy resolution (req 9fddda62): wrap the store ONCE,
    // at the very top of the ctor, so every sub-executor below (BGP →
    // PropertyPath, Graph, Filter's UUID lookup) inherits the decorated store and
    // both the ASK-precondition and SELECT surfaces are fixed by one mechanism.
    // Predicate-scoped pass-through → byte-identical for every non-hierarchy query.
    // Disabled via `resolveClassHierarchy: false` (baseline / revert-verify axis).
    const classResolved =
      config.resolveClassHierarchy === false
        ? tripleStore
        : new ClassHierarchyResolvingStore(tripleStore);
    // Sub-property resolution (req 8a0ed10b) wraps OUTSIDE the class decorator, so
    // the class bridge keeps keying its index cache on the root store, and the
    // property index is keyed on the root store too (`cacheKey`) — every executor
    // over the same store shares one build of each.
    const store =
      config.resolvePropertyHierarchy === false
        ? classResolved
        : new PropertyHierarchyResolvingStore(classResolved, tripleStore);

    this.tripleStore = store;
    this.bgpExecutor = new BGPExecutor(store);
    this.filterExecutor = new FilterExecutor();
    this.optionalExecutor = new OptionalExecutor();
    this.unionExecutor = new UnionExecutor();
    this.minusExecutor = new MinusExecutor();
    this.valuesExecutor = new ValuesExecutor();
    this.aggregateExecutor = new AggregateExecutor();
    this.constructExecutor = new ConstructExecutor();
    this.serviceExecutor = new ServiceExecutor(config.serviceConfig);
    this.graphExecutor = new GraphExecutor(store);
    this.sparqlGenerator = new SPARQLGenerator();

    // Set up EXISTS evaluator for FilterExecutor
    this.filterExecutor.setExistsEvaluator(async (pattern, solution) => {
      return this.evaluateExistsPattern(pattern, solution);
    });

    // Set up triple store for UUID lookup functions (exo:byUUID)
    this.filterExecutor.setTripleStore(store);
  }

  /**
   * Evaluate an EXISTS pattern with current solution bindings.
   * Returns true if the pattern produces at least one result when
   * variables bound in the solution are substituted.
   */
  private async evaluateExistsPattern(
    pattern: AlgebraOperation,
    solution: SolutionMapping
  ): Promise<boolean> {
    // SPARQL 1.1 §8.1.1: EXISTS is evaluated by SUBSTITUTING the current
    // solution into the pattern, then asking whether the result is non-empty.
    //
    // ⛔ Executing the bare pattern and merging afterwards is NOT equivalent.
    // It happens to work for a plain BGP — `merge` discards the incompatible
    // rows after the fact — but not for anything that READS an outer variable
    // while the pattern runs. A nested `FILTER(?score > ?limit)` sees `?limit`
    // unbound, drops every row, EXISTS is false, and `NOT EXISTS` becomes
    // unconditionally TRUE. Measured on a live vault: 519 of 519 rows survived
    // a filter that should have kept 116.
    //
    // Substituting first is the same bind-join mechanism `executeJoin` already
    // uses, and `substituteInOperation` deliberately recurses into filter
    // expressions ("handles EXISTS/NOT EXISTS patterns") for exactly this.
    const boundPattern = this.substituteVariables(pattern, solution, "correlated");

    // The post-substitution merge is KEPT: substitution rewrites the variables
    // it can see, and the merge still guards the rows it cannot.
    for await (const result of this.execute(boundPattern)) {
      // Check if result is compatible with current solution
      const merged = solution.merge(result);
      if (merged !== null) {
        return true; // Found at least one compatible result
      }
    }
    return false;
  }

  /**
   * The SUM / AVG of the last query this executor ran (executeAll / executeConstruct / executeAsk) that
   * skipped at least one value — not a number, infinite, or a failed argument — with how
   * many (req a38c0b2f). The CLI names them on stderr; an empty list means nothing was
   * skipped. One query at a time per executor: a concurrent second query resets it.
   */
  aggregateSkips(): AggregateSkip[] {
    return this.aggregateExecutor.aggregateSkips();
  }

  /**
   * Execute an algebra operation and return solution mappings.
   */
  async executeAll(operation: AlgebraOperation): Promise<SolutionMapping[]> {
    // req a38c0b2f — a new query starts a new skipped-values record (the plugin keeps one
    // executor for the whole session). executeConstruct runs its WHERE through here too.
    this.aggregateExecutor.resetAggregateSkips();
    const results: SolutionMapping[] = [];
    for await (const solution of this.execute(operation)) {
      results.push(solution);
    }
    return results;
  }

  /**
   * Execute an algebra operation and stream solution mappings.
   */
  async *execute(operation: AlgebraOperation): AsyncIterableIterator<SolutionMapping> {
    switch (operation.type) {
      case "bgp":
        yield* this.executeBGP(operation);
        break;

      case "filter":
        yield* this.executeFilter(operation);
        break;

      case "join":
        yield* this.executeJoin(operation);
        break;

      case "leftjoin":
        yield* this.executeLeftJoin(operation);
        break;

      case "union":
        yield* this.executeUnion(operation);
        break;

      case "minus":
        yield* this.executeMinus(operation);
        break;

      case "values":
        yield* this.executeValues(operation);
        break;

      case "project":
        yield* this.executeProject(operation);
        break;

      case "orderby":
        yield* this.executeOrderBy(operation);
        break;

      case "slice":
        yield* this.executeSlice(operation);
        break;

      case "distinct":
        yield* this.executeDistinct(operation);
        break;

      case "reduced":
        yield* this.executeReduced(operation);
        break;

      case "group":
        yield* this.executeGroup(operation);
        break;

      case "extend":
        yield* this.executeExtend(operation);
        break;

      case "subquery":
        yield* this.executeSubquery(operation);
        break;

      case "lateraljoin":
        yield* this.executeLateralJoin(operation);
        break;

      case "service":
        yield* this.executeService(operation);
        break;

      case "graph":
        yield* this.executeGraph(operation);
        break;

      default:
        throw new QueryExecutorError(`Unknown operation type: ${(operation as { type: string }).type}`);
    }
  }

  private async *executeBGP(operation: BGPOperation): AsyncIterableIterator<SolutionMapping> {
    yield* this.bgpExecutor.execute(operation);
  }

  private async *executeFilter(operation: FilterOperation): AsyncIterableIterator<SolutionMapping> {
    const inputSolutions = this.execute(operation.input);
    yield* this.filterExecutor.execute(operation, inputSolutions);
  }

  private async *executeJoin(operation: JoinOperation): AsyncIterableIterator<SolutionMapping> {
    // Collect left solutions
    const leftSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.left)) {
      leftSolutions.push(solution);
    }

    if (leftSolutions.length === 0) {
      return;
    }

    // Find shared variables between left results and right operation
    const leftVars = new Set<string>();
    for (const sol of leftSolutions) {
      for (const v of sol.variables()) {
        leftVars.add(v);
      }
    }
    // Only the variables a "join" substitution can reach count: a shared variable
    // that lives solely inside a sliced subquery is never substituted, so binding
    // per left row would re-run that subquery unchanged N times (PR #4557 review
    // round 3, M1: 1.1 s → 6.6 s) — the hash join below runs it once.
    const rightVars = this.collectOperationVariables(operation.right);
    const hasSharedVars = [...leftVars].some(v => rightVars.has(v));

    if (hasSharedVars) {
      // BIND JOIN: substitute shared variable bindings into right operand
      // before execution, enabling index lookups in the triple store.
      // Turns O(N*M) into O(N*selectivity) for cross-BGP joins.
      for (const leftSolution of leftSolutions) {
        const boundRight = this.substituteVariables(operation.right, leftSolution, "join");
        for await (const rightSolution of this.execute(boundRight)) {
          const merged = leftSolution.merge(rightSolution);
          if (merged !== null) {
            yield merged;
          }
        }
      }
    } else {
      // HASH JOIN: no shared variables, collect right solutions once
      // then cross-product merge. Avoids re-executing right for each left.
      const rightSolutions: SolutionMapping[] = [];
      for await (const solution of this.execute(operation.right)) {
        rightSolutions.push(solution);
      }
      for (const leftSolution of leftSolutions) {
        for (const rightSolution of rightSolutions) {
          const merged = leftSolution.merge(rightSolution);
          if (merged !== null) {
            yield merged;
          }
        }
      }
    }
  }

  private async *executeLeftJoin(operation: LeftJoinOperation): AsyncIterableIterator<SolutionMapping> {
    // Collect solutions from both sides
    const leftSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.left)) {
      leftSolutions.push(solution);
    }

    const rightSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.right)) {
      rightSolutions.push(solution);
    }

    // Use OptionalExecutor for left join semantics
    async function* leftGen() {
      for (const s of leftSolutions) yield s;
    }
    async function* rightGen() {
      for (const s of rightSolutions) yield s;
    }

    yield* this.optionalExecutor.execute(leftGen(), rightGen());
  }

  private async *executeUnion(operation: UnionOperation): AsyncIterableIterator<SolutionMapping> {
    // Collect solutions from both sides
    const leftSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.left)) {
      leftSolutions.push(solution);
    }

    const rightSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.right)) {
      rightSolutions.push(solution);
    }

    // Use UnionExecutor
    async function* leftGen() {
      for (const s of leftSolutions) yield s;
    }
    async function* rightGen() {
      for (const s of rightSolutions) yield s;
    }

    yield* this.unionExecutor.execute(leftGen(), rightGen());
  }

  private async *executeMinus(operation: MinusOperation): AsyncIterableIterator<SolutionMapping> {
    // Collect solutions from both sides
    const leftSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.left)) {
      leftSolutions.push(solution);
    }

    const rightSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.right)) {
      rightSolutions.push(solution);
    }

    // Use MinusExecutor for set difference
    async function* leftGen() {
      for (const s of leftSolutions) yield s;
    }
    async function* rightGen() {
      for (const s of rightSolutions) yield s;
    }

    yield* this.minusExecutor.execute(leftGen(), rightGen());
  }

  private async *executeValues(operation: ValuesOperation): AsyncIterableIterator<SolutionMapping> {
    yield* this.valuesExecutor.execute(operation);
  }

  private async *executeProject(operation: ProjectOperation): AsyncIterableIterator<SolutionMapping> {
    const { SolutionMapping: SM } = await import("../SolutionMapping");
    const projectedVars = new Set(operation.variables);
    for await (const solution of this.execute(operation.input)) {
      const projected = new SM();
      for (const variable of solution.variables()) {
        if (projectedVars.has(variable)) {
          const value = solution.get(variable);
          if (value !== undefined) {
            projected.set(variable, value);
          }
        }
      }
      yield projected;
    }
  }

  private async *executeOrderBy(operation: OrderByOperation): AsyncIterableIterator<SolutionMapping> {
    // Collect all solutions for sorting
    const solutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.input)) {
      solutions.push(solution);
    }

    // Sort by comparators
    solutions.sort((a, b) => {
      for (const comparator of operation.comparators) {
        const aValue = this.getExpressionValue(comparator.expression, a);
        const bValue = this.getExpressionValue(comparator.expression, b);

        let comparison = 0;
        if (aValue === undefined && bValue === undefined) {
          comparison = 0;
        } else if (aValue === undefined) {
          comparison = 1; // undefined values go last
        } else if (bValue === undefined) {
          comparison = -1;
        } else if (typeof aValue === "number" && typeof bValue === "number") {
          comparison = aValue - bValue;
        } else {
          comparison = String(aValue).localeCompare(String(bValue));
        }

        if (comparator.descending) {
          comparison = -comparison;
        }

        if (comparison !== 0) {
          return comparison;
        }
      }
      return 0;
    });

    for (const solution of solutions) {
      yield solution;
    }
  }

  private async *executeSlice(operation: SliceOperation): AsyncIterableIterator<SolutionMapping> {
    let count = 0;
    const offset = operation.offset ?? 0;
    const limit = operation.limit;

    for await (const solution of this.execute(operation.input)) {
      if (count >= offset) {
        if (limit !== undefined && count - offset >= limit) {
          break;
        }
        yield solution;
      }
      count++;
    }
  }

  private async *executeDistinct(operation: DistinctOperation): AsyncIterableIterator<SolutionMapping> {
    const seen = new Set<string>();

    for await (const solution of this.execute(operation.input)) {
      const key = this.getSolutionKey(solution);
      if (!seen.has(key)) {
        seen.add(key);
        yield solution;
      }
    }
  }

  /**
   * Execute REDUCED modifier.
   * SPARQL 1.1 spec (Section 15.3) allows implementations to eliminate
   * some or all duplicates. This implementation treats REDUCED identically
   * to DISTINCT (full duplicate elimination) which is allowed by spec.
   */
  private async *executeReduced(operation: ReducedOperation): AsyncIterableIterator<SolutionMapping> {
    // Per SPARQL 1.1 spec, REDUCED may eliminate duplicates but is not required to.
    // We choose to eliminate all duplicates (same as DISTINCT) for simplicity.
    const seen = new Set<string>();

    for await (const solution of this.execute(operation.input)) {
      const key = this.getSolutionKey(solution);
      if (!seen.has(key)) {
        seen.add(key);
        yield solution;
      }
    }
  }

  private async *executeGroup(operation: GroupOperation): AsyncIterableIterator<SolutionMapping> {
    // Collect all input solutions
    const inputSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.input)) {
      inputSolutions.push(solution);
    }

    // Use AggregateExecutor to compute grouped results
    const results = this.aggregateExecutor.execute(operation, inputSolutions);

    // Apply HAVING filter if present
    if (operation.having && operation.having.length > 0) {
      // A condition holding EXISTS is evaluated asynchronously — synchronously
      // EXISTS threw and dropped every group (ems__Bug 2653916f); any other
      // condition keeps the synchronous path. Decided once, not per group.
      const havingIsAsync = operation.having.map((expr) => this.filterExecutor.expressionContainsExists(expr));
      for (const result of results) {
        // All HAVING conditions must be true
        let passesHaving = true;
        for (let i = 0; i < operation.having.length; i++) {
          // HAVING is a filter over groups: an evaluation error drops the group
          // instead of failing the whole query (ems__Bug 37c80e59).
          try {
            const value = havingIsAsync[i]
              ? await this.filterExecutor.evaluateExpressionAsync(operation.having[i], result)
              : this.filterExecutor.evaluateExpression(operation.having[i], result);
            passesHaving = value === true;
          } catch {
            passesHaving = false;
          }
          if (!passesHaving) break;
        }
        if (passesHaving) {
          yield result;
        }
      }
    } else {
      for (const result of results) {
        yield result;
      }
    }
  }

  private async *executeExtend(operation: ExtendOperation): AsyncIterableIterator<SolutionMapping> {
    const hasExists = operation.expression.type !== "aggregate"
      && this.filterExecutor.expressionContainsExists(operation.expression);

    for await (const solution of this.execute(operation.input)) {
      const clone = solution.clone();
      const value = hasExists
        ? await this.evaluateExtendExpressionAsync(operation.expression, solution)
        : this.evaluateExtendExpression(operation.expression, solution);
      if (value !== undefined) {
        clone.set(operation.variable, value as Parameters<SolutionMapping["set"]>[1]);
      }
      yield clone;
    }
  }

  /**
   * Execute a subquery.
   * Subqueries are complete SELECT queries that produce solution mappings
   * which are then joined with the outer query. The inner query is executed
   * independently and its results are yielded back to be processed by the
   * outer query's join/pattern matching.
   */
  private async *executeSubquery(operation: SubqueryOperation): AsyncIterableIterator<SolutionMapping> {
    // Execute the inner query and yield its results
    // The inner query has already been translated to algebra (project, filter, etc.)
    // so we just recursively execute it
    yield* this.execute(operation.query);
  }

  /**
   * Execute a LATERAL join operation (SPARQL 1.2).
   *
   * LATERAL joins enable correlated subqueries where the inner query can
   * reference variables from the outer query. For each solution from the
   * outer (left) pattern, the inner (right) subquery is executed with
   * the outer bindings substituted, and the results are joined.
   *
   * This is fundamentally different from regular joins where both sides
   * are evaluated independently. LATERAL evaluation is:
   * 1. Execute left pattern to get outer solutions
   * 2. For each outer solution:
   *    a. Substitute outer variables in the inner pattern
   *    b. Execute the substituted inner pattern
   *    c. Join each inner result with the outer solution
   *
   * Use case: "top N per group" patterns
   * ```sparql
   * SELECT ?person ?topFriend WHERE {
   *   ?person a :Person .
   *   LATERAL {
   *     SELECT ?friend WHERE {
   *       ?person :knows ?friend .
   *     }
   *     ORDER BY DESC(?score)
   *     LIMIT 1
   *   }
   * }
   * ```
   *
   * SPARQL 1.2 spec: https://w3c.github.io/sparql-12/spec/
   */
  private async *executeLateralJoin(operation: LateralJoinOperation): AsyncIterableIterator<SolutionMapping> {
    // Collect all left (outer) solutions
    const leftSolutions: SolutionMapping[] = [];
    for await (const solution of this.execute(operation.left)) {
      leftSolutions.push(solution);
    }

    // For each outer solution, execute the inner pattern with substituted bindings
    for (const outerSolution of leftSolutions) {
      // Substitute outer variable bindings in the inner pattern
      // This is the key to correlated subqueries - the inner pattern
      // sees concrete values from the outer binding
      const substitutedPattern = this.substituteVariables(operation.right, outerSolution, "correlated");

      // Execute the substituted inner subquery
      for await (const innerSolution of this.execute(substitutedPattern)) {
        // Merge the outer and inner solutions
        const merged = outerSolution.merge(innerSolution);
        if (merged !== null) {
          yield merged;
        }
      }
    }
  }

  /**
   * Substitute variable references in an algebra operation with concrete values
   * from a solution mapping. This is used for LATERAL join execution.
   *
   * @param operation - The algebra operation to substitute variables in
   * @param bindings - The solution mapping providing variable bindings
   * @param scope - Why the substitution happens (see `SubstitutionScope`)
   * @returns A new operation with variables replaced by concrete values
   */
  private substituteVariables(
    operation: AlgebraOperation,
    bindings: SolutionMapping,
    scope: SubstitutionScope,
  ): AlgebraOperation {
    // Deep clone and substitute - using JSON for simplicity
    const cloned = JSON.parse(JSON.stringify(operation));
    // A BIND primitive is substituted only where the standard correlates (EXISTS,
    // LATERAL). The bind join evaluates its operands independently (SPARQL 1.1
    // §18.5): a group on the right must not see a value bound on the left
    // (ems__Bug 37c80e59).
    const lookup: BindingLookup = scope === "join"
      ? { get: (variable: string) => { const v = bindings.get(variable); return this.isBindPrimitive(v) ? undefined : v; } }
      : bindings;
    return this.substituteInOperation(cloned, lookup, scope);
  }

  /**
   * Recursively substitute variables in an operation with values from bindings.
   */
  private substituteInOperation(
    op: AlgebraOperation,
    bindings: BindingLookup,
    scope: SubstitutionScope,
  ): AlgebraOperation {
    if (!op || typeof op !== 'object') {
      return op as AlgebraOperation;
    }

    // Use a mutable record view for generic property access across all operation types
    const opRecord = op as unknown as Record<string, unknown>;

    // A subquery sees only the variables it PROJECTS (SPARQL 1.1 §18.2.1): an inner
    // variable that is not projected is a different variable, and substituting an
    // outer value into it changes the subquery's result. A positional BIND made this
    // reachable through a leading `BIND(P AS ?p) { SELECT ?s WHERE { ?s ?p ?o } }`
    // (PR #4557 review: 2 rows instead of 267). `SELECT *` projects everything.
    if (op.type === 'subquery' && op.query) {
      const projected = this.projectedVariables(op.query, scope);
      const visible: BindingLookup = projected === null
        ? bindings
        : { get: (variable: string) => (projected.has(variable) ? bindings.get(variable) : undefined) };
      op.query = this.substituteInOperation(op.query, visible, scope);
      return op;
    }

    // Handle triple patterns in BGP
    if (op.type === 'bgp' && op.triples) {
      op.triples = op.triples.map((triple) => this.substituteInTriple(triple as unknown as Record<string, unknown>, bindings) as typeof triple);
      return op;
    }

    // Recursively process nested operations
    if (opRecord.input) {
      opRecord.input = this.substituteInOperation(opRecord.input as AlgebraOperation, bindings, scope);
    }
    if (opRecord.left) {
      opRecord.left = this.substituteInOperation(opRecord.left as AlgebraOperation, bindings, scope);
    }
    if (opRecord.right) {
      opRecord.right = this.substituteInOperation(opRecord.right as AlgebraOperation, bindings, scope);
    }
    if (opRecord.pattern) {
      opRecord.pattern = this.substituteInOperation(opRecord.pattern as AlgebraOperation, bindings, scope);
    }
    if (opRecord.query) {
      opRecord.query = this.substituteInOperation(opRecord.query as AlgebraOperation, bindings, scope);
    }
    if (opRecord.where) {
      opRecord.where = this.substituteInOperation(opRecord.where as AlgebraOperation, bindings, scope);
    }

    // Substitute variables in filter expressions (handles EXISTS/NOT EXISTS patterns)
    if (opRecord.expression) {
      this.substituteInExpression(opRecord.expression as Record<string, unknown>, bindings, scope);
    }

    return op;
  }

  /**
   * The variables a substitution may reach inside a subquery: the ones its first
   * `project` (under the solution modifiers) names, or null when it projects
   * everything (`SELECT *`). In the `"join"` scope a LIMIT/OFFSET subquery takes
   * none: substituting an outer value before the slice changes WHICH rows the slice
   * keeps (PR #4557 review round 2 — `{ SELECT ?s ?p … ORDER BY ?s LIMIT 1 }` joined
   * with a bound ?p returned a row the standard does not). In the `"correlated"`
   * scope the slice is no reason to withhold anything (see `SubstitutionScope`).
   */
  private projectedVariables(query: AlgebraOperation, scope: SubstitutionScope): Set<string> | null {
    let node: AlgebraOperation | undefined = query;
    let sliced = false;
    while (node) {
      if (node.type === 'project') return sliced ? new Set() : new Set(node.variables);
      if (node.type === 'slice' && scope === 'join') sliced = true;
      if (node.type === 'slice' || node.type === 'distinct' || node.type === 'reduced' || node.type === 'orderby') {
        node = node.input;
        continue;
      }
      return sliced ? new Set() : null;
    }
    return sliced ? new Set() : null;
  }

  /**
   * Recursively substitute variables in filter expressions.
   * Primarily needed to handle EXISTS/NOT EXISTS patterns which contain
   * AlgebraOperations that need variable substitution for bind join correctness.
   */
  private substituteInExpression(
    expr: Record<string, unknown>,
    bindings: BindingLookup,
    scope: SubstitutionScope,
  ): void {
    if (!expr || typeof expr !== 'object') return;

    // Handle EXISTS/NOT EXISTS patterns
    // EXISTS is evaluated by substitution (§18.6) even inside a join operand: the
    // bind join replaces the shared variable in the operand's own patterns, so the
    // per-row EXISTS evaluation no longer sees it — the substitution here is the
    // only correlation left, and a slice must not withhold it (PR #4557 review
    // round 4, HIGH-2: `{ ?x label ?l FILTER EXISTS { SELECT ?x … LIMIT 1 } }`
    // nested in a join returned every row).
    if (expr.type === 'exists' && expr.pattern) {
      expr.pattern = this.substituteInOperation(expr.pattern as AlgebraOperation, bindings, "correlated");
    }

    // ⛔ A variable REFERENCE inside an expression was never replaced — this
    // method only recursed. Recursion alone is enough for a bind join (the
    // BGP triples carry the correlation), but not for EXISTS: SPARQL 1.1
    // §8.1.1 evaluates EXISTS by substituting the outer solution INTO the
    // pattern, and an inner `FILTER(?score > ?limit)` reads `?limit` while
    // that pattern runs. Unsubstituted, it is unbound, the filter drops every
    // row, EXISTS is false and NOT EXISTS becomes unconditionally TRUE.
    //
    // Expression position stores the name in `.name` (triple position uses
    // `.value`), so the node is rewritten in place into the literal/iri it is
    // bound to. Unbound variables are LEFT ALONE — they must stay variables so
    // the inner pattern can still bind them itself.
    if (expr.type === 'variable' && typeof expr.name === 'string') {
      const bound = bindings.get(expr.name);
      // A value a BIND computed is a JS primitive, not an RDF term — without the
      // fallback it stayed unsubstituted inside EXISTS (ems__Bug 37c80e59).
      const asTerm = this.termToAlgebraNode(bound) ?? this.primitiveToExpressionNode(bound);
      if (asTerm !== null) {
        delete expr.name;
        for (const [key, val] of Object.entries(asTerm)) {
          expr[key] = val;
        }
      }
    }

    // Recurse into sub-expressions
    if (expr.left) this.substituteInExpression(expr.left as Record<string, unknown>, bindings, scope);
    if (expr.right) this.substituteInExpression(expr.right as Record<string, unknown>, bindings, scope);
    if (expr.operands) {
      for (const op of expr.operands as Record<string, unknown>[]) {
        this.substituteInExpression(op, bindings, scope);
      }
    }
    if (expr.args) {
      for (const arg of expr.args as Record<string, unknown>[]) {
        this.substituteInExpression(arg, bindings, scope);
      }
    }
    if (expr.expression) {
      this.substituteInExpression(expr.expression as Record<string, unknown>, bindings, scope);
    }
    if (expr.list) {
      for (const item of expr.list as Record<string, unknown>[]) {
        this.substituteInExpression(item, bindings, scope);
      }
    }
  }

  /**
   * Substitute variables in a triple pattern with values from bindings.
   */
  private substituteInTriple(triple: Record<string, unknown>, bindings: BindingLookup): unknown {
    return {
      subject: this.substituteInTripleElement(triple.subject as Record<string, unknown>, bindings),
      predicate: this.substituteInPredicate(triple.predicate as Record<string, unknown>, bindings),
      object: this.substituteInTripleElement(triple.object as Record<string, unknown>, bindings),
    };
  }

  /**
   * A VARIABLE predicate bound to an IRI is substituted, so the joined pattern is
   * an index lookup by that predicate instead of a scan of every triple per left
   * solution (req 60ed88e7 — `{ BIND(P AS ?p) ?s ?p ?o }`). It is marked
   * `fromBinding`: the BGP executor matches it as stored, without sub-property
   * widening, the same as a predicate bound inside one BGP (req 8a0ed10b), so the
   * result is the one the unsubstituted scan + merge gave.
   *
   * Property paths, constants, and a variable bound to anything but an IRI (a
   * predicate is always an IRI, so such a row cannot match — the merge drops it)
   * are left as they are.
   */
  private substituteInPredicate(predicate: Record<string, unknown>, bindings: BindingLookup): unknown {
    if (predicate && predicate.type === 'variable') {
      const asTerm = this.termToAlgebraNode(bindings.get(predicate.value as string));
      if (asTerm !== null && asTerm.type === 'iri') {
        return { ...asTerm, fromBinding: true };
      }
    }
    return predicate;
  }

  /**
   * Substitute a variable in a triple element if it has a binding.
   */
  private substituteInTripleElement(element: Record<string, unknown>, bindings: BindingLookup): unknown {
    if (element && element.type === 'variable') {
      // In TRIPLE position the variable name lives in `.value`; in EXPRESSION
      // position it lives in `.name` (see substituteInExpression).
      const bound = bindings.get(element.value as string);
      // A BIND value is no RDF term in a pattern: the JS primitive never was substituted
      // here, and the plain empty literal a computed "" is bound as keeps that — a LATERAL
      // subquery that does not project ?x keeps its own ?x, a subject-position ?x under
      // EXISTS raises no literal guard (ems__Bug 91bed780).
      if (this.isBindPrimitive(bound)) {
        return element;
      }
      const asTerm = this.termToAlgebraNode(bound);
      if (asTerm !== null) {
        return asTerm;
      }
    }
    return element;
  }

  /**
   * A value a BIND computed is a JS primitive (string / number / boolean), not an
   * RDF term — as an EXPRESSION-position node it evaluates back to the very same
   * primitive (a literal node carries its JS value). ems__Bug 37c80e59.
   */
  private isBindPrimitive(value: unknown): boolean {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
    // A computed "" is bound as the plain empty literal (SolutionMapping.set) — it is still the
    // value a BIND computed, so the bind join keeps it out of the right operand as before
    // (ems__Bug 91bed780). GROUP_CONCAT's empty result is ""^^xsd:string, a term, as its " " was.
    return value instanceof Literal && value.value === "" && !value.datatype && !value.language;
  }

  private primitiveToExpressionNode(value: unknown): Record<string, unknown> | null {
    const XSD = "http://www.w3.org/2001/XMLSchema#";
    if (typeof value === "string") return { type: 'literal', value };
    if (typeof value === "number" && Number.isFinite(value)) {
      return { type: 'literal', value, datatype: XSD + (Number.isInteger(value) ? "integer" : "decimal") };
    }
    if (typeof value === "boolean") return { type: 'literal', value, datatype: XSD + "boolean" };
    return null;
  }

  /**
   * Convert a bound RDF term into its algebra node, or null if there is no
   * usable binding. Shared by triple-position and expression-position
   * substitution so the two can never drift on datatype/language handling.
   */
  private termToAlgebraNode(value: unknown): Record<string, unknown> | null {
    if (value == null) {
      return null;
    }
    const valueRecord = value as unknown as Record<string, unknown>;

    if (value instanceof IRI || valueRecord.termType === 'NamedNode') {
      return { type: 'iri', value: (value as { value: string }).value };
    }

    if (valueRecord.termType === 'Literal' || typeof valueRecord.value === 'string') {
      return {
        type: 'literal',
        value: valueRecord.value,
        datatype: (valueRecord.datatype as Record<string, unknown>)?.value ?? (valueRecord._datatype as Record<string, unknown>)?.value,
        language: valueRecord.language ?? valueRecord._language,
        // A bound "x"@ar--rtl substituted into EXISTS / a bind join stays that term
        // (ems__Bug 0b24c745).
        direction: valueRecord.direction ?? valueRecord._direction,
      };
    }

    return null;
  }

  /**
   * Execute a SERVICE operation for federated queries.
   *
   * SERVICE clauses allow querying remote SPARQL endpoints. The inner pattern
   * is converted to a SPARQL query string, sent to the remote endpoint via HTTP,
   * and the results are converted to SolutionMappings for joining with local patterns.
   *
   * SILENT mode: When silent is true, errors from the remote endpoint are
   * suppressed and an empty result set is returned instead of failing.
   *
   * SPARQL 1.1 Federated Query specification:
   * https://www.w3.org/TR/sparql11-federated-query/
   */
  private async *executeService(operation: ServiceOperation): AsyncIterableIterator<SolutionMapping> {
    yield* this.serviceExecutor.execute(operation, (pattern) => {
      return this.sparqlGenerator.generateSelect(pattern);
    });
  }

  /**
   * Execute a GRAPH operation for named graph queries.
   *
   * GRAPH clauses restrict pattern matching to a specific named graph.
   * When the graph name is a variable, it iterates over all named graphs
   * and binds the variable to each graph's IRI.
   *
   * SPARQL 1.1 spec Section 13.3:
   * https://www.w3.org/TR/sparql11-query/#queryDataset
   */
  private async *executeGraph(operation: GraphOperation): AsyncIterableIterator<SolutionMapping> {
    // Create a pattern executor that respects graph context
    const executePatternInGraph = async function* (
      this: ExoQLQueryExecutor,
      pattern: AlgebraOperation,
      graphContext?: IRI
    ): AsyncIterableIterator<SolutionMapping> {
      // Save current graph context
      const previousContext = this.currentGraphContext;
      this.currentGraphContext = graphContext;

      try {
        // Execute the pattern
        // For BGP operations, we need to match in the specific graph
        if (pattern.type === "bgp" && graphContext && this.tripleStore.matchInGraph) {
          yield* this.executeBGPInGraph(pattern, graphContext);
        } else {
          yield* this.execute(pattern);
        }
      } finally {
        // Restore previous graph context
        this.currentGraphContext = previousContext;
      }
    }.bind(this);

    yield* this.graphExecutor.execute(operation, executePatternInGraph);
  }

  /**
   * Execute a BGP operation within a specific named graph context.
   */
  private async *executeBGPInGraph(
    operation: BGPOperation,
    graphContext: IRI
  ): AsyncIterableIterator<SolutionMapping> {
    // Create a graph-scoped BGPExecutor by using matchInGraph
    // This is a simplified approach - for full support, BGPExecutor would need refactoring
    // For now, we create a temporary store proxy that uses matchInGraph

    // If no triples in the pattern, return empty solution
    if (operation.triples.length === 0) {
      const { SolutionMapping } = await import("../SolutionMapping");
      yield new SolutionMapping();
      return;
    }

    // Execute BGP through the graph-scoped store
    // For simplicity, we'll use the regular BGPExecutor with filtered triples
    // The BGPExecutor will call match() on the store - we need to intercept this

    // Alternative approach: temporarily scope the triple store
    // For MVP, we'll use a simpler approach where GRAPH queries work with
    // the tripleStore.matchInGraph method directly

    // For each triple pattern in the BGP, we need to match against the named graph
    yield* this.bgpExecutor.executeInGraph(operation, graphContext);
  }

  private evaluateExtendExpression(
    expr: ExtendOperation["expression"],
    solution: SolutionMapping
  ): unknown {
    if (expr.type === "aggregate") {
      // Aggregates in extend are handled at the group level
      return undefined;
    }

    // `BIND(<iri> AS ?v)` binds the IRI term, not its string (req 60ed88e7).
    if (expr.type === "literal" && expr.iri === true) {
      return new IRI(String(expr.value));
    }

    // Use FilterExecutor's evaluateExpression for all other expression types
    // This handles: variable, literal, function (REPLACE, STR, etc.), comparison, logical
    try {
      return this.filterExecutor.evaluateExpression(expr, solution);
    } catch {
      return undefined;
    }
  }

  /**
   * Async counterpart for BIND expressions containing EXISTS/NOT EXISTS
   * (e.g. `BIND(IF(EXISTS { ... }, a, b) AS ?v)`). The sync path throws on
   * EXISTS; this path threads the async evaluator so the EXISTS subquery
   * can actually run.
   */
  private async evaluateExtendExpressionAsync(
    expr: ExtendOperation["expression"],
    solution: SolutionMapping
  ): Promise<unknown> {
    if (expr.type === "aggregate") {
      return undefined;
    }

    try {
      return await this.filterExecutor.evaluateExpressionAsync(expr, solution);
    } catch {
      return undefined;
    }
  }

  private getExpressionValue(expr: import("../algebra/AlgebraOperation").Expression, solution: SolutionMapping): unknown {
    if (expr.type === "variable") {
      const term = solution.get(expr.name);
      if (!term) {
        return undefined;
      }
      // SPARQL 1.1 §17.4.5.4 — ORDER BY uses value-based ordering.
      // For numeric-typed and xsd:dayTimeDuration literals, return a number so
      // the sort comparator compares values, not lexical forms.
      if (term instanceof Literal) {
        const dt = term.datatype?.value;
        if (dt === `${XSD}dayTimeDuration`) {
          try {
            return DateTimeFunctions.parseDayTimeDuration(term.value);
          } catch {
            return term.value;
          }
        }
        if (dt && XSD_NUMERIC_DATATYPES.has(dt)) {
          const n = parseFloat(term.value);
          if (!Number.isNaN(n)) {
            return n;
          }
        }
        return term.value;
      }
      return (term as { value?: string; id?: string }).value ?? (term as { value?: string; id?: string }).id ?? String(term);
    }
    if (expr.type === "literal") {
      return expr.value;
    }
    return undefined;
  }

  /**
   * Collect the variable names a `"join"` substitution can reach in an algebra
   * operation. Used to find shared variables between join operands for bind join
   * optimization.
   */
  private collectOperationVariables(operation: unknown): Set<string> {
    const vars = new Set<string>();
    this.collectVarsFromOperation(operation, vars);
    return vars;
  }

  private collectVarsFromOperation(operation: unknown, vars: Set<string>): void {
    if (!operation || typeof operation !== 'object') return;
    const op = operation as Record<string, unknown>;

    // A subquery contributes only what `substituteInOperation` would substitute
    // into it under the "join" scope — its projected variables, none when sliced.
    if (op.type === 'subquery' && op.query) {
      const inner = new Set<string>();
      this.collectVarsFromOperation(op.query, inner);
      const projected = this.projectedVariables(op.query as AlgebraOperation, 'join');
      for (const v of inner) {
        if (projected === null || projected.has(v)) vars.add(v);
      }
      return;
    }

    // Collect from BGP triple patterns
    if (op.type === 'bgp' && op.triples) {
      for (const triple of op.triples as Record<string, unknown>[]) {
        this.collectVarsFromElement(triple.subject, vars);
        if ((triple.predicate as Record<string, unknown>)?.type !== 'path') {
          this.collectVarsFromElement(triple.predicate, vars);
        }
        this.collectVarsFromElement(triple.object, vars);
      }
    }

    // Collect from VALUES
    if (op.type === 'values' && op.variables) {
      for (const v of op.variables as string[]) {
        vars.add(v);
      }
    }

    // Collect from filter expressions
    if (op.expression) {
      this.collectVarsFromExpressionTree(op.expression, vars);
    }

    // Collect from extend variable
    if (op.type === 'extend' && op.variable) {
      vars.add(op.variable as string);
    }

    // Recurse into nested operations
    if (op.input) this.collectVarsFromOperation(op.input, vars);
    if (op.left) this.collectVarsFromOperation(op.left, vars);
    if (op.right) this.collectVarsFromOperation(op.right, vars);
    if (op.pattern) this.collectVarsFromOperation(op.pattern, vars);
    if (op.query) this.collectVarsFromOperation(op.query, vars);
    if (op.where) this.collectVarsFromOperation(op.where, vars);
  }

  private collectVarsFromElement(element: unknown, vars: Set<string>): void {
    if (!element || typeof element !== 'object') return;
    const el = element as Record<string, unknown>;
    if (el.type === 'variable') {
      vars.add(el.value as string);
    }
    // Handle quoted triples
    if (el.type === 'quoted') {
      this.collectVarsFromElement(el.subject, vars);
      this.collectVarsFromElement(el.predicate, vars);
      this.collectVarsFromElement(el.object, vars);
    }
  }

  private collectVarsFromExpressionTree(expr: unknown, vars: Set<string>): void {
    if (!expr || typeof expr !== 'object') return;
    const e = expr as Record<string, unknown>;
    if (e.type === 'variable' && e.name) {
      vars.add(e.name as string);
    }
    // Handle EXISTS patterns
    if (e.type === 'exists' && e.pattern) {
      this.collectVarsFromOperation(e.pattern, vars);
    }
    if (e.left) this.collectVarsFromExpressionTree(e.left, vars);
    if (e.right) this.collectVarsFromExpressionTree(e.right, vars);
    if (e.operands) {
      for (const op of e.operands as unknown[]) {
        this.collectVarsFromExpressionTree(op, vars);
      }
    }
    if (e.args) {
      for (const arg of e.args as unknown[]) {
        this.collectVarsFromExpressionTree(arg, vars);
      }
    }
    if (e.expression) {
      this.collectVarsFromExpressionTree(e.expression, vars);
    }
    if (e.list) {
      for (const item of e.list as unknown[]) {
        this.collectVarsFromExpressionTree(item, vars);
      }
    }
  }

  private getSolutionKey(solution: SolutionMapping): string {
    const json = solution.toJSON();
    const keys = Object.keys(json).sort();
    return keys.map((k) => `${k}=${json[k]}`).join("|");
  }

  /**
   * Check if an algebra operation is a CONSTRUCT query.
   */
  isConstructQuery(operation: AlgebraOperation): operation is ConstructOperation {
    return operation.type === "construct";
  }

  /**
   * Execute a CONSTRUCT query and return generated triples.
   * This is the primary method for executing CONSTRUCT queries.
   *
   * @param operation - A CONSTRUCT algebra operation
   * @returns Array of generated RDF triples
   * @throws QueryExecutorError if operation is not a CONSTRUCT
   */
  async executeConstruct(operation: ConstructOperation): Promise<Triple[]> {
    if (operation.type !== "construct") {
      throw new QueryExecutorError("executeConstruct requires a CONSTRUCT operation");
    }

    // Execute the WHERE clause to get solution mappings
    const solutions = await this.executeAll(operation.where);

    // Apply the template to generate triples
    return this.constructExecutor.execute(operation.template, solutions);
  }

  /**
   * Check if an algebra operation is an ASK query.
   */
  isAskQuery(operation: AlgebraOperation): operation is AskOperation {
    return operation.type === "ask";
  }

  /**
   * Execute an ASK query and return boolean result.
   * This is the primary method for executing ASK queries.
   *
   * SPARQL 1.1 spec (Section 16.3): ASK queries test whether a pattern
   * matches and return true if there is at least one solution, false otherwise.
   *
   * @param operation - An ASK algebra operation
   * @returns true if the pattern matches at least one solution, false otherwise
   * @throws QueryExecutorError if operation is not an ASK
   */
  async executeAsk(operation: AskOperation): Promise<boolean> {
    if (operation.type !== "ask") {
      throw new QueryExecutorError("executeAsk requires an ASK operation");
    }
    // req a38c0b2f — an ASK is a query of its own: it starts a new skipped-values record.
    this.aggregateExecutor.resetAggregateSkips();

    // Execute the WHERE clause and check if any solution is found
    // Early termination: we only need to know if at least one solution exists
    for await (const _solution of this.execute(operation.where)) {
      return true; // Found at least one solution
    }

    return false; // No solutions found
  }
}

/** @deprecated Use ExoQLQueryExecutor instead. Will be removed in a future release. */
export { ExoQLQueryExecutor as QueryExecutor };
