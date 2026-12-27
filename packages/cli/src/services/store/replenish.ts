/**
 * Filling the device store from a sync (RFC daa1988f Ч1 «Пополнение», req
 * 5822b8f4): after `exosync pull|sync` leaves a repository at its watermark
 * with no local change, the vault folder IS that revision for every synced
 * file — the store keeps it by a copy-on-write clone of the folder, so the
 * next vault of the same audience mounts it without a download.
 *
 * The folder is accepted only when its synced files equal the watermark
 * exactly (same paths, same blob shas). Files outside the synced set were
 * not checked against the remote, so such a revision is stored with
 * `complete: false`. Best-effort: a failure here never fails the sync.
 */

import { join } from "node:path";
import {
  DEFAULT_STORE_HOST,
  formatRevisionKey,
  isFullSha,
  type AssetSpaceStore,
  type ManifestFile,
  type RepoSyncResult,
  type SyncRepoSpec,
  type WatermarkRecord,
  type WatermarkStorePort,
} from "@kitelev/exocortex-core";

/** True when the folder's synced files are exactly the watermark's. */
export function folderMatchesWatermark(
  files: ReadonlyArray<ManifestFile>,
  record: WatermarkRecord,
): boolean {
  // Every file of the folder counts — not only the synced ones: a file
  // outside the synced set (an attachment, a conflict copy, `.DS_Store`) was
  // never compared with the remote, so its presence makes the folder dirty.
  const synced = new Map(files.map((f) => [f.path, f.blobSha]));
  if (synced.size !== record.files.length) return false;
  for (const f of record.files) {
    if (synced.get(f.path) !== f.blobSha) return false;
  }
  return true;
}

export interface ReplenishOutcome {
  stored: string[];
  /** Revisions skipped because the folder differs from the watermark. */
  dirty: string[];
  failed: string[];
  /**
   * Repositories declared for audiences other than the store's (req
   * f4d7a278) — never stored here.
   */
  refused: string[];
}

export async function replenishStoreAfterSync(params: {
  vaultPath: string;
  store: AssetSpaceStore;
  specs: ReadonlyArray<SyncRepoSpec>;
  results: ReadonlyArray<RepoSyncResult>;
  watermarkStore: WatermarkStorePort;
  /**
   * Req f4d7a278 — whether the store's audience may hold `host/owner/repo`;
   * `false` skips it into `refused`. Absent — every repository may.
   */
  allows?: (host: string, owner: string, repo: string) => boolean;
}): Promise<ReplenishOutcome> {
  const out: ReplenishOutcome = {
    stored: [],
    dirty: [],
    failed: [],
    refused: [],
  };
  const synced = new Set(
    params.results.filter((r) => r.status === "synced").map((r) => r.repoKey),
  );
  for (const spec of params.specs) {
    if (!synced.has(spec.repoKey) || spec.spaceKind === "file") continue;
    try {
      const record = await params.watermarkStore.get(spec.repoKey);
      if (
        record === null ||
        !isFullSha(record.lastSyncedSha) ||
        (record.pinnedPaths?.length ?? 0) > 0
      )
        continue;
      const key = {
        host: record.host ?? spec.host ?? DEFAULT_STORE_HOST,
        owner: spec.owner,
        repo: spec.repo,
        sha: record.lastSyncedSha,
      };
      if (
        params.allows !== undefined &&
        !params.allows(key.host, key.owner, key.repo)
      ) {
        out.refused.push(spec.repoKey);
        continue;
      }
      if (await params.store.has(key)) continue;
      const res = await params.store.putDirectory(
        key,
        join(params.vaultPath, spec.localPath),
        { treeId: record.rootTreeSha, complete: false, source: "vault" },
        (files) => folderMatchesWatermark(files, record),
      );
      if (res === null) out.dirty.push(formatRevisionKey(key));
      else if (res.created) out.stored.push(formatRevisionKey(key));
    } catch {
      out.failed.push(spec.repoKey);
    }
  }
  return out;
}
