/**
 * The device store of asset-space revisions, one audience root
 * (RFC daa1988f Ф1, req 842520ce). Layout and the reasons for it — see
 * {@link ./storeTypes}.
 *
 * Write discipline (every reader relies on it):
 *  - a revision is built in a temp directory `.tmp-<sha>-<pid>-<rand>` next to
 *    its final place, verified, made read-only, renamed into place, and only
 *    THEN its manifest is written — the manifest is the commit marker;
 *  - a new revision of a repository already in the store starts as a
 *    copy-on-write clone of the newest stored revision of that repository and
 *    only the files whose blob differs are written (dedup across revisions);
 *  - a build (from the rename until its manifest is written) and a
 *    materialisation (from before it reads the manifest until the clone is
 *    verified) hold a lease `<sha>.lease-<pid>-<random>` — one per holder, so
 *    the end of one materialisation never drops another's lease (req
 *    842520ce); `gc` keeps a revision under a live lease and re-checks the
 *    lease after removing the manifest;
 *  - host, owner and repository are lower-cased in every key (the platforms
 *    treat them case-insensitively, and so may the file system);
 *  - a stored tree holds regular files and directories only — a symbolic link
 *    or a special file refuses the build and fails `verify`.
 */

import { gitBlobSha } from "../sync/gitBlobSha";
import { REMOVAL_IGNORED_NAMES } from "./mountStaging";
import {
  assertAudience,
  assertRevisionKey,
  formatRevisionKey,
  isFullSha,
  parseRevisionManifest,
  StoreMissError,
  StoreCorruptError,
  StoreRevisionBusyError,
  StoreWriteError,
  type ManifestFile,
  type RevisionKey,
  type RevisionManifest,
  type RevisionSource,
  type StoreFsPort,
  type StoreSha1,
} from "./storeTypes";

/** One file handed to {@link AssetSpaceStore.putFiles}. */
export interface StoreFileInput {
  /** Tree-relative path, forward slashes, no `..` / absolute segments. */
  path: string;
  content: Uint8Array;
}

/** What is known about a revision besides its files. */
export interface PutRevisionMeta {
  treeId: string;
  complete: boolean;
  source: RevisionSource;
}

/** Outcome of a put. */
export interface PutRevisionResult {
  manifest: RevisionManifest;
  /** `false` — the store already held the revision; nothing was written. */
  created: boolean;
  /** Sha of the stored revision the new tree was cloned from, if any. */
  clonedFrom?: string;
  /** Files written (all of them without a base; only changed ones with). */
  written: number;
}

/** Outcome of a materialisation. */
export interface MaterializeResult {
  fileCount: number;
  /** `true` — a copy-on-write clone; `false` — a byte copy. */
  cloned: boolean;
}

/** The files of a stored revision, as {@link AssetSpaceStore.readRevision} read them. */
export interface ReadRevisionResult {
  manifest: RevisionManifest;
  /** Every file of the manifest, in its order, with the stored bytes. */
  files: Array<{ path: string; content: Uint8Array }>;
}

/** One revision's verification. */
export interface VerifyReport {
  key: string;
  ok: boolean;
  missing: string[];
  extra: string[];
  mismatched: string[];
}

/** Store statistics of one audience. */
export interface StoreStats {
  audience: string;
  repositories: number;
  revisions: number;
  files: number;
  bytes: number;
  /** Temp directories of interrupted builds still on disk. */
  tempDirs: number;
}

/** A revision some vault still needs; `sha` may be abbreviated (mount base). */
export interface GcRoot {
  /** Host of the repository; empty when unknown — then it protects the
   *  repository on every host. Compared case-insensitively, as are owner and
   *  repository. */
  host: string;
  owner: string;
  repo: string;
  sha: string;
}

export interface GcOptions {
  roots: ReadonlyArray<GcRoot>;
  /** Newest revisions per repository kept regardless of roots. */
  keep: number;
  dryRun?: boolean;
}

export interface GcReport {
  kept: string[];
  removed: string[];
  tempRemoved: string[];
  /** Revisions kept only because a live materialisation holds a lease. */
  leased: string[];
  /** Trees without a manifest (a stopped commit or gc) — removed. */
  orphansRemoved: string[];
  /** Leases of processes that are gone — removed. */
  leasesRemoved: string[];
}

export interface AssetSpaceStoreOptions {
  /** Store root (the parent of audience roots). */
  root: string;
  audience: string;
  fs: StoreFsPort;
  sha1: StoreSha1;
  now?: () => Date;
  /** This process id — names temp dirs and leases (required: a pid shared
   *  by two processes would let one process's `gc` remove the other's build). */
  pid: number;
  /** Liveness of another process; absent ⇒ every pid is treated as alive. */
  isProcessAlive?: (pid: number) => boolean;
}

const TEMP_PREFIX = ".tmp-";
const LEASE_INFIX = ".lease-";

/**
 * The holder's pid of a lease name tail: `<pid>-<random>` (any suffix the
 * port's `randomSuffix` gives, short of a dot), or the earlier `<pid>` alone
 * (leases written before req 842520ce's unique form). `NaN` for anything
 * else — a temp file of a lease being published included.
 */
function leasePid(tail: string): number {
  const m = /^([0-9]+)(?:-[^.]+)?$/.exec(tail);
  return m === null ? NaN : Number(m[1]);
}

/**
 * RFC daa1988f Ч2 — whether a revision already held stays as it is: a
 * complete one always does; an incomplete one gives way only to a complete
 * build (req 842520ce). One rule for the early check and the one after the
 * build, so the two can never disagree.
 */
function heldRevisionStays(held: RevisionManifest, meta: PutRevisionMeta): boolean {
  return held.complete || !meta.complete;
}

function assertTreePath(p: string): void {
  if (
    p.length === 0 ||
    p.startsWith("/") ||
    p.includes("\\") ||
    p.split("/").some((s) => s.length === 0 || s === "." || s === "..")
  ) {
    throw new StoreWriteError(`store: unsafe tree path "${p}"`);
  }
}

function byPath(a: ManifestFile, b: ManifestFile): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** The key as stored: host, owner and repository lower-cased. */
function canonicalKey<K extends { host: string; owner: string; repo: string }>(
  key: K,
): K {
  return {
    ...key,
    host: key.host.toLowerCase(),
    owner: key.owner.toLowerCase(),
    repo: key.repo.toLowerCase(),
  };
}

export class AssetSpaceStore {
  readonly root: string;
  readonly audience: string;
  private readonly fs: StoreFsPort;
  private readonly sha1: StoreSha1;
  private readonly now: () => Date;
  private readonly pid: number;
  private readonly isProcessAlive: (pid: number) => boolean;

  constructor(opts: AssetSpaceStoreOptions) {
    assertAudience(opts.audience);
    this.root = opts.root;
    this.audience = opts.audience;
    this.fs = opts.fs;
    this.sha1 = opts.sha1;
    this.now = opts.now ?? ((): Date => new Date());
    if (!Number.isInteger(opts.pid) || opts.pid <= 0) {
      throw new Error(`store: invalid pid ${String(opts.pid)}`);
    }
    this.pid = opts.pid;
    this.isProcessAlive = opts.isProcessAlive ?? ((): boolean => true);
  }

  /** `<store>/<audience>` */
  audienceRoot(): string {
    return this.fs.join(this.root, this.audience);
  }

  /** Directory of the stored tree of `key`. */
  treeDir(key: RevisionKey): string {
    return this.fs.join(this.repoDir(key), key.sha);
  }

  /** Path of the manifest of `key`. */
  manifestPath(key: RevisionKey): string {
    return this.fs.join(this.repoDir(key), `${key.sha}.json`);
  }

  private repoDir(key: { host: string; owner: string; repo: string }): string {
    return this.fs.join(
      this.audienceRoot(),
      "revs",
      key.host,
      key.owner,
      key.repo,
    );
  }

  /** The manifest of `key`, or `null` when the store does not hold it. */
  async readManifest(input: RevisionKey): Promise<RevisionManifest | null> {
    const key = canonicalKey(input);
    assertRevisionKey(key);
    const m = parseRevisionManifest(
      await this.fs.readText(this.manifestPath(key)),
    );
    if (m === null) return null;
    if (
      m.sha !== key.sha ||
      m.host !== key.host ||
      m.owner !== key.owner ||
      m.repo !== key.repo
    ) {
      return null;
    }
    return m;
  }

  /** True when the store holds `key` (manifest present and readable). */
  async has(key: RevisionKey): Promise<boolean> {
    return (await this.readManifest(key)) !== null;
  }

  /** Every stored manifest of this audience. */
  async listManifests(): Promise<RevisionManifest[]> {
    const out: RevisionManifest[] = [];
    const revs = this.fs.join(this.audienceRoot(), "revs");
    for (const host of await this.dirs(revs)) {
      for (const owner of await this.dirs(this.fs.join(revs, host))) {
        for (const repo of await this.dirs(this.fs.join(revs, host, owner))) {
          const dir = this.fs.join(revs, host, owner, repo);
          for (const e of await this.fs.list(dir)) {
            if (e.kind !== "file" || !e.name.endsWith(".json")) continue;
            const sha = e.name.slice(0, -".json".length);
            if (!isFullSha(sha)) continue;
            const m = parseRevisionManifest(
              await this.fs.readText(this.fs.join(dir, e.name)),
            );
            if (
              m !== null &&
              m.sha === sha &&
              m.host === host &&
              m.owner === owner &&
              m.repo === repo
            ) {
              out.push(m);
            }
          }
        }
      }
    }
    return out;
  }

  /** Manifests of one repository, newest stored first. */
  async listRevisionsOf(repo: {
    host: string;
    owner: string;
    repo: string;
  }): Promise<RevisionManifest[]> {
    const r = canonicalKey(repo);
    const out: RevisionManifest[] = [];
    for (const e of await this.fs.list(this.repoDir(r))) {
      if (e.kind !== "file" || !e.name.endsWith(".json")) continue;
      const sha = e.name.slice(0, -".json".length);
      if (!isFullSha(sha)) continue;
      const m = await this.readManifest({ ...r, sha });
      if (m !== null) out.push(m);
    }
    return out.sort((a, b) =>
      a.storedAt < b.storedAt ? 1 : a.storedAt > b.storedAt ? -1 : 0,
    );
  }

  /**
   * Store the revision `key` from its files (an archive). Idempotent: a
   * revision already held is returned untouched — except a revision held
   * INCOMPLETE (stored from a vault folder: its synced files only) when this
   * build is complete: the complete tree replaces it (RFC daa1988f Ч2).
   */
  async putFiles(
    input: RevisionKey,
    files: ReadonlyArray<StoreFileInput>,
    meta: PutRevisionMeta,
  ): Promise<PutRevisionResult> {
    const key = canonicalKey(input);
    assertRevisionKey(key);
    const held = await this.readManifest(key);
    if (held !== null && heldRevisionStays(held, meta))
      return { manifest: held, created: false, written: 0 };

    const wanted = new Map<
      string,
      { file: ManifestFile; content: Uint8Array }
    >();
    for (const f of files) {
      assertTreePath(f.path);
      if (wanted.has(f.path))
        throw new StoreWriteError(`store: duplicate path "${f.path}"`);
      wanted.set(f.path, {
        file: {
          path: f.path,
          blobSha: await gitBlobSha(f.content, this.sha1),
          size: f.content.byteLength,
        },
        content: f.content,
      });
    }

    const base = (await this.listRevisionsOf(key)).find(
      (m) => m.sha !== key.sha,
    );
    const manifestFiles = [...wanted.values()].map((w) => w.file).sort(byPath);
    let tmp = await this.newTempDir(key);
    let written = 0;
    let clonedFrom: string | undefined;
    try {
      let built = false;
      if (base !== undefined && (await this.fs.exists(this.treeDir(base)))) {
        try {
          await this.fs.cloneTree(this.treeDir(base), tmp);
          const baseBlob = new Map(base.files.map((f) => [f.path, f.blobSha]));
          // Removals first, then empty directories, then writes: a path that
          // changed form (file ↔ directory) or only its letter case must not
          // meet its old self on disk.
          for (const p of baseBlob.keys()) {
            const w = wanted.get(p);
            if (w === undefined || w.file.blobSha !== baseBlob.get(p)) {
              await this.fs.remove(this.fs.join(tmp, p));
            }
          }
          await this.pruneEmptyDirs(tmp);
          for (const [p, w] of wanted) {
            if (baseBlob.get(p) === w.file.blobSha) continue;
            await this.fs.writeBytes(this.fs.join(tmp, p), w.content);
            written++;
          }
          await this.assertTreeMatches(
            tmp,
            manifestFiles,
            `build of ${formatRevisionKey(key)}`,
          );
          clonedFrom = base.sha;
          built = true;
        } catch {
          // A delta that cannot be applied (or a damaged base) must not wedge
          // the repository: build the revision from its files alone.
          await this.fs.remove(tmp).catch(() => undefined);
          tmp = await this.newTempDir(key);
          written = 0;
        }
      }
      if (!built) {
        await this.fs.mkdirp(tmp);
        for (const [p, w] of wanted) {
          await this.fs.writeBytes(this.fs.join(tmp, p), w.content);
          written++;
        }
        await this.assertTreeMatches(
          tmp,
          manifestFiles,
          `build of ${formatRevisionKey(key)}`,
        );
      }
      const manifest = await this.commit(key, tmp, manifestFiles, meta);
      if (manifest.created === false)
        return { manifest: manifest.manifest, created: false, written: 0 };
      return {
        manifest: manifest.manifest,
        created: true,
        written,
        ...(clonedFrom !== undefined ? { clonedFrom } : {}),
      };
    } catch (err) {
      await this.fs.remove(tmp).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Store the revision `key` from a directory (a vault folder after a pull),
   * by a copy-on-write clone of the folder. `accept` sees the files as stored
   * and may refuse them (a folder that is not the revision): then nothing is
   * stored and `null` is returned.
   */
  async putDirectory(
    input: RevisionKey,
    dir: string,
    meta: PutRevisionMeta,
    accept?: (files: ReadonlyArray<ManifestFile>) => boolean,
  ): Promise<PutRevisionResult | null> {
    const key = canonicalKey(input);
    assertRevisionKey(key);
    const held = await this.readManifest(key);
    if (held !== null) return { manifest: held, created: false, written: 0 };
    const tmp = await this.newTempDir(key);
    try {
      await this.fs.cloneTree(dir, tmp);
      const files = await this.hashTree(tmp, true);
      if (accept !== undefined && !accept(files)) {
        await this.fs.remove(tmp);
        return null;
      }
      const committed = await this.commit(key, tmp, files, meta);
      return {
        manifest: committed.manifest,
        created: committed.created,
        written: committed.created ? files.length : 0,
      };
    } catch (err) {
      await this.fs.remove(tmp).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Place the stored tree of `key` at `dst` (which must not exist): a
   * copy-on-write clone where possible, then every file made writable — the
   * vault copy is independent of the store. Verified by file count and sizes.
   */
  async materialize(
    input: RevisionKey,
    dst: string,
  ): Promise<MaterializeResult> {
    const key = canonicalKey(input);
    const miss = (): StoreMissError =>
      new StoreMissError(
        `store: ${formatRevisionKey(key)} is not in the "${this.audience}" store`,
      );
    if ((await this.readManifest(key)) === null) throw miss();
    if (await this.fs.exists(dst)) {
      throw new StoreWriteError(
        `store: materialisation target ${dst} already exists`,
      );
    }
    // The lease goes down BEFORE the manifest that is acted on is read: a gc
    // that removes the manifest after this point sees the lease on its
    // re-check and restores the revision.
    const lease = this.leasePath(key);
    await this.fs.writeTextAtomic(lease, this.now().toISOString());
    let placed = false;
    try {
      const manifest = await this.readManifest(key);
      if (manifest === null) throw miss();
      await this.fs.mkdirp(this.fs.dirname(dst));
      placed = true;
      const { cloned } = await this.fs.cloneTree(this.treeDir(key), dst);
      await this.fs.setFilesWritable(dst, true);
      await this.assertTreeMatches(
        dst,
        manifest.files,
        `materialisation of ${formatRevisionKey(key)}`,
      );
      return { fileCount: manifest.files.length, cloned };
    } catch (err) {
      // `dst` did not exist before: a partial clone is ours to remove.
      if (placed) await this.fs.remove(dst).catch(() => undefined);
      throw err;
    } finally {
      await this.fs.remove(lease).catch(() => undefined);
    }
  }

  /**
   * RFC daa1988f Ч2 (requirement 41822a31) — the files of the stored tree of
   * `key` as bytes, for a writer that is not this file system (the plugin
   * writes through `vault.adapter`). Under the same lease as
   * {@link materialize}; every file is checked against the manifest — blob sha
   * and size — and the tree must hold exactly the manifest's files and nothing
   * that is not a regular file or a directory (a link refuses).
   *
   * @throws {StoreMissError} when the store does not hold `key`.
   * @throws {StoreCorruptError} when the tree does not match the manifest.
   */
  async readRevision(input: RevisionKey): Promise<ReadRevisionResult> {
    const key = canonicalKey(input);
    const name = formatRevisionKey(key);
    const miss = (): StoreMissError =>
      new StoreMissError(`store: ${name} is not in the "${this.audience}" store`);
    const corrupt = (what: string): StoreCorruptError =>
      new StoreCorruptError(
        `store: ${name} does not match its manifest (${what}) — run "exocortex-cli store verify"`,
      );
    if ((await this.readManifest(key)) === null) throw miss();
    const lease = this.leasePath(key);
    await this.fs.writeTextAtomic(lease, this.now().toISOString());
    try {
      const manifest = await this.readManifest(key);
      if (manifest === null) throw miss();
      const dir = this.treeDir(key);
      const problem = await this.treeShapeProblem(dir, manifest);
      if (problem !== null) throw corrupt(problem);
      const files: ReadRevisionResult["files"] = [];
      for (const f of manifest.files) {
        const content = await this.fs.readBytes(this.fs.join(dir, f.path));
        if (
          content.byteLength !== f.size ||
          (await gitBlobSha(content, this.sha1)) !== f.blobSha
        ) {
          throw corrupt(`file "${f.path}" differs`);
        }
        files.push({ path: f.path, content });
      }
      return { manifest, files };
    } finally {
      await this.fs.remove(lease).catch(() => undefined);
    }
  }

  /**
   * RFC daa1988f Ч2 (requirement 41822a31) — the shape of the stored tree of
   * `key` against its manifest, with no file read: exactly the manifest's
   * files, each of its size, and nothing that is not a regular file or a
   * directory (a link). The offline switch asks it before its confirm card;
   * {@link readRevision} checks the bytes when the folder is written.
   *
   * @throws {StoreMissError} when the store does not hold `key`.
   * @throws {StoreCorruptError} when the tree does not match the manifest.
   */
  async checkRevisionTree(input: RevisionKey): Promise<void> {
    const key = canonicalKey(input);
    const name = formatRevisionKey(key);
    const manifest = await this.readManifest(key);
    if (manifest === null) {
      throw new StoreMissError(`store: ${name} is not in the "${this.audience}" store`);
    }
    const problem = await this.treeShapeProblem(this.treeDir(key), manifest);
    if (problem !== null) {
      throw new StoreCorruptError(
        `store: ${name} does not match its manifest (${problem}) — run "exocortex-cli store verify"`,
      );
    }
  }

  /** What makes `dir` differ in shape from `manifest`, or `null`. */
  private async treeShapeProblem(dir: string, manifest: RevisionManifest): Promise<string | null> {
    const walked = await this.walkEntries(dir);
    if (walked.special.length > 0) {
      return `"${walked.special.sort()[0]}" is not a regular file`;
    }
    const listed = new Set(manifest.files.map((f) => f.path));
    const extra = [...walked.sizes.keys()]
      .filter((p) => !listed.has(p) && !REMOVAL_IGNORED_NAMES.has(p.slice(p.lastIndexOf("/") + 1)))
      .sort();
    if (extra.length > 0) return `extra file "${extra[0]}"`;
    for (const f of manifest.files) {
      const size = walked.sizes.get(f.path);
      if (size === undefined) return `missing file "${f.path}"`;
      if (size !== f.size) return `file "${f.path}" differs`;
    }
    return null;
  }

  /** Re-hash a stored revision against its manifest. */
  async verify(input: RevisionKey): Promise<VerifyReport> {
    const key = canonicalKey(input);
    const manifest = await this.readManifest(key);
    if (manifest === null) {
      throw new StoreMissError(
        `store: ${formatRevisionKey(key)} is not in the "${this.audience}" store`,
      );
    }
    return this.verifyManifest(manifest);
  }

  /** Re-hash every stored revision of this audience. */
  async verifyAll(): Promise<VerifyReport[]> {
    const out: VerifyReport[] = [];
    for (const m of await this.listManifests())
      out.push(await this.verifyManifest(m));
    return out;
  }

  async stats(): Promise<StoreStats> {
    const manifests = await this.listManifests();
    const repos = new Set(
      manifests.map((m) => `${m.host}/${m.owner}/${m.repo}`),
    );
    let tempDirs = 0;
    for (const dir of await this.repoDirs()) {
      for (const e of await this.fs.list(dir))
        if (e.name.startsWith(TEMP_PREFIX)) tempDirs++;
    }
    return {
      audience: this.audience,
      repositories: repos.size,
      revisions: manifests.length,
      files: manifests.reduce((s, m) => s + m.files.length, 0),
      bytes: manifests.reduce(
        (s, m) => s + m.files.reduce((t, f) => t + f.size, 0),
        0,
      ),
      tempDirs,
    };
  }

  /**
   * Remove revisions no registered vault needs: per repository the `keep`
   * newest stored ones and every one a root names are kept. Temp directories
   * of builds whose process is gone are removed too. A revision under a live
   * lease is kept.
   */
  async gc(opts: GcOptions): Promise<GcReport> {
    const report: GcReport = {
      kept: [],
      removed: [],
      tempRemoved: [],
      leased: [],
      orphansRemoved: [],
      leasesRemoved: [],
    };
    const manifests = await this.listManifests();
    const byRepo = new Map<string, RevisionManifest[]>();
    for (const m of manifests) {
      const k = `${m.host}/${m.owner}/${m.repo}`;
      const list = byRepo.get(k) ?? [];
      list.push(m);
      byRepo.set(k, list);
    }
    for (const [repoKey, list] of byRepo) {
      list.sort((a, b) =>
        a.storedAt < b.storedAt ? 1 : a.storedAt > b.storedAt ? -1 : 0,
      );
      // A root names its repository case-insensitively; a root without a
      // known host (an empty one) protects the repository on every host.
      const rootShas = opts.roots
        .filter((r) => {
          const k = canonicalKey(r);
          return (
            r.sha.length > 0 &&
            (k.host === "" || k.host === repoKey.split("/")[0]) &&
            `${k.owner}/${k.repo}` === repoKey.split("/").slice(1).join("/")
          );
        })
        .map((r) => r.sha.toLowerCase());
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const name = formatRevisionKey(m);
        const rooted = rootShas.some((s) => m.sha.startsWith(s));
        if (i < opts.keep || rooted) {
          report.kept.push(name);
          continue;
        }
        if (await this.hasLiveLease(m)) {
          report.leased.push(name);
          continue;
        }
        if (opts.dryRun === true) {
          report.removed.push(name);
          continue;
        }
        // Manifest first: once it is gone no NEW reader takes the revision.
        // A materialisation that leased it in between is seen by the
        // re-check — the manifest is put back and the tree kept.
        await this.fs.remove(this.manifestPath(m));
        if (await this.hasLiveLease(m)) {
          await this.fs.writeTextAtomic(
            this.manifestPath(m),
            JSON.stringify(m),
          );
          report.leased.push(name);
          continue;
        }
        await this.fs.remove(this.treeDir(m));
        report.removed.push(name);
      }
    }
    for (const dir of await this.repoDirs()) {
      const entries = await this.fs.list(dir);
      const names = new Set(entries.map((e) => e.name));
      for (const e of entries) {
        const abs = this.fs.join(dir, e.name);
        const leaseAt = e.name.indexOf(LEASE_INFIX);
        if (leaseAt > 0) {
          const pid = leasePid(e.name.slice(leaseAt + LEASE_INFIX.length));
          if (Number.isInteger(pid) && pid > 0 && this.isProcessAlive(pid))
            continue;
          report.leasesRemoved.push(abs);
          if (opts.dryRun !== true) await this.fs.remove(abs);
          continue;
        }
        if (
          e.kind === "dir" &&
          isFullSha(e.name) &&
          !names.has(`${e.name}.json`) &&
          !(await this.hasLiveLeaseIn(dir, e.name))
        ) {
          // A tree whose commit (or gc) stopped before the manifest step.
          report.orphansRemoved.push(abs);
          if (opts.dryRun !== true) await this.fs.remove(abs);
          continue;
        }
        if (!e.name.startsWith(TEMP_PREFIX)) continue;
        const pid = Number(e.name.split("-")[2]);
        if (
          Number.isInteger(pid) &&
          pid > 0 &&
          pid !== this.pid &&
          this.isProcessAlive(pid)
        )
          continue;
        if (pid === this.pid) continue;
        report.tempRemoved.push(this.fs.join(dir, e.name));
        if (opts.dryRun !== true)
          await this.fs.remove(this.fs.join(dir, e.name));
      }
    }
    return report;
  }

  // ───────────────────────────── internals ─────────────────────────────

  private async newTempDir(key: RevisionKey): Promise<string> {
    const dir = this.repoDir(key);
    await this.fs.mkdirp(dir);
    return this.fs.join(
      dir,
      `${TEMP_PREFIX}${key.sha}-${this.pid}-${this.fs.randomSuffix()}`,
    );
  }

  /** Finish a build: read-only, rename into place, manifest last. */
  private async commit(
    key: RevisionKey,
    tmp: string,
    files: ManifestFile[],
    meta: PutRevisionMeta,
  ): Promise<{ manifest: RevisionManifest; created: boolean }> {
    await this.fs.setFilesWritable(tmp, false);
    const final = this.treeDir(key);
    let replaced: string | null = null;
    if (await this.fs.exists(final)) {
      const raced = await this.readManifest(key);
      if (raced !== null && heldRevisionStays(raced, meta)) {
        await this.fs.remove(tmp);
        return { manifest: raced, created: false };
      }
      if (raced !== null) {
        // Held incomplete, built complete: the complete tree replaces it. A
        // live lease means a materialisation (or a build) is reading it.
        if (await this.hasLiveLeaseIn(this.repoDir(key), key.sha)) {
          await this.fs.remove(tmp);
          throw new StoreRevisionBusyError(
            `store: ${formatRevisionKey(key)} is being read by another process — retry`,
          );
        }
        replaced = await this.newTempDir(key);
      } else {
        if (await this.hasLiveLeaseIn(this.repoDir(key), key.sha)) {
          // Another live process is between its rename and its manifest.
          throw new StoreWriteError(
            `store: ${formatRevisionKey(key)} is being stored by another process — retry`,
          );
        }
        // A tree without a manifest: an earlier commit stopped between the
        // rename and the manifest — never readable, safe to replace.
        await this.fs.remove(final);
      }
    }
    // The build holds a lease from the rename until the manifest exists, so
    // a concurrent gc never takes the fresh tree for an orphan.
    const lease = this.leasePath(key);
    await this.fs.writeTextAtomic(lease, this.now().toISOString());
    try {
      // The incomplete tree moves aside under a temp name (gc reclaims it if
      // this process stops), the complete one takes its place, the manifest
      // follows. A failed rename or manifest write puts the held tree back:
      // its manifest was never replaced and still describes it.
      if (replaced !== null) await this.fs.rename(final, replaced);
      const manifest: RevisionManifest = {
        version: 1,
        host: key.host,
        owner: key.owner,
        repo: key.repo,
        sha: key.sha,
        treeId: meta.treeId,
        complete: meta.complete,
        source: meta.source,
        storedAt: this.now().toISOString(),
        files: [...files].sort(byPath),
      };
      try {
        await this.fs.rename(tmp, final);
        await this.fs.writeTextAtomic(
          this.manifestPath(key),
          JSON.stringify(manifest),
        );
      } catch (err) {
        if (replaced !== null) {
          if (await this.fs.exists(final)) await this.fs.remove(final);
          await this.fs.rename(replaced, final);
          await this.fs.remove(tmp).catch(() => undefined);
        }
        throw err;
      }
      if (replaced !== null) await this.fs.remove(replaced).catch(() => undefined);
      return { manifest, created: true };
    } finally {
      await this.fs.remove(lease).catch(() => undefined);
    }
  }

  private async verifyManifest(m: RevisionManifest): Promise<VerifyReport> {
    const special = (await this.walkEntries(this.treeDir(m))).special;
    const onDisk = new Map(
      (await this.hashTree(this.treeDir(m), false)).map((f) => [f.path, f]),
    );
    const missing: string[] = [];
    const mismatched: string[] = [];
    for (const f of m.files) {
      const d = onDisk.get(f.path);
      if (d === undefined) missing.push(f.path);
      else if (d.blobSha !== f.blobSha || d.size !== f.size)
        mismatched.push(f.path);
      onDisk.delete(f.path);
    }
    const extra = [...onDisk.keys(), ...special].sort();
    return {
      key: formatRevisionKey(m),
      ok: missing.length === 0 && mismatched.length === 0 && extra.length === 0,
      missing,
      extra,
      mismatched,
    };
  }

  /**
   * Every regular file under `dir` with its blob sha and size. `strict`:
   * a symbolic link or special file refuses (a build must not store one).
   */
  private async hashTree(
    dir: string,
    strict: boolean,
  ): Promise<ManifestFile[]> {
    const walked = await this.walkEntries(dir);
    if (strict && walked.special.length > 0) {
      throw new StoreWriteError(
        `store: "${walked.special[0]}" is not a regular file or directory — a stored tree holds only those`,
      );
    }
    const out: ManifestFile[] = [];
    for (const rel of walked.sizes.keys()) {
      const bytes = await this.fs.readBytes(this.fs.join(dir, rel));
      out.push({
        path: rel,
        blobSha: await gitBlobSha(bytes, this.sha1),
        size: bytes.byteLength,
      });
    }
    return out.sort(byPath);
  }

  /** Paths + sizes on disk must equal `files` exactly. */
  private async assertTreeMatches(
    dir: string,
    files: ReadonlyArray<ManifestFile>,
    what: string,
  ): Promise<void> {
    const { sizes, special } = await this.walkEntries(dir);
    if (special.length > 0) {
      throw new StoreWriteError(
        `store: ${what}: "${special[0]}" is not a regular file or directory`,
      );
    }
    if (sizes.size !== files.length) {
      throw new StoreWriteError(
        `store: ${what}: ${sizes.size} file(s) on disk, ${files.length} expected`,
      );
    }
    for (const f of files) {
      const s = sizes.get(f.path);
      if (s === undefined)
        throw new StoreWriteError(`store: ${what}: "${f.path}" is missing`);
      if (s !== f.size)
        throw new StoreWriteError(
          `store: ${what}: "${f.path}" has ${s} bytes, ${f.size} expected`,
        );
    }
  }

  /** Regular files with sizes, and every other entry (links, devices). */
  private async walkEntries(
    dir: string,
  ): Promise<{ sizes: Map<string, number>; special: string[] }> {
    const sizes = new Map<string, number>();
    const special: string[] = [];
    const stack: Array<{ abs: string; rel: string }> = [{ abs: dir, rel: "" }];
    for (;;) {
      const next = stack.pop();
      if (next === undefined) break;
      for (const e of await this.fs.list(next.abs)) {
        const rel = next.rel === "" ? e.name : `${next.rel}/${e.name}`;
        if (e.kind === "dir")
          stack.push({ abs: this.fs.join(next.abs, e.name), rel });
        else if (e.kind === "file") sizes.set(rel, e.size ?? 0);
        else special.push(rel);
      }
    }
    return { sizes, special };
  }

  private async pruneEmptyDirs(dir: string): Promise<boolean> {
    let empty = true;
    for (const e of await this.fs.list(dir)) {
      if (e.kind === "dir") {
        const child = this.fs.join(dir, e.name);
        if (await this.pruneEmptyDirs(child)) await this.fs.remove(child);
        else empty = false;
      } else {
        empty = false;
      }
    }
    return empty;
  }

  private async dirs(parent: string): Promise<string[]> {
    return (await this.fs.list(parent))
      .filter((e) => e.kind === "dir")
      .map((e) => e.name);
  }

  private async repoDirs(): Promise<string[]> {
    const out: string[] = [];
    const revs = this.fs.join(this.audienceRoot(), "revs");
    for (const host of await this.dirs(revs)) {
      for (const owner of await this.dirs(this.fs.join(revs, host))) {
        for (const repo of await this.dirs(this.fs.join(revs, host, owner))) {
          out.push(this.fs.join(revs, host, owner, repo));
        }
      }
    }
    return out;
  }

  /** A new lease name of this process for `key` — unique per call. */
  private leasePath(key: RevisionKey): string {
    return this.fs.join(
      this.repoDir(key),
      `${key.sha}${LEASE_INFIX}${this.pid}-${this.fs.randomSuffix()}`,
    );
  }

  private async hasLiveLease(m: RevisionManifest): Promise<boolean> {
    return this.hasLiveLeaseIn(this.repoDir(m), m.sha);
  }

  private async hasLiveLeaseIn(repoDir: string, sha: string): Promise<boolean> {
    const prefix = `${sha}${LEASE_INFIX}`;
    for (const e of await this.fs.list(repoDir)) {
      if (!e.name.startsWith(prefix)) continue;
      const pid = leasePid(e.name.slice(prefix.length));
      if (Number.isInteger(pid) && pid > 0 && this.isProcessAlive(pid))
        return true;
    }
    return false;
  }
}
