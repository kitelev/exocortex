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
 *     (`fetch` rejects with `SpyBlockedError`);
 *   - `http.request/get`, `https.request/get` — counted by hostname and ALWAYS
 *     blocked (`error` on the request); routing to a stand is `fetch`-only;
 *   - `net.connect/createConnection`, `tls.connect` — TCP/TLS sockets are
 *     counted by host and blocked; unix-domain sockets (`path`) pass. This is
 *     also what catches a `fetch` captured BEFORE `install()`: Node's fetch
 *     opens its socket through the patched `net` / `tls` module;
 *   - `child_process` `spawn/spawnSync/execFile/execFileSync/exec/execSync`
 *     (plus the `util.promisify` form of `execFile`/`exec`) — a call that runs
 *     the GitHub CLI `gh` is recorded and refused, any other command runs.
 *     `gh` is recognised as the program, behind `env` / `command` / `exec` /
 *     variable assignments, in every `&&` `||` `;` `|` segment of a shell
 *     string, and inside `sh|bash|zsh|dash -c <script>`.
 *
 * ⛔ Limits (named, not hidden):
 *   - install BEFORE importing a module that captures a builtin FUNCTION at load
 *     time (`const execFile = promisify(cb)` at top level): the captured
 *     original is out of reach (a captured `fetch` is still caught at `net`);
 *   - `gh` started by a script FILE, an interpreter other than the shells
 *     above, or a dynamic command string assembled inside the child is not
 *     seen; `gh` piped via `xargs` is not either;
 *   - `syncBuiltinESMExports()` refreshes named ESM imports of the builtins on
 *     install/uninstall; the core jest here runs CommonJS, so no axis locks it.
 * Only one spy may be installed at a time.
 */

import { EventEmitter } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
// Type-only views of the builtins (the values come from `nodeRequire` below, so patches reach the shared module objects).
type ChildProcessNs = typeof import("node:child_process");
type HttpNs = typeof import("node:http");
type ClientRequest = import("node:http").ClientRequest;

const nodeRequire = createRequire(`${process.cwd()}/http-spy-anchor.js`);
const http = nodeRequire("node:http") as HttpNs;
const https = nodeRequire("node:https") as HttpNs;
const net = nodeRequire("node:net") as Record<string, unknown>;
const tls = nodeRequire("node:tls") as Record<string, unknown>;
const cp = nodeRequire("node:child_process") as ChildProcessNs;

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

const GH_RE = /^(?:\S*\/)?gh(?:\.exe)?$/;
const SHELL_RE = /^(?:\S*\/)?(?:sh|bash|zsh|dash)$/;
const PREFIX_RE = /^(?:\S*\/)?(?:env|command|exec|nohup|time|sudo)$/;
const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Splits a shell string into words of each command segment (quotes removed, best effort). */
function shellSegments(command: string): string[][] {
  return command
    .split(/&&|\|\||[;|\n`]|\$\(|\(|\)/)
    .map((seg) => (seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, "")))
    .filter((words) => words.length > 0);
}

/** The program a word list runs, after `env`-style prefixes, their options and `VAR=value` words. */
function programOf(words: string[]): { program: string; rest: string[] } | undefined {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (ASSIGN_RE.test(w) || PREFIX_RE.test(w) || (i > 0 && PREFIX_RE.test(words[i - 1]) && w.startsWith("-"))) {
      i++;
      continue;
    }
    return { program: w, rest: words.slice(i + 1) };
  }
  return undefined;
}

/** True when a word list (program + args) runs `gh`, directly or through `sh -c`. */
function wordsRunGh(words: string[]): boolean {
  const run = programOf(words);
  if (run === undefined) return false;
  if (GH_RE.test(run.program)) return true;
  if (SHELL_RE.test(run.program)) {
    const c = run.rest.indexOf("-c");
    if (c >= 0 && c + 1 < run.rest.length) return isGhCommand(run.rest[c + 1]);
  }
  return false;
}

/** True when the shell string (or a bare program name) runs `gh` in any of its command segments. */
export function isGhCommand(command: string): boolean {
  return shellSegments(command).some(wordsRunGh);
}

type Patched = Record<string, unknown>;

export class HttpSpy {
  readonly requests: SpiedRequest[] = [];
  readonly ghCalls: GhCall[] = [];
  private readonly routes = new Map<string, SpyFetch>();
  private saved: Array<{ target: Patched; key: string; value: unknown }> = [];
  private installed = false;
  /** The spy currently installed in this process (one at a time). */
  private static active: HttpSpy | undefined;

  /** Answer `fetch` requests for `host` (hostname, case-insensitive) with a stand. */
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
    if (HttpSpy.active !== undefined) throw new Error("another HttpSpy is installed — uninstall it first");
    this.installed = true;
    HttpSpy.active = this;
    this.patch(globalThis as unknown as Patched, "fetch", this.spyFetch());
    this.patch(http as unknown as Patched, "request", this.spyRequest("http"));
    this.patch(http as unknown as Patched, "get", this.spyGet("http"));
    this.patch(https as unknown as Patched, "request", this.spyRequest("https"));
    this.patch(https as unknown as Patched, "get", this.spyGet("https"));
    for (const api of ["connect", "createConnection"]) {
      this.patch(net, api, this.spySocket("net", net[api] as (...a: unknown[]) => unknown));
    }
    this.patch(tls, "connect", this.spySocket("tls", tls.connect as (...a: unknown[]) => unknown));
    const target = cp as unknown as Patched;
    for (const api of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
      this.patch(target, api, this.spyChild(api, target[api] as (...a: unknown[]) => unknown));
    }
    syncBuiltinESMExports();
    return this;
  }

  uninstall(): void {
    for (const { target, key, value } of this.saved.reverse()) target[key] = value;
    this.saved = [];
    if (this.installed) HttpSpy.active = undefined;
    this.installed = false;
    syncBuiltinESMExports();
  }

  private patch(target: Patched, key: string, value: unknown): void {
    this.saved.push({ target, key, value: target[key] });
    target[key] = value;
  }

  private record(via: SpiedRequest["via"], method: string, url: URL): SpiedRequest {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const entry: SpiedRequest = { via, method, url: url.href, host, routed: via === "fetch" && this.routes.has(host) };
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
      return (handler as unknown as AnyFetch)(input, init);
    };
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
      this.record(via, method, url);
      return this.blocked(`${via}.request ${method} ${url.href}`) as unknown as ClientRequest;
    };
  }

  private spyGet(via: "http" | "https"): (...args: unknown[]) => ClientRequest {
    return (...args: unknown[]) => {
      const { url } = this.target(via, args);
      this.record(via, "GET", url);
      return this.blocked(`${via}.get ${url.href}`) as unknown as ClientRequest;
    };
  }

  private spySocket(via: "net" | "tls", original: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
    return (...args: unknown[]) => {
      const opts = (args[0] !== null && typeof args[0] === "object" ? args[0] : {}) as Record<string, unknown>;
      // A unix-domain socket is local IPC, not network.
      if (typeof opts.path === "string" || (typeof args[0] === "string" && !/^\d+$/.test(args[0]))) {
        return original(...args);
      }
      const port = typeof args[0] === "number" ? args[0] : Number(opts.port ?? 0);
      const host = String((typeof args[1] === "string" ? args[1] : undefined) ?? opts.host ?? opts.servername ?? "localhost");
      const url = new URL(`${via}://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`);
      this.record(via, "CONNECT", url);
      return this.blocked(`${via}.connect ${url.host}`);
    };
  }

  private spyChild(api: string, original: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
    const isShellString = api === "exec" || api === "execSync";
    const ghArgv = (args: unknown[]): string[] | undefined => {
      const head = typeof args[0] === "string" ? args[0] : "";
      if (isShellString) return isGhCommand(head) ? head.trim().split(/\s+/) : undefined;
      const rest = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
      const opts = args.find((a) => a !== null && typeof a === "object" && !Array.isArray(a)) as
        | { shell?: unknown }
        | undefined;
      const argv = [...head.trim().split(/\s+/), ...rest];
      const runsGh = opts?.shell !== undefined && opts.shell !== false ? isGhCommand(argv.join(" ")) : wordsRunGh(argv);
      return runsGh ? argv : undefined;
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
