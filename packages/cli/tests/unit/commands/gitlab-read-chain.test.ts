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

import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { FakeGitLabRepo, writeTarGz } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import { HttpSpy } from "../../../../core/tests/unit/services/sync/httpSpy";
import { mdAsset } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { runBootstrap } from "../../../src/commands/bootstrap";
import { runAssetSpaceAdd } from "../../../src/commands/assetspace-add";
import { nodeMountBaseStore, runExosyncSync } from "../../../src/commands/exosync-sync";
import { runExosyncParity } from "../../../src/commands/exosync-parity";
import { runQuarantineList } from "../../../src/commands/exosync-quarantine";
import { StoreRegistry } from "@kitelev/exocortex-core";
import { nodeStoreFs } from "../../../src/services/store/cliStore";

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
    // req 10ae04a4 п. 6 (changed 05.12): history-base recovery rides the port
    // on GitLab — no «not on the remote port yet» skip line any more.
    expect(s.out.concat(s.err).join("\n")).not.toContain("not on the remote port yet");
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

  // P6 (the phase-Ф4 write refusal) was retired with req 10ae04a4 п. 7: the
  // write commands are gitlab-write-chain.test.ts (req 8df8c12c).

  it(`P7 ${R} a conflict with no recorded base probes the history through the GitLab provider on the bound host — no request to github.com`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    // Both sides add the same path with different content: no base entry for it.
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/new.md"), mdAsset("u-new", "added here"));
    exo.commitDirect({ "exo/new.md": mdAsset("u-new", "added there") });
    const before = exo.requests.length;
    const run = sinks();
    await runExosyncSync("sync", { vault }, { env, ...run.deps });
    // req 10ae04a4 п. 6 (changed 05.12): the probe of the no-base conflict —
    // «is the LOCAL blob on the remote?» — goes to the GitLab project as a raw
    // read of the local copy's blob SHA (the remote version's raw read for the
    // merge is a different SHA); the local edit was never pushed, so it is a
    // definite miss and the probe stops there (no failure line, no github.com).
    const local = Buffer.from(mdAsset("u-new", "added here"), "utf8");
    const localSha = createHash("sha1").update(`blob ${local.length}\0`).update(local).digest("hex");
    expect(exo.requests.slice(before).map((r) => r.path)).toContain(`/api/v4/projects/101/repository/blobs/${localSha}/raw`);
    expect(run.out.concat(run.err).join("\n")).not.toContain("history base recovery:");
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

  /** Run `fn` while capturing the headers of every request to the GitLab host (over the spy). */
  async function withHeaders<T>(fn: () => Promise<T>): Promise<{ result: T; headers: Array<Record<string, string>> }> {
    const spied = globalThis.fetch;
    const headers: Array<Record<string, string>> = [];
    (globalThis as { fetch: typeof fetch }).fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes(HOST)) headers.push({ ...((init?.headers as Record<string, string> | undefined) ?? {}) });
      return spied(input as string, init);
    }) as typeof fetch;
    try {
      return { result: await fn(), headers };
    } finally {
      (globalThis as { fetch: typeof fetch }).fetch = spied;
    }
  }

  it(`P18 ${R} --platform gitlab with github.com in any spelling (a port, api., www.) is refused before the first request — the GitLab token never goes to GitHub`, async () => {
    const { route } = gitlabHost();
    install(route);
    for (const url of ["https://github.com:443/o/r", "https://api.github.com/o/r", "https://www.github.com/o/r", "https://GitHub.com:8443/o/r"]) {
      await expect(runAssetSpaceAdd({ vault, url, platform: "gitlab" }, { env })).rejects.toThrow(/--platform gitlab with a github\.com address/);
    }
    expect(spy.requests).toHaveLength(0);
  });

  it(`P19 ${R} without --platform a github.com address with a port is never told to pass --platform gitlab`, async () => {
    const { route } = gitlabHost();
    install(route);
    const err = await runAssetSpaceAdd({ vault, url: "https://github.com:443/o/r" }, { env: {} }).catch((e: unknown) => e);
    expect(String(err)).not.toContain("pass --platform gitlab");
    expect(spy.countDomain(HOST)).toBe(0);
  });

  /** Bootstrap + add + pull on GitLab, park exoas-exo, move its remote head, then run parity. */
  async function parkedParity(): Promise<{ text: string; exo: ReturnType<typeof gitlabHost>["exo"]; before: number; hostRequests: number; parkedAt: string }> {
    const { exo, reg, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    mkdirSync(path.join(vault, ".exocortex/parked/group"), { recursive: true });
    renameSync(path.join(vault, "assetspaces/group/exoas-exo"), path.join(vault, ".exocortex/parked/group/exoas-exo"));
    const parkedAt = exo.headSha()!.slice(0, 7);
    exo.commitDirect({ "exo/b.md": mdAsset("u-b", "moved on without the parked copy") });
    const before = exo.requests.length;
    const beforeReg = reg.requests.length;
    const p = sinks();
    await runExosyncParity({ vault }, { env, ...p.deps });
    const hostRequests = exo.requests.length - before + (reg.requests.length - beforeReg);
    return { text: p.out.concat(p.err).join("\n"), exo, before, hostRequests, parkedAt };
  }

  it(`P20 ${R} exosync-parity over a GitLab set with a parked AssetSpace reads its head through the GitLab provider — a moved head is BEHIND, nothing to github.com`, async () => {
    const { text, exo, before, parkedAt } = await parkedParity();
    // req 10ae04a4 п. 6 (changed 05.12): the staleness of a parked GitLab
    // AssetSpace is checked through the GitLab provider — its branch head.
    expect(text).toContain(`group/exoas-exo#main: BEHIND — parked at ${parkedAt}, remote head is ${exo.headSha()!.slice(0, 7)}`);
    expect(exo.requests.slice(before).some((r) => /\/repository\/branches\/main$/.test(r.path))).toBe(true);
    expect(text).not.toContain("not on the remote port yet");
    expect(text).not.toContain("refused — not on");
    expect(spy.countDomain("github.com")).toBe(0);
  });

  it(`P35 ${R} the parked head read on GitLab rides the counted transport — the run's REST count is every request the host saw`, async () => {
    const { text, hostRequests } = await parkedParity();
    const counted = Number(/\[ExoSync quota\] (\d+) REST/.exec(text)?.[1]);
    expect(hostRequests).toBeGreaterThan(0);
    expect(counted).toBe(hostRequests);
  });

  /** Authorization headers of the GitHub tarball requests of add and bootstrap under `env` / `token`. */
  async function githubAuth(env2: NodeJS.ProcessEnv, token?: string): Promise<Array<string | undefined>> {
    const seen: Array<string | undefined> = [];
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string> | undefined)?.Authorization);
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    await expect(runAssetSpaceAdd({ vault, url: "https://github.com/o/r", ...(token !== undefined ? { token } : {}) }, { env: env2, fetchImpl })).rejects.toThrow();
    const v2 = mkdtempSync(path.join(tmpdir(), "gitlab-read-boot-"));
    try {
      await expect(runBootstrap({ vault: v2, exo: "https://github.com/o/exoas-exo", ...(token !== undefined ? { token } : {}) }, { env: env2, fetchImpl })).rejects.toThrow();
    } finally {
      rmSync(v2, { recursive: true, force: true });
    }
    return seen;
  }

  it(`P25 ${R} the GitHub path keeps its token order: GITHUB_TOKEN wins over GH_TOKEN for add and bootstrap`, async () => {
    const { route } = gitlabHost();
    install(route);
    const a = "ghp_" + "A".repeat(36);
    const b = "ghp_" + "B".repeat(36);
    expect(await githubAuth({ GITHUB_TOKEN: a, GH_TOKEN: b })).toEqual([`Bearer ${a}`, `Bearer ${a}`]);
  });

  it(`P26 ${R} the GitHub path keeps --token first: the flag wins over the environment for add and bootstrap`, async () => {
    const { route } = gitlabHost();
    install(route);
    const flag = "ghp_" + "F".repeat(36);
    expect(await githubAuth({ GITHUB_TOKEN: "ghp_" + "A".repeat(36), GH_TOKEN: "ghp_" + "B".repeat(36) }, flag)).toEqual([`Bearer ${flag}`, `Bearer ${flag}`]);
  });

  it(`P21 ${R} the GitHub path is unchanged: GITHUB_TOKEN, then GH_TOKEN, authenticate the tarball request of add and bootstrap`, async () => {
    const { route } = gitlabHost();
    install(route);
    for (const [name, tokenEnv] of [["GITHUB_TOKEN", { GITHUB_TOKEN: "ghp_" + "A".repeat(36) }], ["GH_TOKEN", { GH_TOKEN: "ghp_" + "B".repeat(36) }]] as const) {
      const seen: Array<[string, string | undefined]> = [];
      const fetchImpl = (async (input: unknown, init?: RequestInit) => {
        seen.push([String(input), (init?.headers as Record<string, string> | undefined)?.Authorization]);
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;
      const token = Object.values(tokenEnv)[0];
      await expect(runAssetSpaceAdd({ vault, url: "https://github.com/o/r" }, { env: tokenEnv, fetchImpl })).rejects.toThrow();
      const v2 = mkdtempSync(path.join(tmpdir(), "gitlab-read-boot-"));
      try {
        await expect(runBootstrap({ vault: v2, exo: "https://github.com/o/exoas-exo" }, { env: tokenEnv, fetchImpl })).rejects.toThrow();
      } finally {
        rmSync(v2, { recursive: true, force: true });
      }
      expect([name, seen]).toEqual([
        name,
        [
          ["https://api.github.com/repos/o/r/tarball/main", `Bearer ${token}`],
          ["https://api.github.com/repos/o/exoas-exo/tarball/main", `Bearer ${token}`],
        ],
      ]);
    }
  });

  it(`P22 ${R} a failed GitLab mount pins no host and leaves no .gitmodules entry or folder`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: `https://${HOST}/group/ghost`, platform: "gitlab" }, { env, ...sinks().deps })).rejects.toThrow(/404/);
    expect(existsSync(path.join(vault, ".exocortex/exosync-host"))).toBe(false);
    expect(existsSync(path.join(vault, ".gitmodules"))).toBe(false);
    expect(existsSync(path.join(vault, "assetspaces/group/ghost"))).toBe(false);
  });

  it(`P23 ${R} exosync-parity and exosync quarantine talk to GitLab with the GitLab transport — JSON Accept, no GitHub header, no conditional request`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", "alpha here"));
    exo.commitDirect({ "exo/a.md": mdAsset("u-a", "alpha there") });
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    for (const run of [
      () => runExosyncParity({ vault }, { env, ...sinks().deps }),
      () => runExosyncParity({ vault }, { env, ...sinks().deps }),
      () => runQuarantineList({ vault }, { env, ...sinks().deps }),
      () => runExosyncSync("pull", { vault }, { env, ...sinks().deps }),
    ]) {
      const { headers } = await withHeaders(run);
      expect(headers.length).toBeGreaterThan(0);
      for (const h of headers) {
        expect(h.Accept).toBe("application/json");
        expect(h["X-GitHub-Api-Version"]).toBeUndefined();
        expect(h["If-None-Match"]).toBeUndefined();
      }
    }
  });

  it(`P24 ${R} a GitHub repository cannot be mounted into a vault pinned to a GitLab host — refused before the first request`, async () => {
    const { route } = gitlabHost();
    install(route);
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, ".exocortex/exosync-host"), `${HOST}\n`);
    await expect(runAssetSpaceAdd({ vault, url: "https://github.com/o/r" }, { env: {} })).rejects.toThrow(/cannot be mounted into it; one vault syncs with one host/);
    await expect(runBootstrap({ vault, exo: "https://github.com/o/exoas-exo" }, { env: {} })).rejects.toThrow(/cannot be mounted into it; one vault syncs with one host/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`P27 ${R} a GitLab URL written with the default port mounts and pins the host as URL parsing prints it`, async () => {
    const { route } = gitlabHost();
    install(route);
    expect(await runAssetSpaceAdd({ vault, url: `https://${HOST}:443/group/exoas-exo`, platform: "gitlab" }, { env, ...sinks().deps })).toBe(0);
    expect(readFileSync(path.join(vault, ".exocortex/exosync-host"), "utf8")).toBe(`${HOST}\n`);
  });

  it(`P28 ${R} assetspace add --platform gitlab --json prints the whole result document — the mounted head SHA among it`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const s = sinks();
    expect(await runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab", json: true }, { env, ...s.deps })).toBe(0);
    expect(JSON.parse(s.out.join(""))).toEqual({
      vault,
      folder: "assetspaces/group/exoas-exo",
      url: EXO_URL,
      sha: exo.headSha(),
      fileCount: 3,
      gitmodulesEntryAdded: true,
    });
  });

  it(`P29 ${R} the text result of bootstrap names the folder, the URL and the mounted SHA with the file count`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const boot = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...boot.deps })).toBe(0);
    expect(boot.out.join("")).toContain(`  assetspaces/group/exoas-exo ← ${EXO_URL}@${exo.headSha()} (3 files)\n`);
  });

  it(`P33 ${R} the text result of assetspace add names the folder, the URL, the mounted SHA with the file count and the .gitmodules entry`, async () => {
    const { reg, route } = gitlabHost();
    install(route);
    const add = sinks();
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...add.deps })).toBe(0);
    const text = add.out.join("");
    expect(text).toContain("  Folder: assetspaces/group/exoas-registry\n");
    expect(text).toContain(`  URL: ${REG_URL}\n`);
    expect(text).toContain(`  SHA: ${reg.headSha()} (2 files)\n`);
    expect(text).toContain("  .gitmodules: entry added\n");
  });

  it(`P30 ${R} the GitHub path's result is unchanged: a mounted tarball gives the same JSON document as before`, async () => {
    const { route } = gitlabHost();
    install(route);
    const sha = "c".repeat(40);
    const tarball = writeTarGz({}, [
      { path: `o-r-${sha}/`, type: "dir", bytes: new Uint8Array() },
      { path: `o-r-${sha}/a.md`, type: "file", bytes: new TextEncoder().encode(mdAsset("u-gh")) },
    ], 0);
    const seen: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      seen.push(String(input));
      return new Response(tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength) as ArrayBuffer, { status: 200 });
    }) as typeof fetch;
    const s = sinks();
    expect(await runAssetSpaceAdd({ vault, url: "https://github.com/o/r", json: true }, { env: {}, fetchImpl, ...s.deps })).toBe(0);
    expect(seen).toEqual(["https://api.github.com/repos/o/r/tarball/main"]);
    expect(JSON.parse(s.out.join(""))).toEqual({
      vault,
      folder: "assetspaces/o/r",
      url: "https://github.com/o/r",
      sha,
      fileCount: 1,
      gitmodulesEntryAdded: true,
    });
    expect(existsSync(path.join(vault, ".exocortex/exosync-host"))).toBe(false);
  });

  it(`P31 ${R} a GitLab URL with a port out of range is refused like any malformed address — before the first request`, async () => {
    const { route } = gitlabHost();
    install(route);
    await expect(runAssetSpaceAdd({ vault, url: `https://${HOST}:99999/group/exoas-exo`, platform: "gitlab" }, { env })).rejects.toThrow(/\(no request was made\)/);
    expect(spy.requests).toHaveLength(0);
  });

  it(`P32 ${R} a URL already in .gitmodules is mounted and reported in the JSON result as an entry already present`, async () => {
    const { route } = gitlabHost();
    install(route);
    writeFileSync(path.join(vault, ".gitmodules"), `[submodule "assetspaces/group/exoas-exo"]\n\tpath = assetspaces/group/exoas-exo\n\turl = ${EXO_URL}\n`);
    const json = sinks();
    expect(await runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab", json: true }, { env, ...json.deps })).toBe(0);
    expect(JSON.parse(json.out.join("")).gitmodulesEntryAdded).toBe(false);
  });

  it(`P34 ${R} a URL already in .gitmodules is reported in the text result as an entry already present`, async () => {
    const { route } = gitlabHost();
    install(route);
    writeFileSync(path.join(vault, ".gitmodules"), `[submodule "assetspaces/group/exoas-exo"]\n\tpath = assetspaces/group/exoas-exo\n\turl = ${EXO_URL}\n`);
    const text = sinks();
    expect(await runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab" }, { env, ...text.deps })).toBe(0);
    expect(text.out.join("")).toContain("  .gitmodules: entry already present\n");
  });
  it(`P36 ${R} @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a store hit on GitLab still asks the remote for the commit; without access nothing is mounted and no archive is fetched`, async () => {
    const { exo, route } = gitlabHost();
    install(route);
    const storeRoot = mkdtempSync(path.join(tmpdir(), "gitlab-store-"));
    const v2 = mkdtempSync(path.join(tmpdir(), "gitlab-read-v2-"));
    try {
      const reg = new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid });
      await reg.bind(realpathSync(vault), "personal");
      await reg.bind(realpathSync(v2), "personal");
      const storeEnv = { ...env, EXOCORTEX_STORE_ROOT: storeRoot } as NodeJS.ProcessEnv;
      expect(await runAssetSpaceAdd({ vault, url: EXO_URL, platform: "gitlab" }, { env: storeEnv, ...sinks().deps })).toBe(0);
      // the token loses access to the repository's contents
      exo.interceptor = (req) =>
        !req.path.includes("/repository/") ? undefined : ({
        status: 401,
        headers: { "content-type": "application/json" },
        body: new TextEncoder().encode(JSON.stringify({ message: "401 Unauthorized" })),
      });
      const before = exo.requests.length;
      let refused = false;
      try {
        refused = (await runAssetSpaceAdd({ vault: v2, url: EXO_URL, platform: "gitlab", ref: exo.headSha() }, { env: storeEnv, ...sinks().deps })) !== 0;
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      const asked = exo.requests.slice(before);
      expect(asked.some((r) => /\/repository\/commits\//.test(r.path))).toBe(true);
      // a full sha is not resolved through the branch — the commit is the check
      expect(asked.some((r) => r.path.includes("/repository/branches/"))).toBe(false);
      expect(asked.some((r) => r.path.includes("archive"))).toBe(false);
      expect(existsSync(path.join(v2, "assetspaces/group/exoas-exo"))).toBe(false);
    } finally {
      rmSync(storeRoot, { recursive: true, force: true });
      rmSync(v2, { recursive: true, force: true });
    }
  });
});
