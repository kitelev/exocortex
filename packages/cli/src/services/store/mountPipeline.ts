/**
 * Mounting an asset space through the device store, a staging folder and the
 * vault's lock (RFC daa1988f Ч1, req 5822b8f4).
 *
 * Order — every step exists for a failure it closes:
 *   1. the target folder must be absent or empty (refused before any request);
 *   2. take the vault lock, the one `exosync sync|pull|push` take; finish or
 *      roll back any interrupted mount found under it;
 *   3. read the vault's watermark of the repository (it survives an unmount);
 *   4. get the files: a vault in the store resolves the ref to a full commit
 *      sha (branch head + commit — never an archive) and takes the revision
 *      from the store of its audience, downloading and storing it once on a
 *      miss; a vault outside the store downloads the archive as before, and
 *      resolves the full sha first only when step 3 found a watermark;
 *   5. write the in-progress marker — both sync gates skip the repository
 *      while it exists and infer no deletion for it;
 *   6. place the files in `<vault>/.exocortex/staging/<owner>/<repo>` (a
 *      copy-on-write clone of the stored tree, or the archive's bytes), then
 *      one rename onto the mount folder;
 *   7. LAST: the mount base, and — when step 3 found a watermark — that
 *      watermark replaced by the mounted revision, so a sync never reads the
 *      mounted files as local edits against a stale base;
 *   8. remove the marker, release the lock.
 *
 * A crash before 6's rename leaves no folder and an untouched watermark; a
 * crash after it leaves a marker that the next mount or `exosync` run
 * completes (under the lock every marker belongs to a process that is gone).
 */

import { existsSync, readdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  SYNC_BRANCH,
  isFullSha,
  mountMarkerPath,
  mountStagingPath,
  parseMountMarker,
  watermarkForMountedTree,
  type AssetSpaceStore,
  type MountBaseStorePort,
  type MountFile,
  type MountMarker,
  type MountedTreeFile,
  type RemoteRepository,
  type RevisionKey,
  type Sha1Fn,
  type WatermarkStorePort,
} from "@kitelev/exocortex-core";
import {
  fetchIntoStore,
  resolveRevision,
  type ResolvedRevision,
} from "./cliStore.js";
import { withVaultLock, type VaultLockOptions } from "./vaultLock.js";

/** Where a mount happens and what it may use. */
export interface MountPipelineContext {
  vaultPath: string;
  /** The vault's device-local ExoSync watermark store. */
  watermarkStore: WatermarkStorePort;
  /** The store of the vault's audience; `null` — the vault is outside the store. */
  store: AssetSpaceStore | null;
  mountBaseStore?: MountBaseStorePort;
  sha1: Sha1Fn;
  lock?: VaultLockOptions;
  /** Diagnostics (stderr). */
  log?: (line: string) => void;
}

export interface PipelineMountRequest {
  remote: RemoteRepository;
  host: string;
  owner: string;
  repo: string;
  ref: string;
  /** Absolute mount folder (inside the vault). */
  targetDir: string;
  maxBytes: number;
}

export interface PipelineMountResult {
  /** Commit sha mounted — full whenever it was resolved (store, stale watermark). */
  sha: string;
  fileCount: number;
  /** Files came from the store (a hit, or a miss stored first). */
  viaStore: boolean;
  /** An archive was downloaded. */
  downloaded: boolean;
  /** The vault's watermark of the repository was replaced by the mounted revision. */
  watermarkReplaced: boolean;
}

/** What {@link recoverInterruptedMounts} did with one marker. */
export interface MountRecovery {
  marker: string;
  action: "completed" | "rolled-back" | "dropped-unreadable";
}

function nonEmptyDir(p: string): boolean {
  try {
    return readdirSync(p).length > 0;
  } catch {
    return false;
  }
}

async function readTree(dir: string): Promise<MountedTreeFile[]> {
  const out: MountedTreeFile[] = [];
  const stack = [dir];
  for (;;) {
    const next = stack.pop();
    if (next === undefined) return out;
    for (const e of await fsp.readdir(next, { withFileTypes: true })) {
      const abs = join(next, e.name);
      if (e.isDirectory()) stack.push(abs);
      else if (e.isFile()) {
        const b = await fsp.readFile(abs);
        out.push({
          path: relative(dir, abs).split(sep).join("/"),
          content: new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
        });
      }
    }
  }
}

/** Remove `dir` and its parents up to (not including) `stop` while empty. */
async function pruneEmptyParents(dir: string, stop: string): Promise<void> {
  let cur = dir;
  while (cur.startsWith(stop + sep)) {
    try {
      await fsp.rmdir(cur);
    } catch {
      return;
    }
    cur = dirname(cur);
  }
}

/**
 * Step 7: the mount base always; the watermark only when the vault holds one
 * for the repository (otherwise the first sync takes its 3-way base from the
 * mount base, as before). Returns whether the watermark was replaced.
 */
async function recordMountedRevision(
  ctx: MountPipelineContext,
  marker: Pick<MountMarker, "sha" | "treeId" | "repoKey" | "target">,
): Promise<boolean> {
  const previous = await ctx.watermarkStore.get(marker.repoKey);
  let replaced = false;
  if (previous !== null) {
    if (!isFullSha(marker.sha)) {
      // Never written by this module: a watermark is found before the files
      // are fetched, and then the sha is resolved. Refuse rather than record
      // a base the engine cannot validate.
      throw new Error(
        `mount: ${marker.repoKey} has a watermark but the mounted commit "${marker.sha}" is not a full sha — refusing to record it`,
      );
    }
    const record = await watermarkForMountedTree({
      sha: marker.sha,
      treeId: marker.treeId,
      files: await readTree(join(ctx.vaultPath, marker.target)),
      previous,
      sha1: ctx.sha1,
    });
    await ctx.watermarkStore.set(marker.repoKey, record);
    replaced = true;
  }
  if (ctx.mountBaseStore !== undefined) {
    try {
      await ctx.mountBaseStore.set(marker.repoKey, marker.sha);
    } catch {
      /* best-effort, as at every mount: first-sync falls back to full-conflict */
    }
  }
  return replaced;
}

/**
 * Finish or roll back mounts interrupted on this vault. MUST run under the
 * vault lock: a live mount holds that lock for its whole run, so every marker
 * seen under it belongs to a process that is gone.
 */
export async function recoverInterruptedMounts(
  ctx: MountPipelineContext,
): Promise<MountRecovery[]> {
  const root = join(ctx.vaultPath, ".exocortex", "staging");
  const out: MountRecovery[] = [];
  let owners: string[];
  try {
    owners = (await fsp.readdir(root, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return out;
  }
  for (const owner of owners) {
    for (const e of await fsp.readdir(join(root, owner), {
      withFileTypes: true,
    })) {
      if (!e.isFile() || !e.name.endsWith(".json")) continue;
      const repo = e.name.slice(0, -".json".length);
      const markerAbs = join(ctx.vaultPath, mountMarkerPath(owner, repo));
      const stagingAbs = join(ctx.vaultPath, mountStagingPath(owner, repo));
      const marker = parseMountMarker(
        await fsp.readFile(markerAbs, "utf8").catch(() => null),
      );
      if (marker === null) {
        await fsp.rm(stagingAbs, { recursive: true, force: true });
        await fsp.rm(markerAbs, { force: true });
        out.push({ marker: `${owner}/${repo}`, action: "dropped-unreadable" });
        continue;
      }
      const targetAbs = join(ctx.vaultPath, marker.target);
      if (!existsSync(stagingAbs) && nonEmptyDir(targetAbs)) {
        // The rename happened; the watermark step may not have.
        await recordMountedRevision(ctx, marker);
        await fsp.rm(markerAbs, { force: true });
        out.push({ marker: `${owner}/${repo}`, action: "completed" });
      } else {
        await fsp.rm(stagingAbs, { recursive: true, force: true });
        await fsp.rm(markerAbs, { force: true });
        out.push({ marker: `${owner}/${repo}`, action: "rolled-back" });
      }
    }
    await pruneEmptyParents(
      join(root, owner),
      join(ctx.vaultPath, ".exocortex"),
    );
  }
  for (const r of out)
    ctx.log?.(`[mount] interrupted mount of ${r.marker}: ${r.action}`);
  return out;
}

/** Mount one asset space through staging (module doc for the order). */
export async function mountThroughStaging(
  ctx: MountPipelineContext,
  req: PipelineMountRequest,
): Promise<PipelineMountResult> {
  const assertTargetFree = (): void => {
    if (existsSync(req.targetDir) && readdirSync(req.targetDir).length > 0) {
      throw new Error(
        `pullAssetSpace: target ${req.targetDir} exists и not empty — refusing к overwrite`,
      );
    }
  };
  assertTargetFree();
  const targetRel = relative(ctx.vaultPath, req.targetDir).split(sep).join("/");
  if (targetRel.length === 0 || targetRel.startsWith("..")) {
    throw new Error(
      `mount: target ${req.targetDir} is not inside the vault ${ctx.vaultPath}`,
    );
  }
  const repoKey = `${req.owner}/${req.repo}#${SYNC_BRANCH}`;

  return withVaultLock(
    ctx.vaultPath,
    `mount ${req.owner}/${req.repo}`,
    async () => {
      await recoverInterruptedMounts(ctx);
      assertTargetFree();
      const previous = await ctx.watermarkStore.get(repoKey);

      // Step 4 — the files (nothing is written into the vault yet).
      let resolved: ResolvedRevision | null = null;
      let archiveFiles: MountFile[] | null = null;
      let viaStore = false;
      let downloaded = false;
      if (ctx.store !== null) {
        resolved = await resolveRevision(req.remote, req.ref);
        const fetched = await fetchIntoStore({
          store: ctx.store,
          remote: req.remote,
          host: req.host,
          owner: req.owner,
          repo: req.repo,
          ref: resolved.sha,
          maxBytes: req.maxBytes,
          resolved,
        });
        viaStore = true;
        downloaded = fetched.downloaded;
      } else {
        if (previous !== null)
          resolved = await resolveRevision(req.remote, req.ref);
        const archive = await req.remote.archive(resolved?.sha ?? req.ref, {
          maxBytes: req.maxBytes,
        });
        downloaded = true;
        archiveFiles = archive.files;
        if (resolved === null)
          resolved = { sha: archive.commitSha.toLowerCase(), treeId: "" };
      }

      // Step 5 — the marker; from here the gates skip the repository.
      const markerAbs = join(
        ctx.vaultPath,
        mountMarkerPath(req.owner, req.repo),
      );
      const stagingAbs = join(
        ctx.vaultPath,
        mountStagingPath(req.owner, req.repo),
      );
      const marker: MountMarker = {
        version: 1,
        host: req.host,
        owner: req.owner,
        repo: req.repo,
        sha: resolved.sha,
        treeId: resolved.treeId,
        target: targetRel,
        repoKey,
        startedAt: new Date().toISOString(),
        pid: process.pid,
      };
      await fsp.mkdir(dirname(markerAbs), { recursive: true });
      await fsp.writeFile(markerAbs, JSON.stringify(marker, null, 2));

      // Step 6 — staging, then one rename.
      let fileCount = 0;
      try {
        await fsp.rm(stagingAbs, { recursive: true, force: true });
        if (ctx.store !== null) {
          const key: RevisionKey = {
            host: req.host,
            owner: req.owner,
            repo: req.repo,
            sha: resolved.sha,
          };
          fileCount = (await ctx.store.materialize(key, stagingAbs)).fileCount;
        } else {
          await fsp.mkdir(stagingAbs, { recursive: true });
          for (const f of archiveFiles ?? []) {
            const abs = join(stagingAbs, f.relPath);
            if (!abs.startsWith(stagingAbs + sep)) {
              throw new Error(
                `pullAssetSpace: zip-slip detected for entry "${f.relPath}"`,
              );
            }
            await fsp.mkdir(dirname(abs), { recursive: true });
            await fsp.writeFile(abs, f.content);
            fileCount++;
          }
        }
        await fsp.mkdir(dirname(req.targetDir), { recursive: true });
        if (existsSync(req.targetDir)) await fsp.rmdir(req.targetDir);
        await fsp.rename(stagingAbs, req.targetDir);
      } catch (err) {
        // Nothing reached the mount folder: roll the staging back and drop
        // the marker — the watermark was never touched.
        await fsp.rm(stagingAbs, { recursive: true, force: true });
        await fsp.rm(markerAbs, { force: true });
        await pruneEmptyParents(
          dirname(markerAbs),
          join(ctx.vaultPath, ".exocortex"),
        );
        throw err;
      }

      // Step 7 — last.
      const watermarkReplaced = await recordMountedRevision(ctx, marker);
      await fsp.rm(markerAbs, { force: true });
      await pruneEmptyParents(
        dirname(markerAbs),
        join(ctx.vaultPath, ".exocortex"),
      );
      return {
        sha: resolved.sha,
        fileCount,
        viaStore,
        downloaded,
        watermarkReplaced,
      };
    },
    ctx.lock,
  );
}
