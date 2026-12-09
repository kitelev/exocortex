import type { RequestUrlResponse } from "obsidian";
import { requestUrl } from "obsidian";
import {
  caseInsensitiveHeaderGetter,
  enrichRateLimitError,
  promiseWithDeadline,
  redactTokens,
  type RestCommitRequest,
  type RestCommitResponse,
  type RestCommitTransport,
} from "@kitelev/exocortex-core";

/**
 * The plugin's GitLab transport for ExoSync (RFC abf58840 Ф5, req de7e45bc).
 *
 * The SAME Obsidian `requestUrl` the GitHub client rides on — one HTTP layer on
 * desktop (Electron) and mobile (Capacitor), no Node `fs`, git or `fetch` — with
 * the GitLab side of the transport contract the CLI's `RestPushService` keeps:
 *
 *  - `Accept: application/json`, no GitHub headers, `Authorization: Bearer
 *    <token>` owned by the transport (a caller's `Authorization` /
 *    `PRIVATE-TOKEN` is dropped, never forwarded);
 *  - bound to the origin of its API base: a request for any other origin is
 *    refused BEFORE `requestUrl`, so the GitLab token cannot leave its host
 *    whatever a consumer builds;
 *  - a non-2xx answer throws `GitLab request {METHOD} {url} → HTTP {status}:
 *    {body}` — the head the GitLab provider classifies by — with the
 *    rate-limit fields attached as own properties (message unchanged); only the
 *    BODY is shortened, so a long percent-encoded path never pushes the status
 *    out of the message (req 8df8c12c);
 *  - the configured token value and the GitLab token families are masked in
 *    every error text (`redactTokens` of the core, req 90220a12);
 *  - HEAD answers carry no body, `responseType: "bytes"` hands the raw
 *    `arrayBuffer` back, an opted-in 304 is a success — as on the GitHub side.
 *
 * Nothing here decides WHICH host a run talks to: that is the host binding
 * (`SyncHostBinding`), decided before the secret is read.
 */

/** Per-request deadline for the non-abortable `requestUrl` (GitHub client parity). */
export const GITLAB_REQUEST_TIMEOUT_MS = 120_000;

/** Longest error-body excerpt kept in the message (CLI parity). */
const ERROR_BODY_LIMIT = 512;

export interface GitLabRequestUrlTransportOptions {
  /** `https://<host>/api/v4` of the bound host — the origin every request must stay on. */
  apiBase: string;
  /** The GitLab token of the bound host; empty ⇒ no `Authorization` header. */
  token: string;
  /** Deadline per request (ms); 0 disables it. Defaults to {@link GITLAB_REQUEST_TIMEOUT_MS}. */
  requestTimeoutMs?: number;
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

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Header names the transport owns — a caller's copy (any casing) is dropped. */
const OWNED_HEADERS = new Set(["authorization", "private-token", "accept", "user-agent"]);

/**
 * Build the `requestUrl`-backed GitLab transport. Throws when `apiBase` is not
 * an `https` URL: there is no GitLab default, so no request can fall back to
 * another host.
 */
export function gitLabRequestUrlTransport(
  opts: GitLabRequestUrlTransportOptions,
): RestCommitTransport {
  const token = typeof opts.token === "string" ? opts.token : "";
  const redact = (m: string): string => redactTokens(m, token);
  let base: URL;
  try {
    base = new URL(opts.apiBase);
  } catch {
    throw new Error(redact(`GitLab transport: API base ${JSON.stringify(opts.apiBase)} is not a URL`));
  }
  if (base.protocol !== "https:") {
    throw new Error(redact(`GitLab transport: API base ${opts.apiBase} is not https — no request is made`));
  }
  const boundOrigin = base.origin;
  const timeoutMs = Math.max(0, opts.requestTimeoutMs ?? GITLAB_REQUEST_TIMEOUT_MS);

  return async (request: RestCommitRequest): Promise<RestCommitResponse> => {
    const { method, url } = request;
    if (originOf(url) !== boundOrigin) {
      throw new Error(
        redact(`GitLab request ${method} ${url} refused — not on ${boundOrigin}; no request was made`),
      );
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers ?? {})) {
      if (!OWNED_HEADERS.has(k.toLowerCase())) headers[k] = v;
    }
    headers.Accept = "application/json";
    headers["User-Agent"] = "exocortex-plugin";
    if (token.length > 0) headers.Authorization = `Bearer ${token}`;

    let resp: RequestUrlResponse;
    try {
      resp = await promiseWithDeadline(
        requestUrl({
          url,
          method,
          headers,
          ...(request.body !== undefined ? { body: request.body } : {}),
          ...(request.contentType !== undefined ? { contentType: request.contentType } : {}),
          throw: false,
        }),
        timeoutMs,
        () =>
          new Error(
            `GitLab request ${method} ${url} timed out after ${timeoutMs}ms (no response — stalled connection?)`,
          ),
      );
    } catch (err) {
      throw new Error(redact(`GitLab request failed: ${errMsg(err)}`));
    }
    const getHeader = caseInsensitiveHeaderGetter(resp.headers);
    if (resp.status === 304 && request.acceptNotModified === true) {
      return { status: 304, headers: getHeader };
    }
    if (resp.status < 200 || resp.status >= 300) {
      let body = "";
      try {
        body = typeof resp.text === "string" ? resp.text : "";
      } catch {
        body = "";
      }
      throw enrichRateLimitError(
        new Error(
          redact(
            `GitLab request ${method} ${url} → HTTP ${resp.status}: ${truncate(redact(body), ERROR_BODY_LIMIT)}`,
          ),
        ),
        getHeader,
      );
    }
    if (method === "HEAD") return { status: resp.status, headers: getHeader };
    if (request.responseType === "bytes") {
      return { status: resp.status, bytes: new Uint8Array(resp.arrayBuffer), headers: getHeader };
    }
    const text = typeof resp.text === "string" ? resp.text : "";
    let json: unknown;
    try {
      json = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: resp.status, json, text, headers: getHeader };
  };
}
