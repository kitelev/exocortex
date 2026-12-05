/**
 * A `fetch`-shaped GET over `node:http` / `node:https` (ems__Bug
 * 68b1c4a1-1957-4914-8143-98112c32df7f).
 *
 * Why it exists: Node's built-in `fetch` (undici) adds `Sec-Fetch-Mode: cors`
 * to every request by itself, and an explicit `Sec-Fetch-Mode` header does not
 * replace it. gitlab.com answers the repository archive
 * (`GET /projects/:id/repository/archive.tar.gz`) with `406 Not Acceptable`
 * when that header is present, while every other API call passes (measured
 * 2026-12-05, Node 24.14.0: tree and blobs/raw 200, archive 406 over `fetch`,
 * the same archive 200 over `node:https`). `node:http(s)` sends only the
 * headers it is given.
 *
 * Contract, kept narrow on purpose — it serves the GitLab archive read and
 * nothing else:
 *  - `http:` and `https:` URLs only; any other scheme rejects before a request;
 *  - the headers are sent exactly as given (no `Accept-Encoding`, so the body
 *    arrives as the server stored it and is returned byte for byte);
 *  - redirects are NOT followed: a 3xx comes back as that status, which the
 *    caller treats like any other non-2xx. A credential therefore never leaves
 *    the origin it was sent to;
 *  - `init.signal` aborts the request (the caller passes its timeout signal)
 *    and the promise rejects with the signal's reason, as `fetch` does;
 *  - the answer is a real `Response`, so status, headers (case-insensitive
 *    `get`), `arrayBuffer()` and `text()` behave as they do for `fetch`.
 */

import http from "node:http";
import https from "node:https";

export async function nodeHttpFetch(
  input: string | URL,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  const url = new URL(String(input));
  const client = url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
  if (client === null) {
    throw new TypeError(`nodeHttpFetch: unsupported scheme ${url.protocol} (http: and https: only)`);
  }
  const signal = init.signal;
  if (signal?.aborted === true) throw abortReason(signal);
  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    };
    const req = client.request(url, { method: init.method ?? "GET", headers: init.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", fail);
      res.on("aborted", () => fail(new Error("nodeHttpFetch: response aborted")));
      res.on("end", () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        const status = res.statusCode ?? 0;
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
        }
        // A Response refuses a body for these statuses, and a status outside
        // 200..599 at all: keep the status, drop what cannot be represented.
        const bodyless = status === 101 || status === 204 || status === 205 || status === 304;
        if (status < 200 || status > 599) {
          reject(new Error(`nodeHttpFetch: unsupported HTTP status ${status}`));
          return;
        }
        resolve(new Response(bodyless ? null : Buffer.concat(chunks), { status, headers }));
      });
    });
    const onAbort = (): void => {
      const reason = abortReason(signal!);
      req.destroy(reason instanceof Error ? reason : undefined);
      fail(reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", fail);
    req.end(init.body);
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("nodeHttpFetch: aborted");
}
