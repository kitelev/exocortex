/**
 * GitLab reader mode in the CLI (req ee0da967-379c-4473-86a5-44f972cea23d,
 * RFC abf58840 §Ч5, AC4): `bootstrap` / `assetspace add --pull-only` list the
 * mounted repository in `.exocortex/exosync-pull-only`; a listed GitLab repo is
 * never pushed and its local edits are restored by a pull; outside the reader
 * mode the write refusal names it.
 *
 * Production commands over the production transport with the process-level
 * HTTP spy: the GitLab host is the FakeGitLab stand, github.com is blocked and
 * counted. The group is `my.group` — a GitLab group name with a dot.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FakeGitLabRepo, writeTarGz } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import { HttpSpy } from "../../../../core/tests/unit/services/sync/httpSpy";
import { mdAsset } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { runBootstrap } from "../../../src/commands/bootstrap";
import { runAssetSpaceAdd } from "../../../src/commands/assetspace-add";
import { runExosyncSync } from "../../../src/commands/exosync-sync";
import { recordPullOnlyRepo } from "../../../src/services/platformMount";

const R = "@req:ee0da967-379c-4473-86a5-44f972cea23d";
const HOST = "gitlab.stand.test";
const TOKEN = "glpat-stand-token";
const AS_CLASS = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";
const EXO_URL = `https://${HOST}/my.group/exoas-exo`;
const REG_URL = `https://${HOST}/my.group/exoas-registry`;
const LIST = ".exocortex/exosync-pull-only";

function descriptor(uid: string, source: string): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Instance_class:\n  - "[[${AS_CLASS}]]"\nexo__AssetSpace_source: ${source}\nexo__AssetSpace_platform: "${GITLAB}"\n---\n\nDescriptor\n`;
}

function gitlabHost(): { exo: FakeGitLabRepo; reg: FakeGitLabRepo; route: (input: unknown, init?: unknown) => Promise<Response> } {
  const exo = new FakeGitLabRepo(
    { "exo/a.md": mdAsset("u-a", "alpha"), "exo/b.md": mdAsset("u-b", "beta") },
    { host: HOST, projectId: 201, projectPath: "my.group/exoas-exo" },
  );
  const reg = new FakeGitLabRepo(
    { "registry/exo.md": descriptor("d-exo", EXO_URL), "registry/registry.md": descriptor("d-reg", REG_URL) },
    { host: HOST, projectId: 202, projectPath: "my.group/exoas-registry" },
  );
  const route = (input: unknown, init?: unknown): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url: string }).url;
    const seg = /\/api\/v4\/projects\/([^/?]+)/.exec(new URL(url).pathname)?.[1];
    const stand = seg === "202" || (seg !== undefined && decodeURIComponent(seg) === "my.group/exoas-registry") ? reg : exo;
    return stand.fetch(input as string, init as Parameters<FakeGitLabRepo["fetch"]>[1]);
  };
  return { exo, reg, route };
}

function sinks() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    text: (): string => out.concat(err).join("\n"),
    deps: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
  };
}

describe("GitLab reader mode — CLI (req ee0da967)", () => {
  let spy: HttpSpy;
  let vault: string;
  const env = { GITLAB_TOKEN: TOKEN } as NodeJS.ProcessEnv;
  const listText = (): string => readFileSync(path.join(vault, LIST), "utf8");

  beforeEach(() => {
    vault = mkdtempSync(path.join(tmpdir(), "gitlab-reader-"));
  });
  afterEach(() => {
    spy?.uninstall();
    rmSync(vault, { recursive: true, force: true });
  });

  function install(route: (input: unknown, init?: unknown) => Promise<Response>): HttpSpy {
    spy = new HttpSpy().route(HOST, route as never).install();
    return spy;
  }

  it(`U1 ${R} bootstrap --pull-only creates the list with the group-with-a-dot line and says so`, async () => {
    const { route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab", pullOnly: true }, { env, ...s.deps })).toBe(0);
    expect(listText()).toBe("my.group/exoas-exo\n");
    expect(s.err.join("")).toContain("reader mode: my.group/exoas-exo listed in .exocortex/exosync-pull-only");
  });

  it(`U2 ${R} assetspace add --pull-only appends to an existing list — a missing final newline handled`, async () => {
    const { route } = gitlabHost();
    install(route);
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, LIST), "# mine\nother/repo");
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab", pullOnly: true }, { env, ...sinks().deps })).toBe(0);
    expect(listText()).toBe("# mine\nother/repo\nmy.group/exoas-registry\n");
  });

  it(`U8 ${R} a repo already listed (case-insensitively, as the list matches) is not added twice`, async () => {
    const { route } = gitlabHost();
    install(route);
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, LIST), "My.Group/Exoas-Exo\n");
    const s = sinks();
    expect(await runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab", pullOnly: true }, { env, ...s.deps })).toBe(0);
    expect(listText()).toBe("My.Group/Exoas-Exo\n");
    expect(s.err.join("")).toContain("already in .exocortex/exosync-pull-only");
  });

  it(`U3 ${R} without --pull-only the list is not touched`, async () => {
    const { route } = gitlabHost();
    install(route);
    expect(await runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab" }, { env, ...sinks().deps })).toBe(0);
    expect(existsSync(path.join(vault, LIST))).toBe(false);
  });

  it(`U4 ${R} a malformed list refuses --pull-only before the first request — nothing is mounted`, async () => {
    const { route } = gitlabHost();
    install(route);
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, LIST), "not a repo line\n");
    await expect(runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab", pullOnly: true }, { env })).rejects.toThrow(/invalid pull-only list .* line 1.*fix the list before --pull-only/);
    expect(spy.requests).toHaveLength(0);
    expect(existsSync(path.join(vault, "assetspaces/my.group/exoas-exo"))).toBe(false);
  });

  it(`U9 ${R} bootstrap --pull-only with a malformed list is refused before the first request`, async () => {
    const { route } = gitlabHost();
    install(route);
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, LIST), "#ok\n../bad\n");
    await expect(runBootstrap({ vault, exo: EXO_URL, platform: "gitlab", pullOnly: true }, { env })).rejects.toThrow(/invalid pull-only list .* line 2/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`U5 ${R} a reader repo is never pushed and a pull restores its local edit, naming the path`, async () => {
    const { exo, reg, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab", pullOnly: true }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    const localA = path.join(vault, "assetspaces/my.group/exoas-exo/exo/a.md");
    writeFileSync(localA, mdAsset("u-a", "edited on this device"));

    const push = sinks();
    await runExosyncSync("push", { vault, json: true }, { env, ...push.deps });
    const results = JSON.parse(push.out.join("")) as Array<{ repoKey: string; status: string }>;
    expect(results.find((r) => r.repoKey === "my.group/exoas-exo#main")?.status).toBe("skipped-pull-only");
    expect([...exo.requests, ...reg.requests].some((r) => r.method === "POST")).toBe(false);

    const pull = sinks();
    expect(await runExosyncSync("pull", { vault }, { env, ...pull.deps })).toBe(0);
    expect(readFileSync(localA, "utf8")).toBe(mdAsset("u-a", "alpha"));
    expect(pull.err.join("\n")).toContain("[ExoSync pull-only] my.group/exoas-exo: restored exo/a.md");
    expect(spy.countDomain("github.com")).toBe(0);
  });

  it(`U6 ${R} outside the reader mode a GitLab push is refused naming the reader mode — no write request`, async () => {
    const { exo, reg, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    writeFileSync(path.join(vault, "assetspaces/my.group/exoas-exo/exo/a.md"), mdAsset("u-a", "local change"));
    const push = sinks();
    expect(await runExosyncSync("push", { vault }, { env, ...push.deps })).not.toBe(0);
    expect(push.text()).toContain('mark it pull-only: a "my.group/exoas-exo" line in .exocortex/exosync-pull-only');
    expect([...exo.requests, ...reg.requests].some((r) => r.method === "POST")).toBe(false);
  });

  it(`U7 ${R} --pull-only on the GitHub path lists owner/repo of the URL (before the first request) — a non-repo URL is refused`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: "https://github.com/o/r/tree/main", pullOnly: true }, { env: {} })).rejects.toThrow(/--pull-only needs a plain https:\/\/github\.com\/<owner>\/<repo> URL/);
    expect(spy.requests).toHaveLength(0);
    // The GitHub mount itself is blocked by the spy; the list is written only after a mount.
    await expect(runAssetSpaceAdd({ vault, url: "https://github.com/o/r", pullOnly: true }, { env: {} })).rejects.toThrow();
    expect(existsSync(path.join(vault, LIST))).toBe(false);
  });

  /** A GitHub tarball of one file under `<owner>-<repo>-<sha>/`, served by `fetchImpl`. */
  function githubTarball(owner: string, repo: string): typeof fetch {
    const sha = "d".repeat(40);
    const body = writeTarGz({}, [
      { path: `${owner}-${repo}-${sha}/`, type: "dir", bytes: new Uint8Array() },
      { path: `${owner}-${repo}-${sha}/a.md`, type: "file", bytes: new TextEncoder().encode(mdAsset("u-gh")) },
    ], 0);
    return (async () => new Response(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer, { status: 200 })) as typeof fetch;
  }

  it(`U10 ${R} --pull-only on the GitHub path lists the mounted owner/repo — add and bootstrap`, async () => {
    const { route } = gitlabHost();
    install(route);
    expect(await runAssetSpaceAdd({ vault, url: "https://github.com/Owner/repo-a.git", pullOnly: true }, { env: {}, fetchImpl: githubTarball("Owner", "repo-a"), ...sinks().deps })).toBe(0);
    expect(listText()).toBe("Owner/repo-a\n");
    const v2 = mkdtempSync(path.join(tmpdir(), "gitlab-reader-boot-"));
    try {
      expect(await runBootstrap({ vault: v2, exo: "https://github.com/Owner/exoas-exo", pullOnly: true }, { env: {}, fetchImpl: githubTarball("Owner", "exoas-exo"), ...sinks().deps })).toBe(0);
      expect(readFileSync(path.join(v2, LIST), "utf8")).toBe("Owner/exoas-exo\n");
    } finally {
      rmSync(v2, { recursive: true, force: true });
    }
  });

  it(`U11 ${R} the duplicate check ignores case in both directions — a lower-case line covers a mixed-case repository`, () => {
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, LIST), "my.group/exoas-exo\n");
    expect(recordPullOnlyRepo(vault, "My.Group", "Exoas-Exo")).toBe("present");
    expect(listText()).toBe("my.group/exoas-exo\n");
  });

  it(`U12 ${R} exosync sync over a reader repo restores the local edit too, naming the path`, async () => {
    const { route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab", pullOnly: true }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    const localA = path.join(vault, "assetspaces/my.group/exoas-exo/exo/a.md");
    writeFileSync(localA, mdAsset("u-a", "edited on this device"));
    const sync = sinks();
    expect(await runExosyncSync("sync", { vault }, { env, ...sync.deps })).toBe(0);
    expect(readFileSync(localA, "utf8")).toBe(mdAsset("u-a", "alpha"));
    expect(sync.err.join("\n")).toContain("[ExoSync pull-only] my.group/exoas-exo: restored exo/a.md");
  });

  it(`U13 ${R} the duplicate check compares parsed lines — a commented line or a longer name is not the repository`, () => {
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, LIST), "# my.group/exoas-exo\nmy.group/exoas-exo-old\n");
    expect(recordPullOnlyRepo(vault, "my.group", "exoas-exo")).toBe("added");
    expect(listText()).toBe("# my.group/exoas-exo\nmy.group/exoas-exo-old\nmy.group/exoas-exo\n");
  });
});
