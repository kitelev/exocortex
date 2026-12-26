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
  const mount = new RestAssetSpaceMount({
    app,
    client: { ensureRateLimit: async () => undefined, fetchTarballBuffer: async () => { throw new Error("no download offline"); } } as never,
    mountBaseStore: { get: async (k: string) => bases.get(k) ?? null, set: async (k: string, v: string) => void bases.set(k, v) },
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
  return { repo, adapter, sync, watermarks, storeHead, placeOffline, removeFolder };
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
});
