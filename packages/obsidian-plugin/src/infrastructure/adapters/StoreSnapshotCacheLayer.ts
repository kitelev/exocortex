// Node builtins are reached LAZILY through `lazyNodeModules` (Issue #3464):
// the class is constructed on mobile too (the apply-profile flow, crash
// recovery), so neither the module nor the constructor may touch Node.
import {
  nodeChildProcess,
  nodeCrypto,
  nodeFs,
  nodeFsPromises,
  nodeOs,
  nodePath,
} from "./lazyNodeModules";
import { Platform } from "obsidian";
import {
  CacheMissError,
  CacheWriteError,
  type CacheEntry,
  type CacheStats,
  type ICacheLayer,
} from "./SwitchCacheLayer";

/**
 * StoreSnapshotCacheLayer — the desktop recovery copies of asset spaces as
 * snapshots in the device store (RFC daa1988f Ф1, req 76106713). Replaces
 * the tar.gz archives of {@link SwitchCacheLayer}, which stays as the reader
 * of archives an earlier version left behind.
 *
 * Layout: `<store>/snapshots/<vault id>/<asset space uid>/<sha>/` plus a
 * sidecar `<sha>.json` written LAST. The vault id is the first 16 hex of the
 * SHA-256 of the vault's absolute path, so two vaults never share copies.
 * The store root is `EXOCORTEX_STORE_ROOT` or `~/.exocortex/store` — the same
 * root the CLI's revision store uses.
 *
 * A snapshot is what was on disk, edits not yet pushed included: it is not a
 * revision of the remote and never enters the revision store.
 *
 * The contract the profile switch relies on is kept:
 *   F6  — `cache()` returns only after the snapshot holds the same files and
 *         bytes as the folder; otherwise it throws CacheWriteError and the
 *         caller does not remove the folder.
 *   R28 — `has(uid, sha)` answers for that exact sha.
 *   recovery — `restore()` places the newest snapshot (by `cachedAt`); with no
 *         snapshot it falls back to the archive cache of an earlier version.
 *
 * The folder is cloned with `cp -Rc` on macOS (copy-on-write on APFS: no
 * time and no disk on a normal switch); elsewhere, or when `cp` fails, it is
 * copied with `fs.cp`.
 */

const SNAPSHOTS = "snapshots";
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

interface SnapshotSidecar extends CacheEntry {
  version: 1;
  files: Array<{ path: string; size: number }>;
}

export interface StoreSnapshotCacheLayerOptions {
  /** Absolute path of the vault — keys this vault's snapshots. */
  vaultRootPath: string;
  /** Store root override (tests); default `EXOCORTEX_STORE_ROOT` or `~/.exocortex/store`. */
  storeRoot?: string;
  /** The archive cache of an earlier version, read only by `restore()`, `clear()` and the listings. */
  legacy?: ICacheLayer;
  /** Platform override (tests); default `process.platform`. */
  platform?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function assertSegment(what: string, v: string): void {
  if (!SEGMENT.test(v) || v === "." || v === "..") {
    throw new CacheWriteError(`snapshot: invalid ${what} "${v}"`);
  }
}

function parseSidecar(text: string | null): SnapshotSidecar | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as Partial<SnapshotSidecar>;
    if (
      v.version === 1 &&
      typeof v.asUid === "string" &&
      typeof v.sha === "string" &&
      typeof v.cachedAt === "string" &&
      typeof v.sizeBytes === "number" &&
      Array.isArray(v.files)
    ) {
      return v as SnapshotSidecar;
    }
  } catch {
    /* unreadable sidecar: not a snapshot */
  }
  return null;
}

export class StoreSnapshotCacheLayer implements ICacheLayer {
  private readonly vaultRootPath: string;
  private readonly storeRootOverride: string | null;
  private readonly legacy: ICacheLayer | null;
  private readonly platformOverride: string | null;
  private vaultDirResolved: string | null = null;

  constructor(options: StoreSnapshotCacheLayerOptions) {
    // No Node access here (mobile constructs the class too).
    this.vaultRootPath = options.vaultRootPath;
    this.storeRootOverride = options.storeRoot ?? null;
    this.legacy = options.legacy ?? null;
    this.platformOverride = options.platform ?? null;
  }

  /** `<store>/snapshots/<vault id>` — this vault's snapshots. */
  getCacheDir(): string {
    return this.vaultDir();
  }

  async cache(
    asUid: string,
    sourceDir: string,
    sha: string,
  ): Promise<CacheEntry> {
    this.assertDesktop("cache");
    assertSegment("asset space uid", asUid);
    assertSegment("sha", sha);
    const fsp = nodeFsPromises();
    const path = nodePath();
    let source;
    try {
      source = await fsp.lstat(sourceDir);
    } catch {
      throw new CacheWriteError(
        `Source directory does not exist: ${sourceDir}`,
      );
    }
    if (!source.isDirectory()) {
      throw new CacheWriteError(
        `Source ${sourceDir} is not a directory (a symbolic link?)`,
      );
    }
    const dst = this.snapshotDir(asUid, sha);
    const sidecar = this.sidecarPath(asUid, sha);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    // Re-taking the same sha: the old sidecar goes first, so no reader ever
    // pairs it with a half-replaced folder.
    await fsp.rm(sidecar, { force: true });
    await fsp.rm(dst, { recursive: true, force: true });
    const tmp = `${dst}.tmp-${this.pid()}-${nodeCrypto().randomBytes(4).toString("hex")}`;
    try {
      await this.cloneTree(sourceDir, tmp);
      const files = await this.assertSameTree(sourceDir, tmp);
      await fsp.rename(tmp, dst);
      const entry: SnapshotSidecar = {
        version: 1,
        asUid,
        sha,
        cachedAt: new Date().toISOString(),
        sizeBytes: files.reduce((s, f) => s + f.size, 0),
        files,
      };
      const sidecarTmp = `${sidecar}.${nodeCrypto().randomBytes(4).toString("hex")}.tmp`;
      await fsp.writeFile(sidecarTmp, JSON.stringify(entry));
      await fsp.rename(sidecarTmp, sidecar);
      return {
        asUid,
        sha,
        cachedAt: entry.cachedAt,
        sizeBytes: entry.sizeBytes,
      };
    } catch (err) {
      await fsp
        .rm(tmp, { recursive: true, force: true })
        .catch(() => undefined);
      await fsp
        .rm(dst, { recursive: true, force: true })
        .catch(() => undefined);
      if (err instanceof CacheWriteError) throw err;
      throw new CacheWriteError(
        `snapshot of ${asUid}@${sha} failed: ${errorMessage(err)}`,
      );
    }
  }

  async has(asUid: string, expectedSha?: string): Promise<boolean> {
    this.assertDesktop("has");
    const entries = await this.snapshotsOf(asUid);
    return expectedSha === undefined
      ? entries.length > 0
      : entries.some((e) => e.sha === expectedSha);
  }

  async restore(asUid: string, targetDir: string): Promise<{ sha: string }> {
    this.assertDesktop("restore");
    const entries = await this.snapshotsOf(asUid);
    if (entries.length === 0) {
      if (this.legacy !== null) return this.legacy.restore(asUid, targetDir);
      throw new CacheMissError(`No snapshot of ${asUid}`);
    }
    entries.sort((a, b) => b.cachedAt.localeCompare(a.cachedAt));
    const newest = entries[0];
    const fsp = nodeFsPromises();
    const path = nodePath();
    const src = this.snapshotDir(asUid, newest.sha);
    let placed = false;
    try {
      const existing = await fsp.readdir(targetDir).catch(() => null);
      if (existing !== null && existing.length > 0) {
        // Not expected on recovery (the folder is gone); keep the earlier
        // behaviour of writing over what is there.
        await fsp.cp(src, targetDir, { recursive: true, force: true });
      } else {
        if (existing !== null) await fsp.rmdir(targetDir);
        await fsp.mkdir(path.dirname(targetDir), { recursive: true });
        placed = true;
        await this.cloneTree(src, targetDir);
      }
      const restored = await this.listTree(targetDir);
      const want = new Map(newest.files.map((f) => [f.path, f.size]));
      for (const f of newest.files) {
        const got = restored.find((r) => r.path === f.path);
        if (got === undefined || got.size !== f.size) {
          throw new CacheMissError(
            `restore of ${asUid}@${newest.sha}: "${f.path}" does not match the snapshot`,
          );
        }
      }
      if (placed && restored.some((r) => !want.has(r.path))) {
        throw new CacheMissError(
          `restore of ${asUid}@${newest.sha}: extra files after the copy`,
        );
      }
    } catch (err) {
      if (placed)
        await fsp
          .rm(targetDir, { recursive: true, force: true })
          .catch(() => undefined);
      if (err instanceof CacheMissError) throw err;
      throw new CacheMissError(
        `restore of ${asUid}@${newest.sha} failed: ${errorMessage(err)}`,
      );
    }
    return { sha: newest.sha };
  }

  async clear(): Promise<{ entriesRemoved: number }> {
    this.assertDesktop("clear");
    const own = (await this.allSnapshots()).length;
    await nodeFsPromises().rm(this.vaultDir(), {
      recursive: true,
      force: true,
    });
    const legacy =
      this.legacy !== null ? (await this.legacy.clear()).entriesRemoved : 0;
    return { entriesRemoved: own + legacy };
  }

  async listEntries(): Promise<ReadonlyArray<CacheEntry>> {
    this.assertDesktop("listEntries");
    const own: CacheEntry[] = (await this.allSnapshots()).map((e) => ({
      asUid: e.asUid,
      sha: e.sha,
      cachedAt: e.cachedAt,
      sizeBytes: e.sizeBytes,
    }));
    const legacy = this.legacy !== null ? await this.legacy.listEntries() : [];
    return [...own, ...legacy];
  }

  getCacheStats(): CacheStats {
    if (Platform.isMobile) return { count: 0, totalSize: 0, oldestEntry: null };
    const { existsSync, readdirSync, readFileSync } = nodeFs();
    const path = nodePath();
    let count = 0;
    let totalSize = 0;
    let oldest: string | null = null;
    const root = this.vaultDir();
    if (existsSync(root)) {
      for (const asUid of readdirSync(root)) {
        const dir = path.join(root, asUid);
        let names: string[];
        try {
          names = readdirSync(dir);
        } catch {
          continue;
        }
        for (const n of names) {
          if (!n.endsWith(".json")) continue;
          let text: string | null = null;
          try {
            text = readFileSync(path.join(dir, n), "utf8");
          } catch {
            text = null;
          }
          const s = parseSidecar(text);
          if (s === null || !existsSync(path.join(dir, s.sha))) continue;
          count++;
          totalSize += s.sizeBytes;
          if (oldest === null || s.cachedAt < oldest) oldest = s.cachedAt;
        }
      }
    }
    if (this.legacy !== null) {
      const l = this.legacy.getCacheStats();
      count += l.count;
      totalSize += l.totalSize;
      if (l.oldestEntry !== null && (oldest === null || l.oldestEntry < oldest))
        oldest = l.oldestEntry;
    }
    return { count, totalSize, oldestEntry: oldest };
  }

  // ───────────────────────────── internals ─────────────────────────────

  private assertDesktop(op: string): void {
    if (Platform.isMobile) {
      throw new Error(
        `StoreSnapshotCacheLayer.${op}: desktop only (no store on mobile)`,
      );
    }
  }

  private pid(): number {
    return typeof process !== "undefined" ? process.pid : 0;
  }

  private storeRoot(): string {
    if (this.storeRootOverride !== null) return this.storeRootOverride;
    // One line on purpose: MOBILE-002 recognises the guard per line.
    const procEnv = typeof process !== "undefined" ? process.env : undefined;
    const env = procEnv?.EXOCORTEX_STORE_ROOT;
    if (env !== undefined && env.length > 0) return env;
    return nodePath().join(nodeOs().homedir(), ".exocortex", "store");
  }

  private vaultDir(): string {
    if (this.vaultDirResolved === null) {
      const id = nodeCrypto()
        .createHash("sha256")
        .update(this.vaultRootPath)
        .digest("hex")
        .slice(0, 16);
      this.vaultDirResolved = nodePath().join(this.storeRoot(), SNAPSHOTS, id);
    }
    return this.vaultDirResolved;
  }

  private snapshotDir(asUid: string, sha: string): string {
    return nodePath().join(this.vaultDir(), asUid, sha);
  }

  private sidecarPath(asUid: string, sha: string): string {
    return nodePath().join(this.vaultDir(), asUid, `${sha}.json`);
  }

  /** Snapshots of one asset space whose folder is in place. */
  private async snapshotsOf(asUid: string): Promise<SnapshotSidecar[]> {
    assertSegment("asset space uid", asUid);
    const fsp = nodeFsPromises();
    const path = nodePath();
    const dir = path.join(this.vaultDir(), asUid);
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    const out: SnapshotSidecar[] = [];
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      const s = parseSidecar(
        await fsp.readFile(path.join(dir, n), "utf8").catch(() => null),
      );
      if (s === null || s.asUid !== asUid || `${s.sha}.json` !== n) continue;
      const st = await fsp.stat(path.join(dir, s.sha)).catch(() => null);
      if (st !== null && st.isDirectory()) out.push(s);
    }
    return out;
  }

  private async allSnapshots(): Promise<SnapshotSidecar[]> {
    const fsp = nodeFsPromises();
    const names = await fsp
      .readdir(this.vaultDir())
      .catch(() => [] as string[]);
    const out: SnapshotSidecar[] = [];
    for (const asUid of names) {
      if (!SEGMENT.test(asUid)) continue;
      out.push(...(await this.snapshotsOf(asUid)));
    }
    return out;
  }

  private async cloneTree(src: string, dst: string): Promise<void> {
    const fsp = nodeFsPromises();
    const platform =
      this.platformOverride ??
      (typeof process !== "undefined" ? process.platform : "");
    if (platform === "darwin") {
      try {
        await new Promise<void>((resolve, reject) => {
          nodeChildProcess().execFile("cp", ["-Rc", src, dst], (err) =>
            err
              ? reject(err instanceof Error ? err : new Error(String(err)))
              : resolve(),
          );
        });
        return;
      } catch {
        await fsp.rm(dst, { recursive: true, force: true });
      }
    }
    await fsp.cp(src, dst, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }

  /** Every regular file under `dir`; anything else (a link) refuses. */
  private async listTree(
    dir: string,
  ): Promise<Array<{ path: string; size: number }>> {
    const fsp = nodeFsPromises();
    const path = nodePath();
    const out: Array<{ path: string; size: number }> = [];
    const walk = async (abs: string, rel: string): Promise<void> => {
      for (const e of await fsp.readdir(abs, { withFileTypes: true })) {
        const childAbs = path.join(abs, e.name);
        const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) await walk(childAbs, childRel);
        else if (e.isFile())
          out.push({ path: childRel, size: (await fsp.stat(childAbs)).size });
        else
          throw new CacheWriteError(
            `"${childRel}" is not a regular file or directory`,
          );
      }
    };
    await walk(dir, "");
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** F6: the copy holds the same files and bytes as the source. */
  private async assertSameTree(
    source: string,
    copy: string,
  ): Promise<Array<{ path: string; size: number }>> {
    const fsp = nodeFsPromises();
    const path = nodePath();
    const a = await this.listTree(source);
    const b = await this.listTree(copy);
    if (a.length !== b.length || a.some((f, i) => f.path !== b[i].path)) {
      throw new CacheWriteError(
        `snapshot does not hold the same files as ${source} (${b.length} of ${a.length})`,
      );
    }
    for (const f of a) {
      const [x, y] = await Promise.all([
        fsp.readFile(path.join(source, f.path)),
        fsp.readFile(path.join(copy, f.path)),
      ]);
      if (!x.equals(y)) {
        throw new CacheWriteError(
          `snapshot of "${f.path}" differs from the folder`,
        );
      }
    }
    return a;
  }
}
