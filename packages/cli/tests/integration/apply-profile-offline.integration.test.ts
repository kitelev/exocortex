/**
 * `apply-profile --offline` (RFC daa1988f Ч2, req afc17753-8fc2-49c0-adb5-70a06d458bc7): a profile
 * switch that mounts every asset space from the device store with no network
 * request, and refuses up front when one has no stored revision.
 *
 * Driven through the real `runApplyProfile` wiring (the production pipeline:
 * store registry, staging, vault lock, watermark last) over temp vaults and a
 * temp store root. The network is a spy `fetch` that ANSWERS like a remote
 * (branch head, commit, archive) — so a path that silently reached for the
 * network would succeed, and only the request count tells it apart.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { createTar } from "nanotar";

import {
  AssetSpaceStore,
  DEPENDENCY_KIND_REFERENCE_UID,
  StoreRegistry,
  parkedPathFor,
  detectChanges,
  watermarkForMountedTree,
  type IConfirmGate,
  type RevisionKey,
} from "@kitelev/exocortex-core";

import { runApplyProfile } from "../../src/commands/apply-profile.js";
import { BootstrapAssetSpaceService } from "../../src/services/BootstrapAssetSpaceService.js";
import { nodeMountBaseStore } from "../../src/commands/exosync-sync.js";
import {
  ASSET_SPACE_CLASS_UID,
  PROFILE_CLASS_UID,
  TS_FLOOR_AS_UID_EXO,
} from "../../src/services/CliProfileResolver.js";
import { nodeStoreFs, nodeStoreSha1 } from "../../src/services/store/cliStore.js";
import { nodeWatermarkStore } from "../../src/services/store/mountContext.js";
import {
  OfflineMountError,
  chooseOfflineRevision,
} from "../../src/services/store/mountPipeline.js";
import { ExitCodes } from "../../src/utils/ExitCodes.js";

const OWNER = "acme";
const REPO = "exoas-notes";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const TREE = "fedcba9876543210fedcba9876543210fedcba98";
const R1 = "1111111111111111111111111111111111111111";
const R2 = "2222222222222222222222222222222222222222";
const W_SHA = "3333333333333333333333333333333333333333";
const REPO_KEY = `${OWNER}/${REPO}#main`;
const OTHER_KEY = `${OWNER}/exoas-other#main`;

const NOTES_UID = "aaaaaaaa-0000-4000-8000-00000000a001";
const OTHER_UID = "aaaaaaaa-0000-4000-8000-00000000a002";
const P_EXO = "bbbbbbbb-0000-4000-8000-00000000b001";
const P_NOTES = "bbbbbbbb-0000-4000-8000-00000000b002";
const P_EXO_OTHER = "bbbbbbbb-0000-4000-8000-00000000b003";

const MOUNT_EXO = "assetspaces/kitelev/exoas-exo";
const MOUNT_NOTES = `assetspaces/${OWNER}/${REPO}`;
const MOUNT_OTHER = `assetspaces/${OWNER}/exoas-other`;

const FILES: Record<string, string> = {
  "notes/a.md": "---\nexo__Asset_uid: aaaa\n---\n# a\n",
  "notes/b.md": "# b\n",
  ".github/workflows/ci.yml": "on: push\n",
};

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const blob = (text: string): string =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest("hex");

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

/** A `fetch` that answers like GitHub and records every request. */
function spyFetch(calls: string[]): typeof fetch {
  const tgz = tarball(FILES);
  const json = (body: unknown): Response =>
    ({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    }) as unknown as Response;
  return (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/git/refs/heads/")) return json({ object: { sha: HEAD } });
    if (url.includes("/git/commits/"))
      return json({ sha: HEAD, parents: [], tree: { sha: TREE } });
    if (url.includes("/tarball/"))
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => null },
        arrayBuffer: async () =>
          tgz.buffer.slice(tgz.byteOffset, tgz.byteOffset + tgz.byteLength),
      } as unknown as Response;
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
}

let tmp: string;
let storeRoot: string;
const env = (): NodeJS.ProcessEnv =>
  ({ EXOCORTEX_STORE_ROOT: storeRoot }) as NodeJS.ProcessEnv;
const approvingGate: IConfirmGate = { confirmApply: async () => true };

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function frontmatter(fm: Record<string, string | string[]>): string {
  const lines = Object.entries(fm).map(([k, v]) =>
    Array.isArray(v)
      ? `${k}:\n${v.map((x) => `  - "${x}"`).join("\n")}`
      : `${k}: "${v}"`,
  );
  return `---\n${lines.join("\n")}\n---\n`;
}

const descriptor = (uid: string, source: string): string =>
  frontmatter({
    exo__Asset_uid: uid,
    exo__Asset_label: `AS ${uid.slice(0, 8)}`,
    exo__Instance_class: [`[[${ASSET_SPACE_CLASS_UID}|exo__AssetSpace]]`],
    exo__AssetSpace_source: source,
  });
const profile = (uid: string, includes: string[]): string =>
  frontmatter({
    exo__Asset_uid: uid,
    exo__Asset_label: `P ${uid.slice(0, 8)}`,
    exo__Instance_class: [`[[${PROFILE_CLASS_UID}|exo__Profile]]`],
    exo__Profile_includes: includes.map((u) => `[[${u}]]`),
  });

function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(root, p).split(path.sep).join("/")] = fs.readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

/** The watermark of `mount` as a sync of its current files would write it. */
async function cleanWatermark(vault: string, mount: string, key: string, sha: string): Promise<void> {
  const files = Object.entries(readTree(path.join(vault, mount))).map(([p, c]) => ({
    path: p,
    content: enc(c),
  }));
  await nodeWatermarkStore(vault).set(
    key,
    await watermarkForMountedTree({ sha, treeId: "", files, previous: null, sha1: nodeStoreSha1 }),
  );
}

/**
 * A vault with the SDK floor ($exo) mounted, descriptors of `acme/exoas-notes`
 * and `acme/exoas-other` in a registry folder, and three profiles; `other`
 * mounted (with a clean watermark) when asked.
 */
async function newVault(
  name: string,
  opts: { register?: boolean; otherMounted?: boolean } = {},
): Promise<string> {
  const v = path.join(tmp, name);
  fs.mkdirSync(path.join(v, ".obsidian", "plugins", "exocortex"), { recursive: true });
  write(v, `${MOUNT_EXO}/${TS_FLOOR_AS_UID_EXO}.md`, descriptor(TS_FLOOR_AS_UID_EXO, "https://github.com/kitelev/exoas-exo"));
  write(v, `assetspaces/_registry/${NOTES_UID}.md`, descriptor(NOTES_UID, `https://github.com/${OWNER}/${REPO}`));
  write(v, `assetspaces/_registry/${OTHER_UID}.md`, descriptor(OTHER_UID, `https://github.com/${OWNER}/exoas-other`));
  write(v, `profiles/${P_EXO}.md`, profile(P_EXO, [TS_FLOOR_AS_UID_EXO]));
  write(v, `profiles/${P_NOTES}.md`, profile(P_NOTES, [TS_FLOOR_AS_UID_EXO, NOTES_UID]));
  write(v, `profiles/${P_EXO_OTHER}.md`, profile(P_EXO_OTHER, [TS_FLOOR_AS_UID_EXO, OTHER_UID]));
  const mounted: Array<[string, string]> = [[MOUNT_EXO, "https://github.com/kitelev/exoas-exo"]];
  if (opts.otherMounted === true) {
    write(v, `${MOUNT_OTHER}/x.md`, "# x\n");
    mounted.push([MOUNT_OTHER, `https://github.com/${OWNER}/exoas-other`]);
    await cleanWatermark(v, MOUNT_OTHER, OTHER_KEY, R1);
  }
  fs.writeFileSync(
    path.join(v, ".gitmodules"),
    mounted.map(([p, u]) => `[submodule "${p}"]\n\tpath = ${p}\n\turl = ${u}\n`).join(""),
  );
  if (opts.register === true) {
    await new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid }).bind(fs.realpathSync(v), "personal");
  }
  return v;
}

function openStore(now?: () => Date): AssetSpaceStore {
  return new AssetSpaceStore({
    root: storeRoot,
    audience: "personal",
    fs: nodeStoreFs(),
    sha1: nodeStoreSha1,
    pid: process.pid,
    ...(now !== undefined ? { now } : {}),
  });
}

const key = (sha: string): RevisionKey => ({ host: "github.com", owner: OWNER, repo: REPO, sha });

async function storeRevision(sha: string, opts: { complete?: boolean; store?: AssetSpaceStore } = {}): Promise<void> {
  await (opts.store ?? openStore()).putFiles(
    key(sha),
    Object.entries(FILES).map(([p, c]) => ({ path: p, content: enc(c) })),
    { treeId: TREE, complete: opts.complete ?? true, source: opts.complete === false ? "vault" : "archive" },
  );
}

/** A watermark of `acme/exoas-notes` at `sha` — the vault held the repository before. */
async function heldBefore(vault: string, sha: string): Promise<void> {
  await nodeWatermarkStore(vault).set(REPO_KEY, {
    lastSyncedSha: sha,
    rootTreeSha: TREE,
    files: [{ path: "notes/a.md", blobSha: blob("old a") }],
  });
}

async function apply(vault: string, profileUid: string, calls: string[], offline: boolean) {
  const stderr: string[] = [];
  const result = await runApplyProfile(
    profileUid,
    { vault, yes: true, verbose: false, offline },
    {
      confirmGate: approvingGate,
      env: env(),
      fetchImpl: spyFetch(calls),
      out: () => {},
      err: (m) => stderr.push(m),
    },
  );
  return { ...result, errText: stderr.join("\n") };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exo-apply-offline-"));
  storeRoot = path.join(tmp, "store");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("apply-profile --offline (RFC daa1988f Ч2)", () => {
  // Each axis builds a vault, a store and a tarball mount: seconds under load.
  jest.setTimeout(30_000);

  it("O1 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 an asset space the vault held before comes back from the store with no request, equal to a network mount of that commit", async () => {
    // The network mount of HEAD, into a vault outside the store.
    const net = await newVault("net");
    const netCalls: string[] = [];
    const n = await apply(net, P_NOTES, netCalls, false);
    expect(n.exitCode).toBe(ExitCodes.SUCCESS);
    expect(netCalls.some((u) => u.includes("/tarball/"))).toBe(true);

    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await heldBefore(v, HEAD);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(calls).toEqual([]);
    const offlineTree = readTree(path.join(v, MOUNT_NOTES));
    const networkTree = readTree(path.join(net, MOUNT_NOTES));
    expect(offlineTree).toEqual(networkTree);
    const syncedShas = (t: Record<string, string>) =>
      Object.entries(t)
        .filter(([p]) => p.endsWith(".md"))
        .map(([p, c]) => [p, blob(c)]);
    expect(syncedShas(offlineTree)).toEqual(syncedShas(networkTree));
    expect(syncedShas(offlineTree).length).toBe(2);
  });

  it("O2 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 the revision is chosen from the vault's records first, then the newest stored one", async () => {
    let t = Date.parse("2026-12-24T10:00:00Z");
    const store = openStore(() => new Date((t += 60_000)));
    await storeRevision(R1, { store });
    await storeRevision(R2, { store });
    const v = await newVault("v");
    const wm = nodeWatermarkStore(v);
    const mb = nodeMountBaseStore(v);
    const choose = () =>
      chooseOfflineRevision({ store, watermarkStore: wm, mountBaseStore: mb, host: "github.com", owner: OWNER, repo: REPO });

    await heldBefore(v, R1);
    expect(await choose()).toEqual({ sha: R1, treeId: TREE, chosenBy: "watermark" });

    await heldBefore(v, W_SHA); // a commit the store does not hold
    expect(await choose()).toEqual({ sha: R2, treeId: TREE, chosenBy: "newest" });

    await mb.set(REPO_KEY, R1.slice(0, 7)); // a short sha of an anonymous tarball
    expect(await choose()).toEqual({ sha: R1, treeId: TREE, chosenBy: "mount-base" });
  });

  it("O2b @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a revision stored from a vault folder is never chosen; a record of another host is not this repository's", async () => {
    let t = Date.parse("2026-12-24T10:00:00Z");
    const store = openStore(() => new Date((t += 60_000)));
    await storeRevision(R1, { store });
    await storeRevision(R2, { store, complete: false });
    const v = await newVault("v");
    const wm = nodeWatermarkStore(v);
    await heldBefore(v, R2);
    const choose = () =>
      chooseOfflineRevision({ store, watermarkStore: wm, mountBaseStore: nodeMountBaseStore(v), host: "github.com", owner: OWNER, repo: REPO });
    expect(await choose()).toEqual({ sha: R1, treeId: TREE, chosenBy: "newest" });

    await wm.set(REPO_KEY, { lastSyncedSha: R1, rootTreeSha: TREE, files: [], host: "gitlab.example" });
    await expect(choose()).rejects.toBeInstanceOf(OfflineMountError);
  });

  it("O3 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a revision that is not stored refuses the whole switch before any change", async () => {
    const v = await newVault("v", { register: true, otherMounted: true });
    await heldBefore(v, HEAD);
    // The switch would remove `other` and mount `notes`; the store lacks notes.
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(`github.com/${OWNER}/${REPO}`);
    expect(r.errText).toContain("holds no complete revision");
    expect(fs.existsSync(path.join(v, MOUNT_OTHER, "x.md"))).toBe(true);
    expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("O4 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 an asset space the vault never held is refused offline even when the store holds it", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("neither a watermark nor a mount base");
    expect(r.errText).toContain("mount it once with the network");
    expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("O5 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a vault outside the store cannot download offline", async () => {
    const v = await newVault("v"); // not registered
    await storeRevision(HEAD);
    await heldBefore(v, HEAD);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("not registered in the device store");
    expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("O6 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a plan with nothing to download runs offline", async () => {
    const v = await newVault("v", { otherMounted: true }); // not even registered
    const calls: string[] = [];
    const r = await apply(v, P_EXO, calls, true);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(fs.existsSync(path.join(v, MOUNT_OTHER))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("O7 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 the offline mount replaces a stale watermark; no local change against it", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await heldBefore(v, W_SHA); // the store holds HEAD only
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(calls).toEqual([]);
    const after = await nodeWatermarkStore(v).get(REPO_KEY);
    expect(after?.lastSyncedSha).toBe(HEAD);
    expect(after?.rootTreeSha).toBe(TREE);
    const localFiles = new Map(
      Object.entries(readTree(path.join(v, MOUNT_NOTES))).filter(([p]) => p.endsWith(".md")),
    );
    const changes = await detectChanges({
      localFiles,
      watermark: after!,
      actualBaseTreeSha: TREE,
      sha1: nodeStoreSha1,
    });
    expect(changes.kind).toBe("changes");
    if (changes.kind === "changes") {
      expect([changes.added, changes.modified, changes.deleted]).toEqual([[], [], []]);
    }
  });

  it("O11 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 the output names the revision and its source, and warns when it is not the watermark's", async () => {
    const held = await newVault("held", { register: true });
    await storeRevision(HEAD);
    await heldBefore(held, HEAD);
    const a = await apply(held, P_NOTES, [], true);
    expect(a.exitCode).toBe(ExitCodes.SUCCESS);
    expect(a.errText).toContain(`[mount] offline: acme/exoas-notes@${HEAD.slice(0, 12)} from the store (watermark)`);
    expect(a.errText).not.toContain("[mount] warning");

    const stale = await newVault("stale", { register: true });
    await heldBefore(stale, W_SHA); // the store holds HEAD only
    const b = await apply(stale, P_NOTES, [], true);
    expect(b.exitCode).toBe(ExitCodes.SUCCESS);
    expect(b.errText).toContain(`[mount] offline: acme/exoas-notes@${HEAD.slice(0, 12)} from the store (newest)`);
    expect(b.errText).toContain(
      `[mount] warning: acme/exoas-notes@${HEAD.slice(0, 12)} is the most recently stored revision, not the one its watermark records — the copy may be older than the remote; run \`exocortex-cli exosync sync\` once online`,
    );
  });

  it("O12 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a stored revision whose directory is gone refuses the offline switch before any change", async () => {
    const v = await newVault("v", { register: true, otherMounted: true });
    await storeRevision(HEAD);
    await heldBefore(v, HEAD);
    fs.rmSync(openStore().treeDir(key(HEAD)), { recursive: true, force: true });
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).not.toBe(ExitCodes.SUCCESS);
    expect(r.errText).toContain(`offline: github.com/${OWNER}/${REPO} — the stored revision ${HEAD.slice(0, 12)} is damaged (its directory is missing)`);
    expect(fs.existsSync(path.join(v, MOUNT_OTHER, "x.md"))).toBe(true);
    expect(calls).toEqual([]);
  });

  it("O12b @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a stored file of another size refuses the offline switch before any change", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await heldBefore(v, HEAD);
    const f = path.join(openStore().treeDir(key(HEAD)), "notes/b.md");
    fs.chmodSync(f, 0o644);
    fs.writeFileSync(f, "# b, longer now\n");
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).not.toBe(ExitCodes.SUCCESS);
    expect(r.errText).toContain(`notes/b.md has ${Buffer.byteLength("# b, longer now\n")} bytes, the manifest says ${Buffer.byteLength(FILES["notes/b.md"])}`);
    expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
  });

  it("O13 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 an offline service reads no remote tree", async () => {
    await expect(
      new BootstrapAssetSpaceService({ offline: true }).remoteTreeReader(OWNER, REPO).treeOf(HEAD),
    ).rejects.toThrow(/offline: network request refused/);
  });

  it("O14 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a revision held incomplete is downloaded once and stored complete, then mounted from the store", async () => {
    const v = await newVault("v", { register: true });
    await openStore().putFiles(
      key(HEAD),
      ["notes/a.md", "notes/b.md"].map((p) => ({ path: p, content: enc(FILES[p]) })),
      { treeId: TREE, complete: false, source: "vault" },
    );
    await heldBefore(v, HEAD);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, false);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(calls.filter((u) => u.includes("/tarball/"))).toHaveLength(1);
    const m = await openStore().readManifest(key(HEAD));
    expect(m?.complete).toBe(true);
    expect(m?.files.map((f) => f.path).sort()).toEqual(Object.keys(FILES).sort());
    expect(readTree(path.join(v, MOUNT_NOTES))).toEqual(FILES);
  });

  it("O15 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 while another live process reads a revision held incomplete, the mount takes the archive and leaves the store as it was", async () => {
    const v = await newVault("v", { register: true });
    const store = openStore();
    await store.putFiles(
      key(HEAD),
      ["notes/a.md", "notes/b.md"].map((p) => ({ path: p, content: enc(FILES[p]) })),
      { treeId: TREE, complete: false, source: "vault" },
    );
    await heldBefore(v, HEAD);
    // A live reader: this test process holds a lease on the revision.
    const repoDir = path.dirname(store.treeDir(key(HEAD)));
    fs.writeFileSync(path.join(repoDir, `${HEAD}.lease-${process.pid}`), "live");
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, false);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(readTree(path.join(v, MOUNT_NOTES))).toEqual(FILES);
    expect(r.errText).toMatch(/held incomplete|holds this revision incomplete/);
    const m = await openStore().readManifest(key(HEAD));
    expect(m?.complete).toBe(false);
    expect(m?.files.map((f) => f.path).sort()).toEqual(["notes/a.md", "notes/b.md"]);
  });

  it("O8 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 without --offline the head and the commit are still asked from the remote", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await heldBefore(v, HEAD);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, false);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(calls.some((u) => u.includes("/git/refs/heads/"))).toBe(true);
    expect(calls.some((u) => u.includes("/tarball/"))).toBe(false);
  });

  it("O9 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a parked asset space comes back offline with no store at all", async () => {
    const v = await newVault("v"); // not registered
    // notes is a soft (reference) dependency, parked on this device.
    write(
      v,
      `assetspaces/_registry/${NOTES_UID}.md`,
      descriptor(NOTES_UID, `https://github.com/${OWNER}/${REPO}`).replace(
        "\n---\n",
        `\nexo__AssetSpace_dependsOnKind: "[[${DEPENDENCY_KIND_REFERENCE_UID}]]"\n---\n`,
      ),
    );
    write(v, `${parkedPathFor(MOUNT_NOTES)}/notes/a.md`, "# parked\n");
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(fs.readFileSync(path.join(v, MOUNT_NOTES, "notes/a.md"), "utf8")).toBe("# parked\n");
    expect(calls).toEqual([]);
  });

  it("O10 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 an offline mount without a device store refuses instead of downloading", async () => {
    const calls: string[] = [];
    const svc = new BootstrapAssetSpaceService({ offline: true, fetchImpl: spyFetch(calls) });
    await expect(
      svc.pullAssetSpace(`https://github.com/${OWNER}/${REPO}`, "main", path.join(tmp, "t")),
    ).rejects.toBeInstanceOf(OfflineMountError);
    expect(calls).toEqual([]);
  });
});

describe("apply-profile --offline under a failing watermark or mount base file (review r2 of PR #4798)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("CL1 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 a watermark file that cannot be read refuses the offline mount", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await heldBefore(v, W_SHA); // a record of a commit the store does not hold
    await nodeMountBaseStore(v).set(REPO_KEY, HEAD);
    const file = path.join(v, ".obsidian", "plugins", "exocortex", "exosync-watermarks.local.json");
    fs.chmodSync(file, 0o000);
    try {
      const r = await apply(v, P_NOTES, [], true);
      expect(r.exitCode).not.toBe(ExitCodes.SUCCESS);
      expect(r.errText).toMatch(/watermark file .* cannot be read/);
      expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
    } finally {
      fs.chmodSync(file, 0o600);
    }
    expect((await nodeWatermarkStore(v).get(REPO_KEY))?.lastSyncedSha).toBe(W_SHA); // the record is untouched
  });

  it("CL2 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 one failed read of the watermark under the lock is read again, the record is replaced", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await heldBefore(v, W_SHA);
    const proto = Object.getPrototypeOf(nodeWatermarkStore(v)) as { get: (k: string) => Promise<unknown> };
    const real = proto.get;
    let failed = false;
    jest.spyOn(proto, "get").mockImplementation(async function (this: unknown, k: string) {
      const stack = new Error().stack ?? "";
      // the read of `previous` inside the lock, not the choice of the revision
      if (!failed && stack.includes("withVaultLock") && !stack.includes("chooseOfflineRevision")) {
        failed = true;
        return null; // the store answers null for a failed read
      }
      return real.call(this, k);
    });
    const r = await apply(v, P_NOTES, [], true);
    expect(failed).toBe(true);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect((await nodeWatermarkStore(v).get(REPO_KEY))?.lastSyncedSha).toBe(HEAD);
  });

  it("CL3 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 no watermark, the mount base write fails: the offline mount reports the failure", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await nodeMountBaseStore(v).set(REPO_KEY, W_SHA); // a base the store does not hold
    const proto = Object.getPrototypeOf(nodeMountBaseStore(v)) as { set: (k: string, sha: string) => Promise<void> };
    let thrown = false;
    jest.spyOn(proto, "set").mockImplementation(async () => {
      thrown = true;
      throw new Error("EIO mount base");
    });
    const r = await apply(v, P_NOTES, [], true);
    expect(thrown).toBe(true);
    expect(r.exitCode).not.toBe(ExitCodes.SUCCESS);
  });
});

describe("apply-profile under the repository audience rule (req f4d7a278)", () => {
  jest.setTimeout(30_000);
  const declare = (audiences: string[]): Promise<unknown> =>
    new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid }).declareRepository(
      "github.com",
      OWNER,
      REPO,
      audiences,
    );

  it("AP1 @req:f4d7a278-f087-47d7-9267-495698d19991 a switch that would mount a repository declared for another audience is refused before any change", async () => {
    const v = await newVault("v", { register: true, otherMounted: true });
    await storeRevision(HEAD);
    await heldBefore(v, HEAD);
    await declare(["work"]);
    // the switch would remove `other` and mount `notes` (stored, held before)
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("audience-refused:");
    expect(r.errText).toContain(`github.com/${OWNER}/${REPO} is declared for audience "work"`);
    expect(fs.existsSync(path.join(v, MOUNT_OTHER, "x.md"))).toBe(true);
    expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("AP3 @req:f4d7a278-f087-47d7-9267-495698d19991 a parked copy of a repository declared for another audience does not come back", async () => {
    const v = await newVault("v", { register: true });
    write(
      v,
      `assetspaces/_registry/${NOTES_UID}.md`,
      descriptor(NOTES_UID, `https://github.com/${OWNER}/${REPO}`).replace(
        "\n---\n",
        `\nexo__AssetSpace_dependsOnKind: "[[${DEPENDENCY_KIND_REFERENCE_UID}]]"\n---\n`,
      ),
    );
    write(v, `${parkedPathFor(MOUNT_NOTES)}/notes/a.md`, "# parked\n");
    await declare(["work"]);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("audience-refused:");
    expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
    expect(fs.readFileSync(path.join(v, parkedPathFor(MOUNT_NOTES), "notes/a.md"), "utf8")).toBe("# parked\n");
    expect(calls).toEqual([]);
  });

  it("AP5 @req:f4d7a278-f087-47d7-9267-495698d19991 a declaration made after the preflight still keeps a parked copy from coming back", async () => {
    const v = await newVault("v", { register: true });
    write(
      v,
      `assetspaces/_registry/${NOTES_UID}.md`,
      descriptor(NOTES_UID, `https://github.com/${OWNER}/${REPO}`).replace(
        "\n---\n",
        `\nexo__AssetSpace_dependsOnKind: "[[${DEPENDENCY_KIND_REFERENCE_UID}]]"\n---\n`,
      ),
    );
    write(v, `${parkedPathFor(MOUNT_NOTES)}/notes/a.md`, "# parked\n");
    const real = StoreRegistry.prototype.repositoryAudiences;
    let asked = 0;
    const spy = jest
      .spyOn(StoreRegistry.prototype, "repositoryAudiences")
      .mockImplementation(async function (this: StoreRegistry, host: string, owner: string, repo: string) {
        // the preflight asks first; the declaration lands right after it
        if (++asked === 2) await declare(["work"]);
        return real.call(this, host, owner, repo);
      });
    try {
      const calls: string[] = [];
      const r = await apply(v, P_NOTES, calls, true);
      expect(asked).toBe(2);
      expect(r.exitCode).not.toBe(ExitCodes.SUCCESS);
      expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
      expect(fs.readFileSync(path.join(v, parkedPathFor(MOUNT_NOTES), "notes/a.md"), "utf8")).toBe("# parked\n");
    } finally {
      spy.mockRestore();
    }
  });

  it("AP4 @req:f4d7a278-f087-47d7-9267-495698d19991 online, the refused switch makes no request and removes nothing", async () => {
    const v = await newVault("v", { register: true, otherMounted: true });
    // a file sync never sends: the removal check of `other` would ask the remote for a tree
    write(v, `${MOUNT_OTHER}/picture.png`, "png");
    await declare(["work"]);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, false);
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("audience-refused:");
    expect(fs.existsSync(path.join(v, MOUNT_OTHER, "x.md"))).toBe(true);
    expect(fs.existsSync(path.join(v, MOUNT_OTHER, "picture.png"))).toBe(true);
    expect(fs.existsSync(path.join(v, MOUNT_NOTES))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("AP2 @req:f4d7a278-f087-47d7-9267-495698d19991 a switch mounting a repository declared for the vault's audience goes through", async () => {
    const v = await newVault("v", { register: true });
    await storeRevision(HEAD);
    await heldBefore(v, HEAD);
    await declare(["work", "personal"]);
    const calls: string[] = [];
    const r = await apply(v, P_NOTES, calls, true);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(v, MOUNT_NOTES, "notes", "a.md"))).toBe(true);
  });
});
