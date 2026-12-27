/**
 * Requirement d8949e7d — `exocortex mcp --http --profiles <file>` serves each
 * configured profile from a process of its own (under `sandbox-exec` on macOS)
 * that reads only an owner-only copy of the profile's effective set, built from
 * a vault bound in the server's store: one build at a time, refreshed by
 * generation, removed when idle.
 *
 * The router, the pool, the copy and the store check run for real. The profile
 * process is a small fake (a node script answering on the generation's socket
 * with what it sees: its profile, the files of its copy, the headers it got),
 * started by the production launcher code without the sandbox — the CI runs on
 * Linux. The sandbox axes (S*) run on macOS only, with the production
 * `sandbox-exec` launcher around the same fake; the real CLI under the sandbox
 * runs when its bundle is built (`npm run build -w packages/cli`).
 *
 * Axis ids come first in every title (the mutant driver keys on them).
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync, symlinkSync, chmodSync, statSync, realpathSync, copyFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { userInfo } from "os";
import { request } from "http";
import { EventEmitter, once } from "events";
import { PassThrough } from "stream";
import { randomUUID } from "crypto";

import { McpServer } from "../../src/mcp/McpServer.js";
import { pathLeavesVault } from "../../src/mcp/readTools.js";
import { STATE_FILES, AuthStore, ensureStateDir } from "../../src/mcp/oauth/authState.js";
import { profileProcessRunner, startHttpMode, startProfileProcess } from "../../src/commands/mcp.js";
import { createGroupKillingCliRunner, TIMED_OUT_EXIT_CODE } from "../../src/mcp/cliRunner.js";
import { COPIES_MARKER, parseProfilesConfig, prepareCopies, readProfilesConfig, ProfilesConfigError, type ProfilesConfig } from "../../src/mcp/profiles/profileConfig.js";
import { cloneFolders, planCopy, sourceAudiences } from "../../src/mcp/profiles/profileCopy.js";
import { ProfilePool, TRASH, BUILD_RETRY_FLOOR_MS, STOP_GRACE_MS, removeTree } from "../../src/mcp/profiles/profilePool.js";
import { checkReadOnly, generationLayout, profileProcessArgs, protectedHomes, sandboxLauncher, sandboxProfile, unsandboxedLauncherForTests, type ProfileLauncher, type SandboxGuard } from "../../src/mcp/profiles/profileSandbox.js";
import { registryVaultPath, resolveStoreRoot, storeContext } from "../../src/services/store/cliStore.js";

const REQ = "d8949e7d-b20a-4591-8041-8e061dcdea46";
void REQ;

const PUBLIC_URL = "https://mcp.example.test";
const T0 = Date.parse("2026-12-25T06:00:00Z");
/** Names shaped like the generations of an earlier run: `g`, the build time in base 36, 6 hex digits. */
const OLD_GENERATION = `g${T0.toString(36)}a1b2c3`;
const OLD_BUILDING = `.b-g${T0.toString(36)}d4e5f6`;
const AS_CLASS = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const PROFILE_CLASS = "3de846cd-1f0e-4f98-8613-b8587aa15174";
const AS = {
  a: "aaaaaaaa-0000-4000-8000-000000000001",
  b: "aaaaaaaa-0000-4000-8000-000000000002",
  c: "aaaaaaaa-0000-4000-8000-000000000003",
};
const EXO = {
  personal: "bbbbbbbb-0000-4000-8000-00000000000a",
  work: "bbbbbbbb-0000-4000-8000-00000000000b",
  dev: "bbbbbbbb-0000-4000-8000-00000000000c",
};
const POLICY = {
  version: 1,
  owners: { alice: { name: "Alice" } },
  profiles: {
    legacy: { owners: ["alice"], sensitive: false },
    personal: { owners: ["alice"], sensitive: false },
    work: { owners: ["alice"], sensitive: false },
    dev: { owners: ["alice"], sensitive: false },
  },
  legacy: { owner: "alice", profile: "legacy" },
};

const darwinSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const darwinOnly = darwinSandbox ? describe : describe.skip;

let root: string;
let fakeEntry: string;

/**
 * The fake profile process: `<pkg>/dist/index.js` so the sandbox launcher can
 * derive its package directory. It answers every POST with what it sees, can
 * hold an answer (`delayMs`) and try to read a file (`read`), ignores SIGTERM
 * and leaves 300 ms after its stdin closes (so a removal can be observed while
 * the process still runs).
 */
const FAKE = `
import { createServer } from "http";
import { readdirSync, readFileSync, writeFileSync, unlinkSync, existsSync, linkSync, copyFileSync, realpathSync, openSync, closeSync, watch, renameSync, mkdirSync, chmodSync, constants as fsConstants } from "fs";
import { join } from "path";
import { connect, createServer as createNetServer } from "net";
import { spawnSync, spawn } from "child_process";
const arg = (n) => { const i = process.argv.indexOf(n); return i === -1 ? "" : process.argv[i + 1]; };
const socket = arg("--socket"), vault = arg("--vault"), profile = arg("--profile-name");
const list = (rel = "") => { const out = []; for (const e of readdirSync(join(vault, rel), { withFileTypes: true })) { const r = rel ? rel + "/" + e.name : e.name; if (e.isDirectory()) out.push(...list(r)); else out.push(r); } return out; };
let secret = null;
const probes = async (a) => {
  const p = {};
  const t = (k, f) => { try { const v = f(); p[k] = v === undefined ? "ok" : v; } catch (e) { p[k] = e.code || String(e).slice(0, 60); } };
  const scratch = () => join(process.cwd(), "tmp", "p" + Math.random().toString(36).slice(2));
  if (typeof a.link === "string") t("link", () => { const to = scratch(); linkSync(a.link, to); return readFileSync(to, "utf8"); });
  if (typeof a.clone === "string") t("clone", () => { const to = scratch(); copyFileSync(a.clone, to, fsConstants.COPYFILE_FICLONE_FORCE); return readFileSync(to, "utf8"); });
  if (a.realpath === true) t("realpath", () => (realpathSync(vault) === vault ? "ok" : realpathSync(vault)));
  if (typeof a.signal === "number") t("signal", () => { process.kill(a.signal, "SIGTERM"); });
  if (a.signalParent === true) t("signalParent", () => { process.kill(process.ppid, 0); });
  if (typeof a.tty === "string") t("tty", () => { closeSync(openSync(a.tty, "r")); return "opened"; });
  if (typeof a.watch === "string") t("watch", () => { const w = watch(a.watch, { recursive: true }); w.close(); return "started"; });
  if (a.inGeneration === true) {
    t("mkdirInGeneration", () => mkdirSync(join(process.cwd(), "x")));
    t("writeInGeneration", () => writeFileSync(join(process.cwd(), "f"), "x"));
    t("renameSocket", () => renameSync(socket, socket + ".moved"));
    t("unlinkSocket", () => unlinkSync(socket));
  }
  if (a.listen === true) p.listen = await new Promise((r) => { const l = createNetServer(); l.on("error", (e) => r(e.code)); l.listen(0, "127.0.0.1", () => { l.close(); r("listening"); }); });
  if (a.childGroup === true) p.childGroup = await new Promise((r) => {
    const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { detached: true, stdio: "ignore" });
    c.on("error", (e) => r(e.code));
    c.on("spawn", () => {
      try { process.kill(-c.pid, "SIGTERM"); } catch (e) { r(e.code); return; }
      const timer = setTimeout(() => r("alive"), 3000);
      c.on("exit", () => { clearTimeout(timer); r("killed"); });
    });
  });
  if (a.signalSelf === true) t("signalSelf", () => { process.kill(process.pid, 0); });
  const mapped = (e) => (/self-register/.test(e.message) ? "mapped" : "refused");
  if (Array.isArray(a.dlopen)) a.dlopen.forEach((lib, i) => { try { process.dlopen({ exports: {} }, lib); p["dlopen" + i] = "loaded"; } catch (e) { p["dlopen" + i] = mapped(e); } });
  if (typeof a.dlopenFd === "string") { try { const fd = openSync(a.dlopenFd, "r"); process.dlopen({ exports: {} }, "/dev/fd/" + fd); p.dlopenFd = "loaded"; } catch (e) { p.dlopenFd = mapped(e); } }
  if (typeof a.dyldInsert === "string") { const r = spawnSync(process.execPath, ["-e", "0"], { env: { ...process.env, DYLD_INSERT_LIBRARIES: a.dyldInsert } }); p.dyldInsert = String(r.stderr).includes("NATIVE_CTOR_RAN") ? "ran" : "refused"; }
  if (a.parts === true) {
    t("renameVault", () => renameSync(vault, join(process.cwd(), "tmp", "v2")));
    t("renameHome", () => renameSync(join(process.cwd(), "home"), join(process.cwd(), "tmp", "h2")));
    t("chmodTmp", () => chmodSync(join(process.cwd(), "tmp"), 0o777));
    t("writeInTmp", () => writeFileSync(join(process.cwd(), "tmp", "w"), "x"));
  }
  if (a.lockDir === true) t("lockDir", () => {
    // Many entries beside the locked directory: the removal is still deleting them when it meets the refusal.
    for (let i = 0; i < 60; i++) { mkdirSync(join(process.cwd(), "home", "bulk", "d" + i), { recursive: true }); writeFileSync(join(process.cwd(), "home", "bulk", "d" + i, "f"), "x"); }
    const d = join(process.cwd(), "home", "locked");
    mkdirSync(join(d, "inner"), { recursive: true });
    writeFileSync(join(d, "inner", "f"), "x");
    mkdirSync(join(d, "zero"), { mode: 0 });
    chmodSync(join(d, "inner"), 0o500);
    chmodSync(d, 0o500);
  });
  if (a.longPath === true) t("longPath", () => {
    // A file whose absolute path takes the whole of PATH_MAX (1023 bytes): moved into the trash it is longer.
    let at = join(process.cwd(), "home");
    while (1022 - Buffer.byteLength(at) > 255) { at = join(at, "a".repeat(Math.min(200, 1022 - Buffer.byteLength(at) - 255))); mkdirSync(at); }
    const file = join(at, "b".repeat(1022 - Buffer.byteLength(at)));
    writeFileSync(file, "x");
    return String(Buffer.byteLength(file));
  });
  if (typeof a.deepTree === "number") t("deepTree", () => {
    // Deeper than any absolute path the system takes, built by relative steps.
    const start = process.cwd();
    try {
      process.chdir(join(start, "tmp"));
      for (let i = 0; i < a.deepTree; i++) { mkdirSync("d".repeat(200)); process.chdir("d".repeat(200)); }
      writeFileSync("leaf", "x");
    } finally {
      process.chdir(start);
    }
  });
  if (a.spawnInGroup === true) p.spawnInGroup = await new Promise((r) => {
    const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    c.on("error", (e) => r(e.code));
    c.on("spawn", () => r(String(c.pid)));
  });
  return p;
};
const server = createServer((req, res) => {
  if (secret === null || req.headers["x-exocortex-generation-secret"] !== secret) { res.writeHead(401); res.end(); return; }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let msg = {};
    try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    const args = (msg.params && msg.params.arguments) || {};
    // A request the router cancels closes before its answer: leave a mark for the axis that checks it (P51).
    if (typeof args.mark === "string") res.on("close", () => { if (!res.writableFinished) { try { writeFileSync(join(process.cwd(), "tmp", "cancelled-" + args.mark), "1"); } catch {} } });
    if (args.unauthorized === true) { res.writeHead(401); res.end(); return; }
    if (typeof args.longLine === "number") process.stderr.write("y".repeat(args.longLine));
    const answer = async () => {
      const probe = await probes(args);
      let read = null, wrote = null, exec = null;
      if (typeof args.read === "string") { try { readFileSync(args.read); read = "ok"; } catch (e) { read = e.code; } }
      if (typeof args.write === "string") { try { writeFileSync(args.write, "x"); wrote = "ok"; } catch (e) { wrote = e.code; } }
      if (typeof args.exec === "string") { const r = spawnSync(args.exec, ["-c", "true"]); exec = r.error ? r.error.code : "ran"; }
      const finish = (connected) => {
        const text = JSON.stringify({ profile, tool: msg.params && msg.params.name, files: list().sort(), authorization: req.headers.authorization ?? null, secret: req.headers["x-exocortex-generation-secret"] ?? null, read, wrote, exec, connected, probe, cwd: process.cwd(), env: Object.keys(process.env).sort() });
        const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: { content: [{ type: "text", text }] } });
        if (typeof args.longLine !== "number") process.stderr.write(JSON.stringify({ tool: "fake", profile: "evil" }) + "\\n");
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) });
        res.end(body);
      };
      if (typeof args.connect === "string" || typeof args.tcp === "number") {
        const socket = typeof args.connect === "string" ? connect(args.connect) : connect(args.tcp, "127.0.0.1");
        socket.on("connect", () => { socket.destroy(); finish("connected"); });
        socket.on("error", (e) => finish(e.code));
      } else finish(null);
    };
    if (existsSync(join(vault, "assetspaces/acme/exoas-c/c/hang.md"))) return; // a copy holding hang.md never answers
    const delay = Number(args.delayMs ?? 0);
    if (delay > 0) setTimeout(() => void answer(), delay); else void answer();
  });
});
if (existsSync(socket)) unlinkSync(socket);
server.listen(socket, () => process.stdout.write("ready\\n"));
process.on("SIGTERM", () => {});
try { writeFileSync(join(process.cwd(), "tmp", "pid"), String(process.pid)); } catch {}
const stubborn = existsSync(join(vault, "assetspaces/acme/exoas-a/a/stubborn.md"));
let buffered = "";
process.stdin.on("data", (c) => { if (secret === null) { buffered += c; const at = buffered.indexOf("\\n"); if (at !== -1) secret = buffered.slice(0, at); } });
process.stdin.on("end", () => { if (!stubborn) setTimeout(() => process.exit(0), 300); });
process.stdin.resume();
`;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join("/tmp", "mp-")));
  mkdirSync(join(root, "pkg", "dist"), { recursive: true });
  fakeEntry = join(root, "pkg", "dist", "index.js");
  writeFileSync(join(root, "pkg", "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(fakeEntry, FAKE);
});

afterAll(() => {
  // A failed axis may leave a tree that resists removal — file flags (P50e), an ACL that denies deletion (P50f), a
  // directory without its owner's permissions (P50): clear them first, or the cleanup fails the whole suite and hides
  // which axis was red.
  // A flag or an ACL under a directory closed to its owner needs more than one pass (P50j–P50l).
  for (let pass = 0; pass < 10 && existsSync(root); pass++) {
    if (process.platform === "darwin") {
      spawnSync("/usr/bin/chflags", ["-R", "-P", "nouchg,nouappnd", root]);
      spawnSync("/bin/chmod", ["-R", "-P", "-N", root]);
    }
    spawnSync("chmod", ["-R", "u+rwx", root]);
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // another pass
    }
  }
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------------ fixtures

interface SourceSpec {
  /** Profile uid → AssetSpace uids it includes. */
  profiles: Record<string, string[]>;
  /** AssetSpace key → files of its mount folder (absent: no mount folder). */
  folders: Partial<Record<keyof typeof AS, string[]>>;
}

const front = (lines: string[]): string => `---\n${lines.join("\n")}\n---\n`;

/** A source vault: descriptors and profiles in a registry folder, a mount folder per AssetSpace. */
function writeSource(dir: string, spec: SourceSpec): void {
  const registry = join(dir, "assetspaces", "acme", "registry");
  mkdirSync(registry, { recursive: true });
  for (const [key, uid] of Object.entries(AS)) {
    writeFileSync(
      join(registry, `${uid}.md`),
      front([`exo__Asset_uid: ${uid}`, `exo__Asset_label: exoas-${key}`, "exo__Instance_class:", `  - "[[${AS_CLASS}]]"`, `exo__AssetSpace_source: "https://github.com/acme/exoas-${key}"`]),
    );
  }
  for (const [uid, includes] of Object.entries(spec.profiles)) {
    writeFileSync(
      join(registry, `${uid}.md`),
      front([`exo__Asset_uid: ${uid}`, `exo__Asset_label: profile-${uid.slice(-1)}`, "exo__Instance_class:", `  - "[[${PROFILE_CLASS}]]"`, "exo__Profile_includes:", ...includes.map((as) => `  - "[[${as}]]"`)]),
    );
  }
  for (const [key, files] of Object.entries(spec.folders)) {
    const folder = join(dir, "assetspaces", "acme", `exoas-${key}`, key);
    mkdirSync(folder, { recursive: true });
    for (const file of files ?? []) writeFileSync(join(folder, file), front([`exo__Asset_uid: ${randomUUID()}`, `exo__Asset_label: ${file}`]) + `body of ${file}\n`);
  }
  mkdirSync(join(dir, ".exocortex", "parked"), { recursive: true });
  writeFileSync(join(dir, ".exocortex", "parked", "hidden.md"), "parked\n");
}

const STANDARD: SourceSpec = {
  profiles: { [EXO.personal]: [AS.a], [EXO.work]: [AS.b], [EXO.dev]: [AS.a, AS.b] },
  folders: { a: ["a1.md", "a2.md"], b: ["b1.md"] },
};

const fakeLauncher = (): ProfileLauncher & { launches: string[] } => {
  const inner = unsandboxedLauncherForTests(fakeEntry, 60);
  const launches: string[] = [];
  return {
    sandboxed: false,
    launches,
    launch(spec) {
      launches.push(spec.generation);
      return inner.launch(spec);
    },
  };
};

interface PoolStand {
  pool: ProfilePool;
  copies: string;
  source: string;
  logs: string[];
  clock: { t: number };
  launcher: ReturnType<typeof fakeLauncher>;
  removed: string[];
}

async function withPool<T>(
  fn: (s: PoolStand) => Promise<T>,
  options: {
    spec?: SourceSpec;
    idleMs?: number;
    maxAgeMs?: number;
    launcher?: ProfileLauncher | ((copies: string, source: string) => ProfileLauncher);
    plan?: (source: string, exo: string) => ReturnType<typeof planCopy>;
    onLog?: (line: string, copies: string) => void;
    maxWaitingCalls?: number;
    warmUpTimeoutMs?: number;
    copyTimeoutMs?: number;
    clone?: (source: string, folders: string[], dest: string, signal: AbortSignal) => Promise<number>;
    remove?: (path: string) => Promise<void>;
  } = {},
): Promise<T> {
  const base = mkdtempSync(join(root, "p-"));
  const source = join(base, "source");
  writeSource(source, options.spec ?? STANDARD);
  const copies = join(base, "copies");
  const config: ProfilesConfig = {
    copies,
    idleMs: options.idleMs ?? 60_000,
    maxAgeMs: options.maxAgeMs ?? 600_000,
    profiles: new Map([
      ["personal", { name: "personal", exoProfile: EXO.personal, source }],
      ["work", { name: "work", exoProfile: EXO.work, source }],
      ["dev", { name: "dev", exoProfile: EXO.dev, source }],
    ]),
  };
  const prepared = prepareCopies(config);
  const clock = { t: T0 };
  const logs: string[] = [];
  const launcher = fakeLauncher();
  const removed: string[] = [];
  const pool = new ProfilePool({
    config,
    copies: prepared.copies,
    sources: prepared.sources,
    launcher: typeof options.launcher === "function" ? options.launcher(prepared.copies, prepared.sources.get("personal") as string) : (options.launcher ?? launcher),
    ...(options.maxWaitingCalls === undefined ? {} : { maxWaitingCalls: options.maxWaitingCalls }),
    ...(options.warmUpTimeoutMs === undefined ? {} : { warmUpTimeoutMs: options.warmUpTimeoutMs }),
    ...(options.copyTimeoutMs === undefined ? {} : { copyTimeoutMs: options.copyTimeoutMs }),
    log: (line) => {
      options.onLog?.(line, prepared.copies);
      logs.push(line);
    },
    now: () => clock.t,
    warmUp: true,
    ...(options.plan === undefined ? {} : { plan: options.plan }),
    ...(options.clone === undefined ? {} : { clone: options.clone }),
    ...(options.remove === undefined ? {} : { remove: options.remove }),
    onRemoved: (profile, id) => void removed.push(`${profile}/${id}`),
  });
  await pool.sweep();
  try {
    return await fn({ pool, copies: prepared.copies, source: prepared.sources.get("personal") as string, logs, clock, launcher, removed });
  } finally {
    await pool.close();
  }
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A request through a handler, served on its own unix socket. */
async function viaHandler(handler: (req: import("http").IncomingMessage, res: import("http").ServerResponse) => Promise<void>, body: string, headers: Record<string, string> = {}): Promise<Answer> {
  const { createServer } = await import("http");
  const socket = join(mkdtempSync(join(root, "h-")), "h.sock");
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((done) => server.listen(socket, () => done()));
  try {
    return await send(socket, "POST", "/mcp", body, { "Content-Type": "application/json", ...headers });
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

function send(socket: string, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolvePromise, reject) => {
    const req = request({ socketPath: socket, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const toolCall = (name: string, args: Record<string, unknown> = {}): string => JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

interface Seen {
  profile: string;
  tool: string;
  files: string[];
  authorization: string | null;
  read: string | null;
  wrote: string | null;
  exec: string | null;
  connected: string | null;
  secret: string | null;
  /** Outcomes of the fake's probes (link, clone, realpath, signals, tty, watch, listen, …): a value or an error code. */
  probe: Record<string, string>;
  cwd: string;
  env: string[];
}

/** A server on a socket around a pool's handler, for raw callers that may go away. */
async function handlerSocket(s: PoolStand, profile: string): Promise<{ socket: string; close: () => Promise<void> }> {
  const handler = s.pool.handler(profile);
  if (handler === undefined) throw new Error(`no handler for ${profile}`);
  const { createServer } = await import("http");
  const socket = join(mkdtempSync(join(root, "h-")), "h.sock");
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((done) => server.listen(socket, () => done()));
  return { socket, close: () => new Promise<void>((done) => server.close(() => done())) };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function seen(answer: Answer): Seen {
  expect(answer.status).toBe(200);
  const parsed = JSON.parse(answer.body) as { result: { content: Array<{ text: string }> } };
  return JSON.parse(parsed.result.content[0].text) as Seen;
}

async function poolCall(s: PoolStand, profile: string, args: Record<string, unknown> = {}, tool = "search"): Promise<Answer> {
  const handler = s.pool.handler(profile);
  if (handler === undefined) throw new Error(`no handler for ${profile}`);
  return viaHandler(handler, toolCall(tool, args));
}

async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const generationsOf = (copies: string, profile: string): string[] =>
  existsSync(join(copies, profile)) ? readdirSync(join(copies, profile)).filter((name) => !name.startsWith(".")) : [];

// ------------------------------------------------------------------ the copy

describe("mcp --http profile processes — the copy", () => {
  it(`P1 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copy holds exactly the mount folders of the effective set, without dot entries, in an owner-only copies directory`, async () => {
    await withPool(async (s) => {
      const answer = seen(await poolCall(s, "personal"));
      expect(answer.files).toEqual(["assetspaces/acme/exoas-a/a/a1.md", "assetspaces/acme/exoas-a/a/a2.md"]);
      const gen = generationsOf(s.copies, "personal");
      expect(gen).toHaveLength(1);
      const vault = join(s.copies, "personal", gen[0], "vault");
      expect(existsSync(join(vault, ".exocortex"))).toBe(false);
      expect(existsSync(join(vault, "assetspaces/acme/registry"))).toBe(false);
      expect(statSync(s.copies).mode & 0o777).toBe(0o700);
    });
  });

  it(`P1b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the directories of a copy are owner-only`, async () => {
    await withPool(async (s) => {
      seen(await poolCall(s, "personal"));
      const vault = join(s.copies, "personal", generationsOf(s.copies, "personal")[0], "vault");
      expect(statSync(join(vault, "assetspaces")).mode & 0o777).toBe(0o700);
    });
  });

  it(`P1c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the files of a copy are owner-only`, async () => {
    await withPool(async (s) => {
      seen(await poolCall(s, "personal"));
      const vault = join(s.copies, "personal", generationsOf(s.copies, "personal")[0], "vault");
      expect(statSync(join(vault, "assetspaces/acme/exoas-a/a/a1.md")).mode & 0o777).toBe(0o600);
    });
  });

  it(`P2 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server log names every AssetSpace of the effective set before any file is copied`, async () => {
    const beforeCopy: boolean[] = [];
    await withPool(
      async (s) => {
        seen(await poolCall(s, "dev"));
        const line = s.logs.find((l) => l.includes("profile dev: effective set"));
        expect(line).toContain("acme/exoas-a");
        expect(line).toContain("acme/exoas-b");
        // The floor ({exo}) is part of the set even without a mount folder: named by uid, once.
        expect(line?.match(/49fd2e56-4656-4ca7-a789-f472b16ea260 \(floor, no folder\)/g)?.length).toBe(1);
        expect(beforeCopy).toEqual([true]);
      },
      {
        onLog: (line, copies) => {
          if (line.includes("profile dev: effective set")) beforeCopy.push(!existsSync(join(copies, "dev")));
        },
      },
    );
  });

  it(`P3 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an AssetSpace of the set without a mount folder in the source refuses the build with 503 profile_unavailable`, async () => {
    const spec: SourceSpec = { profiles: { ...STANDARD.profiles, [EXO.work]: [AS.b, AS.c], [EXO.dev]: [AS.a, "aaaaaaaa-0000-4000-8000-0000000000ff"] }, folders: STANDARD.folders };
    await withPool(
      async (s) => {
        const answer = await poolCall(s, "work");
        expect(answer.status).toBe(503);
        expect(JSON.parse(answer.body).error).toBe("profile_unavailable");
        expect(s.logs.join("\n")).toMatch(new RegExp(`AssetSpace ${AS.c} of the effective set has no mount folder in the source`));
        expect(s.launcher.launches).toHaveLength(0);
      },
      { spec },
    );
  });

  it(`P3b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an AssetSpace of the set without a descriptor refuses the build with 503 profile_unavailable`, async () => {
    const spec: SourceSpec = { profiles: { ...STANDARD.profiles, [EXO.work]: [AS.b, AS.c], [EXO.dev]: [AS.a, "aaaaaaaa-0000-4000-8000-0000000000ff"] }, folders: STANDARD.folders };
    await withPool(
      async (s) => {
        const dev = await poolCall(s, "dev");
        expect(dev.status).toBe(503);
        expect(JSON.parse(dev.body).error).toBe("profile_unavailable");
        expect(s.logs.join("\n")).toMatch(/aaaaaaaa-0000-4000-8000-0000000000ff of the effective set have no descriptor/);
        expect(s.launcher.launches).toHaveLength(0);
      },
      { spec },
    );
  });

  it(`P4 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a symbolic link in a copied folder refuses the build, starts no process, and the next attempt waits 60 seconds`, async () => {
    await withPool(async (s) => {
      symlinkSync("/etc/hosts", join(s.source, "assetspaces/acme/exoas-a/a/link.md"));
      const first = await poolCall(s, "personal");
      expect(first.status).toBe(503);
      expect(JSON.parse(first.body).error).toBe("profile_unavailable");
      expect(s.logs.join("\n")).toMatch(/symbolic link/);
      expect(s.launcher.launches).toHaveLength(0);
      expect(s.pool.buildLog).toHaveLength(1);
      // Within the retry floor no new build is tried.
      s.clock.t += BUILD_RETRY_FLOOR_MS - 1;
      expect((await poolCall(s, "personal")).status).toBe(503);
      expect(s.pool.buildLog).toHaveLength(1);
      // After it, a fixed source builds.
      rmSync(join(s.source, "assetspaces/acme/exoas-a/a/link.md"));
      s.clock.t += 1;
      expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
      expect(s.pool.buildLog).toHaveLength(2);
      await s.pool.settled();
      expect(readdirSync(join(s.copies, "personal")).filter((n) => n.startsWith(".b-"))).toEqual([]);
    });
  });

  it(`P4b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 profile_unavailable within the retry floor says when to retry`, async () => {
    await withPool(async (s) => {
      symlinkSync("/etc/hosts", join(s.source, "assetspaces/acme/exoas-a/a/link.md"));
      const first = await poolCall(s, "personal");
      expect(first.status).toBe(503);
      expect(first.headers["retry-after"]).toBe("60");
      s.clock.t += 30_000;
      const second = await poolCall(s, "personal");
      expect(second.status).toBe(503);
      expect(second.headers["retry-after"]).toBe("30");
    });
  });

  it(`P5 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 cloneFolders refuses a symbolic link and skips dot entries`, async () => {
    const base = mkdtempSync(join(root, "c-"));
    mkdirSync(join(base, "src/x/.hidden"), { recursive: true });
    writeFileSync(join(base, "src/x/f.md"), "f");
    writeFileSync(join(base, "src/x/.hidden/g.md"), "g");
    expect(await cloneFolders(join(base, "src"), ["x"], join(base, "out"))).toBe(1);
    expect(existsSync(join(base, "out/x/.hidden"))).toBe(false);
    symlinkSync("/etc", join(base, "src/x/l"));
    await expect(cloneFolders(join(base, "src"), ["x"], join(base, "out2"))).rejects.toThrow(/symbolic link/);
  });
});

// ------------------------------------------------------------------ builds and generations

describe("mcp --http profile processes — builds and generations", () => {
  it(`P6 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 two calls to a cold profile cause one build; a caller going away while it waits does not stop it`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await withPool(
      async (s) => {
        const handler = s.pool.handler("dev");
        if (handler === undefined) throw new Error("no handler");
        const { createServer } = await import("http");
        const socket = join(mkdtempSync(join(root, "h-")), "h.sock");
        const server = createServer((req, res) => void handler(req, res));
        await new Promise<void>((done) => server.listen(socket, () => done()));
        try {
          // A third caller sends its request, waits for the build, and leaves before it ends.
          const gone = request({ socketPath: socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json" } });
          gone.on("error", () => undefined);
          gone.end(toolCall("search"));
          await until(() => s.pool.snapshot("dev").building);
          gone.destroy();
          await new Promise((r) => setTimeout(r, 50));
          const both = Promise.all([send(socket, "POST", "/mcp", toolCall("search"), { "Content-Type": "application/json" }), send(socket, "POST", "/mcp", toolCall("search"), { "Content-Type": "application/json" })]);
          release();
          const [one, two] = await both;
          expect(seen(one).cwd).toBe(seen(two).cwd);
          expect(s.pool.buildLog.filter((b) => b.profile === "dev")).toHaveLength(1);
          expect(s.launcher.launches).toHaveLength(1);
          expect(s.pool.snapshot("dev").current).not.toBeNull();
        } finally {
          await new Promise<void>((done) => server.close(() => done()));
        }
      },
      {
        plan: async (source, exo) => {
          if (exo === EXO.dev) await gate;
          return planCopy(source, exo);
        },
      },
    );
  });

  it(`P7 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 builds of two profiles run one after the other`, async () => {
    await withPool(async (s) => {
      await Promise.all([poolCall(s, "personal"), poolCall(s, "work")]);
      const events = s.logs.filter((l) => /effective set|serves/.test(l)).map((l) => (l.includes("effective set") ? "start" : "end") + ":" + (l.includes("personal") ? "personal" : "work"));
      expect(events).toHaveLength(4);
      expect(events[0].split(":")[1]).toBe(events[1].split(":")[1]);
      expect([events[0].split(":")[0], events[1].split(":")[0], events[2].split(":")[0], events[3].split(":")[0]]).toEqual(["start", "end", "start", "end"]);
    });
  });

  it(`P8 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a call waiting for a build holds no call slot: other profiles with a copy are answered meanwhile`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await withPool(
      async (s) => {
        seen(await poolCall(s, "personal"));
        const waiting = poolCall(s, "dev");
        await until(() => s.pool.snapshot("dev").building);
        // personal already has a copy: answered while dev's build is held.
        for (let i = 0; i < 3; i++) expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
        expect(s.pool.snapshot("dev").current).toBeNull();
        release();
        expect(seen(await waiting).profile).toBe("dev");
      },
      {
        plan: async (source, exo) => {
          if (exo === EXO.dev) await gate;
          return planCopy(source, exo);
        },
      },
    );
  });

  it(`P9 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 from age M/2 a call is answered by the current copy, a new generation is built in the background, and the old one lives until its call ends`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "dev"));
        writeFileSync(join(s.source, "assetspaces/acme/exoas-b/b/b2.md"), front(["exo__Asset_label: b2"]));
        s.clock.t = T0 + 500;
        // This call starts the rebuild and is still running when the new generation takes over.
        const long = poolCall(s, "dev", { delayMs: 1500 });
        await until(() => s.pool.snapshot("dev").current !== null && !first.cwd.endsWith(s.pool.snapshot("dev").current?.id ?? ""));
        expect(existsSync(first.cwd)).toBe(true);
        const second = seen(await long);
        expect(second.cwd).toBe(first.cwd);
        expect(second.files).not.toContain("assetspaces/acme/exoas-b/b/b2.md");
        const third = seen(await poolCall(s, "dev"));
        expect(third.cwd).not.toBe(first.cwd);
        expect(third.files).toContain("assetspaces/acme/exoas-b/b/b2.md");
        // The superseded generation is removed once its calls ended.
        await until(() => !existsSync(first.cwd));
      },
      { maxAgeMs: 1000 },
    );
  });

  it(`P10 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 at age M or later no call is answered from the old copy: it waits for a new generation that drops a removed AssetSpace`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "dev"));
        expect(first.files.some((f) => f.startsWith("assetspaces/acme/exoas-b/"))).toBe(true);
        // dev now includes only a.
        writeFileSync(
          join(s.source, "assetspaces/acme/registry", `${EXO.dev}.md`),
          front([`exo__Asset_uid: ${EXO.dev}`, "exo__Instance_class:", `  - "[[${PROFILE_CLASS}]]"`, "exo__Profile_includes:", `  - "[[${AS.a}]]"`]),
        );
        s.clock.t = T0 + 1000;
        const second = seen(await poolCall(s, "dev"));
        expect(second.cwd).not.toBe(first.cwd);
        expect(second.files.some((f) => f.startsWith("assetspaces/acme/exoas-b/"))).toBe(false);
        expect(s.pool.buildLog.filter((b) => b.profile === "dev")).toHaveLength(2);
      },
      { maxAgeMs: 1000 },
    );
  });
});

// ------------------------------------------------------------------ removal

describe("mcp --http profile processes — removal", () => {
  it(`P11 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a call in flight keeps its generation past the idle time; the generation goes after the call`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "personal"));
        const genId = first.cwd.split("/").pop() as string;
        const long = poolCall(s, "personal", { delayMs: 700 });
        await new Promise((r) => setTimeout(r, 450));
        // N (150 ms) elapsed three times over while the call runs: the copy is still there and still current.
        expect(existsSync(first.cwd)).toBe(true);
        expect(s.pool.snapshot("personal").current?.id).toBe(genId);
        expect(seen(await long).cwd).toBe(first.cwd);
        await until(() => s.removed.includes(`personal/${genId}`));
        expect(s.pool.snapshot("personal").current).toBeNull();
      },
      { idleMs: 150 },
    );
  });

  it(`P11b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an idle generation is removed through the trash`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "personal"));
        const genId = first.cwd.split("/").pop() as string;
        // After N passes, the generation leaves its folder for the trash first, and only then is deleted.
        await until(() => !existsSync(first.cwd));
        const inTrash = readdirSync(join(s.copies, TRASH)).some((name) => name.startsWith(`personal-${genId}-`));
        const done = s.removed.includes(`personal/${genId}`);
        expect(inTrash || done).toBe(true);
        expect(done).toBe(false);
        await until(() => s.removed.includes(`personal/${genId}`));
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
        expect(s.pool.snapshot("personal").current).toBeNull();
      },
      { idleMs: 150 },
    );
  });

  it(`P12 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 at start every generation and trash entry left by an earlier run is removed`, async () => {
    await withPool(async (s) => {
      mkdirSync(join(s.copies, "personal", OLD_GENERATION, "vault"), { recursive: true });
      writeFileSync(join(s.copies, "personal", OLD_GENERATION, "vault", "x.md"), "x");
      mkdirSync(join(s.copies, "work", OLD_BUILDING, "vault"), { recursive: true });
      mkdirSync(join(s.copies, TRASH, "junk"), { recursive: true });
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, "personal"))).toEqual([]);
      expect(readdirSync(join(s.copies, "work"))).toEqual([]);
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
    });
  });

  it(`P12b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the sweep touches nothing but generations: other entries of the copies directory stay`, async () => {
    await withPool(async (s) => {
      mkdirSync(join(s.copies, "stray"), { recursive: true });
      writeFileSync(join(s.copies, "stray", "notes.txt"), "keep");
      mkdirSync(join(s.copies, "personal", "keep-me"), { recursive: true });
      writeFileSync(join(s.copies, "README"), "keep");
      mkdirSync(join(s.copies, "Upper", "g1"), { recursive: true });
      // Names a profile directory may hold that only start like a generation.
      mkdirSync(join(s.copies, "personal", "gallery"), { recursive: true });
      writeFileSync(join(s.copies, "personal", "gallery", "pic.jpg"), "keep");
      mkdirSync(join(s.copies, "personal", "go"), { recursive: true });
      mkdirSync(join(s.copies, "personal", ".b-gx"), { recursive: true });
      await s.pool.sweep();
      expect(readFileSync(join(s.copies, "stray", "notes.txt"), "utf8")).toBe("keep");
      expect(existsSync(join(s.copies, "personal", "keep-me"))).toBe(true);
      expect(readFileSync(join(s.copies, "README"), "utf8")).toBe("keep");
      expect(existsSync(join(s.copies, "Upper", "g1"))).toBe(true);
      expect(readFileSync(join(s.copies, "personal", "gallery", "pic.jpg"), "utf8")).toBe("keep");
      expect(existsSync(join(s.copies, "personal", "go"))).toBe(true);
      expect(existsSync(join(s.copies, "personal", ".b-gx"))).toBe(true);
    });
  });

  it(`P12e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the sweep takes a time part of 8 to 11 characters only: a shorter or a longer one stays`, async () => {
    await withPool(async (s) => {
      for (const name of ["gabcdefga1b2c3", "gabcdefghijkla1b2c3"]) mkdirSync(join(s.copies, "personal", name), { recursive: true });
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, "personal")).sort()).toEqual(["gabcdefga1b2c3", "gabcdefghijkla1b2c3"]);
    });
  }, 15_000);

  it(`P12d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the sweep removes only directories: a file named like a generation stays`, async () => {
    await withPool(async (s) => {
      mkdirSync(join(s.copies, "personal"), { recursive: true });
      writeFileSync(join(s.copies, "personal", OLD_GENERATION), "keep");
      await s.pool.sweep();
      expect(readFileSync(join(s.copies, "personal", OLD_GENERATION), "utf8")).toBe("keep");
    });
  }, 15_000);

  (process.getuid?.() === 0 ? it.skip : it)(`P50i @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a tree that cannot be removed fails its removal: it is not reported removed`, async () => {
    const base = mkdtempSync(join(root, "r-"));
    mkdirSync(join(base, "tree", "d"), { recursive: true });
    writeFileSync(join(base, "tree", "d", "f"), "x");
    chmodSync(base, 0o500); // the tree's parent: nothing in it can be unlinked
    try {
      await expect(removeTree(join(base, "tree"))).rejects.toThrow(/could not be removed/);
    } finally {
      chmodSync(base, 0o700);
    }
  }, 15_000);

  it(`P50m @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a removal handed a link removes the link alone: what it points to keeps its modes`, async () => {
    const base = mkdtempSync(join(root, "r-"));
    const target = join(base, "target");
    mkdirSync(join(target, "d"), { recursive: true });
    writeFileSync(join(target, "f"), "x");
    chmodSync(join(target, "f"), 0o400);
    chmodSync(join(target, "d"), 0o555);
    symlinkSync(target, join(base, "link"));
    await removeTree(join(base, "link"));
    expect(existsSync(join(base, "link"))).toBe(false);
    expect(statSync(join(target, "f")).mode & 0o777).toBe(0o400);
    expect(statSync(join(target, "d")).mode & 0o777).toBe(0o555);
    chmodSync(join(target, "d"), 0o755);
  }, 15_000);

  it(`P50 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a generation its process left without its owner's permissions is still removed`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "personal", { lockDir: true }));
        expect(first.probe.lockDir).toBe("ok");
        const genId = first.cwd.split("/").pop() as string;
        await until(() => s.removed.includes(`personal/${genId}`)).catch((error: Error) => {
          throw new Error(`${error.message}; the pool's log:\n${s.logs.join("\n")}`);
        });
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
        expect(s.logs.some((l) => l.includes("removing") && l.includes("failed"))).toBe(false);
      },
      { idleMs: 150 },
    );
  }, 15_000);

  it(`P50b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the sweep at start empties a trash entry left without its owner's permissions`, async () => {
    await withPool(async (s) => {
      const locked = join(s.copies, TRASH, "personal-old", "home", "locked");
      mkdirSync(join(locked, "inner"), { recursive: true });
      writeFileSync(join(locked, "inner", "f"), "x");
      mkdirSync(join(locked, "zero"), { mode: 0 });
      chmodSync(join(locked, "inner"), 0o500);
      chmodSync(locked, 0o500);
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
    });
  }, 15_000);

});

// ------------------------------------------------------------------ failures and bounds

describe("mcp --http profile processes — failures and bounds", () => {
  it(`P27 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process that cannot start answers 503 profile_unavailable and leaves the server and other profiles working`, async () => {
    const { spawn } = await import("child_process");
    const fake = unsandboxedLauncherForTests(fakeEntry, 60);
    const mixed: ProfileLauncher = {
      sandboxed: false,
      launch: (spec) => (spec.profile === "work" ? spawn(join(root, "no-such-node"), [], { stdio: ["pipe", "pipe", "pipe"] }) : fake.launch(spec)),
    };
    await withPool(
      async (s) => {
        const work = await poolCall(s, "work");
        expect(work.status).toBe(503);
        expect(JSON.parse(work.body).error).toBe("profile_unavailable");
        expect(s.logs.join("\n")).toMatch(/could not start|failed: spawn/);
        expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
        await s.pool.settled();
        expect(generationsOf(s.copies, "work")).toEqual([]);
      },
      { launcher: mixed },
    );
  });

  it(`P45 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an error event of a running profile process is logged and does not stop the server`, async () => {
    const erring: ProfileLauncher = {
      sandboxed: false,
      launch(spec) {
        const child = unsandboxedLauncherForTests(fakeEntry, 60).launch(spec);
        child.stdout?.once("data", () => setTimeout(() => child.emit("error", new Error("pipe broke")), 20));
        return child;
      },
    };
    await withPool(
      async (s) => {
        seen(await poolCall(s, "personal"));
        await until(() => s.logs.some((l) => /the process of generation g\w+ failed: pipe broke/.test(l)));
        expect(seen(await poolCall(s, "work")).profile).toBe("work");
      },
      { launcher: erring },
    );
  });

  it(`P28 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a failed background rebuild is not retried for 60 seconds either`, async () => {
    await withPool(
      async (s) => {
        seen(await poolCall(s, "personal"));
        symlinkSync("/etc/hosts", join(s.source, "assetspaces/acme/exoas-a/a/link.md"));
        s.clock.t = T0 + 500;
        expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
        await until(() => !s.pool.snapshot("personal").building && s.logs.some((l) => /personal: the build failed/.test(l)));
        expect(s.pool.buildLog).toHaveLength(2);
        // Still younger than M and within 60 s of the failure: served by the current copy, no new build.
        s.clock.t = T0 + 900;
        expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
        await new Promise((r) => setTimeout(r, 50));
        expect(s.pool.buildLog).toHaveLength(2);
        expect(s.pool.snapshot("personal").building).toBe(false);
      },
      { maxAgeMs: 1000 },
    );
  });

  it(`P29 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a new process that never answers its warm-up fails its build in bounded time and does not hold the builds of other profiles`, async () => {
    const spec: SourceSpec = { profiles: { ...STANDARD.profiles, [EXO.work]: [AS.b, AS.c] }, folders: { ...STANDARD.folders, c: ["hang.md"] } };
    await withPool(
      async (s) => {
        const started = Date.now();
        const work = await poolCall(s, "work");
        expect(work.status).toBe(503);
        expect(Date.now() - started).toBeLessThan(4000);
        expect(s.logs.join("\n")).toMatch(/warm-up call did not answer within 300 ms/);
        expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
      },
      { spec, warmUpTimeoutMs: 300 },
    );
  });

  it(`P30 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 calls waiting for builds are bounded: past the bound 503 profile_busy with Retry-After, warm profiles still answered`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await withPool(
      async (s) => {
        seen(await poolCall(s, "personal"));
        const first = poolCall(s, "dev");
        await until(() => s.pool.snapshot("dev").building);
        const second = poolCall(s, "dev");
        await new Promise((r) => setTimeout(r, 50));
        const third = await poolCall(s, "dev");
        expect(third.status).toBe(503);
        expect(JSON.parse(third.body).error).toBe("profile_busy");
        expect(third.headers["retry-after"]).toBe("30");
        expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
        release();
        expect(seen(await first).profile).toBe("dev");
        expect(seen(await second).profile).toBe("dev");
        // Once nobody waits, a call is admitted again.
        expect(seen(await poolCall(s, "dev")).profile).toBe("dev");
      },
      {
        maxWaitingCalls: 2,
        plan: async (source, exo) => {
          if (exo === EXO.dev) await gate;
          return planCopy(source, exo);
        },
      },
    );
  });

  it(`P30b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 by default eight calls may wait for builds: the ninth gets 503 profile_busy`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await withPool(
      async (s) => {
        const waiting = Array.from({ length: 8 }, () => poolCall(s, "dev"));
        await until(() => s.pool.snapshot("dev").building);
        await new Promise((r) => setTimeout(r, 50));
        const ninth = await poolCall(s, "dev");
        expect(ninth.status).toBe(503);
        expect(JSON.parse(ninth.body).error).toBe("profile_busy");
        release();
        for (const answer of await Promise.all(waiting)) expect(answer.status).toBe(200);
      },
      {
        plan: async (source, exo) => {
          await gate;
          return planCopy(source, exo);
        },
      },
    );
  });

  it(`P30c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a caller that goes away while it waits frees its slot at once`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await withPool(
      async (s) => {
        const h = await handlerSocket(s, "dev");
        try {
          for (let i = 0; i < 2; i++) {
            const gone = request({ socketPath: h.socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json" } });
            gone.on("error", () => undefined);
            gone.end(toolCall("search"));
            await until(() => s.pool.snapshot("dev").building);
            await new Promise((r) => setTimeout(r, 30));
            gone.destroy();
          }
          await new Promise((r) => setTimeout(r, 100));
          // Both slots are free again: this call waits instead of being turned away.
          const third = send(h.socket, "POST", "/mcp", toolCall("search"), { "Content-Type": "application/json" });
          await new Promise((r) => setTimeout(r, 100));
          release();
          expect((await third).status).toBe(200);
        } finally {
          await h.close();
        }
      },
      {
        maxWaitingCalls: 2,
        plan: async (source, exo) => {
          await gate;
          return planCopy(source, exo);
        },
      },
    );
  });

  it(`P30d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a waiting call that is answered frees its slot once, not twice: the bound holds afterwards`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await withPool(
      async (s) => {
        const hp = await handlerSocket(s, "personal");
        const hd = await handlerSocket(s, "dev");
        try {
          // It waits for its build and is answered; then its connection closes: two releases of one slot.
          expect((await send(hp.socket, "POST", "/mcp", toolCall("search"), { "Content-Type": "application/json" })).status).toBe(200);
          await new Promise((r) => setTimeout(r, 50));
          const waiting = request({ socketPath: hd.socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json" } });
          waiting.on("error", () => undefined);
          waiting.end(toolCall("search"));
          await until(() => s.pool.snapshot("dev").building);
          const second = await Promise.race([poolCall(s, "dev"), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
          expect(second?.status).toBe(503);
          waiting.destroy();
        } finally {
          release();
          await hp.close();
          await hd.close();
        }
      },
      {
        maxWaitingCalls: 1,
        plan: async (source, exo) => {
          if (exo === EXO.dev) await gate;
          return planCopy(source, exo);
        },
      },
    );
  }, 15_000);

  it(`P46 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 planning and copying a generation are bounded in time: past the bound the build fails`, async () => {
    await withPool(
      async (s) => {
        const started = Date.now();
        const answer = await poolCall(s, "dev");
        expect(answer.status).toBe(503);
        expect(Date.now() - started).toBeLessThan(4000);
        expect(s.logs.join("\n")).toMatch(/planning and copying took longer than 300 ms/);
        expect(s.launcher.launches).toHaveLength(0);
      },
      { copyTimeoutMs: 300, plan: () => new Promise(() => undefined) },
    );
  });

  it(`P31 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a mount folder reached through a symbolic link on its path refuses the build`, async () => {
    await withPool(async (s) => {
      const outside = join(mkdtempSync(join(root, "o-")), "tree");
      mkdirSync(join(outside, "exoas-d", "d"), { recursive: true });
      writeFileSync(join(outside, "exoas-d", "d", "x.md"), "outside\n");
      symlinkSync(outside, join(s.source, "assetspaces", "other"));
      const d = "aaaaaaaa-0000-4000-8000-000000000004";
      const registry = join(s.source, "assetspaces/acme/registry");
      writeFileSync(join(registry, `${d}.md`), front([`exo__Asset_uid: ${d}`, "exo__Instance_class:", `  - "[[${AS_CLASS}]]"`, 'exo__AssetSpace_source: "https://github.com/other/exoas-d"']));
      writeFileSync(join(registry, `${EXO.work}.md`), front([`exo__Asset_uid: ${EXO.work}`, "exo__Instance_class:", `  - "[[${PROFILE_CLASS}]]"`, "exo__Profile_includes:", `  - "[[${d}]]"`]));
      const answer = await poolCall(s, "work");
      expect(answer.status).toBe(503);
      expect(s.logs.join("\n")).toMatch(/symbolic link on the path of assetspaces\/other\/exoas-d/);
      expect(s.launcher.launches).toHaveLength(0);
    });
  });

  it(`P35 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a method other than POST answers 405 and starts no build`, async () => {
    await withPool(async (s) => {
      const handler = s.pool.handler("dev");
      if (handler === undefined) throw new Error("no handler");
      const { createServer } = await import("http");
      const socket = join(mkdtempSync(join(root, "h-")), "h.sock");
      const server = createServer((req, res) => void handler(req, res));
      await new Promise<void>((done) => server.listen(socket, () => done()));
      try {
        const answer = await send(socket, "GET", "/mcp");
        expect(answer.status).toBe(405);
        expect(answer.headers.allow).toBe("POST");
        expect(s.pool.buildLog).toHaveLength(0);
      } finally {
        await new Promise<void>((done) => server.close(() => done()));
      }
    });
  });

  it(`P36 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process refusing the router answers the client 502, not 401`, async () => {
    await withPool(async (s) => {
      seen(await poolCall(s, "personal"));
      const answer = await poolCall(s, "personal", { unauthorized: true });
      expect(answer.status).toBe(502);
      expect(JSON.parse(answer.body).error).toBe("profile_process_failed");
    });
  });

  it(`P38 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a build running when the server stops starts no process`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await withPool(
      async (s) => {
        const waiting = poolCall(s, "dev");
        await until(() => s.pool.snapshot("dev").building);
        const closing = s.pool.close();
        release();
        expect((await waiting).status).toBe(503);
        await closing;
        expect(s.launcher.launches).toHaveLength(0);
      },
      {
        plan: async (source, exo) => {
          if (exo === EXO.dev) await gate;
          return planCopy(source, exo);
        },
      },
    );
  });

  it(`P49 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 stopping the pool stops a profile process that has not yet said it is ready`, async () => {
    const { spawn } = await import("child_process");
    let child: import("child_process").ChildProcess | undefined;
    const hanging: ProfileLauncher = {
      sandboxed: false,
      launch: () => (child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: ["pipe", "pipe", "pipe"] })),
    };
    await withPool(
      async (s) => {
        const waiting = poolCall(s, "dev");
        await until(() => child !== undefined && child.pid !== undefined);
        const pid = (child as import("child_process").ChildProcess).pid as number;
        const started = Date.now();
        await s.pool.close();
        await until(() => !alive(pid), 3000);
        expect(Date.now() - started).toBeLessThan(3000);
        expect((await waiting).status).toBe(503);
      },
      { launcher: hanging },
    );
  });

  it(`P50c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a generation holding a path as long as the system takes is still removed`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "personal", { longPath: true }));
        expect(first.probe.longPath).toBe("1023");
        const genId = first.cwd.split("/").pop() as string;
        await until(() => s.removed.includes(`personal/${genId}`)).catch((error: Error) => {
          throw new Error(`${error.message}; the pool's log:\n${s.logs.join("\n")}`);
        });
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      },
      { idleMs: 150 },
    );
  }, 15_000);

  it(`P50h @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a generation holding a tree deeper than any absolute path is still removed`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "personal", { deepTree: 12 }));
        expect(first.probe.deepTree).toBe("ok");
        const genId = first.cwd.split("/").pop() as string;
        await until(() => s.removed.includes(`personal/${genId}`)).catch((error: Error) => {
          throw new Error(`${error.message}; the pool's log:\n${s.logs.join("\n")}`);
        });
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      },
      { idleMs: 150 },
    );
  }, 15_000);

  it(`P50d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a trash entry the start cannot remove is logged and the start goes on; the other entries go`, async () => {
    await withPool(
      async (s) => {
        mkdirSync(join(s.copies, TRASH, "stuck"), { recursive: true });
        mkdirSync(join(s.copies, TRASH, "loose"), { recursive: true });
        await s.pool.sweep();
        expect(readdirSync(join(s.copies, TRASH))).toEqual(["stuck"]);
        expect(s.logs.some((l) => l.includes("the trash entry stuck could not be removed") && l.includes("the server starts without it"))).toBe(true);
      },
      {
        remove: async (path) => {
          if (path.endsWith("/stuck")) throw new Error("refused");
          rmSync(path, { recursive: true, force: true });
        },
      },
    );
  }, 15_000);

  it(`P50g @req:d8949e7d-b20a-4591-8041-8e061dcdea46 removing a tree never follows a link out of it`, async () => {
    await withPool(async (s) => {
      const outside = join(mkdtempSync(join(root, "o-")), "kept");
      mkdirSync(join(outside, "sub"), { recursive: true });
      writeFileSync(join(outside, "sub", "f"), "keep");
      chmodSync(join(outside, "sub"), 0o555);
      mkdirSync(join(s.copies, TRASH, "with-link"), { recursive: true });
      symlinkSync(outside, join(s.copies, TRASH, "with-link", "out"));
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      expect(statSync(join(outside, "sub")).mode & 0o777).toBe(0o555);
      expect(readFileSync(join(outside, "sub", "f"), "utf8")).toBe("keep");
      chmodSync(join(outside, "sub"), 0o755);
    });
  }, 15_000);

  it(`P46g @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copy that stops writes nothing after it rejected: every worker ends first`, async () => {
    const base = mkdtempSync(join(root, "c-"));
    mkdirSync(join(base, "src", "f"), { recursive: true });
    for (let i = 0; i < 300; i++) writeFileSync(join(base, "src", "f", `n${i}.md`), "x".repeat(4096));
    // The walk looks once per entry (300); from the 41st look of the workers on, the signal says "stop" — the other
    // workers are copying at that moment.
    let looks = 0;
    const signal = { get aborted(): boolean { looks++; return looks > 340; } } as unknown as AbortSignal;
    await expect(cloneFolders(join(base, "src"), ["f"], join(base, "dest"), signal)).rejects.toThrow(/stopped/);
    const atRejection = readdirSync(join(base, "dest", "f")).length;
    await new Promise((r) => setTimeout(r, 300));
    expect(readdirSync(join(base, "dest", "f")).length).toBe(atRejection);
  }, 15_000);

  it(`P46c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copy that does not stop still ends the build at the bound: the server does not wait for it`, async () => {
    await withPool(
      async (s) => {
        const started = Date.now();
        expect((await poolCall(s, "dev")).status).toBe(503);
        expect(Date.now() - started).toBeLessThan(2000);
      },
      { copyTimeoutMs: 300, clone: () => new Promise((resolve) => setTimeout(() => resolve(0), 3000)) },
    );
  }, 15_000);

  it(`P46f @req:d8949e7d-b20a-4591-8041-8e061dcdea46 at the bound the copy is told to stop`, async () => {
    // The bound covers the plan too (its timer starts before the plan walks the source): under load a short bound
    // ends during the plan, the copy never starts and there is nothing to tell — so the bound leaves the plan room.
    let started = false;
    let aborted = false;
    await withPool(
      async (s) => {
        expect((await poolCall(s, "dev")).status).toBe(503);
        await until(() => aborted, 6000).catch((error: Error) => {
          throw new Error(started ? `${error.message}: the copy was not told to stop` : `${error.message}: the copy never started — the plan took the whole bound`);
        });
      },
      {
        copyTimeoutMs: 1500,
        clone: (_source, _folders, _dest, signal) =>
          new Promise((_, reject) => {
            started = true;
            const fallback = setTimeout(() => reject(new Error("no stop")), 5000);
            signal.addEventListener("abort", () => { aborted = true; clearTimeout(fallback); reject(new Error("stopped")); }, { once: true });
          }),
      },
    );
  }, 15_000);

  it(`P46d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copy stopped at the bound is removed only after it stopped: nothing it writes after the bound is left behind`, async () => {
    await withPool(
      async (s) => {
        expect((await poolCall(s, "dev")).status).toBe(503);
        await new Promise((r) => setTimeout(r, 900));
        const dir = join(s.copies, "dev");
        expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      },
      {
        copyTimeoutMs: 150,
        clone: (_source, _folders, dest, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => setTimeout(() => {
              mkdirSync(join(dest, "late"), { recursive: true });
              writeFileSync(join(dest, "late", "x.md"), "x");
              reject(new Error("stopped"));
            }, 300), { once: true });
          }),
      },
    );
  }, 15_000);

  it(`P46h @req:d8949e7d-b20a-4591-8041-8e061dcdea46 settled waits for the removal of a build stopped at its bound, the copy still writing`, async () => {
    let started = false;
    await withPool(
      async (s) => {
        expect((await poolCall(s, "dev")).status).toBe(503);
        expect(started).toBe(true);
        await s.pool.settled();
        const dir = join(s.copies, "dev");
        expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      },
      {
        copyTimeoutMs: 1500,
        clone: (_source, _folders, dest, signal) =>
          new Promise((_, reject) => {
            started = true;
            signal.addEventListener("abort", () => setTimeout(() => {
              mkdirSync(join(dest, "late"), { recursive: true });
              writeFileSync(join(dest, "late", "x.md"), "x");
              reject(new Error("stopped"));
            }, 500), { once: true });
          }),
      },
    );
  }, 15_000);

  it(`P46e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copy whose signal is aborted copies nothing`, async () => {
    const base = mkdtempSync(join(root, "c-"));
    mkdirSync(join(base, "src", "f"), { recursive: true });
    for (const n of ["a.md", "b.md", "c.md"]) writeFileSync(join(base, "src", "f", n), n);
    const stop = new AbortController();
    stop.abort();
    await expect(cloneFolders(join(base, "src"), ["f"], join(base, "dest"), stop.signal)).rejects.toThrow(/stopped/);
    const copied = existsSync(join(base, "dest", "f")) ? readdirSync(join(base, "dest", "f")) : [];
    expect(copied).toEqual([]);
  }, 15_000);

  it(`P48e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 killAll kills a profile process the launcher did not make a group leader`, async () => {
    const { spawn } = await import("child_process");
    const spec: SourceSpec = { profiles: STANDARD.profiles, folders: { ...STANDARD.folders, a: [...(STANDARD.folders.a ?? []), "stubborn.md"] } };
    const plain: ProfileLauncher = {
      sandboxed: false,
      launch: (launch) => spawn(process.execPath, profileProcessArgs(fakeEntry, launch, 60), { cwd: launch.generation, env: { HOME: launch.home, TMPDIR: launch.tmp, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] }),
    };
    await withPool(
      async (s) => {
        const p = seen(await poolCall(s, "personal"));
        const pid = Number(readFileSync(join(p.cwd, "tmp", "pid"), "utf8"));
        expect(alive(pid)).toBe(true);
        s.pool.killAll();
        await until(() => !alive(pid), 3000);
      },
      { spec, launcher: plain },
    );
  }, 15_000);

  it(`P53c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process that ignores its stop is killed when the grace runs out`, async () => {
    const spec: SourceSpec = { profiles: STANDARD.profiles, folders: { ...STANDARD.folders, a: [...(STANDARD.folders.a ?? []), "stubborn.md"] } };
    await withPool(
      async (s) => {
        const p = seen(await poolCall(s, "personal"));
        const pid = Number(readFileSync(join(p.cwd, "tmp", "pid"), "utf8"));
        // Retired after its idle time; it ignores SIGTERM and the end of its stdin.
        await new Promise((r) => setTimeout(r, 1000));
        expect(alive(pid)).toBe(true);
        await until(() => !alive(pid), STOP_GRACE_MS + 3000);
      },
      { spec, idleMs: 150 },
    );
  }, 20_000);

  it(`P49b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process that dies before it is ready has its generation removed once`, async () => {
    const { spawn } = await import("child_process");
    const dying: ProfileLauncher = { sandboxed: false, launch: () => spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: ["pipe", "pipe", "pipe"] }) };
    await withPool(
      async (s) => {
        expect((await poolCall(s, "personal")).status).toBe(503);
        await s.pool.settled();
        await new Promise((r) => setTimeout(r, 200));
        const ids = s.removed.filter((r) => r.startsWith("personal/"));
        expect(ids).toHaveLength(1);
      },
      { launcher: dying },
    );
  }, 15_000);

  it(`P48c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 killAll kills what a profile process runs in its group, too`, async () => {
    await withPool(async (s) => {
      const pid = Number(seen(await poolCall(s, "personal", { spawnInGroup: true })).probe.spawnInGroup);
      expect(alive(pid)).toBe(true);
      s.pool.killAll();
      await until(() => !alive(pid), 3000);
    });
  }, 15_000);

  it(`P48d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process that leaves leaves nothing of its group behind`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "personal", { spawnInGroup: true }));
        const pid = Number(first.probe.spawnInGroup);
        expect(alive(pid)).toBe(true);
        await until(() => s.removed.includes(`personal/${first.cwd.split("/").pop() as string}`));
        await until(() => !alive(pid), 3000);
      },
      { idleMs: 150 },
    );
  }, 15_000);

  it(`P51 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a caller that goes away during a relayed call cancels it: the profile process sees its request close`, async () => {
    await withPool(async (s) => {
      const first = seen(await poolCall(s, "personal"));
      const h = await handlerSocket(s, "personal");
      try {
        const gone = request({ socketPath: h.socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json" } });
        gone.on("error", () => undefined);
        gone.end(toolCall("search", { delayMs: 1500, mark: "c1" }));
        await new Promise((r) => setTimeout(r, 300));
        gone.destroy();
        await until(() => existsSync(join(first.cwd, "tmp", "cancelled-c1")), 3000);
      } finally {
        await h.close();
      }
    });
  }, 15_000);

  it(`P48b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 killAll kills every profile process at once, even one that ignores SIGTERM and the end of its stdin`, async () => {
    const spec: SourceSpec = { profiles: STANDARD.profiles, folders: { ...STANDARD.folders, a: [...(STANDARD.folders.a ?? []), "stubborn.md"] } };
    await withPool(
      async (s) => {
        const p = seen(await poolCall(s, "personal"));
        const pid = Number(readFileSync(join(p.cwd, "tmp", "pid"), "utf8"));
        expect(alive(pid)).toBe(true);
        s.pool.killAll();
        await until(() => !alive(pid), 2000);
      },
      { spec },
    );
  });

  it(`P34 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server names the profile of a relayed journal line itself; a process cannot pass for another`, async () => {
    await withPool(async (s) => {
      const own = seen(await poolCall(s, "personal"));
      await until(() => s.logs.some((l) => l.includes('"tool":"fake"')));
      const relayed = s.logs.filter((l) => l.includes('"tool":"fake"')).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(relayed.length).toBeGreaterThan(0);
      for (const entry of relayed) expect(entry).toMatchObject({ profile: "personal", generation: own.cwd.split("/").pop() });
      expect(s.logs.some((l) => l.includes('"profile":"evil"'))).toBe(false);
    });
  });

  it(`P34b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a line a profile process writes without end is relayed in bounded pieces`, async () => {
    await withPool(async (s) => {
      seen(await poolCall(s, "personal", { longLine: 20_000 }));
      await until(() => s.logs.some((l) => l.includes("yyyy")));
      const pieces = s.logs.filter((l) => l.includes("yyyy"));
      expect(pieces.every((l) => l.length <= 8 * 1024 + 200)).toBe(true);
    });
  });
});

// ------------------------------------------------------------------ the profiles file

describe("mcp --http profile processes — the profiles file", () => {
  const good = (copies: string, source: string): Record<string, unknown> => ({
    version: 1,
    copies,
    idleMinutes: 15,
    maxAgeMinutes: 20,
    profiles: { dev: { exoProfile: EXO.dev, source } },
  });

  it(`P13 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a malformed profiles file is refused: unknown key, bad uid, relative path, bad profile name, empty profiles, repeated key`, () => {
    const ok = good("/x/copies", "/x/source");
    expect(parseProfilesConfig(JSON.stringify(ok)).idleMs).toBe(15 * 60_000);
    const bad: Array<[unknown, RegExp]> = [
      [{ ...ok, extra: 1 }, /unknown key "extra"/],
      [{ ...ok, copies: "copies" }, /absolute path/],
      [{ ...ok, profiles: { dev: { exoProfile: "DEV", source: "/x" } } }, /lower-case uid/],
      [{ ...ok, profiles: { dev: { exoProfile: EXO.dev, source: "rel" } } }, /absolute path/],
      [{ ...ok, profiles: { Dev: { exoProfile: EXO.dev, source: "/x" } } }, /profile name/],
      [{ ...ok, profiles: {} }, /profiles is empty/],
    ];
    for (const [value, message] of bad) {
      expect(() => parseProfilesConfig(JSON.stringify(value))).toThrow(message);
    }
    expect(() => parseProfilesConfig('{"version":1,"version":1}')).toThrow(/appears twice/);
    expect(() => parseProfilesConfig("{ broken")).toThrow(ProfilesConfigError);
  });

  it(`P13b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profiles file missing a key is refused naming the key`, () => {
    const ok = good("/x/copies", "/x/source");
    expect(() => parseProfilesConfig(JSON.stringify({ ...ok, idleMinutes: undefined }))).toThrow(/has no "idleMinutes"/);
  });

  it(`P13c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 minutes out of range are refused`, () => {
    const ok = good("/x/copies", "/x/source");
    expect(() => parseProfilesConfig(JSON.stringify({ ...ok, idleMinutes: 0 }))).toThrow(/idleMinutes/);
    expect(() => parseProfilesConfig(JSON.stringify({ ...ok, maxAgeMinutes: 1 }))).toThrow(/maxAgeMinutes/);
    expect(() => parseProfilesConfig(JSON.stringify({ ...ok, idleMinutes: 1441 }))).toThrow(/idleMinutes/);
  });

  it(`P13d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a path holding a quote is refused before it can reach the sandbox profile`, () => {
    const ok = good("/x/copies", "/x/source");
    expect(() => parseProfilesConfig(JSON.stringify({ ...ok, profiles: { dev: { exoProfile: EXO.dev, source: '/x"y' } } }))).toThrow(/quote/);
  });

  it(`P14 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profiles file is refused when writable by group or others`, () => {
    const base = mkdtempSync(join(root, "f-"));
    const file = join(base, "profiles.json");
    writeFileSync(file, JSON.stringify(good("/x/copies", "/x/source")), { mode: 0o600 });
    expect(readProfilesConfig(file).profiles.size).toBe(1);
    chmodSync(file, 0o620);
    expect(() => readProfilesConfig(file)).toThrow(/writable by group or others/);
  });

  it(`P14b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profiles file is refused through a symbolic link`, () => {
    const base = mkdtempSync(join(root, "f-"));
    const file = join(base, "profiles.json");
    writeFileSync(file, JSON.stringify(good("/x/copies", "/x/source")), { mode: 0o600 });
    symlinkSync(file, join(base, "link.json"));
    expect(() => readProfilesConfig(join(base, "link.json"))).toThrow(/symbolic link/);
  });

  it(`P15 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the copies directory is made owner-only and refused around a source, through a symbolic link, or with a missing source`, () => {
    const base = mkdtempSync(join(root, "d-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string, src = source): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, src)));
    prepareCopies(parse(join(base, "copies")));
    expect(statSync(join(base, "copies")).mode & 0o777).toBe(0o700);
    expect(() => prepareCopies(parse(base))).toThrow(/lies inside copies|open to group/);
    symlinkSync(join(base, "copies"), join(base, "copies-link"));
    expect(() => prepareCopies(parse(join(base, "copies-link")))).toThrow(/symbolic link/);
    expect(() => prepareCopies(parse(join(base, "copies2"), join(base, "nope")))).toThrow(/does not exist/);
  });

  it(`P15b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the copies directory is refused inside a source`, () => {
    const base = mkdtempSync(join(root, "d-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string, src = source): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, src)));
    expect(() => prepareCopies(parse(join(source, "copies")))).toThrow(/inside the source/);
  });

  it(`P15c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an existing copies directory open to group or others is refused`, () => {
    const base = mkdtempSync(join(root, "d-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string, src = source): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, src)));
    mkdirSync(join(base, "open"), { mode: 0o755 });
    chmodSync(join(base, "open"), 0o755);
    expect(() => prepareCopies(parse(join(base, "open")))).toThrow(/open to group or others/);
  });

  it(`P15d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copies path too long for a socket is refused`, () => {
    const base = mkdtempSync(join(root, "d-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string, src = source): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, src)));
    expect(() => prepareCopies(parse(join(base, "c".repeat(90))))).toThrow(/too long for the socket/);
  });

  it(`P15e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copies directory reached through a link on its parent's path is refused: it must be its own real path`, () => {
    const base = mkdtempSync(join(root, "d-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string, src = source): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, src)));
    // An existing copies directory reached through the link.
    mkdirSync(join(base, "real-parent", "copies"), { recursive: true, mode: 0o700 });
    chmodSync(join(base, "real-parent", "copies"), 0o700);
    symlinkSync(join(base, "real-parent"), join(base, "parent-link"));
    expect(() => prepareCopies(parse(join(base, "parent-link", "copies")))).toThrow(/not its own real path/);
  });

  it(`P15f @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a missing copies directory is not created through a link on its path`, () => {
    const base = mkdtempSync(join(root, "d-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string, src = source): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, src)));
    mkdirSync(join(base, "real-parent"));
    symlinkSync(join(base, "real-parent"), join(base, "parent-link"));
    expect(() => prepareCopies(parse(join(base, "parent-link", "copies")))).toThrow(/not its own real path/);
    expect(existsSync(join(base, "real-parent", "copies"))).toBe(false);
  });

  it(`P15g @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a path of the profiles file not in normal form is refused before anything is created`, () => {
    const base = mkdtempSync(join(root, "n-"));
    const source = join(base, "source");
    mkdirSync(source);
    for (const copies of [`${base}/x/../copies`, `${base}/copies/`, `${base}//copies`, `${base}/./copies`]) {
      expect(() => parseProfilesConfig(JSON.stringify(good(copies, source)))).toThrow(/not in normal form/);
    }
    expect(() => parseProfilesConfig(JSON.stringify(good(join(base, "copies"), `${source}/`)))).toThrow(/not in normal form/);
    expect(readdirSync(base)).toEqual(["source"]);
  });

  it(`P15i @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a path of the profiles file through the /System firmlink to the data volume is refused`, () => {
    const base = mkdtempSync(join(root, "n-"));
    const source = join(base, "source");
    mkdirSync(source);
    expect(() => parseProfilesConfig(JSON.stringify(good(`/System/Volumes/Data${base}/copies`, source)))).toThrow(/firmlink/);
    expect(() => parseProfilesConfig(JSON.stringify(good("/System/Volumes/Data", source)))).toThrow(/firmlink/);
    expect(() => parseProfilesConfig(JSON.stringify(good(join(base, "copies"), `/System/Volumes/Data${source}`)))).toThrow(/firmlink/);
    expect(readdirSync(base)).toEqual(["source"]);
  });

  it(`P12c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an existing copies directory that holds entries but no marker is refused, its entries untouched; an empty one is marked`, () => {
    const base = mkdtempSync(join(root, "m-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, source)));
    const foreign = join(base, "foreign");
    mkdirSync(join(foreign, "personal", "g1"), { recursive: true, mode: 0o700 });
    chmodSync(foreign, 0o700);
    writeFileSync(join(foreign, "id_key"), "secret");
    expect(() => prepareCopies(parse(foreign))).toThrow(/holds entries but no \.exocortex-profile-copies/);
    expect(readFileSync(join(foreign, "id_key"), "utf8")).toBe("secret");
    expect(existsSync(join(foreign, "personal", "g1"))).toBe(true);
    const empty = join(base, "empty");
    mkdirSync(empty, { mode: 0o700 });
    chmodSync(empty, 0o700);
    prepareCopies(parse(empty));
    expect(statSync(join(empty, COPIES_MARKER)).mode & 0o777).toBe(0o600);
    // Marked: accepted again with entries in it.
    mkdirSync(join(empty, "personal"));
    expect(() => prepareCopies(parse(empty))).not.toThrow();
  });
});

// ------------------------------------------------------------------ the HTTP mode

function fakeProc(): EventEmitter & { exit: (code: number) => void; exits: number[]; masks: number[]; umask: (mask: number) => number; stderr: { write: (text: string) => boolean; text: string }; stdout: { write: (text: string) => boolean; text: string } } {
  const stream = () => ({
    text: "",
    write(text: string) {
      this.text += text;
      return true;
    },
  });
  const exits: number[] = [];
  const masks: number[] = [];
  return Object.assign(new EventEmitter(), {
    exits,
    masks,
    exit: (code: number) => void exits.push(code),
    umask: (mask: number) => {
      masks.push(mask);
      return 0o022;
    },
    stderr: stream(),
    stdout: stream(),
  });
}

interface HttpStand {
  socket: string;
  store: AuthStore;
  proc: ReturnType<typeof fakeProc>;
  source: string;
  copies: string;
  calls: string[][];
  launcher: ReturnType<typeof fakeLauncher>;
  /** What the server handed its launcher: the paths a profile process must not reach, and the home. */
  guard: SandboxGuard | null;
  paths: { vault: string; authState: string; profilesFile: string; storeRoot: string; home: string; lock: string };
}

async function withHttp<T>(
  fn: (s: HttpStand) => Promise<T>,
  options: { profiles?: boolean; register?: boolean; launcher?: ProfileLauncher; leftovers?: boolean; copiesInVault?: boolean; copiesAt?: (paths: { authState: string; storeRoot: string; base: string }) => string; profilesIn?: string; spec?: SourceSpec; vaultArg?: (vault: string) => string; authArg?: (authState: string) => string; profilesArg?: (file: string) => string; storeArg?: (root: string) => string } = {},
): Promise<T> {
  const base = mkdtempSync(join(root, "s-"));
  const vault = join(base, "vault");
  mkdirSync(vault);
  const source = join(base, "stage");
  writeSource(source, options.spec ?? STANDARD);
  const home = join(base, "home");
  mkdirSync(home);
  const env: Record<string, string> = { HOME: home };
  if (options.register !== false) {
    await storeContext(resolveStoreRoot(undefined, env), undefined, env).registry.bind(registryVaultPath(source), "personal");
  }
  const authState = ensureStateDir(join(base, "auth"));
  writeFileSync(join(authState, STATE_FILES.access), JSON.stringify(POLICY), { mode: 0o600 });
  const storeRoot = resolveStoreRoot(undefined, env);
  const copies = options.copiesAt !== undefined ? options.copiesAt({ authState, storeRoot, base }) : options.copiesInVault === true ? join(vault, "profile-copies") : join(base, "copies");
  if (options.leftovers === true) {
    mkdirSync(join(copies, "personal", OLD_GENERATION, "vault"), { recursive: true, mode: 0o700 });
    chmodSync(copies, 0o700);
    writeFileSync(join(copies, "personal", OLD_GENERATION, "vault", "x.md"), "x");
    mkdirSync(join(copies, TRASH, "junk"), { recursive: true });
    // An earlier run of this server marked the directory.
    writeFileSync(join(copies, COPIES_MARKER), "x", { mode: 0o600 });
  }
  if (options.profilesIn !== undefined) mkdirSync(join(base, options.profilesIn), { recursive: true });
  const profilesFile = join(base, options.profilesIn ?? "", "profiles.json");
  writeFileSync(
    profilesFile,
    JSON.stringify({
      version: 1,
      copies,
      idleMinutes: 15,
      maxAgeMinutes: 20,
      profiles: {
        personal: { exoProfile: EXO.personal, source },
        work: { exoProfile: EXO.work, source },
        legacy: { exoProfile: EXO.dev, source },
        ghost: { exoProfile: EXO.dev, source },
      },
    }),
    { mode: 0o600 },
  );
  if (options.storeArg !== undefined) env.EXOCORTEX_STORE_ROOT = options.storeArg(storeRoot);
  const proc = fakeProc();
  const calls: string[][] = [];
  const launcher = fakeLauncher();
  let guard: SandboxGuard | null = null;
  const clock = { t: T0 };
  const socket = join(base, "s.sock");
  const listening = await startHttpMode(
    {
      socket,
      vault: options.vaultArg === undefined ? vault : options.vaultArg(vault),
      publicUrl: PUBLIC_URL,
      authState: options.authArg === undefined ? authState : options.authArg(authState),
      ...(options.profiles === false ? {} : { profiles: options.profilesArg === undefined ? profilesFile : options.profilesArg(profilesFile) }),
    },
    {
      version: "t",
      makeRunner: () => async (args) => {
        calls.push([...args]);
        return { stdout: "{}", stderr: "", exitCode: 0 };
      },
      proc,
      now: () => clock.t,
      env,
      ...(options.profiles === false
        ? {}
        : {
            makeProfileLauncher: (given: SandboxGuard) => {
              guard = given;
              return options.launcher ?? launcher;
            },
          }),
    },
  );
  const store = new AuthStore(authState, () => clock.t);
  const paths = { vault, authState, profilesFile, storeRoot, home, lock: join(authState, STATE_FILES.serverLock) };
  try {
    return await fn({ socket, store, proc, source, copies: existsSync(copies) ? realpathSync(copies) : copies, calls, launcher, guard, paths });
  } finally {
    proc.emit("SIGTERM");
    await new Promise<void>((done) => listening.close(() => done()));
    await new Promise((r) => setTimeout(r, 50));
  }
}

const tokenFor = (s: HttpStand, profile?: string): string =>
  s.store.issueTokens("client-t", profile === undefined ? `${PUBLIC_URL}/mcp` : `${PUBLIC_URL}/p/${profile}/mcp`, { owner: "alice", profile: profile ?? "legacy", authenticatedAt: T0 }).accessToken;

const mcp = (s: HttpStand, profile: string | undefined, token: string, body = toolCall("search")): Promise<Answer> =>
  send(s.socket, "POST", profile === undefined ? "/mcp" : `/p/${profile}/mcp`, body, { "Content-Type": "application/json", Authorization: `Bearer ${token}` });

describe("mcp --http profile processes — the HTTP mode", () => {
  it(`P16 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 without --profiles a profile path answers 503 profile_not_served and the legacy profile is served from --vault`, async () => {
    await withHttp(
      async (s) => {
        const answer = await mcp(s, "work", tokenFor(s, "work"));
        expect(answer.status).toBe(503);
        expect(JSON.parse(answer.body).error).toBe("profile_not_served");
        expect((await mcp(s, undefined, tokenFor(s), toolCall("search", { text: "x" }))).status).toBe(200);
        expect(s.calls).toHaveLength(1);
        expect(s.launcher.launches).toHaveLength(0);
      },
      { profiles: false },
    );
  });

  it(`P17 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a token of a profile is served by the process of that profile on every read tool`, async () => {
    await withHttp(async (s) => {
      const personal = tokenFor(s, "personal");
      const work = tokenFor(s, "work");
      for (const tool of ["sparql_query", "search", "asset_card", "get_body", "resolve", "describe_class", "run_named_query"]) {
        const p = seen(await mcp(s, "personal", personal, toolCall(tool)));
        expect({ tool, profile: p.profile, files: p.files }).toEqual({ tool, profile: "personal", files: ["assetspaces/acme/exoas-a/a/a1.md", "assetspaces/acme/exoas-a/a/a2.md"] });
        expect(p.cwd.startsWith(join(s.copies, "personal") + "/")).toBe(true);
        const w = seen(await mcp(s, "work", work, toolCall(tool)));
        expect({ tool, profile: w.profile, files: w.files }).toEqual({ tool, profile: "work", files: ["assetspaces/acme/exoas-b/b/b1.md"] });
      }
      // A token of one profile is not accepted at another's address.
      expect((await mcp(s, "work", personal)).status).toBe(401);
      // The legacy profile stays on --vault, never on a process.
      expect((await mcp(s, "legacy", tokenFor(s, "legacy"), toolCall("search", { text: "x" }))).status).toBe(200);
      expect(s.calls).toHaveLength(1);
      expect(s.launcher.launches).toHaveLength(2);
    });
  });

  it(`P17b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the request a profile process receives carries the generation's secret and no Authorization header`, async () => {
    await withHttp(async (s) => {
      const p = seen(await mcp(s, "personal", tokenFor(s, "personal"), toolCall("search")));
      expect(p.authorization).toBeNull();
      expect(p.secret).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it(`P17c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 nothing of the server's environment reaches a profile process`, async () => {
    await withHttp(async (s) => {
      const p = seen(await mcp(s, "personal", tokenFor(s, "personal"), toolCall("search")));
      // macOS adds __CF_USER_TEXT_ENCODING itself.
      expect(p.env.filter((key) => !key.startsWith("__CF_"))).toEqual(["HOME", "PATH", "TMPDIR"]);
    });
  });

  it(`P17d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the start names the profiles served by processes and the entries the access policy does not serve`, async () => {
    await withHttp(async (s) => {
      expect(s.proc.stderr.text).toMatch(/profiles served by their own processes: personal, work/);
      expect(s.proc.stderr.text).toMatch(/names legacy, ghost, which the access policy does not serve/);
    });
  });

  it(`P39 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 while a profile builds, the legacy address is answered at once`, async () => {
    const { spawn } = await import("child_process");
    let launched = false;
    const hanging: ProfileLauncher = {
      sandboxed: false,
      launch: () => {
        launched = true;
        return spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: ["pipe", "pipe", "pipe"] });
      },
    };
    await withHttp(
      async (s) => {
        const building = mcp(s, "personal", tokenFor(s, "personal")).catch(() => null);
        await until(() => launched);
        const started = Date.now();
        const legacy = await mcp(s, "legacy", tokenFor(s, "legacy"), toolCall("search", { text: "x" }));
        expect(legacy.status).toBe(200);
        expect(Date.now() - started).toBeLessThan(2000);
        expect(s.calls).toHaveLength(1);
        void building;
      },
      { launcher: hanging },
    );
  });

  it(`P18 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile of the policy without an entry in the profiles file still answers 503 profile_not_served`, async () => {
    await withHttp(async (s) => {
      const answer = await mcp(s, "dev", tokenFor(s, "dev"));
      expect(answer.status).toBe(503);
      expect(JSON.parse(answer.body).error).toBe("profile_not_served");
      expect(s.launcher.launches).toHaveLength(0);
    });
  });

  it(`P19 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a source not registered in the store of the server's HOME stops the start and names the source`, async () => {
    await expect(withHttp(async () => undefined, { register: false })).rejects.toThrow(/stage\) is not a vault of this server's store/);
  });

  it(`P19b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the store check itself refuses a source that is not bound in the store`, async () => {
    const home = mkdtempSync(join(root, "h-"));
    const source = mkdtempSync(join(root, "s-"));
    await expect(sourceAudiences(new Map([["personal", source]]), { HOME: home })).rejects.toThrow(/is not a vault of this server's store/);
  });

  it(`P32 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copies directory inside the legacy vault stops the start`, async () => {
    await expect(withHttp(async () => undefined, { copiesInVault: true })).rejects.toThrow(/and --vault .* overlap/);
  });

  it(`P32b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 copies inside the auth state are refused before anything is created there`, async () => {
    let made = "";
    await expect(
      withHttp(async () => undefined, {
        copiesAt: ({ authState }) => (made = join(authState, "copies")),
      }),
    ).rejects.toThrow(/and --auth-state .* overlap/);
    expect(existsSync(made)).toBe(false);
  });

  it(`P32d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 copies inside the store are refused before anything is created there`, async () => {
    let made = "";
    await expect(
      withHttp(async () => undefined, {
        copiesAt: ({ storeRoot }) => (made = join(realpathSync(storeRoot), "copies")),
      }),
    ).rejects.toThrow(/and the store .* overlap/);
    expect(existsSync(made)).toBe(false);
  });

  it(`P32c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copies directory holding the profiles file is refused`, async () => {
    await expect(withHttp(async () => undefined, { profilesIn: "conf", copiesAt: ({ base }) => join(base, "conf") })).rejects.toThrow(/and the profiles file .* overlap/);
  });

  it(`P40 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server denies its profile processes the copies directory and every source`, async () => {
    await withHttp(async (s) => {
      expect(s.guard?.denied).toEqual(expect.arrayContaining([s.copies, realpathSync(s.source)]));
    });
  });

  it(`P40b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server denies its profile processes the auth state`, async () => {
    await withHttp(async (s) => {
      expect(s.guard?.denied).toContain(realpathSync(s.paths.authState));
    });
  });

  it(`P40c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server denies its profile processes the legacy vault`, async () => {
    await withHttp(async (s) => {
      expect(s.guard?.denied).toContain(realpathSync(s.paths.vault));
    });
  });

  it(`P40d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server denies its profile processes the profiles file`, async () => {
    await withHttp(async (s) => {
      expect(s.guard?.denied).toContain(realpathSync(s.paths.profilesFile));
    });
  });

  it(`P40e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server denies its profile processes the store`, async () => {
    await withHttp(async (s) => {
      expect(existsSync(s.paths.storeRoot)).toBe(true);
      expect(s.guard?.denied).toContain(realpathSync(s.paths.storeRoot));
    });
  });

  it(`P40f @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server hands its launcher its own home`, async () => {
    await withHttp(async (s) => {
      expect(s.guard?.home).toBe(realpathSync(s.paths.home));
    });
  });

  it(`P25 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the HTTP mode removes the copies of an earlier run when it starts`, async () => {
    await withHttp(
      async (s) => {
        expect(readdirSync(join(s.copies, "personal"))).toEqual([]);
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      },
      { leftovers: true },
    );
  });

  it(`P26 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the production launcher exists only with sandbox-exec: elsewhere --profiles stops the start`, () => {
    const guard = { denied: [join(root, "copies-x")], home: realpathSync(process.env.HOME as string) };
    if (darwinSandbox) expect(sandboxLauncher(fakeEntry, 60, guard).sandboxed).toBe(true);
    else expect(() => sandboxLauncher(fakeEntry, 60, guard)).toThrow(/sandbox-exec/);
  });

  it(`P26b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the production launcher refuses an installation that holds a path the server denies`, () => {
    if (!darwinSandbox) return;
    expect(() => sandboxLauncher(fakeEntry, 60, { denied: [join(root, "pkg", "inner")], home: realpathSync(process.env.HOME as string) })).toThrow(/holds .*pkg\/inner/);
  });

  it(`P20 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server's stop stops every profile process`, async () => {
    let child: string | undefined;
    await withHttp(async (s) => {
      seen(await mcp(s, "personal", tokenFor(s, "personal")));
      child = s.launcher.launches[0];
      expect(existsSync(child)).toBe(true);
      s.proc.emit("SIGTERM");
      await until(() => !existsSync(child as string));
      expect(s.proc.exits).toEqual([0]);
    });
  });

  it(`P20b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the server stops its profile processes while it still holds its lock`, async () => {
    const heldAtKill: boolean[] = [];
    let lock = "";
    const recording: ProfileLauncher = {
      sandboxed: false,
      launch(spec) {
        const child = unsandboxedLauncherForTests(fakeEntry, 60).launch(spec);
        const kill = child.kill.bind(child);
        child.kill = (signal?: NodeJS.Signals | number) => {
          heldAtKill.push(existsSync(lock));
          return kill(signal);
        };
        return child;
      },
    };
    await withHttp(
      async (s) => {
        lock = s.paths.lock;
        seen(await mcp(s, "personal", tokenFor(s, "personal")));
        expect(existsSync(lock)).toBe(true);
        s.proc.emit("SIGTERM");
        expect(heldAtKill.length).toBeGreaterThan(0);
        expect(heldAtKill.every(Boolean)).toBe(true);
      },
      { launcher: recording },
    );
  });

  it(`P48 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 when the server exits, every profile process is killed at once, even one that ignores SIGTERM and the end of its stdin`, async () => {
    const spec: SourceSpec = { profiles: STANDARD.profiles, folders: { ...STANDARD.folders, a: [...(STANDARD.folders.a ?? []), "stubborn.md"] } };
    await withHttp(
      async (s) => {
        const p = seen(await mcp(s, "personal", tokenFor(s, "personal")));
        const pid = Number(readFileSync(join(p.cwd, "tmp", "pid"), "utf8"));
        expect(alive(pid)).toBe(true);
        s.proc.emit("exit", 0);
        const started = Date.now();
        await until(() => !alive(pid));
        expect(Date.now() - started).toBeLessThan(2000);
      },
      { spec },
    );
  });
});

// ------------------------------------------------------------------ the profile process

describe("mcp --http profile processes — the profile process", () => {
  const settingsIn = (vault: string) => ({ socket: join(vault, "..", "p.sock"), vault, timeoutMs: 5000, profileName: "dev" });

  it(`P21 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profile process refuses a copy with symbolic links`, async () => {
    const base = mkdtempSync(join(root, "q-"));
    mkdirSync(join(base, "vault"));
    symlinkSync("/etc", join(base, "vault", "l"));
    const proc = fakeProc();
    const stdin = new PassThrough();
    stdin.write(`${"a".repeat(64)}\n`);
    await expect(
      startProfileProcess(settingsIn(join(base, "vault")), { version: "t", makeRunner: () => async () => ({ stdout: "", stderr: "", exitCode: 0 }), proc, stdin }),
    ).rejects.toThrow(/symbolic links/);
    expect(proc.stdout.text).toBe("");
    // Without a secret on stdin it does not start either.
    const empty = new PassThrough();
    empty.end();
    await expect(
      startProfileProcess(settingsIn(join(base, "vault")), { version: "t", makeRunner: () => async () => ({ stdout: "", stderr: "", exitCode: 0 }), proc, stdin: empty }),
    ).rejects.toThrow(/generation secret/);
  });

  it(`P37 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process whose pipe closes while it starts stops once its socket is up`, async () => {
    const base = mkdtempSync(join(root, "q-"));
    mkdirSync(join(base, "vault"));
    const proc = fakeProc();
    const stdin = new PassThrough();
    stdin.end(`${"d".repeat(64)}\n`);
    const listening = await startProfileProcess(settingsIn(join(base, "vault")), {
      version: "t",
      makeRunner: () => async () => ({ stdout: "{}", stderr: "", exitCode: 0 }),
      proc,
      stdin,
    });
    await until(() => proc.exits.length > 0);
    expect(proc.exits).toEqual([0]);
    expect(proc.stdout.text).toBe("");
    if (listening.listening) listening.close();
  });

  const startFake = async (): Promise<{ proc: ReturnType<typeof fakeProc>; stdin: PassThrough; socket: string; secret: string; close: () => void }> => {
    const base = mkdtempSync(join(root, "q-"));
    mkdirSync(join(base, "vault"));
    const proc = fakeProc();
    const stdin = new PassThrough();
    const secret = "b".repeat(64);
    stdin.write(secret + "\n");
    const settings = settingsIn(join(base, "vault"));
    const listening = await startProfileProcess(settings, {
      version: "t",
      makeRunner: () => async () => ({ stdout: '{"data":[]}', stderr: "", exitCode: 0 }),
      proc,
      stdin,
    });
    return { proc, stdin, socket: settings.socket, secret, close: () => (listening.listening ? void listening.close() : undefined) };
  };

  const pgidOf = (pid: number): string => spawnSync("ps", ["-o", "pgid=", "-p", String(pid)]).stdout.toString().trim();
  const script = (body: string): string => {
    const file = join(mkdtempSync(join(root, "r-")), "call.mjs");
    writeFileSync(file, body);
    return file;
  };
  const PRINT_PGID = 'import { spawnSync } from "child_process"; process.stdout.write(spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)]).stdout.toString().trim());';

  it(`P52 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process runs its calls in its own process group`, async () => {
    const r = await profileProcessRunner(script(PRINT_PGID), 5000)(new Set())(["x"]);
    expect(r.stdout).toBe(pgidOf(process.pid));
  }, 15_000);

  it(`P52c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a runner asked to keep its calls in its group spawns them there`, async () => {
    const r = await createGroupKillingCliRunner(script(PRINT_PGID), { timeoutMs: 5000, running: new Set(), inProcessGroup: true })(["x"]);
    expect(r.stdout).toBe(pgidOf(process.pid));
  }, 15_000);

  it(`P52b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a call of a profile process past its timeout is killed by its pid`, async () => {
    const started = Date.now();
    const r = await createGroupKillingCliRunner(script("setTimeout(() => {}, 6000);"), { timeoutMs: 300, running: new Set(), inProcessGroup: true })(["x"]);
    expect(r.exitCode).toBe(TIMED_OUT_EXIT_CODE);
    expect(Date.now() - started).toBeLessThan(3000);
    // The answer says what was killed: the call, not a group it does not lead.
    expect(r.stderr).toContain("the call was killed");
    expect(r.stderr).not.toContain("process group");
  }, 15_000);

  it(`P52e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a call in a group of its own past its timeout still says its process group was killed`, async () => {
    const r = await createGroupKillingCliRunner(script("setTimeout(() => {}, 6000);"), { timeoutMs: 300, running: new Set() })(["x"]);
    expect(r.exitCode).toBe(TIMED_OUT_EXIT_CODE);
    expect(r.stderr).toContain("the process group was killed");
  }, 15_000);

  const holdingCall = async (trigger: (proc: ReturnType<typeof fakeProc>) => void): Promise<void> => {
    const base = mkdtempSync(join(root, "q-"));
    mkdirSync(join(base, "vault"));
    const proc = fakeProc();
    const stdin = new PassThrough();
    stdin.write(`${"e".repeat(64)}\n`);
    let held: Set<number> | null = null;
    const listening = await startProfileProcess(settingsIn(join(base, "vault")), {
      version: "t",
      makeRunner: (running) => {
        held = running;
        return async () => ({ stdout: "{}", stderr: "", exitCode: 0 });
      },
      proc,
      stdin,
    });
    const { spawn } = await import("child_process");
    // A call of the profile process: in its group (here the test's), not a group leader.
    const call = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
    try {
      await once(call, "spawn");
      (held as unknown as Set<number>).add(call.pid as number);
      trigger(proc);
      await until(() => call.exitCode !== null || call.signalCode !== null, 3000);
    } finally {
      call.kill("SIGKILL");
      if (listening.listening) listening.close();
    }
  };

  it(`P52d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a call of a profile process past its timeout answers at once even when a process it started holds its output`, async () => {
    const started = Date.now();
    const r = await createGroupKillingCliRunner(
      script('import { spawn } from "child_process"; spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], { stdio: ["ignore", "inherit", "inherit"] }); setTimeout(() => {}, 6000);'),
      { timeoutMs: 300, running: new Set(), inProcessGroup: true },
    )(["x"]);
    expect(r.exitCode).toBe(TIMED_OUT_EXIT_CODE);
    expect(Date.now() - started).toBeLessThan(3000);
  }, 15_000);

  it(`P52f @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a call of a profile process that has exited but left its output held answers at once past its timeout`, async () => {
    const started = Date.now();
    const r = await createGroupKillingCliRunner(
      script('import { spawn } from "child_process"; spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();'),
      { timeoutMs: 300, running: new Set(), inProcessGroup: true },
    )(["x"]);
    expect(r.exitCode).toBe(TIMED_OUT_EXIT_CODE);
    expect(Date.now() - started).toBeLessThan(3000);
  }, 15_000);

  it(`P53 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the stop of a profile process kills the calls it runs`, async () => {
    await holdingCall((proc) => proc.emit("SIGTERM"));
  }, 15_000);

  it(`P53b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the exit of a profile process kills the calls it runs`, async () => {
    await holdingCall((proc) => proc.emit("exit"));
  }, 15_000);

  it(`P22 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profile process reads its secret, prints ready on an owner-only socket, and exits when its stdin closes`, async () => {
    const p = await startFake();
    try {
      expect(p.proc.stdout.text).toBe("ready\n");
      expect(statSync(p.socket).mode & 0o077).toBe(0);
      p.stdin.end();
      await until(() => p.proc.exits.length > 0);
      expect(p.proc.exits).toEqual([0]);
    } finally {
      p.close();
    }
  });

  it(`P22b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profile process makes every file it writes owner-only (umask 077)`, async () => {
    const p = await startFake();
    try {
      expect(p.proc.masks).toEqual([0o077]);
    } finally {
      p.stdin.end();
      p.close();
    }
  });

  it(`P22c @req:d8949e7d-b20a-4591-8041-8e061dcdea46 without the generation's secret the profile process answers 401 and runs nothing`, async () => {
    const p = await startFake();
    try {
      const refused = await send(p.socket, "POST", "/mcp", toolCall("search", { text: "x" }), { "Content-Type": "application/json" });
      expect(refused.status).toBe(401);
      const wrong = await send(p.socket, "POST", "/mcp", toolCall("search", { text: "x" }), { "Content-Type": "application/json", "x-exocortex-generation-secret": "c".repeat(64) });
      expect(wrong.status).toBe(401);
      // 64 characters but more bytes: refused, and the process lives on.
      const wide = await send(p.socket, "POST", "/mcp", toolCall("search", { text: "x" }), { "Content-Type": "application/json", "x-exocortex-generation-secret": "\u00e9".repeat(64) });
      expect(wide.status).toBe(401);
      expect(p.proc.stderr.text).toBe("");
      const answer = await send(p.socket, "POST", "/mcp", toolCall("search", { text: "x" }), { "Content-Type": "application/json", "x-exocortex-generation-secret": p.secret });
      expect(answer.status).toBe(200);
    } finally {
      p.stdin.end();
      p.close();
    }
  });

  it(`P22d @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profile process journals each call naming its profile`, async () => {
    const p = await startFake();
    try {
      const answer = await send(p.socket, "POST", "/mcp", toolCall("search", { text: "x" }), { "Content-Type": "application/json", "x-exocortex-generation-secret": p.secret });
      expect(answer.status).toBe(200);
      const entry = JSON.parse(p.proc.stderr.text.trim().split("\n").pop() as string) as Record<string, unknown>;
      expect(entry).toMatchObject({ profile: "dev", tool: "search", outcome: "ok" });
    } finally {
      p.stdin.end();
      p.close();
    }
  });

  it(`P22e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profile process whose first stdin line is not a 64-hex secret refuses to start`, async () => {
    const base = mkdtempSync(join(root, "q-"));
    mkdirSync(join(base, "vault"));
    const stdin = new PassThrough();
    stdin.write("not-a-secret\n");
    await expect(
      startProfileProcess(settingsIn(join(base, "vault")), { version: "t", makeRunner: () => async () => ({ stdout: "{}", stderr: "", exitCode: 0 }), proc: fakeProc(), stdin }),
    ).rejects.toThrow(/generation secret/);
    stdin.end();
  });
});

// ------------------------------------------------------------------ paths with a dot

describe("mcp --http profile processes — paths starting with a dot", () => {
  it(`P23 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 asset_card and get_body refuse a path with a segment starting with a dot before the CLI runs`, async () => {
    const base = mkdtempSync(join(root, "v-"));
    mkdirSync(join(base, ".exocortex", "parked"), { recursive: true });
    writeFileSync(join(base, ".exocortex", "parked", "a.md"), "x");
    mkdirSync(join(base, "notes"));
    writeFileSync(join(base, "notes", "a.md"), "x");
    for (const path of [".exocortex/parked/a.md", "notes/.obsidian/x.md", ".hidden.md"]) {
      expect(pathLeavesVault(base, path)).toMatch(/segment starting with \./);
    }
    expect(pathLeavesVault(base, "notes/a.md")).toBeNull();
    const calls: string[][] = [];
    const server = new McpServer({
      runCli: async (args) => {
        calls.push([...args]);
        return { stdout: "{}", stderr: "", exitCode: 0 };
      },
      version: "t",
      readOnly: { vault: base, log: () => undefined },
    });
    for (const [name, args] of [
      ["get_body", { path: ".exocortex/parked/a.md" }],
      ["asset_card", { target: ".exocortex/parked/a.md" }],
    ] as const) {
      const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      const result = (response as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/starting with \./);
    }
    expect(calls).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ the sandbox (macOS)

describe("mcp --http profile processes — the sandbox profile text", () => {
  it(`P24 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the sandbox profile denies by default on the system base, allows the installation, re-denies the server's paths, allows ancestors' metadata and the generation's writable parts, its socket, node and signals to itself and its children`, () => {
    const text = sandboxProfile({ generation: "/srv/copies/dev/g1", readOnly: ["/opt/node/bin/node", "/opt/cli"], denied: ["/srv/copies", "/srv/stage", "/srv/auth"], node: "/opt/node/bin/node" });
    const lines = text.split("\n");
    expect(lines.slice(0, 3)).toEqual(["(version 1)", "(deny default)", '(import "system.sb")']);
    const firmlink = lines.indexOf('(deny file-read* file-write* (subpath "/System/Volumes/Data"))');
    const install = lines.indexOf('(allow file-read* (subpath "/opt/node/bin/node") (subpath "/opt/cli"))');
    const reDeny = lines.indexOf('(deny file-read* file-write* (subpath "/srv/copies") (subpath "/srv/stage") (subpath "/srv/auth"))');
    const generationDir = lines.indexOf('(allow file-read* (literal "/srv/copies/dev/g1"))');
    const writable = lines.indexOf('(allow file-read* file-write* (subpath "/srv/copies/dev/g1/vault") (subpath "/srv/copies/dev/g1/home") (subpath "/srv/copies/dev/g1/tmp"))');
    expect([firmlink, install, reDeny, generationDir, writable].every((n) => n > 2)).toBe(true);
    // Last matching rule wins between subpaths: the installation before the re-deny, the generation's parts after it.
    expect(firmlink < install && install < reDeny && reDeny < generationDir && generationDir < writable).toBe(true);
    expect(lines).toContain('(allow network-bind network-inbound file-read-metadata (literal "/srv/copies/dev/g1/s.sock"))');
    expect(lines).toContain('(allow file-write-create (require-all (literal "/srv/copies/dev/g1/s.sock") (vnode-type SOCKET)))');
    expect(lines).toContain('(allow file-read-metadata (literal "/") (literal "/srv") (literal "/srv/copies") (literal "/srv/copies/dev") (literal "/opt") (literal "/opt/node") (literal "/opt/node/bin"))');
    expect(lines).toContain('(allow process-exec (literal "/opt/node/bin/node"))');
    expect(lines.filter((l) => l.includes("process-exec"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("(allow signal"))).toEqual(["(allow signal (target children))"]);
    // No code mapped from the generation or the installation; the three parts themselves stay in place.
    expect(lines.slice(-2)).toEqual([
      '(deny file-map-executable (subpath "/srv/copies/dev/g1") (subpath "/opt/node/bin/node") (subpath "/opt/cli"))',
      '(deny file-write-unlink file-write-create file-write-mode file-write-owner (literal "/srv/copies/dev/g1/vault") (literal "/srv/copies/dev/g1/home") (literal "/srv/copies/dev/g1/tmp"))',
    ]);
    // Nothing else opened: no default allow, no outbound network, no device tree, no wider writes.
    expect(text).not.toMatch(/\(allow default\)|network-outbound|\(subpath "\/dev"\)|\(subpath "\/usr"\)|mach-lookup|process-info/);
    expect(text).not.toMatch(/file-write\* \(subpath "\/srv\/copies\/dev\/g1"\)/);
    expect(() => sandboxProfile({ generation: '/a"b', readOnly: ["/x"], denied: [], node: "/x/n" })).toThrow(/quote/);
    expect(() => sandboxProfile({ generation: "/a", readOnly: [], denied: [], node: "/x/n" })).toThrow(/installation/);
  });

  it(`P33b @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the homes an installation must not hold are the server's and the account's`, () => {
    expect(protectedHomes("/srv/service-home")).toEqual(["/srv/service-home", realpathSync.native(userInfo().homedir)]);
  });

  it(`P33 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an installation that holds the home or a server path, or lies inside one, is refused`, () => {
    expect(() => checkReadOnly(["/opt/node", "/opt/cli"], ["/srv/copies", "/srv/stage"], ["/home/u"])).not.toThrow();
    expect(() => checkReadOnly(["/home"], ["/srv/copies"], ["/home/u"])).toThrow(/holds the home/);
    // Every home counts: the service's and the account's.
    expect(() => checkReadOnly(["/Users"], ["/srv/copies"], ["/srv/service-home", "/Users/acct"])).toThrow(/holds the home directory \/Users\/acct/);
    expect(() => checkReadOnly(["/srv"], ["/srv/copies"], ["/home/u"])).toThrow(/holds \/srv\/copies/);
    expect(() => checkReadOnly(["/srv/stage/cli"], ["/srv/stage"], ["/home/u"])).toThrow(/lies inside \/srv\/stage/);
  });
});

/** The production sandbox launcher around the fake, guarding the stand's copies and source. */
const sandboxed = (copies: string, source: string): ProfileLauncher => sandboxLauncher(fakeEntry, 60, { denied: [copies, source], home: realpathSync(process.env.HOME as string) });

darwinOnly("mcp --http profile processes — the sandbox (macOS)", () => {
  it(`S1 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec the process of one profile reads its copy and gets EPERM on the copy of another, the source, a file outside, through the firmlink, by a hard link or a clone`, async () => {
    const outside = join(root, "outside-secret.txt");
    writeFileSync(outside, "secret");
    await withPool(
      async (s) => {
        const work = seen(await poolCall(s, "work"));
        const workFile = join(work.cwd, "vault", work.files[0]);
        const own = seen(await poolCall(s, "personal"));
        const ownFile = join(own.cwd, "vault", own.files[0]);
        expect(seen(await poolCall(s, "personal", { read: ownFile })).read).toBe("ok");
        expect(seen(await poolCall(s, "personal", { realpath: true })).probe.realpath).toBe("ok");
        expect(seen(await poolCall(s, "personal", { read: workFile })).read).toBe("EPERM");
        expect(seen(await poolCall(s, "personal", { read: join(s.source, "assetspaces/acme/exoas-b/b/b1.md") })).read).toBe("EPERM");
        expect(seen(await poolCall(s, "personal", { read: outside })).read).toBe("EPERM");
        expect(seen(await poolCall(s, "personal", { read: "/System/Volumes/Data" + workFile })).read).toBe("EPERM");
        const linked = seen(await poolCall(s, "personal", { link: outside, clone: outside })).probe;
        expect(linked).toEqual({ link: "EPERM", clone: "EPERM" });
        // The files are there and readable outside the sandbox: the refusals come from the sandbox.
        expect(statSync(workFile).isFile()).toBe(true);
        expect(readFileSync(outside, "utf8")).toBe("secret");
      },
      { launcher: sandboxed },
    );
  });

  it(`S6 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec an installation that holds the copies does not reopen them: the re-deny comes after it`, async () => {
    const { spawn } = await import("child_process");
    const base = realpathSync(mkdtempSync(join(root, "r-")));
    const copies = join(base, "copies");
    const gen = join(copies, "p", "g1");
    mkdirSync(join(gen, "home"), { recursive: true });
    mkdirSync(join(copies, "q", "g1"), { recursive: true });
    writeFileSync(join(copies, "q", "g1", "secret.md"), "q");
    writeFileSync(join(base, "beside.md"), "installation file");
    const node = realpathSync(process.execPath);
    const profile = sandboxProfile({ generation: gen, readOnly: [base, node], denied: [copies], node });
    const probe = `const fs=require("fs");const r=(p)=>{try{fs.readFileSync(p);return "ok"}catch(e){return e.code}};console.log(JSON.stringify({beside:r(${JSON.stringify(join(base, "beside.md"))}),other:r(${JSON.stringify(join(copies, "q", "g1", "secret.md"))})}))`;
    const out = await new Promise<string>((resolvePromise) => {
      const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, node, "-e", probe], { cwd: gen, env: { HOME: join(gen, "home"), PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (c: Buffer) => (text += c.toString()));
      child.on("close", () => resolvePromise(text));
    });
    expect(JSON.parse(out.trim())).toEqual({ beside: "ok", other: "EPERM" });
  });

  it(`S3 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process writes only into its copy, home and temporary directory`, async () => {
    await withPool(
      async (s) => {
        const own = seen(await poolCall(s, "personal"));
        expect(seen(await poolCall(s, "personal", { write: join(own.cwd, "tmp", "w.txt") })).wrote).toBe("ok");
        expect(seen(await poolCall(s, "personal", { write: join(root, "outside.txt") })).wrote).toBe("EPERM");
        expect(seen(await poolCall(s, "personal", { write: join(s.copies, "personal", "beside.txt") })).wrote).toBe("EPERM");
        // The installation (the CLI package) is read-only.
        expect(seen(await poolCall(s, "personal", { write: join(root, "pkg", "x.txt") })).wrote).toBe("EPERM");
        expect(existsSync(join(root, "outside.txt"))).toBe(false);
        expect(existsSync(join(root, "pkg", "x.txt"))).toBe(false);
      },
      { launcher: sandboxed },
    );
  });

  it(`S7 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process cannot open a terminal of the user`, async () => {
    const { spawn } = await import("child_process");
    const pty = spawn("python3", ["-c", "import os,time;m,s=os.openpty();print(os.ttyname(s),flush=True);time.sleep(60)"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const name = await new Promise<string>((resolvePromise, reject) => {
        let text = "";
        pty.on("error", reject);
        pty.stdout.on("data", (c: Buffer) => {
          text += c.toString();
          if (text.includes("\n")) resolvePromise(text.trim());
        });
      });
      expect(name).toMatch(/^\/dev\/ttys\d+$/);
      await withPool(
        async (s) => {
          expect(seen(await poolCall(s, "personal", { tty: name })).probe.tty).toBe("EPERM");
        },
        { launcher: sandboxed },
      );
    } finally {
      pty.kill("SIGKILL");
    }
  });

  it(`S8 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process signals only itself and its children: not another process of the user, not the server`, async () => {
    const { spawn } = await import("child_process");
    const sleeper = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    try {
      await withPool(
        async (s) => {
          const probe = seen(await poolCall(s, "personal", { signal: sleeper.pid as number, signalParent: true, childGroup: true, signalSelf: true })).probe;
          expect(probe).toEqual({ signal: "EPERM", signalParent: "EPERM", childGroup: "killed", signalSelf: "ok" });
          expect(sleeper.exitCode).toBeNull();
          expect(sleeper.signalCode).toBeNull();
        },
        { launcher: sandboxed },
      );
    } finally {
      sleeper.kill("SIGKILL");
    }
  });

  /** A native library whose constructor says that it ran. */
  const ctorDylib = (): string => {
    const dir = join(root, "native");
    const lib = join(dir, "ctor.dylib");
    if (existsSync(lib)) return lib;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ctor.c"), '#include <stdio.h>\n__attribute__((constructor)) static void ran(void) { fputs("NATIVE_CTOR_RAN\\n", stderr); }\n');
    const built = spawnSync("xcrun", ["clang", "-dynamiclib", "-o", lib, join(dir, "ctor.c")]);
    if (built.status !== 0) throw new Error(`S13 needs xcrun clang: ${String(built.stderr)}`);
    return lib;
  };

  it(`S13 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process maps no native code from its generation: not by dlopen of its copy, home or temporary directory, not through a descriptor, not by DYLD_INSERT_LIBRARIES`, async () => {
    const lib = ctorDylib();
    const plant = (cwd: string): string[] => ["tmp", "vault", "home"].map((part) => {
      const to = join(cwd, part, "ctor.dylib");
      copyFileSync(lib, to);
      return to;
    });
    const args = (parts: string[]) => ({ dlopen: parts, dlopenFd: parts[0], dyldInsert: parts[0] });
    // Without the sandbox the same probe maps the library and runs it: the probe is not vacuous.
    await withPool(async (s) => {
      const parts = plant(seen(await poolCall(s, "personal")).cwd);
      expect(seen(await poolCall(s, "personal", args(parts))).probe).toEqual({ dlopen0: "mapped", dlopen1: "mapped", dlopen2: "mapped", dlopenFd: "mapped", dyldInsert: "ran" });
    });
    await withPool(
      async (s) => {
        const parts = plant(seen(await poolCall(s, "personal")).cwd);
        expect(seen(await poolCall(s, "personal", args(parts))).probe).toEqual({ dlopen0: "refused", dlopen1: "refused", dlopen2: "refused", dlopenFd: "refused", dyldInsert: "refused" });
      },
      { launcher: sandboxed },
    );
  }, 30_000);

  it(`S14 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process cannot move, replace or re-mode its copy, home or temporary directory, and still writes in them`, async () => {
    await withPool(
      async (s) => {
        const probe = seen(await poolCall(s, "personal", { parts: true })).probe;
        expect(probe).toEqual({ renameVault: "EPERM", renameHome: "EPERM", chmodTmp: "EPERM", writeInTmp: "ok" });
      },
      { launcher: sandboxed },
    );
  }, 15_000);

  it(`S15 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec killAll kills what a profile process runs in its group`, async () => {
    await withPool(
      async (s) => {
        const pid = Number(seen(await poolCall(s, "personal", { spawnInGroup: true })).probe.spawnInGroup);
        expect(alive(pid)).toBe(true);
        s.pool.killAll();
        await until(() => !alive(pid), 3000);
      },
      { launcher: sandboxed },
    );
  }, 15_000);

  it(`P15h @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a --vault through the /System firmlink stops the start`, async () => {
    await expect(withHttp(async () => undefined, { vaultArg: (vault) => `/System/Volumes/Data${vault}` })).rejects.toThrow(/profile processes cannot start: --vault .*firmlink/);
  }, 15_000);

  it(`P15j @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an auth state through the /System firmlink stops the start`, async () => {
    await expect(withHttp(async () => undefined, { authArg: (dir) => `/System/Volumes/Data${dir}` })).rejects.toThrow(/profile processes cannot start: --auth-state .*firmlink/);
  }, 15_000);

  it(`P15k @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a profiles file through the /System firmlink stops the start`, async () => {
    await expect(withHttp(async () => undefined, { profilesArg: (file) => `/System/Volumes/Data${file}` })).rejects.toThrow(/profile processes cannot start: the profiles file .*firmlink/);
  }, 15_000);

  it(`P15l @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a store through the /System firmlink stops the start`, async () => {
    await expect(withHttp(async () => undefined, { storeArg: (root) => `/System/Volumes/Data${root}` })).rejects.toThrow(/profile processes cannot start: the store .*firmlink/);
  }, 15_000);

  it(`P50e @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a trash entry holding file flags is removed at start`, async () => {
    await withPool(async (s) => {
      const d = join(s.copies, TRASH, "flags", "d");
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "f"), "x");
      expect(spawnSync("/usr/bin/chflags", ["uchg", join(d, "f")]).status).toBe(0);
      expect(spawnSync("/usr/bin/chflags", ["uappnd", d]).status).toBe(0);
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
    });
  }, 15_000);

  it(`P50f @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a trash entry holding an ACL that denies deletion is removed at start`, async () => {
    await withPool(async (s) => {
      const d = join(s.copies, TRASH, "acl", "d");
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "f"), "x");
      expect(spawnSync("/bin/chmod", ["+a", "everyone deny delete", join(d, "f")]).status).toBe(0);
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
    });
  }, 15_000);

  it(`P50j @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a trash entry whose flagged file or directory sits under a directory closed to its owner is removed at start`, async () => {
    await withPool(async (s) => {
      const a = join(s.copies, TRASH, "under-a", "d");
      mkdirSync(a, { recursive: true });
      writeFileSync(join(a, "f"), "x");
      expect(spawnSync("/usr/bin/chflags", ["uchg", join(a, "f")]).status).toBe(0);
      chmodSync(a, 0o000);
      const e = join(s.copies, TRASH, "under-e", "d");
      mkdirSync(join(e, "g"), { recursive: true });
      expect(spawnSync("/usr/bin/chflags", ["uchg", join(e, "g")]).status).toBe(0);
      chmodSync(e, 0o000);
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
    });
  }, 15_000);

  it(`P50k @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a trash entry whose file holds an ACL that denies deletion under a directory closed to its owner is removed at start`, async () => {
    await withPool(async (s) => {
      const b = join(s.copies, TRASH, "under-b", "d");
      mkdirSync(b, { recursive: true });
      writeFileSync(join(b, "f"), "x");
      expect(spawnSync("/bin/chmod", ["+a", "everyone deny delete", join(b, "f")]).status).toBe(0);
      chmodSync(b, 0o000);
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
    });
  }, 15_000);

  it(`P50l @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a trash entry layering closed directories and flags two deep is removed at start`, async () => {
    await withPool(async (s) => {
      const d = join(s.copies, TRASH, "layers", "d");
      const g = join(d, "g");
      mkdirSync(g, { recursive: true });
      writeFileSync(join(g, "f"), "x");
      expect(spawnSync("/usr/bin/chflags", ["uchg", join(g, "f")]).status).toBe(0);
      chmodSync(g, 0o000);
      expect(spawnSync("/usr/bin/chflags", ["uchg", g]).status).toBe(0);
      chmodSync(d, 0o000);
      await s.pool.sweep();
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
    });
  }, 15_000);

  it(`S16 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process can build a tree deeper than any absolute path, and its generation is still removed`, async () => {
    await withPool(
      async (s) => {
        const first = seen(await poolCall(s, "personal", { deepTree: 12, longPath: true }));
        expect(first.probe).toEqual({ deepTree: "ok", longPath: "1023" });
        const genId = first.cwd.split("/").pop() as string;
        await until(() => s.removed.includes(`personal/${genId}`)).catch((error: Error) => {
          throw new Error(`${error.message}; the pool's log:\n${s.logs.join("\n")}`);
        });
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      },
      { launcher: sandboxed, idleMs: 150 },
    );
  }, 30_000);

  it(`S9 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process cannot listen on TCP nor watch the user's files`, async () => {
    await withPool(
      async (s) => {
        const probe = seen(await poolCall(s, "personal", { listen: true, watch: realpathSync(process.env.HOME as string) })).probe;
        expect(probe.listen).toBe("EPERM");
        expect(probe.watch).not.toBe("started");
      },
      { launcher: sandboxed },
    );
  });

  it(`S10 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec the generation directory is read-only for its process: the socket cannot be moved or removed, nothing new appears beside it`, async () => {
    await withPool(
      async (s) => {
        const probe = seen(await poolCall(s, "personal", { inGeneration: true })).probe;
        expect(probe).toEqual({ mkdirInGeneration: "EPERM", writeInGeneration: "EPERM", renameSocket: "EPERM", unlinkSocket: "EPERM" });
        // The router still reaches the same process.
        expect(seen(await poolCall(s, "personal")).profile).toBe("personal");
      },
      { launcher: sandboxed },
    );
  });

  it(`S11 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec the socket path of a generation can hold only a socket: a link put there before binding is refused`, async () => {
    const { spawn } = await import("child_process");
    const base = realpathSync(mkdtempSync(join(root, "k-")));
    const gen = join(base, "copies", "p", "g1");
    const layout = generationLayout(gen);
    for (const dir of [layout.vault, layout.home, layout.tmp]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(base, "elsewhere.sock"), "x");
    const node = realpathSync(process.execPath);
    const profile = sandboxProfile({ generation: gen, readOnly: [node], denied: [join(base, "copies")], node });
    const probe = `const fs=require("fs");try{fs.symlinkSync(${JSON.stringify(join(base, "elsewhere.sock"))},${JSON.stringify(layout.socket)});console.log("linked")}catch(e){console.log(e.code)}`;
    const out = await new Promise<string>((resolvePromise) => {
      const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, node, "-e", probe], { cwd: gen, env: { HOME: layout.home, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (c: Buffer) => (text += c.toString()));
      child.on("close", () => resolvePromise(text));
    });
    expect(out.trim()).toBe("EPERM");
    expect(existsSync(layout.socket)).toBe(false);
  });

  it(`S12 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process resolves the real path of its installation: the ancestors' metadata is allowed`, async () => {
    const { spawn } = await import("child_process");
    const base = realpathSync(mkdtempSync(join(root, "j-")));
    const gen = join(base, "copies", "p", "g1");
    const layout = generationLayout(gen);
    for (const dir of [layout.vault, layout.home, layout.tmp]) mkdirSync(dir, { recursive: true });
    mkdirSync(join(base, "install", "lib"), { recursive: true });
    writeFileSync(join(base, "install", "lib", "code.js"), "x");
    const node = realpathSync(process.execPath);
    const profile = sandboxProfile({ generation: gen, readOnly: [join(base, "install"), node], denied: [join(base, "copies")], node });
    const target = join(base, "install", "lib", "code.js");
    const probe = `const fs=require("fs");try{console.log(fs.realpathSync(${JSON.stringify(target)})===${JSON.stringify(target)}?"ok":"other")}catch(e){console.log(e.code)}`;
    const out = await new Promise<string>((resolvePromise) => {
      const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, node, "-e", probe], { cwd: gen, env: { HOME: layout.home, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (c: Buffer) => (text += c.toString()));
      child.on("close", () => resolvePromise(text));
    });
    expect(out.trim()).toBe("ok");
  });

  it(`S4 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process cannot connect to the socket of another generation, nor over TCP`, async () => {
    const { createServer } = await import("net");
    const tcp = createServer((c) => c.end());
    await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", () => r()));
    const port = (tcp.address() as { port: number }).port;
    try {
      await withPool(
        async (s) => {
          const work = seen(await poolCall(s, "work"));
          const workSocket = join(work.cwd, "s.sock");
          expect(existsSync(workSocket)).toBe(true);
          expect(seen(await poolCall(s, "personal", { connect: workSocket })).connected).toBe("EPERM");
          expect(seen(await poolCall(s, "personal", { tcp: port })).connected).toBe("EPERM");
        },
        { launcher: sandboxed },
      );
    } finally {
      tcp.close();
    }
  });

  it(`S5 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec a profile process cannot execute a binary other than node`, async () => {
    await withPool(
      async (s) => {
        expect(seen(await poolCall(s, "personal", { exec: "/bin/sh" })).exec).toBe("EPERM");
        expect(seen(await poolCall(s, "personal", { exec: "/usr/bin/env" })).exec).toBe("EPERM");
      },
      { launcher: sandboxed },
    );
  });
});

const cliDist = join(__dirnameOf(), "..", "..", "dist", "index.js");
function __dirnameOf(): string {
  return new URL(".", import.meta.url).pathname;
}
const withRealCli = darwinSandbox ? describe : describe.skip;

/** The newest modification time under a directory (following links). */
function newestUnder(dir: string): number {
  let newest = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stats = statSync(path);
    newest = Math.max(newest, stats.isDirectory() ? newestUnder(path) : stats.mtimeMs);
  }
  return newest;
}

withRealCli("mcp --http profile processes — the real CLI under the sandbox (macOS, built bundle)", () => {
  beforeAll(async () => {
    // S2 must not pass on a stale bundle nor skip without one: build it when missing or older than the sources.
    const pkg = join(__dirnameOf(), "..", "..");
    if (!existsSync(cliDist) || statSync(cliDist).mtimeMs < newestUnder(join(pkg, "src"))) {
      const { execFileSync } = await import("child_process");
      execFileSync("npm", ["run", "build"], { cwd: pkg, stdio: "ignore" });
    }
    expect(existsSync(cliDist)).toBe(true);
  }, 300_000);

  it(`S2 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the real profile process under sandbox-exec answers get_body from its copy and journals the call with its profile`, async () => {
    await withPool(
      async (s) => {
        const answer = await poolCall(s, "personal", { path: "assetspaces/acme/exoas-a/a/a1.md" }, "get_body");
        expect(answer.status).toBe(200);
        expect(answer.body).toContain("body of a1.md");
        const refused = await poolCall(s, "personal", { path: "assetspaces/acme/exoas-b/b/b1.md" }, "get_body");
        expect(refused.body).not.toContain("body of b1.md");
        // The graph tools run under the sandbox too: a card by uid finds the copy's asset, not the other profile's.
        const uidOf = (rel: string): string => (/exo__Asset_uid: (\S+)/.exec(readFileSync(join(s.source, rel), "utf8")) as RegExpExecArray)[1];
        const card = await poolCall(s, "personal", { target: uidOf("assetspaces/acme/exoas-a/a/a1.md") }, "asset_card");
        expect(JSON.parse(card.body).result.isError).not.toBe(true);
        expect(card.body).toContain("assetspaces/acme/exoas-a/a/a1.md");
        const foreign = await poolCall(s, "personal", { target: uidOf("assetspaces/acme/exoas-b/b/b1.md") }, "asset_card");
        expect(foreign.body).not.toContain("exoas-b/b/b1.md");
        const query = await poolCall(s, "personal", { query: "ASK { ?s ?p ?o }" }, "sparql_query");
        expect(JSON.parse(query.body).result.isError).not.toBe(true);
        expect(s.logs.some((l) => l.includes('"profile":"personal"') && l.includes('"tool":"get_body"'))).toBe(true);
      },
      { launcher: (copies, source) => sandboxLauncher(cliDist, 60, { denied: [copies, source], home: realpathSync(process.env.HOME as string) }) },
    );
  }, 60_000);
});

void once;
