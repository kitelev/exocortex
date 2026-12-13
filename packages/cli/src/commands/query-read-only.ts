/**
 * `query --read-only` and `query --max-rows N` — req cfbc7a44 (phase F1a of the
 * read-only MCP connector).
 *
 * `--read-only` is for callers that pass SPARQL written by someone else (a model behind a
 * remote connector). The CLI itself refuses anything that is not a plain read, so the
 * caller needs no SPARQL parser of its own:
 * - the AST is the one `query` produced after its own pipeline (shorthand transform,
 *   injected PREFIX declarations, vault namespace prefixes) — the same text the executor
 *   would run;
 * - `validateExoQLAllowlist` refuses UPDATE, LOAD, FROM / FROM NAMED and SERVICE anywhere
 *   (expressions included) — the guard `exoql__Query` already uses;
 * - the allowlist does not judge the query form, so the form is checked here: only SELECT
 *   and ASK are answered (CONSTRUCT and DESCRIBE are refused).
 * The refusal is an `InvalidArgumentsError` and comes before execution.
 *
 * `--max-rows N` evaluates a SELECT with a limit of N+1 (a slice over the whole algebra,
 * so the query's own LIMIT, ORDER BY and DISTINCT apply first), prints N rows and reports
 * `limited` when the N+1-th row existed. ASK is never sliced.
 *
 * Loaded lazily by `sparql-query.ts`, only in this mode: unit suites replace the core
 * package with hand-written factories, and a static import of names they do not list would
 * fail those suites at link time (harness-invocation-surface §A146).
 */
import {
  validateExoQLAllowlist,
  ExoQLForbiddenKeywordError,
  type AlgebraOperation,
} from "@kitelev/exocortex-core";
import { InvalidArgumentsError } from "../utils/errors/index.js";

/** Query forms `--read-only` answers. */
export const READ_ONLY_FORMS: ReadonlySet<string> = new Set(["SELECT", "ASK"]);

const READ_ONLY_HINT = 'exocortex query --read-only "SELECT ?s WHERE { ?s ?p ?o }" --vault <path> [--max-rows N]';

/** Refuses every query `--read-only` does not answer; returns silently otherwise. */
export function assertReadOnlyQuery(ast: Parameters<typeof validateExoQLAllowlist>[0]): void {
  try {
    validateExoQLAllowlist(ast);
  } catch (error) {
    if (error instanceof ExoQLForbiddenKeywordError) {
      throw new InvalidArgumentsError(
        `--read-only refuses ${error.keyword}: only SELECT and ASK queries are answered.`,
        READ_ONLY_HINT,
      );
    }
    throw error;
  }
  const node = ast as unknown as { type?: unknown; queryType?: unknown };
  const form = node.type === "query" ? String(node.queryType ?? "").toUpperCase() : String(node.type ?? "").toUpperCase();
  if (!READ_ONLY_FORMS.has(form)) {
    throw new InvalidArgumentsError(
      `--read-only refuses ${form || "this query"}: only SELECT and ASK queries are answered.`,
      READ_ONLY_HINT,
    );
  }
}

/** Parses `--max-rows`: a positive integer written in decimal digits, at most 1 000 000. */
export function parseMaxRows(value: string): number {
  if (!/^[1-9][0-9]{0,6}$/.test(value) || Number(value) > 1_000_000) {
    throw new InvalidArgumentsError(
      `--max-rows must be a positive integer up to 1000000, got "${value}".`,
      READ_ONLY_HINT,
    );
  }
  return Number(value);
}

/** A SELECT evaluated with a limit of maxRows + 1; ASK and CONSTRUCT are returned unchanged. */
export function limitAlgebra(algebra: AlgebraOperation, maxRows: number): AlgebraOperation {
  if (algebra.type === "ask" || algebra.type === "construct") return algebra;
  return { type: "slice", limit: maxRows + 1, input: algebra };
}

/** Cuts the rows to maxRows; `limited` is true when more rows came back. */
export function cutRows<T>(rows: T[], maxRows: number): { rows: T[]; limited: boolean } {
  return rows.length > maxRows ? { rows: rows.slice(0, maxRows), limited: true } : { rows, limited: false };
}
