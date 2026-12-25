/**
 * CLI REST commit+push service (experimental, RFC 01a83de8 Phase 0 PoC).
 *
 * Proves commit+push to a GitHub repo works WITHOUT the `git` binary — pure
 * GitHub Git Data API over Node `fetch`. The 4-call orchestration lives in the
 * shared transport-agnostic `restCreateCommit` core (`exocortex` package); this
 * service only supplies the `fetch`-backed transport + PAT redaction + `gh
 * auth token` resolution. The Obsidian plugin reuses the SAME core over a
 * `requestUrl` transport (`GitHubRestClient.createCommit`) — single
 * implementation, two platforms (iOS-portable path, de-risks RFC Phase 3).
 *
 * Security parity with plugin GitHubRestClient / BootstrapAssetSpaceService:
 *  - PAT redaction on every error string (classic + fine-grained tokens).
 *  - Token never logged; Authorization header attached only when present.
 *  - 60s fetch timeout (no indefinite hang on stalled GitHub response).
 */

import { execFileSync } from "node:child_process";
import {
  GitHubRemoteRepository,
  GitLabRemoteRepository,
  enrichRateLimitError,
  GITHUB_HOST,
  platformApiBase,
  redactTokens,
  type RemoteRepository,
  type RestCommitTransport,
  type RestCommitResponse,
  type HeaderGetter,
} from "@kitelev/exocortex-core";
import { nodeHttpFetch } from "./nodeHttpFetch.js";

export interface RestPushServiceOptions {
  /** GitHub PAT. Empty/undefined → unauthenticated (push WILL fail — auth required). */
  token?: string;
  /** Override fetch implementation for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Override GitHub API base. Defaults to https://api.github.com. */
  apiBase?: string;
  /**
   * Hosting platform of the host the run is bound to (RFC abf58840 Ф3, req
   * 10ae04a4). Absent ⇒ GitHub, byte-identical to before. `gitlab`: a plain
   * JSON `Accept`, no GitHub headers, errors read `GitLab request …`, the exact
   * token value is masked in error text, and `apiBase` is REQUIRED — there is
   * no GitLab default, so no request can fall back to api.github.com.
   */
  platform?: "github" | "gitlab";
  /**
   * Client of the GitLab repository-archive read only (ems__Bug 68b1c4a1).
   * Absent ⇒ the injected `fetchImpl` when there is one (a test's fake network
   * answers every request), otherwise {@link nodeHttpFetch}: the process
   * `fetch` (undici) adds `Sec-Fetch-Mode: cors`, and gitlab.com answers the
   * archive with 406 to it. Every other request keeps `fetchImpl`.
   */
  archiveFetchImpl?: typeof fetch;
}

/**
 * Injectable runner for `gh auth token` (tests stub this). Receives the
 * time limit of the current attempt; a runner that ignores it stays valid.
 */
export type GhTokenRunner = (timeoutMs: number) => string;

/**
 * Time limit of each `gh auth token` attempt, in order (ems__Bug 24f760d3).
 * Idle, `gh auth token` answers in ~0.03 s; under launchd it missed the single
 * 15 s limit 36 times between 2026-09-25 and 2026-11-10 (three jobs), and 23 of
 * the 27 misses that could be checked fell in windows where CLI queries that
 * normally take 8 s took >= 130 s (vs 15 % of other ticks) — a machine stall,
 * not an auth failure (measured 2026-11-11). Only a timeout
 * (`code: "ETIMEDOUT"`) is retried; every other failure — non-zero exit,
 * missing gh, a kill from outside, empty output — fails on the first attempt,
 * as before. A timeout is recognised by the code whatever the exit status or
 * signal (axes G16, G26), and a timed-out attempt's partial output is never
 * used, even if a token is already in it (axis G25). The limits sum to 105 s,
 * which is NOT a hard bound: execFileSync waits for a child that ignores
 * SIGTERM to exit.
 */
export const GH_TOKEN_ATTEMPT_TIMEOUTS_MS: readonly number[] = [
  15_000, 30_000, 60_000,
];

const FETCH_TIMEOUT_MS = 60_000;

/** `execFileSync` reports a hit time limit as `code: "ETIMEDOUT"`. */
function isSpawnTimeout(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ETIMEDOUT"
  );
}

/**
 * A GitLab repository-archive read: `…/projects/:id/repository/archive` with
 * an optional format suffix (`.tar.gz`, `.zip`, …). Only this endpoint is
 * refused by gitlab.com for the `Sec-Fetch-Mode: cors` that `fetch` adds
 * (ems__Bug 68b1c4a1); every other call stays on `fetch`.
 */
const GITLAB_ARCHIVE_PATH_RE = /\/projects\/[^/]+\/repository\/archive(?:\.[A-Za-z0-9.]+)?$/;

function isGitLabArchiveRead(method: string, url: string): boolean {
  if (method !== "GET") return false;
  try {
    return GITLAB_ARCHIVE_PATH_RE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** The origin of a URL, or null when it does not parse. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Monotonic milliseconds for the reported wait: a wall-clock step (NTP, manual
 * change) during the attempts must not shrink or negate it (axis G28).
 */
function monotonicMs(): number {
  return performance.now();
}

export class RestPushService {
  private readonly fetchImpl: typeof fetch;
  private readonly archiveFetchImpl: typeof fetch;
  private readonly token: string;
  private readonly apiBase: string;
  private readonly platform: "github" | "gitlab";

  constructor(opts: RestPushServiceOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.archiveFetchImpl =
      opts.archiveFetchImpl ?? opts.fetchImpl ?? (nodeHttpFetch as unknown as typeof fetch);
    this.token = opts.token ?? "";
    this.platform = opts.platform ?? "github";
    if (this.platform === "gitlab" && (opts.apiBase === undefined || opts.apiBase.length === 0)) {
      throw new Error(
        "RestPushService: a GitLab transport needs apiBase (https://<host>/api/v4) — there is no GitLab default",
      );
    }
    this.apiBase = (opts.apiBase ?? platformApiBase("github", GITHUB_HOST)).replace(
      /\/$/,
      "",
    );
  }

  /**
   * Resolve a PAT via `gh auth token`. Injectable runner for tests. Trims
   * trailing newline. A timed-out attempt is retried with the next limit of
   * `attemptTimeoutsMs`; any other failure throws at once. Throws a redacted,
   * actionable error if `gh` is missing, unauthenticated, or never answers.
   */
  static resolveGhToken(
    runner?: GhTokenRunner,
    attemptTimeoutsMs: readonly number[] = GH_TOKEN_ATTEMPT_TIMEOUTS_MS,
  ): string {
    const run: GhTokenRunner =
      runner ??
      ((timeoutMs: number): string =>
        execFileSync("gh", ["auth", "token"], {
          encoding: "utf8",
          timeout: timeoutMs,
          // Equal to Node's default in production. Under jest it is NOT: jest
          // does not hand its `process.env` to children, so without this line
          // the fake-gh axes would resolve and run the user's REAL `gh` (and
          // read the real token). Locked by axis G21.
          env: process.env,
        }));
    if (attemptTimeoutsMs.length === 0) {
      throw new Error(
        "RestPushService: resolveGhToken needs at least one attempt time limit.",
      );
    }
    const startedAt = monotonicMs();
    let raw: string;
    for (let attempt = 0; ; attempt++) {
      try {
        raw = run(attemptTimeoutsMs[attempt]);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!isSpawnTimeout(err)) {
          throw new Error(
            redactTokens(
              `RestPushService: \`gh auth token\` failed — is GitHub CLI installed and authenticated? (run \`gh auth login\`). Underlying: ${msg}`,
            ),
          );
        }
        if (attempt + 1 >= attemptTimeoutsMs.length) {
          const limits = attemptTimeoutsMs
            .map((ms) => `${Math.round(ms / 1000)}s`)
            .join(" + ");
          const elapsed = Math.round((monotonicMs() - startedAt) / 1000);
          // The count is the attempts MADE, not the schedule length: equal in
          // correct code, but the production check of this ticket reads it from
          // the logs, so a broken loop must report itself.
          const made = attempt + 1;
          throw new Error(
            redactTokens(
              `RestPushService: \`gh auth token\` timed out (ETIMEDOUT) after ${made} attempt${made === 1 ? "" : "s"} in ${elapsed}s — a stall, not an authentication failure; retry later. Limits: ${limits}. Underlying: ${msg}`,
            ),
          );
        }
      }
    }
    const token = raw.trim();
    if (token.length === 0) {
      throw new Error(
        "RestPushService: `gh auth token` returned empty output — not authenticated. Run `gh auth login`.",
      );
    }
    return token;
  }

  /**
   * Replace every token in `message` with ***REDACTED*** — core
   * `redactTokens`, ONE place for the CLI (req 90220a12, RFC abf58840 §Ч5,
   * AC5): the GitHub shapes and the GitLab families (`glpat-`, `glcbt-`,
   * `gldt-`, `glrt-`, `glptt-`, `glft-`, `gloas-`) everywhere; on GitLab also
   * the configured token by value, so a token of an administrator-chosen
   * prefix is masked too. Idempotent.
   */
  redact(message: unknown): string {
    const s = typeof message === "string" ? message : String(message);
    return redactTokens(s, this.platform === "gitlab" ? this.token : undefined);
  }

  /**
   * Commit+push the given files to `owner/repo@branch` through the
   * remote-repository port (req 8523b2d5): GitHub — the shared 4-call REST
   * core, request for request as before; GitLab — the GitLab provider's ONE
   * `POST repository/commits` (req 8df8c12c). Returns the new commit SHA.
   */
  async push(
    owner: string,
    repo: string,
    branch: string,
    files: Map<string, string>,
    message: string,
  ): Promise<string> {
    return this.remote(owner, repo).commitBatch({ branch, writes: files, message });
  }

  /** The remote-repository port of `owner/repo` on this service's platform. */
  private remote(owner: string, repo: string): RemoteRepository {
    const transport = this.buildTransport();
    if (this.platform === "gitlab") {
      return new GitLabRemoteRepository({
        transport,
        host: new URL(this.apiBase).host,
        projectPath: `${owner}/${repo}`,
        baseURL: this.apiBase,
      });
    }
    return new GitHubRemoteRepository({
      transport,
      owner,
      repo,
      baseURL: this.apiBase,
      redact: (m) => this.redact(m),
    });
  }

  /**
   * The `fetch`-backed transport, exposed for read-side consumers (ExoSync
   * E1 `exosync-parity` reuses the SAME transport contract the write
   * primitive ships with — error shape `GitHub request {METHOD} {url} →
   * HTTP {status}: {body}` is what `isAuthError` keys off). Mirrors the
   * plugin's `GitHubRestClient.restTransport()`.
   */
  transport(): RestCommitTransport {
    return this.buildTransport();
  }

  /**
   * Build a `fetch`-backed transport with plugin-parity semantics: throws on
   * any non-2xx status (the core's transport contract), redacts PATs in all
   * error strings, returns `{ status, json, text }`.
   */
  private buildTransport(): RestCommitTransport {
    const token = this.token;
    const fetchImpl = this.fetchImpl;
    const archiveFetchImpl = this.archiveFetchImpl;
    const redact = (m: string): string => this.redact(m);
    const gitlab = this.platform === "gitlab";
    // The platform word of the error contract `<Platform> request {METHOD}
    // {url} → HTTP {status}: {body}` — each provider's classifier reads it.
    const label = gitlab ? "GitLab" : "GitHub";
    // A GitLab transport is bound to the origin of its API base: a consumer
    // that builds a GitHub URL (or any other) is refused before fetch, so the
    // GitLab token cannot leave its host whatever the caller does.
    const boundOrigin = gitlab ? new URL(this.apiBase).origin : undefined;
    return async (req): Promise<RestCommitResponse> => {
      if (boundOrigin !== undefined && originOf(req.url) !== boundOrigin) {
        throw new Error(
          redact(`${label} request ${req.method} ${req.url} refused — not on ${boundOrigin}; no request was made`),
        );
      }
      // Caller headers FIRST, the ones this transport owns after — a callsite
      // must not be able to override `Authorization` through `req.headers`
      // (plugin parity: `GitHubRestClient.request` spreads in the same order).
      const headers: Record<string, string> = gitlab
        ? {
            ...(req.headers ?? {}),
            Accept: "application/json",
            "User-Agent": "exocortex-cli",
          }
        : {
            ...(req.headers ?? {}),
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "exocortex-cli",
          };
      if (token.length > 0) {
        headers.Authorization = `Bearer ${token}`;
      }
      if (req.contentType) {
        headers["Content-Type"] = req.contentType;
      }
      let resp: Awaited<ReturnType<typeof fetch>>;
      try {
        // A GitLab archive read goes around `fetch` (ems__Bug 68b1c4a1); the
        // origin check above, the headers, the timeout, redaction and the
        // error text below are the same for both clients.
        const client = gitlab && isGitLabArchiveRead(req.method, req.url) ? archiveFetchImpl : fetchImpl;
        resp = await client(req.url, {
          method: req.method,
          headers,
          body: req.body,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        throw new Error(redact(`${label} request failed: ${errMsg(err)}`));
      }
      const headerGetter: HeaderGetter = (name) =>
        resp.headers?.get?.(name) ?? undefined;
      // req af002ec4 — 304 is the POINT of a conditional read, not a failure:
      // GitHub does not charge the primary rate limit for it. Only a caller
      // that opted in (i.e. one that sent `If-None-Match`) sees it as success.
      if (resp.status === 304 && req.acceptNotModified === true) {
        return { status: 304, headers: headerGetter };
      }
      // req 3649cd23 — a successful HEAD carries no body to read; a byte
      // response is handed back raw (no JSON parse, no text decode). A non-2xx
      // answer to either falls through to the shared error path below, so its
      // error keeps the same message shape and rate-limit fields.
      if (resp.status >= 200 && resp.status < 300) {
        if (req.method === "HEAD") {
          return { status: resp.status, headers: headerGetter };
        }
        if (req.responseType === "bytes") {
          // A body that fails mid-read (reset, timeout) is a transport failure:
          // same shape and redaction as a failed fetch, never a raw error.
          let buffer: ArrayBuffer;
          try {
            buffer = await resp.arrayBuffer();
          } catch (err) {
            throw new Error(redact(`${label} request failed: ${errMsg(err)}`));
          }
          return { status: resp.status, bytes: new Uint8Array(buffer), headers: headerGetter };
        }
      }
      let text = "";
      try {
        text = await resp.text();
      } catch (err) {
        // ems__Bug ff2a15b7 / d14bb852 — a 2xx READ whose body broke mid-way is
        // a transport failure, not an empty answer: swallowed, it surfaced as
        // «malformed tree response» and hid the cause. A non-2xx keeps its
        // status — that is what the caller classifies by. A WRITE keeps the
        // empty answer: it may have landed, and the ref PATCH turns it into
        // `ref update mismatch`, which makes the engine re-read the head
        // instead of failing a cycle whose commit is already on the remote.
        if (req.method === "GET" && resp.status >= 200 && resp.status < 300) {
          throw new Error(redact(`${label} request failed: ${errMsg(err)}`));
        }
      }
      if (resp.status < 200 || resp.status >= 300) {
        // RFC 6a1a6518 A: attach Retry-After / x-ratelimit-* (own-props,
        // .message preserved) so the backoff can honor the exact wait. `fetch`
        // `Headers.get()` is already case-insensitive; tolerate a headerless
        // response (some test fakes omit it).
        const get: HeaderGetter = headerGetter;
        // Only the BODY is shortened: the head «<label> request <method> <url> →
        // HTTP <status>» is what a provider classifies by, and a long percent-
        // encoded path (≈ 60 Cyrillic characters and up) pushed the status past
        // a cut of the whole message — a 404 read as fatal (req 8df8c12c).
        // The body is masked before the cut, so a token split by it cannot slip
        // through half-masked.
        throw enrichRateLimitError(
          new Error(
            redact(
              `${label} request ${req.method} ${req.url} → HTTP ${resp.status}: ${truncate(redact(text), 512)}`,
            ),
          ),
          get,
        );
      }
      let json: unknown;
      try {
        json = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      return { status: resp.status, json, text, headers: headerGetter };
    };
  }
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "..." : s;
}
