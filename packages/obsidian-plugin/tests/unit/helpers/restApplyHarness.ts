/**
 * The REST profile-switch harness shared by the rollback axes
 * (`ProfileApplyManager.restRollbackKeepsLocal.test.ts`, bug 48199d43) and the
 * removal-check axes (`ProfileApplyManager.removalCheck.test.ts`, RFC daa1988f
 * Ч2): an in-memory `vault.adapter`, the REAL `RestAssetSpaceMount` over it, a
 * client serving real gzipped tarballs, and a `ProfileApplyManager` wired as
 * production wires it.
 */
import type { ApplyPlan } from "@kitelev/exocortex-core";
import type { OfflineSwitchSource } from "../../../src/infrastructure/adapters/OfflineStoreSource";
import { createHash } from "node:crypto";
import { createTar } from "nanotar";
import type { App } from "obsidian";
import {
  parkedPathFor,
  DEPENDENCY_KIND_REFERENCE_UID,
  gitBlobSha,
  type RemovalCheckPorts,
  type RemovalRemoteTreeReader,
  type WatermarkRecord,
} from "@kitelev/exocortex-core";
import {
  ProfileApplyManager,
  type ApplyProgressEvent,
} from "../../../src/infrastructure/adapters/ProfileApplyManager";
import { PluginLockManager } from "../../../src/infrastructure/adapters/PluginLockManager";
import { RestAssetSpaceMount } from "../../../src/infrastructure/adapters/RestAssetSpaceMount";
import { vaultRemovalFolderPort } from "../../../src/infrastructure/adapters/RemovalCheckPortsFactory";
import {
  TS_FLOOR_AS_UID_EXO,
  TS_FLOOR_AS_UID_EXOCMD,
  TS_FLOOR_AS_UID_SHARED_IDENTITIES,
} from "../../../src/infrastructure/adapters/ProfileOnloadWiring";

export type Fn = (...a: never[]) => Promise<unknown>;

export interface MemFs {
  files: Map<string, string>;
  dirs: Set<string>;
  adapter: Record<string, Fn>;
  /** When set, `rename` into `.exocortex/parked/` throws (the move back fails). */
  failRenameIntoParking: boolean;
  /** A rename INTO a path with one of these prefixes throws (injected). */
  failRenameInto: string[];
}

export function memFs(): MemFs {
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
  const fs: MemFs = { files, dirs, failRenameIntoParking: false, failRenameInto: [], adapter: {} };
  fs.adapter = {
    exists: async (p: string) => files.has(p) || dirs.has(p),
    read: async (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    readBinary: async (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return new TextEncoder().encode(v).buffer;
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
      if (
        (fs.failRenameIntoParking && b.startsWith(".exocortex/parked/")) ||
        fs.failRenameInto.some((pre) => b.startsWith(pre))
      ) {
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
export function wrap(fs: MemFs, name: string, f: (real: Fn, ...args: never[]) => Promise<unknown>): void {
  const real = fs.adapter[name];
  fs.adapter[name] = ((...args: never[]) => f(real, ...args)) as Fn;
}

export const write = (fs: MemFs, p: string, d: string): Promise<unknown> =>
  (fs.adapter.write as unknown as (p: string, d: string) => Promise<unknown>)(p, d);

export async function tarball(repo: string, files: Record<string, string>): Promise<ArrayBuffer> {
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

export const FLOOR = [
  { uid: TS_FLOOR_AS_UID_EXO, folder: "assetspaces/kitelev/exoas-exo" },
  { uid: TS_FLOOR_AS_UID_EXOCMD, folder: "assetspaces/kitelev/exoas-exocmd" },
  { uid: TS_FLOOR_AS_UID_SHARED_IDENTITIES, folder: "assetspaces/kitelev/exoas-shared-identities" },
];
/** Soft edge — leaves the effective set by parking, returns by unparking. */
export const SOFT = { uid: "soft-uid", folder: "assetspaces/kitelev/exoas-soft" };
/** Absent before the switch — arrives over the network. */
export const NEW = { uid: "new-uid", folder: "assetspaces/kitelev/exoas-new" };
/** Absent before the switch — arrives over the network, BEFORE the others. */
export const A = { uid: "a-uid", folder: "assetspaces/kitelev/exoas-a" };
/** A second descriptor naming NEW's repository (review LOW-8). */
export const DUP = { uid: "dup-uid", folder: "assetspaces/kitelev/exoas-new" };

export const PARKED = parkedPathFor(SOFT.folder);
/** An edit made while SOFT was parked — the bytes the rollback must keep. */
export const PARKED_EDIT = "an edit that is not on the remote\n";
/** A folder that showed up on a mount path after the plan was made. */
export const OCCUPANT = "written by someone else after the plan was made\n";

/** What the remote does for one repository's tarball. */
export type Remote =
  | { files: Record<string, string>; during?: (fs: MemFs) => Promise<unknown> }
  | { raw: string; during?: (fs: MemFs) => Promise<unknown> }
  | { fail: string; during?: (fs: MemFs) => Promise<unknown> }
  | { hangOnce: true; files: Record<string, string> };

export interface Harness {
  fs: MemFs;
  mgr: ProfileApplyManager;
  notes: string[];
  fetches: string[];
  /** Progress events of the runs, in order. */
  progress: ApplyProgressEvent[];
  /** How many times the confirm card was shown. */
  confirms: () => number;
  /** Remote trees asked by the removal check (`owner/repo@sha`). */
  treeRequests: string[];
  journal: () => Array<Record<string, unknown>>;
  run: (profileUid?: string, runOpts?: { offline?: boolean }) => Promise<string | null>;
  /** Every plan the confirm card was shown (RFC daa1988f Ч2 AC7). */
  plans: ApplyPlan[];
  /** Mark the switch in progress, as a crash leaves it (resume axes). */
  setInProgress: (target: string) => void;
  /** The active profile and the in-progress flag as the plugin stored them. */
  state: () => { active: string | null; inProgress: boolean };
  /** Rejects the request left hanging by a `hangOnce` remote. */
  releaseHang: (e: Error) => void;
}

export function setup(opts: {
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
  descriptors?: Array<{ uid: string; folder: string; source?: string }>;
  timeoutMs?: number;
  /** Includes per profile uid (besides the floor); default: `includes` for any uid. */
  profiles?: Record<string, string[]>;
  /**
   * RFC daa1988f Ч2 — wire the removal check. `watermarks` per repository
   * name (`exoas-a`); `trees` — the remote tree per commit sha (or the error
   * its request fails with).
   */
  removal?: {
    watermarks?: Record<string, WatermarkRecord>;
    trees?: Record<string, Array<{ path: string; blobSha: string }> | Error>;
    /** Mount bases per repository name (`exoas-a`). */
    mountBases?: Record<string, string>;
  };
  /** A note the metadata cache has not parsed yet (a cold cache at load). */
  coldCache?: boolean;
  /** Save-and-close of open editors (RFC daa1988f Ч2, review r1 MEDIUM-3). */
  closeEditorsUnder?: (folders: string[]) => Promise<string[]>;
  /** Whether a sync has started in this session (sweep of `.exocortex/removing/`). */
  /** RFC daa1988f Ч2 AC7 — the device store of "Apply profile offline". */
  offlineSource?: () => Promise<OfflineSwitchSource | null>;
}): Harness {
  const fs = memFs();
  const all: Array<{ uid: string; folder: string; source?: string }> = opts.descriptors ?? [...FLOOR, A, SOFT, NEW];
  const md = all.map((a) => ({
    path: `assetspaces/_registry/${a.uid}.md`,
    basename: a.uid,
    frontmatter: {
      exo__Asset_uid: a.uid,
      exo__Asset_label: a.folder.split("/").pop(),
      exo__Instance_class: ["[[exo__AssetSpace]]"],
      exo__AssetSpace_source: a.source ?? `https://github.com/${a.folder.replace("assetspaces/", "")}`,
      exo__AssetSpace_namespace: a.folder.split("/").pop(),
      ...(a.uid === SOFT.uid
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
      getMarkdownFiles: () => [
        ...md.map((f) => ({ path: f.path, basename: f.basename })),
        ...(opts.coldCache === true ? [{ path: "notes/new.md", basename: "new" }] : []),
      ],
    },
    metadataCache: {
      getFileCache: (f: { path: string }) => (fm.has(f.path) ? { frontmatter: fm.get(f.path) } : null),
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
  // RFC daa1988f Ч2 AC7 — the mount base a download records, kept in
  // `removal.mountBases` (by repository name) so the removal check reads it.
  const removalBases = opts.removal;
  const restMount = new RestAssetSpaceMount({
    app,
    client: client as never,
    ...(removalBases !== undefined
      ? {
          mountBaseStore: {
            get: async (k: string) => removalBases.mountBases?.[k.replace(/^[^/]+\//, "").replace(/#.*$/, "")] ?? null,
            set: async (k: string, v: string) => {
              removalBases.mountBases ??= {};
              removalBases.mountBases[k.replace(/^[^/]+\//, "").replace(/#.*$/, "")] = v;
            },
          },
        }
      : {}),
  } as never);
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
  const progress: ApplyProgressEvent[] = [];
  const treeRequests: string[] = [];
  let confirms = 0;
  const plans: ApplyPlan[] = [];
  const removal = opts.removal;
  const removalCheckPorts =
    removal === undefined
      ? undefined
      : async (): Promise<RemovalCheckPorts> => ({
          watermarks: {
            get: async (key: string) => {
              const repo = key.replace(/^[^/]+\//, "").replace(/#.*$/, "");
              return removal.watermarks?.[repo] ?? null;
            },
          },
          mountBases: {
            get: async (key: string) => removal.mountBases?.[key.replace(/^[^/]+\//, "").replace(/#.*$/, "")] ?? null,
          },
          storedManifests: async () => [],
          folder: vaultRemovalFolderPort(fs.adapter as never),
          sha1: async (b: Uint8Array) => createHash("sha1").update(b).digest("hex"),
          remoteTrees: (owner: string, repo: string): RemovalRemoteTreeReader => ({
            treeOf: async (sha: string) => {
              treeRequests.push(`${owner}/${repo}@${sha}`);
              const t = removal.trees?.[sha];
              if (t === undefined) throw new Error(`HTTP 404 for ${sha} (injected)`);
              if (t instanceof Error) throw t;
              return t;
            },
          }),
        });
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
    onProgress: (e: ApplyProgressEvent) => progress.push(e),
    ...(removalCheckPorts !== undefined ? { removalCheckPorts } : {}),
    ...(opts.closeEditorsUnder !== undefined ? { closeEditorsUnder: opts.closeEditorsUnder } : {}),
    ...(opts.offlineSource !== undefined ? { offlineSource: opts.offlineSource } : {}),
    confirmGate: {
      confirmApply: async (plan: ApplyPlan) => {
        confirms += 1;
        plans.push(plan);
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
  const run = async (profileUid = "target", runOpts?: { offline?: boolean }): Promise<string | null> => {
    try {
      if (runOpts?.offline === true) await mgr.applyProfileViaRest(profileUid, { offline: true });
      else await mgr.applyProfileViaRest(profileUid);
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
    progress,
    confirms: () => confirms,
    treeRequests,
    journal,
    run,
    state: () => ({ active, inProgress }),
    plans,
    setInProgress: () => {
      inProgress = true;
    },
    releaseHang: (e) => releaseHang(e),
  };
}

export const filesUnder = (fs: MemFs, dir: string): Record<string, string> =>
  Object.fromEntries(
    [...fs.files].filter(([k]) => k.startsWith(dir + "/")).map(([k, v]) => [k.slice(dir.length + 1), v]),
  );
export const gone = (fs: MemFs, dir: string): boolean =>
  !fs.dirs.has(dir) && [...fs.files.keys()].every((k) => !k.startsWith(dir + "/"));
export const parkedIntact = (fs: MemFs): boolean =>
  JSON.stringify(filesUnder(fs, PARKED)) === JSON.stringify({ "edited-while-parked.md": PARKED_EDIT }) &&
  gone(fs, SOFT.folder);
/** Fail the journal write whose last line is of `phase`. */
export function failJournal(fs: MemFs, phase: string): void {
  wrap(fs, "write", async (real, ...args) => {
    const [p, d] = args as unknown as [string, string];
    if (p.endsWith("switch-journal.jsonl") && (d.trim().split("\n").pop() ?? "").includes(`"${phase}"`)) {
      throw new Error("ENOSPC journal (injected)");
    }
    return (real as unknown as (p: string, d: string) => Promise<unknown>)(p, d);
  });
}
/** Fail the second file write: a download that stops part-way. */
export function failSecondWrite(fs: MemFs): { count: () => number } {
  let writes = 0;
  wrap(fs, "writeBinary", async (real, ...args) => {
    if (++writes === 2) throw new Error("EIO: disk full (injected)");
    return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  return { count: () => writes };
}
export const REMOTE_A: Remote = { files: { "a.md": "remote a\n" } };
export const TWO_FILES: Remote = { files: { "1.md": "one\n", "2.md": "two\n" } };
export const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Hold the first adapter call `name` matching `pred` until released. */
export function hold(fs: MemFs, name: string, pred: (...args: string[]) => boolean): (e?: Error) => void {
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
export const journalOf = (phase: string) => (p: string, d: string): boolean =>
  p.endsWith("switch-journal.jsonl") && (d.trim().split("\n").pop() ?? "").includes(`"${phase}"`);
export const R_X: Remote = { files: { "x.md": "remote\n" } };

/** The git blob sha of a text, as the removal check hashes a file. */
export const blobOf = (text: string): Promise<string> =>
  gitBlobSha(new TextEncoder().encode(text), async (b) => createHash("sha1").update(b).digest("hex"));

/**
 * A watermark whose files are exactly `files` (path → text) at commit `sha`:
 * the folder holds no unsent edit while it matches them.
 */
export async function watermarkOf(sha: string, files: Record<string, string>): Promise<WatermarkRecord> {
  return {
    lastSyncedSha: sha,
    rootTreeSha: "",
    files: await Promise.all(
      Object.entries(files).map(async ([path, text]) => ({ path, blobSha: await blobOf(text) })),
    ),
  } as WatermarkRecord;
}
