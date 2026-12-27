/**
 * @jest-environment node
 *
 * RFC daa1988f Ч2 AC7 (requirement 41822a31) — after "Apply profile offline"
 * placed a stored revision, the next sync sends nothing and deletes nothing.
 *
 *  - OF7a  the stored revision is the watermark's: the sync sends no change
 *          and no deletion.
 *  - OF7b  the watermark's revision is not stored, the remote has moved on:
 *          the older stored revision is placed and replaces the watermark;
 *          the sync sends nothing, deletes nothing on the remote, and brings
 *          what the remote has since.
 *  - OF7c  between the stored revision and the remote head a file changed,
 *          one was deleted, one renamed: nothing sent, the deletion reaches the
 *          folder, the deleted file does not come back on the remote.
 *  - OF7d  the same, with a local edit of the changed file right after the
 *          offline switch: only that edit is sent.
 *
 * Drives the REAL composition (`collectSyncRepoSpecs` → `buildSyncEngine` →
 * `SyncEngine`, the real `GitHubRestClient` over a mocked `requestUrl`), the
 * REAL `RestAssetSpaceMount`, the offline write of `ProfileApplyManager` and a
 * REAL `AssetSpaceStore` in a temporary directory.
 */

jest.mock("obsidian", () => ({
  ...jest.requireActual<Record<string, unknown>>("obsidian"),
  requestUrl: jest.fn(),
}));

import { TextDecoder, TextEncoder } from "node:util";
if (typeof globalThis.TextEncoder === "undefined") {
  globalThis.TextEncoder = TextEncoder as typeof globalThis.TextEncoder;
}
if (typeof globalThis.TextDecoder === "undefined") {
  globalThis.TextDecoder = TextDecoder as unknown as typeof globalThis.TextDecoder;
}

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fsNode from "node:fs";
import * as os from "node:os";
import * as pathNode from "node:path";
import { requestUrl } from "obsidian";
import type { App } from "obsidian";
import {
  AssetSpaceStore,
  FileWatermarkStore,
  StoreRegistry,
  WATERMARK_STORE_FILENAME,
  createNodeStoreFs,
  parkedPathFor,
} from "@kitelev/exocortex-core";
import { FakeGitHubRepo, sha1Hex } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { buildSyncEngine, collectSyncRepoSpecs, vaultWatermarkFileIO } from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { PluginLocalDataStore } from "../../../src/infrastructure/adapters/PluginLocalDataStore";
import { ProfileApplyManager } from "../../../src/infrastructure/adapters/ProfileApplyManager";
import { RestAssetSpaceMount } from "../../../src/infrastructure/adapters/RestAssetSpaceMount";
import { storeOfflineSource } from "../../../src/infrastructure/adapters/OfflineStoreSource";
import { InMemoryAdapter, assetSpaceFm, fakeRequestUrlRouter, makeApp } from "./syncTestHelpers";

const requestUrlMock = requestUrl as unknown as jest.Mock;
const OWNER = "test-owner";
const REPO = "test-repo";
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
const SOURCE = `https://github.com/${OWNER}/${REPO}`;
const PAT = `ghp_${"x".repeat(36)}`;
const VAULT = "/vault-under-test";
const asset = (uid: string, label: string): string => `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\n---\n\nbody\n`;
const FILES = { "a.md": asset("u1", "one"), "b.md": asset("u2", "two") };
const sha1 = async (b: Uint8Array): Promise<string> => createHash("sha1").update(b).digest("hex");
const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) fsNode.rmSync(r, { recursive: true, force: true });
});

async function makeHarness() {
  const repo = new FakeGitHubRepo(FILES);
  requestUrlMock.mockReset();
  requestUrlMock.mockImplementation(fakeRequestUrlRouter({ [`${OWNER}/${REPO}`]: repo }));
  const adapter = new InMemoryAdapter();
  adapter.mkdirAll(".obsidian/plugins/exocortex");
  adapter.seedFile(".obsidian/plugins/exocortex/data.local.json", JSON.stringify({ pat: PAT }));
  adapter.mkdirAll(MOUNT);
  for (const [path, content] of Object.entries(FILES)) adapter.seedFile(`${MOUNT}/${path}`, content);
  const app = makeApp({
    adapter,
    mdFiles: [{ path: "as1.md" }],
    frontmatters: new Map([["as1.md", assetSpaceFm("as-uid-1", SOURCE)]]),
  }) as unknown as App;
  const localDataStore = new PluginLocalDataStore({ app });
  await localDataStore.init();
  const sync = async () => {
    const collection = await collectSyncRepoSpecs(app);
    const { engine } = await buildSyncEngine({
      app,
      localDataStore,
      asUidByRepoKey: collection.asUidByRepoKey,
      binding: collection.binding,
      sha1: sha1Hex,
    });
    return engine.syncAll(collection.specs);
  };
  const bases = new Map<string, string>();
  /** Review r1 — one armed failure each: the watermark read, the parked-copy probe, the base write. */
  const faults = { failReads: [] as number[], reads: 0, parkedExists: false, baseSet: false, afterBase: false };
  const wmPath = `.obsidian/plugins/exocortex/${WATERMARK_STORE_FILENAME}`;
  const read0 = adapter.read.bind(adapter);
  adapter.read = async (path: string) => {
    if (path === wmPath && faults.failReads.includes(++faults.reads)) throw new Error("EIO watermark");
    return read0(path);
  };
  const exists0 = adapter.exists.bind(adapter);
  adapter.exists = async (path: string) => {
    // armed by the mount base write: only the probe inside afterBase, not the earlier ones
    if (faults.parkedExists && faults.afterBase && path === parkedPathFor(MOUNT)) throw new Error("EIO exists");
    return exists0(path);
  };
  const mount = new RestAssetSpaceMount({
    app,
    client: { ensureRateLimit: async () => undefined, fetchTarballBuffer: async () => { throw new Error("no download offline"); } } as never,
    mountBaseStore: {
      get: async (k: string) => bases.get(k) ?? null,
      set: async (k: string, v: string) => {
        if (faults.baseSet) throw new Error("EIO base");
        bases.set(k, v);
        faults.afterBase = true;
      },
    },
  } as never);
  const root = fsNode.mkdtempSync(pathNode.join(os.tmpdir(), "of-sync-"));
  roots.push(root);
  const fs = createNodeStoreFs({
    fsp: fsNode.promises as never,
    path: pathNode,
    execFile: (file, args) => new Promise<void>((ok, ko) => execFile(file, args, (e) => (e ? ko(e) : ok()))),
    platform: process.platform,
    randomHex: () => randomBytes(6).toString("hex"),
  });
  const store = new AssetSpaceStore({ root, audience: "personal", fs, sha1, pid: process.pid });
  await new StoreRegistry(root, fs, () => new Date(), { pid: process.pid }).bind(VAULT, "personal");
  const watermarks = new FileWatermarkStore(
    vaultWatermarkFileIO(app.vault.adapter, `.obsidian/plugins/exocortex/${WATERMARK_STORE_FILENAME}`),
  );
  const source = storeOfflineSource({
    root,
    fs,
    sha1,
    vaultPath: VAULT,
    watermarks,
    watermarkIO: vaultWatermarkFileIO(app.vault.adapter, wmPath),
    mountBases: { get: async (k: string) => bases.get(k) ?? null, set: async () => undefined } as never,
    pid: process.pid,
  });
  const storeHead = async (): Promise<void> => {
    const files = repo.headFiles();
    await store.putFiles(
      { host: "github.com", owner: OWNER, repo: REPO, sha: repo.headSha() },
      [...files].map(([path, text]) => ({ path, content: new TextEncoder().encode(text) })),
      { treeId: repo.commits.get(repo.headSha())!.treeSha, complete: true, source: "archive" },
    );
  };
  /** The offline write of the switch (`ProfileApplyManager.mountOfflineRevision`). */
  const placeOffline = async (): Promise<void> => {
    const choice = await source.choose({ host: "github.com", owner: OWNER, repo: REPO });
    const write = (ProfileApplyManager.prototype as never as {
      mountOfflineRevision: (this: unknown, ...a: unknown[]) => Promise<void>;
    }).mountOfflineRevision;
    await write.call({ app }, mount, source, choice, MOUNT, { intoFreePathOnly: true, runId: "run-1" });
  };
  const removeFolder = (): void => {
    for (const k of [...adapter.files.keys()]) if (k.startsWith(`${MOUNT}/`)) adapter.files.delete(k);
    for (const d of [...adapter.dirs]) if (d === MOUNT || d.startsWith(`${MOUNT}/`)) adapter.dirs.delete(d);
  };
  const dropWatermark = async (): Promise<void> => {
    const data = JSON.parse(await read0(wmPath)) as { repos: Record<string, unknown> };
    delete data.repos[key];
    await adapter.write(wmPath, JSON.stringify(data));
  };
  return { repo, adapter, sync, watermarks, storeHead, placeOffline, removeFolder, faults, bases, dropWatermark };
}

const key = `${OWNER}/${REPO}#main`;

describe("RFC daa1988f Ч2 AC7 — the sync after an offline switch", () => {
  it("OF7a @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the watermark's revision placed from the store: the sync sends nothing", async () => {
    const h = await makeHarness();
    expect((await h.sync())[0].status).toBe("synced");
    await h.storeHead();
    const head = h.repo.headSha();
    h.removeFolder();

    await h.placeOffline();
    const after = await h.sync();

    expect(after[0].status).toBe("synced");
    expect(after[0].pushedCount ?? 0).toBe(0);
    expect(h.repo.headSha()).toBe(head);
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);
  });

  it("OF7b @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 an older stored revision with the remote moved on: nothing sent, nothing deleted, the new files arrive", async () => {
    const h = await makeHarness();
    expect((await h.sync())[0].status).toBe("synced");
    await h.storeHead(); // the store holds C1 only
    h.repo.commitDirect("main", { "c.md": asset("u3", "three") }, "remote moves on");
    expect((await h.sync())[0].status).toBe("synced"); // the watermark is C2 now
    const c2 = h.repo.headSha();
    expect((await h.watermarks.get(key))?.lastSyncedSha).toBe(c2);
    h.removeFolder();
    h.repo.commitDirect("main", { "d.md": asset("u4", "four") }, "and on");
    const c3 = h.repo.headSha();

    await h.placeOffline();
    expect(await h.adapter.exists(`${MOUNT}/c.md`)).toBe(false); // C1 placed
    expect((await h.watermarks.get(key))?.lastSyncedSha).not.toBe(c2); // replaced
    const after = await h.sync();

    expect(after[0].status).toBe("synced");
    expect(after[0].pushedCount ?? 0).toBe(0);
    expect(h.repo.headSha()).toBe(c3);
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    expect(await h.adapter.read(`${MOUNT}/c.md`)).toBe(asset("u3", "three"));
    expect(await h.adapter.read(`${MOUNT}/d.md`)).toBe(asset("u4", "four"));
  });

  const edited = (label: string, body: string): string =>
    `---\nexo__Asset_uid: u1\nexo__Asset_label: ${label}\n---\n\n${body}\n`;

  /** C1b stored (a, b, e); the remote then changes a, deletes b, renames e → f. */
  async function movedOn(h: Awaited<ReturnType<typeof makeHarness>>): Promise<void> {
    expect((await h.sync())[0].status).toBe("synced");
    h.repo.commitDirect("main", { "e.md": asset("u5", "five") }, "add e");
    expect((await h.sync())[0].status).toBe("synced");
    await h.storeHead(); // the store holds a, b, e
    h.repo.commitDirect("main", { "a.md": edited("one-remote", "body"), "f.md": asset("u5", "five") }, "change a, delete b, rename e", [
      "b.md",
      "e.md",
    ]);
    expect((await h.sync())[0].status).toBe("synced"); // the watermark is the head now
    h.removeFolder();
    await h.placeOffline();
    expect(await h.adapter.exists(`${MOUNT}/b.md`)).toBe(true); // the older revision placed
  }

  it("OF7c @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a change, a deletion and a rename on the remote since the stored revision: nothing sent, nothing resurrected", async () => {
    const h = await makeHarness();
    await movedOn(h);
    const head = h.repo.headSha();

    const after = await h.sync();

    expect(after[0].status).toBe("synced");
    expect(after[0].pushedCount ?? 0).toBe(0);
    expect(h.repo.headSha()).toBe(head);
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "f.md"]);
    expect(await h.adapter.read(`${MOUNT}/a.md`)).toBe(edited("one-remote", "body"));
    expect(await h.adapter.exists(`${MOUNT}/b.md`)).toBe(false);
    expect(await h.adapter.exists(`${MOUNT}/e.md`)).toBe(false);
    expect(await h.adapter.read(`${MOUNT}/f.md`)).toBe(asset("u5", "five"));
  });

  it("OF7d @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a local edit of the changed file right after the offline switch: only that edit is sent", async () => {
    const h = await makeHarness();
    await movedOn(h);
    await h.adapter.write(`${MOUNT}/a.md`, edited("one", "body edited locally"));

    const after = await h.sync();

    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "f.md"]);
    expect(await h.adapter.exists(`${MOUNT}/b.md`)).toBe(false);
    expect(await h.adapter.exists(`${MOUNT}/e.md`)).toBe(false);
    const remoteA = h.repo.headFiles().get("a.md") ?? "";
    expect(remoteA).toContain("body edited locally");
    expect(remoteA).toContain("one-remote");
    expect(after[0].status).toBe("synced");
  });

  /** C1 stored, the remote at C2 and the watermark C2; the folder removed for the switch. */
  const c1s = new WeakMap<object, string>();
  const c1Of = (h: object): string => c1s.get(h) ?? "";
  async function olderStored(h: Awaited<ReturnType<typeof makeHarness>>): Promise<string> {
    expect((await h.sync())[0].status).toBe("synced");
    c1s.set(h, h.repo.headSha());
    await h.storeHead();
    h.repo.commitDirect("main", { "c.md": asset("u3", "three") }, "remote moves on");
    expect((await h.sync())[0].status).toBe("synced");
    h.removeFolder();
    return h.repo.headSha();
  }

  /** The pack is rolled back; the retry without the failure leaves the remote whole. */
  async function retriedClean(h: Awaited<ReturnType<typeof makeHarness>>, c2: string): Promise<void> {
    h.faults.failReads = [];
    h.faults.parkedExists = false;
    h.faults.baseSet = false;
    h.faults.afterBase = false;
    h.removeFolder(); // the rollback of the pack
    await h.placeOffline();
    const after = await h.sync();
    expect(after[0].pushedCount ?? 0).toBe(0);
    expect(h.repo.headSha()).toBe(c2);
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md", "c.md"]);
    expect(await h.adapter.read(`${MOUNT}/c.md`)).toBe(asset("u3", "three"));
  }

  it("OF15a @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the watermark read fails at the plan: decided by the read again, the remote stays whole", async () => {
    const h = await makeHarness();
    const c2 = await olderStored(h);
    h.bases.set(key, c1Of(h)); // the folder was mounted at C1 once
    h.faults.reads = 0;
    h.faults.failReads = [1, 2]; // both reads of the plan (the choice, the source)
    await h.placeOffline();
    const after = await h.sync();
    expect(after[0].pushedCount ?? 0).toBe(0);
    expect(h.repo.headSha()).toBe(c2);
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md", "c.md"]);
    expect(await h.adapter.read(`${MOUNT}/c.md`)).toBe(asset("u3", "three"));
  });

  it("OF15b @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the watermark read fails right before the replacement: the pack is refused, the remote stays whole", async () => {
    const h = await makeHarness();
    const c2 = await olderStored(h);
    h.faults.reads = 0;
    h.faults.failReads = [3]; // the plan reads twice (choice, source), the replacement third
    await expect(h.placeOffline()).rejects.toThrow(/could not be read again/);
    await retriedClean(h, c2);
  });

  it("OF15c @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the parked-copy probe fails: the pack is refused, the remote stays whole", async () => {
    const h = await makeHarness();
    const c2 = await olderStored(h);
    h.faults.parkedExists = true;
    await expect(h.placeOffline()).rejects.toThrow(/EIO exists/);
    await retriedClean(h, c2);
  });

  it("OF15d @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 no watermark, the mount base write fails: the pack is refused, the remote stays whole", async () => {
    const h = await makeHarness();
    const c2 = await olderStored(h);
    await h.dropWatermark();
    h.bases.set(key, c2);
    h.faults.baseSet = true;
    await expect(h.placeOffline()).rejects.toThrow(/EIO base/);
    await retriedClean(h, c2);
  });

  it("OF15e @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 the watermark file fails every read of the switch: refused at the plan, the remote stays whole", async () => {
    const h = await makeHarness();
    const c2 = await olderStored(h);
    h.bases.set(key, c1Of(h));
    h.faults.reads = 0;
    h.faults.failReads = Array.from({ length: 50 }, (_, i) => i + 1);
    await expect(h.placeOffline()).rejects.toThrow(/the watermark file of this vault cannot be read/);
    expect(await h.adapter.exists(`${MOUNT}/a.md`)).toBe(false); // refused before any write
    await retriedClean(h, c2);
  });

  it("OF15f @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 no record at the plan, the watermark file fails to read after the files: the pack is refused", async () => {
    const h = await makeHarness();
    const c2 = await olderStored(h);
    await h.dropWatermark();
    h.bases.set(key, c2);
    h.faults.reads = 0;
    // the plan reads three times (the choice, the source, the file check of an absent record), then every read fails
    h.faults.failReads = Array.from({ length: 47 }, (_, i) => i + 4);
    await expect(h.placeOffline()).rejects.toThrow(/the watermark file of this vault cannot be read/);
    await retriedClean(h, c2);
  });
});
