/**
 * Axes P1-P41 of the process-level HTTP spy (RFC abf58840 Ф1t, AC1 control).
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
  it(`P12 ${REQ} gh in any segment of a shell string is caught (&&, ;, |)`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["cd / && gh --version", "true; gh --version", "echo x | gh --version"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(3);
  });

  it(`P13 ${REQ} gh behind variable assignments is caught`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execSync("GH_X=1 GH_Y=2 gh --version")).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(1);
  });

  it(`P14 ${REQ} a quoted gh is caught`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execSync('"gh" --version')).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(1);
  });

  it(`P15 ${REQ} gh inside sh -c / bash -c is caught`, () => {
    spy = new HttpSpy().install();
    expect(childProcess.spawnSync("sh", ["-c", "gh --version"]).error).toBeInstanceOf(SpyBlockedError);
    expect(() => childProcess.execFileSync("/bin/bash", ["-c", "cd / && gh --version"])).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P16 ${REQ} gh behind env (with options) is caught`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execFileSync("/usr/bin/env", ["gh", "--version"])).toThrow(SpyBlockedError);
    expect(() => childProcess.execSync("env -i gh --version")).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(2);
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
  it(`P27 ${REQ} quoted text is data: commands that only MENTION gh run normally`, () => {
    spy = new HttpSpy().install();
    expect(childProcess.execSync('echo "fix; gh issue"').toString()).toBe("fix; gh issue\n");
    expect(childProcess.execSync("echo 'a|gh'").toString()).toBe("a|gh\n");
    expect(childProcess.execFileSync("bash", ["-c", "echo '$(gh)'"]).toString()).toBe("$(gh)\n");
    expect(childProcess.execFileSync("sh", ["-c", "printf '%s' '(gh)'"]).toString()).toBe("(gh)");
    expect(spy.ghCalls).toEqual([]);
  });

  it(`P28 ${REQ} command -v gh is a lookup, not a run`, () => {
    spy = new HttpSpy().install();
    childProcess.execSync("command -v gh || true");
    expect(spy.ghCalls).toEqual([]);
  });

  it(`P29 ${REQ} \${…} is data, not a command separator`, () => {
    spy = new HttpSpy().install();
    expect(childProcess.execSync("echo ${HOME:+x} gh").toString()).toBe("x gh\n");
    expect(spy.ghCalls).toEqual([]);
  });

  it(`P30 ${REQ} gh after shell keywords (if/then, !) is caught`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["if true; then gh --version; fi", "! gh --version"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P31 ${REQ} gh after a single & or inside { } is caught`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["true & gh --version", "{ gh --version; }"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P32 ${REQ} gh on the next line of a shell string is caught`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execSync("true\ngh --version")).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(1);
  });

  it(`P33 ${REQ} gh in a command substitution inside double quotes is caught`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execSync('echo "$(gh --version)"')).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(1);
  });

  it(`P34 ${REQ} shell flag bundles (-lc, -ec) are looked into`, () => {
    spy = new HttpSpy().install();
    expect(childProcess.spawnSync("bash", ["-lc", "gh --version"]).error).toBeInstanceOf(SpyBlockedError);
    expect(childProcess.spawnSync("sh", ["-ec", "gh --version"]).error).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(2);
  });

  it(`P35 ${REQ} env options that take an argument are skipped (env -u FOO gh)`, () => {
    spy = new HttpSpy().install();
    expect(() => childProcess.execFileSync("env", ["-u", "FOO", "gh", "--version"])).toThrow(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(1);
  });

  it(`P36 ${REQ} gh behind command / exec / nohup / time / sudo is caught`, () => {
    spy = new HttpSpy().install();
    for (const cmd of ["command gh --version", "exec gh --version", "nohup gh --version", "time gh --version", "sudo -n gh --version"]) {
      expect(() => childProcess.execSync(cmd)).toThrow(SpyBlockedError);
    }
    expect(spy.ghCalls).toHaveLength(5);
  });

  it(`P37 ${REQ} spawn with shell:true reads the command as a shell string`, () => {
    spy = new HttpSpy().install();
    expect(childProcess.spawnSync("cd / && gh --version", { shell: true }).error).toBeInstanceOf(SpyBlockedError);
    expect(spy.ghCalls).toHaveLength(1);
  });

  it(`P38 ${REQ} a raw new net.Socket().connect(port, host) is counted and blocked`, async () => {
    spy = new HttpSpy().install();
    expect(await errorOf(new net.Socket().connect(443, "raw.example.invalid"))).toBeInstanceOf(SpyBlockedError);
    expect(spy.requests.map((r) => `${r.via} ${r.host}`)).toEqual(["net raw.example.invalid"]);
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

  it(`P41 ${REQ} a spy installed by ANOTHER module instance (another test file) blocks a second install`, () => {
    const slot = Symbol.for("exocortex.tests.httpSpy.active");
    const slots = process as unknown as Record<symbol, unknown>;
    slots[slot] = [];
    try {
      expect(() => new HttpSpy().install()).toThrow(/another HttpSpy/);
    } finally {
      delete slots[slot];
    }
  });
});
