/**
 * Bug 48199d43 — the REST apply rollback removes only what this run downloaded.
 *
 * A failed switch rolls back by unmounting every folder it had mounted so far.
 * Three of those folders were never downloaded by the run, and the rollback
 * deleted them anyway:
 *
 *  - RB1/RB2 a folder that came back from `.exocortex/parked/` (`source =
 *           "unpark"`) — its bytes may hold edits that are not on the remote;
 *           the rollback must move it back to parking, and leave it in place
 *           (named) when the move back fails.
 *  - RB3    an unpark that was refused because the mount path is occupied —
 *           the rollback ran `unmount` on that path and deleted the occupant.
 *  - RB4    a network mount whose path became occupied after the plan was made
 *           (the confirm card is open in between) — the mount wrote over it and
 *           the rollback then deleted the occupant together with the download.
 *
 * Driven through the REAL `RestAssetSpaceMount` over an in-memory
 * `vault.adapter`: park, unpark and unmount are the production moves and
 * deletes, so the axes observe the folders a user would find on disk. The
 * network mount fails at the client (no request ever succeeds), which is how
 * an offline or rate-limited apply fails in production.
 */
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

interface MemFs {
  files: Map<string, string>;
  dirs: Set<string>;
  adapter: Record<string, (...a: never[]) => Promise<unknown>>;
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
  const fs: MemFs = {
    files,
    dirs,
    failRenameIntoParking: false,
    adapter: {},
  };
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

const FLOOR = [
  { uid: TS_FLOOR_AS_UID_EXO, folder: "assetspaces/kitelev/exoas-exo" },
  { uid: TS_FLOOR_AS_UID_EXOCMD, folder: "assetspaces/kitelev/exoas-exocmd" },
  { uid: TS_FLOOR_AS_UID_SHARED_IDENTITIES, folder: "assetspaces/kitelev/exoas-shared-identities" },
];
/** Soft edge — leaves the effective set by parking, returns by unparking. */
const SOFT = { uid: "soft-uid", folder: "assetspaces/kitelev/exoas-soft" };
/** Absent before the switch — arrives over the network. */
const NEW = { uid: "new-uid", folder: "assetspaces/kitelev/exoas-new" };
const ALL = [...FLOOR, SOFT, NEW];

/** An edit made while SOFT was parked — the bytes the rollback must keep. */
const PARKED_EDIT = "an edit that is not on the remote\n";
/** A folder that showed up on the mount path while the confirm card was open. */
const OCCUPANT = "written by someone else while the confirm card was open\n";

interface Harness {
  fs: MemFs;
  mgr: ProfileApplyManager;
  notes: string[];
  networkCalls: string[];
  journal: () => Array<Record<string, unknown>>;
  run: () => Promise<string | null>;
}

function setup(opts: {
  /** Asset spaces the target profile includes besides the floor. */
  includes: string[];
  /** Written to disk while the confirm card is open (after the plan). */
  duringConfirm?: Array<{ path: string; content: string }>;
}): Harness {
  const fs = memFs();
  const md = ALL.map((a) => ({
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
  const networkCalls: string[] = [];
  const client = new Proxy(
    {},
    {
      get: (_t, prop) => () => {
        networkCalls.push(String(prop));
        throw new Error("network mount failed (injected)");
      },
    },
  );
  const restMount = new RestAssetSpaceMount({ app, client: client as never });
  let active: string | null = "source";
  const lds = {
    getActiveProfileUid: () => active,
    isSwitchInProgress: () => false,
    snapshot: () => ({ activeProfileUid: active, _switchInProgress: false }),
    save: async (s: { activeProfileUid: string | null }) => {
      active = s.activeProfileUid;
    },
  };
  let st = { activeProfileUid: null as string | null, _switchInProgress: false };
  const notes: string[] = [];
  const mgr = new ProfileApplyManager({
    app,
    lockMgr: new PluginLockManager({ app }),
    resolver: {
      resolve: async () => ({
        uid: "target",
        includes: [...FLOOR.map((f) => f.uid), ...opts.includes],
        label: "Target",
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
    notify: (m: string) => notes.push(m),
    confirmGate: {
      confirmApply: async () => {
        for (const w of opts.duringConfirm ?? []) await (fs.adapter.write as never as (p: string, d: string) => Promise<void>)(w.path, w.content);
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
  const run = async (): Promise<string | null> => {
    try {
      await mgr.applyProfileViaRest("target");
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  return { fs, mgr, notes, networkCalls, journal, run };
}

const filesUnder = (fs: MemFs, dir: string): Record<string, string> =>
  Object.fromEntries(
    [...fs.files].filter(([k]) => k.startsWith(dir + "/")).map(([k, v]) => [k.slice(dir.length + 1), v]),
  );

describe("bug 48199d43 — the REST rollback removes only what this run downloaded", () => {
  it("RB1 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder unparked by the failed switch goes back to parking with its bytes", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid] });
    const parked = parkedPathFor(SOFT.folder);
    h.fs.files.set(`${parked}/edited-while-parked.md`, PARKED_EDIT);
    h.fs.files.set(`${parked}/sub/deep.md`, "deep\n");
    h.fs.dirs.add(parked);
    h.fs.dirs.add(`${parked}/sub`);
    const before = filesUnder(h.fs, parked);

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(filesUnder(h.fs, parked)).toEqual(before);
    expect(await h.fs.adapter.exists(SOFT.folder as never)).toBe(false);
    expect(h.journal().some((e) => e.phase === "rest-rollback-parked" && e.as === SOFT.uid && e.error === undefined)).toBe(true);
  });

  /** SOFT unparks, NEW's download fails, and the move back into parking fails. */
  async function runWithFailingMoveBack(): Promise<{ h: Harness; error: string | null }> {
    const h = setup({ includes: [SOFT.uid, NEW.uid] });
    const parked = parkedPathFor(SOFT.folder);
    h.fs.files.set(`${parked}/edited-while-parked.md`, PARKED_EDIT);
    h.fs.dirs.add(parked);
    // The unpark (out of parking) succeeds; every later move into parking fails.
    const realRename = h.fs.adapter.rename as never as (a: string, b: string) => Promise<void>;
    (h.fs.adapter as Record<string, unknown>).rename = async (a: string, b: string) => {
      await realRename(a, b);
      if (a.startsWith(".exocortex/parked/")) h.fs.failRenameIntoParking = true;
    };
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
    const parked = parkedPathFor(SOFT.folder);
    const h = setup({
      includes: [SOFT.uid],
      duringConfirm: [{ path: `${SOFT.folder}/occupant.md`, content: OCCUPANT }],
    });
    h.fs.files.set(`${parked}/edited-while-parked.md`, PARKED_EDIT);
    h.fs.dirs.add(parked);

    const error = await h.run();

    expect(error).toMatch(/refusing to unpark onto existing mount/);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(filesUnder(h.fs, parked)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
  });

  const occupiedNew = (): Harness =>
    setup({
      includes: [NEW.uid],
      duringConfirm: [{ path: `${NEW.folder}/occupant.md`, content: OCCUPANT }],
    });

  it("RB4 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a network mount onto a path that became occupied after the plan writes nothing there and removes nothing", async () => {
    const h = occupiedNew();

    const error = await h.run();

    expect(error).toContain(`refusing to mount onto "${NEW.folder}"`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(h.networkCalls).toEqual([]);
  });

  it("RB4b @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the failure message names the occupied path instead of blaming the connection", async () => {
    const h = occupiedNew();

    await h.run();

    const message = h.notes.join("\n");
    expect(message).toContain(`"${NEW.folder}" appeared on disk after the plan was made`);
    expect(message).not.toMatch(/Check your connection/);
  });

  it("RB5 control — a network mount that fails on a free path is still removed", async () => {
    const h = setup({ includes: [NEW.uid] });

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(h.networkCalls.length).toBeGreaterThan(0);
    expect(await h.fs.adapter.exists(NEW.folder as never)).toBe(false);
    expect(h.journal().some((e) => e.phase === "rest-rollback-unmounted" && e.as === NEW.uid)).toBe(true);
  });
});
