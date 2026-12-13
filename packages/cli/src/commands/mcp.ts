import { Command } from "commander";
import { createInterface } from "readline";
import {
  McpServer,
  JSON_RPC_PARSE_ERROR,
  JSON_RPC_INTERNAL_ERROR,
  type JsonRpcMessage,
  type JsonRpcResponse,
} from "../mcp/McpServer.js";
import { createGroupKillingCliRunner, createSelfCliRunner } from "../mcp/cliRunner.js";
import { createMcpHttpHandler, listenOnSocket } from "../mcp/httpTransport.js";
import { existsSync, statSync } from "fs";
import { resolve } from "path";

interface McpCommandOptions {
  entry?: string;
  http?: boolean;
  socket?: string;
  vault?: string;
  callTimeout?: string;
}

/** Default time budget of one read tool call, in seconds (the connector allows 240). */
export const DEFAULT_CALL_TIMEOUT_SECONDS = 200;

/**
 * Parse the options of the HTTP mode; throws with a readable message on a
 * missing socket or vault, or a malformed timeout.
 */
export function httpModeSettings(options: McpCommandOptions): { socket: string; vault: string; timeoutMs: number } {
  if (options.socket === undefined || options.socket.trim() === "") {
    throw new Error("--http requires --socket <path>");
  }
  if (options.vault === undefined || options.vault.trim() === "") {
    throw new Error("--http requires --vault <path>: the vault is fixed when the server starts");
  }
  const vault = resolve(options.vault);
  if (!existsSync(vault) || !statSync(vault).isDirectory()) {
    throw new Error(`--vault ${vault} is not a directory`);
  }
  const seconds = options.callTimeout === undefined ? DEFAULT_CALL_TIMEOUT_SECONDS : Number(options.callTimeout);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
    throw new Error("--call-timeout must be an integer number of seconds from 1 to 3600");
  }
  return { socket: resolve(options.socket), vault, timeoutMs: seconds * 1000 };
}

/**
 * Drive an {@link McpServer} over newline-delimited JSON on stdio.
 *
 * Exported for testing: the caller supplies the streams, so the loop can be
 * exercised without spawning a process.
 */
export async function runStdioServer(
  server: McpServer,
  input: NodeJS.ReadableStream,
  write: (line: string) => void,
): Promise<void> {
  const rl = createInterface({ input, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      const parseError: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: JSON_RPC_PARSE_ERROR,
          message: "Parse error: invalid JSON",
        },
      };
      write(JSON.stringify(parseError) + "\n");
      continue;
    }

    // The server is long-lived: no single message may terminate it. Any
    // unexpected throw (a hostile payload shape, a runner that rejects) becomes
    // an internal-error response instead of escaping the loop.
    let response: JsonRpcResponse | null;
    try {
      response = await server.handle(message);
    } catch (error) {
      response = {
        jsonrpc: "2.0",
        id:
          typeof message?.id === "string" || typeof message?.id === "number"
            ? message.id
            : null,
        error: {
          code: JSON_RPC_INTERNAL_ERROR,
          message: `Internal error: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }

    if (response !== null) {
      write(JSON.stringify(response) + "\n");
    }
  }
}

/**
 * `exocortex mcp` — MCP (Model Context Protocol) stdio server exposing the
 * Exocortex asset-creation tools (project 38800c80 W6, req 264ccef6).
 *
 * This is a TRANSPORT entry-point, not a domain verb: it adds no new creation
 * semantics. Each tool re-invokes this same CLI with an explicit argument
 * vector (no shell), so every guarantee of the creation path is inherited and
 * no caller-supplied value can be reinterpreted by a shell.
 */
export function mcpCommand(version?: string): Command {
  return new Command("mcp")
    .description(
      "Run an MCP (Model Context Protocol) stdio server exposing create_asset / create_effort tools backed by this CLI; with --http, a read-only HTTP server on a unix socket",
    )
    .option(
      "--entry <path>",
      "Path to the CLI entry script the tools invoke (defaults to this process's script)",
    )
    .option(
      "--http",
      "Serve a READ-ONLY tool set over Streamable HTTP on a unix socket instead of stdio (req 91151e0c)",
    )
    .option("--socket <path>", "Unix socket path of the HTTP mode (created owner-only; a stale socket file is replaced)")
    .option("--vault <path>", "Vault of the HTTP mode, fixed at start (tools do not accept a vault argument)")
    .option(
      "--call-timeout <seconds>",
      `Time budget of one tool call in the HTTP mode; on expiry the process group is killed (default ${DEFAULT_CALL_TIMEOUT_SECONDS})`,
    )
    .action(async (options: McpCommandOptions) => {
      const entryPath = options.entry ?? process.argv[1];
      if (options.http) {
        let settings: ReturnType<typeof httpModeSettings>;
        try {
          settings = httpModeSettings(options);
        } catch (error) {
          process.stderr.write(`exocortex mcp: ${error instanceof Error ? error.message : String(error)}\n`);
          process.exit(2);
        }
        const server = new McpServer({
          runCli: createGroupKillingCliRunner(entryPath, { timeoutMs: settings.timeoutMs }),
          version: version ?? "unknown",
          readOnly: {
            vault: settings.vault,
            log: (entry) => process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n"),
          },
        });
        await listenOnSocket(createMcpHttpHandler(server), settings.socket);
        process.stderr.write(`exocortex mcp: read-only HTTP on ${settings.socket}, vault ${settings.vault}\n`);
        return;
      }
      const server = new McpServer({
        runCli: createSelfCliRunner(entryPath),
        version: version ?? "unknown",
      });
      await runStdioServer(server, process.stdin, (line) =>
        process.stdout.write(line),
      );
    });
}
