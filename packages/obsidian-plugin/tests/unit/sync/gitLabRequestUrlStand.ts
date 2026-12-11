/**
 * `requestUrl` stand-in over {@link FakeGitLabRepo} (RFC abf58840 Ф5, req
 * de7e45bc) — the plugin-side twin of the CLI's `fetch` routing of the stand.
 *
 * Mirrors the Obsidian contract the plugin transports rely on:
 * `requestUrl({ …, throw: false })` RETURNS a non-2xx answer (it does not
 * throw), `contentType` becomes the `Content-Type` header, `headers` is a plain
 * record, `arrayBuffer` carries the raw body and `text` / `json` are lazy
 * getters — `json` throws on a non-JSON body, as Obsidian's does.
 *
 * Every call is recorded (method, URL, the headers the transport passed). A
 * request for a host no stand serves is answered 404 and stays in the log, so
 * an axis can assert «no request left for *.github.com» on the log itself.
 */

import type { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The text body, when the request carries one as a string (the GraphQL reads — bug 189b027f). */
  body?: string;
}

export interface StandRequestUrlParam {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
  throw?: boolean;
}

export interface StandRequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  readonly text: string;
  readonly json: unknown;
}

function response(status: number, headers: Record<string, string>, body: Uint8Array): StandRequestUrlResponse {
  const buffer = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  return {
    status,
    headers,
    arrayBuffer: buffer,
    get text(): string {
      return Buffer.from(body).toString("utf-8");
    },
    get json(): unknown {
      return JSON.parse(Buffer.from(body).toString("utf-8"));
    },
  };
}

/** Route `requestUrl` calls to the stand serving the URL's host; log every call. */
export function fakeGitLabRequestUrl(
  stands: readonly FakeGitLabRepo[],
  log: RecordedRequest[],
): (param: StandRequestUrlParam) => Promise<StandRequestUrlResponse> {
  return async (param) => {
    const method = (param.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = { ...(param.headers ?? {}) };
    if (param.contentType !== undefined) headers["Content-Type"] = param.contentType;
    log.push(
      typeof param.body === "string"
        ? { method, url: param.url, headers: { ...headers }, body: param.body }
        : { method, url: param.url, headers: { ...headers } },
    );
    let host = "";
    try {
      host = new URL(param.url).host;
    } catch {
      host = "";
    }
    const stand = stands.find((s) => s.host === host);
    if (stand === undefined) {
      return response(404, {}, new Uint8Array(Buffer.from(`no stand serves ${host}`, "utf-8")));
    }
    const body =
      param.body === undefined
        ? undefined
        : typeof param.body === "string"
          ? param.body
          : new Uint8Array(param.body);
    const resp = await stand.handle({ method, url: param.url, headers, ...(body !== undefined ? { body } : {}) });
    return response(resp.status, resp.headers, method === "HEAD" ? new Uint8Array(0) : resp.body);
  };
}

/** True when a URL's host is github.com or one of its subdomains. */
export function isGitHubHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "github.com" || host.endsWith(".github.com");
  } catch {
    return false;
  }
}
