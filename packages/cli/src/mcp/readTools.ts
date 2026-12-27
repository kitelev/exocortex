/**
 * The read-only tool set of `exocortex mcp --http` (req 91151e0c).
 *
 * Each tool runs this CLI with an argument VECTOR in one fixed shape: options
 * first, `--vault <start vault>` last among them, then `--`, then the positional
 * value. Values never become flags: a string starting with `-` is refused before
 * any run, and after `--` the CLI reads every token as positional. The vault is
 * the one the server was started with — a `vault` argument is refused.
 */
import { realpathSync } from "fs";
import { isAbsolute, join, sep } from "path";
import type { McpToolDefinition } from "./tools.js";

/** Protocol revision of the HTTP mode (Streamable HTTP). */
export const READ_ONLY_PROTOCOL_VERSION = "2025-06-18";

/** Row budget of `sparql_query` / `search` when the caller gives none. */
export const DEFAULT_MAX_ROWS = 200;
/** Largest row budget a caller may ask for. */
export const MAX_MAX_ROWS = 2000;

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Outcome of building one tool call: the CLI argv, or a refusal that runs nothing. */
export type ReadToolCall = { argv: string[] } | { refusal: string };

const MAX_ROWS_SCHEMA = {
  type: "integer",
  minimum: 1,
  maximum: MAX_MAX_ROWS,
  description: `Row budget; the answer says limited: true when more rows matched (default ${DEFAULT_MAX_ROWS}).`,
} as const;

/**
 * The tools advertised by `tools/list` in HTTP mode. None of them changes an
 * asset; the CLI may write its graph cache under `<vault>/.exocortex/cache`.
 */
export const READ_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "sparql_query",
    description:
      "Run a SPARQL SELECT or ASK query against the vault graph (read-only: CONSTRUCT, DESCRIBE, UPDATE, LOAD, FROM and SERVICE are refused before execution). Prefixes such as exo:, ems:, concept: are added automatically. Example: SELECT ?s ?l WHERE { ?s exo:Asset_label ?l } LIMIT 10.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "SPARQL SELECT or ASK query text." },
        maxRows: MAX_ROWS_SCHEMA,
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "search",
    description:
      "Find assets whose label contains a text (case-insensitive). Returns asset IRIs and labels; use asset_card or get_body to read one.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text the label must contain." },
        maxRows: MAX_ROWS_SCHEMA,
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "asset_card",
    description:
      "An asset's card: its properties with display labels, the start of its body and its commands. Target is a vault-relative path to a .md file or an exo__Asset_uid.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Vault-relative path or exo__Asset_uid." },
        bodyChars: { type: "integer", minimum: 0, maximum: 100000, description: "Length of the body start (default 500)." },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "get_body",
    description: "The markdown body of an asset (everything after its frontmatter).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Vault-relative path to the asset." } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "resolve",
    description: "The file of an asset by its exo__Asset_uid (full or the first characters).",
    inputSchema: {
      type: "object",
      properties: { uid: { type: "string", description: "Full or partial exo__Asset_uid." } },
      required: ["uid"],
      additionalProperties: false,
    },
  },
  {
    name: "describe_class",
    description:
      "Without className: the classes present in the vault with instance counts. With className (e.g. ems__Task): its predicates and their counts.",
    inputSchema: {
      type: "object",
      properties: { className: { type: "string", description: "Class name such as ems__Task." } },
      additionalProperties: false,
    },
  },
  {
    name: "run_named_query",
    description: "Run a query__NamedQuery asset of the vault by its exo__Asset_uid, with optional string parameters.",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "exo__Asset_uid of the query__NamedQuery asset." },
        params: {
          type: "object",
          description: "String parameters $name substituted into the query.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["uid"],
      additionalProperties: false,
    },
  },
];

const TOOL_NAMES = new Set(READ_TOOLS.map((tool) => tool.name));

/** Whether `name` is one of the read tools (the journal names nothing else). */
export function isReadToolName(name: unknown): name is string {
  return typeof name === "string" && TOOL_NAMES.has(name);
}

/** A client-supplied name echoed in a refusal, clipped so it cannot inflate the answer. */
function echo(value: unknown): string {
  const text = String(value);
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

function allowedKeys(name: string): Set<string> {
  const tool = READ_TOOLS.find((candidate) => candidate.name === name);
  const properties = (tool?.inputSchema.properties ?? {}) as Record<string, unknown>;
  return new Set(Object.keys(properties));
}

/** Every string inside `value` (keys of `params` included), for the leading-dash guard. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) strings(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out.push(key);
      strings(item, out);
    }
  }
  return out;
}

function requiredString(args: Record<string, unknown>, field: string): string | null {
  const value = args[field];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function integerIn(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/**
 * Refuse a vault-relative path that could leave the vault: absolute, with an
 * empty segment or one starting with `.` (`.`, `..`, `.exocortex`, …), or whose real path (symlinks resolved) is outside
 * the real path of the vault. A path that does not exist is left to the CLI,
 * which reports it as not found.
 */
export function pathLeavesVault(vault: string, relative: string): string | null {
  if (isAbsolute(relative) || relative.startsWith("\\")) {
    return "an absolute path is not accepted";
  }
  const segments = relative.split(/[\\/]/);
  // A segment starting with "." covers "." and ".." and also the vault's own state (`.exocortex/…`, `.obsidian/…`) (req d8949e7d).
  if (segments.some((segment) => segment === "" || segment.startsWith("."))) {
    return "a path with an empty segment or a segment starting with . is not accepted";
  }
  let realVault: string;
  try {
    realVault = realpathSync(vault);
  } catch {
    return "the vault cannot be resolved";
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(join(vault, relative));
  } catch {
    return null;
  }
  if (realTarget !== realVault && !realTarget.startsWith(realVault + sep)) {
    return "the path resolves outside the vault";
  }
  return null;
}

/** Escape a text for a SPARQL double-quoted string literal. */
export function sparqlStringLiteral(text: string): string {
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

/** The SPARQL text `search` runs. */
export function buildSearchQuery(text: string): string {
  return [
    "PREFIX exo: <https://exocortex.my/ontology/exo#>",
    "SELECT ?asset ?label WHERE {",
    "  ?asset exo:Asset_label ?label .",
    `  FILTER(CONTAINS(LCASE(STR(?label)), LCASE(${sparqlStringLiteral(text)})))`,
    "} ORDER BY ?label",
  ].join("\n");
}

function rowBudget(args: Record<string, unknown>): number | null {
  return args.maxRows === undefined ? DEFAULT_MAX_ROWS : integerIn(args.maxRows, 1, MAX_MAX_ROWS);
}

/**
 * Build the CLI argv of one read tool call, or refuse it.
 *
 * @param vault the vault the server was started with.
 */
export function buildReadToolCall(name: unknown, rawArgs: unknown, vault: string): ReadToolCall {
  if (typeof name !== "string" || !TOOL_NAMES.has(name)) {
    return { refusal: `Unknown tool: ${echo(name)} (this server only reads)` };
  }
  if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return { refusal: `${name}: arguments must be an object` };
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(args, "vault")) {
    return { refusal: `${name}: the vault is fixed when the server starts; a vault argument is not accepted` };
  }
  const allowed = allowedKeys(name);
  const unknown = Object.keys(args).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    return { refusal: `${name}: unknown argument(s): ${unknown.slice(0, 10).map(echo).join(", ")}` };
  }
  if (strings(args).some((value) => value.startsWith("-"))) {
    return { refusal: `${name}: an argument starting with - is not accepted` };
  }

  const tail = (positional: string[]): string[] => ["--vault", vault, "--", ...positional];

  switch (name) {
    case "sparql_query": {
      const query = requiredString(args, "query");
      const maxRows = rowBudget(args);
      if (query === null) return { refusal: "sparql_query: missing required argument: query" };
      if (maxRows === null) return { refusal: `sparql_query: maxRows must be an integer from 1 to ${MAX_MAX_ROWS}` };
      return { argv: ["query", "--read-only", "--max-rows", String(maxRows), "--output", "json", "--use-cache", ...tail([query])] };
    }
    case "search": {
      const text = requiredString(args, "text");
      const maxRows = rowBudget(args);
      if (text === null) return { refusal: "search: missing required argument: text" };
      if (maxRows === null) return { refusal: `search: maxRows must be an integer from 1 to ${MAX_MAX_ROWS}` };
      return {
        argv: ["query", "--read-only", "--max-rows", String(maxRows), "--output", "json", "--use-cache", ...tail([buildSearchQuery(text)])],
      };
    }
    case "asset_card": {
      const target = requiredString(args, "target");
      if (target === null) return { refusal: "asset_card: missing required argument: target" };
      // A uid target passes too: it has no separators and names no existing file.
      const leaves = pathLeavesVault(vault, target);
      if (leaves !== null) return { refusal: `asset_card: ${leaves}` };
      const options = ["card", "--json", "--use-cache"];
      if (args.bodyChars !== undefined) {
        const bodyChars = integerIn(args.bodyChars, 0, 100000);
        if (bodyChars === null) return { refusal: "asset_card: bodyChars must be an integer from 0 to 100000" };
        options.push("--body-chars", String(bodyChars));
      }
      return { argv: [...options, ...tail([target])] };
    }
    case "get_body": {
      const path = requiredString(args, "path");
      if (path === null) return { refusal: "get_body: missing required argument: path" };
      const leaves = pathLeavesVault(vault, path);
      if (leaves !== null) return { refusal: `get_body: ${leaves}` };
      return { argv: ["get-body", "--json", ...tail([path])] };
    }
    case "resolve": {
      const uid = requiredString(args, "uid");
      if (uid === null) return { refusal: "resolve: missing required argument: uid" };
      return { argv: ["resolve", "--format", "json", "--partial", ...tail([uid])] };
    }
    case "describe_class": {
      if (args.className !== undefined && requiredString(args, "className") === null) {
        return { refusal: "describe_class: className must be a non-empty string" };
      }
      const className = args.className as string | undefined;
      return { argv: ["describe-class", "--format", "json", "--use-cache", ...tail(className === undefined ? [] : [className])] };
    }
    case "run_named_query": {
      const uid = requiredString(args, "uid");
      if (uid === null) return { refusal: "run_named_query: missing required argument: uid" };
      const options = ["run-query", "--format", "json", "--use-cache"];
      const params = args.params;
      if (params !== undefined) {
        if (params === null || typeof params !== "object" || Array.isArray(params)) {
          return { refusal: "run_named_query: params must be an object of strings" };
        }
        for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
          if (!PARAM_NAME.test(key) || typeof value !== "string") {
            return { refusal: "run_named_query: params must map names (letters, digits, _) to strings" };
          }
          options.push("--param", `${key}=${value}`);
        }
      }
      return { argv: [...options, ...tail([uid])] };
    }
    default:
      return { refusal: `Unknown tool: ${name}` };
  }
}
