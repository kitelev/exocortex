/**
 * Process-level HTTP spy for ExoSync tests (RFC abf58840 Ф1t / AC1,
 * requirement 80e1d531-a7c1-438a-9e53-59a600b0a090).
 *
 * AC1 asks for a PROOF that a GitLab-only command chain makes zero requests
 * to `*.github.com`. A transport fake cannot give it: it sees only what is
 * handed to it, and a stray default (`api.github.com` in a fallback, a `gh`
 * call for a token) goes around it. The spy patches the process instead:
 *
 *   - `globalThis.fetch` — counted by hostname; a host with a registered stand
 *     (`route`) is answered by that stand, every other host is BLOCKED
 *     (`fetch` rejects with `SpyBlockedError`). The stand receives the request
 *     headers WITH `sec-fetch-mode: cors` added, as Node's `fetch` (undici)
 *     adds it on the wire whatever the caller set (ems__Bug 68b1c4a1: gitlab.com
 *     refuses the repository archive with 406 to it — a stand that never saw
 *     the header could not show that);
 *   - `http.request/get`, `https.request/get` — counted by hostname; a routed
 *     host is answered by the same stand (it receives exactly the headers the
 *     caller set — `node:http` adds no `sec-fetch-mode`), every other host is
 *     blocked (`error` on the request);
 *   - `net.Socket.prototype.connect` — every TCP/TLS client socket (net.connect,
 *     createConnection, tls.connect, `new Socket().connect`, http2, Node's own
 *     fetch) is counted by host and destroyed with `SpyBlockedError` (`error`,
 *     then `close`); unix-domain sockets pass. This is also what catches a
 *     `fetch` captured BEFORE `install()`. ⚠ Loopback TCP is blocked too: a
 *     local test server cannot be reached while the spy is installed;
 *   - `child_process` `spawn/spawnSync/execFile/execFileSync/exec/execSync/fork`
 *     (plus the `util.promisify` form of `execFile`/`exec`) — FAIL-CLOSED: a
 *     call whose command string, program, `execPath`/`execArgv`/`shell` option or
 *     ANY argument contains
 *     `gh` as a word — case-insensitively, ignoring quotes and backslashes — is
 *     recorded in `ghCalls` and refused; any other command runs. So
 *     `sh -c 'gh …'`, `env -u X gh`, `timeout 5 gh`, `$(command -v gh) api`
 *     are caught — and so are commands that merely MENTION gh as a word
 *     (`echo "fix; gh issue"`, `command -v gh`): a false refusal is loud, a
 *     missed run would not be (see `isGhCommand`).
 *
 * ⛔ Limits (named, not hidden):
 *   - install BEFORE importing a module that captures a builtin FUNCTION at load
 *     time (`const execFile = promisify(cb)` at top level): the captured
 *     original is out of reach (a captured `fetch` is still caught at the socket);
 *   - `gh` started by a script FILE, or whose name the shell assembles at run
 *     time — a variable or substitution (`$(echo g)h`), a filename pattern
 *     (`g[h]`, `g?` matching a file `gh`), an escape (`$'\x67h'`) — is not seen;
 *   - DNS lookups (`dns.lookup`) and UDP (`dgram`) are neither counted nor
 *     blocked: the spy guards HTTP and TCP/TLS connections, not name resolution;
 *   - `syncBuiltinESMExports()` refreshes named ESM imports of the builtins on
 *     install/uninstall; the core jest here runs CommonJS, so no axis locks it.
 * Only one spy may be installed per worker process (the flag lives on the shared `net` module object).
 */

import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
// Type-only views of the builtins (the values come from `nodeRequire` below, so patches reach the shared module objects).
type ChildProcessNs = typeof import("node:child_process");
type HttpNs = typeof import("node:http");
type ClientRequest = import("node:http").ClientRequest;

const nodeRequire = createRequire(`${process.cwd()}/http-spy-anchor.js`);
const http = nodeRequire("node:http") as HttpNs;
const https = nodeRequire("node:https") as HttpNs;
const net = nodeRequire("node:net") as typeof import("node:net");
const tls = nodeRequire("node:tls") as typeof import("node:tls");

/**
 * "A spy is installed" lives on the shared `net` MODULE OBJECT. Not on this
 * module (jest gives every test file its own module registry) and not on
 * `process` (jest gives every test file its own deep copy of it — jest-util
 * `createProcessObject` — and even `require("node:process")` inside jest
 * returns that copy). Builtin module objects are what the patches live on,
 * and they are shared by every test file of the worker.
 */
const ACTIVE = Symbol.for("exocortex.tests.httpSpy.active");
const sharedSlots = net as unknown as Record<symbol, unknown>;
const cp = nodeRequire("node:child_process") as ChildProcessNs;

/**
 * The headers of a `fetch` call as an object, with `sec-fetch-mode: cors` set
 * the way undici sets it on the wire (it replaces any caller value). Read from
 * `init.headers`, else from a `Request` input — as `new Request(input, init)`.
 */
function wireFetchHeaders(input: unknown, init: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const given = (init as { headers?: unknown } | undefined)?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (Array.isArray(given)) for (const [k, v] of given as Array<[string, string]>) out[String(k).toLowerCase()] = String(v);
  else if (given !== undefined && given !== null && typeof (given as { forEach?: unknown }).forEach === "function")
    (given as { forEach: (cb: (v: string, k: string) => void) => void }).forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
  else if (given !== undefined && given !== null)
    for (const [k, v] of Object.entries(given as Record<string, unknown>)) out[k.toLowerCase()] = String(v);
  out["sec-fetch-mode"] = "cors";
  return out;
}

/** Any `fetch`-shaped handler (a stand's own narrower signature is accepted). */
export type SpyFetch = (input: never, init?: never) => Promise<Response>;
type AnyFetch = (input: unknown, init?: unknown) => Promise<Response>;

export class SpyBlockedError extends Error {
  constructor(what: string) {
    super(`HttpSpy blocked ${what}`);
    this.name = "SpyBlockedError";
  }
}

export interface SpiedRequest {
  via: "fetch" | "http" | "https" | "net" | "tls";
  method: string;
  url: string;
  host: string;
  routed: boolean;
}

export interface GhCall {
  api: string;
  argv: string[];
}

/**
 * `gh` as a WORD: the whole token, or the last component of a path, bounded
 * by whitespace or shell punctuation — `,` for brace expansion (`{gh,x}`),
 * `- + ? :` for parameter defaults (`${X:-gh}`) — while quotes and
 * backslashes are removed before the test (see `isGhCommand`). `gh-pages`,
 * `ghq`, `sigh`, `gh.js` stay non-words. `gh-pages`, `ghq`, `sigh`,
 * `gh.js` are not the word.
 */
const GH_WORD_RE = /(?:^|[\s;&|(){}`=/$!<>,:+?-])gh(?:\.exe)?(?=$|[\s;&|(){}`<>,])/;

/**
 * FAIL-CLOSED by design: true when `gh` appears as a word ANYWHERE in the
 * command text. Parsing shell to tell a RUN of gh from a MENTION of it was
 * tried and abandoned (three review rounds, each refinement opened a new
 * miss: `time -p gh`, `$(command -v gh)`, heredocs, `case` patterns). A false
 * refusal is loud — the call throws and lands in `ghCalls` — while a missed
 * run would silently break the AC1 proof, so the spy errs on the loud side:
 * `echo "fix; gh issue"` and `command -v gh` are refused too.
 */
export function isGhCommand(command: string): boolean {
  // Lower-cased (macOS finds `GH` as gh on a case-insensitive volume) and with
  // quotes and backslashes removed (`\gh`, `g''h`, `"g"h`, `g\h` all run gh).
  return GH_WORD_RE.test(command.toLowerCase().replace(/[\\'"]/g, ""));
}

type Patched = Record<string, unknown>;

export class HttpSpy {
  readonly requests: SpiedRequest[] = [];
  readonly ghCalls: GhCall[] = [];
  private readonly routes = new Map<string, SpyFetch>();
  private saved: Array<{ target: Patched; key: string; value: unknown }> = [];
  private installed = false;

  /** Answer `fetch` and `http(s).request` for `host` (hostname, case-insensitive) with a stand. */
  route(host: string, handler: SpyFetch): this {
    this.routes.set(host.toLowerCase(), handler);
    return this;
  }

  /** Requests seen for exactly this hostname. */
  count(host: string): number {
    const h = host.toLowerCase();
    return this.requests.filter((r) => r.host === h).length;
  }

  /** Requests for `domain` itself or any subdomain of it (`github.com` ⇒ `api.github.com`). */
  countDomain(domain: string): number {
    const d = domain.toLowerCase();
    return this.requests.filter((r) => r.host === d || r.host.endsWith(`.${d}`)).length;
  }

  /** hostname → request count. */
  byHost(): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of this.requests) out.set(r.host, (out.get(r.host) ?? 0) + 1);
    return out;
  }

  install(): this {
    if (this.installed) throw new Error("HttpSpy is already installed");
    if (sharedSlots[ACTIVE] !== undefined) throw new Error("another HttpSpy is installed — uninstall it first");
    this.installed = true;
    sharedSlots[ACTIVE] = this.requests;
    this.patch(globalThis as unknown as Patched, "fetch", this.spyFetch());
    this.patch(http as unknown as Patched, "request", this.spyRequest("http"));
    this.patch(http as unknown as Patched, "get", this.spyGet("http"));
    this.patch(https as unknown as Patched, "request", this.spyRequest("https"));
    this.patch(https as unknown as Patched, "get", this.spyGet("https"));
    // Every TCP/TLS client socket — net.connect/createConnection, tls.connect,
    // `new net.Socket().connect`, http2, Node's own fetch — connects here.
    const proto = net.Socket.prototype as unknown as Patched;
    this.patch(proto, "connect", this.spySocket(proto.connect as (...a: unknown[]) => unknown));
    const target = cp as unknown as Patched;
    for (const api of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
      this.patch(target, api, this.spyChild(api, target[api] as (...a: unknown[]) => unknown));
    }
    syncBuiltinESMExports();
    return this;
  }

  uninstall(): void {
    for (const { target, key, value } of this.saved.reverse()) target[key] = value;
    this.saved = [];
    if (this.installed) delete sharedSlots[ACTIVE];
    this.installed = false;
    syncBuiltinESMExports();
  }

  private patch(target: Patched, key: string, value: unknown): void {
    this.saved.push({ target, key, value: target[key] });
    target[key] = value;
  }

  private record(via: SpiedRequest["via"], method: string, url: URL): SpiedRequest {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const entry: SpiedRequest = { via, method, url: url.href, host, routed: via !== "net" && via !== "tls" && this.routes.has(host) };
    this.requests.push(entry);
    return entry;
  }

  private spyFetch(): AnyFetch {
    return async (input: unknown, init?: unknown) => {
      const href =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as { url: string }).url;
      const fromRequest = input instanceof Request ? input.method : undefined;
      const method = ((init as { method?: string } | undefined)?.method ?? fromRequest ?? "GET").toUpperCase();
      const entry = this.record("fetch", method, new URL(href));
      const handler = this.routes.get(entry.host);
      if (handler === undefined) throw new SpyBlockedError(`fetch ${method} ${href}`);
      const wireInit = { ...((init as Record<string, unknown> | undefined) ?? {}), headers: wireFetchHeaders(input, init) };
      return (handler as unknown as AnyFetch)(input, wireInit);
    };
  }

  /**
   * A routed `http(s).request`: a ClientRequest stand-in that collects the
   * body, calls the stand with the caller's headers on `end()`, and answers
   * with an IncomingMessage-like stream (status, lower-case headers, body).
   */
  private routedRequest(handler: SpyFetch, url: URL, method: string, args: unknown[]): ClientRequest {
    const opts = (args.find((a) => a !== null && typeof a === "object" && !(a instanceof URL)) ?? {}) as Record<string, unknown>;
    const cb = args.find((a) => typeof a === "function") as ((res: unknown) => void) | undefined;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((opts.headers as Record<string, unknown> | undefined) ?? {})) headers[k.toLowerCase()] = String(v);
    const chunks: Buffer[] = [];
    const em = new EventEmitter() as EventEmitter & Record<string, unknown>;
    let done = false;
    const self = (): unknown => em;
    for (const m of ["setHeader", "setTimeout", "setNoDelay", "setKeepAlive", "flushHeaders", "ref", "unref"]) em[m] = self;
    em.write = (chunk: unknown): boolean => {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.from(chunk as string));
      return true;
    };
    em.destroy = (err?: Error): unknown => {
      if (!done) {
        done = true;
        if (err !== undefined) process.nextTick(() => em.emit("error", err));
      }
      return em;
    };
    em.abort = em.destroy;
    em.end = (chunk?: unknown): unknown => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== "function") chunks.push(Buffer.from(chunk as string));
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      void (handler as unknown as AnyFetch)(url.href, { method, headers, ...(body !== undefined ? { body: new Uint8Array(body) } : {}) })
        .then(async (resp) => {
          const bytes = Buffer.from(await resp.arrayBuffer());
          if (done) return;
          done = true;
          const res = Readable.from(bytes.length > 0 ? [bytes] : []) as Readable & Record<string, unknown>;
          res.statusCode = resp.status;
          res.statusMessage = resp.statusText;
          const h: Record<string, string> = {};
          resp.headers.forEach((v, k) => {
            h[k.toLowerCase()] = v;
          });
          res.headers = h;
          if (cb !== undefined) cb(res);
          em.emit("response", res);
        })
        .catch((err: unknown) => {
          if (done) return;
          done = true;
          em.emit("error", err);
        });
      return em;
    };
    return em as unknown as ClientRequest;
  }

  private target(via: "http" | "https", args: unknown[]): { url: URL; method: string } {
    let url: URL | undefined;
    let opts: Record<string, unknown> = {};
    for (const a of args) {
      if (typeof a === "string") url = new URL(a);
      else if (a instanceof URL) url = a;
      else if (a !== null && typeof a === "object") opts = a as Record<string, unknown>;
    }
    if (url === undefined) {
      const host = String(opts.hostname ?? opts.host ?? "localhost").replace(/:\d+$/, "");
      url = new URL(`${via}://${host}${String(opts.path ?? "/")}`);
    }
    return { url, method: String(opts.method ?? "GET").toUpperCase() };
  }

  private blocked(what: string): EventEmitter & Record<string, unknown> {
    const em = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const self = (): unknown => em;
    for (const m of ["end", "write", "setHeader", "setTimeout", "setNoDelay", "setKeepAlive", "abort", "destroy", "flushHeaders", "ref", "unref"]) {
      em[m] = self;
    }
    process.nextTick(() => em.emit("error", new SpyBlockedError(what)));
    return em;
  }

  private spyRequest(via: "http" | "https"): (...args: unknown[]) => ClientRequest {
    return (...args: unknown[]) => {
      const { url, method } = this.target(via, args);
      const entry = this.record(via, method, url);
      const handler = this.routes.get(entry.host);
      if (handler !== undefined) return this.routedRequest(handler, url, method, args);
      return this.blocked(`${via}.request ${method} ${url.href}`) as unknown as ClientRequest;
    };
  }

  private spyGet(via: "http" | "https"): (...args: unknown[]) => ClientRequest {
    return (...args: unknown[]) => {
      const { url } = this.target(via, args);
      const entry = this.record(via, "GET", url);
      const handler = this.routes.get(entry.host);
      if (handler !== undefined) return (this.routedRequest(handler, url, "GET", args) as unknown as { end: () => ClientRequest }).end();
      return this.blocked(`${via}.get ${url.href}`) as unknown as ClientRequest;
    };
  }

  private spySocket(original: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
    const record = this.record.bind(this);
    return function (this: import("node:net").Socket, ...args: unknown[]): unknown {
      // net.connect passes its already-normalised arguments as an array.
      const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
      const opts = (first !== null && typeof first === "object" ? first : {}) as Record<string, unknown>;
      // A unix-domain socket (`path`, or a non-numeric string) is local IPC, not network.
      if (typeof opts.path === "string" || (typeof first === "string" && !/^\d+$/.test(first))) {
        return original.apply(this, args);
      }
      const via = this instanceof tls.TLSSocket ? "tls" : "net";
      const port = typeof first === "number" || typeof first === "string" ? Number(first) : Number(opts.port ?? 0);
      const host = String((typeof args[1] === "string" ? args[1] : undefined) ?? opts.host ?? opts.servername ?? "localhost");
      const url = new URL(`${via}://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`);
      record(via, "CONNECT", url);
      // A real socket that fails to connect: `error`, then `close`.
      process.nextTick(() => this.destroy(new SpyBlockedError(`${via}.connect ${url.host}`)));
      return this;
    };
  }

  private spyChild(api: string, original: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
    const isShellString = api === "exec" || api === "execSync";
    const ghArgv = (args: unknown[]): string[] | undefined => {
      const head = typeof args[0] === "string" ? args[0] : "";
      const shellOpt = (args.find((a) => a !== null && typeof a === "object") as { shell?: unknown } | undefined)?.shell;
      if (isShellString) {
        const words = [...(typeof shellOpt === "string" ? [shellOpt] : []), head];
        return words.some(isGhCommand) ? words.join(" ").trim().split(/\s+/) : undefined;
      }
      // The program OR any argument: `env -u X gh`, `timeout 5 gh`, `sh -c 'gh …'`, `shell: true` strings.
      const rest = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
      // Options that name a program to run: fork's `execPath` (+ `execArgv`), and `shell` as a path.
      const opts = args.find((a) => a !== null && typeof a === "object" && !Array.isArray(a)) as
        | { execPath?: unknown; execArgv?: unknown; shell?: unknown }
        | undefined;
      const fromOpts = [
        ...(typeof opts?.execPath === "string" ? [opts.execPath] : []),
        ...(Array.isArray(opts?.execArgv) ? (opts.execArgv as unknown[]).map(String) : []),
        ...(typeof opts?.shell === "string" ? [opts.shell] : []),
      ];
      const argv = [...fromOpts, head, ...rest];
      return argv.some(isGhCommand) ? argv : undefined;
    };
    const refuse = (argv: string[]): SpyBlockedError => {
      this.ghCalls.push({ api, argv });
      return new SpyBlockedError(`${api} ${argv.join(" ")}`);
    };
    const wrapped = (...args: unknown[]): unknown => {
      const argv = ghArgv(args);
      if (argv === undefined) return original(...args);
      const err = refuse(argv);
      if (api === "execFileSync" || api === "execSync") throw err;
      if (api === "spawnSync") {
        return { pid: 0, output: [null, "", ""], stdout: "", stderr: "", status: null, signal: null, error: err };
      }
      const child = new EventEmitter() as unknown as Record<string, unknown>;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (): boolean => false;
      child.pid = undefined;
      const cb = args.find((a) => typeof a === "function") as ((e: Error, o: string, s: string) => void) | undefined;
      // As in Node: with a callback the error goes to the callback (execFile/exec
      // listen on the child themselves); without one the child emits `error`,
      // then `close` like a child that failed to start.
      process.nextTick(() => {
        if (cb !== undefined) cb(err, "", "");
        else (child as unknown as EventEmitter).emit("error", err);
        (child as unknown as EventEmitter).emit("close", -2, null);
      });
      return child;
    };
    // `util.promisify(execFile|exec)` resolves {stdout, stderr} through a custom symbol — keep that shape.
    if (api === "execFile" || api === "exec") {
      const promisified = promisify(original as never) as (...a: unknown[]) => Promise<unknown>;
      Object.defineProperty(wrapped, promisify.custom, {
        value: (...args: unknown[]): Promise<unknown> => {
          const argv = ghArgv(args);
          return argv === undefined ? promisified(...args) : Promise.reject(refuse(argv));
        },
      });
    }
    return wrapped;
  }
}
