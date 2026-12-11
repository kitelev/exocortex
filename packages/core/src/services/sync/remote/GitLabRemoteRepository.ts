/**
 * GitLab provider of the remote-repository port — reading (req
 * d72584ab-402a-4fa2-a509-61d04543cdd8, RFC abf58840 §Ч2) and writing (req
 * 8df8c12c-d514-4ece-bf48-91fc2720f811, RFC abf58840 §Ч2 «Запись», phase Ф4).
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
 *    297471) is stripped WITHOUT reading a SHA from it;
 *  - write — ONE `POST repository/commits` per batch (see
 *    {@link GitLabRemoteRepository.commitBatch}). GitLab has no "move the
 *    branch only if it did not move" and no low-level Git Data API, so the
 *    guard against a concurrent writer is per PATH: `last_commit_id` on every
 *    `update` / `delete`, the server's own existence check on every `create`.
 *
 * Errors: the transport's own error travels untouched (its message reaches
 * users and logs as before); {@link GitLabRemoteRepository.classify} reads the
 * request line and status of the transport error contract
 * `<Platform> request {METHOD} {url} → HTTP {status}: {body}`. Errors the
 * provider raises itself are {@link GitLabRemoteError} and carry their kind.
 */

import {
  isBinaryPayload,
  type CommitFileContent,
  type RestCommitResponse,
  type RestCommitTransport,
} from "../../../infrastructure/github/restCommit";
import { utf8ToBase64 } from "../../../utilities/base64";
import { parseSingleRootArchive, type MountFile } from "../../assetspace/AssetSpaceMount";
import { gitBlobSha } from "../gitBlobSha";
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
import type { Sha1Fn, SyncRepoSpec } from "../syncTypes";
import { SYNC_BRANCH } from "../spaceSpecCore";
import { platformApiBase } from "../platformApiBase";

/** The lowest GitLab release the provider talks to (RFC abf58840 §Ч2, AC11). */
export const GITLAB_MIN_VERSION: readonly [number, number] = [15, 10];

/** From this release `repository/commits?path=` follows renames by default. */
const GITLAB_FOLLOW_DEFAULT_VERSION: readonly [number, number] = [18, 10];

/**
 * The largest commit request body the provider sends (RFC abf58840 §Ч2
 * «Большая пачка», decision big-commit): GitLab ≥ 18.7 throttles bodies above
 * 20 MB to 3 requests per 30 s and refuses them above 300 MB. A batch whose
 * JSON body is larger is refused before the request — 20 MiB of body is about
 * 15 MiB of content, since every file travels base64-encoded.
 */
export const GITLAB_COMMIT_BODY_LIMIT_BYTES = 20 * 1024 * 1024;

/**
 * The refusals of `POST repository/commits` that mean "the branch moved under
 * this write" (RFC abf58840 «по документации и исходникам GitLab»): a path
 * changed since `last_commit_id` (`multi_service.rb`), a created path that
 * exists, an updated or deleted path that does not (Gitaly
 * `operation_service.rb`), and the ref update losing a race — in GitLab's
 * detailed wording («Could not update refs/heads/…») and in Gitaly's raw one,
 * which gitlab.com actually answered to two concurrent writers (measured
 * 2026-12-09: HTTP 400 `{"message":"9:reference update: reference does not
 * point to expected object."}`). Every other refusal of that request is the
 * content's own (push rules, pre-receive, an invalid path) and cannot succeed
 * on a retry.
 */
const GITLAB_WRITE_RACE_RES: readonly RegExp[] = [
  /The file has changed since you started editing it/,
  /A file with this name already exists/,
  /A file with this name doesn't exist/,
  /Could not update refs\/heads\/[\s\S]*Please refresh and try again/,
  /reference update: reference does not point to expected object/,
];

/**
 * A batch of at most this many written paths learns which of them exist by
 * one `HEAD repository/files/<path>?ref=<examined head>` each, instead of
 * listing the whole tree (a 34 000-file project is ~340 pages); a larger
 * batch lists the tree.
 */
export const GITLAB_PATH_PROBE_LIMIT = 32;

/** GitLab's tree pages are capped at 100 entries. */
const PAGE_SIZE = 100;

/**
 * A runaway page chain (a server that keeps answering a next link) stops here
 * instead of spinning: 10 000 pages are a million files.
 */
const MAX_PAGES = 10_000;

/**
 * Paths per GraphQL `blobs` request of {@link GitLabRemoteRepository.revisionFiles}.
 * gitlab.com caps a query's complexity at 250: measured 2026-12-11, 100 paths
 * pass and 250 are refused (`complexity of 524`), so the ceiling is about 113.
 */
export const GITLAB_GRAPHQL_BLOB_BATCH = 100;

/**
 * The texts of up to {@link GITLAB_GRAPHQL_BLOB_BATCH} files of one revision in
 * ONE request. `rawTextBlob` is `null` for a binary file; such a file, like any
 * text whose git blob id differs from its tree entry, is read through REST.
 */
const GRAPHQL_BLOBS_QUERY =
  "query ExoSyncRevisionBlobs($fullPath: ID!, $ref: String!, $paths: [String!]!) " +
  "{ project(fullPath: $fullPath) { repository { blobs(ref: $ref, paths: $paths) { nodes { path rawTextBlob } } } } }";

/**
 * The sizes of up to {@link GITLAB_GRAPHQL_BLOB_BATCH} files of one revision in
 * ONE request, WITHOUT their texts (req de7e45bc п. 8, bug 189b027f): the
 * mount's byte cap is judged before any content is requested. `size` is a
 * GraphQL `BigInt` — a decimal string on the wire.
 */
const GRAPHQL_SIZES_QUERY =
  "query ExoSyncRevisionSizes($fullPath: ID!, $ref: String!, $paths: [String!]!) " +
  "{ project(fullPath: $fullPath) { repository { blobs(ref: $ref, paths: $paths) { nodes { path size } } } } }";

/** Git's file mode of a symbolic link (a tree entry the GitLab tree lists as a `blob`). */
const SYMLINK_MODE = "120000";

/** Options of {@link GitLabRemoteRepository.revisionFiles}. */
export interface RevisionFilesOptions {
  /** SHA-1 over bytes: every file is checked against its tree entry by git blob id. */
  sha1: Sha1Fn;
  /**
   * Refuse when the files together exceed this many bytes. Judged BEFORE any
   * content is requested from the sizes GraphQL reports; a file whose size it
   * does not report is checked again as it arrives.
   */
  maxBytes?: number;
}

/**
 * A tree path the mount may write under its folder: relative, no empty, `.` or
 * `..` segment, no backslash (a separator on Windows) and no NUL. Git itself
 * never stores such a path; a server that answers one is refused before any
 * content is read.
 */
function isSafeRevisionPath(path: string): boolean {
  if (path.includes("\\") || path.includes("\0")) return false;
  // An empty segment also catches the empty path, a leading `/` and `//`.
  return path.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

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
  // No "move the branch only if it did not move": `last_commit_id` is checked
  // per path, before and not atomically with the commit (req 8df8c12c).
  branchCompareAndSwap: false,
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
 *  7. 400 on `POST repository/commits` (req 8df8c12c): `race` when the
 *     message is one of {@link GITLAB_WRITE_RACE_RES}, `rejected` otherwise —
 *     the server refused the content itself (push rules, pre-receive, an
 *     invalid path), so a retry of the same batch cannot succeed.
 *  8. `fatal` — everything else (5xx, network, malformed answers).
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
  if (status === 400 && method === "POST" && endpoint === "/repository/commits") {
    const text = `${messageText(body)}\n${body}`;
    return GITLAB_WRITE_RACE_RES.some((re) => re.test(text)) ? "race" : "rejected";
  }
  return "fatal";
}

/**
 * The `message` of a GitLab error body (`{"message": "…"}`), decoded from its
 * JSON — so a text the server escaped is read as written; the raw body when
 * it is not JSON.
 */
function messageText(body: string): string {
  try {
    const parsed = asRecord(JSON.parse(body));
    const msg = parsed?.message;
    if (typeof msg === "string") return msg;
    if (msg !== undefined) return JSON.stringify(msg);
  } catch {
    /* not JSON — the raw body is the text */
  }
  return body;
}

/** The base64 form of a commit file's bytes: text as UTF-8, binary as given. */
function base64Content(content: CommitFileContent): string {
  return isBinaryPayload(content) ? content.base64 : utf8ToBase64(content);
}

/** One action of a GitLab commit request. */
interface GitLabCommitAction {
  action: "create" | "update" | "delete";
  file_path: string;
  encoding?: "base64";
  content?: string;
  last_commit_id?: string;
}

export class GitLabRemoteRepository implements RemoteRepository {
  readonly caps: RemoteCaps = GITLAB_CAPS;
  readonly refNotFoundHint = GITLAB_REF_NOT_FOUND_HINT;
  private readonly t: RestCommitTransport;
  private readonly host: string;
  private readonly projectPath: string;
  private readonly base: string;
  /** `https://<host>/api/graphql` — the GraphQL endpoint next to {@link base}. */
  private readonly graphqlUrl: string;
  private state: Promise<ProjectState> | undefined;

  constructor(opts: GitLabRemoteRepositoryOptions) {
    this.t = opts.transport;
    this.host = normalizeHost(opts.host);
    this.projectPath = opts.projectPath;
    this.base = (opts.baseURL ?? platformApiBase("gitlab", this.host)).replace(/\/$/, "");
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
    this.graphqlUrl = /\/api\/v4$/.test(this.base)
      ? `${this.base.slice(0, -"/v4".length)}/graphql`
      : `${new URL(this.base).origin}/api/graphql`;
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
    return (await this.readTree(treeId)).map(({ path, blobSha }) => ({ path, blobSha }));
  }

  /**
   * The blob entries of a tree with their git file mode (`mode` absent when the
   * answer does not carry one). {@link listTree} keeps the port's shape; the
   * mount ({@link revisionFiles}) needs the mode to refuse a symbolic link.
   */
  private async readTree(treeId: string): Promise<Array<RemoteTreeEntry & { mode?: string }>> {
    const state = await this.project();
    const first = `${this.projectBase(state)}/repository/tree?ref=${encodeURIComponent(treeId)}&recursive=true&per_page=${PAGE_SIZE}&pagination=keyset`;
    let url: string | undefined = first;
    const tokens = new Set<string>();
    const entries: Array<RemoteTreeEntry & { mode?: string }> = [];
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
          entries.push(typeof rec.mode === "string" ? { path, blobSha: id, mode: rec.mode } : { path, blobSha: id });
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

  /**
   * The files of revision `ref` WITHOUT the repository archive (req de7e45bc
   * п. 8, RFC abf58840 Ф6) — for a client that cannot read the archive: on
   * gitlab.com `repository/archive.*` answers 406 to every `Sec-Fetch-Mode`
   * but `navigate` (measured 2026-12-11), and neither Obsidian's `requestUrl`
   * nor `fetch` can send that.
   *
   *  - the full SHA first (as {@link archive}): a branch name is resolved
   *    through its head, so every later read addresses ONE commit;
   *  - the tree through {@link listTree}; every path is checked before any
   *    content is read (relative, no empty, `.` or `..` segment, no backslash),
   *    and a symbolic link (mode `120000`) refuses the read (bug 189b027f);
   *  - with `maxBytes`, the sizes of all files are read first (GraphQL
   *    `blobs { path size }`, the same batches) and a sum over the cap refuses
   *    before any content is requested; a size not reported is checked as the
   *    file arrives (bug 189b027f);
   *  - texts in GraphQL `blobs(paths, ref: <sha>)` requests of at most
   *    {@link GITLAB_GRAPHQL_BLOB_BATCH} paths — one request instead of one per
   *    file (gitlab.com free plan: 100 requests a minute per user);
   *  - EVERY file is checked against its tree entry by git blob id. A file the
   *    GraphQL answer leaves out, answers `null` for (a binary file), or answers
   *    with another blob id — and every file of a batch whose request failed
   *    (HTTP error, an unreadable answer, `errors` without data) — is read
   *    through REST `repository/blobs/<sha>/raw` and checked again; a mismatch
   *    there refuses the whole read, before anything is returned to be written;
   *  - a rate-limited GraphQL request is NOT a fallback: the error travels to
   *    the transport's backoff (REST would be refused the same way).
   *
   * Nothing is retried here: a 429 is waited out by the caller's transport
   * decorator, which repeats only the refused request — files already read stay.
   */
  async revisionFiles(ref: string, opts: RevisionFilesOptions): Promise<RemoteArchive> {
    const commitSha = await this.fullShaOf(ref);
    const label = `${this.host}/${this.projectPath}@${commitSha}`;
    const entries = await this.readTree(commitSha);
    for (const entry of entries) {
      if (!isSafeRevisionPath(entry.path)) {
        throw new GitLabRemoteError(
          "rejected",
          `ExoSync: the tree of ${label} names ${JSON.stringify(entry.path)}, which is not a safe relative path — nothing was read or written`,
        );
      }
      // bug 189b027f — the tree lists a symbolic link as a `blob`; written as
      // a file it would hold the link's target text. The CLI's archive path
      // refuses a pack with a link, so the mount does too.
      if (entry.mode === SYMLINK_MODE) {
        throw new GitLabRemoteError(
          "rejected",
          `ExoSync: the tree of ${label} names ${JSON.stringify(entry.path)}, a symbolic link — a knowledge pack with links is not mounted; nothing was read or written`,
        );
      }
    }
    if (opts.maxBytes !== undefined) await this.refuseOverCapBySize(commitSha, label, entries, opts.maxBytes);
    const encoder = new TextEncoder();
    const files: MountFile[] = [];
    let total = 0;
    const keep = (path: string, content: Uint8Array): void => {
      total += content.byteLength;
      if (opts.maxBytes !== undefined && total > opts.maxBytes) {
        throw new GitLabRemoteError(
          "rejected",
          `ExoSync: the files of ${label} exceed maxBytes (${total} > ${opts.maxBytes}) — nothing was written`,
        );
      }
      files.push({ relPath: path, content });
    };
    for (let i = 0; i < entries.length; i += GITLAB_GRAPHQL_BLOB_BATCH) {
      const batch = entries.slice(i, i + GITLAB_GRAPHQL_BLOB_BATCH);
      const texts = await this.graphqlBlobTexts(
        commitSha,
        batch.map((e) => e.path),
      );
      for (const entry of batch) {
        const expected = entry.blobSha.toLowerCase();
        const text = texts.get(entry.path);
        if (text !== undefined) {
          const bytes = encoder.encode(text);
          if ((await gitBlobSha(bytes, opts.sha1)) === expected) {
            keep(entry.path, bytes);
            continue;
          }
        }
        const raw = await this.blobBytes(entry.blobSha);
        if ((await gitBlobSha(raw, opts.sha1)) !== expected) {
          throw new GitLabRemoteError(
            "fatal",
            `ExoSync: the content of ${entry.path} in ${label} does not match its blob id ${entry.blobSha} — nothing was written`,
          );
        }
        keep(entry.path, raw);
      }
    }
    return { commitSha, files };
  }

  /**
   * bug 189b027f — the byte cap judged before any content is requested: the
   * sizes of every path, in batches of {@link GITLAB_GRAPHQL_BLOB_BATCH}, summed;
   * over the cap ⇒ refused. A size the answer does not carry (a failed request,
   * a missing node, an unreadable value) is left to the check as files arrive.
   */
  private async refuseOverCapBySize(
    commitSha: string,
    label: string,
    entries: ReadonlyArray<RemoteTreeEntry>,
    maxBytes: number,
  ): Promise<void> {
    let known = 0;
    for (let i = 0; i < entries.length; i += GITLAB_GRAPHQL_BLOB_BATCH) {
      const batch = entries.slice(i, i + GITLAB_GRAPHQL_BLOB_BATCH);
      const sizes = await this.graphqlBlobSizes(
        commitSha,
        batch.map((e) => e.path),
      );
      for (const entry of batch) known += sizes.get(entry.path) ?? 0;
      if (known > maxBytes) {
        throw new GitLabRemoteError(
          "rejected",
          `ExoSync: the files of ${label} exceed maxBytes by their sizes (${known} > ${maxBytes}) — no content was read, nothing was written`,
        );
      }
    }
  }

  /**
   * path → size of ONE GraphQL `blobs { path size }` request (see
   * {@link refuseOverCapBySize}). Empty when the request fails for any reason
   * but a rate limit; a node without a readable non-negative size is absent.
   */
  private async graphqlBlobSizes(ref: string, paths: string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    let resp: RestCommitResponse;
    try {
      resp = await this.t({
        method: "POST",
        url: this.graphqlUrl,
        contentType: "application/json",
        body: JSON.stringify({
          query: GRAPHQL_SIZES_QUERY,
          variables: { fullPath: this.projectPath, ref, paths },
        }),
      });
    } catch (err) {
      if (classifyGitLabError(err) === "rate-limit") throw err;
      return sizes;
    }
    const blobs = asRecord(
      asRecord(asRecord(asRecord(resp.json)?.data)?.project)?.repository,
    )?.blobs;
    const nodes = asRecord(blobs)?.nodes;
    if (!Array.isArray(nodes)) return sizes;
    for (const node of nodes) {
      const rec = asRecord(node);
      const path = rec?.path;
      const raw = rec?.size;
      const size =
        typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (typeof path === "string" && Number.isSafeInteger(size) && size >= 0) sizes.set(path, size);
    }
    return sizes;
  }

  /**
   * path → text of ONE GraphQL `blobs` request (see {@link revisionFiles}).
   * Empty when the request fails for any reason but a rate limit — every path
   * of the batch then goes through REST; a path the answer leaves out, or
   * answers with a non-string text, is simply absent from the map.
   */
  private async graphqlBlobTexts(ref: string, paths: string[]): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    let resp: RestCommitResponse;
    try {
      resp = await this.t({
        method: "POST",
        url: this.graphqlUrl,
        contentType: "application/json",
        body: JSON.stringify({
          query: GRAPHQL_BLOBS_QUERY,
          variables: { fullPath: this.projectPath, ref, paths },
        }),
      });
    } catch (err) {
      if (classifyGitLabError(err) === "rate-limit") throw err;
      return texts;
    }
    const blobs = asRecord(
      asRecord(asRecord(asRecord(resp.json)?.data)?.project)?.repository,
    )?.blobs;
    const nodes = asRecord(blobs)?.nodes;
    if (!Array.isArray(nodes)) return texts;
    for (const node of nodes) {
      const rec = asRecord(node);
      const path = rec?.path;
      const text = rec?.rawTextBlob;
      // Looked up by tree path only: a node for a path not asked for is never read.
      if (typeof path === "string" && typeof text === "string") texts.set(path, text);
    }
    return texts;
  }

  /** The full SHA of `ref`: a 40-hex ref as given (lower-cased), a branch name through its head. */
  private async fullShaOf(ref: string): Promise<string> {
    return /^[0-9a-f]{40}$/i.test(ref) ? ref.toLowerCase() : this.headSha(ref);
  }

  /**
   * Commit `writes` + `deletions` on `branch` with ONE
   * `POST repository/commits` (req 8df8c12c, RFC abf58840 §Ч2 «Запись»):
   *
   *  - a written path present in the tree of the examined head is `update`,
   *    an absent one `create`; a deletion is `delete`;
   *  - `update` and `delete` carry `last_commit_id` = the examined head: the
   *    server refuses the commit when the path's last commit on the branch is
   *    no longer its last commit there (a concurrent writer touched it) —
   *    `race`, re-read and retry ({@link classifyGitLabError});
   *  - content always travels `encoding: base64` (text as its UTF-8 bytes, a
   *    binary file byte for byte), so no text is re-encoded on the way.
   *
   * The examined head is `examinedHead`, else `requireHead`, else the branch
   * head read here. Which written paths exist AT THE EXAMINED HEAD — never at
   * the branch as it is now: a path created since then must go as `create`
   * and be refused (race), not as an `update` that GitLab would pass for a
   * path with no last commit at `last_commit_id` (issue 438657) — comes from
   * the caller's `headTree` when given (the sync engine read it this
   * iteration), else from a `HEAD repository/files` probe per path for a
   * batch of at most {@link GITLAB_PATH_PROBE_LIMIT} paths, else from the
   * tree of the examined head. `requireHead` cannot be a branch
   * compare-and-swap on GitLab: the guard is per path, through
   * `last_commit_id` ({@link GITLAB_CAPS} `branchCompareAndSwap: false`).
   *
   * Deletions go first in the action list, so a file replaced by a folder of
   * the same name (or the reverse) within one batch is not refused.
   *
   * Refused before the commit request: an empty batch, a path both written and
   * deleted, a body above {@link GITLAB_COMMIT_BODY_LIMIT_BYTES}.
   */
  async commitBatch(params: CommitBatchParams): Promise<string> {
    const where = `${this.host}/${this.projectPath}@${params.branch}`;
    const deletions = params.deletions ?? [];
    if (params.writes.size === 0 && deletions.length === 0) {
      throw new GitLabRemoteError("rejected", `ExoSync: an empty commit to GitLab ${where} — nothing was sent`);
    }
    const both = deletions.filter((p) => params.writes.has(p));
    if (both.length > 0) {
      throw new GitLabRemoteError(
        "fatal",
        `ExoSync: ${both.join(", ")} both written and deleted in one commit to GitLab ${where} — nothing was sent`,
      );
    }
    const state = await this.project();
    const head = params.examinedHead ?? params.requireHead ?? (await this.headSha(params.branch));
    const exists = await this.existingAt(head, [...params.writes.keys()], params.headTree);
    const actions: GitLabCommitAction[] = [];
    for (const path of deletions) {
      actions.push({ action: "delete", file_path: path, last_commit_id: head });
    }
    for (const [path, content] of params.writes) {
      const present = exists.has(path);
      actions.push({
        action: present ? "update" : "create",
        file_path: path,
        encoding: "base64",
        content: base64Content(content),
        ...(present ? { last_commit_id: head } : {}),
      });
    }
    const body = JSON.stringify({
      branch: params.branch,
      commit_message: params.message,
      actions,
      stats: false,
    });
    const size = new TextEncoder().encode(body).byteLength;
    if (size > GITLAB_COMMIT_BODY_LIMIT_BYTES) {
      throw new GitLabRemoteError(
        "rejected",
        `ExoSync: the commit to GitLab ${where} is ${size} bytes, above the limit of ${GITLAB_COMMIT_BODY_LIMIT_BYTES} bytes (20 MiB) — nothing was sent. ExoSync cannot split it: put the large files on GitLab by hand (RFC abf58840, decision big-commit); until then this repository's local changes stay unsent, and \`exosync pull\` still brings the remote ones`,
      );
    }
    const resp = await this.t({
      method: "POST",
      url: `${this.projectBase(state)}/repository/commits`,
      contentType: "application/json",
      body,
    });
    const id = asRecord(resp.json)?.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new GitLabRemoteError("fatal", `ExoSync: malformed commit response for ${where} (no id)`);
    }
    return id;
  }

  /** Which of `paths` exist at `head` — see {@link commitBatch}. */
  private async existingAt(
    head: string,
    paths: readonly string[],
    headTree: ReadonlyMap<string, string> | undefined,
  ): Promise<{ has(path: string): boolean }> {
    if (headTree !== undefined) return headTree;
    if (paths.length <= GITLAB_PATH_PROBE_LIMIT) {
      const found = new Set<string>();
      for (const path of paths) {
        try {
          await this.blobIdAt(path, head);
          found.add(path);
        } catch (err) {
          // 404 on the file at that revision: the path is absent there.
          if (this.classify(err) !== "not-found") throw err;
        }
      }
      return found;
    }
    return new Map((await this.listTree(head)).map((e) => [e.path, e.blobSha] as const));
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
