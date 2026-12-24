/**
 * Mounting an asset space through the device store, a staging folder and the
 * vault's lock (RFC daa1988f Ч1, req 5822b8f4).
 *
 * Order — every step exists for a failure it closes:
 *   1. the target folder must be absent or empty, and the repository's
 *      audience rule must allow the vault (req f4d7a278 — one check for the
 *      store, network and offline paths of step 4) — both refused before the
 *      lock and before any request;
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
  parkedPathFor,
  mountStagingPath,
  parseMountMarker,
  watermarkForMountedTree,
  type AssetSpaceStore,
  StoreRevisionBusyError,
  type MountBaseStorePort,
  type MountFile,
  type RevisionManifest,
  type MountMarker,
  type MountedTreeFile,
  type RemoteRepository,
  type RevisionKey,
  type Sha1Fn,
  type WatermarkRecord,
  type WatermarkStorePort,
} from "@kitelev/exocortex-core";
import {
  fetchIntoStore,
  resolveRevision,
  type ResolvedRevision,
} from "./cliStore.js";
import { withVaultLock, type VaultLockOptions } from "./vaultLock.js";

/**
 * The repository audience rule of the vault (RFC a9bfd970 §7 L12, req
 * f4d7a278): `check` throws when `host/owner/repo` may not be mounted into
 * the vault. A port, so a pipeline moved into core carries it.
 */
export interface MountAudienceGate {
  check(host: string, owner: string, repo: string): Promise<void>;
}

/** Where a mount happens and what it may use. */
export interface MountPipelineContext {
  vaultPath: string;
  /** The vault's device-local ExoSync watermark store. */
  watermarkStore: WatermarkStorePort;
  /** The store of the vault's audience; `null` — the vault is outside the store. */
  store: AssetSpaceStore | null;
  /**
   * The audience rule every mount checks first; a mount without it refuses
   * (an unchecked rule is never "no rule"). Recovery does not need it.
   */
  audienceGate?: MountAudienceGate;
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
  /**
   * RFC daa1988f Ч2 — no network at all: the revision comes from the store,
   * chosen by {@link chooseOfflineRevision}; the remote is never asked
   * (no branch head, no commit, no archive). `ref` is not used.
   */
  offline?: boolean;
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
  action: "completed" | "rolled-back" | "dropped-unreadable" | "failed";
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
  marker: Pick<MountMarker, "sha" | "repoKey" | "watermark">,
): Promise<boolean> {
  let replaced = false;
  if (marker.watermark !== undefined) {
    await ctx.watermarkStore.set(marker.repoKey, marker.watermark);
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
 * The watermark a mount will record, from the staged tree — or `undefined`
 * when it must keep the vault's record: there is none (the first sync then
 * takes its base from the mount base), the target is not the repository's own
 * folder (a `--folder` mount beside the materialized one — replacing would
 * make the next sync read the real folder against a foreign base), or a
 * parked copy of the repository holds its own edits.
 */
async function plannedWatermark(
  ctx: MountPipelineContext,
  marker: MountMarker,
  previous: WatermarkRecord | null,
  stagingAbs: string,
): Promise<WatermarkRecord | undefined> {
  if (previous === null) return undefined;
  const own = `assetspaces/${marker.owner}/${marker.repo}`;
  if (marker.target !== own) {
    ctx.log?.(
      `[mount] watermark of ${marker.repoKey} kept: mounted into ${marker.target}, not the repository's own folder ${own}`,
    );
    return undefined;
  }
  if (existsSync(join(ctx.vaultPath, parkedPathFor(own)))) {
    ctx.log?.(
      `[mount] watermark of ${marker.repoKey} kept: a parked copy of the repository holds its own base`,
    );
    return undefined;
  }
  if (!isFullSha(marker.sha)) {
    throw new Error(
      `mount: ${marker.repoKey} has a watermark but the mounted commit "${marker.sha}" is not a full sha — refusing to record it`,
    );
  }
  return watermarkForMountedTree({
    sha: marker.sha,
    treeId: marker.treeId,
    files: await readTree(stagingAbs),
    previous,
    sha1: ctx.sha1,
  });
}

/** An offline mount (or switch) cannot be served from the store. */
export class OfflineMountError extends Error {
  constructor(readonly repo: string, readonly reason: string) {
    super(`offline: ${repo} — ${reason}`);
    this.name = "OfflineMountError";
  }
}

/** The revision an offline mount places, and why that one. */
export interface OfflineRevision {
  sha: string;
  treeId: string;
  /** `watermark` / `mount-base` — the vault's own record; `newest` — most recently stored. */
  chosenBy: "watermark" | "mount-base" | "newest";
}

/**
 * RFC daa1988f Ч2 — the revision of `host/owner/repo` an offline mount takes,
 * with no network request: the commit the vault's watermark records, when the
 * store holds it complete; else the commit its mount base records (a short
 * sha of an anonymous tarball matches one stored revision by prefix); else the
 * most recently stored complete revision. A vault that holds neither a
 * watermark nor a mount base of the repository is refused: that record is
 * what stands in for the token's access check offline (this vault mounted or
 * synced the repository before; both records survive an unmount).
 *
 * @throws {OfflineMountError} naming the repository and the reason.
 */
export async function chooseOfflineRevision(params: {
  store: AssetSpaceStore | null;
  watermarkStore: WatermarkStorePort;
  mountBaseStore?: MountBaseStorePort;
  host: string;
  owner: string;
  repo: string;
}): Promise<OfflineRevision> {
  const { host, owner, repo } = params;
  const name = `${host}/${owner}/${repo}`;
  if (params.store === null) {
    throw new OfflineMountError(
      name,
      "the vault is not registered in the device store, so nothing can be mounted without the network",
    );
  }
  const repoKey = `${owner}/${repo}#${SYNC_BRANCH}`;
  const wm = await params.watermarkStore.get(repoKey);
  // A record written for another host is not a record of this repository.
  const watermark =
    wm !== null && (wm.host === undefined || wm.host.toLowerCase() === host)
      ? wm
      : null;
  const mountBase =
    params.mountBaseStore !== undefined
      ? await params.mountBaseStore.get(repoKey).catch(() => null)
      : null;
  if (watermark === null && mountBase === null) {
    throw new OfflineMountError(
      name,
      "this vault holds neither a watermark nor a mount base of the repository; mount it once with the network",
    );
  }
  const lc = (x: string): string => x.toLowerCase();
  const complete: RevisionManifest[] = (await params.store.listManifests())
    .filter(
      (m) =>
        m.complete &&
        m.host === lc(host) &&
        m.owner === lc(owner) &&
        m.repo === lc(repo),
    )
    .sort((a, b) =>
      a.storedAt < b.storedAt ? 1 : a.storedAt > b.storedAt ? -1 : 0,
    );
  const pick = (
    m: RevisionManifest,
    chosenBy: OfflineRevision["chosenBy"],
  ): OfflineRevision => ({ sha: m.sha, treeId: m.treeId, chosenBy });
  if (watermark !== null) {
    const hit = complete.find((m) => m.sha === lc(watermark.lastSyncedSha));
    if (hit !== undefined) return pick(hit, "watermark");
  }
  if (mountBase !== null && mountBase.length >= 7) {
    const hits = complete.filter((m) => m.sha.startsWith(lc(mountBase)));
    if (hits.length === 1) return pick(hits[0], "mount-base");
  }
  if (complete.length > 0) return pick(complete[0], "newest");
  throw new OfflineMountError(
    name,
    "the store holds no complete revision of the repository",
  );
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
      try {
        if (!existsSync(stagingAbs) && nonEmptyDir(targetAbs)) {
          // The rename happened; the watermark step may not have. The record
          // was planned from the staged tree before the rename.
          await recordMountedRevision(ctx, marker);
          await fsp.rm(markerAbs, { force: true });
          out.push({ marker: `${owner}/${repo}`, action: "completed" });
        } else {
          await fsp.rm(stagingAbs, { recursive: true, force: true });
          await fsp.rm(markerAbs, { force: true });
          out.push({ marker: `${owner}/${repo}`, action: "rolled-back" });
        }
      } catch (err) {
        // The marker stays: the sync gates keep skipping the repository.
        out.push({ marker: `${owner}/${repo}`, action: "failed" });
        ctx.log?.(
          `[mount] interrupted mount of ${owner}/${repo}: recovery failed (${err instanceof Error ? err.message : String(err)}); the repository stays skipped`,
        );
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
  // L12 (req f4d7a278) — before the lock and any request, the same for the
  // store, network and offline paths below: a vault outside the store has no
  // audience, so the archive path is no way around the rule.
  if (ctx.audienceGate === undefined) {
    throw new Error(
      `mount: ${req.owner}/${req.repo}: no repository audience rule is wired into this mount — refusing`,
    );
  }
  const gate = ctx.audienceGate;
  await gate.check(req.host, req.owner, req.repo);

  return withVaultLock(
    ctx.vaultPath,
    `mount ${req.owner}/${req.repo}`,
    async () => {
      await recoverInterruptedMounts(ctx);
      assertTargetFree();
      // A declaration made while this mount waited for the lock applies to
      // it too (reads only; still before any request).
      await gate.check(req.host, req.owner, req.repo); // again, under the lock
      const previous = await ctx.watermarkStore.get(repoKey);

      // Step 4 — the files (nothing is written into the vault yet).
      let resolved: ResolvedRevision | null = null;
      let archiveFiles: MountFile[] | null = null;
      let viaStore = false;
      let downloaded = false;
      if (req.offline === true) {
        // RFC daa1988f Ч2 — the store only; the remote is never asked.
        const chosen = await chooseOfflineRevision({
          store: ctx.store,
          watermarkStore: ctx.watermarkStore,
          ...(ctx.mountBaseStore !== undefined
            ? { mountBaseStore: ctx.mountBaseStore }
            : {}),
          host: req.host,
          owner: req.owner,
          repo: req.repo,
        });
        resolved = { sha: chosen.sha, treeId: chosen.treeId };
        viaStore = true;
        ctx.log?.(
          `[mount] offline: ${req.owner}/${req.repo}@${chosen.sha.slice(0, 12)} from the store (${chosen.chosenBy})`,
        );
        if (chosen.chosenBy !== "watermark") {
          ctx.log?.(
            `[mount] warning: ${req.owner}/${req.repo}@${chosen.sha.slice(0, 12)} is ${chosen.chosenBy === "mount-base" ? "the revision the vault's mount base records" : "the most recently stored revision"}, not the one its watermark records — the copy may be older than the remote; run \`exocortex-cli exosync sync\` once online`,
          );
        }
      } else if (ctx.store !== null) {
        resolved = await resolveRevision(req.remote, req.ref);
        try {
          // A revision held incomplete (stored from a vault folder) is
          // replaced with the complete one here (req 842520ce).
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
        } catch (err) {
          if (!(err instanceof StoreRevisionBusyError)) throw err;
          // RFC daa1988f Ч2 — another live process reads the incomplete
          // revision, so it is not replaced: the mount takes the archive and
          // stores nothing, as before the store could upgrade a revision.
          const archive = await req.remote.archive(resolved.sha, {
            maxBytes: req.maxBytes,
          });
          archiveFiles = archive.files;
          downloaded = true;
          ctx.log?.(
            `[mount] ${req.owner}/${req.repo}@${resolved.sha.slice(0, 12)}: the store holds this revision incomplete and another process reads it — mounting from the archive without storing it`,
          );
        }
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
        if (viaStore && ctx.store !== null) {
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
        const planned = await plannedWatermark(
          ctx,
          marker,
          previous,
          stagingAbs,
        );
        if (planned !== undefined) {
          marker.watermark = planned;
          const tmpMarker = `${markerAbs}.${process.pid}.tmp`;
          await fsp.writeFile(tmpMarker, JSON.stringify(marker));
          await fsp.rename(tmpMarker, markerAbs);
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
