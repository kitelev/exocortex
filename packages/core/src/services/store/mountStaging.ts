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
  /** The mount took a stored revision: its mount base must be recorded (it may be older than the recorded one). */
  offline?: boolean;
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

/** One file of a folder that would be lost with it: not on the remote. */
export interface UnsentLocalChange {
  /** Tree-relative path, forward slashes. */
  path: string;
  /**
   * `edited` — a synced file whose blob differs from the base; `added` — a
   * synced file the base lacks; `deleted` — a base file the folder lacks;
   * `not-synced` — a file sync never sends (outside the allowlist) and no
   * complete stored revision of the repository holds as it is.
   */
  kind: "edited" | "added" | "deleted" | "not-synced";
}

/**
 * File names a removal never waits for: operating-system litter that no
 * repository carries (matched on the last path segment).
 */
export const REMOVAL_IGNORED_NAMES: ReadonlySet<string> = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

/**
 * What a removal of a mounted folder would lose (RFC daa1988f Ч2): every file
 * that has not reached the remote. No network — the remote is not read:
 *
 *   - a SYNCED file (the asset-mode allowlist, or the file-mode one of a file
 *     space) is compared with the BASE — the vault's watermark of the
 *     repository, or the manifest of a stored revision; base entries outside
 *     the allowlist are ignored. A file equal to a newer remote head but not
 *     to the base counts (the safe side — a sync clears it);
 *   - a file sync NEVER sends (`.local.`, `.conflict.`, a non-`.md` file of an
 *     asset space) is lost unless the remote holds it: it counts unless
 *     `remoteFiles` — the files of complete stored revisions of the
 *     repository — holds the same path with the same blob, or its name is in
 *     {@link REMOVAL_IGNORED_NAMES}.
 *
 * Sorted by path.
 */
export function unsentLocalChanges(params: {
  /** Every file of the folder with its git blob sha (hashed by the caller, file by file). */
  files: ReadonlyArray<{ path: string; blobSha: string }>;
  base: ReadonlyArray<{ path: string; blobSha: string }>;
  /** Files shown to be on the remote (complete stored revisions, remote trees). */
  remoteFiles?: ReadonlyArray<{ path: string; blobSha: string }>;
  fileMode: boolean;
}): UnsentLocalChange[] {
  const synced = (p: string): boolean =>
    params.fileMode ? isFileSpaceSyncablePath(p) : isSyncablePath(p);
  const base = new Map<string, string>();
  for (const e of params.base) {
    if (synced(e.path)) base.set(e.path, e.blobSha.toLowerCase());
  }
  const onRemote = new Set<string>();
  for (const e of params.remoteFiles ?? []) {
    onRemote.add(`${e.path}\0${e.blobSha.toLowerCase()}`);
  }
  const out: UnsentLocalChange[] = [];
  const seen = new Set<string>();
  for (const f of params.files) {
    if (!synced(f.path)) {
      const name = f.path.slice(f.path.lastIndexOf("/") + 1);
      if (REMOVAL_IGNORED_NAMES.has(name)) continue;
      const sha = f.blobSha.toLowerCase();
      if (!onRemote.has(`${f.path}\0${sha}`)) {
        out.push({ path: f.path, kind: "not-synced" });
      }
      continue;
    }
    seen.add(f.path);
    const baseSha = base.get(f.path);
    if (baseSha === undefined) {
      out.push({ path: f.path, kind: "added" });
      continue;
    }
    if (f.blobSha.toLowerCase() !== baseSha) {
      out.push({ path: f.path, kind: "edited" });
    }
  }
  for (const p of base.keys()) {
    if (!seen.has(p)) out.push({ path: p, kind: "deleted" });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}
