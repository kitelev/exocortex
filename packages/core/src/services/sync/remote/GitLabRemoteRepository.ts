/**
 * GitLab provider of the remote-repository port — the READ half (req
 * d72584ab-402a-4fa2-a509-61d04543cdd8, RFC abf58840 §Ч2). Writing
 * (`commitBatch`) arrives with phase Ф4; until then it refuses without a
 * request.
 *
 * GitLab REST v4, as established in RFC abf58840 «что установлено по
 * документации и исходникам GitLab»:
 *
 *  - before the first operation `GET /version` (below 15.10 the per-path write
 *    check is a strict equality — the provider refuses the whole instance) and
 *    `GET /projects/<url-encoded path>` for the numeric project id; both once
 *    per instance, every later request addresses the project by its id;
 *  - head — `repository/branches/<branch>` → `commit.id`;
 *  - commit — `repository/commits/<sha>?stats=false`; GitLab exposes no tree
 *    id, so `treeId` IS the commit SHA (decision tree-id, {@link GITLAB_CAPS});
 *  - tree — `repository/tree?ref=<sha>&recursive=true&per_page=100&pagination=keyset`,
 *    every page through `rel="next"`, a next link off this project refused;
 *    entries carry no size;
 *  - content — `repository/blobs/<sha>/raw` as bytes (the non-raw form
 *    re-encodes non-UTF-8 text);
 *  - blob of a path at a revision — `HEAD repository/files/<path>?ref=<sha>` →
 *    `X-Gitlab-Blob-Id`;
 *  - history — `repository/commits?ref_name=&path=` (`follow=false` from 18.10,
 *    where rename following became the default); ancestry —
 *    `repository/commits?ref_name=&first_parent=true`, pages of 100;
 *  - archive — the full SHA first, then `repository/archive.tar.gz?sha=<sha>`;
 *    the single root folder (its name is undocumented, GitLab work item
 *    297471) is stripped WITHOUT reading a SHA from it.
 *
 * Errors: the transport's own error travels untouched (its message reaches
 * users and logs as before); {@link GitLabRemoteRepository.classify} reads the
 * request line and status of the transport error contract
 * `<Platform> request {METHOD} {url} → HTTP {status}: {body}`. Errors the
 * provider raises itself are {@link GitLabRemoteError} and carry their kind.
 */

import type { RestCommitTransport, RestCommitResponse } from "../../../infrastructure/github/restCommit";
import { parseSingleRootArchive } from "../../assetspace/AssetSpaceMount";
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
import type { SyncRepoSpec } from "../syncTypes";
import { SYNC_BRANCH } from "../spaceSpecCore";

/** The lowest GitLab release the provider talks to (RFC abf58840 §Ч2, AC11). */
export const GITLAB_MIN_VERSION: readonly [number, number] = [15, 10];

/** From this release `repository/commits?path=` follows renames by default. */
const GITLAB_FOLLOW_DEFAULT_VERSION: readonly [number, number] = [18, 10];

/** GitLab's tree pages are capped at 100 entries. */
const PAGE_SIZE = 100;

/**
 * A runaway page chain (a server that keeps answering a next link) stops here
 * instead of spinning: 10 000 pages are a million files.
 */
const MAX_PAGES = 10_000;

/**
 * GitLab's capability flags (RFC abf58840 §Ч1 `caps`, decision tree-id).
 *
 * `realTreeId: false` — GitLab exposes no tree id, `RemoteCommit.treeId` is the
 * commit SHA. D22 (`ChangeDetector`) compares the watermark's `rootTreeSha` with
 * the `treeId` of its `lastSyncedSha`; on GitLab both are commit SHAs, so the
 * check degenerates to "the watermark is self-consistent and its commit is
 * still known" — it no longer fingerprints the base TREE CONTENT. This
 * weakening is deliberate (RFC abf58840 AC7) and pinned by a test.
 */
export const GITLAB_CAPS: RemoteCaps = Object.freeze({
  realTreeId: false,
  treeEntrySize: false,
  emptyTreeRejected: false,
  etag: false,
});

/** An error the GitLab provider raises itself — it carries its own kind. */
export class GitLabRemoteError extends Error {
  constructor(
    readonly kind: RemoteErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "GitLabRemoteError";
  }
}

export interface GitLabRemoteRepositoryOptions {
  /** The transport every request rides on (decorators already applied). */
  transport: RestCommitTransport;
  /** Host of the GitLab instance (descriptor host, lower-case, optional `:port`). */
  host: string;
  /** `group/repo` — the project path (one group, no subgroups). */
  projectPath: string;
  /**
   * API base, defaults to `https://<host>/api/v4`. An override must stay on
   * {@link host}: the provider never sends a request to another host.
   */
  baseURL?: string;
}

/** What the provider learns once per instance before its first operation. */
interface ProjectState {
  projectId: number;
  emptyRepo: boolean;
  /** `follow=false` must be sent explicitly (GitLab ≥ 18.10). */
  sendFollowFalse: boolean;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/**
 * The GitLab wording of a `ref-not-found` failure (the engine's default names
 * GitHub fine-grained tokens): a project the token cannot see answers 404, as
 * do a deleted or moved project and a missing branch.
 */
export const GITLAB_REF_NOT_FOUND_HINT =
  `GitLab answers 404 for a project this token cannot see, for a deleted or moved project, and for a project that has no \`${SYNC_BRANCH}\` branch (ExoSync syncs \`${SYNC_BRANCH}\` only) — check that the token can read the project first (R8)`;

/** `major.minor` of a GitLab version string (`18.6.0`, `16.11.10-ee`); null when unreadable. */
export function parseGitLabVersion(raw: unknown): [number, number] | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d+)\.(\d+)(?:\.|-|$)/.exec(raw.trim());
  return m === null ? null : [Number(m[1]), Number(m[2])];
}

function atLeast(v: readonly [number, number], min: readonly [number, number]): boolean {
  return v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);
}

/**
 * `host[:port]` as URL parsing prints it: lower case, a default port dropped
 * (`gitlab.corp:443` is `gitlab.corp`) — so it compares equal to the host of
 * an API base on the same server.
 */
function normalizeHost(host: string): string {
  let url: URL | undefined;
  try {
    url = new URL(`https://${host}`);
  } catch {
    url = undefined;
  }
  // host[:port] only: a path, user info, a query or a fragment would be
  // dropped silently and the requests would go where the caller did not say.
  if (
    url === undefined ||
    url.pathname !== "/" ||
    url.username !== "" ||
    url.password !== "" ||
    /[?#]/.test(host)
  ) {
    throw new GitLabRemoteError("fatal", `ExoSync: GitLab host ${JSON.stringify(host)} is not a host name (host[:port] only)`);
  }
  return url.host;
}

/** The `rel="next"` target of a `Link` header, or undefined. */
function nextLink(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(",")) {
    const m = /^\s*<([^>]*)>\s*;\s*rel="?next"?\s*$/.exec(part);
    if (m !== null) return m[1];
  }
  return undefined;
}

/** The `page_token` of a keyset next-page link; a link without one is refused. */
function pageToken(link: string, what: string): string {
  let token: string | null;
  try {
    token = new URL(link, "https://next.invalid/").searchParams.get("page_token");
  } catch {
    token = null;
  }
  if (token === null || token.length === 0) {
    throw new GitLabRemoteError("fatal", `ExoSync: next-page link for ${what} carries no page_token: ${link}`);
  }
  return token;
}

/**
 * The transport error contract, parsed structurally (both production
 * transports throw `<Platform> request {METHOD} {url} → HTTP {status}: {body}`;
 * the platform word follows the transport, so both are read).
 */
const HTTP_ERROR_RE = /^(?:GitLab|GitHub) request (\S+) (\S+) → HTTP (\d{3}): ?([\s\S]*)$/;

/** The project-relative endpoint of a request URL: what follows `/projects/<id-or-path>`. */
const PROJECT_ENDPOINT_RE = /\/projects\/[^/?#]+((?:\/[^?#]*)?)/;

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Classify an error of the GitLab path (RFC abf58840 §Ч1 «Классификаторы»,
 * §Ч5). Reads the request line and status; the body decides only where GitLab
 * puts the discriminating words (403 `insufficient_scope` / protected branch,
 * 404 `Project Not Found`).
 *
 *  1. `rate-limit` — 429.
 *  2. `auth` — 401.
 *  3. 403 — `read-only` for a WRITE whose body names `insufficient_scope` (a
 *     `read_api` token) or a refused push (protected branch); `auth` otherwise
 *     (a read the credential may not make).
 *  4. `ref-not-found` — 404 on the project itself, on any request whose body is
 *     `404 Project Not Found` (the project is invisible to this token), or on
 *     `repository/branches/…`.
 *  5. `commit-unknown` — 404 on `repository/commits/<sha>`.
 *  6. `not-found` — any other 404.
 *  7. `fatal` — everything else (5xx, network, malformed answers). The write
 *     refusals of `POST repository/commits` (race texts, pre-receive) are
 *     classified with the write path, phase Ф4.
 */
export function classifyGitLabError(error: unknown): RemoteErrorKind {
  if (error instanceof GitLabRemoteError) return error.kind;
  const m = HTTP_ERROR_RE.exec(messageOf(error));
  if (m === null) return "fatal";
  const method = m[1].toUpperCase();
  const url = m[2];
  const status = Number(m[3]);
  const body = m[4];
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    /* not an absolute URL — read the raw text */
  }
  const endpoint = PROJECT_ENDPOINT_RE.exec(path)?.[1];
  if (status === 429) return "rate-limit";
  if (status === 401) return "auth";
  if (status === 403) {
    if (
      WRITE_METHODS.has(method) &&
      (/insufficient_scope/.test(body) || /not allowed to push/i.test(body))
    ) {
      return "read-only";
    }
    return "auth";
  }
  if (status === 404) {
    if (endpoint === "" || /Project Not Found/.test(body)) return "ref-not-found";
    if (endpoint !== undefined && /^\/repository\/branches\//.test(endpoint)) return "ref-not-found";
    if (endpoint !== undefined && /^\/repository\/commits\/[^/]+$/.test(endpoint)) return "commit-unknown";
    return "not-found";
  }
  return "fatal";
}

export class GitLabRemoteRepository implements RemoteRepository {
  readonly caps: RemoteCaps = GITLAB_CAPS;
  readonly refNotFoundHint = GITLAB_REF_NOT_FOUND_HINT;
  private readonly t: RestCommitTransport;
  private readonly host: string;
  private readonly projectPath: string;
  private readonly base: string;
  private state: Promise<ProjectState> | undefined;

  constructor(opts: GitLabRemoteRepositoryOptions) {
    this.t = opts.transport;
    this.host = normalizeHost(opts.host);
    this.projectPath = opts.projectPath;
    this.base = (opts.baseURL ?? `https://${this.host}/api/v4`).replace(/\/$/, "");
    let baseHost: string;
    try {
      baseHost = new URL(this.base).host.toLowerCase();
    } catch {
      throw new GitLabRemoteError("fatal", `ExoSync: GitLab API base ${this.base} is not a URL`);
    }
    if (baseHost !== this.host) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: GitLab API base ${this.base} is not on the project host ${this.host} — refusing to send requests elsewhere`,
      );
    }
  }

  /**
   * Version gate and project id — one probe per instance. A failed probe is
   * not cached (a transient error retries on the next operation); a version
   * below the minimum fails every operation with the same refusal.
   */
  private project(): Promise<ProjectState> {
    if (this.state === undefined) {
      const probe = this.probe();
      this.state = probe;
      probe.catch(() => {
        if (this.state === probe) this.state = undefined;
      });
    }
    return this.state;
  }

  private async probe(): Promise<ProjectState> {
    const versionResp = await this.get(`${this.base}/version`);
    const raw = asRecord(versionResp.json)?.version;
    const version = parseGitLabVersion(raw);
    if (version === null) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: GitLab ${this.host} did not report a readable version (${JSON.stringify(raw)}) — the minimum is ${GITLAB_MIN_VERSION.join(".")}; no project request was made`,
      );
    }
    if (!atLeast(version, GITLAB_MIN_VERSION)) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: GitLab ${this.host} is version ${String(raw)}, below the minimum ${GITLAB_MIN_VERSION.join(".")} — refusing (its per-file write check differs; RFC abf58840 AC11); no project request was made`,
      );
    }
    const projectResp = await this.get(`${this.base}/projects/${encodeURIComponent(this.projectPath)}`);
    const project = asRecord(projectResp.json);
    const id = project?.id;
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: malformed project response for ${this.host}/${this.projectPath} (no numeric id)`,
      );
    }
    return {
      projectId: id,
      emptyRepo: project?.empty_repo === true,
      sendFollowFalse: atLeast(version, GITLAB_FOLLOW_DEFAULT_VERSION),
    };
  }

  private get(url: string, extra: Partial<Parameters<RestCommitTransport>[0]> = {}): Promise<RestCommitResponse> {
    return this.t({ method: "GET", url, ...extra });
  }

  private projectBase(state: ProjectState): string {
    return `${this.base}/projects/${state.projectId}`;
  }

  async headSha(branch: string): Promise<string> {
    const state = await this.project();
    if (state.emptyRepo) {
      // Not remembered: the first commit may land while this provider lives.
      this.state = undefined;
      throw new GitLabRemoteError(
        "ref-not-found",
        `ExoSync: GitLab project ${this.host}/${this.projectPath} is empty — ExoSync needs a ${branch} branch with at least one commit (create the first commit)`,
      );
    }
    const resp = await this.get(
      `${this.projectBase(state)}/repository/branches/${encodeURIComponent(branch)}`,
    );
    const sha = asRecord(asRecord(resp.json)?.commit)?.id;
    if (typeof sha !== "string" || sha.length === 0) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: malformed branch response for ${this.host}/${this.projectPath}@${branch}`,
      );
    }
    return sha;
  }

  async commit(sha: string): Promise<RemoteCommit> {
    const state = await this.project();
    const resp = await this.get(
      `${this.projectBase(state)}/repository/commits/${encodeURIComponent(sha)}?stats=false`,
    );
    return this.toCommit(resp.json, sha);
  }

  private toCommit(json: unknown, asked: string): RemoteCommit {
    const rec = asRecord(json);
    const id = rec?.id;
    const parents = rec?.parent_ids;
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      !Array.isArray(parents) ||
      !parents.every((p) => typeof p === "string")
    ) {
      throw new GitLabRemoteError("fatal", `ExoSync: malformed commit response for ${asked}`);
    }
    // Decision tree-id (RFC abf58840): GitLab has no tree id — the commit SHA
    // stands for it (see GITLAB_CAPS on what this does to D22).
    return { sha: id, parents: [...(parents as string[])], treeId: id };
  }

  async listTree(treeId: string): Promise<RemoteTreeEntry[]> {
    const state = await this.project();
    const first = `${this.projectBase(state)}/repository/tree?ref=${encodeURIComponent(treeId)}&recursive=true&per_page=${PAGE_SIZE}&pagination=keyset`;
    let url: string | undefined = first;
    const tokens = new Set<string>();
    const entries: RemoteTreeEntry[] = [];
    while (url !== undefined) {
      const resp = await this.get(url);
      if (!Array.isArray(resp.json)) {
        throw new GitLabRemoteError("fatal", `ExoSync: malformed tree response for ${treeId}`);
      }
      const items: unknown[] = resp.json;
      // Without headers the next page is unknowable: a partial tree reads as
      // remote deletions to the engine, so refuse instead (port contract).
      if (resp.headers === undefined) {
        throw new GitLabRemoteError(
          "fatal",
          `ExoSync: the transport surfaces no response headers — GitLab tree pagination of ${treeId} is unreadable`,
        );
      }
      for (const item of items) {
        const rec = asRecord(item);
        if (rec?.type !== "blob") continue;
        const path = rec.path;
        const id = rec.id;
        if (typeof path === "string" && path.length > 0 && typeof id === "string" && id.length > 0) {
          entries.push({ path, blobSha: id });
        }
      }
      const next = nextLink(resp.headers?.("link") ?? undefined);
      if (next === undefined) {
        url = undefined;
        continue;
      }
      const token = pageToken(next, treeId);
      if (tokens.has(token) || tokens.size >= MAX_PAGES) {
        throw new GitLabRemoteError(
          "fatal",
          `ExoSync: tree ${treeId} of ${this.host}/${this.projectPath} does not end — the page chain repeats or exceeds ${MAX_PAGES} pages`,
        );
      }
      tokens.add(token);
      // Only the token is taken from the server's link; the address is ours —
      // the server's own idea of its URL (a proxy, another external_url) is
      // never followed, so the credential cannot leave this project.
      url = `${first}&page_token=${encodeURIComponent(token)}`;
    }
    return entries;
  }

  async blobBytes(blobSha: string): Promise<Uint8Array> {
    const state = await this.project();
    const resp = await this.get(
      `${this.projectBase(state)}/repository/blobs/${encodeURIComponent(blobSha)}/raw`,
      { responseType: "bytes" },
    );
    if (resp.bytes === undefined) {
      throw new GitLabRemoteError("fatal", `ExoSync: blob response for ${blobSha} carries no bytes`);
    }
    return resp.bytes;
  }

  async blobText(blobSha: string): Promise<string> {
    // ignoreBOM: keep a byte-order mark in the text, exactly as the GitHub
    // path does (base64ToUtf8) — blob SHAs are computed from the text.
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await this.blobBytes(blobSha));
  }

  async blobIdAt(path: string, commitSha: string): Promise<string> {
    const state = await this.project();
    const resp = await this.t({
      method: "HEAD",
      url: `${this.projectBase(state)}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(commitSha)}`,
    });
    const id = resp.headers?.("x-gitlab-blob-id");
    if (typeof id !== "string" || id.length === 0) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: file response for ${path}@${commitSha} carries no X-Gitlab-Blob-Id`,
      );
    }
    return id;
  }

  async pathHistory(path: string, head: string, limit: number): Promise<string[]> {
    if (limit <= 0) return [];
    const state = await this.project();
    const params: Array<[string, string]> = [
      ["ref_name", head],
      ["path", path],
      ["per_page", String(Math.min(limit, PAGE_SIZE))],
    ];
    if (state.sendFollowFalse) params.push(["follow", "false"]);
    const out: string[] = [];
    for await (const c of this.commitPages(state, params, limit)) out.push(c.sha);
    return out;
  }

  async firstParentAncestor(
    head: string,
    candidate: string,
    bound: number,
  ): Promise<RemoteCommit | null> {
    if (candidate.length === 0 || bound <= 0) return null;
    const state = await this.project();
    const params: Array<[string, string]> = [
      ["ref_name", head],
      ["first_parent", "true"],
      ["per_page", String(Math.min(bound, PAGE_SIZE))],
    ];
    for await (const c of this.commitPages(state, params, bound)) {
      if (c.sha === candidate || c.sha.startsWith(candidate)) return c;
    }
    return null;
  }

  /**
   * Walk `repository/commits` (offset pagination: `page` until `x-next-page`
   * is empty) yielding at most `limit` commits.
   */
  private commitPages(
    state: ProjectState,
    params: Array<[string, string]>,
    limit: number,
  ): AsyncIterableIterator<RemoteCommit> {
    const listUrl = `${this.projectBase(state)}/repository/commits`;
    const perPage = Number(params.find(([k]) => k === "per_page")?.[1] ?? PAGE_SIZE);
    let page = 1;
    let yielded = 0;
    let buffer: RemoteCommit[] = [];
    let done = false;
    // A full page came without headers: its successor is unknowable. Refused
    // only when the caller needs that successor (limit not reached yet).
    let blind = false;
    const iterator: AsyncIterableIterator<RemoteCommit> = {
      [Symbol.asyncIterator]() {
        return iterator;
      },
      next: async (): Promise<IteratorResult<RemoteCommit>> => {
        while (buffer.length === 0 && !done && yielded < limit) {
          if (blind) {
            throw new GitLabRemoteError(
              "fatal",
              `ExoSync: the transport surfaces no response headers — GitLab commit list pagination of ${this.host}/${this.projectPath} is unreadable`,
            );
          }
          if (page > MAX_PAGES) {
            throw new GitLabRemoteError(
              "fatal",
              `ExoSync: commit list of ${this.host}/${this.projectPath} exceeds ${MAX_PAGES} pages`,
            );
          }
          const query = new URLSearchParams([...params, ["page", String(page)]]).toString();
          const resp = await this.get(`${listUrl}?${query}`);
          if (!Array.isArray(resp.json)) {
            throw new GitLabRemoteError("fatal", "ExoSync: malformed commit list response");
          }
          buffer = resp.json.map((item) => this.toCommit(item, "a listed commit"));
          if (resp.headers === undefined) {
            // A short page is the last one; a full one leaves its successor unknown.
            blind = buffer.length >= perPage;
            done = !blind;
          } else {
            const nextPage = resp.headers("x-next-page");
            done = buffer.length === 0 || nextPage === undefined || nextPage === null || nextPage.trim() === "";
          }
          page++;
        }
        const value = yielded < limit ? buffer.shift() : undefined;
        if (value === undefined) return { done: true, value: undefined };
        yielded++;
        return { done: false, value };
      },
    };
    return iterator;
  }

  async archive(ref: string, opts: ArchiveOptions = {}): Promise<RemoteArchive> {
    // The SHA is read FIRST: the archive's root folder name is undocumented and
    // never parsed for it (RFC abf58840 §Ч2 «Архив»).
    const commitSha = /^[0-9a-f]{40}$/i.test(ref) ? ref.toLowerCase() : await this.headSha(ref);
    const state = await this.project();
    const resp = await this.get(
      `${this.projectBase(state)}/repository/archive.tar.gz?sha=${encodeURIComponent(commitSha)}`,
      { responseType: "bytes" },
    );
    if (resp.bytes === undefined) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: archive response for ${this.host}/${this.projectPath}@${commitSha} carries no bytes`,
      );
    }
    if (opts.maxBytes !== undefined && resp.bytes.byteLength > opts.maxBytes) {
      throw new GitLabRemoteError(
        "rejected",
        `ExoSync: archive of ${this.host}/${this.projectPath}@${commitSha} exceeds maxBytes (${resp.bytes.byteLength} > ${opts.maxBytes})`,
      );
    }
    const files = await parseSingleRootArchive(
      resp.bytes,
      `${this.host}/${this.projectPath}@${commitSha}`,
    );
    return { commitSha, files };
  }

  commitBatch(_params: CommitBatchParams): Promise<string> {
    return Promise.reject(
      new GitLabRemoteError(
        "rejected",
        `ExoSync: writing to GitLab (${this.host}/${this.projectPath}) arrives with RFC abf58840 phase Ф4 — nothing was sent. To only read this repository, mark it pull-only: a "${this.projectPath}" line in .exocortex/exosync-pull-only`,
      ),
    );
  }

  classify(error: unknown): RemoteErrorKind {
    return classifyGitLabError(error);
  }
}

/**
 * The remote factory of a run bound to a GitLab host (RFC abf58840 §Ч4): one
 * provider per repository — so the version probe and the project id are paid
 * once per repository per run, as the engine calls its factory once per
 * remote operation. Providers are kept per transport: a second consumer
 * passing its own transport gets its own provider, never the first one's.
 */
export function gitLabRemoteFor(opts: {
  host: string;
  baseURL?: string;
}): (spec: SyncRepoSpec, transport: RestCommitTransport) => RemoteRepository {
  const byTransport = new WeakMap<RestCommitTransport, Map<string, GitLabRemoteRepository>>();
  return (spec, transport) => {
    let byRepo = byTransport.get(transport);
    if (byRepo === undefined) {
      byRepo = new Map();
      byTransport.set(transport, byRepo);
    }
    const key = `${spec.owner}/${spec.repo}`;
    let provider = byRepo.get(key);
    if (provider === undefined) {
      provider = new GitLabRemoteRepository({
        transport,
        host: opts.host,
        projectPath: key,
        ...(opts.baseURL !== undefined ? { baseURL: opts.baseURL } : {}),
      });
      byRepo.set(key, provider);
    }
    return provider;
  };
}
