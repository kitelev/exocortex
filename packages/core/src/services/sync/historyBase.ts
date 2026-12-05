/**
 * ExoSync history base recovery — a missing 3-way base found in the remote
 * history of the path.
 *
 * The merge base of a conflict comes from the watermark (`watermark.files`).
 * When the path is absent there — a first sync without a usable mount base
 * (the synthetic R⊆L base excludes divergent files by construction), a mount
 * base older than the file, a split-run pin that carried the path's absence
 * forward, a copy delivered to disk outside the sync — the merge runs with
 * `base: undefined`, and every scalar that differs between the sides becomes
 * a conflict (`exo__Asset_updatedAt` always differs). A local copy that is
 * merely BEHIND the remote is then quarantined as if it had been edited.
 *
 * The base can be recovered: if the local content is byte-identical (same
 * git blob SHA) to the version of THIS path in a past commit of the remote
 * head's history, that version is the true merge base — the local copy
 * carries no edit since. Feeding it as `base` lets the ordinary 3-way merge
 * take the remote side.
 *
 * Fail-closed in every direction (M1 zero-loss): a blob that exists on the
 * remote but NOT in this path's history (e.g. orphaned by a rejected push of
 * a local edit) is not evidence; any request failure, an exhausted budget or
 * a walk past the version cap leaves the base undefined — the conflict
 * quarantines exactly as before. Only a definite 404 lets the probe go on; a
 * rate limit, a 5xx or a timeout aborts it (and the caller's pass).
 *
 * Cost is paid only on the no-base conflict path: one blob existence check
 * (a real local edit was usually never pushed → stops here), then one
 * commit-list page and one path-blob lookup per version, newest first.
 *
 * The probes go through the remote-repository port (req 8523b2d5, RFC
 * abf58840 §Ч1): `blobText`, `pathHistory`, `blobIdAt`, and the port's
 * `classify` decides what an error means. On GitHub the provider issues the
 * very requests of the helpers it wraps (`git/blobs`, `commits?path=`,
 * `contents?ref=`) — the golden recording of req f54823ff holds them byte for
 * byte; on GitLab the same probes ride the GitLab provider (req 10ae04a4 п. 6).
 */

import type { RestCommitTransport } from "../../infrastructure/github/restCommit";
import type { Sha1Fn } from "./syncTypes";
import { gitBlobSha } from "./gitBlobSha";
import { GitHubRemoteRepository } from "./remote/GitHubRemoteRepository";
import type { RemoteErrorKind, RemoteRepository } from "./remote/RemoteRepository";

/** Versions of one path inspected at most (one commit-list page). */
export const HISTORY_BASE_MAX_VERSIONS = 30;

/**
 * Probe requests base recovery may spend per conflict-resolution pass. A GitLab
 * provider adds its own `/version` and project lookup once per repo and pass —
 * outside this budget.
 */
export const HISTORY_BASE_REQUEST_BUDGET = 60;

/**
 * Smallest per-conflict share of the pass budget: existence check + commit
 * list + the two newest versions — the common "one remote edit behind" case.
 */
export const HISTORY_BASE_MIN_SHARE = 4;

/** Mutable request budget (per conflict, carved from the per-pass total). */
export interface HistoryBaseBudget {
  remaining: number;
}

export interface HistoryBaseQuery {
  /**
   * Transport WITHOUT rate-limit backoff: the probe is optional work and must
   * never spend the sync's shared rate-limit wait budget that the push needs.
   */
  transport: RestCommitTransport;
  owner: string;
  repo: string;
  baseURL?: string;
  /**
   * The remote-repository port of the repo, over the SAME backoff-free
   * transport (req 8523b2d5). Absent ⇒ the GitHub provider over `transport`
   * with `baseURL` — request for request what the probes issued before.
   */
  remote?: RemoteRepository;
  sha1: Sha1Fn;
  /** Repo-relative path (same on both sides). */
  path: string;
  /** The remote head the merge resolves against. */
  head: string;
  /** Local content of the path. */
  local: string;
  budget: HistoryBaseBudget;
}

export type HistoryBaseResult =
  /** Local = the path's version at `commitSha` → `base` (= local) recovered. */
  | { kind: "recovered"; base: string; commitSha: string }
  /** A definite miss (local edit never pushed, foreign blob, no such version). */
  | { kind: "not-found" }
  /** The budget ran out before a verdict — base stays undefined. */
  | { kind: "budget-exhausted" }
  /**
   * A probe failed with anything but a definite 404 — a rate limit, a 5xx, a
   * timeout. Base stays undefined and the caller stops probing for the pass:
   * a hung or throttled API must not cost one timeout per remaining version.
   */
  | { kind: "aborted"; reason: "rate-limit" | "request-failure" };

/**
 * The port's kinds of a definite «not there» — an answer, not a failure. On
 * GitHub every 404 the probes can meet is one of them (the endpoint decides
 * which), exactly the old `→ HTTP 404` reading of the transport error.
 * `ref-not-found` is NOT one: the probes never read a branch, so on GitHub it
 * cannot arise, and on GitLab it means the PROJECT is gone or unreadable
 * («404 Project Not Found») — a failed probe, not a missing version.
 */
function isNotFoundKind(kind: RemoteErrorKind): boolean {
  return kind === "not-found" || kind === "commit-unknown";
}

/** `undefined` for a definite 404 (an answer); an abort for anything else. */
function abortUnlessNotFound(
  remote: RemoteRepository,
  err: unknown,
): HistoryBaseResult | undefined {
  const kind = remote.classify(err);
  if (kind === "rate-limit") return { kind: "aborted", reason: "rate-limit" };
  if (isNotFoundKind(kind)) return undefined;
  return { kind: "aborted", reason: "request-failure" };
}

export async function recoverBaseFromHistory(
  q: HistoryBaseQuery,
): Promise<HistoryBaseResult> {
  const spend = (): boolean => {
    if (q.budget.remaining <= 0) return false;
    q.budget.remaining -= 1;
    return true;
  };
  const remote =
    q.remote ??
    new GitHubRemoteRepository({
      transport: q.transport,
      owner: q.owner,
      repo: q.repo,
      ...(q.baseURL !== undefined ? { baseURL: q.baseURL } : {}),
    });
  const localSha = await gitBlobSha(q.local, q.sha1);

  if (!spend()) return { kind: "budget-exhausted" };
  try {
    await remote.blobText(localSha);
  } catch (err) {
    // 404: never on the remote — the usual real local edit.
    return abortUnlessNotFound(remote, err) ?? { kind: "not-found" };
  }

  if (!spend()) return { kind: "budget-exhausted" };
  let commits: string[];
  try {
    commits = await remote.pathHistory(q.path, q.head, HISTORY_BASE_MAX_VERSIONS);
  } catch (err) {
    return abortUnlessNotFound(remote, err) ?? { kind: "not-found" };
  }

  for (const commitSha of commits.slice(0, HISTORY_BASE_MAX_VERSIONS)) {
    if (!spend()) return { kind: "budget-exhausted" };
    let blobSha: string;
    try {
      blobSha = await remote.blobIdAt(q.path, commitSha);
    } catch (err) {
      const aborted = abortUnlessNotFound(remote, err);
      if (aborted !== undefined) return aborted;
      continue; // 404: the commit that deleted the path — no version there
    }
    if (blobSha === localSha) {
      return { kind: "recovered", base: q.local, commitSha };
    }
  }
  return { kind: "not-found" };
}
