import { execFile, spawn } from "child_process";

/**
 * Result of one wrapped `exocortex-cli` invocation.
 *
 * The runner NEVER rejects: a non-zero exit is data (`exitCode`), not an
 * exception, so a failing CLI call becomes an MCP tool error rather than a
 * crash of the long-lived stdio server (req 264ccef6, design point 6).
 */
export interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Executes the CLI with an explicit argument VECTOR.
 *
 * The vector is the whole point of the MCP server: because the arguments are
 * passed as an array to `execFile` (which does NOT spawn a shell), no value can
 * be reinterpreted — `$`, backticks, `()`, quotes, globs and newlines all reach
 * the CLI byte-identically. This is the transport defect class the MCP surface
 * exists to remove.
 */
export type CliRunner = (args: readonly string[], options?: CliRunOptions) => Promise<CliRunResult>;

/** Per-run options; only the read-only HTTP runner honours them. */
export interface CliRunOptions {
  /** Aborting kills the run's process group (the HTTP client went away). */
  signal?: AbortSignal;
}

/**
 * 32 MiB — a `create` body or an `apply --json` envelope is orders of magnitude
 * smaller, but a generous ceiling keeps a large body from truncating silently.
 */
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/**
 * Build a {@link CliRunner} that re-invokes THIS CLI as a child process.
 *
 * Running the real CLI (rather than re-implementing creation in-process) is what
 * makes the MCP tools inherit every guarantee the creation path already has —
 * co-location by `exo__Asset_isDefinedBy`, dangling-wikilink VALUE rejection,
 * unknown-property-NAME rejection (req 40a9a81b) and SHACL-lite conformance
 * (req dd9ab956) — with zero changes to `create.ts` / `apply.ts`.
 *
 * @param entryPath Path to the CLI entry script (normally `process.argv[1]`).
 */
export function createSelfCliRunner(entryPath: string): CliRunner {
  return (args) =>
    new Promise<CliRunResult>((resolvePromise) => {
      execFile(
        process.execPath,
        [entryPath, ...args],
        { maxBuffer: MAX_BUFFER_BYTES },
        (error, stdout, stderr) => {
          let exitCode = 0;
          if (error) {
            const raw = (error as { code?: unknown }).code;
            // `code` is the child's exit status for a normal non-zero exit; a
            // spawn failure (ENOENT, killed by signal) surfaces as a string or
            // undefined — normalise those to 1 so callers only branch on 0/non-0.
            exitCode = typeof raw === "number" ? raw : 1;
          }
          resolvePromise({ stdout, stderr, exitCode });
        },
      );
    });
}

/** Exit code a run reports when it was killed for exceeding its time budget. */
export const TIMED_OUT_EXIT_CODE = 124;

/** Environment variable that would enable SPARQL SERVICE in the child (never inherited). */
export const SPARQL_SERVICE_ENV = "EXOCORTEX_SPARQL_SERVICE";

export interface GroupKillingRunnerOptions {
  /** Time budget of one run; on expiry its process group is killed (the call alone with {@link inProcessGroup}). */
  timeoutMs: number;
  /** Output ceiling per stream; beyond it the run is killed as on a timeout and fails. */
  maxBufferBytes?: number;
  /** Environment of the server; the child gets a copy without {@link SPARQL_SERVICE_ENV}. */
  env?: NodeJS.ProcessEnv;
  /**
   * Process-group ids of the runs in flight. The server kills every group in it
   * when it shuts down ({@link killRunningGroups}), so no run outlives it.
   */
  running?: Set<number>;
  /**
   * Run each call in the caller's process group instead of a group of its own (a profile process, req d8949e7d):
   * the server kills the profile process and its calls together; a timeout kills the call by its pid.
   */
  inProcessGroup?: boolean;
  /** Trusted internal executable prefix for an isolated read projection. */
  launch?: { executable: string; prefix: string[]; cwd: string };
}

/** Exit code a run reports when it was killed because its client went away or the server stopped. */
export const ABORTED_EXIT_CODE = 130;

/** Kill every process in `running` by its pid: the calls of a profile process, which run in its group. */
export function killRunningCalls(running: Set<number>): void {
  for (const pid of running) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Kill every process group in `running` (the server is shutting down). */
export function killRunningGroups(running: Set<number>): void {
  for (const pgid of running) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/**
 * Build a {@link CliRunner} for the read-only HTTP mode (req 91151e0c).
 *
 * Like {@link createSelfCliRunner} it passes an argument vector with no shell,
 * but the child runs in its OWN process group: on timeout (or an oversized
 * output) the server kills the whole group, so no grandchild outlives the call.
 * The child never inherits the switch that would enable SPARQL SERVICE.
 */
export function createGroupKillingCliRunner(entryPath: string, options: GroupKillingRunnerOptions): CliRunner {
  const maxBuffer = options.maxBufferBytes ?? MAX_BUFFER_BYTES;
  return (args, runOptions) =>
    new Promise<CliRunResult>((resolvePromise) => {
      if (runOptions?.signal?.aborted) {
        resolvePromise({ stdout: "", stderr: "the call was cancelled before it started", exitCode: ABORTED_EXIT_CODE });
        return;
      }
      const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
      delete env[SPARQL_SERVICE_ENV];

      const child = spawn(
        options.launch?.executable ?? process.execPath,
        [...(options.launch?.prefix ?? []), entryPath, ...args],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env,
          ...(options.launch === undefined ? {} : { cwd: options.launch.cwd }),
          ...(options.inProcessGroup === true ? { detached: false } : {}),
        },
      );

      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let failure: { exitCode: number; message: string } | null = null;
      let settled = false;
      // In a profile process's group a call is killed by its pid, not as a group it does not lead.
      const killed = options.inProcessGroup === true ? "the call was killed" : "the process group was killed";

      const killGroup = (): void => {
        if (child.pid === undefined) return;
        try {
          if (options.inProcessGroup === true) {
            // A process the call started may hold its stdio: the answer does not wait for it (the group kill of the
            // profile process ends it) — whether the call still runs or has already exited.
            child.stdout?.destroy();
            child.stderr?.destroy();
            // A call that has exited is not signalled: its pid may be another process's by now.
            if (child.exitCode === null && child.signalCode === null) process.kill(child.pid, "SIGKILL");
            return;
          }
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group is already gone.
        }
      };

      if (child.pid !== undefined) options.running?.add(child.pid);
      const onAbort = (): void => {
        failure ??= { exitCode: ABORTED_EXIT_CODE, message: `the client went away; ${killed}` };
        killGroup();
      };
      runOptions?.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        failure = { exitCode: TIMED_OUT_EXIT_CODE, message: `timed out after ${Math.round(options.timeoutMs / 1000)} s; ${killed}` };
        killGroup();
      }, options.timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > maxBuffer) {
          failure ??= { exitCode: 1, message: `output exceeded the buffer limit; ${killed}` };
          killGroup();
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        errBytes += chunk.length;
        if (errBytes <= maxBuffer) err.push(chunk);
      });

      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runOptions?.signal?.removeEventListener("abort", onAbort);
        if (child.pid !== undefined) options.running?.delete(child.pid);
        const stderr = Buffer.concat(err).toString("utf8");
        if (failure !== null) {
          resolvePromise({ stdout: "", stderr: failure.message, exitCode: failure.exitCode });
          return;
        }
        resolvePromise({ stdout: Buffer.concat(out).toString("utf8"), stderr, exitCode: typeof code === "number" ? code : 1 });
      };

      child.on("error", (error) => {
        failure ??= { exitCode: 1, message: `failed to start the CLI: ${error.message}` };
        finish(1);
      });
      child.on("close", (code) => finish(code));
    });
}
