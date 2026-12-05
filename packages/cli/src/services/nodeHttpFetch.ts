/**
 * A `fetch`-shaped request over `node:http` / `node:https` (ems__Bug
 * 68b1c4a1-1957-4914-8143-98112c32df7f).
 *
 * Why it exists: Node's built-in `fetch` (undici) adds `Sec-Fetch-Mode: cors`
 * to every request by itself, and an explicit `Sec-Fetch-Mode` header does not
 * replace it. gitlab.com answers the repository archive
 * (`GET /projects/:id/repository/archive.tar.gz`) with `406 Not Acceptable`
 * when that header is present, while every other API call passes (measured
 * 2026-12-05, Node 24.14.0: tree and blobs/raw 200, archive 406 over `fetch`,
 * the same archive 200 over `node:https`).
 *
 * Contract, kept narrow on purpose — it serves the GitLab archive read and
 * nothing else — and as close to `fetch` as that read needs:
 *  - `http:` and `https:` URLs only; any other scheme rejects before a request;
 *  - the caller's headers are sent as given; for a bodyless GET Node itself
 *    adds only `Host` and `Connection` — no `Sec-Fetch-*`, no `Accept-Encoding`
 *    (so the body is returned byte for byte as the server sent it, never
 *    decompressed), no `Accept-Language`, no default `User-Agent`;
 *  - redirects are followed as `fetch` follows them: at most 20, a relative
 *    `Location` resolved against the current URL, a 303 (or a 301/302 after a
 *    POST) turns into a bodyless GET, and `Authorization`, `Cookie` and
 *    `Proxy-Authorization` are dropped once the redirect leaves the origin the
 *    request started on (undici's set; the Fetch standard names only
 *    `Authorization`). The body of a redirect response is not read — the
 *    decision is taken from its headers, as `fetch` does. A `Location` to a
 *    non-HTTP scheme rejects, and so does one carrying credentials on another
 *    origin (`fetch`: «cross origin not allowed»);
 *  - `init.signal` aborts the request (the caller passes its timeout signal)
 *    and the promise rejects with the signal's reason, as `fetch` does;
 *  - the answer is a real `Response`, so status, headers (case-insensitive
 *    `get`), `arrayBuffer()` and `text()` behave as they do for `fetch`.
 */

import http from "node:http";
import https from "node:https";

/** `fetch`'s redirect limit (WHATWG Fetch, «HTTP-redirect fetch» step 5). */
export const MAX_REDIRECTS = 20;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Headers a redirect to another origin must not carry (undici; the Fetch standard names only Authorization). */
const CROSS_ORIGIN_DROPPED = new Set(["authorization", "cookie", "proxy-authorization"]);

interface NodeHttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

interface Answer {
  status: number;
  headers: Headers;
  body: Buffer;
  /** The `Location` of a redirect answer, whose body was not read. */
  location?: string;
}

export async function nodeHttpFetch(input: string | URL, init: NodeHttpInit = {}): Promise<Response> {
  let url = new URL(String(input));
  const startOrigin = url.origin;
  let method = (init.method ?? "GET").toUpperCase();
  let headers: Record<string, string> = { ...(init.headers ?? {}) };
  let body = init.body;
  for (let redirects = 0; ; redirects++) {
    const answer = await requestOnce(url, method, headers, body, init.signal);
    const location = answer.location;
    if (location === undefined) return toResponse(answer);
    if (redirects >= MAX_REDIRECTS) {
      throw new TypeError(`nodeHttpFetch: redirect count exceeded (${MAX_REDIRECTS})`);
    }
    const next = new URL(location, url);
    if (next.protocol !== "https:" && next.protocol !== "http:") {
      throw new TypeError(`nodeHttpFetch: redirect to unsupported scheme ${next.protocol}`);
    }
    if ((next.username !== "" || next.password !== "") && next.origin !== startOrigin) {
      throw new TypeError("nodeHttpFetch: redirect to a URL with credentials on another origin");
    }
    if (answer.status === 303 || ((answer.status === 301 || answer.status === 302) && method === "POST")) {
      if (method !== "HEAD") method = "GET";
      body = undefined;
      headers = withoutHeaders(headers, new Set(["content-type", "content-length"]));
    }
    if (next.origin !== startOrigin) headers = withoutHeaders(headers, CROSS_ORIGIN_DROPPED);
    url = next;
  }
}

function withoutHeaders(headers: Record<string, string>, names: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (!names.has(k.toLowerCase())) out[k] = v;
  return out;
}

function toResponse(answer: Answer): Response {
  // A Response refuses a body for these statuses: keep the status, drop the body.
  const bodyless = answer.status === 204 || answer.status === 205 || answer.status === 304;
  return new Response(bodyless ? null : answer.body, { status: answer.status, headers: answer.headers });
}

async function requestOnce(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const client = url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
  if (client === null) {
    throw new TypeError(`nodeHttpFetch: unsupported scheme ${url.protocol} (http: and https: only)`);
  }
  if (signal?.aborted === true) throw abortReason(signal);
  return await new Promise<Answer>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    };
    const req = client.request(url, { method, headers }, (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (REDIRECT_STATUSES.has(status) && typeof location === "string") {
        // Decided from the headers: the redirect body is dropped unread.
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        res.destroy();
        resolve({ status, headers: new Headers(), body: Buffer.alloc(0), location });
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", fail);
      res.on("aborted", () => fail(new Error("nodeHttpFetch: response aborted")));
      res.on("end", () => {
        if (settled) return;
        if (status < 200 || status > 599) {
          fail(new Error(`nodeHttpFetch: unsupported HTTP status ${status}`));
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        const out = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          for (const v of Array.isArray(value) ? value : [value]) out.append(name, v);
        }
        resolve({ status, headers: out, body: Buffer.concat(chunks) });
      });
    });
    const onAbort = (): void => {
      const reason = abortReason(signal!);
      req.destroy(reason instanceof Error ? reason : undefined);
      fail(reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", fail);
    req.end(body);
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("nodeHttpFetch: aborted");
}
