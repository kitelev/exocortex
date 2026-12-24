import { Command } from "commander";
import { createInterface } from "readline";
import {
  McpServer,
  JSON_RPC_PARSE_ERROR,
  JSON_RPC_INTERNAL_ERROR,
  type JsonRpcMessage,
  type JsonRpcResponse,
} from "../mcp/McpServer.js";
import { createGroupKillingCliRunner, createSelfCliRunner, killRunningGroups, type CliRunner } from "../mcp/cliRunner.js";
import { createMcpHttpHandler, listenOnSocket } from "../mcp/httpTransport.js";
import { createOAuthRouter, OAuthServer, parsePublicUrl } from "../mcp/oauth/authServer.js";
import { acquireServerLock, AuthStore, ensureStateDir } from "../mcp/oauth/authState.js";
import { existsSync, readdirSync, statSync } from "fs";
import { join, resolve } from "path";
import type { Server } from "http";

interface McpCommandOptions {
  entry?: string;
  http?: boolean;
  socket?: string;
  vault?: string;
  callTimeout?: string;
  publicUrl?: string;
  authState?: string;
}

/** Default time budget of one read tool call, in seconds (the connector allows 240). */
export const DEFAULT_CALL_TIMEOUT_SECONDS = 200;

/** Settings of the HTTP mode after validation. */
export interface HttpModeSettings {
  socket: string;
  vault: string;
  timeoutMs: number;
  publicUrl: string;
  authState: string;
}

/**
 * Parse the options of the HTTP mode; throws with a readable message on a
 * missing socket, vault, public URL or auth state, or a malformed timeout.
 */
export function httpModeSettings(options: McpCommandOptions): HttpModeSettings {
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
  if (options.publicUrl === undefined || options.publicUrl.trim() === "") {
    throw new Error("--http requires --public-url <url>: the address clients reach the server at (req 4153eb29)");
  }
  const publicUrl = parsePublicUrl(options.publicUrl);
  if (options.authState === undefined || options.authState.trim() === "") {
    throw new Error("--http requires --auth-state <dir>: the owner-only directory of the OAuth state (req 4153eb29)");
  }
  return { socket: resolve(options.socket), vault, timeoutMs: seconds * 1000, publicUrl, authState: resolve(options.authState) };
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
 * Relative paths of symbolic links under `vault` (up to `limit`). The HTTP mode
 * refuses such a vault: the CLI follows links when it lists files, so a link
 * would let `asset_card` by uid and SPARQL read files outside the vault.
 */
export function findSymlinks(vault: string, limit = 5): string[] {
  const found: string[] = [];
  const pending = [""];
  while (pending.length > 0 && found.length < limit) {
    const relative = pending.pop() as string;
    for (const entry of readdirSync(join(vault, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        found.push(child);
        if (found.length >= limit) break;
      } else if (entry.isDirectory()) {
        pending.push(child);
      }
    }
  }
  return found;
}

/** What {@link startHttpMode} needs from the process (a fake in tests). */
export interface HttpModeProcess {
  once(event: "SIGTERM" | "SIGINT" | "SIGHUP" | "exit", listener: () => void): unknown;
  exit(code: number): void;
  umask(mask: number): number;
  stderr: { write(text: string): unknown };
}

/**
 * Start the read-only HTTP mode (req 91151e0c): refuse a vault with symbolic
 * links, narrow the umask so the graph cache the CLI writes is owner-only,
 * open the OAuth state (req 4153eb29: the MCP endpoint — `/mcp`, or `/` under a
 * public URL with a path — answers only requests with a valid access token, the
 * OAuth endpoints share the socket, any other path is 404), listen on the socket, and on SIGTERM/SIGINT/SIGHUP kill every running
 * process group, close the server (which removes the socket) and exit; on any
 * other exit the running groups are killed too. The symbolic-link check runs at
 * start only: links added later (only a local user can add them; the pull job
 * writes files) are not seen.
 */
export async function startHttpMode(
  settings: { socket: string; vault: string; publicUrl: string; authState: string },
  deps: { version: string; makeRunner: (running: Set<number>) => CliRunner; proc: HttpModeProcess; now?: () => number },
): Promise<Server> {
  const links = findSymlinks(settings.vault);
  if (links.length > 0) {
    throw new Error(`the vault holds symbolic links (${links.join(", ")}); the read-only HTTP mode serves only a vault without them`);
  }
  deps.proc.umask(0o077);
  const store = new AuthStore(ensureStateDir(settings.authState), deps.now);
  // A broken access policy (req bea88451) stops the start: the server never runs on a policy it cannot read.
  const policy = store.policy();
  const releaseLock = await acquireServerLock(store.dir);
  const oauth = new OAuthServer({ publicUrl: settings.publicUrl, store, now: deps.now });
  const running = new Set<number>();
  const server = new McpServer({
    runCli: deps.makeRunner(running),
    version: deps.version,
    readOnly: {
      vault: settings.vault,
      log: (entry) => deps.proc.stderr.write(JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n"),
    },
  });
  const listening = await listenOnSocket(createOAuthRouter(createMcpHttpHandler(server), oauth), settings.socket).catch((error: unknown) => {
    releaseLock();
    throw error;
  });
  const shutdown = (): void => {
    releaseLock();
    killRunningGroups(running);
    // Closing a unix-socket server removes the socket file at once (libuv unlinks it on close).
    listening.close();
    deps.proc.exit(0);
  };
  deps.proc.once("SIGTERM", shutdown);
  deps.proc.once("SIGINT", shutdown);
  deps.proc.once("SIGHUP", shutdown);
  // `exit` fires on every way out a handler can see, an uncaught exception
  // included: no run outlives the server (only SIGKILL cannot be caught).
  // The lock is not released here: the system closes its socket when the process dies, and the next start takes it over.
  deps.proc.once("exit", () => killRunningGroups(running));
  deps.proc.stderr.write(`exocortex mcp: read-only HTTP on ${settings.socket}, vault ${settings.vault}, resource ${oauth.resource}\n`);
  if (policy.explicit && policy.legacy !== null) {
    deps.proc.stderr.write(
      `exocortex mcp: access policy: owners ${Object.keys(policy.owners).join(", ")}; profiles ${Object.keys(policy.profiles).join(", ")}; ` +
        `this vault serves the legacy profile ${policy.legacy.profile} (also at ${oauth.issuer}/p/${policy.legacy.profile}/mcp); other profiles answer 503 profile_not_served\n`,
    );
  }
  if (store.listPasskeys().length === 0) {
    deps.proc.stderr.write(
      "exocortex mcp: no passkey is enrolled — TOTP alone can be locked by failed codes; add one with exocortex mcp-auth passkey-link\n",
    );
  }
  return listening;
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
    .option("--public-url <url>", "Public base URL of the HTTP mode: an https origin (the protected resource is <url>/mcp), or an origin with a path behind a proxy that removes it (the resource is <url> itself) (req 4153eb29)")
    .option("--auth-state <dir>", "Owner-only directory (0700) of the OAuth state of the HTTP mode; see `exocortex mcp-auth`")
    .option(
      "--call-timeout <seconds>",
      `Time budget of one tool call in the HTTP mode; on expiry the process group is killed (default ${DEFAULT_CALL_TIMEOUT_SECONDS})`,
    )
    .action(async (options: McpCommandOptions) => {
      const entryPath = options.entry ?? process.argv[1];
      if (options.http) {
        try {
          const settings = httpModeSettings(options);
          await startHttpMode(settings, {
            version: version ?? "unknown",
            makeRunner: (running) => createGroupKillingCliRunner(entryPath, { timeoutMs: settings.timeoutMs, running }),
            proc: process,
          });
        } catch (error) {
          process.stderr.write(`exocortex mcp: ${error instanceof Error ? error.message : String(error)}\n`);
          process.exit(2);
        }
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
