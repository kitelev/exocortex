/**
 * `bootstrap` / `assetspace add --platform gitlab`, mount through the remote
 * port, and the GitLab-bound `exosync` commands on read (RFC abf58840 Ф3, req
 * 10ae04a4-080d-457e-9575-de1376fc459f; AC1 for the read commands, AC8).
 *
 * Every axis runs the production commands over the PRODUCTION transport
 * (RestPushService over `globalThis.fetch`) with the process-level HTTP spy
 * installed: the GitLab host is answered by `FakeGitLabRepo` stands, every
 * other host — github.com above all — is blocked AND counted, and a `gh` call
 * is refused and recorded.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import { HttpSpy } from "../../../../core/tests/unit/services/sync/httpSpy";
import { mdAsset } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { runBootstrap } from "../../../src/commands/bootstrap";
import { runAssetSpaceAdd } from "../../../src/commands/assetspace-add";
import { nodeMountBaseStore, runExosyncSync } from "../../../src/commands/exosync-sync";
import { runExosyncParity } from "../../../src/commands/exosync-parity";
import { runQuarantineList } from "../../../src/commands/exosync-quarantine";

const R = "@req:10ae04a4-080d-457e-9575-de1376fc459f";
const HOST = "gitlab.stand.test";
const TOKEN = "glpat-stand-token";
const AS_CLASS = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";
const EXO_URL = `https://${HOST}/group/exoas-exo`;
const REG_URL = `https://${HOST}/group/exoas-registry`;

function descriptor(uid: string, source: string): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Instance_class:\n  - "[[${AS_CLASS}]]"\nexo__AssetSpace_source: ${source}\nexo__AssetSpace_platform: "${GITLAB}"\n---\n\nDescriptor\n`;
}

/** Two projects on one GitLab host, routed by the project segment of the URL. */
function gitlabHost(): { exo: FakeGitLabRepo; reg: FakeGitLabRepo; route: (input: unknown, init?: unknown) => Promise<Response> } {
  const exo = new FakeGitLabRepo(
    {
      "exo/a.md": mdAsset("u-a", "alpha"),
      "exo/b.md": mdAsset("u-b", "beta"),
      "exo/заметка с пробелом.md": mdAsset("u-cyr", "кириллица"),
    },
    { host: HOST, projectId: 101, projectPath: "group/exoas-exo" },
  );
  const reg = new FakeGitLabRepo(
    {
      "registry/exo.md": descriptor("d-exo", EXO_URL),
      "registry/registry.md": descriptor("d-reg", REG_URL),
    },
    { host: HOST, projectId: 102, projectPath: "group/exoas-registry" },
  );
  const route = (input: unknown, init?: unknown): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url: string }).url;
    const seg = /\/api\/v4\/projects\/([^/?]+)/.exec(new URL(url).pathname)?.[1];
    const stand =
      seg === undefined
        ? exo
        : seg === "102" || decodeURIComponent(seg) === "group/exoas-registry"
          ? reg
          : exo;
    return stand.fetch(input as string, init as Parameters<FakeGitLabRepo["fetch"]>[1]);
  };
  return { exo, reg, route };
}

interface Sinks {
  out: string[];
  err: string[];
}

function sinks(): Sinks & { deps: { out: (l: string) => void; err: (l: string) => void; stdout: (t: string) => void; stderr: (t: string) => void } } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    deps: {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    },
  };
}

describe("GitLab read chain — bootstrap, assetspace add, exosync on read (req 10ae04a4)", () => {
  let spy: HttpSpy;
  let vault: string;
  const env = { GITLAB_TOKEN: TOKEN } as NodeJS.ProcessEnv;

  beforeEach(() => {
    vault = mkdtempSync(path.join(tmpdir(), "gitlab-read-"));
  });
  afterEach(() => {
    spy?.uninstall();
    rmSync(vault, { recursive: true, force: true });
  });

  function install(route: (input: unknown, init?: unknown) => Promise<Response>): HttpSpy {
    spy = new HttpSpy().route(HOST, route as never).install();
    return spy;
  }

  it(`P1 ${R} bootstrap --platform gitlab mounts through the port: files, full head SHA as the first-sync base, host pinned, .gitmodules`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab", json: true }, { env, ...s.deps })).toBe(0);
    const mount = path.join(vault, "assetspaces/group/exoas-exo");
    expect(readFileSync(path.join(mount, "exo/a.md"), "utf8")).toBe(mdAsset("u-a", "alpha"));
    expect(readFileSync(path.join(mount, "exo/заметка с пробелом.md"), "utf8")).toBe(mdAsset("u-cyr", "кириллица"));
    expect(await nodeMountBaseStore(vault).get("group/exoas-exo#main")).toBe(exo.headSha());
    expect(readFileSync(path.join(vault, ".exocortex/exosync-host"), "utf8")).toBe(`${HOST}\n`);
    expect(readFileSync(path.join(vault, ".gitmodules"), "utf8")).toContain(`url = ${EXO_URL}`);
    expect(JSON.parse(s.out.join("")).materialized[0].sha).toBe(exo.headSha());
    expect(spy.countDomain("github.com")).toBe(0);
  });

  it(`P2 ${R} a GitLab address without --platform is refused before the first request`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: EXO_URL }, { env })).rejects.toThrow(/not on github\.com — for a GitLab project pass --platform gitlab/);
    await expect(runBootstrap({ vault, exo: EXO_URL }, { env })).rejects.toThrow(/not on github\.com — for a GitLab project pass --platform gitlab/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`P10 ${R} --platform gitlab with a github.com address is refused before the first request`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: "https://github.com/o/r", platform: "gitlab" }, { env })).rejects.toThrow(/--platform gitlab with a github\.com address/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`P11 ${R} an unknown --platform is refused before the first request`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: EXO_URL, platform: "bitbucket" }, { env })).rejects.toThrow(/--platform must be github or gitlab/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`P12 ${R} a GitLab mount without --token or GITLAB_TOKEN is refused — GITHUB_TOKEN is not used`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab" }, { env: { GITHUB_TOKEN: "ghp_x", GH_TOKEN: "ghp_y" } })).rejects.toThrow(/GITLAB_TOKEN/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`P13 ${R} a device pinned to another host refuses the mount before a request or a token`, async () => {
    const { route } = gitlabHost();
    install(route);
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, ".exocortex/exosync-host"), "gitlab.other.test\n");
    await expect(runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab" }, { env })).rejects.toThrow(/expects gitlab\.other\.test .* no token was sent/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`P14 ${R} a vault that already mounts GitHub AssetSpaces and has no host pin is not flipped to GitLab by an add`, async () => {
    const { route } = gitlabHost();
    install(route);
    writeFileSync(path.join(vault, ".gitmodules"), '[submodule "assetspaces/o/r"]\n\tpath = assetspaces/o/r\n\turl = https://github.com/o/r\n');
    await expect(runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab" }, { env })).rejects.toThrow(/already mounts GitHub AssetSpaces/);
    expect(spy.requests).toHaveLength(0);
    expect(existsSync(path.join(vault, ".exocortex/exosync-host"))).toBe(false);
  });

  it(`P15 ${R} --token alone authenticates a GitLab mount (no environment variable)`, async () => {
    const { route } = gitlabHost();
    install(route);
    expect(await runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab", token: TOKEN }, { env: {}, ...sinks().deps })).toBe(0);
    expect(existsSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"))).toBe(true);
  });

  it(`P16 ${R} a GitLab mount into a non-empty folder is refused before the archive is fetched`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    mkdirSync(path.join(vault, "assetspaces/group/exoas-exo"), { recursive: true });
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/keep.md"), "mine");
    await expect(runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab" }, { env })).rejects.toThrow(/not empty — refusing/);
    expect(exo.requests.some((r) => r.path.includes("archive"))).toBe(false);
  });

  it(`P17 ${R} assetspace add --platform gitlab on a fresh vault pins the device's host`, async () => {
    const { reg, route } = gitlabHost();
    install(route);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...sinks().deps })).toBe(0);
    expect(readFileSync(path.join(vault, ".exocortex/exosync-host"), "utf8")).toBe(`${HOST}\n`);
    expect(await nodeMountBaseStore(vault).get("group/exoas-registry#main")).toBe(reg.headSha());
  });

  it(`P3 ${R} the GitHub path is unchanged: no --platform takes api.github.com (the spy's control) and pins no host`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: "https://github.com/o/r" }, { env: {} })).rejects.toThrow();
    expect(spy.count("api.github.com")).toBe(1);
    expect(existsSync(path.join(vault, ".exocortex/exosync-host"))).toBe(false);
  });

  it(`P4 ${R} AC1 for the read commands: bootstrap → assetspace add → exosync pull → exosync-parity make 0 requests to *.github.com and no gh call`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    exo.commitDirect({ "exo/b.md": mdAsset("u-b", "beta from device B") });
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    expect(readFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/b.md"), "utf8")).toBe(mdAsset("u-b", "beta from device B"));
    expect(await runExosyncParity({ vault }, { env, ...s.deps })).toBe(0);
    expect(spy.countDomain("github.com")).toBe(0);
    expect(spy.ghCalls).toHaveLength(0);
    expect(spy.count(HOST)).toBeGreaterThan(0);
    expect(s.err.join("\n")).toContain(`[ExoSync hosts] ${HOST} (gitlab, 2 declaration(s)); bound to ${HOST} (.exocortex/exosync-host)`);
    expect(s.out.concat(s.err).join("\n")).toContain("history-base recovery is not on the remote port yet");
  });

  it(`P5 ${R} AC8: the first sync after bootstrap starts from the mount SHA — local and remote edits of different files both stay, no full conflict`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    const localA = path.join(vault, "assetspaces/group/exoas-exo/exo/a.md");
    writeFileSync(localA, mdAsset("u-a", "alpha edited here"));
    exo.commitDirect({ "exo/b.md": mdAsset("u-b", "beta edited there") });
    const sync = sinks();
    const code = await runExosyncSync("pull", { vault, json: true }, { env, ...sync.deps });
    const results = JSON.parse(sync.out.join("")) as Array<{ repoKey: string; status: string }>;
    const exoResult = results.find((r) => r.repoKey === "group/exoas-exo#main");
    expect(exoResult?.status).toBe("synced");
    expect(code).toBe(0);
    expect(readFileSync(localA, "utf8")).toBe(mdAsset("u-a", "alpha edited here"));
    expect(readFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/b.md"), "utf8")).toBe(mdAsset("u-b", "beta edited there"));
  });

  it(`P6 ${R} writing to a GitLab repo in this phase is the provider's refusal — no write request reaches the host`, async () => {
    const { exo, reg, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", "local change"));
    const code = await runExosyncSync("push", { vault }, { env, ...s.deps });
    expect(code).not.toBe(0);
    expect(s.out.concat(s.err).join("\n")).toMatch(/phase Ф4 — nothing was sent/);
    expect([...exo.requests, ...reg.requests].some((r) => r.method === "POST")).toBe(false);
    expect(spy.countDomain("github.com")).toBe(0);
  });

  it(`P7 ${R} a conflict with no recorded base does not probe the history on github.com — the recovery is skipped on GitLab`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    // Both sides add the same path with different content: no base entry for it.
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/new.md"), mdAsset("u-new", "added here"));
    exo.commitDirect({ "exo/new.md": mdAsset("u-new", "added there") });
    await runExosyncSync("sync", { vault }, { env, ...s.deps });
    expect(spy.countDomain("github.com")).toBe(0);
    expect(spy.ghCalls).toHaveLength(0);
  });

  it(`P8 ${R} exosync quarantine on a GitLab set reads through the provider — no request to github.com`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    // The same file edited on both sides; a pull defers it and pins the path.
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", "alpha here"));
    exo.commitDirect({ "exo/a.md": mdAsset("u-a", "alpha there") });
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    const before = spy.count(HOST);
    const q = sinks();
    expect(await runQuarantineList({ vault }, { env, ...q.deps })).toBe(0);
    expect(spy.count(HOST)).toBeGreaterThan(before);
    expect(q.out.join("\n")).toContain("exo/a.md");
    expect(spy.countDomain("github.com")).toBe(0);
  });

  it(`P9 ${R} a GitLab project the token cannot see is a unit error naming the GitLab request — never a GitHub one`, async () => {
    const { route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    // A descriptor for a project that does not exist on the host, mounted locally.
    writeFileSync(path.join(vault, "ghost.md"), descriptor("d-ghost", `https://${HOST}/group/ghost`));
    mkdirSync(path.join(vault, "assetspaces/group/ghost"), { recursive: true });
    writeFileSync(path.join(vault, "assetspaces/group/ghost/a.md"), mdAsset("u-g"));
    writeFileSync(path.join(vault, "exo-decl.md"), descriptor("d-exo2", EXO_URL));
    const sync = sinks();
    await runExosyncSync("pull", { vault }, { env, ...sync.deps });
    const text = sync.out.concat(sync.err).join("\n");
    expect(text).toContain(`GitLab request GET https://${HOST}/api/v4/projects/group%2Fghost → HTTP 404`);
    expect(text).not.toContain("GitHub request");
    expect(spy.countDomain("github.com")).toBe(0);
  });
});
