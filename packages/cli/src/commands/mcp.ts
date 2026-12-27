import { Command } from "commander";
import { createInterface } from "readline";
import {
  McpServer,
  JSON_RPC_PARSE_ERROR,
  JSON_RPC_INTERNAL_ERROR,
  type JsonRpcMessage,
  type JsonRpcResponse,
} from "../mcp/McpServer.js";
import { createGroupKillingCliRunner, createSelfCliRunner, killRunningCalls, killRunningGroups, type CliRunner } from "../mcp/cliRunner.js";
import { createMcpHttpHandler, listenOnSocket } from "../mcp/httpTransport.js";
import { createOAuthRouter, OAuthServer, parsePublicUrl } from "../mcp/oauth/authServer.js";
import { acquireServerLock, AuthStore, ensureStateDir } from "../mcp/oauth/authState.js";
import { sandboxPathProblem, readProfilesConfig, prepareCopies, ProfilesConfigError } from "../mcp/profiles/profileConfig.js";
import { sourceAudiences } from "../mcp/profiles/profileCopy.js";
import { GENERATION_SECRET_HEADER, ProfilePool } from "../mcp/profiles/profilePool.js";
import { sandboxLauncher, type ProfileLauncher, type SandboxGuard } from "../mcp/profiles/profileSandbox.js";
import { readRealmConfig, type ReadRealmConfig } from "../mcp/authz/config.js";
import { AuthorizedReadRealm, authorizedRunnerFactory, generationName, validateControlPlane } from "../mcp/authz/readRealm.js";
import { resolveStoreRoot } from "../services/store/cliStore.js";
import { timingSafeEqual } from "crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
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
  profiles?: string;
  authzRead?: string;
  profileProcess?: boolean;
  profileName?: string;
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
  /** The profiles file (req d8949e7d); absent — no profile processes. */
  profiles?: string;
  authzRead?: string;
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
  if (options.profiles !== undefined && options.profiles.trim() === "") {
    throw new Error("--profiles requires a path to the profiles file (req d8949e7d)");
  }
  if (options.authzRead !== undefined && (!options.profiles || !options.authzRead.trim())) throw new Error("--authz-read requires --profiles and a control file");
  return {
    socket: resolve(options.socket),
    vault,
    timeoutMs: seconds * 1000,
    publicUrl,
    authState: resolve(options.authState),
    ...(options.profiles === undefined ? {} : { profiles: resolve(options.profiles) }),
    ...(options.authzRead === undefined ? {} : { authzRead: resolve(options.authzRead) }),
  };
}

/** Settings of the profile-process mode after validation (req d8949e7d). */
export interface ProfileProcessSettings {
  socket: string;
  vault: string;
  timeoutMs: number;
  profileName: string;
}

/** Parse the options of `mcp --profile-process`; throws with a readable message. */
export function profileProcessSettings(options: McpCommandOptions): ProfileProcessSettings {
  if (options.socket === undefined || options.socket.trim() === "") throw new Error("--profile-process requires --socket <path>");
  if (options.vault === undefined || options.vault.trim() === "") throw new Error("--profile-process requires --vault <path>");
  const vault = resolve(options.vault);
  if (!existsSync(vault) || !statSync(vault).isDirectory()) throw new Error(`--vault ${vault} is not a directory`);
  const budget = options.callTimeout === undefined ? DEFAULT_CALL_TIMEOUT_SECONDS : Number(options.callTimeout);
  if (!(Number.isInteger(budget) && budget >= 1 && budget <= 3600)) {
    throw new Error("--call-timeout must be an integer number of seconds from 1 to 3600");
  }
  return { socket: resolve(options.socket), vault, timeoutMs: budget * 1000, profileName: options.profileName ?? "" };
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

/** The first line of a stream, or `null` when it ends first. */
function firstLine(stream: NodeJS.ReadableStream): Promise<string | null> {
  return new Promise((resolvePromise) => {
    let buffer = "";
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      const at = buffer.indexOf("\n");
      if (at !== -1) {
        cleanup();
        resolvePromise(buffer.slice(0, at));
      }
    };
    const onEnd = (): void => {
      cleanup();
      resolvePromise(null);
    };
    const cleanup = (): void => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("close", onEnd);
      stream.removeListener("error", onEnd);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("close", onEnd);
    stream.on("error", onEnd);
  });
}

/**
 * The process of one profile generation (req d8949e7d), started by the HTTP
 * server under `sandbox-exec`: read the generation's secret from the first
 * line of stdin, refuse a copy with symbolic links, serve the read tools of
 * req 91151e0c over HTTP on an owner-only unix socket with no OAuth (the router
 * checked the token) to requests that carry the secret — any other answers 401 —,
 * write a journal line per call naming the profile, print `ready` on stdout once
 * listening, and exit when stdin — the server's pipe — closes, or on
 * SIGTERM/SIGINT/SIGHUP.
 */
/** The runner of a profile process (req d8949e7d): its calls stay in its process group, so the server kills them with it. */
export function profileProcessRunner(entryPath: string, timeoutMs: number): (running: Set<number>) => CliRunner {
  return (running) => createGroupKillingCliRunner(entryPath, { timeoutMs, running, inProcessGroup: true });
}

export async function startProfileProcess(
  settings: ProfileProcessSettings,
  deps: {
    version: string;
    makeRunner: (running: Set<number>) => CliRunner;
    proc: HttpModeProcess & { stdout: { write(text: string): unknown } };
    stdin: NodeJS.ReadableStream;
  },
): Promise<Server> {
  // The pipe may close while the process still starts (even right after the secret): watch it before reading, stop once the socket is up.
  let pipeClosed = false;
  let stopOnClose: () => void = () => {
    pipeClosed = true;
  };
  const onPipeClosed = (): void => stopOnClose();
  deps.stdin.on("end", onPipeClosed);
  deps.stdin.on("close", onPipeClosed);
  deps.stdin.on("error", onPipeClosed);
  const secret = await firstLine(deps.stdin);
  if (secret === null || !/^[0-9a-f]{64}$/.test(secret)) {
    throw new Error("a profile process reads its generation secret from the first line of stdin, and got none");
  }
  deps.stdin.resume();
  const copyLinks = findSymlinks(settings.vault);
  if (copyLinks.length !== 0) {
    throw new Error(`the copy holds symbolic links (${copyLinks.join(", ")}); a profile process serves only a copy without them`);
  }
  deps.proc.umask(0o077); // the graph cache the CLI writes into the copy is owner-only
  const running = new Set<number>();
  const server = new McpServer({
    runCli: deps.makeRunner(running),
    version: deps.version,
    readOnly: {
      vault: settings.vault,
      log: (entry) => deps.proc.stderr.write(JSON.stringify({ ts: new Date().toISOString(), profile: settings.profileName, ...entry }) + "\n"),
    },
  });
  const tools = createMcpHttpHandler(server);
  const expected = Buffer.from(secret);
  // The socket is owner-only, and the sandbox keeps other profile processes from connecting; the secret is the second layer.
  const listening = await listenOnSocket(async (req, res) => {
    const got = req.headers[GENERATION_SECRET_HEADER];
    const given = typeof got === "string" ? Buffer.from(got) : null;
    if (given === null || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      req.resume();
      const text = JSON.stringify({ error: "invalid_secret" });
      res.writeHead(401, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)) });
      res.end(text);
      return;
    }
    await tools(req, res);
  }, settings.socket);
  let stopped = false;
  const shutdown = (): void => {
    if (stopped) return;
    stopped = true;
    killRunningCalls(running); // no run of the copy outlives its process
    listening.close(); // removes the socket
    deps.proc.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) deps.proc.once(signal, shutdown);
  deps.proc.once("exit", () => {
    killRunningCalls(running); // any other way out, too
  });
  stopOnClose = shutdown;
  if (pipeClosed) {
    shutdown();
    return listening;
  }
  deps.proc.stdout.write("ready\n");
  return listening;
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
  settings: { socket: string; vault: string; publicUrl: string; authState: string; profiles?: string; authzRead?: string },
  deps: {
    version: string;
    makeRunner: (running: Set<number>) => CliRunner;
    proc: HttpModeProcess;
    now?: () => number;
    /** Makes the launcher of the profile processes from the paths they must not reach; required with `settings.profiles` (the sandbox launcher in production). */
    makeProfileLauncher?: (guard: SandboxGuard) => ProfileLauncher;
    /** Environment the server's store is resolved from (`process.env` by default). */
    env?: NodeJS.ProcessEnv;
    makeAuthorizedRunner?: (guard: SandboxGuard, running: Set<number>) => (generation: string) => CliRunner;
  },
): Promise<Server> {
  const links = findSymlinks(settings.vault);
  if (links.length > 0) {
    throw new Error(`the vault holds symbolic links (${links.join(", ")}); the read-only HTTP mode serves only a vault without them`);
  }
  deps.proc.umask(0o077);
  const store = new AuthStore(ensureStateDir(settings.authState), deps.now);
  // A broken access policy (req bea88451) stops the start: the server never runs on a policy it cannot read.
  const policy = store.policy();
  // A broken profiles file, a source outside the server's store or an unusable copies directory stops the start too (req d8949e7d).
  const running = new Set<number>();
  let authorized: AuthorizedReadRealm | undefined;
  if (settings.authzRead && !settings.profiles) throw new Error("--authz-read requires --profiles");
  let profiles: { pool: ProfilePool; served: string[]; ignored: string[] } | null = null;
  if (settings.profiles !== undefined) {
    if (deps.makeProfileLauncher === undefined) throw new ProfilesConfigError("no profile launcher");
    const env = deps.env ?? process.env;
    const config = readProfilesConfig(settings.profiles);
    const vaultReal = realpathSync.native(settings.vault);
    const authReal = realpathSync.native(store.dir);
    const profilesReal = realpathSync.native(settings.profiles);
    const storeRoot = resolveStoreRoot(undefined, env);
    const storeReal = existsSync(storeRoot) ? realpathSync.native(storeRoot) : resolve(storeRoot);
    // They are written into the profile of every process: a spelling the sandbox cannot name stops the start, not a build.
    for (const [what, path] of [["--vault", vaultReal], ["--auth-state", authReal], ["the profiles file", profilesReal], ["the store", storeReal]] as const) {
      const problem = sandboxPathProblem(path, what);
      if (problem !== null) throw new Error(`the profile processes cannot start: ${problem}`);
    }
    const prepared = prepareCopies(config, [
      ["--vault", vaultReal],
      ["--auth-state", authReal],
      ["the profiles file", profilesReal],
      ["the store", storeReal],
    ]);
    await sourceAudiences(prepared.sources, env);
    const denied = [prepared.copies, ...prepared.sources.values(), authReal, vaultReal, profilesReal];
    if (existsSync(storeRoot)) denied.push(storeReal);
    let initial: ReadRealmConfig | undefined;
    if (settings.authzRead !== undefined) {
      const configPath = realpathSync.native(settings.authzRead);
      if (configPath !== settings.authzRead)
        throw new Error("authorized control path must be canonical");
      initial = readRealmConfig(configPath);
      validateControlPlane(configPath, initial, [
        prepared.copies,
        ...prepared.sources.values(),
        vaultReal,
        storeReal,
      ]);
      const profile = config.profiles.get(initial.realm);
      const source = prepared.sources.get(initial.realm);
      if (
        !policy.explicit ||
        !Object.prototype.hasOwnProperty.call(policy.profiles, initial.realm) ||
        policy.legacy?.profile === initial.realm ||
        !profile ||
        !source ||
        config.profiles.has(generationName(initial.realm)) ||
        !deps.makeAuthorizedRunner
      ) {
        throw new Error("authorized realm unavailable");
      }
      denied.push(configPath, initial.policyDir, initial.sourceManifest);
      const guard = {
        denied: [...new Set(denied)],
        home: realpathSync.native(
          env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir(),
        ),
      };
      authorized = new AuthorizedReadRealm({
        configPath,
        initial,
        source,
        exoProfile: profile.exoProfile,
        copies: prepared.copies,
        version: deps.version,
        makeRunner: deps.makeAuthorizedRunner(guard, running),
      });
    }
    const launcher = deps.makeProfileLauncher({ denied: [...new Set(denied)], home: realpathSync.native(env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir()) });
    const log = (line: string): void => void deps.proc.stderr.write(line + "\n");
    const pool = new ProfilePool({ config, copies: prepared.copies, sources: prepared.sources, launcher, log, now: deps.now });
    const names = Object.keys(policy.profiles);
    const legacy = policy.legacy?.profile ?? null;
    const served = pool.profiles().filter((name) => names.includes(name) && name !== legacy && name !== initial?.realm);
    const ignored = pool.profiles().filter((name) => !served.includes(name) && name !== initial?.realm);
    profiles = { pool, served, ignored };
  }
  const releaseLock = await acquireServerLock(store.dir);
  if (profiles !== null) {
    try {
      // Only the holder of the lock removes what an earlier run left in the copies directory.
      await profiles.pool.sweep();
    } catch (error) {
      releaseLock();
      throw error;
    }
  }
  const oauth = new OAuthServer({ publicUrl: settings.publicUrl, store, now: deps.now });
  const server = new McpServer({
    runCli: deps.makeRunner(running),
    version: deps.version,
    readOnly: {
      vault: settings.vault,
      log: (entry) => deps.proc.stderr.write(JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n"),
    },
  });
  const pool = profiles?.pool;
  const served = new Set(profiles?.served ?? []);
  const profileHandler = (name: string) => (served.has(name) ? pool?.handler(name) : undefined);
  const listening = await listenOnSocket(createOAuthRouter(createMcpHttpHandler(server), oauth, profileHandler, authorized), settings.socket).catch((error: unknown) => {
    releaseLock();
    throw error;
  });
  const shutdown = (): void => {
    killRunningGroups(running);
    // Every profile process is stopped before the lock goes; their copies go with the next start's sweep if the removal does not finish.
    void pool?.close();
    releaseLock();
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
  // The exit cannot wait: every profile process is killed synchronously, whatever it ignores.
  if (pool !== undefined) deps.proc.once("exit", () => pool.killAll());
  deps.proc.stderr.write(`exocortex mcp: read-only HTTP on ${settings.socket}, vault ${settings.vault}, resource ${oauth.resource}\n`);
  if (policy.explicit && policy.legacy !== null) {
    deps.proc.stderr.write(
      `exocortex mcp: access policy: owners ${Object.keys(policy.owners).join(", ")}; profiles ${Object.keys(policy.profiles).join(", ")}; ` +
        `this vault serves the legacy profile ${policy.legacy.profile} (also at ${oauth.issuer}/p/${policy.legacy.profile}/mcp); ` +
        (served.size > 0 ? `profiles served by their own processes: ${[...served].join(", ")}; ` : "") +
        `other profiles answer 503 profile_not_served\n`,
    );
  }
  if (profiles !== null && profiles.ignored.length > 0) {
    deps.proc.stderr.write(`exocortex mcp: the profiles file names ${profiles.ignored.join(", ")}, which the access policy does not serve by a process; they are ignored\n`);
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
    .option("--profiles <file>", "Profiles file of the HTTP mode: profiles of the access policy served each by a process of its own under sandbox-exec (macOS) from a copy of a vault of the server's store (req d8949e7d)")
    .option("--authz-read <file>", "Opt-in A1 graph-authorized read realm (requires --profiles; never falls back to legacy)")
    .option("--profile-process", "Internal: the process of one profile generation, started by the HTTP mode under sandbox-exec (req d8949e7d)")
    .option("--profile-name <name>", "Internal: the profile a --profile-process serves (journal lines name it)")
    .option(
      "--call-timeout <seconds>",
      `Time budget of one tool call in the HTTP mode; on expiry the process group is killed (default ${DEFAULT_CALL_TIMEOUT_SECONDS})`,
    )
    .action(async (options: McpCommandOptions) => {
      const entryPath = options.entry ?? process.argv[1];
      if (options.authzRead !== undefined && (!options.http || options.profileProcess)) {
        process.stderr.write("--authz-read requires --http\n");
        process.exit(2);
        return;
      }
      if (options.profileProcess) {
        try {
          const settings = profileProcessSettings(options);
          await startProfileProcess(settings, {
            version: version ?? "unknown",
            makeRunner: profileProcessRunner(entryPath, settings.timeoutMs),
            proc: process,
            stdin: process.stdin,
          });
        } catch (error) {
          process.stderr.write(`exocortex mcp: ${error instanceof Error ? error.message : String(error)}\n`);
          process.exit(2);
        }
        return;
      }
      if (options.http) {
        try {
          const settings = httpModeSettings(options);
          await startHttpMode(settings, {
            version: version ?? "unknown",
            makeRunner: (running) => createGroupKillingCliRunner(entryPath, { timeoutMs: settings.timeoutMs, running }),
            proc: process,
            makeProfileLauncher: (guard) => sandboxLauncher(entryPath, settings.timeoutMs / 1000, guard),
            makeAuthorizedRunner: (guard, running) => authorizedRunnerFactory(entryPath, settings.timeoutMs, guard.denied, guard.home, running),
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
