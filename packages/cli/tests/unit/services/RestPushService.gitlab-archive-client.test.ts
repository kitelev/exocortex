/**
 * The GitLab repository-archive read goes around Node's `fetch` (ems__Bug
 * 68b1c4a1-1957-4914-8143-98112c32df7f).
 *
 * gitlab.com answers `GET …/repository/archive.tar.gz` with 406 when the
 * request carries `Sec-Fetch-Mode: cors`, and Node's `fetch` (undici) adds that
 * header by itself. A fake `fetchImpl` sees the headers BEFORE undici adds its
 * own, so the defect cannot show there: these axes run the transport against a
 * REAL local HTTP server (`node:http`) that sees what goes on the wire. The
 * server answers through `FakeGitLabRepo.handle`, which refuses the archive
 * with 406 to `sec-fetch-mode: cors`, as gitlab.com does.
 *
 * Axis names are the first token of each title (mutant-driver key).
 */

import { afterEach, describe, expect, it, jest } from "@jest/globals";
import http from "node:http";
import { GitLabRemoteRepository, classifyGitLabError } from "@kitelev/exocortex-core";
import { RestPushService } from "../../../src/services/RestPushService";
import { nodeHttpFetch } from "../../../src/services/nodeHttpFetch";
import { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";

const TOKEN = "glpat-archive-axis-token";

interface Seen {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
}

interface Server {
  base: string;
  origin: string;
  seen: Seen[];
  close: () => Promise<void>;
}

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
});

/** A local HTTP server; `answer` gets the raw request and writes the response. */
async function serve(answer: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void | Promise<void>): Promise<Server> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers });
      void Promise.resolve(answer(req, Buffer.concat(chunks), res)).catch((e: unknown) => {
        res.statusCode = 500;
        res.end(String(e));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const s: Server = {
    base: `${origin}/api/v4`,
    origin,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(s);
  return s;
}

/** The stand behind a real socket: the request URL is re-addressed to the stand's host. */
async function serveStand(stand: FakeGitLabRepo): Promise<Server> {
  return await serve(async (req, body, res) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const out = await stand.handle({
      method: req.method ?? "GET",
      url: `https://${stand.host}${req.url ?? "/"}`,
      headers,
      ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
    });
    res.writeHead(out.status, out.headers);
    res.end(Buffer.from(out.body));
  });
}

function standWithFiles(): FakeGitLabRepo {
  return new FakeGitLabRepo(
    { "notes/a.md": "# A\n", "bin/raw.bin": new Uint8Array([0xff, 0x00, 0xfe, 0x80, 0x0a]) },
    { token: TOKEN, projectId: 7, projectPath: "group/repo" },
  );
}

function transportFor(base: string, opts: { fetchImpl?: typeof fetch; archiveFetchImpl?: typeof fetch } = {}) {
  return new RestPushService({ token: TOKEN, platform: "gitlab", apiBase: base, ...opts }).transport();
}

const archivePath = (sha: string): string => `/api/v4/projects/7/repository/archive.tar.gz?sha=${sha}`;

describe("GitLab archive read over node:http — real headers on the wire (ems__Bug 68b1c4a1)", () => {
  it("W1 the archive of a real GitLab provider mounts through the default transport — no 406 for the header fetch adds", async () => {
    const stand = standWithFiles();
    const srv = await serveStand(stand);
    const remote = new GitLabRemoteRepository({
      transport: transportFor(srv.base),
      host: new URL(srv.base).host,
      projectPath: "group/repo",
      baseURL: srv.base,
    });
    const archive = await remote.archive("main");
    expect(archive.commitSha).toBe(stand.headSha());
    const byPath = new Map(archive.files.map((f) => [f.relPath, f]));
    expect([...byPath.keys()].sort()).toEqual(["bin/raw.bin", "notes/a.md"]);
    expect(Buffer.from(byPath.get("bin/raw.bin")!.content)).toEqual(Buffer.from([0xff, 0x00, 0xfe, 0x80, 0x0a]));
  });

  it("W2 the archive request carries no sec-fetch-mode and keeps the transport's own headers", async () => {
    const stand = standWithFiles();
    const srv = await serveStand(stand);
    await transportFor(srv.base)({ method: "GET", url: `${srv.origin}${archivePath(stand.headSha()!)}`, responseType: "bytes" });
    const hit = srv.seen.find((s) => s.path.includes("/repository/archive"))!;
    expect(hit.headers["sec-fetch-mode"]).toBeUndefined();
    expect(hit.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(hit.headers.accept).toBe("application/json");
    expect(hit.headers["user-agent"]).toBe("exocortex-cli");
    expect(hit.headers["accept-encoding"]).toBeUndefined();
  });

  it("W3 every other GitLab call stays on fetch — the server sees sec-fetch-mode: cors on the tree read", async () => {
    const stand = standWithFiles();
    const srv = await serveStand(stand);
    const resp = await transportFor(srv.base)({ method: "GET", url: `${srv.base}/projects/7/repository/tree?ref=main&pagination=keyset&per_page=100` });
    expect(resp.status).toBe(200);
    const hit = srv.seen.find((s) => s.path.includes("/repository/tree"))!;
    expect(hit.headers["sec-fetch-mode"]).toBe("cors");
  });

  it("W4 a refused archive keeps the error contract: request line, status, masked token, rate-limit fields, provider class", async () => {
    const srv = await serve((_req, _body, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
      res.end(`{"message":{"error":"This archive has been requested too many times. token ${TOKEN}"}}`);
    });
    const url = `${srv.origin}${archivePath("a".repeat(40))}`;
    const err = (await transportFor(srv.base)({ method: "GET", url, responseType: "bytes" }).catch((e: unknown) => e)) as Error & { retryAfterMs?: number };
    expect(err.message.startsWith(`GitLab request GET ${url} → HTTP 429: `)).toBe(true);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain("***REDACTED***");
    expect(err.retryAfterMs).toBe(7000);
    expect(classifyGitLabError(err)).toBe("rate-limit");
  });

  it("W5 a redirect of the archive to another origin is followed as fetch follows it — without the Authorization header", async () => {
    const other = await serve((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/x-gzip" });
      res.end(Buffer.from([0x1f, 0x8b, 0x00]));
    });
    const srv = await serve((_req, _body, res) => {
      res.writeHead(302, { location: `${other.origin}/archive.tar.gz` });
      res.end();
    });
    const url = `${srv.origin}${archivePath("b".repeat(40))}`;
    const resp = await transportFor(srv.base)({ method: "GET", url, responseType: "bytes" });
    expect(Array.from(resp.bytes!)).toEqual([0x1f, 0x8b, 0x00]);
    expect(other.seen).toHaveLength(1);
    expect(other.seen[0]!.headers.authorization).toBeUndefined();
    expect(other.seen[0]!.headers["sec-fetch-mode"]).toBeUndefined();
  });

  it("W6 an archive URL on another origin is refused before any request", async () => {
    const srv = await serve((_req, _body, res) => { res.end("x"); });
    const other = await serve((_req, _body, res) => { res.end("x"); });
    const err = (await transportFor(srv.base)({ method: "GET", url: `${other.origin}${archivePath("c".repeat(40))}`, responseType: "bytes" }).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/refused — not on /);
    expect(other.seen).toHaveLength(0);
    expect(srv.seen).toHaveLength(0);
  });

  it("W7 the archive client gets the transport's timeout signal; an injected fetchImpl answers the archive too", async () => {
    const archiveClient = jest.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const url = `https://gitlab.example.org/api/v4/projects/7/repository/archive.tar.gz?sha=${"d".repeat(40)}`;
    await transportFor("https://gitlab.example.org/api/v4", { archiveFetchImpl: archiveClient as unknown as typeof fetch })({ method: "GET", url, responseType: "bytes" });
    const init = archiveClient.mock.calls[0]![1 as never] as unknown as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);

    const injected = jest.fn(async () => new Response(new Uint8Array([4]), { status: 200 }));
    const resp = await transportFor("https://gitlab.example.org/api/v4", { fetchImpl: injected as unknown as typeof fetch })({ method: "GET", url, responseType: "bytes" });
    expect(injected).toHaveBeenCalledTimes(1);
    expect(Array.from(resp.bytes!)).toEqual([4]);
  });

  it("W8 a GitHub transport never uses the archive client, whatever the path", async () => {
    const archiveClient = jest.fn(async () => new Response("{}", { status: 200 }));
    const main = jest.fn(async () => new Response("{}", { status: 200 }));
    await new RestPushService({
      token: "ghp_" + "A".repeat(36),
      fetchImpl: main as unknown as typeof fetch,
      archiveFetchImpl: archiveClient as unknown as typeof fetch,
    }).transport()({ method: "GET", url: "https://api.github.com/projects/7/repository/archive.tar.gz" });
    expect(main).toHaveBeenCalledTimes(1);
    expect(archiveClient).not.toHaveBeenCalled();
  });

  it("W9 nodeHttpFetch rejects with the signal's reason on abort and refuses a non-HTTP scheme before a request", async () => {
    const srv = await serve(() => {
      /* never answers */
    });
    const err = (await nodeHttpFetch(`${srv.origin}/slow`, { signal: AbortSignal.timeout(50) }).catch((e: unknown) => e)) as Error;
    expect(err.name).toBe("TimeoutError");
    await expect(nodeHttpFetch("ftp://127.0.0.1/x")).rejects.toThrow(/unsupported scheme/);
  });

  it("W10 control — Node's own fetch does put sec-fetch-mode: cors on the wire, and the stand answers it with 406", async () => {
    const stand = standWithFiles();
    const srv = await serveStand(stand);
    const resp = await fetch(`${srv.origin}${archivePath(stand.headSha()!)}`, {
      headers: { authorization: `Bearer ${TOKEN}`, "sec-fetch-mode": "no-cors" },
    });
    expect(resp.status).toBe(406);
    expect(srv.seen[0]!.headers["sec-fetch-mode"]).toBe("cors");
  });
  it("W11 a redirect of the archive within the same origin is followed with the token, as fetch does", async () => {
    const srv = await serve((req, _body, res) => {
      if ((req.url ?? "").startsWith("/gitlab/")) {
        res.writeHead(308, { location: (req.url ?? "").slice("/gitlab".length) });
        res.end();
        return;
      }
      const ok = req.headers.authorization === `Bearer ${TOKEN}`;
      res.writeHead(ok ? 200 : 401);
      res.end(ok ? Buffer.from([7, 7]) : Buffer.from("no token"));
    });
    const url = `${srv.origin}/gitlab${archivePath("f".repeat(40))}`;
    const resp = await new RestPushService({ token: TOKEN, platform: "gitlab", apiBase: `${srv.origin}/gitlab/api/v4` })
      .transport()({ method: "GET", url, responseType: "bytes" });
    expect(Array.from(resp.bytes!)).toEqual([7, 7]);
    expect(srv.seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
  });

  it("W12 a redirect loop of the archive stops after 20 hops with a transport error", async () => {
    const srv = await serve((req, _body, res) => {
      res.writeHead(302, { location: req.url ?? "/" });
      res.end();
    });
    const url = `${srv.origin}${archivePath("e".repeat(40))}`;
    const err = (await transportFor(srv.base)({ method: "GET", url, responseType: "bytes" }).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/^GitLab request failed: .*redirect count exceeded/);
    expect(srv.seen).toHaveLength(21);
  });
  it("W13 a redirect answer whose body never ends is followed from its headers — the body is not waited for", async () => {
    const srv = await serve((req, _body, res) => {
      if (req.url === "/t") {
        res.writeHead(200);
        res.end("done");
        return;
      }
      res.writeHead(302, { location: "/t" });
      const tick = setInterval(() => res.write(Buffer.alloc(1024)), 5);
      res.on("close", () => clearInterval(tick));
    });
    const resp = await nodeHttpFetch(`${srv.origin}/start`, { signal: AbortSignal.timeout(2000) });
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("done");
  });

  it("W14 a redirect to a URL with credentials on another origin is refused, as fetch refuses it", async () => {
    const other = await serve((_req, _body, res) => {
      res.end("x");
    });
    const srv = await serve((_req, _body, res) => {
      res.writeHead(302, { location: `http://u:p@127.0.0.1:${new URL(other.origin).port}/t` });
      res.end();
    });
    await expect(nodeHttpFetch(`${srv.origin}/start`)).rejects.toThrow(/credentials on another origin/);
    expect(other.seen).toHaveLength(0);
  });
});
