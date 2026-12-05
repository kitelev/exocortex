/**
 * Axes P1-P26, P38-P48 (P27-P37 retired with the shell lexer) of the process-level HTTP spy (RFC abf58840 Ф1t, AC1 control).
 * Mutants: httpSpy.spec.json. Nothing here touches the network: a blocked
 * request never leaves the process, and `gh` is never executed.
 */

import * as childProcess from "node:child_process";
import * as https from "node:https";
import * as http from "node:http";
import * as net from "node:net";
import * as tls from "node:tls";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { FakeGitLabRepo } from "./fakeGitLab";
import { HttpSpy, SpyBlockedError, isGhCommand } from "./httpSpy";

const REQ = "@req:80e1d531-a7c1-438a-9e53-59a600b0a090";

let spy: HttpSpy | undefined;
afterEach(() => {
  spy?.uninstall();
  spy = undefined;
});

function errorOf(req: { on: (ev: string, cb: (e: Error) => void) => unknown }): Promise<Error> {
  return new Promise((resolve) => req.on("error", resolve));
}

describe("HttpSpy", () => {
  it(`P1 ${REQ} control: a fetch to api.github.com is counted and blocked`, async () => {
    spy = new HttpSpy().install();
    await expect(fetch("https://api.github.com/repos/o/r/git/refs/heads/main")).rejects.toBeInstanceOf(SpyBlockedError);
    expect(spy.count("api.github.com")).toBe(1);
    expect(spy.countDomain("github.com")).toBe(1);
  });

  it(`P2 ${REQ} a fetch to a routed host reaches the stand and is counted under its host`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    spy = new HttpSpy().route(repo.host, repo.fetch).install();
    const resp = await fetch(`${repo.projectUrl}/repository/branches/main`, {
      headers: { "PRIVATE-TOKEN": "glpat-stand-token" },
    });
    expect(resp.status).toBe(200);
    expect(spy.count(repo.host)).toBe(1);
    expect(spy.countDomain("github.com")).toBe(0);
    expect(repo.requests).toHaveLength(1);
  });

  it(`P3 ${REQ} https.request to github is counted by hostname and errors without leaving the process`, async () => {
    spy = new HttpSpy().install();
    const req = https.request({ hostname: "api.github.com", path: "/user", method: "POST" });
    const err = await errorOf(req);
    expect(err).toBeInstanceOf(SpyBlockedError);
    expect(spy.requests).toEqual([
      { via: "https", method: "POST", url: "https://api.github.com/user", host: "api.github.com", routed: false },
    ]);
  });

  it(`P4 ${REQ} https.get and http.request by URL are counted`, async () => {
    spy = new HttpSpy().install();
    await errorOf(https.get("https://codeload.github.com/o/r/tar.gz/main"));
    await errorOf(http.request(new URL("http://example.test:8080/x")));
    expect([...spy.byHost().entries()]).toEqual([
      ["codeload.github.com", 1],
      ["example.test", 1],
    ]);
  });

  it(`P5 ${REQ} countDomain matches the domain and its subdomains only`, async () => {
    spy = new HttpSpy().install();
    for (const u of ["https://github.com/a", "https://api.github.com/b", "https://notgithub.com/c", "https://github.com.evil.test/d"]) {
      await fetch(u).catch(() => undefined);
    }
    expect(spy.countDomain("github.com")).toBe(2);
    expect(spy.requests).toHaveLength(4);
  });

  it(`P6 ${REQ} gh through execFileSync / spawnSync / execSync is recorded and not run`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execFileSync("gh", ["auth", "token"])).toThrow(SpyBlockedError);
    const r = childProcess.spawnSync("/opt/homebrew/bin/gh", ["api", "user"]);
    expect(r.error).toBeInstanceOf(SpyBlockedError);
    expect(() => childProcess.execSync("gh repo view kitelev/x")).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toEqual([
      { api: "execFileSync", argv: ["gh", "auth", "token"] },
      { api: "spawnSync", argv: ["/opt/homebrew/bin/gh", "api", "user"] },
      { api: "execSync", argv: ["gh", "repo", "view", "kitelev/x"] },
    ]);
  });

  it(`P7 ${REQ} gh through async execFile, its promisified form and spawn is refused`, async () => {
    spy = new HttpSpy().install();
    const viaCb = await new Promise<Error | null>((resolve) => childProcess.execFile("gh", ["auth", "token"], (e) => resolve(e)));
    expect(viaCb).toBeInstanceOf(SpyBlockedError);
    await expect(promisify(childProcess.execFile)("gh", ["auth", "token"])).rejects.toBeInstanceOf(SpyBlockedError);
    const child = childProcess.spawn("gh", ["auth", "status"]);
    expect(await errorOf(child)).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls.map((c) => c.api)).toEqual(["execFile", "execFile", "spawn"]);
  });

  it(`P8 ${REQ} other commands still run (the spy is not a blanket block)`, () => {
    spy = new HttpSpy().install();
    expect(childProcess.execFileSync(process.execPath, ["-e", "process.stdout.write('ok')"]).toString()).toBe("ok");
    expect(spy.ghCalls).toEqual([]);
  });

  it(`P11 ${REQ} promisified execFile of another command still resolves {stdout, stderr}`, async () => {
    spy = new HttpSpy().install();
    const out = await promisify(childProcess.execFile)(process.execPath, ["-e", "process.stdout.write('p')"]);
    expect(out).toEqual({ stdout: "p", stderr: "" });
  });

  it(`P9 ${REQ} uninstall restores every patched function`, () => {
    const before = [globalThis.fetch, http.request, http.get, https.request, https.get, childProcess.execFile, childProcess.spawnSync];
    spy = new HttpSpy().install();
    expect(globalThis.fetch).not.toBe(before[0]);
    expect(https.request).not.toBe(before[3]);
    spy.uninstall();
    spy = undefined;
    expect([globalThis.fetch, http.request, http.get, https.request, https.get, childProcess.execFile, childProcess.spawnSync]).toEqual(before);
  });

  it(`P17 ${REQ} net.connect / tls.connect to a host are counted and blocked`, async () => {
    spy = new HttpSpy().install();
    expect(await errorOf(net.connect(443, "api.github.com"))).toBeInstanceOf(SpyBlockedError);
    expect(await errorOf(tls.connect({ host: "codeload.github.com", port: 443 }))).toBeInstanceOf(SpyBlockedError);
    expect(spy.requests.map((r) => `${r.via} ${r.host}`)).toEqual(["net api.github.com", "tls codeload.github.com"]);
  });

  it(`P18 ${REQ} a unix-domain socket still connects (local IPC is not network)`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "spy-"));
    const path = join(dir, "s.sock");
    const server = net.createServer((sock) => sock.end("hi"));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      spy = new HttpSpy().install();
      const got = await new Promise<string>((resolve, reject) => {
        const c = net.connect({ path });
        let data = "";
        c.on("data", (d: Buffer) => (data += d.toString()));
        c.on("end", () => resolve(data));
        c.on("error", reject);
      });
      expect(got).toBe("hi");
      expect(spy.requests).toEqual([]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(`P19 ${REQ} a fetch captured BEFORE install is still caught at the socket`, async () => {
    const captured = globalThis.fetch;
    spy = new HttpSpy().install();
    await expect(captured("https://leak.example.invalid/x")).rejects.toThrow();
    expect(spy.count("leak.example.invalid")).toBeGreaterThan(0);
  });

  it(`P20 ${REQ} gh through exec (callback) is refused`, async () => {
    spy = new HttpSpy().install();
    const err = await new Promise<Error | null>((resolve) => childProcess.exec("gh --version", (e) => resolve(e)));
    expect(err).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls.map((c) => c.api)).toEqual(["exec"]);
  });

  it(`P21 ${REQ} promisified exec of another command still resolves {stdout, stderr}`, async () => {
    spy = new HttpSpy().install();
    const out = await promisify(childProcess.exec)(`"${process.execPath}" -e "process.stdout.write('e')"`);
    expect(out).toEqual({ stdout: "e", stderr: "" });
  });

  it(`P22 ${REQ} http.get is counted as http`, async () => {
    spy = new HttpSpy().install();
    await errorOf(http.get("http://plain.example.invalid/x"));
    expect(spy.requests.map((r) => `${r.via} ${r.host}`)).toEqual(["http plain.example.invalid"]);
  });

  it(`P23 ${REQ} a spy can be installed again after uninstall`, () => {
    spy = new HttpSpy().install();
    spy.uninstall();
    expect(() => spy!.install()).not.toThrow();
  });

  it(`P24 ${REQ} a second spy cannot be installed while one is active`, () => {
    spy = new HttpSpy().install();
    expect(() => new HttpSpy().install()).toThrow(/another HttpSpy/);
  });

  it(`P25 ${REQ} a refused spawn emits error then close, like a child that failed to start`, async () => {
    spy = new HttpSpy().install();
    const child = childProcess.spawn("gh", ["--version"]);
    const events: string[] = [];
    await new Promise<void>((resolve) => {
      child.on("error", () => events.push("error"));
      child.on("close", () => {
        events.push("close");
        resolve();
      });
    });
    expect(events).toEqual(["error", "close"]);
  });

  it(`P26 ${REQ} the method of a Request object is recorded`, async () => {
    spy = new HttpSpy().install();
    await fetch(new Request("https://api.github.com/x", { method: "POST" })).catch(() => undefined);
    expect(spy.requests.map((r) => `${r.method} ${r.host}`)).toEqual(["POST api.github.com"]);
  });

  it(`P39 ${REQ} Socket().connect(path) to a unix socket still connects`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "spy-"));
    const path = join(dir, "s.sock");
    const server = net.createServer((sock) => sock.end("yo"));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      spy = new HttpSpy().install();
      const got = await new Promise<string>((resolve, reject) => {
        const c = new net.Socket().connect(path);
        let data = "";
        c.on("data", (d: Buffer) => (data += d.toString()));
        c.on("end", () => resolve(data));
        c.on("error", reject);
      });
      expect(got).toBe("yo");
      expect(spy.requests).toEqual([]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(`P40 ${REQ} an IPv6 host is recorded without brackets`, async () => {
    spy = new HttpSpy().install();
    await errorOf(new net.Socket().connect(443, "::1"));
    expect(spy.requests.map((r) => r.host)).toEqual(["::1"]);
  });

  it(`P10 ${REQ} isGhCommand: gh as a word, never as part of another word`, () => {
    const yes = ["gh", "gh auth token", "/usr/local/bin/gh api", " gh", "gh.exe x", "time -p gh api", "$(command -v gh) api"];
    const no = ["ghq list", "git push origin gh-pages", "node gh.js", "sigh", "", "echo ghost"];
    expect(yes.map(isGhCommand)).toEqual(yes.map(() => true));
    expect(no.map(isGhCommand)).toEqual(no.map(() => false));
  });

  it(`P12 ${REQ} gh glued to shell punctuation is caught (fail-closed: ; & | ( {)`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["true;gh --version", "true&&gh --version", "echo x|gh --version", "(gh --version)", "{gh --version;}"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(5);
  });

  it(`P13 ${REQ} gh after a path separator or an assignment is caught`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["/opt/x/gh --version", "G=gh; $G --version"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P14 ${REQ} a quoted gh is caught — and a quoted MENTION is refused too (fail-closed)`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execSync('"gh" --version')).toThrow(SpyBlockedError);
    expect(() => childProcess.execSync('echo "fix; gh issue"')).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P15 ${REQ} gh in ANY argv element is caught (timeout, env -u, sh -lc)`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execFileSync("timeout", ["5", "gh", "--version"])).toThrow(SpyBlockedError);
    expect(() => childProcess.execFileSync("env", ["-u", "FOO", "gh", "--version"])).toThrow(SpyBlockedError);
    expect(childProcess.spawnSync("bash", ["-lc", "cd / && gh --version"]).error).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(3);
  });

  it(`P16 ${REQ} gh followed by ) \\ < > is caught`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["x=$(gh)", "gh\\\n--version", "gh>/dev/null", "gh</dev/null"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(4);
  });

  it(`P38 ${REQ} a raw new net.Socket().connect(port, host) is counted, errors, then closes`, async () => {
    spy = new HttpSpy().install();
    const sock = new net.Socket();
    const events: string[] = [];
    const closed = new Promise<void>((resolve) => {
      sock.on("error", (e) => events.push(e instanceof SpyBlockedError ? "error" : `other:${String(e)}`));
      sock.on("close", () => {
        events.push("close");
        resolve();
      });
    });
    sock.connect(443, "raw.example.invalid");
    await closed;
    expect(events).toEqual(["error", "close"]);
    expect(spy.requests.map((r) => `${r.via} ${r.host}`)).toEqual(["net raw.example.invalid"]);
  });

  it(`P41 ${REQ} the one-spy flag lives on the shared net module object, which every test file of the worker sees`, () => {
    // Every test file's jest registry hands out this same builtin object; `process` is a per-file copy.
    const sharedNet = createRequire(__filename)("node:net") as unknown as Record<symbol, unknown>;
    expect(sharedNet).not.toBe(process as unknown);
    const slot = Symbol.for("exocortex.tests.httpSpy.active");
    spy = new HttpSpy().install();
    expect(sharedNet[slot]).toBeDefined();
    spy.uninstall();
    spy = undefined;
    expect(sharedNet[slot]).toBeUndefined();
    sharedNet[slot] = [];
    try {
      expect(() => new HttpSpy().install()).toThrow(/another HttpSpy/);
    } finally {
      delete sharedNet[slot];
    }
  });
  it(`P42 ${REQ} gh in any letter case is caught (a case-insensitive volume finds GH as gh)`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execSync("GH --version")).toThrow(SpyBlockedError);
    expect(() => childProcess.execFileSync("/opt/homebrew/bin/Gh", ["--version"])).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P43 ${REQ} quotes and backslashes inside the word do not hide gh`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["\\gh --version", "g''h --version", '"g"h --version', "g\\h --version"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(4);
  });

  it(`P44 ${REQ} fork with a gh execPath is refused`, async () => {
    spy = new HttpSpy().install();
    const child = childProcess.fork("--version", [], { execPath: "/opt/homebrew/bin/gh" });
    expect(await errorOf(child)).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls.map((c) => c.api)).toEqual(["fork"]);
  });
  it(`P45 ${REQ} gh in a brace expansion is caught`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execSync("{gh,version}")).toThrow(SpyBlockedError);
    expect(childProcess.spawnSync("bash", ["-c", "{gh,version}"]).error).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P46 ${REQ} gh as a parameter default is caught`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["${X:-gh} --version", "${X-gh} --version", "${X:+gh} --version"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(3);
  });

  it(`P47 ${REQ} a shell option that points at gh is caught`, () => {
    spy = new HttpSpy().install();
    expect(childProcess.spawnSync("version", { shell: "/opt/homebrew/bin/gh" }).error).toBeInstanceOf(SpyBlockedError);
    expect(() => childProcess.execSync("version", { shell: "/opt/homebrew/bin/gh" })).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P48 ${REQ} fork with gh in execArgv is caught`, async () => {
    spy = new HttpSpy().install();
    const child = childProcess.fork("--version", [], { execPath: "/usr/bin/env", execArgv: ["gh"] });
    expect(await errorOf(child)).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(1);
  });

  // ems__Bug 68b1c4a1: the stand must see what goes on the wire.
  it(`P49 ${REQ} a routed fetch reaches the stand with sec-fetch-mode: cors, as undici sends it — a caller value is replaced`, async () => {
    const seen: Array<Record<string, string>> = [];
    spy = new HttpSpy()
      .route("stand.test", (async (_input: unknown, init?: { headers?: Record<string, string> }) => {
        seen.push(init?.headers ?? {});
        return new Response("{}", { status: 200 });
      }) as never)
      .install();
    await fetch("https://stand.test/x", { headers: { Authorization: "Bearer t", "Sec-Fetch-Mode": "no-cors" } });
    expect(seen[0]!["sec-fetch-mode"]).toBe("cors");
    expect(seen[0]!.authorization).toBe("Bearer t");
  });

  it(`P50 ${REQ} a routed https.request is answered by the stand with the caller's own headers — no sec-fetch-mode added`, async () => {
    const seen: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: Uint8Array }> = [];
    spy = new HttpSpy()
      .route("stand.test", (async (input: string, init?: { method?: string; headers?: Record<string, string>; body?: Uint8Array }) => {
        seen.push({ url: input, ...init });
        return new Response(new Uint8Array([0xff, 0x01]), { status: 201, headers: { "x-stand": "yes" } });
      }) as never)
      .install();
    const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = https.request(new URL("https://stand.test/p?q=1"), { method: "POST", headers: { Authorization: "Bearer t" } }, resolve);
      req.on("error", reject);
      req.end("body!");
    });
    const chunks: Buffer[] = [];
    for await (const c of res) chunks.push(c as Buffer);
    expect(res.statusCode).toBe(201);
    expect(res.headers["x-stand"]).toBe("yes");
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([0xff, 0x01]));
    expect(seen[0]!.url).toBe("https://stand.test/p?q=1");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.headers).toEqual({ authorization: "Bearer t" });
    expect(Buffer.from(seen[0]!.body!).toString()).toBe("body!");
    expect(spy.requests).toEqual([
      { via: "https", method: "POST", url: "https://stand.test/p?q=1", host: "stand.test", routed: true },
    ]);
  });

  it(`P51 ${REQ} a routed https.get is answered by the stand without an explicit end()`, async () => {
    spy = new HttpSpy().route("stand.test", (async () => new Response("ok", { status: 200 })) as never).install();
    const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      https.get("https://stand.test/g", resolve).on("error", reject);
    });
    expect(res.statusCode).toBe(200);
    expect(spy.requests[0]!.routed).toBe(true);
  });
});
