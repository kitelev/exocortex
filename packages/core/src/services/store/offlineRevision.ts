/**
 * RFC daa1988f Ч2 — which stored revision an offline mount places. Shared by
 * the CLI's `apply-profile --offline` (requirement afc17753) and the plugin's
 * "Apply profile offline" (requirement 41822a31); moved from the CLI's mount
 * pipeline unchanged.
 */
import type { MountBaseStorePort, WatermarkStorePort } from "../sync/syncTypes";
import { SYNC_BRANCH } from "../sync/spaceSpecCore";
import type { AssetSpaceStore } from "./AssetSpaceStore";
import type { RevisionManifest } from "./storeTypes";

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
