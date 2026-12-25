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
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync, symlinkSync, chmodSync, statSync, realpathSync } from "fs";
import { join } from "path";
import { request } from "http";
import { EventEmitter, once } from "events";
import { PassThrough } from "stream";
import { randomUUID } from "crypto";

import { McpServer } from "../../src/mcp/McpServer.js";
import { pathLeavesVault } from "../../src/mcp/readTools.js";
import { STATE_FILES, AuthStore, ensureStateDir } from "../../src/mcp/oauth/authState.js";
import { startHttpMode, startProfileProcess } from "../../src/commands/mcp.js";
import { parseProfilesConfig, prepareCopies, readProfilesConfig, ProfilesConfigError, type ProfilesConfig } from "../../src/mcp/profiles/profileConfig.js";
import { cloneFolders, planCopy } from "../../src/mcp/profiles/profileCopy.js";
import { ProfilePool, TRASH, BUILD_RETRY_FLOOR_MS } from "../../src/mcp/profiles/profilePool.js";
import { sandboxLauncher, sandboxProfile, unsandboxedLauncherForTests, type ProfileLauncher } from "../../src/mcp/profiles/profileSandbox.js";
import { registryVaultPath, resolveStoreRoot, storeContext } from "../../src/services/store/cliStore.js";

const REQ = "d8949e7d-b20a-4591-8041-8e061dcdea46";
void REQ;

const PUBLIC_URL = "https://mcp.example.test";
const T0 = Date.parse("2026-12-25T06:00:00Z");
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
import { readdirSync, readFileSync, unlinkSync, existsSync } from "fs";
import { join } from "path";
const arg = (n) => { const i = process.argv.indexOf(n); return i === -1 ? "" : process.argv[i + 1]; };
const socket = arg("--socket"), vault = arg("--vault"), profile = arg("--profile-name");
const list = (rel = "") => { const out = []; for (const e of readdirSync(join(vault, rel), { withFileTypes: true })) { const r = rel ? rel + "/" + e.name : e.name; if (e.isDirectory()) out.push(...list(r)); else out.push(r); } return out; };
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let msg = {};
    try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    const args = (msg.params && msg.params.arguments) || {};
    const answer = () => {
      let read = null;
      if (typeof args.read === "string") { try { readFileSync(args.read); read = "ok"; } catch (e) { read = e.code; } }
      const text = JSON.stringify({ profile, tool: msg.params && msg.params.name, files: list().sort(), authorization: req.headers.authorization ?? null, read, cwd: process.cwd(), env: Object.keys(process.env).sort() });
      const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: { content: [{ type: "text", text }] } });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) });
      res.end(body);
    };
    const delay = Number(args.delayMs ?? 0);
    if (delay > 0) setTimeout(answer, delay); else answer();
  });
});
if (existsSync(socket)) unlinkSync(socket);
server.listen(socket, () => process.stdout.write("ready\\n"));
process.on("SIGTERM", () => {});
process.stdin.on("end", () => setTimeout(() => process.exit(0), 300));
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
  rmSync(root, { recursive: true, force: true });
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
  options: { spec?: SourceSpec; idleMs?: number; maxAgeMs?: number; launcher?: ProfileLauncher; plan?: (source: string, exo: string) => ReturnType<typeof planCopy>; onLog?: (line: string, copies: string) => void } = {},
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
    launcher: options.launcher ?? launcher,
    log: (line) => {
      options.onLog?.(line, prepared.copies);
      logs.push(line);
    },
    now: () => clock.t,
    warmUp: true,
    ...(options.plan === undefined ? {} : { plan: options.plan }),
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
  cwd: string;
  env: string[];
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
  it(`P1 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a copy holds exactly the mount folders of the effective set, owner-only, without dot entries`, async () => {
    await withPool(async (s) => {
      const answer = seen(await poolCall(s, "personal"));
      expect(answer.files).toEqual(["assetspaces/acme/exoas-a/a/a1.md", "assetspaces/acme/exoas-a/a/a2.md"]);
      const gen = generationsOf(s.copies, "personal");
      expect(gen).toHaveLength(1);
      const vault = join(s.copies, "personal", gen[0], "vault");
      expect(statSync(join(vault, "assetspaces")).mode & 0o777).toBe(0o700);
      expect(statSync(join(vault, "assetspaces/acme/exoas-a/a/a1.md")).mode & 0o777).toBe(0o600);
      expect(existsSync(join(vault, ".exocortex"))).toBe(false);
      expect(existsSync(join(vault, "assetspaces/acme/registry"))).toBe(false);
      expect(statSync(s.copies).mode & 0o777).toBe(0o700);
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
        expect(beforeCopy).toEqual([true]);
      },
      {
        onLog: (line, copies) => {
          if (line.includes("profile dev: effective set")) beforeCopy.push(!existsSync(join(copies, "dev")));
        },
      },
    );
  });

  it(`P3 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 an AssetSpace of the set without a mount folder or without a descriptor refuses the build with 503 profile_unavailable`, async () => {
    const spec: SourceSpec = { profiles: { ...STANDARD.profiles, [EXO.work]: [AS.b, AS.c], [EXO.dev]: [AS.a, "aaaaaaaa-0000-4000-8000-0000000000ff"] }, folders: STANDARD.folders };
    await withPool(
      async (s) => {
        const answer = await poolCall(s, "work");
        expect(answer.status).toBe(503);
        expect(JSON.parse(answer.body).error).toBe("profile_unavailable");
        expect(s.logs.join("\n")).toMatch(new RegExp(`AssetSpace ${AS.c} of the effective set has no mount folder in the source`));
        const dev = await poolCall(s, "dev");
        expect(dev.status).toBe(503);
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
  it(`P6 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 two calls to a cold profile cause one build; a caller going away does not stop it`, async () => {
    await withPool(async (s) => {
      const handler = s.pool.handler("dev");
      if (handler === undefined) throw new Error("no handler");
      const { createServer } = await import("http");
      const socket = join(mkdtempSync(join(root, "h-")), "h.sock");
      const server = createServer((req, res) => void handler(req, res));
      await new Promise<void>((done) => server.listen(socket, () => done()));
      try {
        // A third caller leaves at once.
        const gone = request({ socketPath: socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json" } });
        gone.on("error", () => undefined);
        gone.end(toolCall("search"));
        setTimeout(() => gone.destroy(), 5);
        const [one, two] = await Promise.all([send(socket, "POST", "/mcp", toolCall("search"), { "Content-Type": "application/json" }), send(socket, "POST", "/mcp", toolCall("search"), { "Content-Type": "application/json" })]);
        expect(seen(one).cwd).toBe(seen(two).cwd);
        expect(s.pool.buildLog.filter((b) => b.profile === "dev")).toHaveLength(1);
        expect(s.launcher.launches).toHaveLength(1);
        expect(s.pool.snapshot("dev").current).not.toBeNull();
      } finally {
        await new Promise<void>((done) => server.close(() => done()));
      }
    });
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
  it(`P11 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a call in flight keeps its generation past the idle time; it is removed after the call, through the trash`, async () => {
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
        // After the call ends and N passes, the generation leaves its folder for the trash first.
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

  it(`P12 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 at start every copy and trash entry left by an earlier run is removed`, async () => {
    await withPool(async (s) => {
      mkdirSync(join(s.copies, "personal", "gold", "vault"), { recursive: true });
      writeFileSync(join(s.copies, "personal", "gold", "vault", "x.md"), "x");
      mkdirSync(join(s.copies, TRASH, "junk"), { recursive: true });
      mkdirSync(join(s.copies, "stray"), { recursive: true });
      await s.pool.sweep();
      expect(readdirSync(s.copies)).toEqual([TRASH]);
      expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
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

  it(`P13 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a malformed profiles file is refused: unknown or missing key, bad uid, relative path, minutes out of range, repeated key`, () => {
    const ok = good("/x/copies", "/x/source");
    expect(parseProfilesConfig(JSON.stringify(ok)).idleMs).toBe(15 * 60_000);
    const bad: Array<[unknown, RegExp]> = [
      [{ ...ok, extra: 1 }, /unknown key "extra"/],
      [{ ...ok, idleMinutes: undefined }, /has no "idleMinutes"/],
      [{ ...ok, idleMinutes: 0 }, /idleMinutes/],
      [{ ...ok, maxAgeMinutes: 1 }, /maxAgeMinutes/],
      [{ ...ok, copies: "copies" }, /absolute path/],
      [{ ...ok, profiles: { dev: { exoProfile: "DEV", source: "/x" } } }, /lower-case uid/],
      [{ ...ok, profiles: { dev: { exoProfile: EXO.dev, source: "rel" } } }, /absolute path/],
      [{ ...ok, profiles: { Dev: { exoProfile: EXO.dev, source: "/x" } } }, /profile name/],
      [{ ...ok, profiles: {} }, /profiles is empty/],
      [{ ...ok, profiles: { dev: { exoProfile: EXO.dev, source: '/x"y' } } }, /quote/],
    ];
    for (const [value, message] of bad) {
      expect(() => parseProfilesConfig(JSON.stringify(value))).toThrow(message);
    }
    expect(() => parseProfilesConfig('{"version":1,"version":1}')).toThrow(/appears twice/);
    expect(() => parseProfilesConfig("{ broken")).toThrow(ProfilesConfigError);
  });

  it(`P14 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profiles file is refused through a symbolic link or when writable by group or others`, () => {
    const base = mkdtempSync(join(root, "f-"));
    const file = join(base, "profiles.json");
    writeFileSync(file, JSON.stringify(good("/x/copies", "/x/source")), { mode: 0o600 });
    expect(readProfilesConfig(file).profiles.size).toBe(1);
    chmodSync(file, 0o620);
    expect(() => readProfilesConfig(file)).toThrow(/writable by group or others/);
    chmodSync(file, 0o600);
    symlinkSync(file, join(base, "link.json"));
    expect(() => readProfilesConfig(join(base, "link.json"))).toThrow(/symbolic link/);
  });

  it(`P15 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the copies directory is made owner-only and refused inside a source, around a source, open to others or too long for a socket`, () => {
    const base = mkdtempSync(join(root, "d-"));
    const source = join(base, "source");
    mkdirSync(source);
    const parse = (copies: string, src = source): ProfilesConfig => parseProfilesConfig(JSON.stringify(good(copies, src)));
    prepareCopies(parse(join(base, "copies")));
    expect(statSync(join(base, "copies")).mode & 0o777).toBe(0o700);
    expect(() => prepareCopies(parse(join(source, "copies")))).toThrow(/inside the source/);
    expect(() => prepareCopies(parse(base))).toThrow(/lies inside copies|open to group/);
    mkdirSync(join(base, "open"), { mode: 0o755 });
    chmodSync(join(base, "open"), 0o755);
    expect(() => prepareCopies(parse(join(base, "open")))).toThrow(/open to group or others/);
    expect(() => prepareCopies(parse(join(base, "c".repeat(90))))).toThrow(/too long for the socket/);
    symlinkSync(join(base, "copies"), join(base, "copies-link"));
    expect(() => prepareCopies(parse(join(base, "copies-link")))).toThrow(/symbolic link/);
    expect(() => prepareCopies(parse(join(base, "copies2"), join(base, "nope")))).toThrow(/does not exist/);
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
}

async function withHttp<T>(
  fn: (s: HttpStand) => Promise<T>,
  options: { profiles?: boolean; register?: boolean; launcher?: ProfileLauncher; leftovers?: boolean } = {},
): Promise<T> {
  const base = mkdtempSync(join(root, "s-"));
  const vault = join(base, "vault");
  mkdirSync(vault);
  const source = join(base, "stage");
  writeSource(source, STANDARD);
  const home = join(base, "home");
  mkdirSync(home);
  const env = { HOME: home };
  if (options.register !== false) {
    await storeContext(resolveStoreRoot(undefined, env), undefined, env).registry.bind(registryVaultPath(source), "personal");
  }
  const authState = ensureStateDir(join(base, "auth"));
  writeFileSync(join(authState, STATE_FILES.access), JSON.stringify(POLICY), { mode: 0o600 });
  const copies = join(base, "copies");
  if (options.leftovers === true) {
    mkdirSync(join(copies, "personal", "gold", "vault"), { recursive: true, mode: 0o700 });
    chmodSync(copies, 0o700);
    writeFileSync(join(copies, "personal", "gold", "vault", "x.md"), "x");
    mkdirSync(join(copies, TRASH, "junk"), { recursive: true });
  }
  const profilesFile = join(base, "profiles.json");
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
  const proc = fakeProc();
  const calls: string[][] = [];
  const launcher = fakeLauncher();
  const clock = { t: T0 };
  const socket = join(base, "s.sock");
  const listening = await startHttpMode(
    { socket, vault, publicUrl: PUBLIC_URL, authState, ...(options.profiles === false ? {} : { profiles: profilesFile }) },
    {
      version: "t",
      makeRunner: () => async (args) => {
        calls.push([...args]);
        return { stdout: "{}", stderr: "", exitCode: 0 };
      },
      proc,
      now: () => clock.t,
      env,
      ...(options.profiles === false ? {} : { profileLauncher: options.launcher ?? launcher }),
    },
  );
  const store = new AuthStore(authState, () => clock.t);
  try {
    return await fn({ socket, store, proc, source, copies: existsSync(copies) ? realpathSync(copies) : copies, calls, launcher });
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

  it(`P17 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 a token of a profile is served by the process of that profile on every read tool, without the Authorization header`, async () => {
    await withHttp(async (s) => {
      const personal = tokenFor(s, "personal");
      const work = tokenFor(s, "work");
      for (const tool of ["sparql_query", "search", "asset_card", "get_body", "resolve", "describe_class", "run_named_query"]) {
        const p = seen(await mcp(s, "personal", personal, toolCall(tool)));
        expect({ tool, profile: p.profile, files: p.files }).toEqual({ tool, profile: "personal", files: ["assetspaces/acme/exoas-a/a/a1.md", "assetspaces/acme/exoas-a/a/a2.md"] });
        expect(p.authorization).toBeNull();
        // Nothing of the server's environment reaches the process (macOS adds __CF_USER_TEXT_ENCODING itself).
        expect(p.env.filter((key) => !key.startsWith("__CF_"))).toEqual(["HOME", "PATH", "TMPDIR"]);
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
      expect(s.proc.stderr.text).toMatch(/profiles served by their own processes: personal, work/);
      expect(s.proc.stderr.text).toMatch(/names legacy, ghost, which the access policy does not serve/);
    });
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

  it(`P25 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the HTTP mode removes the copies of an earlier run when it starts`, async () => {
    await withHttp(
      async (s) => {
        expect(readdirSync(s.copies)).toEqual([TRASH]);
        expect(readdirSync(join(s.copies, TRASH))).toEqual([]);
      },
      { leftovers: true },
    );
  });

  it(`P26 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the production launcher exists only with sandbox-exec: elsewhere --profiles stops the start`, () => {
    if (darwinSandbox) expect(sandboxLauncher(fakeEntry, 60).sandboxed).toBe(true);
    else expect(() => sandboxLauncher(fakeEntry, 60)).toThrow(/sandbox-exec/);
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
});

// ------------------------------------------------------------------ the profile process

describe("mcp --http profile processes — the profile process", () => {
  const settingsIn = (vault: string) => ({ socket: join(vault, "..", "p.sock"), vault, timeoutMs: 5000, profileName: "dev" });

  it(`P21 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profile process refuses a copy with symbolic links`, async () => {
    const base = mkdtempSync(join(root, "q-"));
    mkdirSync(join(base, "vault"));
    symlinkSync("/etc", join(base, "vault", "l"));
    const proc = fakeProc();
    await expect(
      startProfileProcess(settingsIn(join(base, "vault")), { version: "t", makeRunner: () => async () => ({ stdout: "", stderr: "", exitCode: 0 }), proc, stdin: new PassThrough() }),
    ).rejects.toThrow(/symbolic links/);
    expect(proc.stdout.text).toBe("");
  });

  it(`P22 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the profile process prints ready, journals each call with its profile, and exits when its stdin closes`, async () => {
    const base = mkdtempSync(join(root, "q-"));
    mkdirSync(join(base, "vault"));
    const proc = fakeProc();
    const stdin = new PassThrough();
    const settings = settingsIn(join(base, "vault"));
    const listening = await startProfileProcess(settings, {
      version: "t",
      makeRunner: () => async () => ({ stdout: '{"data":[]}', stderr: "", exitCode: 0 }),
      proc,
      stdin,
    });
    try {
      expect(proc.stdout.text).toBe("ready\n");
      expect(proc.masks).toEqual([0o077]);
      expect(statSync(settings.socket).mode & 0o077).toBe(0);
      const answer = await send(settings.socket, "POST", "/mcp", toolCall("search", { text: "x" }), { "Content-Type": "application/json" });
      expect(answer.status).toBe(200);
      const entry = JSON.parse(proc.stderr.text.trim().split("\n").pop() as string) as Record<string, unknown>;
      expect(entry).toMatchObject({ profile: "dev", tool: "search", outcome: "ok" });
      stdin.end();
      await until(() => proc.exits.length > 0);
      expect(proc.exits).toEqual([0]);
    } finally {
      if (listening.listening) listening.close();
    }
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
  it(`P24 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the sandbox denies the homes, volumes, temporary directories and the copies, then allows only the generation and the installation`, () => {
    const text = sandboxProfile({ generation: "/srv/copies/dev/g1", copies: "/srv/copies", readOnly: ["/opt/node", "/opt/cli"] });
    const deny = text.indexOf("(deny file-read* file-write*");
    const allowGen = text.indexOf('(allow file-read* file-write* (subpath "/srv/copies/dev/g1"))');
    for (const tree of ["/Users", "/Volumes", "/private/tmp", "/private/var/folders", "/srv/copies"]) expect(text.slice(deny).split("\n")[0]).toContain(`(subpath "${tree}")`);
    expect(text).toContain("(deny network-outbound (remote ip))");
    expect(text).toContain('(allow file-read* (subpath "/opt/node") (subpath "/opt/cli"))');
    expect(deny).toBeGreaterThan(-1);
    expect(allowGen).toBeGreaterThan(deny);
    expect(() => sandboxProfile({ generation: '/a"b', copies: "/srv", readOnly: [] })).toThrow(/quote/);
  });
});

darwinOnly("mcp --http profile processes — the sandbox (macOS)", () => {
  it(`S1 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 under sandbox-exec the process of one profile reads its copy and gets EPERM on the copy of another and on the source`, async () => {
    const launcher = sandboxLauncher(fakeEntry, 60);
    await withPool(
      async (s) => {
        const work = seen(await poolCall(s, "work"));
        const workFile = join(work.cwd, "vault", work.files[0]);
        const own = seen(await poolCall(s, "personal", { read: join(s.copies, "personal") }));
        const ownFile = join(own.cwd, "vault", own.files[0]);
        expect(seen(await poolCall(s, "personal", { read: ownFile })).read).toBe("ok");
        expect(seen(await poolCall(s, "personal", { read: workFile })).read).toBe("EPERM");
        expect(seen(await poolCall(s, "personal", { read: join(s.source, "assetspaces/acme/exoas-b/b/b1.md") })).read).toBe("EPERM");
        // The file is there and readable outside the sandbox: the refusal comes from the sandbox.
        expect(statSync(workFile).isFile()).toBe(true);
      },
      { launcher },
    );
  });
});

const cliDist = join(__dirnameOf(), "..", "..", "dist", "index.js");
function __dirnameOf(): string {
  return new URL(".", import.meta.url).pathname;
}
const withRealCli = darwinSandbox && existsSync(cliDist) ? describe : describe.skip;

withRealCli("mcp --http profile processes — the real CLI under the sandbox (macOS, built bundle)", () => {
  it(`S2 @req:d8949e7d-b20a-4591-8041-8e061dcdea46 the real profile process under sandbox-exec answers get_body from its copy and journals the call with its profile`, async () => {
    const launcher = sandboxLauncher(cliDist, 60);
    await withPool(
      async (s) => {
        const answer = await poolCall(s, "personal", { path: "assetspaces/acme/exoas-a/a/a1.md" }, "get_body");
        expect(answer.status).toBe(200);
        expect(answer.body).toContain("body of a1.md");
        const refused = await poolCall(s, "personal", { path: "assetspaces/acme/exoas-b/b/b1.md" }, "get_body");
        expect(refused.body).not.toContain("body of b1.md");
        expect(s.logs.some((l) => l.includes('"profile":"personal"') && l.includes('"tool":"get_body"'))).toBe(true);
      },
      { launcher },
    );
  }, 60_000);
});

void once;
