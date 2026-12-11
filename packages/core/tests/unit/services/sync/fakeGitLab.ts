/**
 * FakeGitLabRepo — an in-memory GitLab REST v4 project for ExoSync tests
 * (RFC abf58840 Ф1t, requirement 80e1d531-a7c1-438a-9e53-59a600b0a090).
 *
 * It answers at the HTTP level (method, URL, headers, body → status, headers,
 * body bytes), so the GitLab provider of Ф3/Ф4 is exercised through its real
 * request building and response parsing, and the process-level HTTP spy
 * (`httpSpy.ts`) can route `fetch` to it by host. It does NOT depend on the
 * engine's transport type: the port of Ф1 is being written in parallel.
 *
 * Semantics follow RFC abf58840 §«что установлено по документации и исходникам
 * GitLab». Every refusal text EXPORTED below is verbatim from the GitLab sources
 * at gitlab-org/gitlab master @ 2afeaf111077c5ce7a34d951b461841976de123d
 * (fetched 2026-12-04) and names its file and line. Other 404 bodies follow the
 * `not_found!` shape ("404 <Thing> Not Found", lib/api/helpers.rb) without a
 * per-endpoint check, and refusals starting with "FakeGitLabRepo:" are the
 * stand's own (a feature it does not model).
 *
 * Deliberately NOT modelled (a request using them gets HTTP 400 naming the
 * stand, so a provider relying on them fails loud instead of silently passing):
 * offset pagination of the tree, `path=` of the tree, `chmod` actions,
 * non-raw `blobs/:sha`, GET of `files/:path`.
 */

import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { GitObjectStore, toBytes, type FileContent, type StoredCommit } from "./gitObjectStore";

/** Source revision the texts below were copied from. */
export const GITLAB_SOURCE_REVISION = "2afeaf111077c5ce7a34d951b461841976de123d";

/** app/services/files/multi_service.rb:71 (`validate_file_status!`). */
export const FILE_CHANGED_TEXT = "The file has changed since you started editing it";
/** lib/gitlab/gitaly_client/operation_service.rb:746 (`ERROR_TYPE_FILE_EXISTS`). */
export const FILE_EXISTS_TEXT = "A file with this name already exists";
/** lib/gitlab/gitaly_client/operation_service.rb:748 (`ERROR_TYPE_FILE_NOT_FOUND`). */
export const FILE_NOT_FOUND_TEXT = "A file with this name doesn't exist";
/** lib/gitlab/gitaly_client/operation_service.rb:621 (`reference_update` detailed error). */
export const refUpdateText = (ref: string): string =>
  `Could not update ${ref}. Please refresh and try again.`;
/** lib/api/commits.rb:82 (`authorize_push_to_branch!` → `forbidden!`, lib/api/helpers.rb:642). */
export const PROTECTED_BRANCH_TEXT = "403 Forbidden - You are not allowed to push into this branch";
/** app/services/commits/create_service.rb:101 (`validate_on_branch!`). */
export const NOT_ON_BRANCH_TEXT = "You can only create or edit files when you are on a branch";
/** app/services/commits/create_service.rb:111 (`validate_branch_existence!`). */
export const branchExistsText = (branch: string): string =>
  `A branch called '${branch}' already exists. Switch to that branch in order to make changes`;
/** app/services/commits/create_service.rb:91 / :93 (`validate_start_sha!`). */
export const invalidStartShaText = (sha: string): string => `Invalid start_sha '${sha}'`;
export const cannotFindStartShaText = (sha: string): string => `Cannot find start_sha '${sha}'`;
/** lib/gitlab/gitaly_client/operation_service.rb:740-744 (index errors of a commit). */
export const invalidPathText = (path: string): string => `invalid path: '${path}'`;
export const DIRECTORY_EXISTS_TEXT = "A directory with this name already exists";
export const DIRECTORY_TRAVERSAL_TEXT = "Path cannot include directory traversal";
/** lib/api/commits.rb:138-144, :194, :199-214 (`validate_commits_attrs!` / `validate_commit_action!`), rendered by `bad_request!` (lib/api/helpers.rb:646). */
export const badRequestText = (reason: string): string => `400 Bad request - ${reason}`;
/**
 * gitlab.com's answer to a repository-archive request carrying
 * `Sec-Fetch-Mode: cors` (`{"message":"406 Not Acceptable"}`), measured
 * 2026-12-05 — not from the sources (ems__Bug 68b1c4a1).
 */
export const ARCHIVE_SEC_FETCH_CORS_TEXT = "406 Not Acceptable";
/**
 * gitlab.com's GraphQL complexity ceiling and the cost of a `blobs(paths)`
 * query with N paths: 2·N + 24 — measured 2026-12-11 (250 paths → «Query has
 * complexity of 524, which exceeds max complexity of 250»; 100 paths answer).
 */
export const GRAPHQL_MAX_COMPLEXITY = 250;
export const graphqlBlobsComplexity = (paths: number): number => 2 * paths + 24;
/** rack-oauth2 DEFAULT_DESCRIPTION[:insufficient_scope] (lib/api/api_guard.rb:252 falls back to it). */
export const INSUFFICIENT_SCOPE_DESCRIPTION =
  "The request requires higher privileges than provided by the access token.";

export interface StandRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

export interface StandResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** `init` subset the stand reads from a `fetch` call. */
export interface StandFetchInit {
  method?: string;
  headers?: Record<string, string> | Array<[string, string]> | { forEach: (cb: (v: string, k: string) => void) => void };
  body?: string | Uint8Array | ArrayBuffer | null;
}

export type StandFetch = (input: string | URL | { url: string }, init?: StandFetchInit) => Promise<Response>;

export interface FakeGitLabOptions {
  host?: string;
  projectId?: number;
  projectPath?: string;
  branch?: string;
  version?: string;
  /** Accepted token; `null` = no authentication required. */
  token?: string | null;
  tokenScopes?: Array<"api" | "read_api">;
  protectedBranches?: string[];
}

interface CommitAction {
  action?: string;
  file_path?: string;
  previous_path?: string;
  content?: string | null;
  encoding?: string;
  last_commit_id?: string;
}

class HttpFailure extends Error {
  constructor(
    readonly status: number,
    readonly payload: unknown,
    readonly extraHeaders: Record<string, string> = {},
  ) {
    super(`HTTP ${status}`);
  }
}

const message = (status: number, text: string): HttpFailure => new HttpFailure(status, { message: text });

function json(status: number, payload: unknown, headers: Record<string, string> = {}): StandResponse {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    body: new Uint8Array(Buffer.from(JSON.stringify(payload), "utf-8")),
  };
}

function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace("Z", "+00:00");
}

const wireHeader = (value: string): string => Buffer.from(value, "utf-8").toString("latin1");
const encodeToken = (path: string): string => Buffer.from(path, "utf-8").toString("base64url");
const decodeToken = (token: string): string => Buffer.from(token, "base64url").toString("utf-8");

export class FakeGitLabRepo {
  readonly store = new GitObjectStore();
  readonly host: string;
  readonly projectId: number;
  readonly projectPath: string;
  readonly branch: string;
  version: string;
  token: string | null;
  tokenScopes: Array<"api" | "read_api">;
  protectedBranches: Set<string>;

  /** Race hook: fires after the `last_commit_id` checks, before the actions are applied. */
  onAfterValidate?: () => void;
  /** Race hook: fires after the commit object is built, before the branch is moved. */
  onBeforeRefUpdate?: () => void;
  /** When set, a POST commits is refused as a server-side pre-receive rejection with this text. */
  preReceiveError?: string;

  /**
   * Test hook (RFC abf58840 Ф6): answers a request instead of the stand when it
   * returns a response — a rate limit, a server error, a forged body. Called
   * after the request is recorded in {@link requests}.
   */
  interceptor?: (req: { method: string; path: string; body?: string | Uint8Array }) => StandResponse | undefined;
  /**
   * Test hook (Ф6): the `rawTextBlob` the GraphQL route answers for `path`
   * (the stand's own value is passed in); `undefined` keeps the stand's own.
   */
  graphqlTextOverride?: (path: string, text: string | null) => string | null | undefined;

  /** Every request the stand answered: method + path with query (no host). */
  readonly requests: Array<{ method: string; path: string }> = [];

  /**
   * `initialFiles === null` creates an EMPTY project (no branch, no commit);
   * otherwise the branch gets one initial commit with the files.
   */
  constructor(initialFiles: Record<string, FileContent> | null = {}, opts: FakeGitLabOptions = {}) {
    this.host = opts.host ?? "gitlab.stand.test";
    this.projectId = opts.projectId ?? 4242;
    this.projectPath = opts.projectPath ?? "group/repo";
    this.branch = opts.branch ?? "main";
    this.version = opts.version ?? "18.6.0";
    this.token = opts.token === undefined ? "glpat-stand-token" : opts.token;
    this.tokenScopes = opts.tokenScopes ?? ["api"];
    this.protectedBranches = new Set(opts.protectedBranches ?? []);
    if (initialFiles !== null) this.store.commitFiles(this.branch, initialFiles, "init");
  }

  get baseUrl(): string {
    return `https://${this.host}/api/v4`;
  }

  /** Base URL of this project addressed by its numeric id. */
  get projectUrl(): string {
    return `${this.baseUrl}/projects/${this.projectId}`;
  }

  headSha(): string | undefined {
    return this.store.refs.get(this.branch);
  }

  /** Test-side direct commit ("device B" / "another client"). */
  commitDirect(files: Record<string, FileContent>, message = "direct", deletes: string[] = []): string {
    return this.store.commitFiles(this.branch, files, message, deletes);
  }

  headText(path: string): string | undefined {
    const head = this.headSha();
    if (head === undefined) return undefined;
    const sha = this.store.blobAt(head, path);
    return sha === undefined ? undefined : this.store.blob(sha)!.toString("utf-8");
  }

  headBytes(path: string): Buffer | undefined {
    const head = this.headSha();
    if (head === undefined) return undefined;
    const sha = this.store.blobAt(head, path);
    return sha === undefined ? undefined : this.store.blob(sha);
  }

  /** `fetch`-shaped entry point (real `Response` objects, never throws on non-2xx). */
  fetch: StandFetch = async (input, init) => {
    // A `Request` object carries method, headers and body itself; `init` overrides it (as in fetch).
    const request = input instanceof Request ? input : undefined;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    const addHeaders = (h: StandFetchInit["headers"]): void => {
      if (Array.isArray(h)) for (const [k, v] of h) headers[k.toLowerCase()] = v;
      else if (h !== undefined && typeof (h as { forEach?: unknown }).forEach === "function")
        (h as { forEach: (cb: (v: string, k: string) => void) => void }).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      else if (h !== undefined) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v as string;
    };
    // As in `new Request(request, init)`: headers given in init REPLACE the request's.
    addHeaders(init?.headers !== undefined ? init.headers : request?.headers);
    const raw =
      init?.body !== undefined
        ? init.body
        : request !== undefined && request.body !== null
          ? new Uint8Array(await request.clone().arrayBuffer())
          : undefined;
    const body =
      raw === undefined || raw === null
        ? undefined
        : typeof raw === "string"
          ? raw
          : raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : raw;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const resp = await this.handle({ method, url, headers, body });
    const noBody = method === "HEAD" || resp.status === 204;
    return new Response(noBody ? null : Buffer.from(resp.body), { status: resp.status, headers: resp.headers });
  };

  async handle(req: StandRequest): Promise<StandResponse> {
    const url = new URL(req.url);
    if (url.host !== this.host) {
      // The spy routes by host; a request for another host reaching the stand is a wiring bug.
      throw new Error(`FakeGitLabRepo(${this.host}) refused a request for host ${url.host}`);
    }
    const method = req.method.toUpperCase();
    const rawPath = url.href.slice(url.origin.length).split("?")[0];
    this.requests.push({ method, path: url.href.slice(url.origin.length) });
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) headers[k.toLowerCase()] = v;
    const intercepted = this.interceptor?.({ method, path: url.href.slice(url.origin.length), body: req.body });
    if (intercepted !== undefined) return intercepted;
    try {
      return this.route(method, rawPath, url.searchParams, headers, req.body);
    } catch (e) {
      if (e instanceof HttpFailure) return json(e.status, e.payload, e.extraHeaders);
      throw e;
    }
  }

  // ── routing ──────────────────────────────────────────────────────────────

  private route(
    method: string,
    rawPath: string,
    query: URLSearchParams,
    headers: Record<string, string>,
    body: string | Uint8Array | undefined,
  ): StandResponse {
    if (method === "POST" && rawPath === "/api/graphql") return this.postGraphql(headers, body);
    if (!rawPath.startsWith("/api/v4/")) throw new HttpFailure(404, { error: "404 Not Found" });
    const path = rawPath.slice("/api/v4".length);
    const write = method === "POST";
    this.authenticate(headers, write);

    if (method === "GET" && path === "/version") {
      return json(200, { version: this.version, revision: "0123456789a", kas: { enabled: false } });
    }

    const m = /^\/projects\/([^/]+)(\/.*)?$/.exec(path);
    if (m === null) throw new HttpFailure(404, { error: "404 Not Found" });
    const rest = m[2] ?? "";
    const routable =
      rest === "" ||
      /^\/repository\/(branches\/[^/]+|commits(\/[^/]+)?|tree|blobs\/[^/]+\/raw|files\/[^/]+|archive\.tar\.gz)$/.test(rest);
    if (!routable) throw new HttpFailure(404, { error: "404 Not Found" });
    this.findProject(m[1]);

    if (method === "GET" && rest === "") return json(200, this.projectEntity());

    let r: RegExpExecArray | null;
    if (method === "GET" && (r = /^\/repository\/branches\/([^/]+)$/.exec(rest))) {
      return this.getBranch(decodeURIComponent(r[1]));
    }
    if (method === "GET" && (r = /^\/repository\/commits\/([^/]+)$/.exec(rest))) {
      const sha = this.store.resolve(decodeURIComponent(r[1]));
      if (sha === undefined) throw message(404, "404 Commit Not Found");
      return json(200, this.commitEntity(this.store.commit(sha)!));
    }
    if (method === "GET" && rest === "/repository/tree") return this.getTree(query);
    if (method === "GET" && rest === "/repository/commits") return this.listCommits(query);
    if (method === "GET" && (r = /^\/repository\/blobs\/([^/]+)\/raw$/.exec(rest))) {
      const bytes = this.store.blob(decodeURIComponent(r[1]));
      if (bytes === undefined) throw message(404, "404 Blob Not Found");
      return { status: 200, headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes) };
    }
    if (method === "HEAD" && (r = /^\/repository\/files\/([^/]+)$/.exec(rest))) {
      return this.headFile(decodeURIComponent(r[1]), query);
    }
    if (method === "GET" && rest === "/repository/archive.tar.gz") {
      // Measured on gitlab.com 2026-12-05 (ems__Bug 68b1c4a1), not taken from
      // the sources: the archive is refused with 406 when the request carries
      // `Sec-Fetch-Mode: cors` — the header Node's `fetch` adds by itself —
      // while every other endpoint answers it normally.
      if (headers["sec-fetch-mode"] === "cors") throw message(406, ARCHIVE_SEC_FETCH_CORS_TEXT);
      return this.getArchive(query);
    }
    if (method === "POST" && rest === "/repository/commits") return this.postCommits(body);
    throw message(400, `FakeGitLabRepo: ${method} ${rest} is not modelled by the stand`);
  }

  private authenticate(headers: Record<string, string>, write: boolean): void {
    if (this.token === null) return;
    const bearer = /^Bearer (.+)$/.exec(headers["authorization"] ?? "");
    const presented = headers["private-token"] ?? bearer?.[1];
    if (presented !== this.token) throw message(401, "401 Unauthorized");
    const needed = write ? ["api"] : ["api", "read_api"];
    if (!this.tokenScopes.some((s) => needed.includes(s))) {
      throw new HttpFailure(
        403,
        { error: "insufficient_scope", error_description: INSUFFICIENT_SCOPE_DESCRIPTION, scope: "api" },
        {
          "www-authenticate":
            `Bearer realm="Protected by OAuth 2.0", error="insufficient_scope", ` +
            `error_description="${INSUFFICIENT_SCOPE_DESCRIPTION}", scope="api"`,
        },
      );
    }
  }

  /** Numeric id, or the URL-ENCODED full path (`group%2Frepo`). */
  private findProject(segment: string): void {
    const ok = /^\d+$/.test(segment)
      ? Number(segment) === this.projectId
      : decodeURIComponent(segment) === this.projectPath;
    if (!ok) throw message(404, "404 Project Not Found");
  }

  private projectEntity(): Record<string, unknown> {
    const empty = this.headSha() === undefined;
    return {
      id: this.projectId,
      path: this.projectPath.split("/").pop(),
      path_with_namespace: this.projectPath,
      default_branch: empty ? null : this.branch,
      empty_repo: empty,
      web_url: `https://${this.host}/${this.projectPath}`,
    };
  }

  private commitEntity(c: StoredCommit, stats?: { additions: number; deletions: number }): Record<string, unknown> {
    // ⛔ No tree id: GitLab's Commit/CommitDetail entities do not expose it (RFC abf58840 §Контекст).
    const entity: Record<string, unknown> = {
      id: c.sha,
      short_id: c.sha.slice(0, 8),
      created_at: isoTime(c.time),
      parent_ids: [...c.parents],
      title: c.message.split("\n")[0],
      message: c.message,
      author_name: c.authorName,
      author_email: c.authorEmail,
      authored_date: isoTime(c.time),
      committer_name: c.authorName,
      committer_email: c.authorEmail,
      committed_date: isoTime(c.time),
      trailers: {},
      extended_trailers: {},
      web_url: `https://${this.host}/${this.projectPath}/-/commit/${c.sha}`,
    };
    if (stats !== undefined) {
      entity.stats = { ...stats, total: stats.additions + stats.deletions };
      entity.status = null;
      entity.project_id = this.projectId;
      entity.last_pipeline = null;
    }
    return entity;
  }

  private getBranch(name: string): StandResponse {
    const sha = this.store.refs.get(name);
    if (sha === undefined) throw message(404, "404 Branch Not Found");
    return json(200, {
      name,
      commit: this.commitEntity(this.store.commit(sha)!),
      merged: false,
      protected: this.protectedBranches.has(name),
      default: name === this.branch,
      developers_can_push: !this.protectedBranches.has(name),
      web_url: `https://${this.host}/${this.projectPath}/-/tree/${name}`,
    });
  }

  /**
   * GET repository/commits (lib/api/commits.rb, list): newest first along the
   * first-parent chain from `ref_name` (default: the branch), OFFSET pagination
   * (`page`, `per_page` ≤ 100, default 20) with `x-next-page` empty on the last
   * page and a `rel="next"` link. `path` keeps the commits whose blob at the
   * path differs from their first parent's. The stand's history is linear, so
   * `first_parent` changes nothing and `follow` (rename following, 18.10) is
   * accepted and ignored; any other parameter is refused as not modelled, so a
   * provider sending one fails loud.
   */
  private listCommits(query: URLSearchParams): StandResponse {
    const known = new Set(["ref_name", "path", "first_parent", "follow", "per_page", "page"]);
    for (const key of query.keys()) {
      if (!known.has(key)) throw message(400, `FakeGitLabRepo: commits list parameter ${key} is not modelled`);
    }
    const ref = query.get("ref_name") ?? this.branch;
    let cur = this.store.resolve(ref);
    if (cur === undefined) throw message(404, "404 Reference Not Found");
    const path = query.get("path");
    const chain: StoredCommit[] = [];
    while (cur !== undefined) {
      const c: StoredCommit = this.store.commit(cur)!;
      const parent = c.parents[0];
      const touched =
        path === null ||
        this.store.blobAt(cur, path) !== (parent === undefined ? undefined : this.store.blobAt(parent, path));
      if (touched) chain.push(c);
      cur = parent;
    }
    // Same 1..100 clamp and default 20 as the tree, written apart so the tree's
    // mutant anchors (M5, M38) stay unique.
    const requested = Number(query.get("per_page") ?? 20);
    const perPage = Number.isFinite(requested) && requested >= 1 ? Math.min(Math.floor(requested), 100) : 20;
    const page = Math.max(Math.floor(Number(query.get("page") ?? "1")) || 1, 1);
    const start = (page - 1) * perPage;
    const slice = chain.slice(start, start + perPage);
    const hasNext = start + perPage < chain.length;
    const headers: Record<string, string> = {
      "x-page": String(page),
      "x-per-page": String(perPage),
      "x-next-page": hasNext ? String(page + 1) : "",
      "x-prev-page": page > 1 ? String(page - 1) : "",
    };
    if (hasNext) {
      const next = new URLSearchParams(query);
      next.set("page", String(page + 1));
      next.set("per_page", String(perPage));
      headers.link = `<${this.projectUrl}/repository/commits?${next.toString()}>; rel="next"`;
    }
    return json(200, slice.map((c) => this.commitEntity(c)), headers);
  }

  /**
   * `POST /api/graphql` — only the `project(fullPath).repository.blobs(ref,
   * paths) { nodes { path rawTextBlob } }` read of RFC abf58840 Ф6 and its
   * `{ nodes { path size } }` sibling (bug 189b027f) are modelled
   * (any other query gets the stand's own 400). Answers as gitlab.com does
   * (measured 2026-12-11): a path absent at the revision is left out; a binary
   * blob (a NUL byte or invalid UTF-8) answers `rawTextBlob: null`; a project
   * the path does not name answers `project: null`; a query above the
   * complexity ceiling answers HTTP 200 with `errors` and no data.
   */
  private postGraphql(headers: Record<string, string>, body: string | Uint8Array | undefined): StandResponse {
    this.authenticate(headers, false);
    const text = typeof body === "string" ? body : body === undefined ? "" : Buffer.from(body).toString("utf-8");
    let parsed: { query?: unknown; variables?: Record<string, unknown> };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      throw message(400, "FakeGitLabRepo: GraphQL body is not JSON");
    }
    const vars = parsed.variables ?? {};
    const paths = vars.paths;
    if (
      typeof parsed.query !== "string" ||
      !/blobs\(ref: \$ref, paths: \$paths\)/.test(parsed.query) ||
      !/nodes \{ path (rawTextBlob|size) \}/.test(parsed.query) ||
      typeof vars.fullPath !== "string" ||
      typeof vars.ref !== "string" ||
      !Array.isArray(paths) ||
      !paths.every((p): p is string => typeof p === "string")
    ) {
      throw message(400, "FakeGitLabRepo: only the repository.blobs(ref, paths) GraphQL read is modelled");
    }
    const cost = graphqlBlobsComplexity(paths.length);
    if (cost > GRAPHQL_MAX_COMPLEXITY) {
      return json(200, {
        errors: [{ message: `Query has complexity of ${cost}, which exceeds max complexity of ${GRAPHQL_MAX_COMPLEXITY}` }],
      });
    }
    if (vars.fullPath !== this.projectPath) return json(200, { data: { project: null } });
    const commit = this.store.resolve(vars.ref);
    // The sizes read (bug 189b027f): `size` is a GraphQL BigInt — a decimal
    // string on the wire.
    if (/nodes \{ path size \}/.test(parsed.query)) {
      const sized: Array<{ path: string; size: string }> = [];
      for (const path of paths) {
        const sha = commit === undefined ? undefined : this.store.blobAt(commit, path);
        if (sha === undefined) continue;
        sized.push({ path, size: String(this.store.blob(sha)!.byteLength) });
      }
      return json(200, { data: { project: { repository: { blobs: { nodes: sized } } } } });
    }
    const nodes: Array<{ path: string; rawTextBlob: string | null }> = [];
    for (const path of paths) {
      const sha = commit === undefined ? undefined : this.store.blobAt(commit, path);
      if (sha === undefined) continue;
      const bytes = this.store.blob(sha)!;
      let own: string | null;
      try {
        own = bytes.includes(0) ? null : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        own = null;
      }
      const forced = this.graphqlTextOverride?.(path, own);
      nodes.push({ path, rawTextBlob: forced === undefined ? own : forced });
    }
    return json(200, { data: { project: { repository: { blobs: { nodes } } } } });
  }

  private getTree(query: URLSearchParams): StandResponse {
    if (query.get("pagination") !== "keyset") {
      throw message(400, "FakeGitLabRepo: only pagination=keyset is modelled for the tree");
    }
    if (query.has("path")) throw message(400, "FakeGitLabRepo: tree path= is not modelled");
    const sha = this.store.resolve(query.get("ref") ?? this.branch);
    if (sha === undefined) throw message(404, "404 Tree Not Found");
    const all = this.store.listTree(this.store.commit(sha)!.treeSha);
    const entries = query.get("recursive") === "true" ? all : all.filter((e) => !e.path.includes("/"));
    const perPage = Math.min(Math.max(Number(query.get("per_page") ?? "20") || 20, 1), 100);
    const token = query.get("page_token");
    let start = 0;
    if (token !== null) {
      const after = decodeToken(token);
      const idx = entries.findIndex((e) => e.path === after);
      if (idx < 0) throw message(400, "FakeGitLabRepo: unknown page_token");
      start = idx + 1;
    }
    const page = entries.slice(start, start + perPage);
    const headers: Record<string, string> = {};
    if (start + perPage < entries.length) {
      const next = new URLSearchParams({
        id: String(this.projectId),
        page_token: encodeToken(page[page.length - 1].path),
        pagination: "keyset",
        per_page: String(perPage),
        recursive: query.get("recursive") ?? "false",
        ref: query.get("ref") ?? this.branch,
      });
      headers.link = `<${this.projectUrl}/repository/tree?${next.toString()}>; rel="next"`;
    }
    // ⛔ No `size` field: GitLab's TreeObject entity carries id/name/type/path/mode only.
    return json(
      200,
      page.map((e) => ({ id: e.sha, name: e.name, type: e.type, path: e.path, mode: e.type === "tree" ? "040000" : e.mode })),
      headers,
    );
  }

  private headFile(filePath: string, query: URLSearchParams): StandResponse {
    const ref = query.get("ref");
    if (ref === null) throw new HttpFailure(400, { error: "ref is missing" });
    const commitSha = this.store.resolve(ref);
    if (commitSha === undefined) throw message(404, "404 Commit Not Found");
    const blobSha = this.store.blobAt(commitSha, filePath);
    if (blobSha === undefined) throw message(404, "404 File Not Found");
    const bytes = this.store.blob(blobSha)!;
    return {
      status: 200,
      headers: {
        "x-gitlab-blob-id": blobSha,
        "x-gitlab-commit-id": commitSha,
        "x-gitlab-last-commit-id": this.store.lastCommitForPath(commitSha, filePath) ?? commitSha,
        // Header values travel as raw UTF-8 bytes; a Node client sees them latin1-decoded.
        "x-gitlab-file-name": wireHeader(filePath.split("/").pop()!),
        "x-gitlab-file-path": wireHeader(filePath),
        "x-gitlab-ref": wireHeader(ref),
        "x-gitlab-size": String(bytes.byteLength),
        "x-gitlab-encoding": "base64",
        "x-gitlab-content-sha256": createHash("sha256").update(bytes).digest("hex"),
      },
      body: new Uint8Array(0),
    };
  }

  private getArchive(query: URLSearchParams): StandResponse {
    const sha = this.store.resolve(query.get("sha") ?? this.branch);
    if (sha === undefined) throw message(404, "404 Not Found");
    const commit = this.store.commit(sha)!;
    // The root folder name is undocumented (GitLab work item 297471); the stand
    // uses `<repo>-<ref>-<sha>` with ref = the requested sha, so a consumer that
    // assumes any particular root name fails here as it would in production.
    const root = `${this.projectPath.split("/").pop()}-${sha}-${sha}`;
    const entries: TarEntry[] = [{ path: `${root}/`, type: "dir", bytes: new Uint8Array(0) }];
    for (const e of this.store.listTree(commit.treeSha)) {
      entries.push(
        e.type === "tree"
          ? { path: `${root}/${e.path}/`, type: "dir", bytes: new Uint8Array(0) }
          : { path: `${root}/${e.path}`, type: "file", bytes: new Uint8Array(this.store.blob(e.sha)!) },
      );
    }
    return {
      status: 200,
      headers: {
        "content-type": "application/x-gzip",
        "content-disposition": `attachment; filename="${root}.tar.gz"`,
      },
      body: writeTarGz({ comment: sha }, entries, commit.time),
    };
  }

  // ── POST repository/commits ─────────────────────────────────────────────

  private postCommits(rawBody: string | Uint8Array | undefined): StandResponse {
    const text = rawBody === undefined ? "" : typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf-8");
    let attrs: Record<string, unknown>;
    try {
      attrs = JSON.parse(text === "" ? "{}" : text) as Record<string, unknown>;
    } catch {
      throw message(400, "FakeGitLabRepo: the body is not JSON (form bodies are not modelled)");
    }
    const bad = (reason: string): HttpFailure => message(400, badRequestText(reason));
    // lib/api/commits.rb — validation order of POST repository/commits.
    // Ruby `blank?`: whitespace-only counts as missing.
    const blank = (v: unknown): boolean => typeof v !== "string" || v.trim() === "";
    if (blank(attrs.branch)) throw bad("branch is required");
    const branch = attrs.branch as string;
    // commits.rb:511 — authorize_push_to_branch! runs before the attribute validation.
    if (this.protectedBranches.has(branch)) throw message(403, PROTECTED_BRANCH_TEXT);
    if (blank(attrs.commit_message)) throw bad("commit_message is required");
    if (attrs.actions === undefined || (Array.isArray(attrs.actions) && attrs.actions.length === 0)) {
      if (attrs.allow_empty === true) throw message(400, "FakeGitLabRepo: allow_empty commits are not modelled");
      throw bad("Provide at least one action, or set allow_empty to true");
    }
    if (!Array.isArray(attrs.actions)) throw bad("actions must be an array");
    if ("start_sha" in attrs && "start_branch" in attrs) throw bad("start_branch, start_sha are mutually exclusive");
    const actions = attrs.actions as CommitAction[];
    actions.forEach((a, i) => {
      for (const key of ["file_path", "previous_path", "last_commit_id"] as const) {
        if (a[key] !== undefined && typeof a[key] !== "string") {
          throw message(400, `FakeGitLabRepo: actions[${i}][${key}] must be a string (GitLab's text not modelled)`);
        }
      }
      if (blank(a.action)) throw bad(`actions[${i}][action] is required`);
      if (blank(a.file_path)) throw bad(`actions[${i}][file_path] is required`);
      if (!["create", "update", "move", "delete", "chmod"].includes(a.action!)) {
        throw bad(`actions[${i}][action] must be one of: create, update, move, delete, chmod`);
      }
      if (a.encoding !== undefined && !["text", "base64"].includes(a.encoding)) {
        throw bad(`actions[${i}][encoding] must be text or base64`);
      }
      if (a.action === "update" && !("content" in a)) throw bad(`actions[${i}][content] is required for update action`);
      if (a.action === "move" && blank(a.previous_path)) throw bad(`actions[${i}][previous_path] is required for move action`);
      if (a.action === "chmod") throw message(400, "FakeGitLabRepo: chmod actions are not modelled");
    });
    const startSha = typeof attrs.start_sha === "string" ? attrs.start_sha : undefined;
    const startBranch =
      typeof attrs.start_branch === "string" ? attrs.start_branch : startSha === undefined ? branch : undefined;
    const emptyRepo = this.store.refs.size === 0;

    // Commits::CreateService#validate! — order as in create_service.rb:70-77.
    if (startSha !== undefined && !/^[0-9a-f]{40}$/.test(startSha)) throw message(400, invalidStartShaText(startSha));
    if (startSha !== undefined && this.store.commit(startSha) === undefined) {
      throw message(400, cannotFindStartShaText(startSha));
    }
    if (startBranch !== undefined && !emptyRepo && !this.store.refs.has(startBranch)) {
      throw message(400, NOT_ON_BRANCH_TEXT);
    }
    const differentBranch = startSha !== undefined || startBranch !== branch;
    if (!emptyRepo && differentBranch && this.store.refs.has(branch) && attrs.force !== true) {
      throw message(400, branchExistsText(branch));
    }

    // Files::MultiService#validate_file_status! — base_service.rb:33-45.
    const startRef = startBranch ?? startSha!;
    for (const a of actions) {
      if (!["update", "move", "delete"].includes(a.action!)) continue;
      const path = a.previous_path ?? a.file_path!;
      if (this.fileHasChanged(startRef, path, a.last_commit_id)) {
        throw message(400, `${FILE_CHANGED_TEXT}: ${path}`);
      }
    }

    this.onAfterValidate?.();

    // Files::MultiService#commit_actions! — no target_sha: applied on the head AS IT IS NOW.
    const parent = this.store.resolve(startRef);
    // The branch value the commit is built against — the expected old value of the ref update.
    const branchAtBuild = this.store.refs.get(branch);
    const flat = parent === undefined ? new Map<string, string>() : this.store.filesAt(parent);
    let additions = 0;
    let deletions = 0;
    const count = (before: string | undefined, after: string | undefined): void => {
      const d = lineStats(before === undefined ? undefined : this.store.blob(before), after === undefined ? undefined : this.store.blob(after));
      additions += d.additions;
      deletions += d.deletions;
    };
    // Gitaly index errors (operation_service.rb:736-748) for a path being written.
    const checkTarget = (path: string): void => {
      const parts = path.split("/");
      if (parts.includes("..")) throw message(400, DIRECTORY_TRAVERSAL_TEXT);
      if (parts.some((p) => p === "" || p === ".")) throw message(400, invalidPathText(path));
      if ([...flat.keys()].some((k) => k.startsWith(`${path}/`))) throw message(400, DIRECTORY_EXISTS_TEXT);
      for (let i = 1; i < parts.length; i++) {
        if (flat.has(parts.slice(0, i).join("/"))) {
          throw message(400, "FakeGitLabRepo: a parent component of the path is a file (Gitaly's text not modelled)");
        }
      }
    };
    for (const a of actions) {
      const path = a.file_path!;
      switch (a.action) {
        case "create": {
          if (flat.has(path)) throw message(400, FILE_EXISTS_TEXT);
          checkTarget(path);
          const sha = this.store.putBlob(decodeContent(a));
          flat.set(path, sha);
          count(undefined, sha);
          break;
        }
        case "update": {
          if (!flat.has(path)) throw message(400, FILE_NOT_FOUND_TEXT);
          const sha = this.store.putBlob(decodeContent(a));
          count(flat.get(path), sha);
          flat.set(path, sha);
          break;
        }
        case "delete": {
          if (!flat.has(path)) throw message(400, FILE_NOT_FOUND_TEXT);
          count(flat.get(path), undefined);
          flat.delete(path);
          break;
        }
        case "move": {
          const from = a.previous_path!;
          if (!flat.has(from)) throw message(400, FILE_NOT_FOUND_TEXT);
          if (flat.has(path)) throw message(400, FILE_EXISTS_TEXT);
          const old = flat.get(from)!;
          flat.delete(from);
          checkTarget(path);
          // multi_service.rb:33-35 — `content: nil` keeps the previous file's contents.
          const sha = a.content === undefined || a.content === null ? old : this.store.putBlob(decodeContent(a));
          count(old, sha);
          flat.set(path, sha);
          break;
        }
      }
    }
    if (this.preReceiveError !== undefined) throw message(400, this.preReceiveError);
    const sha = this.store.writeCommit({
      treeSha: this.store.writeTree(flat),
      parents: parent === undefined ? [] : [parent],
      message: attrs.commit_message as string,
      authorName: typeof attrs.author_name === "string" ? attrs.author_name : undefined,
      authorEmail: typeof attrs.author_email === "string" ? attrs.author_email : undefined,
    });
    this.onBeforeRefUpdate?.();
    if (!this.store.compareAndSetRef(branch, branchAtBuild, sha)) {
      throw message(400, refUpdateText(`refs/heads/${branch}`));
    }
    const withStats = attrs.stats !== false;
    return json(201, this.commitEntity(this.store.commit(sha)!, withStats ? { additions, deletions } : undefined));
  }

  /**
   * base_service.rb:33-45 `file_has_changed?`: no commit id, an untouched path
   * on the branch, or an UNKNOWN commit id all pass silently (issue 438657);
   * otherwise the last commit of the path on the branch must equal the last
   * commit of the path at `last_commit_id`.
   */
  private fileHasChanged(startRef: string, path: string, commitId: string | undefined): boolean {
    if (commitId === undefined || commitId === "") return false;
    const fromBranch = this.store.lastCommitForPath(startRef, path);
    if (fromBranch === undefined) return false;
    const fromCommit = this.store.lastCommitForPath(commitId, path);
    if (fromCommit === undefined) return false;
    return fromBranch !== fromCommit;
  }
}

/** Line additions/deletions between two file versions, as git's diff stats (LCS of lines). */
export function lineStats(before: Buffer | undefined, after: Buffer | undefined): { additions: number; deletions: number } {
  const split = (b: Buffer | undefined): string[] => {
    if (b === undefined || b.byteLength === 0) return [];
    // Lines WITH their terminator: "a" and "a\n" differ, as in git ("\ No newline at end of file").
    return b.toString("utf-8").match(/[^\n]*\n|[^\n]+$/g) ?? [];
  };
  const x = split(before);
  const y = split(after);
  const row = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    let diag = 0;
    for (let j = 1; j <= y.length; j++) {
      const up = row[j];
      row[j] = x[i - 1] === y[j - 1] ? diag + 1 : Math.max(row[j], row[j - 1]);
      diag = up;
    }
  }
  const common = row[y.length];
  return { additions: y.length - common, deletions: x.length - common };
}

function decodeContent(a: CommitAction): Buffer {
  const content = a.content ?? "";
  return a.encoding === "base64" ? Buffer.from(content, "base64") : toBytes(content);
}

// ── tar.gz (ustar + pax), as `git archive` writes it ──────────────────────

export interface TarEntry {
  path: string;
  type: "file" | "dir";
  bytes: Uint8Array;
}

function paxRecords(records: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(records)) {
    const tail = ` ${k}=${v}\n`;
    let len = Buffer.byteLength(tail) + 1;
    while (String(len).length + Buffer.byteLength(tail) !== len) len = String(len).length + Buffer.byteLength(tail);
    parts.push(Buffer.from(`${len}${tail}`, "utf-8"));
  }
  return Buffer.concat(parts);
}

function tarHeader(name: string, size: number, type: string, mode: number, mtime: number): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf-8");
  h.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  h.write(`${mtime.toString(8).padStart(11, "0")}\0`, 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(type, 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return h;
}

function tarBlock(name: string, data: Buffer, type: string, mode: number, mtime: number): Buffer {
  const pad = (512 - (data.byteLength % 512)) % 512;
  return Buffer.concat([tarHeader(name, data.byteLength, type, mode, mtime), data, Buffer.alloc(pad, 0)]);
}

export function writeTarGz(globalPax: Record<string, string>, entries: TarEntry[], mtime: number): Uint8Array {
  const blocks: Buffer[] = [tarBlock("pax_global_header", paxRecords(globalPax), "g", 0o666, mtime)];
  for (const e of entries) {
    let name = e.path;
    if (Buffer.byteLength(name, "utf-8") > 100) {
      blocks.push(tarBlock("PaxHeader", paxRecords({ path: name }), "x", 0o666, mtime));
      name = name.slice(0, 50);
    }
    blocks.push(
      e.type === "dir"
        ? tarBlock(name, Buffer.alloc(0), "5", 0o775, mtime)
        : tarBlock(name, Buffer.from(e.bytes), "0", 0o664, mtime),
    );
  }
  blocks.push(Buffer.alloc(1024, 0));
  return new Uint8Array(gzipSync(Buffer.concat(blocks)));
}

export function readTarGz(gz: Uint8Array): { global: Record<string, string>; entries: TarEntry[] } {
  const buf = gunzipSync(Buffer.from(gz));
  const global: Record<string, string> = {};
  const entries: TarEntry[] = [];
  const parsePax = (data: Buffer): Record<string, string> => {
    const out: Record<string, string> = {};
    let i = 0;
    while (i < data.byteLength) {
      const sp = data.indexOf(0x20, i);
      const len = Number(data.subarray(i, sp).toString("ascii"));
      const rec = data.subarray(sp + 1, i + len - 1).toString("utf-8");
      const eq = rec.indexOf("=");
      out[rec.slice(0, eq)] = rec.slice(eq + 1);
      i += len;
    }
    return out;
  };
  let pendingPath: string | undefined;
  let off = 0;
  while (off + 512 <= buf.byteLength) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString("utf-8").replace(/\0.*$/s, "");
    const size = parseInt(h.subarray(124, 136).toString("ascii").replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(h[156]);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "g") Object.assign(global, parsePax(data));
    else if (type === "x") pendingPath = parsePax(data).path;
    else {
      const path = pendingPath ?? name;
      pendingPath = undefined;
      entries.push({ path, type: type === "5" ? "dir" : "file", bytes: new Uint8Array(data) });
    }
  }
  return { global, entries };
}
