/**
 * Profile processes of `exocortex mcp --http` (requirement d8949e7d): the
 * router side. For every served profile it keeps generations — a copy of the
 * profile under `<copies>/<profile>/<generation>/vault` and the process that
 * serves it — and delivers each request of the profile's MCP endpoint to the
 * current generation's process.
 *
 * - Builds are single-flight per profile and run one at a time on the server;
 *   a call waiting for a build holds no call slot (the slots live in the
 *   profile process) and its going away does not stop the build.
 * - A copy's age counts from the start of its build: from M/2 a call starts a
 *   rebuild in the background and is answered by the current copy; at age M or
 *   later no call is answered from it.
 * - Each generation counts its calls in flight; it is removed after N idle
 *   minutes (never while a call runs), and a superseded one once its last call
 *   ends. Removal renames it into `<copies>/.trash/` and then deletes it; at
 *   start everything left by an earlier run is removed.
 */
import { randomBytes } from "crypto";
import { promises as fsp, renameSync, readdirSync, mkdirSync, existsSync, lstatSync } from "fs";
import { request, type IncomingMessage, type ServerResponse } from "http";
import { join } from "path";
import { spawn, type ChildProcess } from "child_process";
import type { McpRequestHandler } from "../oauth/authServer.js";
import { POLICY_NAME } from "../oauth/accessPolicy.js";
import type { ProfilesConfig, ServedProfile } from "./profileConfig.js";
import { ProfileBuildError, cloneFolders, planCopy, type CopyPlan } from "./profileCopy.js";
import { generationLayout, type LaunchSpec, type ProfileLauncher } from "./profileSandbox.js";

/** A failed build is not retried sooner than this; calls in between get 503 at once. */
export const BUILD_RETRY_FLOOR_MS = 60_000;
/** Time a profile process gets to report it is listening. */
export const READY_TIMEOUT_MS = 30_000;
/** Time a stopped profile process gets before it is killed. */
export const STOP_GRACE_MS = 5_000;
/** Planning and copying a generation together: past it the build fails (the copy stops between files). */
export const COPY_TIMEOUT_MS = 15 * 60_000;
/** Default time the warm-up call of a new copy may take (it builds the copy's graph cache). */
export const WARM_UP_TIMEOUT_MS = 15 * 60_000;
/** Default bound of calls waiting for builds across all profiles: the rest of the server's connections stay free. */
export const MAX_WAITING_CALLS = 8;
/** Header carrying the generation's secret from the router to its process. */
export const GENERATION_SECRET_HEADER = "x-exocortex-generation-secret";
/** Longest journal line of a profile process the server relays, and the most it buffers without a newline. */
const MAX_RELAYED_LINE = 8 * 1024;
/** Largest request body delivered to a profile process (the transport's own limit). */
export const MAX_FORWARDED_BODY_BYTES = 256 * 1024;
/** Name of the trash directory inside the copies directory. */
export const TRASH = ".trash";
/**
 * A generation directory or one still being built: `g`, the build time in base 36 (8 to 11 characters) and 6 hex
 * digits; `.b-` before it while building. The only entries a sweep removes.
 */
const GENERATION_ENTRY = /^(?:\.b-)?g[0-9a-z]{8,11}[0-9a-f]{6}$/;

/**
 * Kill a profile process with its whole process group (SIGKILL): the process and the calls it runs. A process the
 * launcher did not make a group leader is killed alone.
 */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** Bound of one step of a removal (the tree of one copy takes seconds). */
const REMOVE_STEP_TIMEOUT_MS = 10 * 60_000;
/** Safety bound of the passes of one removal; a pass that reaches nothing new ends it long before. */
const MAX_REMOVE_PASSES = 1_000;
/** Error output of a removal step kept for the verdict (the rest is counted, never buffered). */
const KEPT_STDERR_BYTES = 64 * 1024;

/**
 * Run a system tool of the removal; its exit code and error output, never a throw. The output is not buffered
 * whole: a tool walking a large tree may complain about every entry, and a buffer limit would kill it half-way.
 */
function runTool(file: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolvePromise) => {
    const kept: Buffer[] = [];
    let keptBytes = 0;
    let totalBytes = 0;
    const child = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"], timeout: REMOVE_STEP_TIMEOUT_MS, killSignal: "SIGKILL" });
    child.stderr?.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (keptBytes < KEPT_STDERR_BYTES) {
        kept.push(chunk.subarray(0, KEPT_STDERR_BYTES - keptBytes));
        keptBytes = Math.min(KEPT_STDERR_BYTES, keptBytes + chunk.length);
      }
    });
    child.once("error", (error) => resolvePromise({ code: 1, stderr: error.message }));
    child.once("close", (code) => resolvePromise({ code: code ?? 1, stderr: `${Buffer.concat(kept).toString()}\u0000${totalBytes}` }));
  });
}

/**
 * Remove a tree a profile process wrote. Its writer chose the names, the depth, the modes, the file flags and the
 * ACLs, and a path the server builds from the root of such a tree can be longer than the system takes. So the
 * system tools walk it — fts, by descriptor and chdir, links never followed — and neither length nor depth stops
 * them: file flags `uchg`/`uappnd` and ACLs off (macOS), u+rwx on, then `rm -rf`. One pass may not be enough: a
 * directory closed to its owner hides the flags and ACLs below it from that pass, and an immutable directory refuses
 * the mode its children need until its flag is off. So passes repeat while the tree is there and each one reaches
 * something the last did not (the error output of `rm` changed). A root that is not a directory — a link above all —
 * is removed alone: no tool is handed a link it could follow. A hard link inside the tree would have its file's flags,
 * ACL and mode changed wherever that file lives; a profile process cannot make one (the sandbox denies `link`, and a
 * copy shares no inode with its source). The removal fails when the tree is still there at the end.
 */
export async function removeTree(path: string): Promise<void> {
  const present = (): boolean => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  };
  const root = ((): ReturnType<typeof lstatSync> | null => {
    try {
      return lstatSync(path);
    } catch {
      return null;
    }
  })();
  if (root === null || root === undefined) return;
  let removed = { code: 0, stderr: "" };
  if (!root.isDirectory()) {
    await fsp.rm(path, { force: true }).catch((error: Error) => {
      removed = { code: 1, stderr: error.message };
    });
  } else {
    let previous: string | null = null;
    for (let pass = 1; pass <= MAX_REMOVE_PASSES; pass++) {
      if (process.platform === "darwin") {
        await runTool("/usr/bin/chflags", ["-R", "-P", "nouchg,nouappnd", path]);
        await runTool("/bin/chmod", ["-R", "-P", "-N", path]);
        await runTool("/bin/chmod", ["-R", "-P", "u+rwx", path]);
      } else {
        await runTool("/bin/chmod", ["-R", "u+rwx", path]);
      }
      removed = await runTool("/bin/rm", ["-rf", "--", path]);
      if (!present()) return;
      if (removed.stderr === previous) break; // this pass reached nothing the last one did not
      previous = removed.stderr;
    }
  }
  if (present()) {
    const why = removed.stderr.split("\u0000")[0]?.trim().split("\n")[0] ?? "";
    throw new Error(`the tree ${path} could not be removed${why === "" ? "" : `: ${why}`}`);
  }
}

/** Headers of a client request a profile process receives; everything else (Authorization above all) stays behind. */
const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "mcp-protocol-version"];
/** Headers of a profile process's answer the client receives. */
const FORWARDED_RESPONSE_HEADERS = ["content-type", "retry-after", "allow"];

interface Generation {
  id: string;
  profile: string;
  dir: string;
  socket: string;
  /** Random secret the process gets on stdin; the router sends it with every request. */
  secret: string;
  /** Start of the build: the age of the copy counts from here. */
  builtAt: number;
  inflight: number;
  retired: boolean;
  disposed: boolean;
  dead: boolean;
  child: ChildProcess;
}

interface ProfileState {
  served: ServedProfile;
  source: string;
  current: Generation | null;
  building: Promise<Generation> | null;
  failedAt: number | null;
  failure: string | null;
  idleTimer: NodeJS.Timeout | null;
}

export interface ProfilePoolOptions {
  config: Pick<ProfilesConfig, "idleMs" | "maxAgeMs" | "profiles">;
  /** Real path of the copies directory (prepared by `prepareCopies`). */
  copies: string;
  /** Real paths of the sources, per profile. */
  sources: Map<string, string>;
  launcher: ProfileLauncher;
  log: (line: string) => void;
  now?: () => number;
  /** Plan of a copy (test seam); `planCopy` by default. */
  plan?: (source: string, exoProfile: string) => Promise<CopyPlan>;
  /** Removal of a tree (test seam); {@link removeTree} by default. */
  remove?: (path: string) => Promise<void>;
  /** The copy itself (test seam); `cloneFolders` by default. */
  clone?: (source: string, folders: string[], dest: string, signal: AbortSignal) => Promise<number>;
  /** Run one warm-up call in a new generation before it serves (default true). */
  warmUp?: boolean;
  /** Bound of the warm-up call ({@link WARM_UP_TIMEOUT_MS} by default). */
  warmUpTimeoutMs?: number;
  /** Bound of calls waiting for builds ({@link MAX_WAITING_CALLS} by default). */
  maxWaitingCalls?: number;
  /** Bound of planning and copying a generation ({@link COPY_TIMEOUT_MS} by default). */
  copyTimeoutMs?: number;
  /** Called when a generation's directory has been deleted (test seam). */
  onRemoved?: (profile: string, generation: string) => void;
}

/** What the pool reports about a profile (diagnostics and tests). */
export interface ProfileSnapshot {
  current: { id: string; ageMs: number; inflight: number } | null;
  building: boolean;
  generations: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)), ...headers });
  res.end(text);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.pause();
        resolvePromise(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolvePromise(Buffer.concat(chunks));
      }
    });
    req.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

export class ProfilePool {
  private readonly states = new Map<string, ProfileState>();
  private readonly generations = new Set<Generation>();
  private readonly now: () => number;
  private readonly plan: (source: string, exoProfile: string) => Promise<CopyPlan>;
  private readonly clone: (source: string, folders: string[], dest: string, signal: AbortSignal) => Promise<number>;
  private readonly remove: (path: string) => Promise<void>;
  private readonly warmUp: boolean;
  private readonly warmUpTimeoutMs: number;
  private readonly maxWaitingCalls: number;
  /** Calls waiting for a build, across all profiles. */
  private waiting = 0;
  /** The build chain: at most one build runs on the server at once. */
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly removals = new Set<Promise<void>>();
  /** Every profile process not yet exited: the server's exit kills them synchronously ({@link killAll}). */
  private readonly children = new Set<ChildProcess>();
  /** Builds in the order they started (diagnostics and tests). */
  readonly buildLog: Array<{ profile: string; generation: string; startedAt: number }> = [];

  constructor(private readonly options: ProfilePoolOptions) {
    this.now = options.now ?? Date.now;
    this.plan = options.plan ?? planCopy;
    this.clone = options.clone ?? cloneFolders;
    this.remove = options.remove ?? removeTree;
    this.warmUp = options.warmUp ?? true;
    this.warmUpTimeoutMs = options.warmUpTimeoutMs ?? WARM_UP_TIMEOUT_MS;
    this.maxWaitingCalls = options.maxWaitingCalls ?? MAX_WAITING_CALLS;
    for (const [name, served] of options.config.profiles) {
      const source = options.sources.get(name);
      if (source === undefined) throw new Error(`no source for profile "${name}"`);
      this.states.set(name, { served, source, current: null, building: null, failedAt: null, failure: null, idleTimer: null });
    }
  }

  /** The names of the served profiles. */
  profiles(): string[] {
    return [...this.states.keys()];
  }

  /**
   * Remove what an earlier run left in the copies directory: in every
   * directory named like a profile, each entry shaped like a generation
   * (`g…`, or `.b-g…` while it was being built) is renamed into the trash at
   * once, then the trash is emptied. Nothing else is touched. Resolves when the
   * trash is empty.
   */
  async sweep(): Promise<void> {
    const trash = join(this.options.copies, TRASH);
    mkdirSync(trash, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(this.options.copies, { withFileTypes: true })) {
      if (!entry.isDirectory() || !POLICY_NAME.test(entry.name)) continue;
      const dir = join(this.options.copies, entry.name);
      for (const generation of readdirSync(dir, { withFileTypes: true })) {
        if (!generation.isDirectory() || !GENERATION_ENTRY.test(generation.name)) continue;
        renameSync(join(dir, generation.name), join(trash, `${entry.name}-${generation.name}-${this.now()}-${randomBytes(3).toString("hex")}`));
      }
    }
    // One entry at a time: a removal runs system tools, and entries that resist it pile up across starts.
    for (const entry of readdirSync(trash)) {
      try {
        await this.remove(join(trash, entry));
      } catch (error) {
        // No profile process reaches the trash any more: an entry it cannot remove is logged, and the start goes on.
        const why = error instanceof Error ? error.message : String(error);
        this.options.log(`exocortex mcp: the trash entry ${entry} could not be removed (${why}); the server starts without it`);
      }
    }
  }

  /** The request handler of `profile`'s MCP endpoint, or `undefined` when it is not served. */
  handler(profile: string): McpRequestHandler | undefined {
    const state = this.states.get(profile);
    if (state === undefined || this.closed) return undefined;
    return (req, res) => this.serve(state, req, res);
  }

  /** A view of a profile's state. */
  snapshot(profile: string): ProfileSnapshot {
    const state = this.states.get(profile);
    if (state === undefined) throw new Error(`profile "${profile}" is not served`);
    const current = state.current;
    return {
      current: current === null ? null : { id: current.id, ageMs: this.now() - current.builtAt, inflight: current.inflight },
      building: state.building !== null,
      generations: [...this.generations].filter((g) => g.profile === profile && !g.disposed).length,
    };
  }

  /** Stop every profile process; their directories are removed (the next start sweeps what is left). */
  async close(): Promise<void> {
    this.closed = true;
    for (const state of this.states.values()) {
      if (state.idleTimer !== null) clearTimeout(state.idleTimer);
      state.idleTimer = null;
      state.current = null;
    }
    // A generation joins the set as soon as its process is launched, so this stops a process that is still starting too.
    for (const generation of this.generations) this.dispose(generation);
    await Promise.all([...this.removals]);
  }

  /**
   * Kill every profile process at once (SIGKILL), synchronously: the server's
   * `exit` cannot wait for {@link close}, and a process that ignores SIGTERM and
   * the end of its stdin must not outlive the server.
   */
  killAll(): void {
    for (const child of this.children) killGroup(child);
  }

  /** Resolves when every removal started so far has finished (tests). */
  async settled(): Promise<void> {
    await Promise.all([...this.removals]);
  }

  // ------------------------------------------------------------ serving

  private async serve(state: ProfileState, req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The MCP endpoint takes POST only (the profile process would answer 405): no other method starts a build.
    if (req.method !== "POST") {
      req.resume();
      sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
      return;
    }
    // The body is read before anything waits, so a slow build never holds a half-read request.
    let body: Buffer | null;
    try {
      body = await readBody(req, MAX_FORWARDED_BODY_BYTES);
    } catch {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: the request body could not be read" } });
      return;
    }
    if (body === null) {
      res.once("finish", () => req.destroy());
      sendJson(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Request body larger than ${MAX_FORWARDED_BODY_BYTES} bytes` } });
      return;
    }
    let gone = false;
    res.once("close", () => {
      if (!res.writableFinished) gone = true;
    });
    let generation: Generation;
    const ready = this.usable(state);
    if (ready !== null) {
      generation = ready;
    } else {
      if (this.waiting >= this.maxWaitingCalls) {
        // Waiting calls hold connections of the server; past the bound the rest stay free for the legacy profile and warm profiles.
        sendJson(res, 503, { error: "profile_busy", error_description: "too many calls wait for profile copies; retry later" }, { "Retry-After": "30" });
        return;
      }
      // The slot is freed when the build ends or the caller goes away, whichever comes first.
      this.waiting++;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        this.waiting--;
      };
      res.once("close", release);
      try {
        generation = await this.generationFor(state);
      } catch {
        if (!gone && !res.headersSent) {
          const headers: Record<string, string> = {};
          if (state.failedAt !== null) {
            headers["Retry-After"] = String(Math.max(1, Math.ceil((BUILD_RETRY_FLOOR_MS - (this.now() - state.failedAt)) / 1000)));
          }
          sendJson(res, 503, { error: "profile_unavailable", error_description: "the copy of this profile could not be built" }, headers);
        }
        return;
      } finally {
        release();
      }
    }
    // A caller that went away while the build ran gets nothing; the build stays.
    if (gone || res.destroyed) return;
    // A call in flight keeps its generation: the idle timer removes only a generation with no call (armIdle), and it is re-armed when the last call ends.
    generation.inflight++;
    try {
      await this.forward(generation, req, res, body);
    } finally {
      generation.inflight--;
      this.afterCall(state, generation);
    }
  }

  /** Whether a failed build forbids a new attempt now (the 60-second floor, for every kind of attempt). */
  private retryForbidden(state: ProfileState): boolean {
    return state.failedAt !== null && this.now() - state.failedAt < BUILD_RETRY_FLOOR_MS;
  }

  /**
   * The generation that answers a call at once — the current one if younger than M
   * (from M/2 it also starts a rebuild in the background) — or `null` when the call must wait.
   */
  private usable(state: ProfileState): Generation | null {
    const current = state.current;
    const { maxAgeMs } = this.options.config;
    if (current === null || current.dead) return null;
    const age = this.now() - current.builtAt;
    if (age >= maxAgeMs) return null;
    if (age >= maxAgeMs / 2 && state.building === null && !this.retryForbidden(state)) {
      this.startBuild(state).catch(() => undefined);
    }
    return current;
  }

  /** The generation a waiting call gets: the one being built, or a new build (none within 60 s of a failure). */
  private generationFor(state: ProfileState): Promise<Generation> {
    const ready = this.usable(state);
    if (ready !== null) return Promise.resolve(ready);
    if (state.building === null && this.retryForbidden(state)) {
      return Promise.reject(new ProfileBuildError(state.failure ?? "the last build failed"));
    }
    return this.startBuild(state);
  }

  /** The single build of a profile: shared by every caller while it runs. */
  private startBuild(state: ProfileState): Promise<Generation> {
    if (state.building !== null) return state.building;
    const run = this.chain.then(() => this.build(state));
    this.chain = run.catch(() => undefined);
    state.building = run.finally(() => {
      state.building = null;
    });
    return state.building;
  }

  private async build(state: ProfileState): Promise<Generation> {
    if (this.closed) throw new ProfileBuildError("the server is stopping");
    const name = state.served.name;
    const builtAt = this.now();
    const id = `g${builtAt.toString(36)}${randomBytes(3).toString("hex")}`;
    this.buildLog.push({ profile: name, generation: id, startedAt: builtAt });
    const profileDir = join(this.options.copies, name);
    const building = join(profileDir, `.b-${id}`);
    const dir = join(profileDir, id);
    let child: ChildProcess | undefined;
    let copying: Promise<unknown> | null = null;
    let made: Generation | null = null;
    try {
      const copyTimeoutMs = this.options.copyTimeoutMs ?? COPY_TIMEOUT_MS;
      const stop = new AbortController();
      const deadline = setTimeout(() => stop.abort(), copyTimeoutMs);
      deadline.unref?.();
      const timedOut = new Promise<never>((_, reject) => {
        stop.signal.addEventListener("abort", () => reject(new ProfileBuildError(`planning and copying took longer than ${copyTimeoutMs} ms`)), { once: true });
      });
      timedOut.catch(() => undefined);
      let files: number;
      try {
        const plan = await Promise.race([this.plan(state.source, state.served.exoProfile), timedOut]);
        this.options.log(`exocortex mcp: profile ${name}: effective set (${plan.effective.length}): ${plan.effective.join(", ")}`);
        await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });
        await fsp.mkdir(building, { mode: 0o700 });
        const cloning = this.clone(state.source, plan.folders, join(building, "vault"), stop.signal);
        copying = cloning.catch(() => undefined);
        files = await Promise.race([cloning, timedOut]);
      } finally {
        clearTimeout(deadline);
        stop.abort();
      }
      await fsp.mkdir(join(building, "home"), { mode: 0o700 });
      await fsp.mkdir(join(building, "tmp"), { mode: 0o700 });
      await fsp.rename(building, dir);
      const spec: LaunchSpec = { profile: name, generation: dir, ...generationLayout(dir) };
      const secret = randomBytes(32).toString("hex");
      if (this.closed) throw new ProfileBuildError("the server is stopping");
      child = this.options.launcher.launch(spec);
      const launched = child;
      this.children.add(launched);
      launched.once("exit", () => {
        this.children.delete(launched);
        killGroup(launched); // what it left in its group: a call still running, the call's own children
      });
      launched.once("error", () => {
        if (launched.pid === undefined) this.children.delete(launched);
      });
      // A failed spawn (EAGAIN, ENOENT…) and a broken pipe are events, not throws: with no listener they would end the server.
      child.on("error", (error) => this.options.log(`exocortex mcp: profile ${name}: the process of generation ${id} failed: ${error.message}`));
      child.stdin?.on("error", () => undefined);
      child.stdout?.on("error", () => undefined);
      child.stderr?.on("error", () => undefined);
      child.stdin?.write(secret + "\n");
      const generation: Generation = {
        id,
        profile: name,
        dir,
        socket: spec.socket,
        secret,
        builtAt,
        inflight: 0,
        retired: false,
        disposed: false,
        dead: false,
        child,
      };
      made = generation;
      this.watch(state, generation);
      this.generations.add(generation);
      await this.ready(generation);
      if (this.warmUp) await this.warm(generation);
      if (this.closed) {
        this.dispose(generation);
        throw new ProfileBuildError("the server is stopping");
      }
      const previous = state.current;
      state.current = generation;
      state.failedAt = null;
      state.failure = null;
      if (previous !== null) this.retire(previous);
      this.armIdle(state);
      this.options.log(`exocortex mcp: profile ${name}: generation ${id} serves (${files} files${this.options.launcher.sandboxed ? ", sandboxed" : ", NOT sandboxed"})`);
      return generation;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.failedAt = this.now();
      state.failure = message;
      this.options.log(`exocortex mcp: profile ${name}: the build failed: ${message}`);
      // A generation already made is disposed once: its process may have died and been disposed before ready.
      if (made !== null) {
        if (!made.disposed) this.dispose(made);
      } else {
        if (child !== undefined) killGroup(child);
        // A copy stopped by its deadline rejects once every worker has ended: the leftovers go after that, not while one still writes.
        const leftovers = copying ?? Promise.resolve();
        const tracked: Promise<void> = leftovers
          .then(() => this.removeDir(name, id, existsSync(dir) ? dir : building))
          .finally(() => this.removals.delete(tracked));
        this.removals.add(tracked);
      }
      throw error instanceof ProfileBuildError ? error : new ProfileBuildError(message);
    }
  }

  /**
   * Relay the child's journal lines — the profile and generation set by the server, not by the
   * child, lines and the unterminated rest bounded — and drop the generation when its process dies.
   */
  private watch(state: ProfileState, generation: Generation): void {
    const child = generation.child;
    let pending = "";
    const relay = (line: string): void => {
      const clipped = line.length > MAX_RELAYED_LINE ? line.slice(0, MAX_RELAYED_LINE) : line;
      let entry: unknown;
      try {
        entry = JSON.parse(clipped);
      } catch {
        entry = undefined;
      }
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        this.options.log(JSON.stringify({ ...(entry as Record<string, unknown>), profile: generation.profile, generation: generation.id }));
      } else {
        this.options.log(`exocortex mcp: profile ${generation.profile} ${generation.id} says: ${clipped}`);
      }
    };
    child.stderr?.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      let at: number;
      while ((at = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        if (line.length > 0) relay(line);
      }
      if (pending.length > MAX_RELAYED_LINE) {
        relay(pending);
        pending = "";
      }
    });
    child.once("exit", (code, signal) => {
      generation.dead = true;
      if (state.current === generation) {
        state.current = null;
        if (state.idleTimer !== null) clearTimeout(state.idleTimer);
        state.idleTimer = null;
      }
      if (!generation.disposed) {
        this.options.log(`exocortex mcp: profile ${generation.profile}: the process of generation ${generation.id} exited (${signal ?? code})`);
        this.dispose(generation);
      }
    });
  }

  /** Resolves when the process prints its ready line; rejects when it exits or the time runs out. */
  private ready(generation: Generation): Promise<void> {
    const child = generation.child;
    return new Promise((resolvePromise, reject) => {
      let seen = "";
      const timer = setTimeout(() => {
        cleanup();
        reject(new ProfileBuildError(`the profile process did not get ready within ${READY_TIMEOUT_MS} ms`));
      }, READY_TIMEOUT_MS);
      const onData = (chunk: Buffer): void => {
        seen += chunk.toString("utf8");
        if (seen.split("\n").some((line) => line.trim() === "ready")) {
          cleanup();
          resolvePromise();
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        cleanup();
        reject(new ProfileBuildError(`the profile process exited before it was ready (${signal ?? code})`));
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(new ProfileBuildError(`the profile process could not start: ${error.message}`));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
      };
      child.stdout?.on("data", onData);
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  /** One call through the new process before it serves: the copy's graph cache is built here, not by the first caller. */
  private async warm(generation: Generation): Promise<void> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: "warm-up", method: "tools/call", params: { name: "sparql_query", arguments: { query: "ASK { ?s ?p ?o }" } } });
    const answer = await new Promise<{ status: number; text: string }>((resolvePromise, reject) => {
      const upstream = request(
        {
          socketPath: generation.socket,
          method: "POST",
          path: "/mcp",
          headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), [GENERATION_SECRET_HEADER]: generation.secret },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", reject);
        },
      );
      // A process that takes the call and never answers must not hold the build chain of every profile.
      upstream.setTimeout(this.warmUpTimeoutMs, () => upstream.destroy(new ProfileBuildError(`the warm-up call did not answer within ${this.warmUpTimeoutMs} ms`)));
      upstream.on("error", reject);
      upstream.end(body);
    });
    let parsed: { result?: { isError?: boolean } } | undefined;
    try {
      parsed = JSON.parse(answer.text) as { result?: { isError?: boolean } };
    } catch {
      parsed = undefined;
    }
    if (answer.status !== 200 || parsed?.result === undefined || parsed.result.isError === true) {
      throw new ProfileBuildError(`the warm-up call of the new copy failed (HTTP ${answer.status})`);
    }
  }

  private forward(generation: Generation, req: IncomingMessage, res: ServerResponse, body: Buffer): Promise<void> {
    return new Promise((resolvePromise) => {
      const headers: Record<string, string> = { "Content-Length": String(body.length), [GENERATION_SECRET_HEADER]: generation.secret };
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = req.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      let done = false;
      const finish = (): void => {
        if (!done) {
          done = true;
          resolvePromise();
        }
      };
      const upstream = request({ socketPath: generation.socket, method: req.method ?? "POST", path: "/mcp", headers }, (answer) => {
        if (answer.statusCode === 401) {
          // The process refused the router's own secret: a fault of the server, not of the client's token.
          answer.resume();
          sendJson(res, 502, { error: "profile_process_failed", error_description: "the profile process refused the router" });
          finish();
          return;
        }
        const out: Record<string, string> = {};
        for (const name of FORWARDED_RESPONSE_HEADERS) {
          const value = answer.headers[name];
          if (typeof value === "string") out[name] = value;
        }
        const length = answer.headers["content-length"];
        if (typeof length === "string") out["content-length"] = length;
        res.writeHead(answer.statusCode ?? 502, out);
        answer.pipe(res);
        answer.once("end", finish);
        answer.once("error", () => {
          res.destroy();
          finish();
        });
      });
      upstream.on("error", () => {
        if (!res.headersSent) sendJson(res, 502, { error: "profile_process_failed", error_description: "the profile process did not answer" });
        else res.destroy();
        finish();
      });
      // The client going away cancels the call: the profile process sees its socket close and kills the run.
      res.once("close", () => {
        if (!res.writableFinished) upstream.destroy();
        finish();
      });
      upstream.end(body);
    });
  }

  // ------------------------------------------------------------ lifetime

  private afterCall(state: ProfileState, generation: Generation): void {
    if (generation.retired) {
      if (generation.inflight === 0) this.dispose(generation);
      return;
    }
    if (state.current === generation && generation.inflight === 0) this.armIdle(state);
  }

  private clearIdle(state: ProfileState): void {
    if (state.idleTimer !== null) clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }

  /** After N without calls the current generation is removed — never while a call runs. */
  private armIdle(state: ProfileState): void {
    this.clearIdle(state);
    const current = state.current;
    if (current === null || current.inflight > 0 || this.closed) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.current === current && current.inflight === 0) {
        state.current = null;
        this.options.log(`exocortex mcp: profile ${state.served.name}: generation ${current.id} idle for ${this.options.config.idleMs} ms, removed`);
        this.retire(current);
      }
    }, this.options.config.idleMs);
    state.idleTimer.unref?.();
  }

  /** A superseded or idle generation: removed as soon as its last call ends. */
  private retire(generation: Generation): void {
    generation.retired = true;
    if (generation.inflight === 0) this.dispose(generation);
  }

  private dispose(generation: Generation): void {
    if (generation.disposed) return;
    generation.disposed = true;
    this.generations.delete(generation);
    const child = generation.child;
    const exited = new Promise<void>((resolvePromise) => {
      // A process that never started (spawn failed) has no pid and sends no exit.
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        resolvePromise();
        return;
      }
      // The process alone: its exit kills what it left in its group (see the exit handler of build).
      const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
      kill.unref?.();
      child.once("exit", () => {
        clearTimeout(kill);
        resolvePromise();
      });
      child.stdin?.end();
      child.kill("SIGTERM");
    });
    this.removeDir(generation.profile, generation.id, generation.dir, exited);
  }

  /** Rename a generation's directory into the trash at once, then delete it (after its process exited). */
  private removeDir(profile: string, id: string, dir: string, after: Promise<void> = Promise.resolve()): Promise<void> {
    const trash = join(this.options.copies, TRASH);
    let target: string | null = null;
    try {
      mkdirSync(trash, { recursive: true, mode: 0o700 });
      target = join(trash, `${profile}-${id}-${randomBytes(3).toString("hex")}`);
      renameSync(dir, target);
    } catch {
      target = existsSync(dir) ? dir : null;
    }
    const removal = after
      .then(() => (target === null ? undefined : this.remove(target)))
      .then(() => this.options.onRemoved?.(profile, id))
      .catch((error: unknown) => this.options.log(`exocortex mcp: profile ${profile}: removing ${id} failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.removals.delete(removal));
    this.removals.add(removal);
    return removal;
  }
}
