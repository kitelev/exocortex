/**
 * AST allowlist validator for exoql__Query bodies.
 *
 * RFC c78cc5c8 Phase 1a — exoql__Query + exo:eval MVP.
 *
 * The allowlist permits SELECT and ASK queries only. Any of the following
 * are rejected at parse-time (BEFORE any execution against the triple store)
 * with `ExoQLForbiddenKeywordError`:
 *
 *  - `UPDATE` (any update operation: INSERT/DELETE DATA, INSERT/DELETE WHERE,
 *    LOAD, CLEAR, CREATE, DROP, COPY, MOVE, ADD).
 *  - `FROM`  / `FROM NAMED` dataset clauses (federated dataset selection).
 *  - `SERVICE` patterns (federated query to remote endpoints).
 *  - `LOAD` (data import — sub-case of UPDATE; flagged with its specific
 *    keyword so the error message names it accurately).
 *
 * The validator is INDEPENDENT of the `exoql.eval.enabled` feature flag —
 * it is a security guard for the parser-stage, not a feature gate. It runs
 * regardless of B2 lock state.
 *
 * Walking strategy: SERVICE is searched in the WHOLE parsed sparqljs AST —
 * graph patterns and expressions alike (EXISTS / NOT EXISTS carry a group
 * pattern inside an expression). For UPDATE / LOAD we
 * inspect `query.type === "update"` and the per-update `type` discriminator.
 */

import type { SPARQLQuery } from "../infrastructure/sparql/SPARQLParser";
import { ExoQLForbiddenKeywordError } from "./eval-errors";

interface UpdateOpLike {
  type?: string;
  updateType?: string;
}

interface DatasetClause {
  default?: unknown[];
  named?: unknown[];
}

interface QueryWithDataset {
  type?: string;
  queryType?: string;
  from?: DatasetClause;
}

/**
 * Walk a SPARQL AST and throw `ExoQLForbiddenKeywordError` if any banned
 * construct is present. Returns silently on success.
 *
 * @param query Parsed sparqljs AST (the value returned by `ExoQLParser.parse`)
 * @throws ExoQLForbiddenKeywordError on the first banned construct encountered
 */
export function validateExoQLAllowlist(query: SPARQLQuery): void {
  if (!query || typeof query !== "object") return;

  const q = query as unknown as QueryWithDataset;

  // 1. UPDATE is a top-level discriminator in sparqljs.
  if (q.type === "update") {
    const updates =
      (query as unknown as { updates?: UpdateOpLike[] }).updates ?? [];
    // Surface LOAD specifically when the update is exclusively a LOAD — the
    // BDD scenario expects the error message to name the keyword the user wrote.
    for (const op of updates) {
      if (op?.type === "load") {
        throw new ExoQLForbiddenKeywordError("LOAD");
      }
    }
    throw new ExoQLForbiddenKeywordError("UPDATE");
  }

  if (q.type !== "query") return;

  // 2. FROM / FROM NAMED dataset clauses.
  if (q.from) {
    const hasDefault =
      Array.isArray(q.from.default) && q.from.default.length > 0;
    const hasNamed = Array.isArray(q.from.named) && q.from.named.length > 0;
    if (hasDefault || hasNamed) {
      throw new ExoQLForbiddenKeywordError("FROM");
    }
  }

  // 3. SERVICE anywhere in the query AST. sparqljs hangs graph patterns not
  // only under `where` / `patterns` but also inside EXPRESSIONS: `FILTER EXISTS`,
  // `FILTER NOT EXISTS` and `BIND(EXISTS { … })` carry a group pattern in
  // `expression.args`, and expressions also occur in the projection, HAVING,
  // ORDER BY and GROUP BY. A walk restricted to `patterns` / `where` let
  // `FILTER EXISTS { SERVICE <…> { … } }` through to the executor, which sent a
  // real HTTP request (ems__Bug ba23f576). Walk every object and array instead;
  // in sparqljs only a SERVICE pattern has `type: "service"` (terms carry
  // `termType`, not `type`). Verified on sparqljs 3.7.4 by listing every
  // `type:` the generated parser emits; re-check that list when sparqljs is
  // upgraded — a new node shape would break the E-axes loudly, a new node
  // that reuses "service" would show up only on the P-axes (false refusal).
  if (containsServicePattern(q)) {
    throw new ExoQLForbiddenKeywordError("SERVICE");
  }
}

function containsServicePattern(root: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
      continue;
    }
    if ((node as { type?: unknown }).type === "service") return true;
    for (const value of Object.values(node as Record<string, unknown>)) {
      if (value && typeof value === "object") stack.push(value);
    }
  }
  return false;
}
