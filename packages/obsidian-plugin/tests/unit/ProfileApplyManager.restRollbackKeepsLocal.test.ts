/**
 * @jest-environment node
 *
 * Bug 48199d43 — the REST apply rollback removes only what this run downloaded.
 *
 * A failed switch rolls back by unmounting every folder it had mounted so far.
 * Folders the run never downloaded were deleted with them:
 *
 *  - RB1/RB2  a folder that came back from `.exocortex/parked/` (`source =
 *             "unpark"`) — its bytes may hold edits that are not on the remote;
 *             the rollback must move it back to parking, and leave it in place
 *             (named) when the move back fails.
 *  - RB3      an unpark refused because the mount path is occupied.
 *  - RB4/RB6/RB7  a network mount whose path became occupied after the plan —
 *             while the confirm card was open, or during the download itself.
 *
 * Review round 1 of PR #4774 added RB5..RB19 (probes P1, P2, P4–P8, P10, P11,
 * P13 of the review, and the three-folder rollbacks of its MEDIUM-6).
 *
 * Driven through the REAL `RestAssetSpaceMount` over an in-memory
 * `vault.adapter`: park, unpark, unmount and the tarball mount are the
 * production moves, writes and deletes, so the axes observe the folders a user
 * would find on disk. The client serves a real gzipped tarball per repository,
 * or fails, or hangs, as each axis needs.
 */
import { createTar } from "nanotar";
import type { App } from "obsidian";
import { parkedPathFor, DEPENDENCY_KIND_REFERENCE_UID } from "@kitelev/exocortex-core";
import { ProfileApplyManager } from "../../src/infrastructure/adapters/ProfileApplyManager";
import { PluginLockManager } from "../../src/infrastructure/adapters/PluginLockManager";
import { RestAssetSpaceMount } from "../../src/infrastructure/adapters/RestAssetSpaceMount";
import {
  TS_FLOOR_AS_UID_EXO,
  TS_FLOOR_AS_UID_EXOCMD,
  TS_FLOOR_AS_UID_SHARED_IDENTITIES,
} from "../../src/infrastructure/adapters/ProfileOnloadWiring";

type Fn = (...a: never[]) => Promise<unknown>;

interface MemFs {
  files: Map<string, string>;
  dirs: Set<string>;
  adapter: Record<string, Fn>;
  /** When set, `rename` into `.exocortex/parked/` throws (the move back fails). */
  failRenameIntoParking: boolean;
}

function memFs(): MemFs {
  const files = new Map<string, string>();
  const dirs = new Set<string>([""]);
  const parent = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const mkdirs = (p: string): void => {
    let c = p;
    while (c !== "" && !dirs.has(c)) {
      dirs.add(c);
      c = parent(c);
    }
  };
  const fs: MemFs = { files, dirs, failRenameIntoParking: false, adapter: {} };
  fs.adapter = {
    exists: async (p: string) => files.has(p) || dirs.has(p),
    read: async (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    write: async (p: string, d: string) => {
      mkdirs(parent(p));
      files.set(p, d);
    },
    writeBinary: async (p: string, d: ArrayBuffer) => {
      mkdirs(parent(p));
      files.set(p, new TextDecoder().decode(new Uint8Array(d)));
    },
    remove: async (p: string) => {
      files.delete(p);
    },
    mkdir: async (p: string) => {
      mkdirs(p);
    },
    rmdir: async (p: string) => {
      for (const k of [...files.keys()]) if (k.startsWith(p + "/")) files.delete(k);
      for (const d of [...dirs]) if (d === p || d.startsWith(p + "/")) dirs.delete(d);
    },
    rename: async (a: string, b: string) => {
      if (fs.failRenameIntoParking && b.startsWith(".exocortex/parked/")) {
        throw new Error(`EIO: rename "${a}" -> "${b}" failed (injected)`);
      }
      mkdirs(parent(b));
      for (const [k, v] of [...files]) {
        if (k === a || k.startsWith(a + "/")) {
          files.delete(k);
          files.set(b + k.slice(a.length), v);
        }
      }
      for (const d of [...dirs]) {
        if (d === a || d.startsWith(a + "/")) {
          dirs.delete(d);
          dirs.add(b + d.slice(a.length));
        }
      }
    },
    list: async (dir: string) => ({
      files: [...files.keys()].filter((k) => parent(k) === dir),
      folders: [...dirs].filter((d) => d !== "" && parent(d) === dir),
    }),
  } as never;
  return fs;
}

/** Wrap one method of the adapter. */
function wrap(fs: MemFs, name: string, f: (real: Fn, ...args: never[]) => Promise<unknown>): void {
  const real = fs.adapter[name];
  fs.adapter[name] = ((...args: never[]) => f(real, ...args)) as Fn;
}

const write = (fs: MemFs, p: string, d: string): Promise<unknown> =>
  (fs.adapter.write as unknown as (p: string, d: string) => Promise<unknown>)(p, d);

async function tarball(repo: string, files: Record<string, string>): Promise<ArrayBuffer> {
  const wrapper = `kitelev-${repo}-abc1234`;
  const tar = createTar(
    Object.entries(files).map(([name, text]) => ({
      name: `${wrapper}/${name}`,
      data: new TextEncoder().encode(text),
    })),
  );
  // A copy backed by a plain ArrayBuffer: CompressionStream's typing accepts
  // no other buffer kind.
  const bytes = new Uint8Array(tar);
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  }).pipeThrough(new CompressionStream("gzip"));
  return await new Response(stream).arrayBuffer();
}

const FLOOR = [
  { uid: TS_FLOOR_AS_UID_EXO, folder: "assetspaces/kitelev/exoas-exo" },
  { uid: TS_FLOOR_AS_UID_EXOCMD, folder: "assetspaces/kitelev/exoas-exocmd" },
  { uid: TS_FLOOR_AS_UID_SHARED_IDENTITIES, folder: "assetspaces/kitelev/exoas-shared-identities" },
];
/** Soft edge — leaves the effective set by parking, returns by unparking. */
const SOFT = { uid: "soft-uid", folder: "assetspaces/kitelev/exoas-soft" };
/** Absent before the switch — arrives over the network. */
const NEW = { uid: "new-uid", folder: "assetspaces/kitelev/exoas-new" };
/** Absent before the switch — arrives over the network, BEFORE the others. */
const A = { uid: "a-uid", folder: "assetspaces/kitelev/exoas-a" };
/** A second descriptor naming NEW's repository (review LOW-8). */
const DUP = { uid: "dup-uid", folder: "assetspaces/kitelev/exoas-new" };

const PARKED = parkedPathFor(SOFT.folder);
/** An edit made while SOFT was parked — the bytes the rollback must keep. */
const PARKED_EDIT = "an edit that is not on the remote\n";
/** A folder that showed up on a mount path after the plan was made. */
const OCCUPANT = "written by someone else after the plan was made\n";

/** What the remote does for one repository's tarball. */
type Remote =
  | { files: Record<string, string>; during?: (fs: MemFs) => Promise<unknown> }
  | { raw: string; during?: (fs: MemFs) => Promise<unknown> }
  | { fail: string; during?: (fs: MemFs) => Promise<unknown> }
  | { hangOnce: true; files: Record<string, string> };

interface Harness {
  fs: MemFs;
  mgr: ProfileApplyManager;
  notes: string[];
  fetches: string[];
  journal: () => Array<Record<string, unknown>>;
  run: (profileUid?: string) => Promise<string | null>;
  /** The active profile and the in-progress flag as the plugin stored them. */
  state: () => { active: string | null; inProgress: boolean };
  /** Rejects the request left hanging by a `hangOnce` remote. */
  releaseHang: (e: Error) => void;
}

function setup(opts: {
  /** Asset spaces the target profile includes besides the floor. */
  includes: string[];
  /** Per repository name (`exoas-new`): what its tarball request does. */
  remote?: Record<string, Remote>;
  /** Written to disk while the confirm card is open (after the plan). */
  duringConfirm?: Array<{ path: string; content: string }>;
  /** Run while the confirm card is open, after `duringConfirm`. */
  duringConfirmDo?: (fs: MemFs) => Promise<void>;
  /** SOFT starts parked with PARKED_EDIT. */
  parked?: boolean;
  /** Descriptors present in the vault (default: floor + A + SOFT + NEW). */
  descriptors?: Array<{ uid: string; folder: string }>;
  timeoutMs?: number;
  /** Includes per profile uid (besides the floor); default: `includes` for any uid. */
  profiles?: Record<string, string[]>;
}): Harness {
  const fs = memFs();
  const all = opts.descriptors ?? [...FLOOR, A, SOFT, NEW];
  const md = all.map((a) => ({
    path: `assetspaces/_registry/${a.uid}.md`,
    basename: a.uid,
    frontmatter: {
      exo__Asset_uid: a.uid,
      exo__Asset_label: a.folder.split("/").pop(),
      exo__Instance_class: ["[[exo__AssetSpace]]"],
      exo__AssetSpace_source: `https://github.com/${a.folder.replace("assetspaces/", "")}`,
      exo__AssetSpace_namespace: a.folder.split("/").pop(),
      ...(a === SOFT
        ? { exo__AssetSpace_dependsOnKind: `[[${DEPENDENCY_KIND_REFERENCE_UID}]]` }
        : {}),
    } as Record<string, unknown>,
  }));
  md.push({
    path: "profiles/target.md",
    basename: "target",
    frontmatter: {
      exo__Asset_uid: "target",
      exo__Asset_label: "Target",
      exo__Instance_class: ["[[exo__Profile]]"],
    },
  });
  for (const f of FLOOR) fs.files.set(`${f.folder}/x.md`, "x");
  for (const f of FLOOR) fs.dirs.add(f.folder);
  if (opts.parked === true) {
    fs.files.set(`${PARKED}/edited-while-parked.md`, PARKED_EDIT);
    fs.dirs.add(PARKED);
  }
  const fm = new Map(md.map((f) => [f.path, f.frontmatter]));
  const app = {
    vault: {
      adapter: fs.adapter,
      configDir: ".obsidian",
      getMarkdownFiles: () => md.map((f) => ({ path: f.path, basename: f.basename })),
    },
    metadataCache: {
      getFileCache: (f: { path: string }) => ({ frontmatter: fm.get(f.path) }),
    },
  } as unknown as App;
  const fetches: string[] = [];
  let releaseHang: (e: Error) => void = () => undefined;
  const hung = new Set<string>();
  const client = {
    ensureRateLimit: async () => undefined,
    fetchTarballBuffer: async (_owner: string, repo: string) => {
      fetches.push(repo);
      const r = opts.remote?.[repo];
      if (r === undefined) throw new Error("network mount failed (injected)");
      if ("hangOnce" in r) {
        if (!hung.has(repo)) {
          hung.add(repo);
          return new Promise<ArrayBuffer>((_ok, reject) => {
            releaseHang = reject;
          });
        }
        return tarball(repo, r.files);
      }
      if (r.during !== undefined) await r.during(fs);
      if ("fail" in r) throw new Error(r.fail);
      if ("raw" in r) return new TextEncoder().encode(r.raw).buffer;
      return tarball(repo, r.files);
    },
  };
  const restMount = new RestAssetSpaceMount({ app, client: client as never });
  let active: string | null = "source";
  let inProgress = false;
  const lds = {
    getActiveProfileUid: () => active,
    isSwitchInProgress: () => inProgress,
    snapshot: () => ({ activeProfileUid: active, _switchInProgress: inProgress }),
    save: async (s: { activeProfileUid: string | null; _switchInProgress: boolean }) => {
      active = s.activeProfileUid;
      inProgress = s._switchInProgress;
    },
  };
  let st = { activeProfileUid: null as string | null, _switchInProgress: false };
  const notes: string[] = [];
  const mgr = new ProfileApplyManager({
    app,
    lockMgr: new PluginLockManager({ app }),
    resolver: {
      resolve: async (uid: string) => ({
        uid,
        includes: [...FLOOR.map((f) => f.uid), ...(opts.profiles?.[uid] ?? opts.includes)],
        label: uid === "target" ? "Target" : uid,
      }),
      discoverSharedOntologies: async () => [],
    },
    rdfIndexer: { refresh: async () => undefined },
    settingsStore: {
      load: async () => ({ ...st }),
      save: async (s: typeof st) => {
        st = { ...s };
      },
    },
    applyTimeoutMs: opts.timeoutMs ?? 0,
    notify: (m: string) => notes.push(m),
    confirmGate: {
      confirmApply: async () => {
        for (const w of opts.duringConfirm ?? []) await write(fs, w.path, w.content);
        if (opts.duringConfirmDo !== undefined) await opts.duringConfirmDo(fs);
        return true;
      },
    },
    localDataStore: lds as never,
    restMountFactory: (async () => restMount) as never,
  });
  const journal = (): Array<Record<string, unknown>> =>
    (fs.files.get(".exocortex/switch-journal.jsonl") ?? "")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  const run = async (profileUid = "target"): Promise<string | null> => {
    try {
      await mgr.applyProfileViaRest(profileUid);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  return {
    fs,
    mgr,
    notes,
    fetches,
    journal,
    run,
    state: () => ({ active, inProgress }),
    releaseHang: (e) => releaseHang(e),
  };
}

const filesUnder = (fs: MemFs, dir: string): Record<string, string> =>
  Object.fromEntries(
    [...fs.files].filter(([k]) => k.startsWith(dir + "/")).map(([k, v]) => [k.slice(dir.length + 1), v]),
  );
const gone = (fs: MemFs, dir: string): boolean =>
  !fs.dirs.has(dir) && [...fs.files.keys()].every((k) => !k.startsWith(dir + "/"));
const parkedIntact = (fs: MemFs): boolean =>
  JSON.stringify(filesUnder(fs, PARKED)) === JSON.stringify({ "edited-while-parked.md": PARKED_EDIT }) &&
  gone(fs, SOFT.folder);
/** Fail the journal write whose last line is of `phase`. */
function failJournal(fs: MemFs, phase: string): void {
  wrap(fs, "write", async (real, ...args) => {
    const [p, d] = args as unknown as [string, string];
    if (p.endsWith("switch-journal.jsonl") && (d.trim().split("\n").pop() ?? "").includes(`"${phase}"`)) {
      throw new Error("ENOSPC journal (injected)");
    }
    return (real as unknown as (p: string, d: string) => Promise<unknown>)(p, d);
  });
}
/** Fail the second file write: a download that stops part-way. */
function failSecondWrite(fs: MemFs): { count: () => number } {
  let writes = 0;
  wrap(fs, "writeBinary", async (real, ...args) => {
    if (++writes === 2) throw new Error("EIO: disk full (injected)");
    return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  return { count: () => writes };
}
const REMOTE_A: Remote = { files: { "a.md": "remote a\n" } };
const TWO_FILES: Remote = { files: { "1.md": "one\n", "2.md": "two\n" } };
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Hold the first adapter call `name` matching `pred` until released. */
function hold(fs: MemFs, name: string, pred: (...args: string[]) => boolean): (e?: Error) => void {
  let used = false;
  let release: (e?: Error) => void = () => undefined;
  wrap(fs, name, async (real, ...args) => {
    if (!used && pred(...(args as unknown as string[]))) {
      used = true;
      await new Promise<void>((ok, no) => {
        release = (e) => (e ? no(e) : ok());
      });
    }
    return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  return (e) => release(e);
}
const journalOf = (phase: string) => (p: string, d: string): boolean =>
  p.endsWith("switch-journal.jsonl") && (d.trim().split("\n").pop() ?? "").includes(`"${phase}"`);
const R_X: Remote = { files: { "x.md": "remote\n" } };

describe("bug 48199d43 — the REST rollback removes only what this run downloaded", () => {
  it("RB1 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder unparked by the failed switch goes back to parking with its bytes", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    h.fs.files.set(`${PARKED}/sub/deep.md`, "deep\n");
    h.fs.dirs.add(`${PARKED}/sub`);
    const before = filesUnder(h.fs, PARKED);

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(filesUnder(h.fs, PARKED)).toEqual(before);
    expect(gone(h.fs, SOFT.folder)).toBe(true);
    expect(h.journal().some((e) => e.phase === "rest-rollback-parked" && e.as === SOFT.uid && e.error === undefined)).toBe(true);
  });

  /** SOFT unparks, NEW's download fails, and the move back into parking fails. */
  async function runWithFailingMoveBack(): Promise<{ h: Harness; error: string | null }> {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    wrap(h.fs, "rename", async (real, ...args) => {
      const [a, b] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(a, b);
      if (a.startsWith(".exocortex/parked/")) h.fs.failRenameIntoParking = true;
    });
    return { h, error: await h.run() };
  }

  it("RB2 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder the rollback cannot move back to parking stays in place with its bytes", async () => {
    const { h, error } = await runWithFailingMoveBack();

    expect(error).toMatch(/network mount failed/);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
    expect(h.journal().some((e) => e.phase === "rest-rollback-parked" && e.as === SOFT.uid && typeof e.error === "string")).toBe(true);
  });

  it("RB2b @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the failure message names the folder left in place", async () => {
    const { h } = await runWithFailingMoveBack();

    expect(h.notes.join("\n")).toContain(`left in place: "${SOFT.folder}"`);
  });

  it("RB3 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an unpark refused because the mount path is occupied leaves the occupant alone", async () => {
    const h = setup({
      includes: [SOFT.uid],
      parked: true,
      duringConfirm: [{ path: `${SOFT.folder}/occupant.md`, content: OCCUPANT }],
    });

    const error = await h.run();

    expect(error).toMatch(/refusing to unpark onto existing mount/);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(filesUnder(h.fs, PARKED)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
  });

  const occupiedNew = (): Harness =>
    setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { files: { "x.md": "remote\n" } } },
      duringConfirm: [{ path: `${NEW.folder}/occupant.md`, content: OCCUPANT }],
    });

  it("RB4 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a network mount onto a path that became occupied after the plan writes nothing there and removes nothing", async () => {
    const h = occupiedNew();

    const error = await h.run();

    expect(error).toContain(`refusing to mount onto "${NEW.folder}"`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(h.fetches).toEqual([]);
  });

  it("RB4b @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the failure message names the occupied path instead of blaming the connection", async () => {
    const h = occupiedNew();

    await h.run();

    const message = h.notes.join("\n");
    expect(message).toContain(`"${NEW.folder}" appeared on disk after the plan was made`);
    expect(message).not.toMatch(/Check your connection/);
  });

  it("RB5 control — a network mount that fails part-way through its writes is removed", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES } });
    const writes = failSecondWrite(h.fs);

    const error = await h.run();

    expect(error).toMatch(/disk full/);
    expect(writes.count()).toBe(2);
    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RB6 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder written onto the mount path during a download that then fails is left alone (P1)", async () => {
    const h = setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { fail: "fetch failed (injected)", during: (fs) => write(fs, `${NEW.folder}/mine.md`, OCCUPANT) } },
    });

    const error = await h.run();

    expect(error).toMatch(/fetch failed/);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "mine.md": OCCUPANT });
  });

  it("RB7 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder written onto the mount path during a download that succeeds is not written over (P2)", async () => {
    const h = setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { files: { "note.md": "REMOTE\n" }, during: (fs) => write(fs, `${NEW.folder}/note.md`, OCCUPANT) } },
    });

    const error = await h.run();

    expect(error).toContain(`refusing to mount onto "${NEW.folder}"`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "note.md": OCCUPANT });
  });

  it("RB8 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an unpark whose rename moved the folder and then threw is moved back to parking (P4)", async () => {
    const h = setup({ includes: [SOFT.uid], parked: true });
    let renames = 0;
    wrap(h.fs, "rename", async (real, ...args) => {
      const [a, b] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(a, b);
      if (++renames === 1) throw new Error("EIO after the move (injected)");
    });

    const error = await h.run();

    expect(error).toMatch(/EIO after the move/);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB9 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a journal failure right after an unpark still moves the folder back to parking (P5)", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    failJournal(h.fs, "phase2-unparked");

    const error = await h.run();

    expect(error).toMatch(/ENOSPC journal/);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB10 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a journal failure inside the rollback neither stops it nor hides the original error (P6)", async () => {
    const h = setup({ includes: [A.uid, SOFT.uid, NEW.uid], parked: true, remote: { "exoas-a": REMOTE_A } });
    failJournal(h.fs, "rest-rollback-unmounted");

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(gone(h.fs, A.folder)).toBe(true);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB11 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a failing existence check of a mount path still rolls back the unpark (P6b)", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    let n = 0;
    wrap(h.fs, "exists", async (real, ...args) => {
      const [p] = args as unknown as [string];
      if (p === NEW.folder && ++n > 1) throw new Error("EIO stat (injected)");
      return (real as unknown as (p: string) => Promise<boolean>)(p);
    });

    const error = await h.run();

    expect(error).toMatch(/EIO stat/);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB12 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a run abandoned by the watchdog that fails after a successful retry rolls nothing back (P7)", async () => {
    const h = setup({
      includes: [SOFT.uid, NEW.uid],
      parked: true,
      timeoutMs: 40,
      remote: { "exoas-new": { hangOnce: true, files: { "x.md": "remote\n" } } },
    });
    expect(await h.run()).toMatch(/timed out/);
    expect(await h.run()).toBeNull();
    await write(h.fs, `${NEW.folder}/after.md`, "an edit after the successful switch\n");

    h.releaseHang(new Error("late network failure (injected)"));
    await tick(50);

    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n", "after.md": "an edit after the successful switch\n" });
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
  });

  it("RB13 two descriptors naming one repository mount it once instead of refusing (P8)", async () => {
    const h = setup({
      includes: [NEW.uid, DUP.uid],
      descriptors: [...FLOOR, NEW, DUP],
      remote: { "exoas-new": { files: { "x.md": "remote\n" } } },
    });

    expect(await h.run()).toBeNull();
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n" });
    // Review LOW-5: the second switch must not refuse its own folder.
    expect(await h.run()).toBeNull();
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n" });
  });

  it("RB14 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a refused unpark names both copies, and the next switch warns that both exist (P10)", async () => {
    const h = setup({
      includes: [SOFT.uid],
      parked: true,
      duringConfirm: [{ path: `${SOFT.folder}/occupant.md`, content: OCCUPANT }],
    });

    await h.run();
    const first = h.notes.join("\n");
    h.notes.length = 0;
    await h.run();
    const retry = h.notes.join("\n");

    expect(first).toContain(`"${SOFT.folder}" is occupied`);
    expect(first).toContain(`"${PARKED}"`);
    expect(first).not.toMatch(/Check your connection/);
    expect(retry).toContain(`a parked copy also exists at "${PARKED}"`);
  });

  it("RB15 a partial download the rollback cannot delete is named (P11)", async () => {
    // RFC daa1988f Ч2 — the removal now goes through `.exocortex/removing/`:
    // a delete that fails leaves the CHECKED copy there, the mount path free
    // (a re-run no longer takes the partial folder for a mounted AssetSpace).
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES } });
    failSecondWrite(h.fs);
    wrap(h.fs, "rmdir", async () => {
      throw new Error("EBUSY (injected)");
    });

    await h.run();

    const notes = h.notes.join("\n");
    expect(notes).toMatch(/could not be deleted from \.exocortex\/removing\/; the next switch deletes them: "\.exocortex\/removing\/kitelev\/exoas-new\.checked-\d+-\d+"/);
    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RB15b a partial download the rollback cannot even move is named on its mount path (P11)", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES } });
    failSecondWrite(h.fs);
    wrap(h.fs, "rename", async () => {
      throw new Error("EBUSY (injected)");
    });

    await h.run();

    expect(h.notes.join("\n")).toContain(`could not be removed and hold part of a download: "${NEW.folder}"`);
  });

  it("RB16 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a park refused by an existing parked copy names both copies (P13)", async () => {
    const h = setup({ includes: [], parked: true });
    await write(h.fs, `${SOFT.folder}/occupant.md`, OCCUPANT);

    await h.run();

    const message = h.notes.join("\n");
    expect(message).toContain(`a parked copy already exists at "${PARKED}"`);
    expect(message).toContain(`"${SOFT.folder}"`);
    expect(message).not.toMatch(/re-run Apply to reconcile/);
    expect(filesUnder(h.fs, PARKED)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
  });

  it("RB17 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a failed download rolls back every earlier arrival: the download removed, the unpark parked again", async () => {
    // SOFT arrives BEFORE A: a rollback that stopped after its first unpark
    // (review mutant X1) would leave A's download behind.
    const h = setup({
      includes: [A.uid, SOFT.uid, NEW.uid],
      parked: true,
      remote: { "exoas-a": REMOTE_A },
      descriptors: [...FLOOR, SOFT, A, NEW],
    });

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(gone(h.fs, A.folder)).toBe(true);
    expect(parkedIntact(h.fs)).toBe(true);
    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RB18 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an occupied mount path rolls back every earlier arrival and leaves the occupant", async () => {
    const h = setup({
      includes: [A.uid, SOFT.uid, NEW.uid],
      parked: true,
      remote: { "exoas-a": REMOTE_A, "exoas-new": { files: { "x.md": "remote\n" } } },
      duringConfirm: [{ path: `${NEW.folder}/occupant.md`, content: OCCUPANT }],
    });

    await h.run();

    expect(gone(h.fs, A.folder)).toBe(true);
    expect(parkedIntact(h.fs)).toBe(true);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "occupant.md": OCCUPANT });
  });

  it("RB21 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose unmount returns late writes no journal entry for its old profile (N1)", async () => {
    const h = setup({ includes: [], profiles: { one: [], two: [A.uid] }, timeoutMs: 40, remote: { "exoas-a": R_X } });
    await write(h.fs, `${A.folder}/x.md`, "remote\n");
    // RFC daa1988f Ч2 — the first change of a removal is the move to
    // `.exocortex/removing/`; it is the step that returns late here.
    const release = hold(h.fs, "rename", (p) => p === A.folder);
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(50);

    expect(h.journal().some((e) => e.phase === "phase2-destroyed" && e.targetUid === "one")).toBe(false);
    // ("two" finds nothing to change, so the active profile is not rewritten.)
    expect(h.state().active).not.toBe("one");
    expect(h.state().inProgress).toBe(false);
    // The late move left a PENDING copy (no step after it ran); the next
    // switch's sweep moves it back onto the free mount path.
    expect(gone(h.fs, A.folder)).toBe(true);
    expect(await h.run("two")).toBeNull();
    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n" });
    expect(h.notes.join("\n")).toMatch(/an interrupted removal was undone: \.exocortex\/removing\/kitelev\/exoas-a\.pending-\d+-\d+ was moved back to assetspaces\/kitelev\/exoas-a/);
  });

  it("RB22 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose first journal write returns late leaves the in-progress flag down (N2)", async () => {
    const h = setup({ includes: [NEW.uid], timeoutMs: 40, remote: { "exoas-new": R_X } });
    const release = hold(h.fs, "write", journalOf("apply-starting"));
    expect(await h.run()).toMatch(/timed out/);
    expect(await h.run()).toBeNull();

    release();
    await tick(50);

    expect(h.state().inProgress).toBe(false);
  });

  it("RB23 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose download returns late writes nothing (N3)", async () => {
    let releaseDownload: () => void = () => undefined;
    let first = true;
    const h = setup({
      includes: [],
      profiles: { one: [NEW.uid], two: [] },
      timeoutMs: 40,
      remote: {
        "exoas-new": {
          files: { "x.md": "remote\n", "y.md": "remote\n" },
          during: async () => {
            if (first) {
              first = false;
              await new Promise<void>((r) => {
                releaseDownload = r;
              });
            }
          },
        },
      },
    });
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    releaseDownload();
    await tick(80);

    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RB24 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose park journal returns late does not park the folder the newer profile keeps (N4)", async () => {
    const h = setup({ includes: [], profiles: { one: [], two: [SOFT.uid] }, timeoutMs: 40 });
    await write(h.fs, `${SOFT.folder}/e.md`, "mine\n");
    const release = hold(h.fs, "write", journalOf("phase2-parked"));
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(50);

    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "e.md": "mine\n" });
    expect(gone(h.fs, PARKED)).toBe(true);
  });

  it("RB25 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the half download of an abandoned run is named, not deleted (N5)", async () => {
    const h = setup({ includes: [NEW.uid], timeoutMs: 40, remote: { "exoas-new": TWO_FILES } });
    const release = hold(h.fs, "writeBinary", (p) => p.endsWith("2.md"));
    expect(await h.run()).toMatch(/timed out/);
    await h.run();
    h.notes.length = 0;

    release(new Error("EIO (injected)"));
    await tick(50);

    expect(h.notes.join("\n")).toContain(`"${NEW.folder}" may hold an incomplete download from an apply that timed out`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "1.md": "one\n" });
  });

  it("RB26 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose arrival journal returns late does not unpark what the newer profile leaves parked (N6)", async () => {
    const h = setup({
      includes: [],
      profiles: { one: [A.uid, SOFT.uid], two: [A.uid] },
      parked: true,
      timeoutMs: 40,
      remote: { "exoas-a": R_X },
    });
    const release = hold(h.fs, "write", journalOf("phase2-materialized"));
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(50);

    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB27 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a broken archive does not take the folder written onto its path during the download", async () => {
    const h = setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { raw: "not a tarball", during: (fs) => write(fs, `${NEW.folder}/mine.md`, OCCUPANT) } },
    });

    expect(await h.run()).not.toBeNull();
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "mine.md": OCCUPANT });
  });

  it("RB28 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a move back that moved the folder and then threw is not reported as left in place", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    wrap(h.fs, "rename", async (real, ...args) => {
      const [a, b] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(a, b);
      if (b.startsWith(".exocortex/parked/")) throw new Error("EIO after the move (injected)");
    });

    await h.run();

    expect(parkedIntact(h.fs)).toBe(true);
    expect(h.notes.join("\n")).not.toMatch(/left in place/);
  });

  it("RB29 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose occupied-path check returns late does not start the download", async () => {
    const h = setup({ includes: [], profiles: { one: [NEW.uid], two: [] }, timeoutMs: 40, remote: { "exoas-new": R_X } });
    let n = 0;
    const release = hold(h.fs, "exists", (p) => p === NEW.folder && ++n === 2);
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(60);

    expect(h.fetches).toEqual([]);
  });

  it("RB30 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a download of an abandoned run that completes late is not reported as partial (N8)", async () => {
    const h = setup({ includes: [NEW.uid], timeoutMs: 40, remote: { "exoas-new": TWO_FILES } });
    const release = hold(h.fs, "writeBinary", (p) => p.endsWith("2.md"));
    expect(await h.run()).toMatch(/timed out/);
    await h.run();
    await write(h.fs, `${NEW.folder}/mine.md`, OCCUPANT);
    h.notes.length = 0;

    release();
    await tick(50);

    expect(h.notes.join("\n")).not.toMatch(/download from an apply that timed out/);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "1.md": "one\n", "2.md": "two\n", "mine.md": OCCUPANT });
  });

  it("RB31 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a run abandoned while it waited for its lock does not apply its old plan over the newer switch (N9)", async () => {
    const h = setup({
      includes: [],
      profiles: { one: [], two: [A.uid, NEW.uid] },
      timeoutMs: 40,
      remote: { "exoas-a": R_X, "exoas-new": R_X },
    });
    await write(h.fs, `${A.folder}/x.md`, "remote\n");
    const release = hold(h.fs, "write", (p) => /lock/.test(p));
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();
    await write(h.fs, `${A.folder}/mine.md`, OCCUPANT);

    release();
    await tick(80);

    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n", "mine.md": OCCUPANT });
    expect(h.state()).toEqual({ active: "two", inProgress: false });
  });

  it("RB32 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a run abandoned while it waited for the .exocortex folder does not apply its old plan over the newer switch (N9)", async () => {
    const h = setup({
      includes: [],
      profiles: { one: [], two: [A.uid, NEW.uid] },
      timeoutMs: 40,
      remote: { "exoas-a": R_X, "exoas-new": R_X },
    });
    await write(h.fs, `${A.folder}/x.md`, "remote\n");
    const release = hold(h.fs, "exists", (p) => p === ".exocortex");
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();
    await write(h.fs, `${A.folder}/mine.md`, OCCUPANT);

    release();
    await tick(80);

    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n", "mine.md": OCCUPANT });
    expect(h.state()).toEqual({ active: "two", inProgress: false });
  });

  it("RB20 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an unpark refused because the parked copy is gone leaves the folder on the mount path alone", async () => {
    // The parked copy vanished and someone else's folder took the mount path
    // while the confirm card was open: nothing was moved, so nothing is ours.
    const h = setup({
      includes: [SOFT.uid],
      parked: true,
      duringConfirmDo: async (fs) => {
        await (fs.adapter.rmdir as unknown as (p: string, r: boolean) => Promise<void>)(PARKED, true);
        await write(fs, `${SOFT.folder}/occupant.md`, OCCUPANT);
      },
    });

    const error = await h.run();

    expect(error).toMatch(/nothing parked/);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(gone(h.fs, PARKED)).toBe(true);
  });

  it("RB19 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a refused unpark rolls back every earlier arrival and leaves both copies", async () => {
    const h = setup({
      includes: [A.uid, SOFT.uid],
      parked: true,
      remote: { "exoas-a": REMOTE_A },
      duringConfirm: [{ path: `${SOFT.folder}/occupant.md`, content: OCCUPANT }],
    });

    await h.run();

    expect(gone(h.fs, A.folder)).toBe(true);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(filesUnder(h.fs, PARKED)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
  });
});
