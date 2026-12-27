/**
 * Mounting an asset space through the device store, a staging folder and the
 * vault lock, recording the watermark last (RFC daa1988f Ф1, req 5822b8f4).
 *
 * Driven through the real `assetspace add` command and the real pipeline over
 * temp vaults and a temp store root; the network is a fake `fetch` that
 * counts requests by kind (branch head, commit, archive, blob).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { createTar } from "nanotar";

import {
  FileWatermarkStore,
  RepositoryAudienceError,
  RepositoryAudiencesUnreadableError,
  StoreRegistry,
  detectChanges,
  mountMarkerPath,
  mountStagingPath,
  type WatermarkRecord,
  watermarkForMountedTree,
} from "@kitelev/exocortex-core";

import { runAssetSpaceAdd } from "../../src/commands/assetspace-add.js";
import { runBootstrap } from "../../src/commands/bootstrap.js";
import {
  nodeMaterializationCheck,
  nodeWatermarkFileIO,
} from "../../src/commands/exosync-sync.js";
import {
  nodeStoreFs,
  nodeStoreSha1,
  storeContext,
} from "../../src/services/store/cliStore.js";
import { mountPipelineContext } from "../../src/services/store/mountContext.js";
import {
  mountThroughStaging,
  recoverInterruptedMounts,
} from "../../src/services/store/mountPipeline.js";
import { replenishStoreAfterSync } from "../../src/services/store/replenish.js";
import {
  acquireSharedVaultLock,
  acquireVaultLock,
  VaultLockBusyError,
  VAULT_LOCK_REL,
  VAULT_SHARED_LOCK_REL,
} from "../../src/services/store/vaultLock.js";

const REQ = "5822b8f4-9779-4f28-a6d9-5f2783ea0be4";
const OWNER = "acme";
const REPO = "exoas-notes";
const URL = `https://github.com/${OWNER}/${REPO}`;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const TREE = "fedcba9876543210fedcba9876543210fedcba98";
const W_SHA = "1111111111111111111111111111111111111111";
const REPO_KEY = `${OWNER}/${REPO}#main`;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const blob = (text: string): string =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest("hex");

const FILES: Record<string, string> = {
  "notes/a.md": "---\nexo__Asset_uid: aaaa\n---\n# a\n",
  "notes/b.md": "# b\n",
  ".github/workflows/ci.yml": "on: push\n",
};

function tarball(files: Record<string, string>): Uint8Array {
  const wrapper = `${OWNER}-${REPO}-${HEAD.slice(0, 7)}`;
  return gzipSync(
    Buffer.from(
      createTar(
        Object.entries(files).map(([p, c]) => ({
          name: `${wrapper}/${p}`,
          data: enc(c),
        })),
      ),
    ),
  );
}

interface Calls {
  head: number;
  commit: number;
  archive: number;
  blob: number;
}
const zero = (): Calls => ({ head: 0, commit: 0, archive: 0, blob: 0 });

function deniedFetch(calls: Calls): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/git/refs/heads/")) calls.head++;
    else if (url.includes("/git/commits/")) calls.commit++;
    else if (url.includes("/tarball/")) calls.archive++;
    else if (url.includes("/git/blobs/")) calls.blob++;
    return {
      ok: false,
      status: 404,
      statusText: "Not Found",
      headers: { get: () => null },
      text: async () => JSON.stringify({ message: "Not Found" }),
    } as unknown as Response;
  }) as typeof fetch;
}

function fakeFetch(
  calls: Calls,
  files: Record<string, string> = FILES,
): typeof fetch {
  const tgz = tarball(files);
  const json = (body: unknown) =>
    ({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    }) as unknown as Response;
  return (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/git/refs/heads/")) {
      calls.head++;
      return json({ object: { sha: HEAD } });
    }
    if (url.includes("/git/commits/")) {
      calls.commit++;
      return json({ sha: HEAD, parents: [], tree: { sha: TREE } });
    }
    if (url.includes("/tarball/")) {
      calls.archive++;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => null },
        arrayBuffer: async () =>
          tgz.buffer.slice(tgz.byteOffset, tgz.byteOffset + tgz.byteLength),
      } as unknown as Response;
    }
    if (url.includes("/git/blobs/")) calls.blob++;
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
}

let tmp: string;
let storeRoot: string;
const quiet = { stdout: () => undefined, stderr: () => undefined };
const env = (): NodeJS.ProcessEnv =>
  ({ EXOCORTEX_STORE_ROOT: storeRoot }) as NodeJS.ProcessEnv;

function newVault(name: string): string {
  const v = path.join(tmp, name);
  fs.mkdirSync(path.join(v, ".obsidian", "plugins", "exocortex"), {
    recursive: true,
  });
  return v;
}
function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else
        out[path.relative(root, p).split(path.sep).join("/")] = fs.readFileSync(
          p,
          "utf8",
        );
    }
  };
  walk(root);
  return out;
}
const watermarkStore = (vault: string): FileWatermarkStore =>
  new FileWatermarkStore(
    nodeWatermarkFileIO(
      path.join(
        vault,
        ".obsidian",
        "plugins",
        "exocortex",
        "exosync-watermarks.local.json",
      ),
    ),
  );
const target = (vault: string): string =>
  path.join(vault, "assetspaces", OWNER, REPO);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exo-store-mount-"));
  storeRoot = path.join(tmp, "store");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe(`mount through the store (req ${REQ})`, () => {
  it(`B1 @req:${REQ} a second vault of the same audience mounts with no archive and no blob request`, async () => {
    const v1 = newVault("v1");
    const v2 = newVault("v2");
    const reg = new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid });
    await reg.bind(fs.realpathSync(v1), "personal");
    await reg.bind(fs.realpathSync(v2), "personal");
    const c1 = zero();
    await runAssetSpaceAdd(
      { vault: v1, url: URL },
      { env: env(), fetchImpl: fakeFetch(c1), ...quiet },
    );
    expect(c1.archive).toBe(1);
    const c2 = zero();
    await runAssetSpaceAdd(
      { vault: v2, url: URL },
      { env: env(), fetchImpl: fakeFetch(c2), ...quiet },
    );
    expect(c2.archive).toBe(0);
    expect(c2.blob).toBe(0);
    expect(readTree(target(v2))).toEqual(FILES);
  });

  it(`B2 @req:${REQ} a store miss downloads once, stores the revision and mounts it from the store`, async () => {
    const v1 = newVault("v1");
    await new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid }).bind(
      fs.realpathSync(v1),
      "personal",
    );
    const c = zero();
    await runAssetSpaceAdd(
      { vault: v1, url: URL },
      { env: env(), fetchImpl: fakeFetch(c), ...quiet },
    );
    expect(c).toEqual({ head: 1, commit: 1, archive: 1, blob: 0 });
    const store = storeContext(storeRoot).open("personal");
    const manifest = await store.readManifest({
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      sha: HEAD,
    });
    expect(manifest?.treeId).toBe(TREE);
    expect(readTree(target(v1))).toEqual(FILES);
    // the mount base records the FULL commit sha
    const mountbase = JSON.parse(
      fs.readFileSync(
        path.join(
          v1,
          ".obsidian",
          "plugins",
          "exocortex",
          "exosync-mountbase.local.json",
        ),
        "utf8",
      ),
    );
    expect(mountbase.repos[REPO_KEY]).toBe(HEAD);
    // nothing of the pipeline stays behind: no marker, no staging, no lock
    expect(fs.existsSync(path.join(v1, mountMarkerPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(v1, mountStagingPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(v1, VAULT_LOCK_REL))).toBe(false);
  });

  it(`B3 @req:${REQ} a mount that stops while placing files leaves no folder and an untouched watermark`, async () => {
    const v = newVault("v");
    const wm = watermarkStore(v);
    const before: WatermarkRecord = {
      lastSyncedSha: W_SHA,
      rootTreeSha: "t",
      files: [{ path: "notes/old.md", blobSha: "x" }],
    };
    await wm.set(REPO_KEY, before);
    const ctx = await mountPipelineContext(v, { env: env() });
    // a remote whose archive is cut off half-way
    const remote = {
      caps: {
        realTreeId: true,
        treeEntrySize: true,
        emptyTreeRejected: true,
        etag: true,
        branchCompareAndSwap: true,
      },
      headSha: async () => HEAD,
      commit: async () => ({ sha: HEAD, parents: [], treeId: TREE }),
      archive: async () => {
        throw new Error("connection reset while downloading the archive");
      },
    } as never;
    await expect(
      mountThroughStaging(ctx, {
        remote,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        ref: "main",
        targetDir: target(v),
        maxBytes: 1e8,
      }),
    ).rejects.toThrow(/connection reset/);
    expect(fs.existsSync(target(v))).toBe(false);
    expect(await wm.get(REPO_KEY)).toEqual(before);
    expect(fs.existsSync(path.join(v, mountMarkerPath(OWNER, REPO)))).toBe(
      false,
    );
    // A process KILLED mid-staging leaves marker + partial staging: the gate
    // skips the repository (no deletion inferred) and the next locked run
    // rolls it back — the folder stays absent, the watermark untouched.
    fs.mkdirSync(path.join(v, mountStagingPath(OWNER, REPO), "notes"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(v, mountStagingPath(OWNER, REPO), "notes/a.md"),
      "partial",
    );
    fs.writeFileSync(
      path.join(v, mountMarkerPath(OWNER, REPO)),
      JSON.stringify({
        version: 1,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        sha: HEAD,
        treeId: TREE,
        target: `assetspaces/${OWNER}/${REPO}`,
        repoKey: REPO_KEY,
        startedAt: "x",
        pid: 1,
      }),
    );
    const gate = await nodeMaterializationCheck(v).check({
      owner: OWNER,
      repo: REPO,
      branch: "main",
      repoKey: REPO_KEY,
      localPath: `assetspaces/${OWNER}/${REPO}`,
    });
    expect(gate.fullyMaterialized).toBe(false);
    expect(gate.reason).toMatch(/in progress or was interrupted/);
    const rec = await recoverInterruptedMounts(ctx);
    expect(rec).toEqual([
      { marker: `${OWNER}/${REPO}`, action: "rolled-back" },
    ]);
    expect(fs.existsSync(target(v))).toBe(false);
    expect(fs.existsSync(path.join(v, mountStagingPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(await wm.get(REPO_KEY)).toEqual(before);
  });

  it(`B3b @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a mount that fails while staging rolls the staging and the marker back`, async () => {
    const v = newVault("v");
    const wm = watermarkStore(v);
    const before: WatermarkRecord = {
      lastSyncedSha: W_SHA,
      rootTreeSha: "t",
      files: [],
    };
    await wm.set(REPO_KEY, before);
    const ctx = await mountPipelineContext(v, { env: env() });
    const remote = {
      caps: {
        realTreeId: true,
        treeEntrySize: true,
        emptyTreeRejected: true,
        etag: true,
        branchCompareAndSwap: true,
      },
      headSha: async () => HEAD,
      commit: async () => ({ sha: HEAD, parents: [], treeId: TREE }),
      archive: async () => ({
        commitSha: HEAD,
        files: [
          { relPath: "notes/a.md", content: enc("# a\n") },
          { relPath: "../escape.md", content: enc("x") },
        ],
      }),
    } as never;
    await expect(
      mountThroughStaging(ctx, {
        remote,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        ref: "main",
        targetDir: target(v),
        maxBytes: 1e8,
      }),
    ).rejects.toThrow(/zip-slip/);
    expect(fs.existsSync(target(v))).toBe(false);
    expect(fs.existsSync(path.join(v, mountStagingPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(v, mountMarkerPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(v, "assetspaces", OWNER, "escape.md"))).toBe(
      false,
    );
    expect(await wm.get(REPO_KEY)).toEqual(before);
  });

  it(`B4 @req:${REQ} the mounted revision replaces a stale watermark; no local change against it`, async () => {
    const v = newVault("v");
    const wm = watermarkStore(v);
    await wm.set(REPO_KEY, {
      lastSyncedSha: W_SHA,
      rootTreeSha: "old-tree",
      files: [
        { path: "notes/a.md", blobSha: blob("old a") },
        { path: "notes/gone.md", blobSha: blob("gone") },
      ],
      pinnedPaths: ["notes/a.md"],
    });
    await runAssetSpaceAdd(
      { vault: v, url: URL },
      { env: env(), fetchImpl: fakeFetch(zero()), ...quiet },
    );
    const after = await wm.get(REPO_KEY);
    expect(after).toEqual({
      lastSyncedSha: HEAD,
      rootTreeSha: TREE,
      files: [
        { path: "notes/a.md", blobSha: blob(FILES["notes/a.md"]), uid: "aaaa" },
        { path: "notes/b.md", blobSha: blob(FILES["notes/b.md"]) },
      ],
    });
    // The engine's own local-change detection against the replaced base (the
    // remote at X reports the tree id the watermark recorded).
    const localFiles = new Map(
      Object.entries(readTree(target(v))).filter(([p]) => p.endsWith(".md")),
    );
    const changes = await detectChanges({
      localFiles,
      watermark: after,
      actualBaseTreeSha: TREE,
      sha1: nodeStoreSha1,
    });
    expect(changes.kind).toBe("changes");
    if (changes.kind === "changes") {
      expect({
        added: changes.added,
        modified: changes.modified,
        deleted: changes.deleted,
      }).toEqual({
        added: [],
        modified: [],
        deleted: [],
      });
    }
  });

  it(`B5 @req:${REQ} a held vault lock makes a mount wait and then refuse naming the holder; a dead holder is taken over`, async () => {
    const v = newVault("v");
    const release = await acquireVaultLock(v, "exosync sync", {
      pid: 4242424,
      isAlive: () => true,
    });
    const ctx = {
      ...(await mountPipelineContext(v, { env: env() })),
      lock: { waitMs: 300, pollMs: 50, isAlive: () => true },
    };
    const remote = {
      headSha: async () => HEAD,
      commit: async () => ({ sha: HEAD, parents: [], treeId: TREE }),
      archive: async () => ({ commitSha: HEAD, files: [] }),
    } as never;
    const req = {
      remote,
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      ref: "main",
      targetDir: target(v),
      maxBytes: 1e8,
    };
    await expect(mountThroughStaging(ctx, req)).rejects.toThrow(
      /locked by pid 4242424 \(exosync sync/,
    );
    await expect(mountThroughStaging(ctx, req)).rejects.toBeInstanceOf(
      VaultLockBusyError,
    );
    // the holder dies: the next mount takes the lock over
    const ctxDead = {
      ...ctx,
      lock: {
        waitMs: 300,
        pollMs: 50,
        isAlive: (pid: number) => pid !== 4242424,
      },
    };
    await mountThroughStaging(ctxDead, req);
    expect(fs.existsSync(path.join(v, VAULT_LOCK_REL))).toBe(false);
    await release();
  });

  it(`B10 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a running sync (a shared holder) makes a mount wait and refuse naming it; a gone one is cleared`, async () => {
    const v = newVault("v");
    const releaseSync = await acquireSharedVaultLock(v, "exosync pull", {
      pid: 4343434,
      isAlive: () => true,
    });
    const remote = {
      headSha: async () => HEAD,
      commit: async () => ({ sha: HEAD, parents: [], treeId: TREE }),
      archive: async () => ({
        commitSha: HEAD,
        files: [{ relPath: "notes/b.md", content: enc(FILES["notes/b.md"]) }],
      }),
    } as never;
    const req = {
      remote,
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      ref: "main",
      targetDir: target(v),
      maxBytes: 1e8,
    };
    const base = await mountPipelineContext(v, { env: env() });
    await expect(
      mountThroughStaging(
        { ...base, lock: { waitMs: 300, pollMs: 50, isAlive: () => true } },
        req,
      ),
    ).rejects.toThrow(/locked by pid 4343434 \(exosync pull/);
    // the refused mount left neither its lock file nor any of its files
    expect(fs.existsSync(path.join(v, VAULT_LOCK_REL))).toBe(false);
    expect(fs.existsSync(target(v))).toBe(false);
    // the sync process dies without releasing: its entry is cleared, the mount runs
    await mountThroughStaging(
      {
        ...base,
        lock: {
          waitMs: 300,
          pollMs: 50,
          isAlive: (pid: number) => pid !== 4343434,
        },
      },
      req,
    );
    expect(fs.readdirSync(path.join(v, VAULT_SHARED_LOCK_REL))).toEqual([]);
    expect(readTree(target(v))).toEqual({ "notes/b.md": FILES["notes/b.md"] });
    await releaseSync();
  });

  it(`B11 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 sync runs share the lock with each other; a mount holding it makes them wait`, async () => {
    const v = newVault("v");
    const a = await acquireSharedVaultLock(v, "exosync push --repo a", {
      pid: 5151515,
      isAlive: () => true,
    });
    const b = await acquireSharedVaultLock(v, "exosync push --repo b", {
      pid: 5252525,
      isAlive: () => true,
      waitMs: 0,
    });
    await a();
    await b();
    const mount = await acquireVaultLock(v, "mount acme/x", {
      pid: 5353535,
      isAlive: () => true,
    });
    await expect(
      acquireSharedVaultLock(v, "exosync pull", {
        pid: 5454545,
        isAlive: () => true,
        waitMs: 200,
        pollMs: 50,
      }),
    ).rejects.toThrow(/locked by pid 5353535 \(mount acme\/x/);
    await mount();
    const c = await acquireSharedVaultLock(v, "exosync pull", {
      pid: 5454545,
      isAlive: () => true,
      waitMs: 0,
    });
    await c();
    // a mount that died holding the lock: the next sync run takes it over
    await acquireVaultLock(v, "mount acme/y", {
      pid: 5555555,
      isAlive: () => true,
    });
    const d = await acquireSharedVaultLock(v, "exosync pull", {
      pid: 5454545,
      isAlive: (pid: number) => pid !== 5555555,
      waitMs: 0,
    });
    expect(fs.existsSync(path.join(v, VAULT_LOCK_REL))).toBe(false);
    await d();
  });

  it(`B12 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a mount into another folder keeps the watermark of the repository's own folder`, async () => {
    const v = newVault("v");
    const wm = watermarkStore(v);
    const own: WatermarkRecord = {
      lastSyncedSha: W_SHA,
      rootTreeSha: "t",
      files: [{ path: "notes/a.md", blobSha: "x" }],
    };
    await wm.set(REPO_KEY, own);
    fs.mkdirSync(path.join(target(v), "notes"), { recursive: true });
    fs.writeFileSync(path.join(target(v), "notes/a.md"), "local, unpushed\n");
    const other = path.join(v, "assetspaces", "elsewhere", "copy");
    const lines: string[] = [];
    const ctx = await mountPipelineContext(v, {
      env: env(),
      log: (l) => lines.push(l),
    });
    const remote = {
      headSha: async () => HEAD,
      commit: async () => ({ sha: HEAD, parents: [], treeId: TREE }),
      archive: async () => ({
        commitSha: HEAD,
        files: [{ relPath: "notes/b.md", content: enc(FILES["notes/b.md"]) }],
      }),
    } as never;
    await mountThroughStaging(ctx, {
      remote,
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      ref: "main",
      targetDir: other,
      maxBytes: 1e8,
    });
    expect(await wm.get(REPO_KEY)).toEqual(own);
    expect(lines.join("\n")).toMatch(
      /watermark of acme\/exoas-notes#main kept: mounted into assetspaces\/elsewhere\/copy/,
    );
    expect(readTree(other)).toEqual({ "notes/b.md": FILES["notes/b.md"] });
    // the own folder parked (its copy holds its edits): a mount into the own
    // folder keeps the watermark too
    fs.renameSync(target(v), path.join(v, ".exocortex-parked-tmp"));
    fs.mkdirSync(path.join(v, ".exocortex", "parked", OWNER), {
      recursive: true,
    });
    fs.renameSync(
      path.join(v, ".exocortex-parked-tmp"),
      path.join(v, ".exocortex", "parked", OWNER, REPO),
    );
    await mountThroughStaging(ctx, {
      remote,
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      ref: "main",
      targetDir: target(v),
      maxBytes: 1e8,
    });
    expect(await wm.get(REPO_KEY)).toEqual(own);
    expect(lines.join("\n")).toMatch(
      /kept: a parked copy of the repository holds its own base/,
    );
  });

  it(`B13 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a revision stored from a vault folder (synced files only) is mounted from the archive`, async () => {
    const v1 = newVault("v1");
    const v2 = newVault("v2");
    const reg = new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid });
    await reg.bind(fs.realpathSync(v1), "personal");
    await reg.bind(fs.realpathSync(v2), "personal");
    // v1's folder after a pull: the synced set only, stored incomplete
    fs.mkdirSync(path.join(target(v1), "notes"), { recursive: true });
    fs.writeFileSync(path.join(target(v1), "notes/a.md"), FILES["notes/a.md"]);
    fs.writeFileSync(path.join(target(v1), "notes/b.md"), FILES["notes/b.md"]);
    const wm1 = watermarkStore(v1);
    await wm1.set(REPO_KEY, {
      lastSyncedSha: HEAD,
      rootTreeSha: TREE,
      files: [
        { path: "notes/a.md", blobSha: blob(FILES["notes/a.md"]), uid: "aaaa" },
        { path: "notes/b.md", blobSha: blob(FILES["notes/b.md"]) },
      ],
    });
    const store = storeContext(storeRoot).open("personal");
    const spec = {
      owner: OWNER,
      repo: REPO,
      branch: "main",
      repoKey: REPO_KEY,
      localPath: `assetspaces/${OWNER}/${REPO}`,
    };
    const rep = await replenishStoreAfterSync({
      vaultPath: v1,
      store,
      specs: [spec],
      results: [{ repoKey: REPO_KEY, status: "synced" }] as never,
      watermarkStore: wm1,
    });
    expect(rep.stored).toEqual([`github.com/${OWNER}/${REPO}@${HEAD}`]);
    // v2 mounts: the stored revision lacks the non-synced file, so the archive is used
    const c = zero();
    await runAssetSpaceAdd(
      { vault: v2, url: URL },
      { env: env(), fetchImpl: fakeFetch(c), ...quiet },
    );
    expect(c.archive).toBe(1);
    expect(readTree(target(v2))).toEqual(FILES);
  });

  it(`B14 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a lock file nobody can read is waited for while fresh and taken over when stale`, async () => {
    const v = newVault("v");
    const lock = path.join(v, VAULT_LOCK_REL);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
    await expect(
      acquireVaultLock(v, "mount acme/x", {
        pid: 6161616,
        isAlive: () => true,
        waitMs: 150,
        pollMs: 50,
      }),
    ).rejects.toBeInstanceOf(VaultLockBusyError);
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    const release = await acquireVaultLock(v, "mount acme/x", {
      pid: 6161616,
      isAlive: () => true,
      waitMs: 150,
      pollMs: 50,
    });
    expect(JSON.parse(fs.readFileSync(lock, "utf8")).pid).toBe(6161616);
    await release();
    expect(fs.existsSync(lock)).toBe(false);
  });

  it(`B15 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a marker whose recovery fails stays (the repository stays skipped) and the others are still recovered`, async () => {
    const v = newVault("v");
    const wm = watermarkStore(v);
    await wm.set(REPO_KEY, {
      lastSyncedSha: W_SHA,
      rootTreeSha: "t",
      files: [],
    });
    const mk = (owner: string, repo: string, extra: object = {}): void => {
      const m = path.join(v, mountMarkerPath(owner, repo));
      fs.mkdirSync(path.dirname(m), { recursive: true });
      fs.writeFileSync(
        m,
        JSON.stringify({
          version: 1,
          host: "github.com",
          owner,
          repo,
          sha: HEAD,
          treeId: TREE,
          target: `assetspaces/${owner}/${repo}`,
          repoKey: `${owner}/${repo}#main`,
          startedAt: "x",
          pid: 1,
          ...extra,
        }),
      );
    };
    // folder in place, but the watermark store cannot be written
    fs.mkdirSync(path.join(target(v), "notes"), { recursive: true });
    fs.writeFileSync(path.join(target(v), "notes/b.md"), FILES["notes/b.md"]);
    mk(OWNER, REPO, {
      watermark: { lastSyncedSha: HEAD, rootTreeSha: TREE, files: [] },
    });
    mk(OWNER, "other");
    const ctx = await mountPipelineContext(v, { env: env() });
    const failing = {
      ...ctx,
      watermarkStore: {
        ...ctx.watermarkStore,
        set: async () => {
          throw new Error("disk full");
        },
      },
    } as typeof ctx;
    const rec = await recoverInterruptedMounts(failing);
    expect(rec).toEqual(
      expect.arrayContaining([
        { marker: `${OWNER}/${REPO}`, action: "failed" },
        { marker: `${OWNER}/other`, action: "rolled-back" },
      ]),
    );
    expect(fs.existsSync(path.join(v, mountMarkerPath(OWNER, REPO)))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(v, mountMarkerPath(OWNER, "other")))).toBe(
      false,
    );
  });

  it(`B6 @req:${REQ} an interrupted mount whose folder was renamed into place is completed under the lock`, async () => {
    const v = newVault("v");
    const wm = watermarkStore(v);
    await wm.set(REPO_KEY, {
      lastSyncedSha: W_SHA,
      rootTreeSha: "t",
      files: [],
    });
    fs.mkdirSync(path.join(target(v), "notes"), { recursive: true });
    // edited in the app after the rename, before any recovery ran
    fs.writeFileSync(
      path.join(target(v), "notes/b.md"),
      "edited after the mount\n",
    );
    fs.mkdirSync(path.dirname(path.join(v, mountMarkerPath(OWNER, REPO))), {
      recursive: true,
    });
    const planned = {
      lastSyncedSha: HEAD,
      rootTreeSha: TREE,
      files: [{ path: "notes/b.md", blobSha: blob(FILES["notes/b.md"]) }],
    };
    fs.writeFileSync(
      path.join(v, mountMarkerPath(OWNER, REPO)),
      JSON.stringify({
        version: 1,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        sha: HEAD,
        treeId: TREE,
        target: `assetspaces/${OWNER}/${REPO}`,
        repoKey: REPO_KEY,
        startedAt: "x",
        pid: 1,
        watermark: planned,
      }),
    );
    const rec = await recoverInterruptedMounts(
      await mountPipelineContext(v, { env: env() }),
    );
    expect(rec).toEqual([{ marker: `${OWNER}/${REPO}`, action: "completed" }]);
    // the base is the staged tree the marker carries, not the edited folder
    expect(await wm.get(REPO_KEY)).toEqual(planned);
    expect(fs.existsSync(path.join(v, mountMarkerPath(OWNER, REPO)))).toBe(
      false,
    );
  });

  it("B21 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the CLI mount recovery leaves the Obsidian plugin's download marker and its folder alone (RFC daa1988f Ч2, review r2 of the plugin PR-2)", async () => {
    const v = newVault("v");
    const half = path.join(v, "assetspaces", OWNER, REPO, "half.md");
    const pluginMarker = path.join(v, ".exocortex", "plugin-mounts", OWNER, `${REPO}.json`);
    fs.mkdirSync(path.dirname(half), { recursive: true });
    fs.writeFileSync(half, "half\n");
    fs.mkdirSync(path.dirname(pluginMarker), { recursive: true });
    fs.writeFileSync(pluginMarker, JSON.stringify({ version: 1, runId: "1-2", target: `assetspaces/${OWNER}/${REPO}` }));

    const rec = await recoverInterruptedMounts(await mountPipelineContext(v, { env: env() }));

    expect(rec).toEqual([]);
    expect(fs.readFileSync(half, "utf-8")).toBe("half\n");
    expect(fs.existsSync(pluginMarker)).toBe(true);
  });

  it(`B7 @req:${REQ} mounted files are writable, independent of the store, and not links into it`, async () => {
    const v = newVault("v");
    await new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid }).bind(
      fs.realpathSync(v),
      "personal",
    );
    await runAssetSpaceAdd(
      { vault: v, url: URL },
      { env: env(), fetchImpl: fakeFetch(zero()), ...quiet },
    );
    const f = path.join(target(v), "notes/b.md");
    expect(fs.lstatSync(f).isSymbolicLink()).toBe(false);
    expect(fs.statSync(f).mode & 0o200).toBe(0o200);
    fs.appendFileSync(f, "edited\n");
    const stored = path.join(
      storeRoot,
      "personal",
      "revs",
      "github.com",
      OWNER,
      REPO,
      HEAD,
      "notes/b.md",
    );
    expect(fs.readFileSync(stored, "utf8")).toBe(FILES["notes/b.md"]);
    const links: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isSymbolicLink()) links.push(path.join(d, e.name));
        else if (e.isDirectory()) walk(path.join(d, e.name));
      }
    };
    walk(path.join(v, "assetspaces"));
    expect(links).toEqual([]);
  });

  it(`B8 @req:${REQ} a clean repository after a pull is stored from the vault folder; a dirty one is not`, async () => {
    const v = newVault("v");
    fs.mkdirSync(path.join(target(v), "notes"), { recursive: true });
    fs.writeFileSync(path.join(target(v), "notes/b.md"), FILES["notes/b.md"]);
    const wm = watermarkStore(v);
    await wm.set(REPO_KEY, {
      lastSyncedSha: HEAD,
      rootTreeSha: TREE,
      files: [{ path: "notes/b.md", blobSha: blob(FILES["notes/b.md"]) }],
    });
    const store = storeContext(storeRoot).open("personal");
    const spec = {
      owner: OWNER,
      repo: REPO,
      branch: "main",
      repoKey: REPO_KEY,
      localPath: `assetspaces/${OWNER}/${REPO}`,
    };
    const synced = [{ repoKey: REPO_KEY, status: "synced" }] as never;
    // dirty: an extra synced file the watermark does not list
    fs.writeFileSync(path.join(target(v), "notes/local.md"), "draft\n");
    const dirty = await replenishStoreAfterSync({
      vaultPath: v,
      store,
      specs: [spec],
      results: synced,
      watermarkStore: wm,
    });
    expect(dirty.dirty).toEqual([`github.com/${OWNER}/${REPO}@${HEAD}`]);
    expect(
      await store.has({
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        sha: HEAD,
      }),
    ).toBe(false);
    fs.rmSync(path.join(target(v), "notes/local.md"));
    // a file outside the synced set (never compared with the remote)
    fs.writeFileSync(path.join(target(v), "LICENSE"), "MIT\n");
    const extra = await replenishStoreAfterSync({
      vaultPath: v,
      store,
      specs: [spec],
      results: synced,
      watermarkStore: wm,
    });
    expect(extra.dirty).toEqual([`github.com/${OWNER}/${REPO}@${HEAD}`]);
    fs.rmSync(path.join(target(v), "LICENSE"));
    // the same paths, one edited: its blob no longer matches the watermark
    fs.writeFileSync(path.join(target(v), "notes/b.md"), "# b, edited\n");
    const edited = await replenishStoreAfterSync({
      vaultPath: v,
      store,
      specs: [spec],
      results: synced,
      watermarkStore: wm,
    });
    expect(edited.dirty).toEqual([`github.com/${OWNER}/${REPO}@${HEAD}`]);
    fs.writeFileSync(path.join(target(v), "notes/b.md"), FILES["notes/b.md"]);
    const clean = await replenishStoreAfterSync({
      vaultPath: v,
      store,
      specs: [spec],
      results: synced,
      watermarkStore: wm,
    });
    expect(clean.stored).toEqual([`github.com/${OWNER}/${REPO}@${HEAD}`]);
    const m = await store.readManifest({
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      sha: HEAD,
    });
    expect(m?.complete).toBe(false);
    expect(m?.source).toBe("vault");
    expect(m?.treeId).toBe(TREE);
  });

  it(`B9 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a store hit still checks the token's access first; without access nothing is mounted`, async () => {
    const v1 = newVault("v1");
    const v2 = newVault("v2");
    const reg = new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid });
    await reg.bind(fs.realpathSync(v1), "personal");
    await reg.bind(fs.realpathSync(v2), "personal");
    await runAssetSpaceAdd(
      { vault: v1, url: URL },
      { env: env(), fetchImpl: fakeFetch(zero()), ...quiet },
    );
    const held = await storeContext(storeRoot).open("personal").readManifest({
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      sha: HEAD,
    });
    expect(held?.sha).toBe(HEAD);
    const c = zero();
    const errs: string[] = [];
    let code: number | undefined;
    let thrown: unknown;
    try {
      code = await runAssetSpaceAdd(
        { vault: v2, url: URL },
        {
          env: env(),
          fetchImpl: deniedFetch(c),
          stdout: () => undefined,
          stderr: (l: string) => errs.push(l),
        },
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown !== undefined || (code ?? 0) !== 0).toBe(true);
    expect(c.head).toBeGreaterThan(0);
    expect(c.archive).toBe(0);
    expect(c.blob).toBe(0);
    expect(fs.existsSync(target(v2))).toBe(false);
    expect(fs.existsSync(path.join(v2, mountMarkerPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(v2, mountStagingPath(OWNER, REPO)))).toBe(
      false,
    );
  });
  it(`B16 @req:${REQ} a store hit for a full-sha ref still asks the remote for the commit; without access nothing is mounted`, async () => {
    const v1 = newVault("v1");
    const v2 = newVault("v2");
    const reg = new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid });
    await reg.bind(fs.realpathSync(v1), "personal");
    await reg.bind(fs.realpathSync(v2), "personal");
    await runAssetSpaceAdd(
      { vault: v1, url: URL },
      { env: env(), fetchImpl: fakeFetch(zero()), ...quiet },
    );
    const c = zero();
    let refused = false;
    try {
      refused =
        (await runAssetSpaceAdd(
          { vault: v2, url: URL, ref: HEAD },
          { env: env(), fetchImpl: deniedFetch(c), ...quiet },
        )) !== 0;
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    // a full sha is not resolved through the branch — the commit is the check
    expect(c.head).toBe(0);
    expect(c.commit).toBeGreaterThan(0);
    expect(c.archive).toBe(0);
    expect(c.blob).toBe(0);
    expect(fs.existsSync(target(v2))).toBe(false);
  });

  it(`B17 @req:${REQ} a repository whose watermark holds pinned paths is not stored after a pull`, async () => {
    const v = newVault("v");
    fs.mkdirSync(path.join(target(v), "notes"), { recursive: true });
    fs.writeFileSync(path.join(target(v), "notes/b.md"), FILES["notes/b.md"]);
    const wm = watermarkStore(v);
    const record: WatermarkRecord = {
      lastSyncedSha: HEAD,
      rootTreeSha: TREE,
      files: [{ path: "notes/b.md", blobSha: blob(FILES["notes/b.md"]) }],
    };
    const store = storeContext(storeRoot).open("personal");
    const params = {
      vaultPath: v,
      store,
      specs: [
        {
          owner: OWNER,
          repo: REPO,
          branch: "main",
          repoKey: REPO_KEY,
          localPath: `assetspaces/${OWNER}/${REPO}`,
        },
      ],
      results: [{ repoKey: REPO_KEY, status: "synced" }] as never,
      watermarkStore: wm,
    };
    const key = { host: "github.com", owner: OWNER, repo: REPO, sha: HEAD };
    await wm.set(REPO_KEY, { ...record, pinnedPaths: ["notes/b.md"] });
    const pinned = await replenishStoreAfterSync(params as never);
    expect(pinned.stored).toEqual([]);
    expect(await store.has(key)).toBe(false);
    // control: the same folder without pins is stored
    await wm.set(REPO_KEY, record);
    const unpinned = await replenishStoreAfterSync(params as never);
    expect(unpinned.stored).toEqual([`github.com/${OWNER}/${REPO}@${HEAD}`]);
  });

  it(`B18 @req:${REQ} an interrupted mount whose staging folder still exists is rolled back even when the target is not empty`, async () => {
    const v = newVault("v");
    const wm = watermarkStore(v);
    const before: WatermarkRecord = {
      lastSyncedSha: W_SHA,
      rootTreeSha: "t",
      files: [],
    };
    await wm.set(REPO_KEY, before);
    // the target holds files the mount did not put there
    fs.mkdirSync(target(v), { recursive: true });
    fs.writeFileSync(path.join(target(v), "foreign.md"), "foreign\n");
    // the staged tree is still in staging: the rename never happened
    const staging = path.join(v, mountStagingPath(OWNER, REPO));
    fs.mkdirSync(path.join(staging, "notes"), { recursive: true });
    fs.writeFileSync(path.join(staging, "notes/b.md"), FILES["notes/b.md"]);
    const marker = path.join(v, mountMarkerPath(OWNER, REPO));
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(
      marker,
      JSON.stringify({
        version: 1,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        sha: HEAD,
        treeId: TREE,
        target: `assetspaces/${OWNER}/${REPO}`,
        repoKey: REPO_KEY,
        startedAt: "x",
        pid: 1,
        watermark: {
          lastSyncedSha: HEAD,
          rootTreeSha: TREE,
          files: [{ path: "notes/b.md", blobSha: blob(FILES["notes/b.md"]) }],
        },
      }),
    );
    const ctx = await mountPipelineContext(v, { env: env() });
    expect(await recoverInterruptedMounts(ctx)).toEqual([
      { marker: `${OWNER}/${REPO}`, action: "rolled-back" },
    ]);
    expect(fs.existsSync(staging)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    expect(readTree(target(v))).toEqual({ "foreign.md": "foreign\n" });
    expect(await wm.get(REPO_KEY)).toEqual(before);
  });

  it(`B19 @req:${REQ} the planned watermark keeps the host of the record it replaces`, async () => {
    const files = [{ path: "notes/a.md", content: enc(FILES["notes/a.md"]) }];
    const planned = await watermarkForMountedTree({
      sha: HEAD,
      treeId: TREE,
      files,
      previous: { host: "gitlab.example.test" },
      sha1: nodeStoreSha1,
    });
    expect(planned.host).toBe("gitlab.example.test");
    expect(planned.spaceKind).toBeUndefined();
  });

  it(`B19c @req:${REQ} the planned watermark keeps the space kind of the record it replaces`, async () => {
    const files = [{ path: "notes/a.md", content: enc(FILES["notes/a.md"]) }];
    const planned = await watermarkForMountedTree({
      sha: HEAD,
      treeId: TREE,
      files,
      previous: { spaceKind: "file" },
      sha1: nodeStoreSha1,
    });
    expect(planned.spaceKind).toBe("file");
    expect(planned.host).toBeUndefined();
  });

  it(`B19d @req:${REQ} a file space's planned watermark lists its files by the file-space allowlist, without asset uids`, async () => {
    const files = [
      { path: "notes/a.md", content: enc(FILES["notes/a.md"]) },
      { path: "data/table.csv", content: enc("a,b\n") },
    ];
    const assets = await watermarkForMountedTree({
      sha: HEAD,
      treeId: TREE,
      files,
      previous: null,
      sha1: nodeStoreSha1,
    });
    expect(assets.files.map((f) => f.path)).toEqual(["notes/a.md"]);
    expect(assets.files[0].uid).toBe("aaaa");
    const fileSpace = await watermarkForMountedTree({
      sha: HEAD,
      treeId: TREE,
      files,
      previous: { spaceKind: "file" },
      sha1: nodeStoreSha1,
    });
    expect(fileSpace.files.map((f) => f.path)).toEqual([
      "data/table.csv",
      "notes/a.md",
    ]);
    expect(fileSpace.files.every((f) => f.uid === undefined)).toBe(true);
  });

  it(`B19b @req:${REQ} a mount keeps the host and the space kind of the watermark it replaces`, async () => {
    // host
    const v = newVault("v");
    const wm = watermarkStore(v);
    await wm.set(REPO_KEY, {
      lastSyncedSha: W_SHA,
      rootTreeSha: "old-tree",
      files: [],
      host: "github.com",
    });
    await runAssetSpaceAdd(
      { vault: v, url: URL },
      { env: env(), fetchImpl: fakeFetch(zero()), ...quiet },
    );
    const afterHost = await wm.get(REPO_KEY);
    expect(afterHost?.lastSyncedSha).toBe(HEAD);
    expect(afterHost?.host).toBe("github.com");
    // space kind: a file space keeps its file-mode allowlist
    const f = newVault("f");
    const wmf = watermarkStore(f);
    await wmf.set(REPO_KEY, {
      lastSyncedSha: W_SHA,
      rootTreeSha: "old-tree",
      files: [],
      spaceKind: "file",
    });
    await runAssetSpaceAdd(
      { vault: f, url: URL },
      { env: env(), fetchImpl: fakeFetch(zero()), ...quiet },
    );
    const afterKind = await wmf.get(REPO_KEY);
    expect(afterKind?.lastSyncedSha).toBe(HEAD);
    expect(afterKind?.spaceKind).toBe("file");
    expect(afterKind?.files.map((x) => x.path)).toContain(
      ".github/workflows/ci.yml",
    );
  });

  it(`B20 @req:${REQ} releasing a lock another process has taken over leaves that process's lock in place`, async () => {
    const v = newVault("v");
    const release = await acquireVaultLock(v, "mount test", { waitMs: 0 });
    const lock = path.join(v, VAULT_LOCK_REL);
    const other = JSON.stringify({
      pid: process.ppid,
      purpose: "mount other",
      since: new Date().toISOString(),
    });
    fs.writeFileSync(lock, other);
    await release();
    expect(fs.readFileSync(lock, "utf8")).toBe(other);
  });
});

const REQ_AUD = "f4d7a278-f087-47d7-9267-495698d19991";

describe(`the repository audience rule of a mount (req ${REQ_AUD})`, () => {
  // Several axes mount into three vaults: seconds under load.
  jest.setTimeout(30_000);
  const registry = (): StoreRegistry => storeContext(storeRoot).registry;
  const declare = (audiences: string[]): Promise<unknown> =>
    registry().declareRepository("github.com", OWNER, REPO, audiences);
  async function registered(name: string, audience: string): Promise<string> {
    const v = newVault(name);
    await registry().bind(fs.realpathSync(v), audience);
    return v;
  }
  const add = (v: string, c: Calls): Promise<number> =>
    runAssetSpaceAdd(
      { vault: v, url: URL },
      { env: env(), fetchImpl: fakeFetch(c), ...quiet },
    );
  /**
   * Nothing of a mount stays behind: no folder, no staging, no marker, no
   * lock, no watermark, no mount base — and the registry is as it was.
   */
  async function untouched(v: string, c: Calls): Promise<void> {
    const registryBefore = registrySnapshot;
    expect(c).toEqual(zero());
    expect(fs.existsSync(target(v))).toBe(false);
    expect(fs.existsSync(path.join(v, mountStagingPath(OWNER, REPO)))).toBe(false);
    expect(fs.existsSync(path.join(v, mountMarkerPath(OWNER, REPO)))).toBe(false);
    expect(fs.existsSync(path.join(v, VAULT_LOCK_REL))).toBe(false);
    expect(await watermarkStore(v).get(REPO_KEY)).toBeNull();
    expect(
      fs.existsSync(
        path.join(v, ".obsidian", "plugins", "exocortex", "exosync-mountbase.local.json"),
      ),
    ).toBe(false);
    if (registryBefore !== undefined)
      expect(readRegistry()).toBe(registryBefore);
  }
  let registrySnapshot: string | null | undefined;
  const readRegistry = (): string | null => {
    const p = path.join(storeRoot, "registry.json");
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  };
  const snapshotRegistry = (): void => {
    registrySnapshot = readRegistry();
  };
  beforeEach(() => {
    registrySnapshot = undefined;
  });

  it(`RM1 @req:f4d7a278-f087-47d7-9267-495698d19991 a vault of a personal audience refuses a work repository before any request — from the network and from its store`, async () => {
    await declare(["work"]);
    const v = await registered("personal", "personal");
    snapshotRegistry();
    const c = zero();
    await expect(add(v, c)).rejects.toBeInstanceOf(RepositoryAudienceError);
    await untouched(v, c);
    // the revision held in the personal store (stored before the declaration)
    await storeContext(storeRoot)
      .open("personal")
      .putFiles(
        { host: "github.com", owner: OWNER, repo: REPO, sha: HEAD },
        Object.entries(FILES).map(([p2, t]) => ({ path: p2, content: enc(t) })),
        { treeId: TREE, complete: true, source: "archive" },
      );
    const c2 = zero();
    await expect(add(v, c2)).rejects.toThrow(
      /declared for audience "work"; the vault .* is registered with audience "personal" — refused/,
    );
    await untouched(v, c2);
  });

  it(`RM2 @req:f4d7a278-f087-47d7-9267-495698d19991 a vault outside the store cannot mount a declared repository: the archive path is no way around the rule`, async () => {
    await declare(["work"]);
    const v = newVault("outside");
    snapshotRegistry();
    const c = zero();
    await expect(add(v, c)).rejects.toThrow(
      /is not registered in the device store, so it cannot mount it — register the vault: `exocortex-cli store bind --vault /,
    );
    await untouched(v, c);
  });

  it(`RM3 @req:f4d7a278-f087-47d7-9267-495698d19991 an offline mount is refused by the rule before the store is asked`, async () => {
    await declare(["work"]);
    const v = await registered("personal", "personal");
    const ctx = await mountPipelineContext(v, { env: env() });
    const remote = { caps: {} } as never;
    await expect(
      mountThroughStaging(ctx, {
        remote,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        ref: "main",
        targetDir: target(v),
        maxBytes: 10_000_000,
        offline: true,
      }),
    ).rejects.toBeInstanceOf(RepositoryAudienceError);
    await untouched(v, zero());
  });

  it(`RM4 @req:f4d7a278-f087-47d7-9267-495698d19991 a vault of one of the declared audiences mounts the repository; another audience of the set is refused`, async () => {
    await declare(["work", "personal"]);
    const w = await registered("work", "work");
    const cw = zero();
    expect(await add(w, cw)).toBe(0);
    expect(cw.archive).toBe(1);
    expect(readTree(target(w))).toEqual(FILES);
    const p = await registered("personal", "personal");
    const cp = zero();
    expect(await add(p, cp)).toBe(0);
    expect(readTree(target(p))).toEqual(FILES);
    const f = await registered("family", "family");
    const cf = zero();
    await expect(add(f, cf)).rejects.toThrow(
      /declared for audiences "personal", "work"; the vault .* "family" — refused/,
    );
    await untouched(f, cf);
  });

  it(`RM11 @req:f4d7a278-f087-47d7-9267-495698d19991 a former name of a declared repository (answered by a redirect to its current name) is refused before anything is written`, async () => {
    await declare(["work"]);
    const v = await registered("personal", "personal");
    snapshotRegistry();
    const c = zero();
    // the fake answers every request with the archive of OWNER/REPO, as GitHub
    // answers a renamed repository's former name
    await expect(
      runAssetSpaceAdd(
        { vault: v, url: `https://github.com/${OWNER}/former-name` },
        { env: env(), fetchImpl: fakeFetch(c), ...quiet },
      ),
    ).rejects.toThrow(/is of another repository .* renamed or moved; use its current name/);
    expect(fs.existsSync(path.join(v, "assetspaces", OWNER, "former-name"))).toBe(false);
    expect(fs.existsSync(path.join(v, mountStagingPath(OWNER, "former-name")))).toBe(false);
    expect(fs.existsSync(path.join(v, VAULT_LOCK_REL))).toBe(false);
    expect(await storeContext(storeRoot).open("personal").listManifests()).toEqual([]);
    expect(readRegistry()).toBe(registrySnapshot);
  });

  it(`RM5 @req:f4d7a278-f087-47d7-9267-495698d19991 an undeclared repository mounts into any vault, inside the store or outside it`, async () => {
    await registry().declareRepository("github.com", OWNER, "exoas-other", ["work"]);
    const p = await registered("personal", "personal");
    const c = zero();
    expect(await add(p, c)).toBe(0);
    expect(readTree(target(p))).toEqual(FILES);
    const o = newVault("outside");
    const co = zero();
    expect(await add(o, co)).toBe(0);
    expect(readTree(target(o))).toEqual(FILES);
  });

  it(`RM6 @req:f4d7a278-f087-47d7-9267-495698d19991 declarations that cannot be read refuse every mount; a mount without the rule wired in refuses too`, async () => {
    const p = await registered("personal", "personal");
    fs.writeFileSync(path.join(storeRoot, "repository-audiences.json"), "{ broken");
    const c = zero();
    await expect(add(p, c)).rejects.toBeInstanceOf(
      RepositoryAudiencesUnreadableError,
    );
    await untouched(p, c);
    fs.rmSync(path.join(storeRoot, "repository-audiences.json"));
    const { audienceGate: _gate, ...unchecked } = await mountPipelineContext(p, {
      env: env(),
    });
    await expect(
      mountThroughStaging(unchecked, {
        remote: { caps: {} } as never,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        ref: "main",
        targetDir: target(p),
        maxBytes: 10_000_000,
      }),
    ).rejects.toThrow(/no repository audience rule is wired into this mount/);
    await untouched(p, zero());
  });

  it(`RM7 @req:f4d7a278-f087-47d7-9267-495698d19991 the store step after a sync skips a repository the rule refuses and stores it when allowed`, async () => {
    const v = await registered("personal", "personal");
    fs.mkdirSync(path.join(target(v), "notes"), { recursive: true });
    fs.writeFileSync(path.join(target(v), "notes/a.md"), FILES["notes/a.md"]);
    fs.writeFileSync(path.join(target(v), "notes/b.md"), FILES["notes/b.md"]);
    const wm = watermarkStore(v);
    await wm.set(REPO_KEY, {
      lastSyncedSha: HEAD,
      rootTreeSha: TREE,
      files: [
        { path: "notes/a.md", blobSha: blob(FILES["notes/a.md"]), uid: "aaaa" },
        { path: "notes/b.md", blobSha: blob(FILES["notes/b.md"]) },
      ],
    });
    const store = storeContext(storeRoot).open("personal");
    const params = {
      vaultPath: v,
      store,
      specs: [
        {
          owner: OWNER,
          repo: REPO,
          branch: "main",
          repoKey: REPO_KEY,
          localPath: `assetspaces/${OWNER}/${REPO}`,
        },
      ],
      results: [{ repoKey: REPO_KEY, status: "synced" }] as never,
      watermarkStore: wm,
    };
    const asked: string[] = [];
    const refused = await replenishStoreAfterSync({
      ...params,
      allows: (h: string, o: string, r: string) => {
        asked.push(`${h}/${o}/${r}`);
        return false;
      },
    } as never);
    expect(asked).toEqual([`github.com/${OWNER}/${REPO}`]);
    expect(refused).toEqual({ stored: [], dirty: [], failed: [], refused: [REPO_KEY] });
    expect(await store.has({ host: "github.com", owner: OWNER, repo: REPO, sha: HEAD })).toBe(false);
    const allowed = await replenishStoreAfterSync({ ...params, allows: () => true } as never);
    expect(allowed.stored).toEqual([`github.com/${OWNER}/${REPO}@${HEAD}`]);
  });
});

describe(`the rule again under the vault lock, and an unreadable registry (req ${REQ_AUD})`, () => {
  jest.setTimeout(30_000);

  it(`RM8 @req:f4d7a278-f087-47d7-9267-495698d19991 a declaration made while a mount waits for the vault lock applies to that mount`, async () => {
    const v = newVault("personal");
    const reg = storeContext(storeRoot).registry;
    await reg.bind(fs.realpathSync(v), "personal");
    const release = await acquireVaultLock(v, "exosync sync", {
      pid: 6161616,
      isAlive: () => true,
    });
    const base = await mountPipelineContext(v, { env: env() });
    // the declaration below is made only after the first check has passed
    let firstChecked!: () => void;
    const passed = new Promise<void>((r) => (firstChecked = r));
    let checks = 0;
    const ctx = {
      ...base,
      audienceGate: {
        check: async (host: string, owner: string, repo: string) => {
          await base.audienceGate!.check(host, owner, repo);
          if (++checks === 1) firstChecked();
        },
      },
    };
    const mounting = mountThroughStaging(
      { ...ctx, lock: { waitMs: 20_000, pollMs: 20, isAlive: () => true } },
      {
        remote: { caps: {} } as never,
        host: "github.com",
        owner: OWNER,
        repo: REPO,
        ref: "main",
        targetDir: target(v),
        maxBytes: 10_000_000,
      },
    ).then(
      () => "mounted",
      (e: unknown) => e,
    );
    // the mount passed the first check and now waits for the lock
    await passed;
    await reg.declareRepository("github.com", OWNER, REPO, ["work"]);
    await release();
    const outcome = await mounting;
    expect(outcome).toBeInstanceOf(RepositoryAudienceError);
    expect(fs.existsSync(target(v))).toBe(false);
    expect(fs.existsSync(path.join(v, VAULT_LOCK_REL))).toBe(false);
  });

  it(`RM9 @req:f4d7a278-f087-47d7-9267-495698d19991 a vault whose registry cannot be read is told so when it mounts a declared repository`, async () => {
    await storeContext(storeRoot).registry.declareRepository("github.com", OWNER, REPO, ["work"]);
    fs.writeFileSync(path.join(storeRoot, "registry.json"), "{ broken");
    const v = newVault("v");
    const c = zero();
    await expect(
      runAssetSpaceAdd({ vault: v, url: URL }, { env: env(), fetchImpl: fakeFetch(c), ...quiet }),
    ).rejects.toThrow(/the device store registry cannot be read .* has no audience and cannot mount it — fix the registry first/);
    expect(c).toEqual(zero());
    expect(fs.existsSync(target(v))).toBe(false);
  });
});

describe(`bootstrap under the rule (req ${REQ_AUD})`, () => {
  jest.setTimeout(30_000);

  it(`RM10 @req:f4d7a278-f087-47d7-9267-495698d19991 bootstrap of a repository declared for another audience is refused before any request`, async () => {
    const reg = storeContext(storeRoot).registry;
    await reg.declareRepository("github.com", OWNER, REPO, ["work"]);
    const v = newVault("personal");
    await reg.bind(fs.realpathSync(v), "personal");
    const c = zero();
    await expect(
      runBootstrap({ vault: v, exo: URL }, { env: env(), fetchImpl: fakeFetch(c), ...quiet }),
    ).rejects.toBeInstanceOf(RepositoryAudienceError);
    expect(c).toEqual(zero());
    expect(fs.existsSync(target(v))).toBe(false);
  });
});
