/**
 * Axes P1-P11 of the process-level HTTP spy (RFC abf58840 Ф1t, AC1 control).
 * Mutants: httpSpy.spec.json. Nothing here touches the network: a blocked
 * request never leaves the process, and `gh` is never executed.
 */

import * as childProcess from "node:child_process";
import * as https from "node:https";
import * as http from "node:http";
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

  it(`P10 ${REQ} isGhCommand recognises gh by its first token only`, () => {
    expect(["gh", "gh auth token", "/usr/local/bin/gh api", " gh", "gh.exe x"].map(isGhCommand)).toEqual([true, true, true, true, true]);
    expect(["ghq list", "git push", "node gh.js", "sigh", ""].map(isGhCommand)).toEqual([false, false, false, false, false]);
  });
});
