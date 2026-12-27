/**
 * The copy of a profile (requirement d8949e7d): the effective set of its
 * `exo__Profile` resolved over the source vault, and the mount folders of that
 * set — and nothing else — cloned into the copy, owner-only.
 */
import { constants as fsConstants, promises as fsp } from "fs";
import { join } from "path";
import { CliProfileResolver, TS_FLOOR_ASSETSPACE_UIDS } from "../../services/CliProfileResolver.js";
import { registryVaultPath, resolveStoreRoot, storeContext } from "../../services/store/cliStore.js";

/** A build that cannot produce a copy; the profile answers 503 profile_unavailable. */
export class ProfileBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileBuildError";
  }
}

export interface CopyPlan {
  /** Every AssetSpace of the effective set, once: `owner/repo` of its mount folder, or `<uid> (floor, no folder)`; sorted. */
  effective: string[];
  /** Mount folders to copy, relative to the vault (`assetspaces/<owner>/<repo>`), sorted. */
  folders: string[];
}

/** A mount folder key of the resolver: exactly `assetspaces/<owner>/<repo>`. */
const MOUNT_FOLDER = /^assetspaces\/[^/]+\/[^/]+$/;

/**
 * Resolve the effective set of `exoProfile` over `source` (as `apply-profile`
 * does) and map it to mount folders that exist in the source. An AssetSpace of
 * the set without a mount folder refuses the build, except a floor AssetSpace.
 */
export async function planCopy(source: string, exoProfile: string): Promise<CopyPlan> {
  const warnings: string[] = [];
  const outcome = await new CliProfileResolver({ vaultPath: source, warn: (line) => void warnings.push(line) }).resolveFilter(exoProfile);
  if (outcome.outcome === "missing-profile") throw new ProfileBuildError(`the exo__Profile ${exoProfile} is not in the source`);
  if (outcome.outcome !== "engaged") {
    throw new ProfileBuildError(`the effective set of ${exoProfile} cannot be resolved (${outcome.outcome}${"reason" in outcome ? `: ${outcome.reason}` : ""})`);
  }
  const missing = outcome.result.untranslated.filter((uid) => !TS_FLOOR_ASSETSPACE_UIDS.has(uid));
  if (missing.length > 0) {
    throw new ProfileBuildError(`the AssetSpaces ${missing.join(", ")} of the effective set have no descriptor in the source`);
  }
  const foldersOf = new Map<string, string[]>();
  for (const [folder, uid] of outcome.result.folderMap) {
    if (!MOUNT_FOLDER.test(folder)) continue;
    const list = foldersOf.get(uid) ?? [];
    list.push(folder);
    foldersOf.set(uid, list);
  }
  const folders = new Set<string>();
  const names = new Set<string>();
  for (const uid of outcome.result.effective) {
    const mounted: string[] = [];
    for (const folder of foldersOf.get(uid) ?? []) {
      let stats;
      try {
        stats = await fsp.lstat(join(source, folder));
      } catch {
        continue; // not mounted in the source
      }
      if (stats.isDirectory()) {
        await assertNoLinkOnTheWay(source, folder);
        mounted.push(folder);
      }
    }
    if (mounted.length === 0) {
      if (TS_FLOOR_ASSETSPACE_UIDS.has(uid)) {
        names.add(`${uid} (floor, no folder)`);
        continue;
      }
      throw new ProfileBuildError(`the AssetSpace ${uid} of the effective set has no mount folder in the source`);
    }
    names.add(mounted.map((folder) => folder.slice("assetspaces/".length)).sort().join(" + "));
    for (const folder of mounted) folders.add(folder);
  }
  if (folders.size === 0) throw new ProfileBuildError(`the effective set of ${exoProfile} has no mount folder in the source`);
  return { effective: [...names].sort(), folders: [...folders].sort() };
}

/**
 * Refuse a mount folder reached through a symbolic link anywhere on its path
 * (`assetspaces`, `assetspaces/<owner>` or the folder itself): `lstat` sees only
 * the last component. `source` is a real path.
 */
async function assertNoLinkOnTheWay(source: string, folder: string): Promise<void> {
  const root = join(source, folder);
  let real: string;
  try {
    real = await fsp.realpath(root);
  } catch {
    throw new ProfileBuildError(`the mount folder ${folder} cannot be resolved`);
  }
  if (real !== root) throw new ProfileBuildError(`the source holds a symbolic link on the path of ${folder}`);
}

/** Files copied at once. */
const COPY_CONCURRENCY = 16;

/**
 * Copy `folders` of `source` into the vault `dest`: directories 0700, regular
 * files 0600 (an APFS clone where the file system offers one), entries whose
 * name starts with `.` skipped, other kinds of entries skipped; a symbolic link
 * anywhere refuses the copy; an aborted signal stops it between files. Returns
 * the number of files copied.
 */
export async function cloneFolders(source: string, folders: string[], dest: string, signal?: AbortSignal): Promise<number> {
  const stopIfAborted = (): void => {
    if (signal?.aborted === true) throw new ProfileBuildError("the copy was stopped: it took longer than its deadline");
  };
  await fsp.mkdir(dest, { recursive: true, mode: 0o700 });
  const files: Array<[string, string]> = [];
  const walk = async (from: string, to: string): Promise<void> => {
    await fsp.mkdir(to, { recursive: true, mode: 0o700 });
    for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
      stopIfAborted();
      if (entry.name.startsWith(".")) continue;
      const src = join(from, entry.name);
      if (entry.isSymbolicLink()) throw new ProfileBuildError(`the source holds a symbolic link: ${src.slice(source.length + 1)}`);
      if (entry.isDirectory()) await walk(src, join(to, entry.name));
      else if (entry.isFile()) files.push([src, join(to, entry.name)]);
    }
  };
  for (const folder of folders) {
    const root = join(source, folder);
    const stats = await fsp.lstat(root);
    if (stats.isSymbolicLink()) throw new ProfileBuildError(`the source holds a symbolic link: ${folder}`);
    await assertNoLinkOnTheWay(source, folder);
    await walk(root, join(dest, folder));
  }
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      stopIfAborted();
      const [src, to] = files[next++];
      // copyFile follows a link that replaced the file after the walk (a local writer of the source only): a known limit of req d8949e7d.
      await fsp.copyFile(src, to, fsConstants.COPYFILE_FICLONE);
      await fsp.chmod(to, 0o600);
    }
  };
  // Every worker ends before the copy does: a copy stopped by its deadline writes nothing after it rejected.
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(COPY_CONCURRENCY, files.length) }, worker));
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  return files.length;
}

/**
 * The audience of every source in the store of the server's HOME (requirement
 * 842520ce); a source that is not registered there stops the start.
 */
export async function sourceAudiences(sources: Map<string, string>, env: NodeJS.ProcessEnv = process.env): Promise<Map<string, string>> {
  const ctx = storeContext(resolveStoreRoot(undefined, env), undefined, env);
  const audiences = new Map<string, string>();
  for (const [profile, source] of sources) {
    const audience = await ctx.registry.audienceOf(registryVaultPath(source));
    if (audience === null) {
      throw new ProfileBuildError(`the source of profile "${profile}" (${source}) is not a vault of this server's store (${ctx.root}); bind it with exocortex store bind`);
    }
    audiences.set(profile, audience);
  }
  return audiences;
}
