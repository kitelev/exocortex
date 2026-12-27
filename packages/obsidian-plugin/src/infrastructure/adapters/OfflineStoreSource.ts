/**
 * RFC daa1988f Ч2 AC7 (requirement 41822a31) — the device store as the source
 * of the plugin's offline profile switch ("Apply profile offline"): which
 * stored revision a folder gets, its files as bytes, and the stored revisions
 * the removal check takes as proof. No network request is made here.
 *
 * The revision is chosen as by the CLI's `apply-profile --offline`
 * (core `chooseOfflineRevision`): the watermark's commit, else the mount
 * base's, else the newest stored complete revision. The vault must be
 * registered in the store, and the audience rule of a declared repository
 * holds (requirement f4d7a278).
 *
 * The store is read through a {@link StoreFsPort}: Node's file system on the
 * desktop ({@link desktopOfflineSource}, reached lazily — ADR MOBILE-001), a
 * temporary directory in the tests. The iPhone has no store: the switch gets
 * no source there.
 */
import {
  AssetSpaceStore,
  FileMountBaseStore,
  FileWatermarkStore,
  MOUNT_BASE_STORE_FILENAME,
  OfflineMountError,
  SYNC_BRANCH,
  StoreRegistry,
  WATERMARK_STORE_FILENAME,
  checkRepositoryAudience,
  chooseOfflineRevision,
  createNodeStoreFs,
  repositoryAudienceKey,
  type MountBaseStorePort,
  type MountFile,
  type OfflineRevision,
  type RevisionManifest,
  type StoreFsPort,
  type StoreSha1,
  type WatermarkFileIO,
  type WatermarkStorePort,
} from "@kitelev/exocortex-core";
import type { App } from "obsidian";
import { nodeChildProcess, nodeCrypto, nodeFs, nodeFsPromises, nodeOs, nodePath } from "./lazyNodeModules";
import { vaultWatermarkFileIO, webCryptoSha1 } from "./SyncDepsFactory";

/** The stored revision a folder of the offline switch gets, and why. */
export interface OfflineChoice {
  host: string;
  owner: string;
  repo: string;
  sha: string;
  treeId: string;
  chosenBy: OfflineRevision["chosenBy"];
  /** When the revision was stored (ISO). */
  storedAt: string;
  /** The commit the vault's watermark records, `null` without one. */
  watermarkSha: string | null;
}

/** What the offline switch reads from the device store. */
export interface OfflineSwitchSource {
  /** @throws {OfflineMountError} naming the repository and the reason. */
  choose(repo: { host: string; owner: string; repo: string }): Promise<OfflineChoice>;
  /** The files of the chosen revision, each checked against the manifest. */
  read(choice: OfflineChoice): Promise<{ commitSha: string; treeId: string; files: MountFile[] }>;
  /** Stored revisions of the vault's audience (`[]` outside the store). */
  storedManifests(): Promise<RevisionManifest[]>;
  /** Whether the store of the vault's audience holds a complete revision of the repository. */
  hasComplete(repo: { host: string; owner: string; repo: string }): Promise<boolean>;
  /** The vault's watermarks: an offline mount of another revision replaces its record. */
  watermarks: WatermarkStorePort;
  /** SHA-1 over raw bytes (the blob shas of a replaced watermark). */
  sha1: StoreSha1;
  /**
   * Review r2 A6 — why the watermark file cannot be read, or `null` when it is
   * absent or readable: the store answers `null` for a failed read too.
   */
  watermarkFileProblem?(): Promise<string | null>;
}

/** Absent or a readable record ⇒ `null`; a read or parse failure ⇒ the reason. */
export async function watermarkFileProblemOf(io: WatermarkFileIO): Promise<string | null> {
  let raw: string | null;
  try {
    raw = await io.read();
  } catch (err) {
    return `cannot be read (${err instanceof Error ? err.message : String(err)})`;
  }
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { repos?: unknown } | null;
    if (parsed !== null && typeof parsed === "object" && typeof parsed.repos === "object" && parsed.repos !== null) {
      return null;
    }
  } catch {
    /* falls through */
  }
  return "is not a watermark file";
}

/** The offline source over a store at `root` read through `fs`. */
export function storeOfflineSource(opts: {
  root: string;
  fs: StoreFsPort;
  sha1: StoreSha1;
  /** The vault as the registry knows it (its real absolute path). */
  vaultPath: string;
  watermarks: WatermarkStorePort;
  mountBases: MountBaseStorePort;
  pid: number;
  /** The file under `watermarks`, to tell an absent record from a failed read. */
  watermarkIO?: WatermarkFileIO;
}): OfflineSwitchSource {
  const watermarkFileProblem = async (): Promise<string | null> =>
    opts.watermarkIO === undefined ? null : watermarkFileProblemOf(opts.watermarkIO);
  const registry = new StoreRegistry(opts.root, opts.fs);
  let opened: Promise<{ store: AssetSpaceStore | null; audience: string | null; problem: string | undefined }> | null =
    null;
  const open = () =>
    (opened ??= registry.audienceOf(opts.vaultPath).then(
      (audience) => ({
        audience,
        problem: undefined,
        store:
          audience === null
            ? null
            : new AssetSpaceStore({ root: opts.root, audience, fs: opts.fs, sha1: opts.sha1, pid: opts.pid }),
      }),
      (err: unknown) => ({
        audience: null,
        problem: err instanceof Error ? err.message : String(err),
        store: null,
      }),
    ));
  const lc = (x: string): string => x.toLowerCase();
  const completeOf = async (r: { host: string; owner: string; repo: string }): Promise<RevisionManifest[]> => {
    const { store } = await open();
    if (store === null) return [];
    return (await store.listManifests()).filter(
      (m) => m.complete && m.host === lc(r.host) && m.owner === lc(r.owner) && m.repo === lc(r.repo),
    );
  };
  return {
    watermarks: opts.watermarks,
    sha1: opts.sha1,
    watermarkFileProblem,
    async choose(r) {
      const name = `${r.host}/${r.owner}/${r.repo}`;
      const { store, audience, problem } = await open();
      if (problem !== undefined) {
        throw new OfflineMountError(name, `the store registry cannot be read (${problem})`);
      }
      // Requirement f4d7a278: a declared repository needs this vault's audience.
      try {
        checkRepositoryAudience({
          repository: repositoryAudienceKey(r.host, r.owner, r.repo),
          allowed: await registry.repositoryAudiences(r.host, r.owner, r.repo),
          audience,
        });
      } catch (err) {
        throw new OfflineMountError(name, err instanceof Error ? err.message : String(err));
      }
      const chosen = await chooseOfflineRevision({
        store,
        watermarkStore: opts.watermarks,
        mountBaseStore: opts.mountBases,
        host: r.host,
        owner: r.owner,
        repo: r.repo,
      });
      const key = { host: r.host, owner: r.owner, repo: r.repo, sha: chosen.sha };
      const manifest = store === null ? null : await store.readManifest(key);
      // The tree's shape (no link, no missing or extra file) before any change.
      if (store !== null) {
        try {
          await store.checkRevisionTree(key);
        } catch (err) {
          throw new OfflineMountError(name, err instanceof Error ? err.message : String(err));
        }
      }
      const wm = await opts.watermarks.get(`${r.owner}/${r.repo}#${SYNC_BRANCH}`);
      if (wm === null) {
        const problem = await watermarkFileProblem();
        if (problem !== null) throw new OfflineMountError(name, `the watermark file of this vault ${problem}`);
      }
      const watermarkSha =
        wm !== null && (wm.host === undefined || lc(wm.host) === lc(r.host)) ? lc(wm.lastSyncedSha) : null;
      // Review r1 (2) — a revision that is not the watermark's replaces the
      // watermark, whose root tree is the manifest's tree id: an empty one
      // makes every later sync of the repository a full conflict.
      if (watermarkSha !== null && watermarkSha !== lc(chosen.sha) && chosen.treeId.length === 0) {
        throw new OfflineMountError(
          name,
          `the stored revision ${chosen.sha.slice(0, 7)} records no tree id, so it cannot replace the watermark of ${watermarkSha.slice(0, 7)}; switch this profile with the network instead ("Exocortex: Apply profile")`,
        );
      }
      return {
        host: r.host,
        owner: r.owner,
        repo: r.repo,
        sha: chosen.sha,
        treeId: chosen.treeId,
        chosenBy: chosen.chosenBy,
        storedAt: manifest?.storedAt ?? "",
        watermarkSha,
      };
    },
    async read(c) {
      const { store } = await open();
      const name = `${c.host}/${c.owner}/${c.repo}`;
      if (store === null) throw new OfflineMountError(name, "the vault is not registered in the device store");
      const read = await store.readRevision({ host: c.host, owner: c.owner, repo: c.repo, sha: c.sha });
      return {
        commitSha: read.manifest.sha,
        treeId: read.manifest.treeId,
        files: read.files.map((f) => ({ relPath: f.path, content: f.content })),
      };
    },
    async storedManifests() {
      const { store } = await open();
      return store === null ? [] : store.listManifests();
    },
    async hasComplete(r) {
      const { audience } = await open();
      const allowed = await registry.repositoryAudiences(r.host, r.owner, r.repo).catch(() => null);
      if (allowed !== null && (audience === null || !allowed.includes(audience))) return false;
      return (await completeOf(r)).length > 0;
    },
  };
}

/**
 * The offline source of this desktop vault: the store at `EXOCORTEX_STORE_ROOT`
 * or `~/.exocortex/store` (the root the CLI and the recovery snapshots use).
 * Desktop only — the caller passes no source on mobile.
 */
export function desktopOfflineSource(app: App, vaultRootPath: string): OfflineSwitchSource {
  // One line on purpose: MOBILE-002 recognises the guard per line.
  const procEnv = typeof process !== "undefined" ? process.env : undefined;
  const fromEnv = procEnv?.EXOCORTEX_STORE_ROOT;
  const path = nodePath();
  const root = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : path.join(nodeOs().homedir(), ".exocortex", "store");
  let vaultPath = vaultRootPath;
  try {
    vaultPath = nodeFs().realpathSync(vaultRootPath);
  } catch {
    /* the registry key is the real path when it resolves, else the path as given */
  }
  const fs = createNodeStoreFs({
    fsp: nodeFsPromises() as never,
    path,
    execFile: (file, args) =>
      new Promise<void>((resolve, reject) => {
        nodeChildProcess().execFile(file, args, (err) => (err !== null ? reject(new Error(err.message)) : resolve()));
      }),
    platform: typeof process !== "undefined" ? process.platform : "",
    randomHex: () => nodeCrypto().randomBytes(6).toString("hex"),
  });
  const dir = `${app.vault.configDir}/plugins/exocortex`;
  const adapter = app.vault.adapter;
  return storeOfflineSource({
    root: path.resolve(root),
    fs,
    sha1: webCryptoSha1,
    vaultPath,
    watermarks: new FileWatermarkStore(vaultWatermarkFileIO(adapter, `${dir}/${WATERMARK_STORE_FILENAME}`)),
    watermarkIO: vaultWatermarkFileIO(adapter, `${dir}/${WATERMARK_STORE_FILENAME}`),
    mountBases: new FileMountBaseStore(vaultWatermarkFileIO(adapter, `${dir}/${MOUNT_BASE_STORE_FILENAME}`)),
    pid: typeof process !== "undefined" ? process.pid : 0,
  });
}
