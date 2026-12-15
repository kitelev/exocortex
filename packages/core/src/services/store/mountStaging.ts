/**
 * Mounting an asset space through a staging folder (RFC daa1988f Ч1,
 * req 5822b8f4) — the platform-free half: the vault-relative paths of the
 * staging folder and the in-progress marker, the marker's shape, and the
 * watermark a mount records LAST.
 *
 * Both sync gates (CLI and plugin, D19) read the marker by these same paths:
 * while `<vault>/.exocortex/staging/<owner>/<repo>.json` exists the repository
 * is not fully materialised, and no deletion may be inferred for it.
 */

import { extractAssetUid } from "../sync/ChangeDetector";
import { gitBlobSha } from "../sync/gitBlobSha";
import {
  isFileSpaceSyncablePath,
  isSyncablePath,
  type Sha1Fn,
  type WatermarkFileEntry,
  type WatermarkRecord,
} from "../sync/syncTypes";

/** Vault-relative root of mount staging folders and markers. */
export const MOUNT_STAGING_ROOT = ".exocortex/staging";

/** Vault-relative staging folder of `owner/repo`. */
export function mountStagingPath(owner: string, repo: string): string {
  return `${MOUNT_STAGING_ROOT}/${owner}/${repo}`;
}

/** Vault-relative in-progress marker of `owner/repo`. */
export function mountMarkerPath(owner: string, repo: string): string {
  return `${MOUNT_STAGING_ROOT}/${owner}/${repo}.json`;
}

/** What a mount in progress records about itself. */
export interface MountMarker {
  version: 1;
  host: string;
  owner: string;
  repo: string;
  /** Full commit sha being mounted. */
  sha: string;
  /** Tree id of that commit. */
  treeId: string;
  /** Vault-relative mount folder the staging folder is renamed onto. */
  target: string;
  /** Watermark key of the repository (`owner/repo#branch`). */
  repoKey: string;
  startedAt: string;
  pid: number;
  /**
   * The watermark the mount records last, planned from the STAGED tree
   * before the rename (review of #4753, M1): recovery records exactly this,
   * never what the folder holds when recovery runs. Absent — the mount
   * replaces no watermark (none existed, or the folder is not the
   * repository's own).
   */
  watermark?: WatermarkRecord;
}

/** Parse a marker; `null` when the text is not one. */
export function parseMountMarker(text: string | null): MountMarker | null {
  if (text === null) return null;
  try {
    const m = JSON.parse(text) as Partial<MountMarker> | null;
    if (
      m === null ||
      typeof m !== "object" ||
      m.version !== 1 ||
      typeof m.host !== "string" ||
      typeof m.owner !== "string" ||
      typeof m.repo !== "string" ||
      typeof m.sha !== "string" ||
      typeof m.treeId !== "string" ||
      typeof m.target !== "string" ||
      typeof m.repoKey !== "string" ||
      (m.watermark !== undefined &&
        (m.watermark === null ||
          typeof m.watermark !== "object" ||
          typeof m.watermark.lastSyncedSha !== "string" ||
          !Array.isArray(m.watermark.files)))
    ) {
      return null;
    }
    return m as MountMarker;
  } catch {
    return null;
  }
}

/** One file of a mounted tree. */
export interface MountedTreeFile {
  /** Tree-relative path, forward slashes. */
  path: string;
  content: Uint8Array;
}

/**
 * The watermark a sync of the mounted revision would have written: the
 * commit, its tree id, and every syncable file of the tree ON DISK with its
 * git blob sha (and `exo__Asset_uid` of an asset). Built from the bytes that
 * were actually mounted, so it can never list a file the folder lacks — the
 * one shape of watermark that would make a sync infer a deletion.
 *
 * `previous` is the record being replaced: its space kind and host label
 * carry over (a file space keeps its file-mode allowlist); its pins do not —
 * the mounted tree is the new base.
 */
export async function watermarkForMountedTree(params: {
  sha: string;
  treeId: string;
  files: ReadonlyArray<MountedTreeFile>;
  previous: Pick<WatermarkRecord, "spaceKind" | "host"> | null;
  sha1: Sha1Fn;
}): Promise<WatermarkRecord> {
  const fileMode = params.previous?.spaceKind === "file";
  const decoder = new TextDecoder();
  const entries: WatermarkFileEntry[] = [];
  for (const f of params.files) {
    if (fileMode ? !isFileSpaceSyncablePath(f.path) : !isSyncablePath(f.path))
      continue;
    const blobSha = await gitBlobSha(f.content, params.sha1);
    const uid = fileMode
      ? undefined
      : extractAssetUid(decoder.decode(f.content));
    entries.push({
      path: f.path,
      blobSha,
      ...(uid !== undefined ? { uid } : {}),
    });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    lastSyncedSha: params.sha,
    rootTreeSha: params.treeId,
    files: entries,
    ...(params.previous?.spaceKind !== undefined
      ? { spaceKind: params.previous.spaceKind }
      : {}),
    ...(params.previous?.host !== undefined
      ? { host: params.previous.host }
      : {}),
  };
}
