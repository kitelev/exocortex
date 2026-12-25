/**
 * RFC daa1988f Ч2 — the removal check of a profile switch, shared by the CLI
 * (`apply-profile`) and the Obsidian plugin (Apply profile, desktop and
 * iPhone): before a switch removes a mount folder, every file of it is shown
 * to be on the remote as it is, or the whole switch is refused.
 *
 *   - a synced file is compared with the base — the vault's watermark of the
 *     repository, else the stored revision its mount base records — with no
 *     request; no base ⇒ refused;
 *   - a file sync never sends (not operating-system litter) must be shown to
 *     be on the remote as it is: by a complete stored revision; else, online
 *     and on GitHub only, by the remote tree of the base's commit, then — for
 *     paths still unproven — of the mount base's commit (at most two trees; a
 *     failed request or a truncated listing proves nothing);
 *   - a file that cannot be read and a symbolic link are never proven.
 *
 * Moved from the CLI's `CliApplyProfileService` without a change of
 * behaviour; the sentences of a refusal are the CLI's, and each surface names
 * its own commands through {@link RemovalWording}.
 */
import type { RestCommitTransport } from "../../infrastructure/github/restCommit";
import { gitBlobSha } from "../sync/gitBlobSha";
import { GITHUB_API_BASE } from "../sync/platformApiBase";
import type { RemoteRepository } from "../sync/remote/RemoteRepository";
import { GITHUB_HOST, SYNC_BRANCH } from "../sync/spaceSpecCore";
import type { MountBaseStorePort, Sha1Fn, WatermarkStorePort } from "../sync/syncTypes";
import { redactTokens } from "../sync/tokenRedaction";
import { unsentLocalChanges, type UnsentLocalChange } from "./mountStaging";
import type { RevisionManifest } from "./storeTypes";

/** Paths named in a refusal for unsent edits; the count names the rest. */
export const UNSENT_PATHS_SHOWN = 5;

/** A file of a mount folder a removal would lose. */
export interface RemovalLoss {
  path: string;
  kind: UnsentLocalChange["kind"] | "unreadable";
}

/** A folder read for the removal check. */
export interface HashedFolder {
  files: Array<{ path: string; blobSha: string }>;
  unreadable: string[];
  missing: boolean;
}

/** What the first removal check established, reused right before the removal. */
export interface RemovalCheck {
  base: ReadonlyArray<{ path: string; blobSha: string }>;
  fileMode: boolean;
  /** Files shown to be on the remote: complete stored revisions + remote trees read. */
  proven: Array<{ path: string; blobSha: string }>;
}

/**
 * Reads the blobs of one revision from the remote — paths and blob shas only,
 * never an archive or a blob.
 */
export interface RemovalRemoteTreeReader {
  /**
   * Every blob of the revision `sha` — a full commit sha, or an abbreviated
   * one that is first resolved. `treeId`, when known (a watermark records
   * it), saves the commit request. Throws on a failed request, a listing the
   * remote truncated, or an abbreviated sha that does not resolve to one
   * commit.
   */
  treeOf(sha: string, treeId?: string): Promise<Array<{ path: string; blobSha: string }>>;
}

/** One entry of a folder, as the platform lists it. */
export interface RemovalFolderEntry {
  name: string;
  /** `other` — a symbolic link, a special file: never read, never proven. */
  kind: "file" | "dir" | "other";
}

/** The platform's read of a vault folder (node fs in the CLI, `vault.adapter` in the plugin). */
export interface RemovalFolderPort {
  /**
   * Entries of the vault-relative folder `dir`; `null` when it does not exist.
   * Throws when it exists and cannot be read.
   */
  list(dir: string): Promise<RemovalFolderEntry[] | null>;
  /** The bytes of a vault-relative file; throws when it cannot be read. */
  readBytes(file: string): Promise<Uint8Array>;
}

/** What the removal check reads. */
export interface RemovalCheckPorts {
  watermarks: Pick<WatermarkStorePort, "get">;
  mountBases: Pick<MountBaseStorePort, "get">;
  /** Stored revisions of the vault's store; `[]` when there is no store. */
  storedManifests(): Promise<RevisionManifest[]>;
  folder: RemovalFolderPort;
  sha1: Sha1Fn;
  /** `null` — no remote is asked (offline, or no reader on this surface). */
  remoteTrees: ((owner: string, repo: string) => RemovalRemoteTreeReader) | null;
}

/** Why a folder may not be removed. */
export interface RemovalRefusal {
  /** `owner/repo`. */
  name: string;
  host: string;
  /** No watermark and no stored revision of the mount base. */
  noBase: boolean;
  losses: RemovalLoss[];
  remoteFailure: string | null;
}

/** The sentences of a refusal that name the surface's own commands. */
export interface RemovalWording {
  /** No base: what to do first. */
  syncFirst: string;
  /** Edited or added files: what to do first. */
  pushFirst: string;
  /** Files sync never sends: what to do. */
  notSynced: string;
  /** Further hints for files sync never sends on this host (offline, another host). */
  notSyncedExtra(host: string, name: string): string[];
}

/**
 * The GitHub reader of remote trees for the removal check: paths and blob
 * shas of one revision through the git data API (`remote`), an abbreviated
 * sha first resolved through the commits API (`transport`). Built for
 * github.com only, so the token of `transport` never leaves for another host.
 * Shared by the CLI and the plugin (desktop and iPhone).
 */
export function gitHubRemovalTreeReader(opts: {
  remote: Pick<RemoteRepository, "commit" | "listTree">;
  transport: RestCommitTransport;
  owner: string;
  repo: string;
  baseURL?: string;
}): RemovalRemoteTreeReader {
  const { remote, transport, owner, repo } = opts;
  const base = opts.baseURL ?? GITHUB_API_BASE;
  return {
    treeOf: async (sha, treeId) => {
      let tree = treeId ?? "";
      if (tree.length === 0) {
        let full = sha.toLowerCase();
        if (!/^[0-9a-f]{40}$/.test(full)) {
          // The git data API takes only a full sha; the commits API resolves
          // an abbreviated one (an ambiguous prefix fails the request).
          const resp = await transport({
            method: "GET",
            url: `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(full)}`,
          });
          const json = resp?.json as { sha?: unknown } | undefined;
          const got = typeof json?.sha === "string" ? json.sha.toLowerCase() : "";
          if (!/^[0-9a-f]{40}$/.test(got) || !got.startsWith(full)) {
            throw new Error(`the abbreviated commit ${sha} does not resolve to one commit of ${owner}/${repo}`);
          }
          full = got;
        }
        tree = (await remote.commit(full)).treeId;
      }
      return (await remote.listTree(tree)).map((e) => ({ path: e.path, blobSha: e.blobSha }));
    },
  };
}

/** Where a removal moves a mount folder before deleting it (vault-relative). */
export const REMOVING_ROOT = ".exocortex/removing";

/**
 * RFC daa1988f Ч2 (review r2 of the plugin PR-2) — where the plugin marks a
 * download in progress: `<root>/<owner>/<repo>.json`. The CLI's mount recovery
 * never reads it (its markers live under `.exocortex/staging/`); both sync
 * gates refuse the repository while it exists.
 */
export const PLUGIN_MOUNTS_ROOT = ".exocortex/plugin-mounts";

export function pluginMountMarkerPath(owner: string, repo: string): string {
  return `${PLUGIN_MOUNTS_ROOT}/${owner}/${repo}.json`;
}

/**
 * The state, pid and time a removal appends to a moved copy's name. Only the
 * TAIL of the name is read: a repository may itself be named `x.checked-y` or
 * `x.pending-y`.
 */
export const REMOVAL_TAIL = /\.(pending|checked)-(\d+)-(\d+)$/;

/** The moved copy of `owner/repo` in `state`, named for the remover `pid` at `time`. */
export function removalCopyPath(
  owner: string,
  repo: string,
  state: "pending" | "checked",
  pid: number,
  time: number,
): string {
  return `${REMOVING_ROOT}/${owner}/${repo}.${state}-${pid}-${time}`;
}

/** `assetspaces/<owner>/<repo>` → owner and repo (the derived mount folder). */
export function removalOwnerRepoOf(folderName: string): { owner: string; repo: string } {
  const parts = folderName.split("/").filter((s) => s.length > 0);
  return { owner: parts[parts.length - 2] ?? "", repo: parts[parts.length - 1] ?? "" };
}

/** Up to {@link UNSENT_PATHS_SHOWN} changes, then the count of the rest. */
export function describeRemovalLosses(changes: ReadonlyArray<RemovalLoss>): string {
  const shown = changes
    .slice(0, UNSENT_PATHS_SHOWN)
    .map((c) => `${c.path} (${c.kind})`)
    .join(", ");
  const rest = changes.length - UNSENT_PATHS_SHOWN;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/**
 * Every file of a vault-relative folder with its git blob sha — read and
 * hashed one at a time, never the folder in memory — and the paths that
 * could not be read: a symbolic link, a special file, an unreadable file or
 * directory. `missing` — the folder itself is gone.
 */
export async function hashRemovalFolder(
  folder: RemovalFolderPort,
  sha1: Sha1Fn,
  root: string,
): Promise<HashedFolder> {
  const files: Array<{ path: string; blobSha: string }> = [];
  const unreadable: string[] = [];
  const rel = (dir: string): string => (dir === root ? "." : dir.slice(root.length + 1));
  const stack = [root];
  for (;;) {
    const dir = stack.pop();
    if (dir === undefined) return { files, unreadable, missing: false };
    let entries: RemovalFolderEntry[] | null;
    try {
      entries = await folder.list(dir);
    } catch {
      entries = null;
      unreadable.push(rel(dir));
      continue;
    }
    if (entries === null) {
      if (dir === root) return { files: [], unreadable: [], missing: true };
      unreadable.push(rel(dir));
      continue;
    }
    for (const e of entries) {
      const path = `${dir}/${e.name}`;
      if (e.kind === "dir") {
        stack.push(path);
        continue;
      }
      if (e.kind !== "file") {
        unreadable.push(rel(path));
        continue;
      }
      try {
        files.push({ path: rel(path), blobSha: await gitBlobSha(await folder.readBytes(path), sha1) });
      } catch {
        unreadable.push(rel(path));
      }
    }
  }
}

/** What a removal of `hashed` would lose against `check`. A folder that is gone holds nothing. */
export function removalLossesOf(hashed: HashedFolder, check: RemovalCheck): RemovalLoss[] {
  if (hashed.missing) return [];
  const changes: RemovalLoss[] = unsentLocalChanges({
    files: hashed.files,
    base: check.base,
    remoteFiles: check.proven,
    fileMode: check.fileMode,
  });
  for (const p of hashed.unreadable) changes.push({ path: p, kind: "unreadable" });
  changes.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return changes;
}

/**
 * What a removal of the folder would lose, against `check`: its files as
 * they are now, never requesting anything.
 */
export async function removalFolderLosses(
  ports: Pick<RemovalCheckPorts, "folder" | "sha1">,
  folder: string,
  check: RemovalCheck,
): Promise<RemovalLoss[]> {
  return removalLossesOf(await hashRemovalFolder(ports.folder, ports.sha1, folder), check);
}

/**
 * Why `folderName` may not be removed (`refusal`), or the check that allows
 * it (`check`, kept for the recheck right before the removal). `host` is the
 * descriptor's host, lower-case.
 */
export async function checkRemoval(
  ports: RemovalCheckPorts,
  target: { folderName: string; host: string },
  opts: {
    /**
     * RFC daa1988f Ч2 (review r1 MEDIUM-2 of the plugin PR-2) — with no
     * watermark and no stored revision of the mount base, take the base from
     * the remote: the tree of the mount base's commit (GitHub, `remoteTrees`
     * wired). The plugin has no store, so without it a folder mounted and
     * never synced could not be removed while a sync is refused. A tree that
     * cannot be read is a refusal naming the read. The CLI does not pass it.
     */
    mountBaseTreeAsBase?: boolean;
  } = {},
): Promise<{ refusal: RemovalRefusal | null; check: RemovalCheck | null }> {
  const { folderName, host } = target;
  const { owner, repo } = removalOwnerRepoOf(folderName);
  const name = `${owner}/${repo}`;
  const repoKey = `${owner}/${repo}#${SYNC_BRANCH}`;
  const wm = await ports.watermarks.get(repoKey);
  // A watermark without a host is a GitHub one (the label is absent for
  // github.com); a watermark of another host is not this repository's base.
  const watermark = wm !== null && (wm.host ?? GITHUB_HOST).toLowerCase() === host ? wm : null;
  const fileMode = watermark?.spaceKind === "file";
  // Stored revisions of the repository: the base without a watermark, and —
  // the complete ones — the proof that a file sync never sends is on the
  // remote as it is.
  const stored = (await ports.storedManifests()).filter(
    (m) => m.host === host && m.owner === owner.toLowerCase() && m.repo === repo.toLowerCase(),
  );
  const mb = await ports.mountBases.get(repoKey).catch(() => null);
  const mountBase = mb !== null && mb.length >= 7 ? mb.toLowerCase() : null;
  let base: ReadonlyArray<{ path: string; blobSha: string }> | null = null;
  let baseRev: { sha: string; treeId?: string } | null = null;
  if (watermark !== null) {
    base = watermark.files;
    baseRev = {
      sha: watermark.lastSyncedSha,
      ...(watermark.rootTreeSha ? { treeId: watermark.rootTreeSha } : {}),
    };
  } else if (mountBase !== null) {
    // The mount base names one stored revision, or none (an ambiguous prefix
    // is no base).
    const hits = stored.filter((m) => m.sha.startsWith(mountBase));
    if (hits.length === 1) {
      base = hits[0].files;
      baseRev = { sha: hits[0].sha, ...(hits[0].treeId ? { treeId: hits[0].treeId } : {}) };
    }
  }
  let baseTree: Array<{ path: string; blobSha: string }> | null = null;
  if (
    (base === null || baseRev === null) &&
    opts.mountBaseTreeAsBase === true &&
    mountBase !== null &&
    ports.remoteTrees !== null &&
    host === GITHUB_HOST
  ) {
    try {
      baseTree = await ports.remoteTrees(owner, repo).treeOf(mountBase);
    } catch (err) {
      return {
        refusal: {
          name,
          host,
          noBase: true,
          losses: [],
          remoteFailure: `the tree of its mount base ${mountBase.slice(0, 12)} could not be read (${redactTokens(err instanceof Error ? err.message : String(err)).slice(0, 200)})`,
        },
        check: null,
      };
    }
    base = baseTree;
    baseRev = { sha: mountBase };
  }
  if (base === null || baseRev === null) {
    return {
      refusal: { name, host, noBase: true, losses: [], remoteFailure: null },
      check: null,
    };
  }
  const check: RemovalCheck = {
    base,
    fileMode,
    proven: [...stored.filter((m) => m.complete).flatMap((m) => m.files), ...(baseTree ?? [])],
  };
  const hashed = await hashRemovalFolder(ports.folder, ports.sha1, folderName);
  let losses = removalLossesOf(hashed, check);
  let remoteFailure: string | null = null;
  // Online and on GitHub only, the remote proves what the store did not —
  // lazily, at most two trees: the base's commit, then the mount base's.
  const unproven = (): boolean => losses.some((l) => l.kind === "not-synced");
  if (unproven() && ports.remoteTrees !== null && host === GITHUB_HOST) {
    const reader = ports.remoteTrees(owner, repo);
    const revisions: Array<{ sha: string; treeId?: string }> = [];
    // A base tree already read (the mount base's) is not read again.
    if (baseTree === null && (baseRev.sha.length >= 7 || (baseRev.treeId ?? "").length > 0)) revisions.push(baseRev);
    if (mountBase !== null && !baseRev.sha.toLowerCase().startsWith(mountBase)) {
      revisions.push({ sha: mountBase });
    }
    for (const rev of revisions) {
      if (!unproven()) break;
      try {
        check.proven.push(...(await reader.treeOf(rev.sha, rev.treeId)));
      } catch (err) {
        remoteFailure = `the remote tree of ${rev.sha.slice(0, 12)} could not be read (${redactTokens(err instanceof Error ? err.message : String(err)).slice(0, 200)})`;
        break;
      }
      losses = removalLossesOf(hashed, check);
    }
  }
  if (losses.length === 0) return { refusal: null, check };
  return { refusal: { name, host, noBase: false, losses, remoteFailure }, check: null };
}

/** The refusal as one line: `remove-refused: <owner/repo> …`. */
export function formatRemovalRefusal(refusal: RemovalRefusal, wording: RemovalWording): string {
  const { name, losses } = refusal;
  if (refusal.noBase) {
    if (refusal.remoteFailure !== null) {
      return `remove-refused: ${name} — no watermark, and ${refusal.remoteFailure}, so nothing shows it holds no unsent edits; ${wording.syncFirst}, or set a GitHub token if the repository is private and repeat the switch`;
    }
    return `remove-refused: ${name} — no watermark and no stored revision of its mount base, so nothing shows it holds no unsent edits; ${wording.syncFirst}`;
  }
  const kinds = new Set(losses.map((l) => l.kind));
  const hints: string[] = [];
  if (kinds.has("edited") || kinds.has("added")) hints.push(wording.pushFirst);
  if (kinds.has("deleted")) {
    const gone = losses.filter((l) => l.kind === "deleted").map((l) => l.path);
    hints.push(
      `a sync of the vault would DELETE ${gone.length === 1 ? gone[0] : `these ${gone.length} files`} on the remote too — restore ${gone.length === 1 ? "it" : "them"} first unless the deletion is meant`,
    );
  }
  if (kinds.has("not-synced")) {
    hints.push(wording.notSynced);
    hints.push(...wording.notSyncedExtra(refusal.host, name));
  }
  if (kinds.has("unreadable")) {
    hints.push("a file that cannot be read or a symbolic link is never shown to be on the remote");
  }
  if (refusal.remoteFailure !== null) hints.push(refusal.remoteFailure);
  return `remove-refused: ${name} holds ${losses.length} file(s) not on the remote: ${describeRemovalLosses(losses)}; ${hints.join("; ")}`;
}
