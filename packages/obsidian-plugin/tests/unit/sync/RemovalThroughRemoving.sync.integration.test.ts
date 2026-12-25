/**
 * @jest-environment node
 *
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
import { tarball } from "../helpers/restApplyHarness";

const requestUrlMock = requestUrl as unknown as jest.Mock;

const OWNER = "test-owner";
const REPO = "test-repo";
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
/** The download marker of the plugin for the test repository. */
const MARKER = ".exocortex/plugin-mounts/test-owner/test-repo.json";
const SOURCE = `https://github.com/${OWNER}/${REPO}`;
const PAT = `ghp_${"x".repeat(36)}`;

const asset = (uid: string, label: string): string =>
  `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\n---\n\nbody\n`;
const FILES = { "a.md": asset("u1", "one"), "b.md": asset("u2", "two") };

/** The in-memory vault plus folder moves and folder deletes (what a removal does). */
class FolderAdapter extends InMemoryAdapter {
  override async rename(from: string, to: string): Promise<void> {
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
  let served: Record<string, string> = FILES;
  const client = {
    ensureRateLimit: async () => undefined,
    fetchTarballBuffer: async () => tarball(REPO, served),
  };
  const bases = new Map<string, string>();
  const mount = new RestAssetSpaceMount({
    app,
    client: client as never,
    mountBaseStore: { get: async (k: string) => bases.get(k) ?? null, set: async (k: string, v: string) => void bases.set(k, v) },
  } as never);
  const serve = (files: Record<string, string>): void => {
    served = files;
  };
  return { repo, adapter, sync, mount, serve, bases };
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

  it("S3 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder that reappears while a pending copy exists is not synced (review r1 MEDIUM-4, E3)", async () => {
    const h = await makeHarness();
    expect((await h.sync())[0].status).toBe("synced"); // watermark
    const realRename = h.adapter.rename.bind(h.adapter);
    h.adapter.rename = async (from: string, to: string) => {
      if (/\.checked-\d+-\d+$/.test(to)) throw new Error("EIO: interrupted (injected)");
      return realRename(from, to);
    };
    await expect(h.mount.unmount(MOUNT)).rejects.toThrow(/interrupted/);
    h.adapter.rename = realRename;
    // A new folder appears on the mount path (another device, a hand copy).
    h.adapter.mkdirAll(MOUNT);
    h.adapter.seedFile(`${MOUNT}/new.md`, asset("u9", "new"));

    const results = await h.sync();

    expect(results[0].status).not.toBe("synced");
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);
  });

  it("S4 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a download that fails half way after a sync keeps its marker: no sync reads it, and after the sweep the next sync deletes nothing (review r1 HIGH-1, r2)", async () => {
    const h = await makeHarness();
    expect((await h.sync())[0].status).toBe("synced"); // watermark
    expect((await h.mount.unmount(MOUNT)).leftCopy).toBeNull();
    // The switch downloads it again; the second write fails.
    let writes = 0;
    const realWrite = h.adapter.writeBinary.bind(h.adapter);
    h.adapter.writeBinary = async (p: string, d: ArrayBuffer) => {
      if (++writes === 2) throw new Error("ENOSPC (injected)");
      return realWrite(p, d);
    };
    await expect(
      h.mount.mount(SOURCE, MOUNT, "main", undefined, { intoFreePathOnly: true, runId: "r1" }),
    ).rejects.toThrow(/ENOSPC/);
    h.adapter.writeBinary = realWrite;

    // One whole file on the mount path, under the marker.
    expect(await h.adapter.exists(MARKER)).toBe(true);
    const vetoed = await h.sync();
    expect(vetoed[0].status).toBe("skipped-not-materialized");
    expect(vetoed[0].skipNotice).toContain("by a profile switch has not finished");
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);

    const notes = await h.mount.settleInterruptedDownloads();
    expect(notes.join("\n")).toContain(`a download of ${OWNER}/${REPO} stopped before it finished; its folder was moved to .exocortex/kept/${OWNER}/${REPO}-`);
    expect(await h.adapter.exists(MOUNT)).toBe(false);
    expect(await h.adapter.exists(".exocortex/plugin-mounts")).toBe(false);
    await h.sync();
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);
  });

  it("S5 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an edit made in a half-downloaded folder is never synced and never lost: the sweep keeps the folder whole", async () => {
    const h = await makeHarness();
    expect((await h.sync())[0].status).toBe("synced"); // watermark
    // A run died after its marker and part of its files; the folder was edited meanwhile.
    h.adapter.mkdirAll(".exocortex/plugin-mounts/test-owner");
    h.adapter.seedFile(MARKER, JSON.stringify({ version: 1, runId: "dead", target: MOUNT, startedAt: "2026-12-25T00:00:00.000Z" }));
    h.adapter.seedFile(`${MOUNT}/a.md`, asset("u1", "one-edited"));

    const vetoed = await h.sync();
    expect(vetoed[0].status).not.toBe("synced");
    expect(h.repo.headFiles().get("a.md")).not.toContain("one-edited");

    const notes = await h.mount.settleInterruptedDownloads();
    const kept = notes.join("\n").match(/moved to (\.exocortex\/kept\/\S+) and/)?.[1];
    expect(kept).toBeDefined();
    expect(await h.adapter.read(`${kept}/a.md`)).toContain("one-edited");
    expect(await h.adapter.exists(MARKER)).toBe(false);
    await h.sync();
    expect([...h.repo.headFiles().keys()].sort()).toEqual(["a.md", "b.md"]);
    expect(h.repo.headFiles().get("a.md")).not.toContain("one-edited");
  });

  it("S6 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an unreadable, empty or cut marker counts as unfinished and never locks the repository for good (review r2 B3)", async () => {
    for (const text of ["", '{"version":1,"ru', "not json"]) {
      const h = await makeHarness();
      h.adapter.mkdirAll(".exocortex/plugin-mounts/test-owner");
      h.adapter.seedFile(MARKER, text);

      const notes = await h.mount.settleInterruptedDownloads();

      expect(notes.join("\n")).toContain(`a download of ${OWNER}/${REPO} stopped before it finished`);
      expect(await h.adapter.exists(MARKER)).toBe(false);
      expect(await h.adapter.exists(MOUNT)).toBe(false);
    }
  });

  it("S7 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a copy is never moved back over a folder on its mount path", async () => {
    const h = await makeHarness();
    const realRename = h.adapter.rename.bind(h.adapter);
    h.adapter.rename = async (from: string, to: string) => {
      if (/\.checked-\d+-\d+$/.test(to)) throw new Error("EIO: interrupted (injected)");
      return realRename(from, to);
    };
    await expect(h.mount.unmount(MOUNT)).rejects.toThrow(/interrupted/);
    h.adapter.rename = realRename;
    h.adapter.mkdirAll(MOUNT);
    h.adapter.seedFile(`${MOUNT}/new.md`, "new");
    const [copy] = await h.mount.listRemovalCopies();

    await expect(h.mount.restoreRemoval(MOUNT, copy.path)).rejects.toThrow(/a new folder appeared at/);

    expect(await h.adapter.read(`${MOUNT}/new.md`)).toBe("new");
    expect(await h.adapter.read(`${copy.path}/a.md`)).toBe(FILES["a.md"]);
  });

  it("S8 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a late run removes only its own marker, never a newer run's (review r2, decision 5)", async () => {
    const h = await makeHarness();
    h.adapter.mkdirAll(".exocortex/plugin-mounts/test-owner");
    h.adapter.seedFile(MARKER, JSON.stringify({ version: 1, runId: "newer", target: MOUNT, startedAt: "2026-12-25T00:00:00.000Z" }));

    await h.mount.dropMountMarker(MOUNT, "older");
    expect(await h.adapter.exists(MARKER)).toBe(true);

    await h.mount.dropMountMarker(MOUNT, "newer");
    expect(await h.adapter.exists(MARKER)).toBe(false);
    expect(await h.adapter.exists(".exocortex/plugin-mounts")).toBe(false);
  });
});
