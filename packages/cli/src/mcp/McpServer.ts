import type { CliRunner } from "./cliRunner.js";
import {
  MCP_TOOLS,
  buildCreateAssetArgs,
  buildCreateEffortArgs,
  invalidCreateAssetShape,
  type CreateAssetInput,
  type CreateEffortInput,
} from "./tools.js";
import { READ_TOOLS, READ_ONLY_PROTOCOL_VERSION, buildReadToolCall, isReadToolName } from "./readTools.js";
import { capAnswer, parseCliOutput, MAX_ANSWER_CHARS } from "./answerCap.js";
import type { Projection } from "./authz/projection.js";

/**
 * MCP revision this server speaks. The handshake echoes it back so a client can
 * detect a mismatch.
 */
export const MCP_PROTOCOL_VERSION = "2024-11-05";

/** JSON-RPC 2.0 error codes used by this server. */
export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INTERNAL_ERROR = -32603;

/** A decoded incoming JSON-RPC message (request OR notification). */
export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** A JSON-RPC response this server writes back. */
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/** MCP `tools/call` result payload. */
export interface McpToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface McpServerDeps {
  runCli: CliRunner;
  /** CLI version, reported in the `initialize` handshake. */
  version: string;
  /**
   * Read-only mode of `mcp --http` (req 91151e0c): the read tool set on the
   * vault fixed at start, answers capped by {@link capAnswer}. Absent — the
   * stdio write tools of req 264ccef6.
   */
  readOnly?: {
    vault: string;
    /** Opt-in A1 realm: the already authorized, private projection. */
    authorized?: Projection;
    /** One journal line per tool call; never receives argument values. */
    log?: (entry: ReadCallLogEntry) => void;
  };
}

const AUTHORIZED_VIEW_TOOLS = [
  {
    name: "view_preview",
    description: "Preview the selected read-only portable View package.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "view_read",
    description: "Read the explicitly active authorized query-table View.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

/** What the journal records about one read tool call — no argument values. */
export interface ReadCallLogEntry {
  tool: string;
  durationMs: number;
  answerChars: number;
  outcome: "ok" | "refused" | "cli-error";
}

function textResult(text: string, isError = false): McpToolResult {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

/**
 * Parse the LAST non-empty stdout line as JSON.
 *
 * `create` and `apply --json` each emit exactly one JSON document on stdout
 * (all diagnostics go to stderr), but reading the last line keeps the parse
 * robust if a future command prefixes a banner.
 */
function parseLastJsonLine(stdout: string): unknown {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  if (last === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(last);
  } catch {
    return undefined;
  }
}

/**
 * Return the names of required string fields that are missing or blank.
 *
 * Checked before building the argv so the agent gets a precise, structured
 * complaint instead of the CLI failing on a literal `undefined` argument.
 */
function missingStringFields(
  args: Record<string, unknown>,
  required: readonly string[],
): string[] {
  return required.filter((field) => {
    const value = args[field];
    return typeof value !== "string" || value.trim().length === 0;
  });
}

/**
 * MCP server for the Exocortex asset-creation tools (project 38800c80 W6).
 *
 * Transport-agnostic: {@link handle} maps one decoded JSON-RPC message to a
 * response (or `null` for a notification), so it is driven identically by the
 * stdio loop and by tests.
 */
export class McpServer {
  constructor(private readonly deps: McpServerDeps) {}

  /**
   * Handle one decoded message.
   *
   * @returns the response to write, or `null` when the message is a
   *   notification (JSON-RPC forbids answering those).
   */
  async handle(message: JsonRpcMessage, context: { signal?: AbortSignal } = {}): Promise<JsonRpcResponse | null> {
    // A bare `null` / scalar / array line is valid JSON, so it survives the
    // transport's parse guard and reaches here. Property access on it would
    // throw and — since the stdio loop is long-lived — take the whole server
    // down with one malformed line.
    if (
      typeof message !== "object" ||
      message === null ||
      Array.isArray(message)
    ) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: JSON_RPC_INVALID_REQUEST,
          message: "Invalid request: expected a JSON-RPC object",
        },
      };
    }

    const id = message.id;
    const isNotification = id === undefined;

    if (typeof message.method !== "string") {
      if (isNotification) {
        return null;
      }
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        error: {
          code: JSON_RPC_INVALID_REQUEST,
          message: "Invalid request: missing method",
        },
      };
    }

    if (isNotification) {
      // `notifications/initialized` and friends are acknowledged by silence.
      return null;
    }

    const responseId = id ?? null;

    switch (message.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id: responseId,
          result: {
            protocolVersion: this.deps.readOnly ? READ_ONLY_PROTOCOL_VERSION : MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "exocortex", version: this.deps.version },
          },
        };

      case "ping":
        return { jsonrpc: "2.0", id: responseId, result: {} };

      case "tools/list":
        return {
          jsonrpc: "2.0",
          id: responseId,
          result: { tools: this.deps.readOnly ? this.deps.readOnly.authorized
                ? [...READ_TOOLS, ...AUTHORIZED_VIEW_TOOLS]
                : READ_TOOLS : MCP_TOOLS,
          },
        };

      case "tools/call":
        return {
          jsonrpc: "2.0",
          id: responseId,
          result: this.deps.readOnly
            ? await this.callReadTool(message.params ?? {}, this.deps.readOnly, context.signal)
            : await this.callTool(message.params ?? {}),
        };

      default:
        return {
          jsonrpc: "2.0",
          id: responseId,
          error: {
            code: JSON_RPC_METHOD_NOT_FOUND,
            message: `Method not found: ${message.method}`,
          },
        };
    }
  }

  /**
   * Dispatch a `tools/call` in the read-only mode (req 91151e0c): refusals run
   * nothing; a CLI answer is wrapped into a capped `{data, truncated}` document.
   */
  private async callReadTool(
    params: Record<string, unknown>,
    readOnly: NonNullable<McpServerDeps["readOnly"]>,
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    const started = Date.now();
    // The journal names only known tools: an unknown name is client-supplied text.
    const tool = isReadToolName(params.name) ? params.name : "<unknown>";
    const record = (result: McpToolResult, outcome: ReadCallLogEntry["outcome"]): McpToolResult => {
      readOnly.log?.({
        tool,
        durationMs: Date.now() - started,
        answerChars: result.content[0]?.text.length ?? 0,
        outcome,
      });
      return result;
    };

    if (readOnly.authorized) {
      const projection = readOnly.authorized;
      const a = params.arguments;
      const obj =
        a !== null && typeof a === "object" && !Array.isArray(a)
          ? (a as Record<string, unknown>)
          : {};
      const deny = (): McpToolResult =>
        record(textResult("authorized operation unavailable", true), "refused");
      if (params.name === "view_preview" || params.name === "view_read") {
        if (
          (a !== undefined && a !== obj) ||
          Object.keys(obj).length !== 0 ||
          projection.view === undefined
        )
          return deny();
        const view = projection.view;
        const descriptor = {
          protocol: "exo.view/1",
          view,
          policyRevision: projection.policyRevision,
          capabilities: ["read.metadata", "query"],
        };
        if (params.name === "view_preview")
          return record(
            textResult(capAnswer(JSON.stringify(descriptor))),
            "ok",
          );
        if (!view.active || !projection.queryUids.has(view.block.query))
          return deny();
        const q = buildReadToolCall(
          "run_named_query",
          { uid: view.block.query },
          readOnly.vault,
        );
        if ("refusal" in q) return deny();
        const result = await this.deps.runCli(q.argv, { signal });
        if (result.exitCode !== 0) return deny();
        const parsed = parseCliOutput(result.stdout) as {
          success?: unknown;
          data?: { kind?: unknown; rows?: unknown };
        } | null;
        const rows = parsed?.data?.rows;
        if (
          parsed?.success !== true ||
          parsed.data?.kind !== "select" ||
          !Array.isArray(rows)
        )
          return deny();
        const limited = rows.slice(0, view.block.limit);
        // Preserve a complete descriptor even when rows exceed answer budget.
        let count = limited.length;
        let response = JSON.stringify({
          data: {
            ...descriptor,
            block: { ...view.block, rows: limited },
            omitted: rows.length - count,
          },
          truncated: count < rows.length,
        });
        while (response.length > MAX_ANSWER_CHARS && count > 0) {
          count = Math.floor(count / 2);
          response = JSON.stringify({
            data: {
              ...descriptor,
              block: { ...view.block, rows: limited.slice(0, count) },
              omitted: rows.length - count,
            },
            truncated: true,
          });
        }
        if (response.length > MAX_ANSWER_CHARS) return deny();
        return record(textResult(response), "ok");
      }
      if (
        params.name === "get_body" &&
        (typeof obj.path !== "string" || !projection.bodyPaths.has(obj.path))
      )
        return deny();
      if (
        params.name === "run_named_query" &&
        (typeof obj.uid !== "string" ||
          !projection.queryUids.has(obj.uid) ||
          (obj.params !== undefined &&
            (obj.params === null ||
              typeof obj.params !== "object" ||
              Array.isArray(obj.params) ||
              Object.keys(obj.params).length !== 0)))
      )
        return deny();
    }
    const call = buildReadToolCall(params.name, params.arguments, readOnly.vault);
    if ("refusal" in call) {
      // Refusals echo client-supplied names only clipped (readTools `echo`), so they stay short.
      return record(textResult(
          readOnly.authorized
            ? "authorized operation unavailable"
            : call.refusal, true,
        ), "refused",
      );
    }

    const run = await this.deps.runCli(call.argv, { signal });
    if (run.exitCode !== 0) {
      if (readOnly.authorized)
        return record(
          textResult("authorized operation unavailable", true),
          "cli-error",
        );
      const detail = run.stderr.trim() || run.stdout.trim() || "(no diagnostic output)";
      return record(textResult(capAnswer(`exocortex-cli exited ${run.exitCode}\n${detail}`), true), "cli-error");
    }
    return record(textResult(capAnswer(run.stdout)), "ok");
  }

  /**
   * Dispatch a `tools/call`.
   *
   * A bad tool name or a failing CLI run is reported as an MCP tool error
   * (`isError: true`) — never as a JSON-RPC protocol error and never as a
   * thrown exception, so the server survives every tool failure.
   */
  private async callTool(
    params: Record<string, unknown>,
  ): Promise<McpToolResult> {
    const name = params.name;
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    let argv: string[];
    if (name === "create_asset") {
      const missing = missingStringFields(args, ["vault", "class", "label"]);
      if (missing.length > 0) {
        return textResult(
          `create_asset: missing required argument(s): ${missing.join(", ")}`,
          true,
        );
      }
      const badShape = invalidCreateAssetShape(args);
      if (badShape !== null) {
        return textResult(`create_asset: ${badShape}`, true);
      }
      argv = buildCreateAssetArgs(args as unknown as CreateAssetInput);
    } else if (name === "create_effort") {
      const missing = missingStringFields(args, ["vault", "command", "target"]);
      if (missing.length > 0) {
        return textResult(
          `create_effort: missing required argument(s): ${missing.join(", ")}`,
          true,
        );
      }
      argv = buildCreateEffortArgs(args as unknown as CreateEffortInput);
    } else {
      return textResult(`Unknown tool: ${String(name)}`, true);
    }

    const run = await this.deps.runCli(argv);

    if (run.exitCode !== 0) {
      const detail =
        run.stderr.trim() || run.stdout.trim() || "(no diagnostic output)";
      return textResult(
        `exocortex-cli exited ${run.exitCode}\n${detail}`,
        true,
      );
    }

    const parsed = parseLastJsonLine(run.stdout);
    return textResult(
      parsed === undefined ? run.stdout.trim() : JSON.stringify(parsed),
    );
  }
}
