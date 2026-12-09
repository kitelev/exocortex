/**
 * The remote-repository port of ExoSync (req 8523b2d5, RFC abf58840 §Ч1).
 *
 * Every sync consumer talks to the remote through this interface instead of
 * calling the GitHub Git Data helpers directly; the GitHub path sits behind
 * it unchanged ({@link GitHubRemoteRepository}), and a second provider
 * (GitLab, RFC phases 3–4) plugs in beside it.
 *
 * One instance addresses ONE repository. The transport it rides on — with the
 * engine's rate-limit backoff and timing decorators already applied — is the
 * caller's: the port changes WHAT is asked, never how a request travels.
 *
 * ⛔ Error classification lives here, in the provider: a consumer asks
 * {@link RemoteRepository.classify} instead of matching provider-specific text
 * (`GitHub request … → HTTP 422 … git/refs`). The thrown error itself is the
 * transport's, untouched — its message reaches users and logs as before.
 */

import type { CommitFileContent } from "../../../infrastructure/github/restCommit";
import type { MountFile } from "../../assetspace/AssetSpaceMount";

/**
 * One blob of a revision tree — the shape the sync engine already diffs
 * (`size` present when the provider reports it, {@link RemoteCaps.treeEntrySize}).
 */
export type { RemoteTreeEntry } from "../githubRepoReader";
import type { RemoteTreeEntry } from "../githubRepoReader";

/** A commit as the sync engine needs it. */
export interface RemoteCommit {
  sha: string;
  parents: string[];
  /**
   * The id {@link RemoteRepository.listTree} takes for this revision. GitHub:
   * the content-addressed tree SHA, which the watermark records and D22
   * compares ({@link RemoteCaps.realTreeId}). A provider without tree ids
   * answers the commit SHA itself (RFC abf58840, decision tree-id).
   */
  treeId: string;
}

/** Options of {@link RemoteRepository.archive}. */
export interface ArchiveOptions {
  /** Refuse an archive larger than this many bytes, before it is parsed. */
  maxBytes?: number;
}

/** A revision archive: the commit it was taken at plus its files. */
export interface RemoteArchive {
  commitSha: string;
  /**
   * The revision's files, wrapper-stripped and zip-slip checked by the mount
   * core (links and `..` segments are refused before anything reaches here).
   */
  files: MountFile[];
}

export interface CommitBatchParams {
  branch: string;
  /**
   * The branch head this sync cycle read before computing the batch. Informs
   * providers whose write API checks per path against a known revision
   * (GitLab `last_commit_id`); GitHub does not use it.
   */
  examinedHead?: string;
  /**
   * The tree of {@link examinedHead} (path → blob SHA) when the caller already
   * read it this iteration. A provider whose write API tells creating a file
   * from updating one (GitLab `create` / `update`) decides from it; absent ⇒
   * that provider reads the tree itself. GitHub does not use it.
   */
  headTree?: ReadonlyMap<string, string>;
  /**
   * Compare-and-swap: refuse to commit when the branch head is no longer this
   * SHA (GitHub: `expectedHeadSha` of the 4-call chain). Absent ⇒ no check —
   * the historical behaviour of the main push loop. A provider without a
   * branch compare-and-swap (GitLab) guards per path instead: every touched
   * path must still be as it was at this SHA (RFC abf58840 §Ч2 «Outbox»).
   */
  requireHead?: string;
  /** Repo-relative path → content (UTF-8 text, or a base64 binary payload). */
  writes: Map<string, CommitFileContent>;
  /** Repo-relative paths deleted in the same commit. */
  deletions?: readonly string[];
  message: string;
}

/**
 * What a failed remote call means for the caller.
 *
 * - `race` — the branch moved under the write; re-read and retry (D16).
 * - `rejected` — the server refused the content itself; retrying the same
 *   batch cannot succeed.
 * - `rate-limit` — throttled; wait and retry.
 * - `auth` — the credential is missing, expired or not allowed to read.
 * - `read-only` — the credential reads but may not write.
 * - `ref-not-found` — the branch (or the repository behind it) is not visible.
 * - `commit-unknown` — the remote does not know the commit.
 * - `not-found` — some other addressed object is absent.
 * - `fatal` — anything else (network, 5xx, malformed answer).
 */
export type RemoteErrorKind =
  | "race"
  | "rejected"
  | "rate-limit"
  | "auth"
  | "read-only"
  | "ref-not-found"
  | "commit-unknown"
  | "not-found"
  | "fatal";

/** Provider capability flags. */
export interface RemoteCaps {
  /** `RemoteCommit.treeId` is a content-addressed tree id (D22 can compare it). */
  realTreeId: boolean;
  /** `listTree` entries carry the blob size. */
  treeEntrySize: boolean;
  /** The server refuses to create an empty tree. */
  emptyTreeRejected: boolean;
  /** Conditional reads by ETag are honoured. */
  etag: boolean;
  /**
   * A write can be made conditional on the branch head as a whole
   * (`requireHead` is a compare-and-swap of the ref). False ⇒ the provider
   * guards per path only, and a concurrent commit can land between its check
   * and its commit (GitLab, RFC abf58840 «Риски»): a caller that relies on
   * `requireHead` must look at the new commit's parent itself.
   */
  branchCompareAndSwap: boolean;
}

export interface RemoteRepository {
  readonly caps: RemoteCaps;
  /**
   * What a `ref-not-found` failure means on this platform, appended to the
   * unit's error. Absent ⇒ the GitHub wording ({@link REF_NOT_FOUND_HINT}).
   */
  readonly refNotFoundHint?: string;
  /** The head commit SHA of `branch`. A missing branch throws (`ref-not-found`). */
  headSha(branch: string): Promise<string>;
  commit(sha: string): Promise<RemoteCommit>;
  /**
   * Every blob of the revision whose `treeId` is given — all of them or a
   * throw: a listing the server truncated is refused, never returned partial
   * (a provider that pages does so inside).
   */
  listTree(treeId: string): Promise<RemoteTreeEntry[]>;
  blobText(blobSha: string): Promise<string>;
  blobBytes(blobSha: string): Promise<Uint8Array>;
  /** The blob SHA of `path` at `commitSha`; absent path throws (`not-found`). */
  blobIdAt(path: string, commitSha: string): Promise<string>;
  /** Commits on `head`'s history that touched `path`, newest first, at most `limit`. */
  pathHistory(path: string, head: string, limit: number): Promise<string[]>;
  /**
   * Walk the first-parent chain from `head` (inclusive) for at most `bound`
   * commits; the commit whose SHA equals `candidate` or starts with it (an
   * abbreviated SHA), or `null` when it is not on the chain within the bound
   * or `candidate` is empty. Transport errors propagate: a consumer that read
   * a failed walk as "no ancestor" keeps its own catch.
   */
  firstParentAncestor(
    head: string,
    candidate: string,
    bound: number,
  ): Promise<RemoteCommit | null>;
  /**
   * The revision `ref` as an archive, parsed and zip-slip checked by the
   * mount core. `maxBytes` refuses a larger download before it is parsed (the
   * plugin's renderer guard). A rate-limit pre-check, where a consumer has
   * one, stays with that consumer.
   */
  archive(ref: string, opts?: ArchiveOptions): Promise<RemoteArchive>;
  /** Commit `writes` + `deletions` on `branch`; the new commit SHA. */
  commitBatch(params: CommitBatchParams): Promise<string>;
  classify(error: unknown): RemoteErrorKind;
}
