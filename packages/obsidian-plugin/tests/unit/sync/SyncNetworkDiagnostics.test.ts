/**
 * @jest-environment node
 *
 * req 8b57d8f5 (ems__Bug a9b9e465) — «Diagnose sync network (fetch)»: read-only
 * fetch probes with `redirect: "manual"` against the bound host, the token only
 * to that host and never in the report. Runs against a REAL pair of node:http
 * servers with the REAL Node `fetch`: server A plays the API (and answers the
 * archive with a 302), server B is the other origin the redirect points at.
 * Node's fetch answers `redirect: "manual"` with the raw 3xx (browsers give
 * `opaqueredirect`); the predicate accepts both.
 */

import * as http from "node:http";
import type { AddressInfo } from "node:net";

import {
  DIAGNOSTIC_STEP_TIMEOUT_MS,
  formatSyncNetworkDiagnostics,
  isUnfollowedRedirect,
  runSyncNetworkDiagnostics,
  type FetchLike,
  type NetworkDiagnosticsOptions,
} from "../../../src/infrastructure/adapters/SyncNetworkDiagnostics";

const R = "@req:8b57d8f5-ad90-4caa-9198-465bc1244564";
const TOKEN = "ghp_diagnosticsProbeToken0123456789abcd";
const READ_PATH = "/repos/o/r/git/ref/heads/main";

interface Seen {
  srv: "A" | "B";
  method: string;
  path: string;
  auth: boolean;
  ifNoneMatch: string | null;
  apiVersion: string | null;
  accept: string | null;
}

let seen: Seen[] = [];
let a: http.Server;
let b: http.Server;
let aBase = "";
let bPort = 0;
/** Knobs a test flips on server A. */
const knobs = {
  etag: true as boolean,
  honour304: true as boolean,
  getStatus: 200,
  getBody: '{"object":{"sha":"x"}}',
  markdownBody: "<p>Exocortex network diagnostics</p>",
  gitlabRate: false as boolean,
  tarball403: false as boolean,
};

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

beforeAll(async () => {
  a = http.createServer((req, res) => {
    seen.push({
      srv: "A",
      method: req.method ?? "",
      path: req.url ?? "",
      auth: req.headers.authorization !== undefined,
      ifNoneMatch: (req.headers["if-none-match"] as string | undefined) ?? null,
      apiVersion: (req.headers["x-github-api-version"] as string | undefined) ?? null,
      accept: (req.headers.accept as string | undefined) ?? null,
    });
    req.resume();
    req.on("end", () => {
      if (req.url === "/tarball" && knobs.tarball403) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"message":"API rate limit exceeded"}');
        return;
      }
      if (req.url === "/tarball") {
        res.writeHead(302, { Location: `http://localhost:${bPort}/landed` });
        res.end();
        return;
      }
      if (req.url === "/markdown" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(knobs.markdownBody);
        return;
      }
      if (req.url === READ_PATH) {
        if (knobs.etag && knobs.honour304 && req.headers["if-none-match"] === '"e1"') {
          res.writeHead(304, { ETag: '"e1"' });
          res.end();
          return;
        }
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (knobs.gitlabRate) headers["RateLimit-Remaining"] = "1999";
        else headers["x-ratelimit-remaining"] = "4999";
        if (knobs.etag) headers.ETag = '"e1"';
        if (knobs.getStatus >= 300 && knobs.getStatus < 400) headers.Location = `http://localhost:${bPort}/api-moved`;
        res.writeHead(knobs.getStatus, headers);
        res.end(req.method === "HEAD" ? undefined : knobs.getBody);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  b = http.createServer((req, res) => {
    seen.push({
      srv: "B",
      method: req.method ?? "",
      path: req.url ?? "",
      auth: req.headers.authorization !== undefined,
      ifNoneMatch: null,
      apiVersion: null,
      accept: null,
    });
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end("archive");
  });
  const aPort = await listen(a);
  bPort = await listen(b);
  aBase = `http://127.0.0.1:${aPort}`;
});

afterAll(async () => {
  await new Promise((r) => a.close(r));
  await new Promise((r) => b.close(r));
});

beforeEach(() => {
  seen = [];
  knobs.etag = true;
  knobs.honour304 = true;
  knobs.markdownBody = "<p>Exocortex network diagnostics</p>";
  knobs.gitlabRate = false;
  knobs.tarball403 = false;
  knobs.getStatus = 200;
  knobs.getBody = '{"object":{"sha":"x"}}';
});

const realFetch: FetchLike = (url, init) => fetch(url, init);

function opts(over: Partial<NetworkDiagnosticsOptions> = {}): NetworkDiagnosticsOptions {
  return {
    fetch: realFetch,
    apiBase: aBase,
    sourcePlatform: "github",
    host: "github.com",
    token: TOKEN,
    readPath: READ_PATH,
    redirectProbeUrl: `${aBase}/tarball`,
    isMobile: false,
    stepTimeoutMs: 5_000,
    ...over,
  };
}

describe(`Sync network diagnostics (fetch) ${R}`, () => {
  it(`D1 ${R} — all five steps run read-only and are OK; the token goes only to the API base`, async () => {
    const report = await runSyncNetworkDiagnostics(opts());
    expect(report.steps.map((s) => [s.id, s.outcome])).toEqual([
      ["redirect", "ok"],
      ["get", "ok"],
      ["conditional-get", "ok"],
      ["head", "ok"],
      ["post", "ok"],
    ]);
    expect(report.authenticated).toBe(true);
    expect(report.tokenWithheld).toBe(false);
    const apiCalls = seen.filter((s) => s.srv === "A" && s.path !== "/tarball");
    expect(apiCalls.map((s) => `${s.method} ${s.path}`)).toEqual([
      `GET ${READ_PATH}`,
      `GET ${READ_PATH}`,
      `HEAD ${READ_PATH}`,
      "POST /markdown",
    ]);
    expect(apiCalls.every((s) => s.auth)).toBe(true);
    expect(apiCalls[1]?.ifNoneMatch).toBe('"e1"');
    expect(report.steps.find((s) => s.id === "get")?.detail).toContain("rate limit readable");
    expect(report.steps.find((s) => s.id === "conditional-get")?.status).toBe(304);
  });

  it(`D2 ${R} — the redirect is not followed: the other origin gets no request and the probe carries no token`, async () => {
    const report = await runSyncNetworkDiagnostics(opts());
    const step = report.steps.find((s) => s.id === "redirect");
    expect(step?.outcome).toBe("ok");
    expect(step?.status).toBe(302);
    expect(seen.filter((s) => s.srv === "B")).toEqual([]);
    const probe = seen.filter((s) => s.path === "/tarball");
    expect(probe).toHaveLength(1);
    expect(probe[0]?.auth).toBe(false);
  });

  it(`D3 ${R} — a transport that follows the redirect is reported as FAIL`, async () => {
    const following: FetchLike = (url, init) => fetch(url, { ...init, redirect: "follow" });
    const report = await runSyncNetworkDiagnostics(opts({ fetch: following }));
    const step = report.steps.find((s) => s.id === "redirect");
    expect(step?.outcome).toBe("fail");
    expect(step?.detail).toContain("the redirect was followed");
    expect(seen.filter((s) => s.srv === "B")).toHaveLength(1);
  });

  it(`D16 ${R} — when the redirect step fails, the token is withheld and the API steps run anonymously`, async () => {
    const following: FetchLike = (url, init) => fetch(url, { ...init, redirect: "follow" });
    const report = await runSyncNetworkDiagnostics(opts({ fetch: following }));
    expect(report.steps[0]?.id).toBe("redirect");
    expect(report.authenticated).toBe(false);
    expect(report.tokenWithheld).toBe(true);
    expect(seen.filter((s) => s.srv === "A").length).toBeGreaterThan(1);
    expect(seen.every((s) => !s.auth)).toBe(true);
    expect(formatSyncNetworkDiagnostics(report)[0]).toContain("token withheld");
  });

  it(`D4 ${R} — the token value never reaches the report, even when the server echoes it`, async () => {
    knobs.getStatus = 401;
    knobs.getBody = `{"message":"bad credentials ${TOKEN}"}`;
    const report = await runSyncNetworkDiagnostics(opts());
    const get = report.steps.find((s) => s.id === "get");
    expect(get?.outcome).toBe("fail");
    expect(get?.detail).toContain("HTTP 401");
    expect(report.steps.find((s) => s.id === "head")?.outcome).toBe("fail");
    const text = formatSyncNetworkDiagnostics(report).join("\n");
    expect(text).toContain("bad credentials");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TOKEN.slice(4));
  });

  it(`D5 ${R} — without a token no request carries Authorization and the report says so`, async () => {
    const report = await runSyncNetworkDiagnostics(opts({ token: null }));
    expect(report.authenticated).toBe(false);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.auth)).toBe(true);
    seen = [];
    const empty = await runSyncNetworkDiagnostics(opts({ token: "" }));
    expect(empty.authenticated).toBe(false);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.auth)).toBe(true);
    expect(formatSyncNetworkDiagnostics(report)[0]).toContain("without token");
  });

  it(`D6 ${R} — a failing step does not stop the others`, async () => {
    const flaky: FetchLike = (url, init) =>
      url.endsWith(READ_PATH) && init.method === "GET"
        ? Promise.reject(new TypeError("Load failed"))
        : fetch(url, init);
    const report = await runSyncNetworkDiagnostics(opts({ fetch: flaky }));
    expect(report.steps.map((s) => [s.id, s.outcome])).toEqual([
      ["redirect", "ok"],
      ["get", "fail"],
      ["conditional-get", "skipped"],
      ["head", "ok"],
      ["post", "ok"],
    ]);
    expect(report.steps[1]?.detail).toBe("TypeError: Load failed");
  });

  it(`D7 ${R} — without an ETag the conditional GET is skipped and not sent`, async () => {
    knobs.etag = false;
    const report = await runSyncNetworkDiagnostics(opts());
    const cond = report.steps.find((s) => s.id === "conditional-get");
    expect(cond?.outcome).toBe("skipped");
    expect(cond?.detail).toContain("no ETag");
    expect(seen.filter((s) => s.ifNoneMatch !== null)).toEqual([]);
    expect(seen.filter((s) => s.method === "GET" && s.path === READ_PATH)).toHaveLength(1);
  });

  it(`D8 ${R} — a step without an answer fails on its deadline and the rest still run`, async () => {
    const hanging: FetchLike = (url, init) =>
      url.endsWith("/markdown") ? new Promise<Response>(() => undefined) : fetch(url, init);
    const report = await runSyncNetworkDiagnostics(opts({ fetch: hanging, stepTimeoutMs: 200 }));
    const post = report.steps.find((s) => s.id === "post");
    expect(post?.outcome).toBe("fail");
    expect(post?.detail).toContain("no answer within 200 ms");
    expect(report.steps.find((s) => s.id === "head")?.outcome).toBe("ok");
  });

  it(`D9 ${R} — every step asks fetch for redirect "manual" and no cache`, async () => {
    const inits: RequestInit[] = [];
    const spy: FetchLike = (url, init) => {
      inits.push(init);
      return fetch(url, init);
    };
    await runSyncNetworkDiagnostics(opts({ fetch: spy }));
    expect(inits).toHaveLength(5);
    expect(inits.every((i) => i.redirect === "manual" && i.cache === "no-store")).toBe(true);
  });

  it(`D10 ${R} — isUnfollowedRedirect: opaqueredirect, or a redirect status WITH Location; 304 / no Location / 2xx no`, () => {
    const loc = { get: (k: string) => (k.toLowerCase() === "location" ? "https://elsewhere/x" : null) };
    const none = { get: () => null };
    expect(isUnfollowedRedirect({ type: "opaqueredirect", status: 0 })).toBe(true);
    for (const st of [301, 302, 303, 307, 308]) {
      expect(isUnfollowedRedirect({ type: "basic", status: st, headers: loc })).toBe(true);
    }
    expect(isUnfollowedRedirect({ type: "basic", status: 302, headers: none })).toBe(false);
    expect(isUnfollowedRedirect({ type: "basic", status: 302 })).toBe(false);
    expect(isUnfollowedRedirect({ type: "basic", status: 304, headers: loc })).toBe(false);
    expect(isUnfollowedRedirect({ type: "basic", status: 300, headers: loc })).toBe(false);
    expect(isUnfollowedRedirect({ type: "cors", status: 200, headers: loc })).toBe(false);
    expect(isUnfollowedRedirect({ type: "basic", status: 400, headers: loc })).toBe(false);
  });

  it(`D11 ${R} — the report names the platform, each step and the total`, async () => {
    const report = await runSyncNetworkDiagnostics(opts({ isMobile: true }));
    const lines = formatSyncNetworkDiagnostics(report);
    expect(lines[0]).toContain("mobile");
    expect(lines[0]).toContain("host github.com");
    expect(lines).toHaveLength(7);
    expect(lines[1]).toMatch(/^OK Redirect is not followed — HTTP 302, type \w+, \d+ ms — /);
    expect(lines[2]).toMatch(/^OK GET \(read\) — HTTP 200, type \w+, \d+ ms — /);
    expect(lines[6]).toBe("Result: 5/5 ok");
  });

  it(`D12 ${R} — a thrown error that carries the token is masked too`, async () => {
    const leaky: FetchLike = () => Promise.reject(new Error(`proxy rejected Bearer ${TOKEN}`));
    const report = await runSyncNetworkDiagnostics(opts({ fetch: leaky }));
    const text = formatSyncNetworkDiagnostics(report).join("\n");
    expect(text).toContain("proxy rejected");
    expect(text).not.toContain(TOKEN);
  });

  it(`D13 ${R} — a conditional GET answered 200 instead of 304 is FAIL`, async () => {
    knobs.honour304 = false;
    const report = await runSyncNetworkDiagnostics(opts());
    const cond = report.steps.find((s) => s.id === "conditional-get");
    expect(cond?.outcome).toBe("fail");
    expect(cond?.detail).toContain("expected 304, got HTTP 200");
  });

  it(`D14 ${R} — a POST answered 200 with an empty body is FAIL (bytes were not read)`, async () => {
    knobs.markdownBody = "";
    const report = await runSyncNetworkDiagnostics(opts());
    expect(report.steps.find((s) => s.id === "post")?.outcome).toBe("fail");
  });

  it(`D15 ${R} — the API itself answering a redirect is named as such, and not followed`, async () => {
    knobs.getStatus = 302;
    const report = await runSyncNetworkDiagnostics(opts());
    const get = report.steps.find((s) => s.id === "get");
    expect(get?.outcome).toBe("fail");
    expect(get?.detail).toBe("the API answered a redirect");
    expect(seen.filter((s) => s.srv === "B")).toEqual([]);
  });

  it(`D17 ${R} — a token crossing the 300-char cut leaves no prefix: the text is masked whole before it is cut`, async () => {
    knobs.getStatus = 401;
    knobs.getBody = `${"x".repeat(300 - "HTTP 401: ".length - 12)}${TOKEN}`;
    const report = await runSyncNetworkDiagnostics(opts());
    const get = report.steps.find((s) => s.id === "get");
    expect(get?.outcome).toBe("fail");
    expect(get?.detail).not.toContain(TOKEN.slice(0, 12));
  });

  it(`D18 ${R} — a token of a known family that is NOT the stored one is masked too`, async () => {
    const other = `ghp_${"Q".repeat(36)}`;
    knobs.getStatus = 401;
    knobs.getBody = `{"message":"see ${other}"}`;
    const report = await runSyncNetworkDiagnostics(opts());
    const text = formatSyncNetworkDiagnostics(report).join("\n");
    expect(text).toContain("see ");
    expect(text).not.toContain(other);
  });

  it(`D19 ${R} — the default per-step deadline is 20 s`, async () => {
    expect(DIAGNOSTIC_STEP_TIMEOUT_MS).toBe(20_000);
    jest.useFakeTimers();
    try {
      const hang: FetchLike = () => new Promise<Response>(() => undefined);
      const o = opts({ fetch: hang });
      delete o.stepTimeoutMs;
      const pending = runSyncNetworkDiagnostics(o);
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(20_000);
      const report = await pending;
      expect(report.steps[0]?.detail).toContain("no answer within 20000 ms");
    } finally {
      jest.useRealTimers();
    }
  });

  it(`D20 ${R} — a trailing slash of the API base is dropped (no double slash in the path)`, async () => {
    await runSyncNetworkDiagnostics(opts({ apiBase: `${aBase}/` }));
    const paths = seen.filter((s) => s.srv === "A" && s.path !== "/tarball").map((s) => s.path);
    expect(paths).toEqual([READ_PATH, READ_PATH, READ_PATH, "/markdown"]);
  });

  it(`D21 ${R} — GitLab: no GitHub headers, Accept application/json`, async () => {
    await runSyncNetworkDiagnostics(opts({ sourcePlatform: "gitlab", host: "gitlab.example.org" }));
    const api = seen.filter((s) => s.srv === "A" && s.path !== "/tarball");
    expect(api.length).toBe(4);
    expect(api.every((s) => s.apiVersion === null && s.accept === "application/json")).toBe(true);
    const gh = seen.filter((s) => s.path === "/tarball");
    expect(gh[0]?.accept).toBe("application/vnd.github+json");
  });

  it(`D22 ${R} — a followed redirect's body is cancelled (a rejected cancel is caught), not downloaded`, async () => {
    const caught = jest.fn();
    const cancel = jest.fn(() => ({ catch: caught }));
    const followed: FetchLike = (url, init) =>
      url.endsWith("/tarball")
        ? Promise.resolve({
            type: "cors",
            status: 200,
            redirected: true,
            url: "http://x/landed",
            body: { cancel },
          } as unknown as Response)
        : fetch(url, init);
    const report = await runSyncNetworkDiagnostics(opts({ fetch: followed }));
    expect(report.steps[0]?.outcome).toBe("fail");
    expect(report.steps[0]?.detail).toContain("the redirect was followed");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(caught).toHaveBeenCalledTimes(1);
  });

  it(`D22b ${R} — a probe answer without a redirect is "not measured", and its body is cancelled too`, async () => {
    const cancel = jest.fn(() => Promise.resolve());
    const answered: FetchLike = (url, init) =>
      url.endsWith("/tarball")
        ? Promise.resolve({ type: "cors", status: 404, redirected: false, url, body: { cancel } } as unknown as Response)
        : fetch(url, init);
    const report = await runSyncNetworkDiagnostics(opts({ fetch: answered }));
    expect(report.steps[0]?.detail).toBe("not measured — the probe answered HTTP 404 without a redirect");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it(`D23 ${R} — the GitLab rate-limit header counts as readable`, async () => {
    knobs.gitlabRate = true;
    const report = await runSyncNetworkDiagnostics(opts({ sourcePlatform: "gitlab", host: "gitlab.example.org" }));
    expect(report.steps.find((s) => s.id === "get")?.detail).toContain("rate limit readable");
    knobs.gitlabRate = false;
    knobs.etag = true;
  });

  it(`D24 ${R} — an error of the redirect step names the possible cause`, async () => {
    const refused: FetchLike = (url, init) =>
      url.endsWith("/tarball") ? Promise.reject(new TypeError("Load failed")) : fetch(url, init);
    const report = await runSyncNetworkDiagnostics(opts({ fetch: refused }));
    expect(report.steps[0]?.detail).toBe(
      "error — the redirect may have been followed and refused by CORS: TypeError: Load failed",
    );
    expect(report.tokenWithheld).toBe(true);
  });

  it(`D25 ${R} — the probe refused (403, rate limit): "not measured", the token is withheld, no Authorization anywhere`, async () => {
    knobs.tarball403 = true;
    const report = await runSyncNetworkDiagnostics(opts());
    expect(report.steps[0]?.outcome).toBe("fail");
    expect(report.steps[0]?.detail).toBe("not measured — the probe answered HTTP 403 without a redirect");
    expect(report.tokenWithheld).toBe(true);
    expect(seen.filter((s) => s.srv === "A").length).toBe(5);
    expect(seen.every((s) => !s.auth)).toBe(true);
  });

  it(`D26 ${R} — no stored token and a failed probe: "without token", not "withheld"`, async () => {
    knobs.tarball403 = true;
    const report = await runSyncNetworkDiagnostics(opts({ token: null }));
    expect(report.tokenWithheld).toBe(false);
    expect(formatSyncNetworkDiagnostics(report)[0]).toContain("without token (anonymous)");
  });

  it(`D27 ${R} — the redirect step tells «followed» from «not measured» term by term; the token is withheld in all`, async () => {
    const probe = `${aBase}/tarball`;
    const cases: { name: string; resp: Record<string, unknown>; want: "followed" | "not measured" }[] = [
      { name: "redirected flag", resp: { status: 404, redirected: true, url: probe }, want: "followed" },
      { name: "other address", resp: { status: 404, url: `${aBase}/landed` }, want: "followed" },
      { name: "2xx at the probe address", resp: { status: 200, url: probe }, want: "followed" },
      { name: "403 without an address", resp: { status: 403, url: "" }, want: "not measured" },
      { name: "same address, other spelling", resp: { status: 404, url: probe.replace("http://", "HTTP://") }, want: "not measured" },
      { name: "304", resp: { status: 304, url: probe, headers: { get: () => "https://elsewhere/x" } }, want: "not measured" },
    ];
    for (const c of cases) {
      seen = [];
      const stub: FetchLike = (url, init) =>
        url.endsWith("/tarball")
          ? Promise.resolve({
              type: "basic",
              headers: { get: () => null },
              body: null,
              ...c.resp,
            } as unknown as Response)
          : fetch(url, init);
      const report = await runSyncNetworkDiagnostics(opts({ fetch: stub }));
      expect([c.name, report.steps[0]?.outcome]).toEqual([c.name, "fail"]);
      expect([c.name, report.steps[0]?.detail.startsWith(c.want === "followed" ? "the redirect was followed" : "not measured")]).toEqual([c.name, true]);
      expect([c.name, report.tokenWithheld]).toEqual([c.name, true]);
      expect([c.name, seen.some((x) => x.auth)]).toEqual([c.name, false]);
    }
  });
});
