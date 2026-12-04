import { injectable } from "tsyringe";
import type { ITripleStore } from "../interfaces/ITripleStore";
import type { IQueryBodyResolver } from "../interfaces/IQueryBodyResolver";
import { IRI } from "../domain/models/rdf/IRI";
import { Literal } from "../domain/models/rdf/Literal";
import { evaluateWithExoEval } from "../exoql/evaluateWithExoEval";
import type { ExoQLEvalResult } from "../exoql/evaluateWithExoEval";
import { iriToObsidianName } from "../utilities/iriToObsidianName";
import { findUnsetQueryTokens } from "./findUnsetQueryTokens";

/**
 * RFC 78c2b7d0 C4 — read side of the homoiconic CQRS-lite model.
 *
 * Runs a `query__NamedQuery` asset (read-only SELECT / ASK) by UID and returns
 * either the raw discriminated envelope ({@link run}) or a single scalar value
 * extracted from the first binding of the first row ({@link runScalar}).
 *
 * The SPARQL body is the single source of truth — it lives in the asset's
 * markdown ```sparql code-block (M2 lock, RFC c78cc5c8) and is resolved through
 * the same {@link IQueryBodyResolver} seam the precondition path uses. Execution
 * routes through {@link evaluateWithExoEval}, whose always-on AST allowlist
 * rejects UPDATE / SERVICE / FROM / LOAD at parse stage — so a NamedQuery
 * physically *cannot* mutate the graph (CQRS read-only guarantee, not a policy
 * the runner has to enforce itself).
 *
 * ## Parameters & auto-context
 *
 * Tokens in the query body are substituted by the engine BEFORE parsing, the
 * same controlled-substitution discipline `PreconditionEvaluator` uses for
 * `$target` (the engine, not the caller, decides the syntactic form, so a value
 * can never break out of its position):
 *
 *   - `$currentAsset` → `<currentAsset-IRI>` — the asset the capability is being
 *     invoked on (e.g. the click target / `apply` target). Auto-injected.
 *   - `$currentClass`  → `<currentClass-IRI>` — auto-injected when the caller
 *     supplies it.
 *   - explicit params  → `<iri>` or escaped `"literal"` depending on declared
 *     `kind`. Param values come from vault-authored bindings, not free user
 *     text; combined with read-only execution this is the RFC's injection
 *     mitigation (explicit contract + trusted context + read-only).
 *
 * IRI-form substitutions are validated by {@link formatIri} (refuse IRIREF
 * break-out chars); literal-form by {@link escapeLiteral}. Auto-context IRIs and
 * params are the only substituted tokens; everything else passes through to the
 * SPARQL engine verbatim.
 */
export interface NamedQueryParam {
  /** Value to substitute (an IRI string, or a literal lexical form). */
  readonly value: string;
  /** How the value is formatted into the query: `iri` → `<value>`; `literal` → escaped `"value"`. */
  readonly kind: "iri" | "literal";
}

export interface NamedQueryContext {
  /** IRI of the asset the capability is invoked on. Injected as `$currentAsset`. */
  readonly currentAsset?: string;
  /** IRI of the asset's class. Injected as `$currentClass` when present. */
  readonly currentClass?: string;
  /** Explicit named parameters. Token `$<name>` is replaced by the formatted value. */
  readonly params?: Record<string, NamedQueryParam>;
}

/**
 * A scalar value extracted from a NamedQuery result.
 *
 * - `kind: "iri"`   → `value` is the Obsidian name (UID-canon basename or
 *   `prefix__local`) of the bound IRI — ready to be wrapped as `"[[<value>]]"`.
 * - `kind: "literal"` → `value` is the literal lexical form (or `"true"`/`"false"`
 *   for an ASK result).
 */
export interface NamedQueryScalar {
  readonly value: string;
  readonly kind: "iri" | "literal";
  /**
   * req faf269bf — the RAW IRI term, verbatim, present only when
   * `kind === "iri"`. Purely additive: `value` and `kind` are unchanged, so the
   * `targetValueQuery` value-source (the only other consumer) is untouched.
   *
   * Why it is needed: `value` comes from {@link iriToObsidianName}, which
   * collapses a vault file IRI to its BASENAME — the folder is discarded. That
   * is exactly right for building a `"[[<name>]]"` wikilink, but insufficient to
   * ADDRESS the asset (a target needs a vault-relative path). Keeping the raw
   * IRI lets `targetQuery` recover that path via `iriToVaultPath` — the exact
   * inverse of the `vaultPathToIRI` the converter used to mint this subject —
   * so addressing works for ANY asset, including the two label-named classes
   * (`pn__DailyNote`, `period__Week`) whose basename is NOT their UID.
   */
  readonly iri?: string;
}

/** Options of {@link NamedQueryRunner.run}. */
export interface NamedQueryRunOptions {
  /**
   * RFC 9821a379 decision 8 — refuse to evaluate when a `$<name>` token is left
   * in the body after substitution: throw {@link UnsetQueryTokenError} instead.
   * The engine reads such a token as an unbound variable and a comparison with
   * it passes every row (ems__Bug 2bc09942). Off by default — the existing
   * callers (`runScalar`, CLI `run-query`) keep their exact behaviour.
   */
  readonly refuseUnsetTokens?: boolean;
}

/**
 * A `$<name>` token survived substitution (see
 * {@link NamedQueryRunOptions.refuseUnsetTokens}). `tokens` are the names
 * without `$`, in order of first appearance.
 */
export class UnsetQueryTokenError extends Error {
  constructor(readonly tokens: readonly string[]) {
    super(
      `NamedQueryRunner: no value for ${tokens.map((t) => `$${t}`).join(", ")} — the query was not evaluated (a $token is a parameter; left unset it is an unbound variable, and a comparison with one lets every row through).`,
    );
    this.name = "UnsetQueryTokenError";
  }
}

/**
 * Narrow port consumed by `GroundingExecutor` for the `property_set`
 * `targetValueQuery` value-source. Keeps the executor decoupled from the full
 * runner (mirrors the `WorkflowResolverPort` / `GroundingLoaderPort` pattern).
 */
export type NamedQueryRunnerPort = {
  runScalar(
    queryUid: string,
    context: NamedQueryContext,
  ): Promise<NamedQueryScalar | null>;
};

@injectable()
export class NamedQueryRunner implements NamedQueryRunnerPort {
  constructor(
    private readonly queryBodyResolver: IQueryBodyResolver,
    private readonly tripleStore: ITripleStore,
  ) {}

  /**
   * Resolve a NamedQuery body by UID, substitute context/params, and evaluate
   * it read-only. Returns the discriminated envelope, or `null` when the asset
   * has no resolvable SPARQL body. Parse / allowlist errors (e.g. an UPDATE
   * body) propagate so callers can surface a precise message.
   *
   * A SELECT envelope carries `variables` — the projection in the order the
   * query declares it (RFC 9821a379: a `query__TableBlock` takes its columns
   * from it; a row's own `variables()` follow BINDING order, not projection).
   */
  async run(
    queryUid: string,
    context: NamedQueryContext = {},
    options: NamedQueryRunOptions = {},
  ): Promise<ExoQLEvalResult | null> {
    if (!queryUid) return null;
    const body = await this.queryBodyResolver.resolveSparql(queryUid);
    if (!body) return null;
    const substituted = this.substitute(body, context);
    if (options.refuseUnsetTokens === true) {
      const unset = findUnsetQueryTokens(substituted);
      if (unset.length > 0) throw new UnsetQueryTokenError(unset);
    }
    return evaluateWithExoEval(substituted, { store: this.tripleStore });
  }

  /**
   * Run a NamedQuery and return a single scalar.
   *
   * - SELECT → first binding of the first row (or the named `variable` when
   *   provided). IRI terms are reverse-mapped to their Obsidian name; literals
   *   yield their lexical value. Empty result set → `null`.
   * - ASK    → `{ value: "true" | "false", kind: "literal" }`.
   * - CONSTRUCT → `null` (not a scalar-bearing shape).
   *
   * Throws when the body cannot be resolved (fail-loud — the caller needs a
   * value and a missing query is a misconfiguration, not "no match").
   */
  async runScalar(
    queryUid: string,
    context: NamedQueryContext = {},
    variable?: string,
  ): Promise<NamedQueryScalar | null> {
    if (!queryUid) {
      throw new Error("NamedQueryRunner.runScalar: empty queryUid");
    }
    const body = await this.queryBodyResolver.resolveSparql(queryUid);
    if (!body) {
      throw new Error(
        `NamedQueryRunner: query__NamedQuery '${queryUid}' has no resolvable SPARQL body (asset missing or no \`\`\`sparql block).`,
      );
    }
    const substituted = this.substitute(body, context);
    const result = await evaluateWithExoEval(substituted, {
      store: this.tripleStore,
    });

    if (result.kind === "ask") {
      return { value: result.result ? "true" : "false", kind: "literal" };
    }
    if (result.kind === "construct") {
      return null;
    }
    // SELECT
    const firstRow = result.rows[0];
    if (!firstRow) return null;
    const vars = firstRow.variables();
    // req 67f4d6b7 — the scalar is the FIRST PROJECTED column (declared
    // `SELECT ?a ?b` order), not the first variable the row happened to bind:
    // a `BIND(… AS ?x)` evaluated before `?a` puts `?x` first in the row.
    // `SELECT *` has no declared projection — then the row's order is all
    // there is.
    const targetVar = variable ?? result.variables[0] ?? vars[0];
    if (!targetVar) return null;
    const term = firstRow.get(targetVar);
    if (term === undefined) return null;

    // req 67f4d6b7 — a value the QUERY computes (`BIND(… AS ?x)`, a
    // `SELECT (expr AS ?x)` projection) comes back from the engine as a JS
    // primitive, not a `Literal` term. It is a literal scalar all the same;
    // before this branch it fell through to the final `return null` and read
    // as "no value" (measured: `BIND(SUBSTR(STR(?fn), 1, 10) AS ?date)` → a
    // row whose `date` is the string "2026-12-04", runScalar → null).
    const raw: unknown = term;
    if (
      typeof raw === "string" ||
      typeof raw === "number" ||
      typeof raw === "boolean"
    ) {
      return { value: String(raw), kind: "literal" };
    }

    if (term instanceof IRI) {
      const name = iriToObsidianName(term.value) ?? term.value;
      // `iri` is additive (req faf269bf) — `value`/`kind` keep their exact
      // prior semantics for the `targetValueQuery` value-source.
      return { value: name, kind: "iri", iri: term.value };
    }
    if (term instanceof Literal) {
      return { value: term.value, kind: "literal" };
    }
    // BlankNode or any other term shape — not a usable scalar value-source.
    return null;
  }

  /**
   * Controlled token substitution. Auto-context first (`$currentAsset`,
   * `$currentClass`), then explicit params (longest name first so a shorter
   * param name is not a prefix of a longer one). Each substituted form is
   * engine-decided (`<iri>` or escaped `"literal"`), never raw interpolation.
   *
   * ⛔ Every `.replace` that inserts a VALUE takes a FUNCTION, never the
   * formatted string (ems__Bug 72cbd6fc). A replacement STRING is a pattern:
   * `$$`, `$&`, `` $` `` and `$'` inside the value were expanded — `$'` pasted
   * the rest of the query into the value (in an IRI usually a parse error; an
   * IRI-legal tail such as `)` silently addressed a different IRI), `$&`
   * pasted the token name (`$&x` was looked up as `$topicx`), `$$` collapsed to
   * `$`. A function's return value is inserted verbatim. The param-NAME escape
   * below is a CONSTANT `"\\$&"` on purpose (regex-escape of the name) and stays
   * a string. The value is still formatted BEFORE the call, so a malformed IRI
   * is refused even when the body never mentions its token (unchanged).
   */
  private substitute(body: string, context: NamedQueryContext): string {
    let out = body;

    if (context.currentAsset) {
      const formatted = NamedQueryRunner.formatIri(context.currentAsset);
      out = out.replace(/\$currentAsset\b/g, () => formatted);
    }
    if (context.currentClass) {
      const formatted = NamedQueryRunner.formatIri(context.currentClass);
      out = out.replace(/\$currentClass\b/g, () => formatted);
    }

    const params = context.params;
    if (params) {
      const names = Object.keys(params).sort((a, b) => b.length - a.length);
      for (const name of names) {
        const param = params[name];
        const formatted =
          param.kind === "iri"
            ? NamedQueryRunner.formatIri(param.value)
            : `"${NamedQueryRunner.escapeLiteral(param.value)}"`;
        // Escape regex metachars in the param name (names are author-controlled
        // but defensive — a `.` in a name must not act as a wildcard).
        const safeName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(
          new RegExp(`\\$${safeName}\\b`, "g"),
          () => formatted,
        );
      }
    }

    return out;
  }

  /**
   * Wrap an IRI value as a SPARQL `<...>` term, refusing values that contain
   * characters illegal inside an IRIREF: `<`, `>`, `"`, `{`, `}`, `|`, `\`,
   * `^`, backtick, or any whitespace. The live caller passes
   * `vaultPathToIRI(path)` (percent-encoded via `encodeURI`, always clean), so
   * this never fires in production — but it makes the no-injection guarantee a
   * property of the runner itself rather than of every caller pre-normalising
   * its IRIs (code-reviewer LOW, RFC 78c2b7d0 C4). Fail-loud: a malformed IRI
   * surfaces as an error instead of a query that breaks out of `<...>`.
   */
  private static formatIri(value: string): string {
    if (/[\s<>"{}|\\^`]/.test(value)) {
      throw new Error(
        `NamedQueryRunner: refusing to inject malformed IRI "${value}" — contains a character illegal in a SPARQL IRIREF (would break out of <...>). Pass a percent-encoded IRI.`,
      );
    }
    return `<${value}>`;
  }

  /** Minimal SPARQL string-literal escaping (backslash, quote, newlines, tab). */
  private static escapeLiteral(value: string): string {
    return value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
  }
}
