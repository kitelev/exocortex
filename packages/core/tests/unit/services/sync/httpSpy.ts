/**
 * Process-level HTTP spy for ExoSync tests (RFC abf58840 Ф1t / AC1,
 * requirement 80e1d531-a7c1-438a-9e53-59a600b0a090).
 *
 * AC1 asks for a PROOF that a GitLab-only command chain makes zero requests
 * to `*.github.com`. A transport fake cannot give it: it sees only what is
 * handed to it, and a stray default (`api.github.com` in a fallback, a `gh`
 * call for a token) goes around it. The spy patches the process instead:
 *
 *   - `globalThis.fetch`, `http.request/get`, `https.request/get` — every
 *     request is counted by hostname; a host with a registered stand (`route`)
 *     is answered by that stand, every other host is BLOCKED (nothing leaves
 *     the process; `fetch` rejects, `request` emits `error`);
 *   - `child_process` `spawn/spawnSync/execFile/execFileSync/exec/execSync`
 *     (plus the `util.promisify` form of `execFile`/`exec`) — a call that runs
 *     the GitHub CLI `gh` is recorded and refused, any other command runs.
 *
 * ⛔ Install BEFORE importing the module under test when that module captures
 * a builtin at load time (`const execFile = promisify(cb)` at top level): the
 * captured original is out of the spy's reach. Named ESM imports of the
 * builtins are refreshed with `syncBuiltinESMExports()` on install/uninstall.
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
  via: "fetch" | "http" | "https";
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

/** True when the command line (file + args, or a shell string) runs `gh`. */
export function isGhCommand(fileOrCommand: string): boolean {
  const first = fileOrCommand.trim().split(/\s+/)[0] ?? "";
  return GH_RE.test(first);
}

type Patched = Record<string, unknown>;

export class HttpSpy {
  readonly requests: SpiedRequest[] = [];
  readonly ghCalls: GhCall[] = [];
  private readonly routes = new Map<string, SpyFetch>();
  private saved: Array<{ target: Patched; key: string; value: unknown }> = [];
  private installed = false;

  /** Answer requests for `host` (hostname, case-insensitive) with a stand. */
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
    this.installed = true;
    this.patch(globalThis as unknown as Patched, "fetch", this.spyFetch());
    this.patch(http as unknown as Patched, "request", this.spyRequest("http"));
    this.patch(http as unknown as Patched, "get", this.spyGet("http"));
    this.patch(https as unknown as Patched, "request", this.spyRequest("https"));
    this.patch(https as unknown as Patched, "get", this.spyGet("https"));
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
    this.installed = false;
    syncBuiltinESMExports();
  }

  private patch(target: Patched, key: string, value: unknown): void {
    this.saved.push({ target, key, value: target[key] });
    target[key] = value;
  }

  private record(via: SpiedRequest["via"], method: string, url: URL): SpiedRequest {
    const host = url.hostname.toLowerCase();
    const entry: SpiedRequest = { via, method, url: url.href, host, routed: this.routes.has(host) };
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
      const method = ((init as { method?: string } | undefined)?.method ?? "GET").toUpperCase();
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

  private blockedRequest(what: string): ClientRequest {
    const req = new EventEmitter() as unknown as Record<string, unknown>;
    const noop = (): unknown => req;
    for (const m of ["end", "write", "setHeader", "setTimeout", "setNoDelay", "abort", "destroy", "flushHeaders"]) {
      req[m] = noop;
    }
    process.nextTick(() => (req as unknown as EventEmitter).emit("error", new SpyBlockedError(what)));
    return req as unknown as ClientRequest;
  }

  private spyRequest(via: "http" | "https"): (...args: unknown[]) => ClientRequest {
    return (...args: unknown[]) => {
      const { url, method } = this.target(via, args);
      this.record(via, method, url);
      return this.blockedRequest(`${via}.request ${method} ${url.href}`);
    };
  }

  private spyGet(via: "http" | "https"): (...args: unknown[]) => ClientRequest {
    return (...args: unknown[]) => {
      const { url } = this.target(via, args);
      this.record(via, "GET", url);
      return this.blockedRequest(`${via}.get ${url.href}`);
    };
  }

  private spyChild(api: string, original: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
    const isShellString = api === "exec" || api === "execSync";
    const ghArgv = (args: unknown[]): string[] | undefined => {
      const head = typeof args[0] === "string" ? args[0] : "";
      if (!isGhCommand(head)) return undefined;
      if (isShellString) return head.trim().split(/\s+/);
      const rest = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
      return [...head.trim().split(/\s+/), ...rest];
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
      // listen on the child themselves); without one the child emits `error`.
      process.nextTick(() => {
        if (cb !== undefined) cb(err, "", "");
        else (child as unknown as EventEmitter).emit("error", err);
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
