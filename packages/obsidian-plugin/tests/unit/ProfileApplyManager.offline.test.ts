/**
 * @jest-environment node
 *
 * RFC daa1988f Ч2 AC7 (requirement 41822a31) — "Apply profile offline": the
 * plugin's profile switch with no network request, its downloads from the
 * device store.
 *
 *  - OF1        a download from the store: no request of any kind, the folder
 *               byte for byte the stored tree, the mount base recorded, the
 *               marker gone, the journal names the source.
 *  - OF2        the watermark's revision is not stored: an older stored one is
 *               placed and replaces the watermark; the card marks it older.
 *  - OF3        a folder the switch removes holds an unsent edit: refused
 *               before the card, no request.
 *  - OF4a..c    a file sync never sends in a removed folder: proven by a
 *               complete stored revision ⇒ removed; only an incomplete one, or
 *               none ⇒ refused.
 *  - OF5/OF6    the watermark's revision placed, the watermark untouched; no
 *               watermark ⇒ the mount base's revision, no watermark written.
 *  - OF8a..e    a vault outside the store, no complete revision, another
 *               audience, a repository never held, a link in the stored tree:
 *               refused before the card, the repository named.
 *  - OF9        a stored file changed after the card: the folder is not
 *               written, the switch rolled back.
 *  - OF10a      the watchdog gives up on the run while the watermark is being
 *               computed: no watermark written, the marker kept.
 *  - OF10b      a stop at every adapter call of the offline download: the mount
 *               path is whole, absent, or under the run's marker.
 *  - OF10c      a later download fails: the folder this run placed is removed
 *               and its watermark is the previous one again.
 *  - OF11a/b    no store on the device: nothing to download ⇒ the switch runs;
 *               a download ⇒ refused before any change.
 *  - OF13       an interrupted offline switch resumes from the store, no request.
 *  - OF14       the confirm card lines.
 *
 * Driven through the REAL `ProfileApplyManager`, `RestAssetSpaceMount`, core
 * removal check, `AssetSpaceStore` and `StoreRegistry` (a store in a temporary
 * directory through Node's file system), over the in-memory vault of the
 * REST harness.
 */
jest.mock("obsidian", () => ({
  ...jest.requireActual<Record<string, unknown>>("obsidian"),
  requestUrl: jest.fn(async () => {
    throw new Error("requestUrl must not be called offline (injected)");
  }),
}));

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fsNode from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as pathNode from "node:path";
import { requestUrl } from "obsidian";
import {
  AssetSpaceStore,
  StoreRegistry,
  createNodeStoreFs,
  type WatermarkRecord,
} from "@kitelev/exocortex-core";
import { offlineRevisionLine } from "../../src/infrastructure/adapters/ModalConfirmGate";
import { storeOfflineSource, type OfflineSwitchSource } from "../../src/infrastructure/adapters/OfflineStoreSource";
import { A, FLOOR, NEW, SOFT, filesUnder, gone, setup, watermarkOf, write, wrap, type Harness, type MemFs } from "./helpers/restApplyHarness";

const requestUrlMock = requestUrl as unknown as jest.Mock;
const S1 = "1".repeat(40);
const S2 = "2".repeat(40);
const S3 = "3".repeat(40);
const CI_YML = "on: push\n";
const MARKER_NEW = ".exocortex/plugin-mounts/kitelev/exoas-new.json";
const VAULT = "/vault-under-test";
const NEW_FILES = { "x.md": "stored x\n", "sub/y.md": "stored y\n" };

const sha1 = async (b: Uint8Array): Promise<string> => createHash("sha1").update(b).digest("hex");
const enc = (t: string): Uint8Array => new TextEncoder().encode(t);

const roots: string[] = [];
let fetchSpy: jest.SpyInstance | undefined;
let fetchCalls = 0;

beforeEach(() => {
  requestUrlMock.mockClear();
  fetchCalls = 0;
  if (typeof globalThis.fetch === "function") {
    fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls++;
      throw new Error("fetch must not be called offline (injected)");
    });
  }
});
afterEach(() => {
  fetchSpy?.mockRestore();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

interface StoreSetup {
  root: string;
  store: AssetSpaceStore;
  registry: StoreRegistry;
  fs: ReturnType<typeof createNodeStoreFs>;
}

/** A store of audience `personal` in a temporary directory, `VAULT` bound to it unless told not to. */
async function makeStore(opts: {
  revisions?: Array<{ repo: string; sha: string; files: Record<string, string>; complete?: boolean; treeId?: string }>;
  bind?: boolean;
  declare?: Array<{ repo: string; audiences: string[] }>;
}): Promise<StoreSetup> {
  const root = mkdtempSync(pathNode.join(os.tmpdir(), "of-store-"));
  roots.push(root);
  const fs = createNodeStoreFs({
    fsp: fsNode.promises as never,
    path: pathNode,
    execFile: (file, args) =>
      new Promise<void>((resolve, reject) => {
        execFile(file, args, (err) => (err ? reject(err) : resolve()));
      }),
    platform: process.platform,
    randomHex: () => randomBytes(6).toString("hex"),
  });
  const store = new AssetSpaceStore({ root, audience: "personal", fs, sha1, pid: process.pid });
  for (const r of opts.revisions ?? []) {
    await store.putFiles(
      { host: "github.com", owner: "kitelev", repo: r.repo, sha: r.sha },
      Object.entries(r.files).map(([path, text]) => ({ path, content: enc(text) })),
      { treeId: r.treeId ?? "f".repeat(40), complete: r.complete ?? true, source: "archive" },
    );
  }
  const registry = new StoreRegistry(root, fs, () => new Date(), { pid: process.pid });
  if (opts.bind !== false) await registry.bind(VAULT, "personal");
  for (const d of opts.declare ?? []) await registry.declareRepository("github.com", "kitelev", d.repo, d.audiences);
  return { root, store, registry, fs };
}

type Removal = {
  watermarks: Record<string, WatermarkRecord>;
  mountBases: Record<string, string>;
  trees?: Record<string, Array<{ path: string; blobSha: string }> | Error>;
};

/** The offline source over `st`, its watermarks and mount bases those of `removal`. */
function sourceOf(st: StoreSetup, removal: Removal): OfflineSwitchSource {
  const repoOf = (k: string): string => k.replace(/^[^/]+\//, "").replace(/#.*$/, "");
  return storeOfflineSource({
    root: st.root,
    fs: st.fs,
    sha1,
    vaultPath: VAULT,
    watermarks: {
      get: async (k: string) => removal.watermarks[repoOf(k)] ?? null,
      set: async (k: string, v: WatermarkRecord) => {
        removal.watermarks[repoOf(k)] = v;
      },
    } as never,
    mountBases: { get: async (k: string) => removal.mountBases[repoOf(k)] ?? null, set: async () => undefined } as never,
    pid: process.pid,
  });
}

/** No request of any kind was made: tarball, tree, `requestUrl`, `fetch`. */
function noRequest(h: Harness): void {
  expect(h.fetches).toEqual([]);
  expect(h.treeRequests).toEqual([]);
  expect(requestUrlMock).not.toHaveBeenCalled();
  expect(fetchCalls).toBe(0);
}

async function seed(fs: MemFs, folder: string, files: Record<string, string>): Promise<void> {
  for (const [p, text] of Object.entries(files)) await write(fs, `${folder}/${p}`, text);
}

describe("RFC daa1988f Ч2 AC7 — Apply profile offline", () => {
  it("OF1 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a download comes from the store with no request, byte for byte", async () => {
    const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
    const removal: Removal = { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} };
    const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => sourceOf(st, removal) });

    expect(await h.run("target", { offline: true })).toBeNull();

    noRequest(h);
    expect(filesUnder(h.fs, NEW.folder)).toEqual(NEW_FILES);
    expect(removal.mountBases["exoas-new"]).toBe(S1);
    expect(h.fs.files.has(MARKER_NEW)).toBe(false);
    expect(h.journal().find((e) => e.phase === "apply-starting")?.source).toBe("offline");
    expect(h.state().active).toBe("target");
  });

  it("OF2 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the watermark's revision is not stored: the older stored one is placed and replaces the watermark", async () => {
    const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
    const newer = { ...NEW_FILES, "z.md": "added later\n" };
    const removal: Removal = { watermarks: { "exoas-new": await watermarkOf(S2, newer) }, mountBases: {} };
    const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => sourceOf(st, removal) });

    expect(await h.run("target", { offline: true })).toBeNull();

    noRequest(h);
    expect(filesUnder(h.fs, NEW.folder)).toEqual(NEW_FILES);
    expect(removal.watermarks["exoas-new"].lastSyncedSha).toBe(S1);
    expect(removal.watermarks["exoas-new"].files.map((f) => f.path).sort()).toEqual(["sub/y.md", "x.md"]);
    expect(h.plans[0].offlineRevisions?.[0]).toMatchObject({ asUid: NEW.uid, sha: S1, olderThanSync: true });
  });

  it("OF3 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a removed folder with an unsent edit refuses the whole switch before the card, no request", async () => {
    const st = await makeStore({ revisions: [{ repo: "exoas-a", sha: S1, files: { "x.md": "remote\n" } }] });
    const removal: Removal = { watermarks: { "exoas-a": await watermarkOf(S1, { "x.md": "remote\n" }) }, mountBases: {} };
    const h = setup({ includes: [], removal, offlineSource: async () => sourceOf(st, removal) });
    await seed(h.fs, A.folder, { "x.md": "remote\n", "mine.md": "my edit\n" });

    const err = await h.run("target", { offline: true });

    expect(err).toContain("remove-refused: kitelev/exoas-a holds 1 file(s) not on the remote: mine.md (added)");
    expect(h.confirms()).toBe(0);
    noRequest(h);
    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n", "mine.md": "my edit\n" });
  });

  it("OF4a @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a file sync never sends, proven by a complete stored revision, lets the folder go — no tree is asked", async () => {
    const files = { "x.md": "remote\n", ".github/workflows/ci.yml": CI_YML };
    const st = await makeStore({ revisions: [{ repo: "exoas-a", sha: S1, files }] });
    const removal: Removal = { watermarks: { "exoas-a": await watermarkOf(S1, { "x.md": "remote\n" }) }, mountBases: {} };
    const h = setup({ includes: [], removal, offlineSource: async () => sourceOf(st, removal) });
    await seed(h.fs, A.folder, files);

    expect(await h.run("target", { offline: true })).toBeNull();

    noRequest(h);
    expect(gone(h.fs, A.folder)).toBe(true);
  });

  it("OF4b @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 an incomplete stored revision proves nothing: the switch is refused", async () => {
    const files = { "x.md": "remote\n", ".github/workflows/ci.yml": CI_YML };
    const st = await makeStore({ revisions: [{ repo: "exoas-a", sha: S1, files, complete: false }] });
    const removal: Removal = { watermarks: { "exoas-a": await watermarkOf(S1, { "x.md": "remote\n" }) }, mountBases: {} };
    const h = setup({ includes: [], removal, offlineSource: async () => sourceOf(st, removal) });
    await seed(h.fs, A.folder, files);

    const err = await h.run("target", { offline: true });

    expect(err).toContain("remove-refused: kitelev/exoas-a");
    expect(err).toContain(".github/workflows/ci.yml");
    expect(h.confirms()).toBe(0);
    noRequest(h);
    expect(filesUnder(h.fs, A.folder)).toEqual(files);
  });

  it("OF4c @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a file sync never sends with no stored revision refuses, no tree is asked", async () => {
    const files = { "x.md": "remote\n", ".github/workflows/ci.yml": CI_YML };
    const st = await makeStore({});
    const removal: Removal = {
      watermarks: { "exoas-a": await watermarkOf(S1, { "x.md": "remote\n" }) },
      mountBases: {},
      trees: { [S1]: [] },
    };
    const h = setup({ includes: [], removal, offlineSource: async () => sourceOf(st, removal) });
    await seed(h.fs, A.folder, files);

    const err = await h.run("target", { offline: true });

    expect(err).toContain(".github/workflows/ci.yml");
    expect(h.confirms()).toBe(0);
    noRequest(h);
  });

  it("OF5 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the watermark's own revision is placed and the watermark is left as it was", async () => {
    const st = await makeStore({
      revisions: [
        { repo: "exoas-new", sha: S1, files: NEW_FILES },
        { repo: "exoas-new", sha: S3, files: { "x.md": "newest\n" } },
      ],
    });
    const wm = await watermarkOf(S1, NEW_FILES);
    const removal: Removal = { watermarks: { "exoas-new": wm }, mountBases: {} };
    const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => sourceOf(st, removal) });

    expect(await h.run("target", { offline: true })).toBeNull();

    expect(filesUnder(h.fs, NEW.folder)).toEqual(NEW_FILES);
    expect(removal.watermarks["exoas-new"]).toBe(wm);
    expect(h.plans[0].offlineRevisions?.[0].olderThanSync).toBe(false);
  });

  it("OF6 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 no watermark: the mount base's revision is placed and no watermark is written", async () => {
    const st = await makeStore({
      revisions: [
        { repo: "exoas-new", sha: S1, files: NEW_FILES },
        { repo: "exoas-new", sha: S3, files: { "x.md": "newest\n" } },
      ],
    });
    const removal: Removal = { watermarks: {}, mountBases: { "exoas-new": S1.slice(0, 7) } };
    const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => sourceOf(st, removal) });

    expect(await h.run("target", { offline: true })).toBeNull();

    expect(filesUnder(h.fs, NEW.folder)).toEqual(NEW_FILES);
    expect(removal.watermarks["exoas-new"]).toBeUndefined();
  });

  describe("OF8 — what the store cannot serve refuses before any change", () => {
    const refused = async (st: StoreSetup, removal: Removal, needle: string): Promise<void> => {
      const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => sourceOf(st, removal) });
      const err = await h.run("target", { offline: true });
      expect(err).toContain("Apply refused — no asset space changed: offline: github.com/kitelev/exoas-new");
      expect(err).toContain(needle);
      expect(h.confirms()).toBe(0);
      expect(gone(h.fs, NEW.folder)).toBe(true);
      expect(h.journal()).toEqual([]);
      noRequest(h);
    };

    it("OF8a @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a vault outside the store", async () => {
      const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }], bind: false });
      await refused(st, { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} }, "not registered in the device store");
    });

    it("OF8b @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 no complete revision of the repository", async () => {
      const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES, complete: false }] });
      await refused(st, { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} }, "no complete revision");
    });

    it("OF8c @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a repository declared for another audience", async () => {
      const st = await makeStore({
        revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }],
        declare: [{ repo: "exoas-new", audiences: ["work"] }],
      });
      await refused(st, { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} }, "work");
    });

    it("OF8d @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a repository this vault never held", async () => {
      const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
      await refused(st, { watermarks: {}, mountBases: {} }, "neither a watermark nor a mount base");
    });

    it("OF8f @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a revision that would replace the watermark but records no tree id", async () => {
      const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES, treeId: "" }] });
      await refused(st, { watermarks: { "exoas-new": await watermarkOf(S2, NEW_FILES) }, mountBases: {} }, "records no tree id");
    });

    it("OF8e @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a link in the stored tree", async () => {
      const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
      const dir = st.store.treeDir({ host: "github.com", owner: "kitelev", repo: "exoas-new", sha: S1 });
      fsNode.chmodSync(dir, 0o755);
      fsNode.symlinkSync("/etc/hosts", pathNode.join(dir, "link.md"));
      await refused(st, { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} }, '"link.md" is not a regular file');
    });
  });

  it("OF9 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a stored file changed after the card: the folder is not written and the switch is rolled back", async () => {
    const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
    const removal: Removal = { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} };
    const dir = st.store.treeDir({ host: "github.com", owner: "kitelev", repo: "exoas-new", sha: S1 });
    const h = setup({
      includes: [NEW.uid],
      removal,
      offlineSource: async () => sourceOf(st, removal),
      duringConfirmDo: async () => {
        const f = pathNode.join(dir, "x.md");
        fsNode.chmodSync(dir, 0o755);
        fsNode.chmodSync(f, 0o644);
        fsNode.writeFileSync(f, "STORED X\n"); // same size, other bytes
      },
    });

    const err = await h.run("target", { offline: true });

    expect(err).toContain('does not match its manifest (file "x.md" differs)');
    expect(gone(h.fs, NEW.folder)).toBe(true);
    expect(h.state().active).toBe("source");
    noRequest(h);
  });

  it("OF10a @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a run given up on while its watermark is computed writes no watermark and keeps its marker", async () => {
    const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
    const removal: Removal = { watermarks: { "exoas-new": await watermarkOf(S2, NEW_FILES) }, mountBases: {} };
    const newerRun = await watermarkOf(S3, NEW_FILES);
    let live = true;
    const base = sourceOf(st, removal);
    // The watchdog gives up on the run during the hashing of the watermark;
    // a newer run has meanwhile written its own watermark.
    const source: OfflineSwitchSource = {
      ...base,
      sha1: async (b) => {
        if (live) {
          live = false;
          removal.watermarks["exoas-new"] = newerRun;
        }
        return sha1(b);
      },
    };
    const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => source });
    const choice = await source.choose({ host: "github.com", owner: "kitelev", repo: "exoas-new" });
    const restMount = await (h.mgr as never as { restMountFactory: () => Promise<unknown> }).restMountFactory();

    const err = await (h.mgr as never as {
      mountOfflineRevision: (...a: unknown[]) => Promise<void>;
    })
      .mountOfflineRevision(restMount, source, choice, NEW.folder, { shouldContinue: () => live, runId: "run-1", intoFreePathOnly: true })
      .then(() => null, (e: Error) => e.name);

    expect(err).toBe("MountAbortedError");
    expect(removal.watermarks["exoas-new"]).toBe(newerRun);
    expect(h.fs.files.has(MARKER_NEW)).toBe(true);
  });

  it("OF10b @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a stop at any adapter call of the offline download leaves the mount path whole, absent, or under its marker", async () => {
    const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
    const calls = ["write", "writeBinary", "mkdir", "rename", "remove", "rmdir"];
    let n = 0;
    let stopAt = 1;
    const outcomes = new Set<string>();
    for (; stopAt < 60; stopAt++) {
      const removal: Removal = { watermarks: { "exoas-new": await watermarkOf(S2, NEW_FILES) }, mountBases: {} };
      const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => sourceOf(st, removal) });
      n = 0;
      let armed = false;
      for (const name of calls) {
        wrap(h.fs, name, async (real, ...args) => {
          if (armed && ++n === stopAt) throw new Error(`EIO at call ${stopAt} (injected)`);
          return real(...args);
        });
      }
      armed = true;
      const err = await h.run("target", { offline: true });
      armed = false;
      const files = filesUnder(h.fs, NEW.folder);
      const sorted = (o: Record<string, string>): string => JSON.stringify(Object.entries(o).sort());
      const whole = sorted(files) === sorted(NEW_FILES);
      const empty = Object.keys(files).length === 0;
      const marked = h.fs.files.has(MARKER_NEW);
      expect(whole || empty || marked).toBe(true);
      outcomes.add(err === null ? "ok" : "err");
      if (err === null && stopAt > 1) break;
    }
    expect(outcomes.has("err")).toBe(true);
    expect(outcomes.has("ok")).toBe(true);
  });

  it("OF10c @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a later download fails: the folder placed is removed and its watermark is the previous one", async () => {
    const OTHER = { uid: "other-uid", folder: "assetspaces/kitelev/exoas-other" };
    const st = await makeStore({
      revisions: [
        { repo: "exoas-new", sha: S1, files: NEW_FILES },
        { repo: "exoas-other", sha: S1, files: { "o.md": "other\n" } },
      ],
    });
    const before = await watermarkOf(S2, NEW_FILES);
    const removal: Removal = {
      watermarks: { "exoas-new": before, "exoas-other": await watermarkOf(S1, { "o.md": "other\n" }) },
      mountBases: {},
    };
    const otherDir = st.store.treeDir({ host: "github.com", owner: "kitelev", repo: "exoas-other", sha: S1 });
    const h2 = setup({
      includes: [NEW.uid, OTHER.uid],
      descriptors: [...FLOOR, A, SOFT, NEW, OTHER],
      removal,
      offlineSource: async () => sourceOf(st, removal),
      duringConfirmDo: async () => {
        fsNode.chmodSync(otherDir, 0o755);
        fsNode.chmodSync(pathNode.join(otherDir, "o.md"), 0o644);
        fsNode.writeFileSync(pathNode.join(otherDir, "o.md"), "OTHER\n");
      },
    });

    const err = await h2.run("target", { offline: true });

    expect(err).toContain('does not match its manifest (file "o.md" differs)');
    expect(gone(h2.fs, NEW.folder)).toBe(true);
    expect(removal.watermarks["exoas-new"]).toBe(before);
    noRequest(h2);
  });

  it("OF11a @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 no store on the device: a switch with nothing to download runs", async () => {
    const removal: Removal = { watermarks: { "exoas-a": await watermarkOf(S1, { "x.md": "remote\n" }) }, mountBases: {} };
    const h = setup({ includes: [], removal, offlineSource: async () => null });
    await seed(h.fs, A.folder, { "x.md": "remote\n" });

    expect(await h.run("target", { offline: true })).toBeNull();

    noRequest(h);
    expect(gone(h.fs, A.folder)).toBe(true);
    expect(h.plans[0].offlineUnrecoverable?.map((x) => x.asUid)).toEqual([A.uid]);
  });

  it("OF11b @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 no store on the device: a switch that needs a download refuses before any change", async () => {
    const removal: Removal = { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} };
    const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => null });

    const err = await h.run("target", { offline: true });

    expect(err).toContain("offline: this device has no store of revisions, so nothing can be downloaded without the network: kitelev/exoas-new");
    expect(h.confirms()).toBe(0);
    expect(gone(h.fs, NEW.folder)).toBe(true);
    noRequest(h);
  });

  it("OF13 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 an interrupted offline switch resumes from the store with no request", async () => {
    const st = await makeStore({ revisions: [{ repo: "exoas-new", sha: S1, files: NEW_FILES }] });
    const removal: Removal = { watermarks: { "exoas-new": await watermarkOf(S1, NEW_FILES) }, mountBases: {} };
    const h = setup({ includes: [NEW.uid], removal, offlineSource: async () => sourceOf(st, removal) });
    await write(
      h.fs,
      ".exocortex/switch-journal.jsonl",
      `${JSON.stringify({ phase: "apply-starting", targetUid: "target", ts: "2026-12-26T00:00:00.000Z", source: "offline" })}\n`,
    );
    h.setInProgress("target");

    const out = await h.mgr.recoverIncompleteSwitch();

    expect(out.resumed).toBe(true);
    noRequest(h);
    expect(filesUnder(h.fs, NEW.folder)).toEqual(NEW_FILES);
  });

  it("OF14 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the card names the stored revision, marks an older one, and the folders that cannot come back", () => {
    expect(offlineRevisionLine("exoas-new", undefined)).toBe("exoas-new");
    expect(offlineRevisionLine("exoas-new", { sha: S1, storedAt: "2026-12-24T10:00:00.000Z", olderThanSync: false })).toBe(
      "exoas-new (from the device store: revision 1111111, stored 2026-12-24T10:00:00.000Z)",
    );
    expect(offlineRevisionLine("exoas-new", { sha: S1, storedAt: "2026-12-24T10:00:00.000Z", olderThanSync: true })).toBe(
      "exoas-new (from the device store: revision 1111111, stored 2026-12-24T10:00:00.000Z) — not the revision of the last sync; the next sync brings it up to date",
    );
  });
});
