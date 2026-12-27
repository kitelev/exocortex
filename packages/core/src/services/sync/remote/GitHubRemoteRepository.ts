/**
 * GitHub provider of the remote-repository port (req 8523b2d5, RFC abf58840
 * §Ч1): the existing Git Data helpers (`githubRepoReader`) and the 4-call
 * commit chain (`restCreateCommit`) behind {@link RemoteRepository}. Every
 * wrapped operation issues exactly the requests of the helper it wraps — the
 * golden recordings of req f54823ff hold the sequence byte for byte. The one
 * request this provider builds itself is `archive`: the plugin's tarball URL
 * (`GitHubRestClient.fetchTarballBuffer`), its size guard as `maxBytes`; the
 * plugin's rate-limit pre-check stays with the mount consumer. The CLI
 * bootstrap rides it too since it moved onto the port: the ref is encoded, so
 * `feature/x` reaches GitHub as `feature%2Fx`, which GitHub resolves to the
 * same branch.
 *
 * Classification moves here from the consumers. It reads the GitHub transport
 * error contract `GitHub request {METHOD} {url} → HTTP {status}: {body}` (both
 * production transports throw it) and the structural errors of the commit
 * chain; the thrown error itself is never replaced, so its message reaches
 * users and logs exactly as before.
 */

import {
  restCreateCommit,
  type RestCommitTransport,
} from "../../../infrastructure/github/restCommit";
import { parseMountArchive } from "../../assetspace/AssetSpaceMount";
import {
  getBlobBytes,
  getBlobText,
  getCommitInfo,
  getHeadSha,
  getPathBlobShaAt,
  getTree,
  listPathCommitShas,
} from "../githubRepoReader";
import type { RemoteTreeEntry } from "../githubRepoReader";
import type {
  ArchiveOptions,
  CommitBatchParams,
  RemoteArchive,
  RemoteCaps,
  RemoteCommit,
  RemoteErrorKind,
  RemoteRepository,
} from "./RemoteRepository";

export interface GitHubRemoteRepositoryOptions {
  /** The transport every request rides on (decorators already applied). */
  transport: RestCommitTransport;
  owner: string;
  repo: string;
  /** Defaults to `https://api.github.com`. */
  baseURL?: string;
  /** Applied to the commit chain's own structural error strings. */
  redact?: (message: string) => string;
}

const DEFAULT_BASE_URL = "https://api.github.com";

/** GitHub's capability flags (RFC abf58840 §Ч1 `caps`). */
export const GITHUB_CAPS: RemoteCaps = Object.freeze({
  realTreeId: true,
  treeEntrySize: true,
  emptyTreeRejected: true,
  etag: true,
  branchCompareAndSwap: true,
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The GitHub transport error contract, parsed structurally: method, URL,
 * status, body. Both production transports throw exactly this shape (the
 * message may be redacted and truncated at the END, never at the start).
 */
const HTTP_ERROR_RE = /^GitHub request (\S+) (\S+) → HTTP (\d{3}): ?([\s\S]*)$/;

/** The endpoint after the FIRST `/repos/{owner}/{repo}/` of a request URL. */
const ENDPOINT_RE = /^[a-z]+:\/\/[^/]+.*?\/repos\/[^/]+\/[^/]+\/(.*)$/i;

/** The commit chain's own race errors (restCreateCommit), by their prefix. */
const CHAIN_RACE_RE =
  /^GitHub createCommit: (?:ref update mismatch|head heads\/.+ moved since the caller's check)/;

/**
 * Classify an error of the GitHub path (RFC abf58840 §Ч1 «Классификаторы»).
 *
 * The decision reads the request line of the transport error — status and
 * URL — and the body only where GitHub puts the discriminating words, so a
 * status literal quoted inside a response body never decides the kind. For
 * every error the GitHub path throws today the verdict agrees with the text
 * matcher the consumer used (`isNonFastForwardError` → `race`,
 * `isRateLimitError` → `rate-limit`, `isAuthError` → `auth`,
 * `isRefNotFoundError` → `ref-not-found`). Two named divergences, both on
 * errors the old matchers read wrongly: (a) the commit chain's
 * compare-and-swap refusal is a `race`; (b) a status literal or endpoint name
 * quoted inside a response body, or inside a vault file PATH (`contents/…/
 * git/commits/…`), does not decide the kind — the old matchers searched the
 * whole message, the port reads the request line and the endpoint that
 * follows `/repos/{owner}/{repo}/`.
 *
 *  1. `race` — the chain's `ref update mismatch` or compare-and-swap refusal;
 *     422 on `git/refs/…`; 422 `BadObjectState` on `git/trees` (a deletion
 *     target vanished, #3476).
 *  2. `rate-limit` — 429, or 403 whose body mentions rate limiting / abuse
 *     detection.
 *  3. `auth` — 401, or any other 403. (GitHub does not let the error alone
 *     tell a read-only credential from a missing one: no `read-only` here.)
 *  4. `ref-not-found` — 404 on `git/refs/heads/…`.
 *  5. `commit-unknown` — 404 or 422 on `git/commits/{sha}`.
 *  6. `not-found` — any other 404.
 *  7. `rejected` — any other 422.
 *  8. `fatal` — everything else: 5xx, network, timeouts, malformed answers.
 *
 * `repoPrefix` — the exact `{base}/repos/{owner}/{repo}/` a provider sends
 * its requests to. When the URL starts with it, the endpoint is what follows;
 * otherwise (the free function, an unknown base) it is what follows the
 * FIRST `/repos/{owner}/{repo}/` — which misreads only an API base whose own
 * path holds a `/repos/` segment, the case the provider's prefix covers.
 */
export function classifyGitHubError(
  error: unknown,
  repoPrefix?: string,
): RemoteErrorKind {
  const msg = messageOf(error);
  if (CHAIN_RACE_RE.test(msg)) return "race";
  const m = HTTP_ERROR_RE.exec(msg);
  if (m === null) return "fatal";
  const url = m[2];
  const status = Number(m[3]);
  const body = m[4];
  const endpoint =
    repoPrefix !== undefined && url.startsWith(repoPrefix)
      ? url.slice(repoPrefix.length)
      : (ENDPOINT_RE.exec(url)?.[1] ?? "");
  if (status === 422) {
    if (/^git\/refs\//.test(endpoint)) return "race";
    if (/^git\/trees(?:[?/]|$)/.test(endpoint) && /BadObjectState/.test(body)) return "race";
  }
  if (status === 429) return "rate-limit";
  if (status === 403 && (/rate limit/i.test(body) || /abuse detection/i.test(body))) {
    return "rate-limit";
  }
  if (status === 401 || status === 403) return "auth";
  if (status === 404 && /^git\/refs\/heads\//.test(endpoint)) return "ref-not-found";
  if ((status === 404 || status === 422) && /^git\/commits\/[^/?]+/.test(endpoint)) {
    return "commit-unknown";
  }
  if (status === 404) return "not-found";
  if (status === 422) return "rejected";
  return "fatal";
}

export class GitHubRemoteRepository implements RemoteRepository {
  readonly caps: RemoteCaps = GITHUB_CAPS;
  private readonly t: RestCommitTransport;
  private readonly owner: string;
  private readonly repo: string;
  private readonly baseURL: string | undefined;
  private readonly redact: ((message: string) => string) | undefined;

  constructor(opts: GitHubRemoteRepositoryOptions) {
    this.t = opts.transport;
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.baseURL = opts.baseURL;
    this.redact = opts.redact;
  }

  headSha(branch: string): Promise<string> {
    return getHeadSha(this.t, this.owner, this.repo, branch, this.baseURL);
  }

  async commit(sha: string): Promise<RemoteCommit> {
    const info = await getCommitInfo(this.t, this.owner, this.repo, sha, this.baseURL);
    return { sha: info.sha, parents: info.parents, treeId: info.treeSha };
  }

  listTree(treeId: string): Promise<RemoteTreeEntry[]> {
    return getTree(this.t, this.owner, this.repo, treeId, this.baseURL);
  }

  blobText(blobSha: string): Promise<string> {
    return getBlobText(this.t, this.owner, this.repo, blobSha, this.baseURL);
  }

  blobBytes(blobSha: string): Promise<Uint8Array> {
    return getBlobBytes(this.t, this.owner, this.repo, blobSha, this.baseURL);
  }

  blobIdAt(path: string, commitSha: string): Promise<string> {
    return getPathBlobShaAt(this.t, this.owner, this.repo, path, commitSha, this.baseURL);
  }

  pathHistory(path: string, head: string, limit: number): Promise<string[]> {
    return listPathCommitShas(this.t, this.owner, this.repo, path, head, limit, this.baseURL);
  }

  async firstParentAncestor(
    head: string,
    candidate: string,
    bound: number,
  ): Promise<RemoteCommit | null> {
    if (candidate.length === 0) return null;
    let cur = head;
    for (let i = 0; i < bound; i++) {
      const info = await this.commit(cur);
      if (info.sha === candidate || info.sha.startsWith(candidate)) return info;
      if (info.parents.length === 0) return null;
      cur = info.parents[0];
    }
    return null;
  }

  async archive(ref: string, opts: ArchiveOptions = {}): Promise<RemoteArchive> {
    const base = (this.baseURL ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    const resp = await this.t({
      method: "GET",
      url: `${base}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/tarball/${encodeURIComponent(ref)}`,
      responseType: "bytes",
    });
    if (resp.bytes === undefined) {
      throw new Error(`ExoSync: archive response for ${this.owner}/${this.repo}@${ref} carries no bytes`);
    }
    if (opts.maxBytes !== undefined && resp.bytes.byteLength > opts.maxBytes) {
      throw new Error(
        `ExoSync: archive of ${this.owner}/${this.repo}@${ref} exceeds maxBytes (${resp.bytes.byteLength} > ${opts.maxBytes})`,
      );
    }
    const { sha, files, wrapper } = await parseMountArchive(resp.bytes, `${this.owner}/${this.repo}@${ref}`);
    // req f4d7a278 — GitHub names the archive's root `<owner>-<repo>-<sha>`
    // after the repository's CURRENT name, while a request by a former name
    // (renamed or transferred) is answered by a redirect to it. A root of
    // another name refuses the archive before anything is written: the audience
    // rule and the store key are judged by the name asked for.
    // The whole root, not a prefix: a repository renamed from `o/r` to
    // `o/r-x` answers `o-r-x-<sha>`, which starts with `o-r-`.
    const expected = `${this.owner}-${this.repo}-${sha}`.toLowerCase();
    if (wrapper.toLowerCase() !== expected) {
      throw new Error(
        `ExoSync: the archive of ${this.owner}/${this.repo}@${ref} is of another repository (root "${wrapper}") — it was renamed or moved; use its current name`,
      );
    }
    return { commitSha: sha, files };
  }

  commitBatch(params: CommitBatchParams): Promise<string> {
    return restCreateCommit(this.t, {
      owner: this.owner,
      repo: this.repo,
      branch: params.branch,
      files: params.writes,
      ...(params.deletions !== undefined && params.deletions.length > 0
        ? { deletions: params.deletions }
        : {}),
      message: params.message,
      ...(params.requireHead !== undefined ? { expectedHeadSha: params.requireHead } : {}),
      ...(this.baseURL !== undefined ? { baseURL: this.baseURL } : {}),
      ...(this.redact !== undefined ? { redact: this.redact } : {}),
    });
  }

  classify(error: unknown): RemoteErrorKind {
    return classifyGitHubError(error, this.repoPrefix());
  }

  /** `{base}/repos/{owner}/{repo}/` exactly as the helpers build it. */
  private repoPrefix(): string {
    const base = (this.baseURL ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    return `${base}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/`;
  }
}
