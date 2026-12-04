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
 *   - `net.Socket.prototype.connect` — every TCP/TLS client socket (net.connect,
 *     createConnection, tls.connect, `new Socket().connect`, http2, Node's own
 *     fetch) is counted by host and destroyed with `SpyBlockedError` (`error`,
 *     then `close`); unix-domain sockets pass. This is also what catches a
 *     `fetch` captured BEFORE `install()`. ⚠ Loopback TCP is blocked too: a
 *     local test server cannot be reached while the spy is installed;
 *   - `child_process` `spawn/spawnSync/execFile/execFileSync/exec/execSync`
 *     (plus the `util.promisify` form of `execFile`/`exec`) — a call that runs
 *     the GitHub CLI `gh` is recorded and refused, any other command runs.
 *     A small shell lexer finds `gh` as the program of any unquoted command
 *     segment (`;` `&` `|` newline `(` `)` `{` `}` backquote `$(`), after
 *     keywords (`if then else elif do while until !`), `VAR=value` words and the
 *     prefixes `env command exec nohup time sudo` with their options, inside
 *     `sh|bash|zsh|dash -c` (also `-lc`, `-ec`) and inside `$(…)` in double
 *     quotes. Quoted text and `${…}` are data; `command -v gh` only looks up.
 *
 * ⛔ Limits (named, not hidden):
 *   - install BEFORE importing a module that captures a builtin FUNCTION at load
 *     time (`const execFile = promisify(cb)` at top level): the captured
 *     original is out of reach (a captured `fetch` is still caught at the socket);
 *   - `gh` started by a script FILE, an interpreter other than the shells
 *     above, `xargs`, `env -S '<string>'`, backquotes inside double quotes, or a
 *     command string assembled inside the child is not seen;
 *   - `syncBuiltinESMExports()` refreshes named ESM imports of the builtins on
 *     install/uninstall; the core jest here runs CommonJS, so no axis locks it.
 * Only one spy may be installed per PROCESS (the flag lives on `process`).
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
const net = nodeRequire("node:net") as typeof import("node:net");
const tls = nodeRequire("node:tls") as typeof import("node:tls");

/**
 * "A spy is installed" lives on `process`, not in this module: jest gives every
 * test file its own module registry, while the patched builtins are shared by
 * the whole worker process.
 */
const ACTIVE = Symbol.for("exocortex.tests.httpSpy.active");
const processSlots = process as unknown as Record<symbol, unknown>;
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
/** Words that run the NEXT word as the program. */
const PREFIX_RE = /^(?:\S*\/)?(?:env|command|exec|nohup|time|sudo)$/;
/** Options of those prefixes that consume the following word as their argument. */
const PREFIX_ARG_OPTIONS = new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string", "-g", "-p", "-D", "-U"]);
/** Shell keywords that may precede a command in a segment. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!"]);
const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SEPARATORS = new Set([";", "&", "|", "\n", "(", ")", "{", "}", "`"]);

/**
 * A small shell lexer: command segments (split at UNQUOTED `; & | newline ( ) { } \``,
 * which covers `$(` too) as word lists with quotes and backslashes removed, plus the command
 * substitutions found INSIDE double quotes (they run). Text in single quotes and
 * `${…}` expansions is data, never a command.
 */
function shellLex(command: string): { segments: string[][]; nested: string[] } {
  const segments: string[][] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let word: string | undefined;
  let quote: '"' | "'" | undefined;
  const endWord = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  /** Index of the `)` closing the `$(` that starts at `open` (the `(`), or the end. */
  const closing = (open: number): number => {
    let depth = 0;
    for (let j = open; j < command.length; j++) {
      if (command[j] === "(") depth++;
      else if (command[j] === ")" && --depth === 0) return j;
    }
    return command.length;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word = (word ?? "") + c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "\\" && i + 1 < command.length) word = (word ?? "") + command[++i];
      else if (c === "$" && command[i + 1] === "(") {
        const end = closing(i + 1);
        nested.push(command.slice(i + 2, end));
        i = end;
      } else word = (word ?? "") + c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      word = word ?? "";
    } else if (c === "\\" && i + 1 < command.length) {
      word = (word ?? "") + command[++i];
    } else if (c === "$" && command[i + 1] === "{") {
      const end = command.indexOf("}", i);
      word = (word ?? "") + command.slice(i, end < 0 ? command.length : end + 1);
      i = end < 0 ? command.length : end;
    } else if (SEPARATORS.has(c)) {
      // `$(` outside quotes needs no branch of its own: its `(` ends the segment.
      endSegment();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  endSegment();
  return { segments, nested };
}

/**
 * The program a word list runs, after keywords, `VAR=value` words and
 * `env`-style prefixes with their options; undefined when nothing runs
 * (`command -v gh` only LOOKS gh up).
 */
function programOf(words: string[]): { program: string; rest: string[] } | undefined {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (KEYWORDS.has(w) || ASSIGN_RE.test(w)) {
      i++;
      continue;
    }
    if (PREFIX_RE.test(w)) {
      if (/(?:^|\/)command$/.test(w) && /^-[vV]$/.test(words[i + 1] ?? "")) return undefined;
      i++;
      while (i < words.length && words[i].startsWith("-")) i += PREFIX_ARG_OPTIONS.has(words[i]) ? 2 : 1;
      continue;
    }
    return { program: w, rest: words.slice(i + 1) };
  }
  return undefined;
}

/** True when a word list (program + args) runs `gh`, directly or through `sh -c` (`-lc`, `-ec`, …). */
function wordsRunGh(words: string[]): boolean {
  const run = programOf(words);
  if (run === undefined) return false;
  if (GH_RE.test(run.program)) return true;
  if (SHELL_RE.test(run.program)) {
    const c = run.rest.findIndex((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
    if (c >= 0 && c + 1 < run.rest.length) return isGhCommand(run.rest[c + 1]);
  }
  return false;
}

/** True when the shell string (or a bare program name) runs `gh` anywhere in it. */
export function isGhCommand(command: string): boolean {
  const { segments, nested } = shellLex(command);
  return segments.some(wordsRunGh) || nested.some(isGhCommand);
}

type Patched = Record<string, unknown>;

export class HttpSpy {
  readonly requests: SpiedRequest[] = [];
  readonly ghCalls: GhCall[] = [];
  private readonly routes = new Map<string, SpyFetch>();
  private saved: Array<{ target: Patched; key: string; value: unknown }> = [];
  private installed = false;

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
    if (processSlots[ACTIVE] !== undefined) throw new Error("another HttpSpy is installed — uninstall it first");
    this.installed = true;
    processSlots[ACTIVE] = this.requests;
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
    for (const api of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
      this.patch(target, api, this.spyChild(api, target[api] as (...a: unknown[]) => unknown));
    }
    syncBuiltinESMExports();
    return this;
  }

  uninstall(): void {
    for (const { target, key, value } of this.saved.reverse()) target[key] = value;
    this.saved = [];
    if (this.installed) delete processSlots[ACTIVE];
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
