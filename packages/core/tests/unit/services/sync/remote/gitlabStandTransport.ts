/**
 * A `RestCommitTransport` over a `fetch`-shaped GitLab stand, with the
 * production transport contract (RFC abf58840 Ф3, req d72584ab): throws on any
 * non-2xx with `GitLab request {METHOD} {url} → HTTP {status}: {body}`, answers
 * a successful HEAD without a body, hands bytes back raw for
 * `responseType: "bytes"`. Authorization goes as `Bearer`, which GitLab accepts
 * for personal access tokens.
 */

import type { RestCommitRequest, RestCommitTransport } from "../../../../../src";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response>;

export function standTransport(
  fetchImpl: FetchLike,
  opts: { token?: string; log?: RestCommitRequest[] } = {},
): RestCommitTransport {
  const token = opts.token ?? "glpat-stand-token";
  return async (req) => {
    opts.log?.push(req);
    const headers: Record<string, string> = {
      ...(req.headers ?? {}),
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    };
    if (req.contentType !== undefined) headers["Content-Type"] = req.contentType;
    const resp = await fetchImpl(req.url, {
      method: req.method,
      headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
    });
    const getHeader = (name: string): string | undefined => resp.headers.get(name) ?? undefined;
    if (resp.status >= 200 && resp.status < 300) {
      if (req.method === "HEAD") return { status: resp.status, headers: getHeader };
      if (req.responseType === "bytes") {
        return { status: resp.status, bytes: new Uint8Array(await resp.arrayBuffer()), headers: getHeader };
      }
    }
    const text = await resp.text();
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`GitLab request ${req.method} ${req.url} → HTTP ${resp.status}: ${text}`);
    }
    return {
      status: resp.status,
      json: text.length > 0 ? JSON.parse(text) : undefined,
      text,
      headers: getHeader,
    };
  };
}
