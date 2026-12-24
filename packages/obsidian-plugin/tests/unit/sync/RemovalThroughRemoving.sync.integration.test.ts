/**
 * RFC daa1988f Ч2 (req 9000c1d8) — an interrupted removal never makes a sync
 * delete on the remote.
 *
 * The plugin sync takes a repository by its descriptor and syncs whatever its
 * mount folder holds: a folder removed IN PLACE and stopped half way would be
 * read as files deleted by the user, and the next sync would delete them on
 * the remote. The removal therefore goes through `.exocortex/removing/`
 * (`RestAssetSpaceMount.unmount`): the mount path holds either the whole folder
 * or nothing.
 *
 *  - S1  the delete of the checked copy stops half way ⇒ the sync deletes
 *        nothing on the remote.
 *  - S2  a stop between the two renames ⇒ the sync deletes nothing; the copy
 *        moved back gives the folder intact, and the next sync changes nothing.
 *
 * Drives the REAL composition (`collectSyncRepoSpecs` → `buildSyncEngine` →
 * `SyncEngine`, the real `GitHubRestClient` over a mocked `requestUrl`) and the
 * REAL `RestAssetSpaceMount` over one in-memory vault.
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

import { requestUrl } from "obsidian";
import type { App } from "obsidian";
import { FakeGitHubRepo, sha1Hex } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { buildSyncEngine, collectSyncRepoSpecs } from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { PluginLocalDataStore } from "../../../src/infrastructure/adapters/PluginLocalDataStore";
import { RestAssetSpaceMount } from "../../../src/infrastructure/adapters/RestAssetSpaceMount";
import { InMemoryAdapter, assetSpaceFm, fakeRequestUrlRouter, makeApp } from "./syncTestHelpers";

const requestUrlMock = requestUrl as unknown as jest.Mock;

const OWNER = "test-owner";
const REPO = "test-repo";
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
const SOURCE = `https://github.com/${OWNER}/${REPO}`;
const PAT = `ghp_${"x".repeat(36)}`;

const asset = (uid: string, label: string): string =>
  `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\n---\n\nbody\n`;
const FILES = { "a.md": asset("u1", "one"), "b.md": asset("u2", "two") };

/** The in-memory vault plus folder moves and folder deletes (what a removal does). */
class FolderAdapter extends InMemoryAdapter {
  async rename(from: string, to: string): Promise<void> {
    if (!this.dirs.has(from)) return super.rename(from, to);
    if (await this.exists(to)) throw new Error(`EEXIST: ${to}`);
    for (const [k, v] of [...this.files]) {
      if (k.startsWith(`${from}/`)) {
        this.files.delete(k);
        this.files.set(to + k.slice(from.length), v);
      }
    }
    for (const d of [...this.dirs]) {
      if (d === from || d.startsWith(`${from}/`)) {
        this.dirs.delete(d);
        this.dirs.add(to + d.slice(from.length));
      }
    }
  }

  async rmdir(path: string, _recursive: boolean): Promise<void> {
    for (const k of [...this.files.keys()]) if (k.startsWith(`${path}/`)) this.files.delete(k);
    for (const d of [...this.dirs]) if (d === path || d.startsWith(`${path}/`)) this.dirs.delete(d);
  }
}

async function makeHarness() {
  const repo = new FakeGitHubRepo(FILES);
  requestUrlMock.mockImplementation(fakeRequestUrlRouter({ [`${OWNER}/${REPO}`]: repo }));
  const adapter = new FolderAdapter();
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
  const mount = new RestAssetSpaceMount({ app, client: {} as never });
  return { repo, adapter, sync, mount };
}

describe("RFC daa1988f Ч2 — an interrupted removal never makes a sync delete on the remote", () => {
  beforeEach(() => {
    requestUrlMock.mockReset();
  });

  it("S1 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the delete stops half way: the next sync deletes nothing on the remote", async () => {
    const h = await makeHarness();
    expect((await h.sync())[0].status).toBe("synced"); // watermark

    // The delete stops after one file (a crash, the app closed).
    const realRmdir = h.adapter.rmdir.bind(h.adapter);
    h.adapter.rmdir = async (path: string) => {
      const first = [...h.adapter.files.keys()].find((k) => k.startsWith(`${path}/`));
      if (first !== undefined) h.adapter.files.delete(first);
      throw new Error("EIO: interrupted (injected)");
    };
    const outcome = await h.mount.unmount(MOUNT).catch((e: Error) => e);
    h.adapter.rmdir = realRmdir;

    expect(await h.adapter.exists(MOUNT)).toBe(false);
    await h.sync();
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);
    expect(outcome).not.toBeInstanceOf(Error);
  });

  it("S2 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a stop between the renames: nothing deleted, the copy moved back is intact and syncs clean", async () => {
    const h = await makeHarness();
    expect((await h.sync())[0].status).toBe("synced"); // watermark

    // The second rename (pending → checked) fails: the copy stays pending.
    const realRename = h.adapter.rename.bind(h.adapter);
    h.adapter.rename = async (from: string, to: string) => {
      if (/\.checked-\d+-\d+$/.test(to)) throw new Error("EIO: interrupted (injected)");
      return realRename(from, to);
    };
    await expect(h.mount.unmount(MOUNT)).rejects.toThrow(/interrupted/);
    h.adapter.rename = realRename;

    expect(await h.adapter.exists(MOUNT)).toBe(false);
    await h.sync();
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);

    const [copy] = await h.mount.listRemovalCopies();
    expect(copy.state).toBe("pending");
    await h.mount.restoreRemoval(MOUNT, copy.path);
    expect(await h.adapter.read(`${MOUNT}/a.md`)).toBe(FILES["a.md"]);
    expect(await h.adapter.read(`${MOUNT}/b.md`)).toBe(FILES["b.md"]);

    const after = await h.sync();
    expect(after[0].status).toBe("synced");
    expect(after[0].pushedCount ?? 0).toBe(0);
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);
    expect(await h.mount.listRemovalCopies()).toEqual([]);
  });
});
