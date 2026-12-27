import { Command } from "commander";
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import {
  InMemoryTripleStore,
  ExoQLParser,
  SPARQLParseError,
  ExoQLAlgebraTranslator,
  AlgebraOptimizer,
  AlgebraSerializer,
  ExoQLQueryExecutor,
  Triple,
  UpdateExecutor,
  type UpdateResult,
  type SolutionMapping,
  type ConstructOperation,
  type AlgebraOperation,
  type AggregateSkip,
  formatAggregateSkipNotice,
  SPARQL_PREFIXES,
} from "@kitelev/exocortex-core";
import { TableFormatter } from "../formatters/TableFormatter.js";
import { JsonFormatter } from "../formatters/JsonFormatter.js";
import { CsvFormatter } from "../formatters/CsvFormatter.js";
import { TriplesFormatter } from "../formatters/TriplesFormatter.js";
import { ErrorHandler, type OutputFormat } from "../utils/ErrorHandler.js";
import { VaultNotFoundError, InvalidArgumentsError, QueryTimeoutError, CLIError } from "../utils/errors/index.js";
import { ResponseBuilder, ErrorCode, type QueryResult, type ConstructResult } from "../responses/index.js";
import { ExitCodes } from "../utils/ExitCodes.js";
import { loadVaultTriples, skippedFilesNotice } from "../cache/loadVaultTriples.js";
import { QueryResultCache } from "../cache/QueryResultCache.js";
import { computeVaultSignature } from "../cache/vaultSignature.js";
import { ProgressIndicator } from "../utils/ProgressIndicator.js";
import { QueryAnalyzer } from "../utils/QueryAnalyzer.js";
import { TemplateRegistry } from "../templates/TemplateRegistry.js";
import { SPARQLErrorEnhancer } from "../utils/SPARQLErrorEnhancer.js";
import { NTriplesFormatter } from "../utils/NTriplesFormatter.js";
import { scanVaultNamespaces } from "../utils/VaultNamespaceScanner.js";
import { injectExocortexPrefixes, transformShorthandNotation, filterOntologyPrefixes } from "../utils/QueryPrefixInjector.js";
import { runSparqlBatch, cachedNoticeLines } from "./query-batch.js";
import { collapseControlCharacters } from "../utils/controlCharacters.js";
import { shortUidValuesNotice } from "../utils/shortUidValuesNotice.js";

export interface SparqlQueryOptions {
  vault: string;
  format: "table" | "json" | "csv" | "ntriples";
  output?: OutputFormat;
  explain?: boolean;
  dryRun?: boolean;
  stats?: boolean;
  noOptimize?: boolean;
  useCache?: boolean;
  cacheTtl?: string;
  cache?: boolean;
  timeout?: string;
  template?: string;
  param?: string;
  /**
   * Issue #3282: when true, the PropertyPathExecutor literal-safety guard
   * throws a `PropertyPathExecutorError` instead of warn-and-empty. Sets
   * `EXOCORTEX_SPARQL_STRICT=1` for the lifetime of this command — runtime
   * callers can opt in directly via the env var.
   */
  strict?: boolean;
  /** Ticket 8ada0615: path of a JSON batch file — many named queries, one graph load. */
  batch?: string;
  /**
   * Ticket 2588fa84 (RFC 308a52c3 Д3): with `--batch`, judge every entry — full graph
   * against the graph cut to the analyzer's P' — instead of printing answers.
   */
  pruneOracle?: boolean;
  /**
   * Ticket dc5ed554 (RFC 308a52c3 Д1, phase 1b): print what the query-predicate analyzer
   * would load — P', the full-load reasons, the share of loaded triples — instead of the
   * answer. Loading is unchanged (the full graph is loaded); the query is not executed.
   */
  pruneReport?: boolean;
  /**
   * req cfbc7a44: answer only SELECT and ASK (refusal before execution), read the
   * argument as query text only, bypass the query result cache.
   */
  readOnly?: boolean;
  /** req cfbc7a44: with --read-only — cap a SELECT at N rows and report `limited`. */
  maxRows?: string;
  /** req 62f84af3: opt-in verified fresh-cache predicate cut. */
  demandRead?: boolean;
}

/** Default TTL for query result cache in seconds */
export const DEFAULT_CACHE_TTL_SECONDS = 300;

/** Default timeout in milliseconds (30 seconds) */
export const DEFAULT_TIMEOUT_MS = 30000;

/** Environment variable name for configuring default timeout */
export const ENV_SPARQL_TIMEOUT = "EXOCORTEX_SPARQL_TIMEOUT";

/**
 * Get the default timeout value in milliseconds.
 *
 * Priority:
 * 1. EXOCORTEX_SPARQL_TIMEOUT environment variable (if valid)
 * 2. DEFAULT_TIMEOUT_MS (30000ms = 30s)
 *
 * This allows users to set a global default timeout without
 * specifying --timeout flag on every command.
 *
 * @returns Default timeout in milliseconds
 */
export function getDefaultTimeout(): number {
  const envValue = process.env[ENV_SPARQL_TIMEOUT];

  if (!envValue) {
    return DEFAULT_TIMEOUT_MS;
  }

  try {
    const parsed = parseTimeoutSafe(envValue);
    if (parsed !== null && parsed > 0) {
      return parsed;
    }
  } catch {
    // Invalid env value, fall back to default
  }

  return DEFAULT_TIMEOUT_MS;
}

/**
 * Safely parse a timeout string without throwing errors.
 * Returns null if the value is invalid.
 *
 * @param timeoutStr - Timeout string (e.g., "30s", "5000ms", "15")
 * @returns Timeout in milliseconds or null if invalid
 */
function parseTimeoutSafe(timeoutStr: string): number | null {
  const trimmed = timeoutStr.trim().toLowerCase();

  if (!trimmed) {
    return null;
  }

  // Check for milliseconds
  if (trimmed.endsWith("ms")) {
    const value = parseInt(trimmed.slice(0, -2), 10);
    if (isNaN(value) || value <= 0) {
      return null;
    }
    return value;
  }

  // Check for seconds
  if (trimmed.endsWith("s")) {
    const value = parseInt(trimmed.slice(0, -1), 10);
    if (isNaN(value) || value <= 0) {
      return null;
    }
    return value * 1000;
  }

  // Plain number defaults to seconds
  const value = parseInt(trimmed, 10);
  if (isNaN(value) || value <= 0) {
    return null;
  }
  return value * 1000;
}

/**
 * Parse cache TTL string into seconds.
 * Supports plain number (seconds).
 */
export function parseCacheTtl(ttlStr: string | undefined): number {
  if (!ttlStr) {
    return DEFAULT_CACHE_TTL_SECONDS;
  }

  const value = parseInt(ttlStr.trim(), 10);
  if (isNaN(value) || value <= 0) {
    throw new InvalidArgumentsError(
      `Invalid cache TTL: "${ttlStr}". Must be a positive number (seconds).`,
      'exocortex query --cache-ttl 600 "SELECT * WHERE { ?s ?p ?o }"'
    );
  }
  return value;
}

/**
 * Parse timeout string into milliseconds.
 * Supports formats: "30s", "5000ms", "15" (defaults to seconds)
 */
export function parseTimeout(timeoutStr: string): number {
  const trimmed = timeoutStr.trim().toLowerCase();

  // Check for milliseconds
  if (trimmed.endsWith("ms")) {
    const value = parseInt(trimmed.slice(0, -2), 10);
    if (isNaN(value) || value <= 0) {
      throw new InvalidArgumentsError(
        `Invalid timeout format: "${timeoutStr}". Value must be a positive number.`,
        'exocortex query --timeout "30s" or --timeout "5000ms"'
      );
    }
    return value;
  }

  // Check for seconds
  if (trimmed.endsWith("s")) {
    const value = parseInt(trimmed.slice(0, -1), 10);
    if (isNaN(value) || value <= 0) {
      throw new InvalidArgumentsError(
        `Invalid timeout format: "${timeoutStr}". Value must be a positive number.`,
        'exocortex query --timeout "30s" or --timeout "5000ms"'
      );
    }
    return value * 1000;
  }

  // Plain number defaults to seconds
  const value = parseInt(trimmed, 10);
  if (isNaN(value) || value <= 0) {
    throw new InvalidArgumentsError(
      `Invalid timeout format: "${timeoutStr}". Use formats like "30s", "5000ms", or just a number (seconds).`,
      'exocortex query --timeout "30s" or --timeout "5000ms"'
    );
  }
  return value * 1000;
}

/**
 * Execute a query with timeout protection using Promise.race pattern.
 *
 * @param queryPromise - The promise representing the query execution
 * @param timeoutMs - Timeout in milliseconds
 * @param startTime - Start time for elapsed calculation
 * @returns The query result or throws QueryTimeoutError
 */
export async function executeWithTimeout<T>(
  queryPromise: Promise<T>,
  timeoutMs: number,
  startTime: number = Date.now(),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const elapsedMs = Date.now() - startTime;
      reject(new QueryTimeoutError(timeoutMs, elapsedMs));
    }, timeoutMs);
    // Allow process to exit even if timer is still pending
    if (timer && typeof timer === "object" && "unref" in timer) {
      timer.unref();
    }
  });

  return Promise.race([queryPromise, timeoutPromise]);
}

/** What one executed (non-UPDATE) query produced. */
export type ExecutedQuery =
  | { kind: "construct"; triples: Triple[] }
  | { kind: "select"; results: SolutionMapping[]; aggregateSkips: AggregateSkip[] };

/**
 * Ticket 8ada0615 — translate → optimize, ONE implementation for `query` and
 * `query --batch`: the two paths cannot drift. A new query form (ASK — ticket
 * 3254ccba) or a repaired `--no-optimize` (bug 954c7dfa) lands in both at once.
 */
export function buildAlgebra(ast: Parameters<ExoQLAlgebraTranslator["translate"]>[0], noOptimize: boolean): AlgebraOperation {
  let algebra = new ExoQLAlgebraTranslator().translate(ast);
  // Optimization is only applicable to non-CONSTRUCT queries
  // CONSTRUCT queries have their WHERE clause optimized separately
  if (!noOptimize && algebra.type !== "construct") {
    algebra = new AlgebraOptimizer().optimize(algebra);
  } else if (!noOptimize && algebra.type === "construct") {
    // Optimize the WHERE clause inside CONSTRUCT
    const constructOp = algebra as ConstructOperation;
    algebra = { ...constructOp, where: new AlgebraOptimizer().optimize(constructOp.where) };
  }
  return algebra;
}

/** Ticket 8ada0615 — dispatch by query form and execute under the wall-clock timeout; shared by both paths. */
export async function executeAlgebra(
  store: InMemoryTripleStore,
  algebra: AlgebraOperation,
  timeoutMs: number,
  startTime: number,
): Promise<ExecutedQuery> {
  const executor = new ExoQLQueryExecutor(store);
  if (executor.isConstructQuery(algebra)) {
    return { kind: "construct", triples: await executeWithTimeout(executor.executeConstruct(algebra), timeoutMs, startTime) };
  }
  const results = await executeWithTimeout(executor.executeAll(algebra), timeoutMs, startTime);
  // req a38c0b2f — the SUM / AVG that skipped values; each caller names them on stderr.
  return { kind: "select", results, aggregateSkips: executor.aggregateSkips() };
}

/**
 * Ticket c7a94d8e (RFC 308a52c3 Д4) — the `--stats` line of predicate pruning for a fresh
 * run, and the text recorded with the cached answer (undefined when the line was not
 * computed). The report module is loaded lazily, only under --stats, for the reason the
 * prune report gives (two unit suites replace core with a hand-written factory —
 * harness-invocation-surface §A146). Statistics never fail the answer: any error becomes
 * the line «not computed», and nothing is recorded.
 */
async function pruneStatsFresh(
  ast: { type: string },
  store: InMemoryTripleStore,
  triples: readonly Triple[],
): Promise<{ line: string; recorded: string | undefined }> {
  try {
    const report = await import("./query-prune-report.js");
    const line = report.formatPruneStatsLine(await report.computePruneStats(ast, store, triples));
    return { line, recorded: line };
  } catch (error) {
    return { line: pruneStatsNotComputed(error), recorded: undefined };
  }
}

/** The line of a result-cache hit: the line recorded with the cached answer, if any. */
async function pruneStatsCached(recorded: unknown): Promise<string> {
  try {
    const report = await import("./query-prune-report.js");
    return report.recordedPruneStatsLine(recorded);
  } catch (error) {
    return pruneStatsNotComputed(error);
  }
}

function pruneStatsNotComputed(error: unknown): string {
  const e = error as Error | undefined;
  // One line, like the recorded line (bug 685d5ffe): a multi-line message would split the statistics block.
  const text = collapseControlCharacters(`${e?.name ?? "Error"}: ${e?.message ?? String(error)}`);
  return `Predicate pruning: not computed — ${text}`;
}

export function sparqlQueryCommand(): Command {
  return new Command("query")
    .description("Execute SPARQL query against Obsidian vault")
    .argument("[query]", "SPARQL query string or path to .sparql file (optional if --template is used)")
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--format <type>", "Output format: table|json|csv|ntriples", "table")
    .option("--output <type>", "Response format: text|json (for MCP tools)", "text")
    .option("--timeout <duration>", "Query timeout (e.g., 30s, 5000ms)", "30s")
    .option("--dry-run", "Validate query syntax without executing (no vault loading)")
    .option("--explain", "Show optimized query plan")
    .option("--stats", "Show execution statistics, incl. the predicate-pruning line (also on a result-cache hit)")
    .option("--no-optimize", "Disable query optimization")
    .option("--use-cache", "Use persistent triple cache (faster vault loading)")
    .option("--cache-ttl <seconds>", "Query result cache TTL in seconds (default: 300)")
    .option("--no-cache", "Bypass query result cache")
    .option("--template <name>", "Use a predefined query template")
    .option("--param <params>", "Template parameters (format: key=value,key2=value2)")
    .option(
      "--strict",
      "Fail on unresolved label-form wikilinks in property paths (sets EXOCORTEX_SPARQL_STRICT=1, Issue #3282)",
    )
    .option(
      "--batch <file>",
      'Run a JSON array of named queries [{"name","sparql"}] with ONE vault load; NDJSON answers on stdout, progress on stderr',
    )
    .option(
      "--prune-oracle",
      "With --batch: compare each answer over the full graph and over the graph cut to the predicates the query needs (RFC 308a52c3); prints verdicts, never values",
    )
    .option(
      "--prune-report",
      "Print the predicates the query needs (P'), the full-load reasons and the share of loaded triples instead of the answer (RFC 308a52c3); loading is unchanged, the query is not executed",
    )
    .option(
      "--read-only",
      "Answer only SELECT and ASK (CONSTRUCT, DESCRIBE, UPDATE, LOAD, FROM, SERVICE refused before execution); the argument is query text, never a file; the query result cache is bypassed (req cfbc7a44)",
    )
    .option("--max-rows <n>", "With --read-only: cap a SELECT at N rows; the JSON answer carries limited: true when more matched (req cfbc7a44)")
    .option("--demand-read", "With --read-only --use-cache --output json: use a verified fresh cache predicate cut when safe, otherwise full load (req 62f84af3)")
    .action(async (queryArg: string | undefined, options: SparqlQueryOptions) => {
      const outputFormat = (options.output || "text") as OutputFormat;
      ErrorHandler.setFormat(outputFormat);

      // Issue #3282: --strict opts into a hard failure when the
      // PropertyPathExecutor / BGPExecutor literal-safety guard fires
      // (label-form wikilinks that NoteToRDFConverter.valueToRDFObject
      // could not resolve and stored as bare literals). Propagate via
      // env var so any executor instance picks it up without
      // constructor plumbing. Mirrors the EXOCORTEX_SPARQL_TIMEOUT
      // precedent. We capture the original value and restore it in the
      // outer try/finally below so embedded callers (MCP host, test
      // harness, programmatic invocation) cannot leak strict mode
      // across subsequent queries.
      const originalStrictEnv = process.env.EXOCORTEX_SPARQL_STRICT;
      if (options.strict) {
        process.env.EXOCORTEX_SPARQL_STRICT = "1";
      }

      // Declared before try so it's accessible in the catch block for error reporting
      let queryString: string = "";
      // Set when the query text was read from a file — errors then never echo it.
      let querySourceFile: string | undefined;

      try {
        const startTime = Date.now();

        // Parse timeout - CLI flag takes priority over env var, which takes priority over default
        // Priority: --timeout flag > EXOCORTEX_SPARQL_TIMEOUT env var > 30s default
        const timeoutMs = options.timeout
          ? parseTimeout(options.timeout)
          : getDefaultTimeout();

        // Parse cache TTL
        const cacheTtlSeconds = parseCacheTtl(options.cacheTtl);
        // req cfbc7a44: --read-only never reads nor writes the result cache — a cached
        // answer would be returned before the query form is judged.
        const useQueryResultCache = options.cache !== false && options.readOnly !== true;

        // req cfbc7a44 — the read-only mode: flags that do not fit it are refused before
        // anything is loaded; the module is loaded lazily, only in this mode.
        const readOnly = options.readOnly === true ? await import("./query-read-only.js") : null;
        if (options.demandRead && (readOnly === null || options.useCache !== true || outputFormat !== "json")) {
          throw new InvalidArgumentsError(
            "--demand-read requires --read-only --use-cache --output json.",
            'exocortex query --read-only --use-cache --output json --demand-read "SELECT ?s WHERE { ?s exo:Asset_label ?l }" --vault <path>',
          );
        }
        if (options.maxRows !== undefined && readOnly === null) {
          throw new InvalidArgumentsError(
            "--max-rows requires --read-only.",
            'exocortex query --read-only --max-rows 100 "SELECT ?s WHERE { ?s ?p ?o }" --vault <path>',
          );
        }
        if (readOnly !== null) {
          const roClash = (
            [
              ["--batch", options.batch !== undefined],
              ["--prune-report", options.pruneReport === true],
              ["--prune-oracle", options.pruneOracle === true],
              ["--dry-run", options.dryRun === true],
            ] as const
          )
            .filter(([, on]) => on)
            .map(([flag]) => flag);
          if (roClash.length !== 0) {
            throw new InvalidArgumentsError(
              `--read-only cannot be combined with ${roClash.join(", ")}.`,
              'exocortex query --read-only [--max-rows N] "SELECT ?s WHERE { ?s ?p ?o }" --vault <path>',
            );
          }
        }
        const maxRows = readOnly !== null && options.maxRows !== undefined ? readOnly.parseMaxRows(options.maxRows) : undefined;

        // Ticket 8ada0615 — batch mode. Flags that shape a SINGLE query or a
        // human-readable report are refused before anything is loaded.
        if (options.pruneReport && options.pruneOracle) {
          throw new InvalidArgumentsError(
            "--prune-report cannot be combined with --prune-oracle.",
            "exocortex query <query> --prune-report --vault <path> [--use-cache] or exocortex query --batch queries.json --prune-report --vault <path>",
          );
        }
        if (options.pruneOracle && options.batch === undefined) {
          throw new InvalidArgumentsError(
            "--prune-oracle requires --batch.",
            "exocortex query --batch queries.json --prune-oracle --vault <path> [--use-cache] [--timeout 30s]",
          );
        }
        if (options.batch !== undefined) {
          const clash = [
            queryArg !== undefined ? "a positional query" : null,
            options.template ? "--template" : null,
            options.param ? "--param" : null,
            options.dryRun ? "--dry-run" : null,
            options.explain ? "--explain" : null,
            options.stats ? "--stats" : null,
            options.format !== "table" && options.format !== "json" ? `--format ${options.format}` : null,
            outputFormat !== "text" ? "--output" : null,
          ].filter((x): x is string => x !== null);
          if (clash.length > 0) {
            throw new InvalidArgumentsError(
              `--batch cannot be combined with ${clash.join(", ")}.`,
              "exocortex query --batch queries.json --vault <path> [--use-cache] [--no-cache] [--timeout 30s]",
            );
          }
          if (options.pruneReport) {
            // Ticket dc5ed554 — loaded lazily for the same reason as the oracle below.
            const { runPruneReportBatch } = await import("./query-prune-report.js");
            await runPruneReportBatch(options.batch, {
              vault: options.vault,
              useCache: options.useCache ?? false,
            });
            return;
          }
          if (options.pruneOracle) {
            // Ticket 2588fa84 — loaded lazily: the oracle imports analyzer names from core
            // that this module does not, and two unit suites replace core with a
            // hand-written factory (harness-invocation-surface §A146).
            const { runPruneOracleBatch } = await import("./query-prune-oracle.js");
            await runPruneOracleBatch(options.batch, {
              vault: options.vault,
              useCache: options.useCache ?? false,
              timeoutMs,
              noOptimize: options.noOptimize ?? false,
              buildAlgebra,
              executeAlgebra,
            });
            return;
          }
          await runSparqlBatch(options.batch, {
            vault: options.vault,
            useCache: options.useCache ?? false,
            useQueryResultCache,
            cacheTtlSeconds,
            timeoutMs,
            noOptimize: options.noOptimize ?? false,
            buildAlgebra,
            executeAlgebra,
          });
          return;
        }
        if (options.template) {
          const registry = new TemplateRegistry();
          const params = options.param ? registry.parseParamString(options.param) : {};
          queryString = registry.applyTemplate(options.template, params);

          if (outputFormat === "text") {
            const template = registry.getTemplate(options.template);
            console.log(`📋 Using template: ${options.template}`);
            if (Object.keys(params).length > 0) {
              console.log(`   Parameters: ${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(", ")}`);
            }
            console.log();
          }
        } else if (queryArg) {
          // req cfbc7a44: in --read-only the argument is query text, never a path to read.
          const loaded = readOnly !== null ? { text: queryArg, sourceFile: undefined } : loadQuery(queryArg);
          queryString = loaded.text;
          querySourceFile = loaded.sourceFile;
        } else {
          throw new InvalidArgumentsError(
            "Either a query argument or --template flag is required.",
            'exocortex query "SELECT * WHERE { ?s ?p ?o }" or exocortex query --template tasks-by-date --param date=2024-01-15'
          );
        }

        // Ticket dc5ed554 — the prune report branches BEFORE the result cache (a cached
        // answer must not swallow the report); only the template header may already be
        // printed. Flags that shape an execution report are refused first.
        if (options.pruneReport) {
          // ⛔ Pairs, not the `cond ? "--flag" : null` list above: those lines are mutant
          // anchors of another spec (sparql-query-batch-flags-8ada0615), and a second copy
          // makes each of them match twice — check-spec-anchors refuses a doubled anchor.
          const reportClash = (
            [
              ["--dry-run", options.dryRun],
              ["--explain", options.explain],
              ["--stats", options.stats],
              [`--format ${options.format}`, options.format !== "table"],
            ] as const
          )
            .filter(([, on]) => on === true)
            .map(([flag]) => flag);
          if (reportClash.length !== 0) {
            throw new InvalidArgumentsError(
              `--prune-report cannot be combined with ${reportClash.join(", ")}.`,
              "exocortex query <query> --prune-report --vault <path> [--use-cache] [--output json]",
            );
          }
          // The text the parser will see — so a syntax error quotes the right lines (the
          // catch below reads `queryString`, as for plain `query`).
          queryString = injectExocortexPrefixes(transformShorthandNotation(queryString));
          const { runPruneReport } = await import("./query-prune-report.js");
          await runPruneReport(queryString, {
            vault: options.vault,
            useCache: options.useCache ?? false,
            output: outputFormat === "json" ? "json" : "text",
          });
          return;
        }

        // Issue #3979: fix the write-only result cache. The cache key MUST be
        // computed from the RAW query (as loaded here), BEFORE the later
        // shorthand + PREFIX-injection mutations of `queryString` (see
        // transformShorthandNotation / injectExocortexPrefixes below). Using
        // `queryString` for both get and set silently keyed the READ on the raw
        // query but the WRITE on the prefix-injected query → different sha256 →
        // permanent miss + a fresh cache file every run. Capture the key once
        // and use `cacheKeyQuery` for BOTH get and set (below). The executed
        // query is unchanged — only the cache key is fixed.
        const cacheKeyQuery = queryString;

        // Dry-run mode: validate syntax only, no vault loading
        if (options.dryRun) {
          await executeDryRun(queryString, options, outputFormat, querySourceFile);
          return;
        }

        const vaultPath = resolve(options.vault);

        // Issue #3983: coarse vault content signature for cache invalidation.
        // Computed once (a stat-only walk, no file reads) and used for BOTH the
        // get (detect a vault change since caching) and the set (record current
        // state). Only when the result cache is in play. null on failure → the
        // cache falls back to TTL-only invalidation.
        const vaultSignature = useQueryResultCache
          ? await computeVaultSignature(vaultPath)
          : null;

        // Check query result cache first (before vault loading)
        if (useQueryResultCache) {
          const queryResultCache = new QueryResultCache();
          const cachedEntry = await queryResultCache.getEntry(cacheKeyQuery, cacheTtlSeconds, vaultSignature);

          if (cachedEntry !== null) {
            const cachedResult = cachedEntry.result;
            const totalDuration = Date.now() - startTime;

            if (outputFormat === "json") {
              // Return cached JSON response
              const response = ResponseBuilder.success(cachedResult, {
                durationMs: totalDuration,
                itemCount: (cachedResult as { count?: number }).count || 0,
                queryResultCacheHit: true,
              });
              console.log(JSON.stringify(response, null, 2));
            } else {
              // Text mode: show cached indicator and results
              console.log(`📦 (cached) Query result loaded from cache in ${totalDuration}ms\n`);
              const result = cachedResult as { type: string; bindings?: unknown[]; triples?: unknown[] };
              if (result.type === "select" && result.bindings) {
                console.log(`✅ Found ${result.bindings.length} result(s)\n`);
                // Output cached bindings
                formatCachedSelectResults(result.bindings, options.format);
              } else if (result.type === "construct" && result.triples) {
                console.log(`✅ Generated ${result.triples.length} triple(s)\n`);
                formatCachedConstructResults(result.triples, options.format);
              }
              // Ticket c7a94d8e — a hit used to print no statistics at all (RFC 308a52c3 Д4).
              // Nothing was loaded or executed: only what the hit itself knows, and the
              // pruning line recorded with the cached answer.
              if (options.stats) {
                console.log(`\n📊 Execution Statistics:`);
                console.log(`  Total time: ${totalDuration}ms`);
                if (result.type === "select" && result.bindings) {
                  console.log(`  Results returned: ${result.bindings.length}`);
                } else if (result.type === "construct" && result.triples) {
                  console.log(`  Triples generated: ${result.triples.length}`);
                }
                console.log(`  ${await pruneStatsCached(cachedEntry.pruneStatsLine)}`);
                console.log(`  Query result cache: HIT`);
              }
            }
            // req a38c0b2f — the answer was stored with its skipped-values line: a hit says it too.
            for (const notice of cachedNoticeLines(cachedEntry.notices)) console.error(notice);
            return;
          }
        }
        if (!existsSync(vaultPath)) {
          throw new VaultNotFoundError(vaultPath);
        }

        // Only show progress in text mode
        if (outputFormat === "text") {
          console.log(`📦 Loading vault: ${vaultPath}...`);
        }
        const loadStartTime = Date.now();

        const useCacheEffective = options.useCache ?? false;

        let triples: Triple[] = [];
        let cacheHit = false;

        // #4263: one shared loader for every --use-cache command (see
        // loadVaultTriples.ts); the cache path is hit / delta / rebuild.
        // For explicit opt-in, the very AST used by query execution is also
        // used for admission and analysis. Default commands still parse after
        // loading, and refused/uncertain opt-in queries take ordinary loading.
        const prepareSingleQueryText = (text: string) => injectExocortexPrefixes(transformShorthandNotation(text));
        const parsePreparedSingleQuery = (prepared: string) => {
          const parser = new ExoQLParser();
          const prefixes = filterOntologyPrefixes(scanVaultNamespaces(vaultPath));
          if (prefixes.size > 0) parser.setVaultPrefixes(prefixes);
          return { ast: parser.parse(prepared), prepared, prefixes };
        };
        const namespaceStillCurrent = (prefixes: Map<string, string>): boolean => {
          const current = filterOntologyPrefixes(scanVaultNamespaces(vaultPath));
          return current.size === prefixes.size && [...prefixes].every(([p, iri]) => current.get(p) === iri);
        };
        let preparedQuery: ReturnType<typeof parsePreparedSingleQuery> | undefined;
        let demand: Awaited<ReturnType<typeof import("./query-demand-read.js").tryDemandRead>> = null;
        let manager: import("../cache/CacheManager.js").CacheManager | undefined;
        if (options.demandRead && readOnly !== null && maxRows === undefined &&
            !options.stats && !options.explain) {
          try {
            const parsed = parsePreparedSingleQuery(prepareSingleQueryText(queryString));
            readOnly.assertReadOnlyQuery(parsed.ast);
            preparedQuery = parsed;
            const { CacheManager } = await import("../cache/CacheManager.js");
            const { tryDemandRead } = await import("./query-demand-read.js");
            manager = new CacheManager(vaultPath);
            demand = await tryDemandRead(manager, parsed.ast, () => namespaceStillCurrent(parsed.prefixes));
          } catch {
            // Refusal/parse errors use the existing command error path after
            // ordinary loading, not a newly introduced fast-path error.
            preparedQuery = undefined;
          }
        }
        const loaded: Awaited<ReturnType<typeof loadVaultTriples>> = demand ??
          await loadVaultTriples(vaultPath, {
            useCache: useCacheEffective, ...(manager ? { cacheManager: manager } : {}),
          });
        const scannedTriples = demand?.totalScanned ?? loaded.triples.length;
        // Cut path has already revalidated namespaces at handoff. If the
        // fallback loader observed a newer namespace, parse that input once
        // for execution rather than using the discarded snapshot's AST.
        if (!demand && preparedQuery && !namespaceStillCurrent(preparedQuery.prefixes)) {
          preparedQuery = undefined;
        }
        triples = loaded.triples;
        cacheHit = loaded.cacheHit;

        // #7a84b9f0 — a file the loader dropped used to leave no trace at all
        // here: `query` answered "0 results" whether the vault was empty or the
        // asset the user asked about had been rejected by the #2997 invariant.
        // The full parse names those files and why; the cache path can only
        // count entries with no triples, so it says only that (see
        // `skippedFilesNotice`). STDERR in both output modes: stdout stays a
        // result document, and `--output json` carries the same facts in meta.
        // BOTH output modes, because stderr is not the result document: in text
        // mode it is the only channel, and under `--output json` it is the only
        // channel the CACHE path has at all.
        //
        // ⛔ The two paths are NOT symmetric, and a `--output json` consumer
        // must not be told otherwise. On the FULL PARSE stderr and `meta`
        // carry the same facts, so ignoring stderr costs that consumer
        // nothing. On the CACHE path `meta` carries no list BY CONSTRUCTION —
        // `loadOrBuild` cannot tell a skipped file from a genuinely empty one
        // (see `skippedFiles` on LoadVaultTriplesResult), so the count line
        // exists only here. A machine-readable count for that path is an
        // extension, not a repair: it needs its own requirement.
        const skippedNotice = skippedFilesNotice(loaded);
        if (skippedNotice !== null) {
          console.error(skippedNotice);
        }
        // req b9394291 — the asymmetry above is now STATED in meta instead of
        // being left for the reader of this comment. A `--output json` consumer
        // that ignores stderr (a legitimate choice: stdout is declared the only
        // document) used to lose the cache-path signal entirely.
        //
        // ⛔ The disclaimer CANNOT be `skippedFiles: []` or `skippedCount: 0`.
        // Both read as the positive claim "nothing was dropped", which is
        // exactly the false signature req 81cd5d1f was created to remove. What
        // the cache genuinely knows is a COUNT of entries with no triples —
        // skipped files and genuinely empty ones together — so it is published
        // under its own honest name, next to an explicit "the list is not
        // available on this path".
        //
        // Silence still means "nothing to report": a clean vault carries none
        // of these fields on either path, so absence never has to be read as
        // "this path cannot tell" (axis S3 of 81cd5d1f locks that).
        //
        // ⛔ BOUNDARY, stated so nobody "fixes" the silence: this flag answers
        // "is there a list for the files reported here", NOT "is a per-file
        // list computable on this load path". On a CLEAN full parse it is
        // absent, exactly as on the cache path — so its absence alone does not
        // distinguish the two. That is deliberate and locked by Z3 + S3:
        // emitting it unconditionally would make absence-of-fields stop
        // meaning "clean" and start needing interpretation, which is the very
        // thing req 81cd5d1f removed. A consumer that genuinely needs the
        // capability bit wants a different field, and that is a new decision
        // with its own requirement — not a loosening of this one.
        const loaderMeta: Record<string, unknown> = (() => {
          if (loaded.skippedFiles) {
            // FULL PARSE — the per-file list exists and is authoritative.
            if (loaded.skippedFiles.length === 0) return {};
            return {
              skippedCount: loaded.skippedFiles.length,
              skippedFiles: loaded.skippedFiles,
              skippedFilesAvailable: true,
            };
          }
          // CACHE PATH — `skippedFiles` is undefined BY CONSTRUCTION (see
          // LoadVaultTriplesResult): the cache format cannot tell a skipped
          // file from a genuinely empty one.
          if (loaded.zeroTriplePaths.length === 0) return {};
          return {
            zeroTripleCount: loaded.zeroTriplePaths.length,
            skippedFilesAvailable: false,
          };
        })();

        if (outputFormat === "text" && cacheHit) {
          console.log(
            loaded.mode === "delta"
              ? `♻️  Cache refreshed incrementally (${loaded.reparsedFiles} file(s) re-parsed)...`
              : `🚀 Cache hit! Loading from persistent cache...`,
          );
        }

        const tripleStore = new InMemoryTripleStore();
        await tripleStore.addAll(triples);

        const loadDuration = Date.now() - loadStartTime;
        if (outputFormat === "text") {
          const cacheStatus = cacheHit ? " (from cache)" : "";
          console.log(`✅ Loaded ${triples.length} triples in ${loadDuration}ms${cacheStatus}\n`);
          console.log(`🔍 Parsing SPARQL query...`);
        }

        // Preserve the command's prepared query for response/error text. The
        // canonical parsed result is shared by analyzer and executor.
        queryString = preparedQuery?.prepared ?? prepareSingleQueryText(queryString);
        const ast = preparedQuery?.ast ?? parsePreparedSingleQuery(queryString).ast;
        // req cfbc7a44 — judged after the pipeline, before anything is executed.
        if (readOnly !== null) readOnly.assertReadOnlyQuery(ast);

        // Ticket c7a94d8e (RFC 308a52c3 Д4) — the --stats line of predicate pruning, text mode
        // only (the statistics block is text-only). One point for all three branches: the
        // UPDATE branch below returns before the algebra is built.
        const pruneStats = options.stats && outputFormat === "text"
          ? await pruneStatsFresh(ast, tripleStore, triples)
          : null;

        // Route UPDATE queries (INSERT DATA / DELETE DATA) directly to UpdateExecutor
        if (ast.type === "update") {
          if (outputFormat === "text") {
            console.log(`🔄 Executing SPARQL UPDATE...`);
          }
          const execStartTime = Date.now();
          const updateExecutor = new UpdateExecutor(tripleStore);
          const updateResults = await executeWithTimeout(
            updateExecutor.execute(ast),
            timeoutMs,
            execStartTime,
          );
          const execDuration = Date.now() - execStartTime;
          const totalDuration = Date.now() - startTime;

          if (outputFormat === "json") {
            const response = ResponseBuilder.success({
              query: queryString,
              type: "update",
              results: updateResults,
            }, {
              durationMs: totalDuration,
              itemCount: updateResults.length,
              loadDurationMs: loadDuration,
              execDurationMs: execDuration,
              triplesScanned: scannedTriples,
              cacheHit,
              ...loaderMeta,
            });
            console.log(JSON.stringify(response, null, 2));
          } else {
            formatUpdateResults(updateResults, options.format);
            console.log();
            console.log(`⚠️  Changes applied to in-memory store only (not persisted to vault files)`);

            if (options.stats) {
              console.log(`\n📊 Execution Statistics:`);
              console.log(`  Vault loading: ${loadDuration}ms${cacheHit ? " (from cache)" : ""}`);
              console.log(`  Query execution: ${execDuration}ms`);
              console.log(`  Total time: ${totalDuration}ms`);
              console.log(`  Triples scanned: ${triples.length}`);
              if (pruneStats) console.log(`  ${pruneStats.line}`);
            }
          }
          return;
        }

        if (outputFormat === "text") {
          console.log(`🔄 Translating to algebra...`);
        }
        const algebra = buildAlgebra(ast, options.noOptimize ?? false);

        if (options.explain && outputFormat === "text") {
          console.log(`📊 Query Plan:`);
          const serializer = new AlgebraSerializer();
          if (algebra.type === "construct") {
            const constructOp = algebra as ConstructOperation;
            console.log("CONSTRUCT Template:");
            console.log("  (template patterns)");
            console.log("WHERE:");
            console.log(serializer.toString(constructOp.where));
          } else {
            console.log(serializer.toString(algebra));
          }
          console.log();
        }

        const execStartTime = Date.now();

        // ⛔ There is NO in-executor cancellation. `ExoQLQueryExecutor` has no
        // `setTimeout`, and a `typeof … === "function"` guard around a method
        // that does not exist is worse than either alternative: it reads as
        // "supported when available" while being permanently dead, so nobody
        // goes looking for the missing capability (#4075, defect 2).
        //
        // The user-facing timeout DOES fire — `executeWithTimeout` races the
        // query against a timer and wraps all three execution paths (update,
        // construct, select). What is missing is COOPERATIVE cancellation:
        // after the race rejects, the query keeps running in the background
        // until it finishes on its own. That is a wall-clock timeout, not an
        // abort, and it is stated here rather than imitated by a dead branch.

        // Progress indicator for long-running query execution (TTY mode only)
        const progressIndicator = outputFormat === "text"
          ? new ProgressIndicator("Executing query", { delayMs: 2000 })
          : null;

        // Execute based on query type (one dispatch for `query` and `query --batch`)
        progressIndicator?.start();
        // Bug 3254ccba: ASK is answered here, before the shared dispatch. `executeAlgebra`
        // (also used by `query --batch` and the prune oracle) has no ASK branch, and the
        // executor's `executeAll` throws «Unknown operation type: ask». `--batch` keeps
        // refusing ASK; only the single `query` path gains it. The answer is never cached.
        const askExecutor = new ExoQLQueryExecutor(tripleStore);
        if (askExecutor.isAskQuery(algebra)) {
          const answer = await executeWithTimeout(askExecutor.executeAsk(algebra), timeoutMs, execStartTime);
          const execDuration = Date.now() - execStartTime;
          progressIndicator?.stop();
          if (outputFormat === "json") {
            const response = ResponseBuilder.success(
              { query: queryString, kind: "ask" as const, result: answer },
              {
                durationMs: Date.now() - startTime,
                loadDurationMs: loadDuration,
                execDurationMs: execDuration,
                triplesScanned: scannedTriples,
                cacheHit,
                queryResultCacheHit: false,
                ...loaderMeta,
              },
            );
            console.log(JSON.stringify(response, null, 2));
          } else {
            console.log(String(answer));
          }
          return;
        }
        const executed = await executeAlgebra(
          tripleStore,
          readOnly !== null && maxRows !== undefined ? readOnly.limitAlgebra(algebra, maxRows) : algebra,
          timeoutMs,
          execStartTime,
        );
        if (executed.kind === "construct") {
          // CONSTRUCT query - returns triples
          const resultTriples = executed.triples;
          const execDuration = Date.now() - execStartTime;
          progressIndicator?.stop();
          const totalDuration = Date.now() - startTime;

          // Cache the CONSTRUCT result for future queries
          if (useQueryResultCache) {
            const triplesFormatter = new TriplesFormatter();
            const cacheableResult = {
              type: "construct",
              count: resultTriples.length,
              triples: JSON.parse(triplesFormatter.formatJson(resultTriples)),
            };
            const queryResultCache = new QueryResultCache();
            await queryResultCache.set(cacheKeyQuery, cacheableResult, cacheTtlSeconds, vaultSignature, pruneStats?.recorded);
          }

          if (outputFormat === "json") {
            // Structured JSON response for MCP tools
            const triplesFormatter = new TriplesFormatter();
            const constructResult: ConstructResult = {
              query: queryString,
              count: resultTriples.length,
              triples: JSON.parse(triplesFormatter.formatJson(resultTriples)),
            };
            const response = ResponseBuilder.success(constructResult, {
              durationMs: totalDuration,
              itemCount: resultTriples.length,
              loadDurationMs: loadDuration,
              execDurationMs: execDuration,
              triplesScanned: scannedTriples,
              cacheHit,
              queryResultCacheHit: false,
              ...loaderMeta,
            });
            console.log(JSON.stringify(response, null, 2));
          } else {
            // Text mode output
            console.log(`✅ Generated ${resultTriples.length} triple(s) in ${execDuration}ms\n`);

            if (resultTriples.length > 0) {
              formatConstructResults(resultTriples, options.format);
            } else {
              console.log("No triples generated.");
            }

            if (options.stats) {
              console.log(`\n📊 Execution Statistics:`);
              console.log(`  Vault loading: ${loadDuration}ms${cacheHit ? " (from cache)" : ""}`);
              console.log(`  Query execution: ${execDuration}ms`);
              console.log(`  Total time: ${totalDuration}ms`);
              console.log(`  Triples scanned: ${triples.length}`);
              console.log(`  Triples generated: ${resultTriples.length}`);
              if (pruneStats) console.log(`  ${pruneStats.line}`);
              if (options.useCache) {
                console.log(`  Triple cache: ${cacheHit ? "HIT" : "MISS (rebuilt)"}`);
              }
              if (useQueryResultCache) {
                console.log(`  Query result cache: MISS (cached for next run)`);
              }
            }
          }
        } else {
          // SELECT query - returns solution mappings
          // req cfbc7a44: with --max-rows the query ran with a limit of N+1; cut to N.
          const cut = readOnly !== null && maxRows !== undefined ? readOnly.cutRows(executed.results, maxRows) : null;
          const results = cut !== null ? cut.rows : executed.results;
          const execDuration = Date.now() - execStartTime;
          progressIndicator?.stop();
          const totalDuration = Date.now() - startTime;

          // req a38c0b2f — how many values SUM / AVG skipped: stderr only, after the answer,
          // so stdout stays the same document; stored with the cached answer for a hit.
          const skipNotice = formatAggregateSkipNotice(executed.aggregateSkips);
          const uidNotice = await shortUidValuesNotice(ast, tripleStore);
          const notices = [skipNotice, uidNotice].filter((notice): notice is string => notice !== null);

          // Cache the SELECT result for future queries
          const bindings = results.map((r) => r.toJSON());
          if (useQueryResultCache) {
            const cacheableResult = {
              type: "select",
              count: results.length,
              bindings,
            };
            const queryResultCache = new QueryResultCache();
            await queryResultCache.set(
              cacheKeyQuery,
              cacheableResult,
              cacheTtlSeconds,
              vaultSignature,
              pruneStats?.recorded,
              notices.length === 0 ? undefined : notices,
            );
          }

          if (outputFormat === "json") {
            // Structured JSON response for MCP tools
            const queryResult: QueryResult = {
              query: queryString,
              count: results.length,
              bindings,
              ...(cut !== null ? { limited: cut.limited } : {}),
            };
            const response = ResponseBuilder.success(queryResult, {
              durationMs: totalDuration,
              itemCount: results.length,
              loadDurationMs: loadDuration,
              execDurationMs: execDuration,
              triplesScanned: scannedTriples,
              cacheHit,
              queryResultCacheHit: false,
              ...loaderMeta,
            });
            console.log(JSON.stringify(response, null, 2));
          } else {
            // Text mode output
            console.log(`✅ Found ${results.length} result(s) in ${execDuration}ms\n`);

            if (results.length > 0) {
              formatSelectResults(results, options.format);
            } else {
              console.log("No results found.");
            }
            if (cut !== null && cut.limited) {
              console.log(`\n⚠️  Output limited to ${maxRows} row(s) by --max-rows; more rows matched.`);
            }

            if (options.stats) {
              console.log(`\n📊 Execution Statistics:`);
              console.log(`  Vault loading: ${loadDuration}ms${cacheHit ? " (from cache)" : ""}`);
              console.log(`  Query execution: ${execDuration}ms`);
              console.log(`  Total time: ${totalDuration}ms`);
              console.log(`  Triples scanned: ${triples.length}`);
              console.log(`  Results returned: ${results.length}`);
              if (pruneStats) console.log(`  ${pruneStats.line}`);
              if (options.useCache) {
                console.log(`  Triple cache: ${cacheHit ? "HIT" : "MISS (rebuilt)"}`);
              }
              if (useQueryResultCache) {
                console.log(`  Query result cache: MISS (cached for next run)`);
              }
            }
          }
          if (skipNotice !== null) console.error(skipNotice);
          if (uidNotice !== null) console.error(uidNotice);
        }
      } catch (error) {
        handleSparqlError(error as Error, queryString, outputFormat, querySourceFile);
      } finally {
        // Issue #3282: restore EXOCORTEX_SPARQL_STRICT so embedded callers
        // (MCP host, programmatic invocation, test harness) do not inherit
        // strict mode from a prior --strict invocation.
        if (options.strict) {
          if (originalStrictEnv === undefined) {
            delete process.env.EXOCORTEX_SPARQL_STRICT;
          } else {
            process.env.EXOCORTEX_SPARQL_STRICT = originalStrictEnv;
          }
        }
      }
    });
}

/**
 * Handle SPARQL-specific errors with enhanced messages and suggestions.
 * Extracted to a named function to avoid esbuild minification issues
 * with variable references in catch blocks (see #2282).
 */
function handleSparqlError(
  error: Error,
  query: string,
  outputFormat: OutputFormat,
  sourceFile?: string
): never {
  const enhancer = new SPARQLErrorEnhancer();
  const errorType = enhancer.classifyError(error);

  // A query read from a file: the message of any non-CLI error may quote the
  // file (parser input), so report the error type only (ems__Bug bcc041d8).
  // CLI errors (vault not found, timeout, …) are built from options, not from
  // the query text, and keep their own message.
  // `return` keeps the old (echoing) branch unreachable even if process.exit
  // ever returns (a stubbed exit in an embedding host or a test).
  // The type comes from the exception CLASS, not from classifyError: that one
  // reads the parser message, whose input window quotes the file (review #4550).
  if (sourceFile !== undefined && !(error instanceof CLIError)) {
    const fileErrorType = error instanceof SPARQLParseError ? "syntax" : "unknown";
    return reportFileQueryError(fileErrorType, sourceFile, outputFormat);
  }

  // Only enhance SPARQL-related errors (syntax, prefix, timeout)
  if (errorType !== "unknown") {
    const enhanced = enhancer.enhanceError(error, query);

    if (outputFormat === "json") {
      const response = ResponseBuilder.error(
        ErrorCode.VALIDATION_INVALID_FORMAT,
        enhanced.message,
        ExitCodes.INVALID_ARGUMENTS,
        {
          context: {
            errorType: enhanced.type,
            suggestions: enhanced.suggestions,
            line: enhanced.line,
            column: enhanced.column,
            queryContext: enhanced.context ? {
              startLine: enhanced.context.startLine,
              endLine: enhanced.context.endLine,
              errorLine: enhanced.context.errorLine,
            } : undefined,
          },
          recovery: {
            message: enhanced.suggestions?.[0] || "Check query syntax",
          },
        }
      );
      console.log(JSON.stringify(response, null, 2));
      process.exit(ExitCodes.INVALID_ARGUMENTS);
    } else {
      // Text mode - show enhanced error with formatting
      console.error(enhancer.formatForText(enhanced));
      process.exit(ExitCodes.INVALID_ARGUMENTS);
    }
  }

  // Fall back to default error handling for non-SPARQL errors
  ErrorHandler.handle(error);
}

interface LoadedQuery {
  text: string;
  /** Set when the text was READ FROM A FILE named by the positional argument. */
  sourceFile?: string;
}

function loadQuery(queryArg: string): LoadedQuery {
  if (queryArg.includes("SELECT") || queryArg.includes("CONSTRUCT") || queryArg.includes("INSERT") || queryArg.includes("DELETE")) {
    return { text: queryArg };
  }

  const filePath = resolve(queryArg);
  if (existsSync(filePath)) {
    return { text: readFileSync(filePath, "utf-8"), sourceFile: queryArg };
  }

  return { text: queryArg };
}

/**
 * Report a failure of a query that was READ FROM A FILE without echoing any of
 * the file's content (ems__Bug bcc041d8).
 *
 * The positional argument is read as a file whenever it names an existing path,
 * so `query <any-file>` makes the CLI open a file the caller may not otherwise
 * be able to read (bot wrappers deny the Read tool on secrets). The parser's
 * message and the enhancer's context lines both quote the input, which turned a
 * syntax error into a file-content leak. Only the error TYPE is reported here;
 * to see the parser context, pass the query text inline.
 *
 * ⛔ No position either: it is extracted by regex from the parser message, whose
 * input window quotes the file, so a file holding `(4821, 9930)` would print
 * those numbers as "line/column" (review of PR #4550). Without --dry-run it is
 * also offset by the injected PREFIX lines, i.e. not a line of the file.
 */
function reportFileQueryError(
  type: string,
  sourceFile: string,
  outputFormat: OutputFormat
): never {
  const message =
    `Query read from file '${sourceFile}' failed (${type} error). ` +
    "The file content is not shown; pass the query text inline to see the parser context.";

  if (outputFormat === "json") {
    const response = ResponseBuilder.error(
      ErrorCode.VALIDATION_INVALID_FORMAT,
      message,
      ExitCodes.INVALID_ARGUMENTS,
      {
        context: { errorType: type },
        recovery: { message: "Pass the query text inline to see the parser context" },
      }
    );
    console.log(JSON.stringify(response, null, 2));
  } else {
    console.error(`❌ ${message}`);
  }
  process.exit(ExitCodes.INVALID_ARGUMENTS);
}

/**
 * Execute dry-run mode: validate query syntax without loading vault or executing.
 * This is useful for checking query syntax before running expensive operations.
 *
 * When --explain is also set, provides comprehensive query analysis including:
 * - Prefixes used
 * - Variables selected
 * - Triple pattern count
 * - Complexity estimation
 * - Query plan (algebra)
 */
async function executeDryRun(
  queryString: string,
  options: SparqlQueryOptions,
  outputFormat: OutputFormat,
  sourceFile?: string
): Promise<void> {
  // Use QueryAnalyzer for comprehensive analysis when --explain is set
  if (options.explain) {
    const analyzer = new QueryAnalyzer();
    const result = await analyzer.analyze(queryString, {
      includeAlgebraPlan: true,
      optimize: !options.noOptimize,
    });

    // The analysis of an invalid file query quotes the parser input (ems__Bug bcc041d8).
    if (!result.valid && sourceFile !== undefined) {
      return reportFileQueryError("syntax", sourceFile, outputFormat);
    }

    if (outputFormat === "json") {
      // JSON response for MCP tools with full analysis
      const response = ResponseBuilder.success(result);
      console.log(JSON.stringify(response, null, 2));
    } else {
      // Text mode output with formatted analysis
      if (result.valid) {
        console.log(`✅ Query syntax is valid\n`);
        console.log(analyzer.formatAnalysis(result, "text"));
      } else {
        console.log(analyzer.formatAnalysis(result, "text"));
        process.exit(ExitCodes.INVALID_ARGUMENTS);
      }
    }
    return;
  }

  // Simple validation without full analysis
  const parser = new ExoQLParser();

  try {
    // Parse query to validate syntax
    const ast = parser.parse(queryString);

    // UPDATE queries don't go through algebra translation
    if (ast.type !== "update") {
      // Translate to algebra (validates query structure)
      const translator = new ExoQLAlgebraTranslator();
      let algebra = translator.translate(ast);

      // Optimize if requested (validates optimization rules)
      if (!options.noOptimize && algebra.type !== "construct") {
        const optimizer = new AlgebraOptimizer();
        algebra = optimizer.optimize(algebra);
      } else if (!options.noOptimize && algebra.type === "construct") {
        const optimizer = new AlgebraOptimizer();
        const constructOp = algebra as ConstructOperation;
        algebra = {
          ...constructOp,
          where: optimizer.optimize(constructOp.where),
        };
      }
    }

    if (outputFormat === "json") {
      // JSON response for MCP tools
      const response = ResponseBuilder.success({
        valid: true,
        queryType: getQueryType(ast),
        message: "Query syntax is valid",
      });
      console.log(JSON.stringify(response, null, 2));
    } else {
      // Text mode output
      console.log(`✅ Query syntax is valid`);
      console.log(`   Query type: ${getQueryType(ast)}`);
    }
  } catch (error) {
    handleSparqlError(error as Error, queryString, outputFormat, sourceFile);
  }
}

/**
 * Get the query type from a parsed AST.
 */
function getQueryType(ast: any): string {
  if (ast.type === "update") {
    return "UPDATE";
  }
  if ("queryType" in ast) {
    return ast.queryType as string;
  }
  return "UNKNOWN";
}

function formatSelectResults(results: SolutionMapping[], format: string): void {
  switch (format) {
    case "json":
      const jsonFormatter = new JsonFormatter();
      console.log(jsonFormatter.format(results));
      break;

    case "csv":
      const csvFormatter = new CsvFormatter();
      console.log(csvFormatter.format(results));
      break;

    case "table":
    default:
      const tableFormatter = new TableFormatter();
      console.log(tableFormatter.format(results));
      break;
  }
}

function formatConstructResults(triples: Triple[], format: string): void {
  const formatter = new TriplesFormatter();

  switch (format) {
    case "json":
      console.log(formatter.formatJson(triples));
      break;

    case "ntriples":
      console.log(formatter.formatNTriples(triples));
      break;

    case "table":
    default:
      console.log(formatter.formatTable(triples));
      break;
  }
}

/**
 * Format cached SELECT results for text output.
 * Bindings are already serialized JSON from the cache.
 */
function formatCachedSelectResults(bindings: unknown[], format: string): void {
  switch (format) {
    case "json":
      console.log(JSON.stringify(bindings, null, 2));
      break;

    case "csv":
      // Convert bindings to CSV format
      if (bindings.length === 0) {
        console.log("");
        return;
      }
      const headers = Object.keys(bindings[0] as Record<string, unknown>);
      console.log(headers.join(","));
      for (const row of bindings) {
        const values = headers.map(h => {
          const val = (row as Record<string, unknown>)[h];
          if (val === null || val === undefined) return "";
          return String(val).includes(",") ? `"${val}"` : String(val);
        });
        console.log(values.join(","));
      }
      break;

    case "table":
    default:
      // Simple table format for cached results
      if (bindings.length === 0) {
        console.log("No results.");
        return;
      }
      const cols = Object.keys(bindings[0] as Record<string, unknown>);
      console.log(cols.join("\t"));
      console.log(cols.map(() => "---").join("\t"));
      for (const row of bindings) {
        const values = cols.map(c => String((row as Record<string, unknown>)[c] ?? ""));
        console.log(values.join("\t"));
      }
      break;
  }
}

/**
 * Format cached CONSTRUCT results for text output.
 * Triples are already serialized JSON from the cache.
 */
function formatCachedConstructResults(triples: unknown[], format: string): void {
  switch (format) {
    case "json":
      console.log(JSON.stringify(triples, null, 2));
      break;

    case "ntriples":
      // Convert to N-Triples format
      for (const triple of triples as Array<{ subject: string; predicate: string; object: string }>) {
        console.log(`<${triple.subject}> <${triple.predicate}> ${formatNTriplesObject(triple.object)} .`);
      }
      break;

    case "table":
    default:
      // Simple table format
      console.log("Subject\tPredicate\tObject");
      console.log("---\t---\t---");
      for (const triple of triples as Array<{ subject: string; predicate: string; object: string }>) {
        console.log(`${triple.subject}\t${triple.predicate}\t${triple.object}`);
      }
      break;
  }
}

/**
 * Format an object value for N-Triples output.
 * Uses NTriplesFormatter utility for proper string escaping.
 * Fixes code scanning alert js/incomplete-sanitization (Issue #2226).
 */
function formatNTriplesObject(obj: string): string {
  return NTriplesFormatter.formatObject(obj);
}

/**
 * Format UPDATE results for text output.
 */
function formatUpdateResults(results: UpdateResult[], format: string): void {
  for (const result of results) {
    const parts: string[] = [`${result.type.toUpperCase()}`];
    if (result.inserted !== undefined) {
      parts.push(`inserted: ${result.inserted}`);
    }
    if (result.deleted !== undefined) {
      parts.push(`deleted: ${result.deleted}`);
    }
    parts.push(result.success ? "OK" : "FAILED");

    switch (format) {
      case "json":
        console.log(JSON.stringify(result, null, 2));
        break;
      case "csv":
        if (results.indexOf(result) === 0) {
          console.log("type,inserted,deleted,success");
        }
        console.log(`${result.type},${result.inserted ?? ""},${result.deleted ?? ""},${result.success}`);
        break;
      case "table":
      default:
        console.log(`✅ ${parts.join(" | ")}`);
        break;
    }
  }
}
