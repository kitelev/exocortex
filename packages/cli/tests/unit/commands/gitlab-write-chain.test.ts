/**
 * Writing to GitLab through the production CLI commands (RFC abf58840 Ф4, req
 * 8df8c12c-d514-4ece-bf48-91fc2720f811; AC1 for the write commands).
 *
 * Every axis runs `bootstrap` / `assetspace add --platform gitlab` and the
 * `exosync` commands over the PRODUCTION transport (RestPushService over
 * `globalThis.fetch`) with the process-level HTTP spy installed: the GitLab
 * host is answered by `FakeGitLabRepo` stands, every other host — github.com
 * above all — is blocked AND counted, and a `gh` call is refused and recorded.
 * Mutants: gitlab-write-chain.spec.json.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import { HttpSpy } from "../../../../core/tests/unit/services/sync/httpSpy";
import { mdAsset } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { runBootstrap } from "../../../src/commands/bootstrap";
import { runAssetSpaceAdd } from "../../../src/commands/assetspace-add";
import { runExosyncSync } from "../../../src/commands/exosync-sync";
import { runExosyncParity } from "../../../src/commands/exosync-parity";

const R = "@req:8df8c12c-d514-4ece-bf48-91fc2720f811";
const HOST = "gitlab.stand.test";
const TOKEN = "glpat-stand-token";
const AS_CLASS = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";
const EXO_URL = `https://${HOST}/group/exoas-exo`;
const REG_URL = `https://${HOST}/group/exoas-registry`;
const EXO_KEY = "group/exoas-exo#main";

function descriptor(uid: string, source: string): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Instance_class:\n  - "[[${AS_CLASS}]]"\nexo__AssetSpace_source: ${source}\nexo__AssetSpace_platform: "${GITLAB}"\n---\n\nDescriptor\n`;
}

/** Two projects on one GitLab host, routed by the project segment of the URL. */
function gitlabHost(exoScopes: Array<"api" | "read_api"> = ["api"]): {
  exo: FakeGitLabRepo;
  reg: FakeGitLabRepo;
  route: (input: unknown, init?: unknown) => Promise<Response>;
} {
  const exo = new FakeGitLabRepo(
    { "exo/a.md": mdAsset("u-a", "alpha"), "exo/b.md": mdAsset("u-b", "beta") },
    { host: HOST, projectId: 101, projectPath: "group/exoas-exo", tokenScopes: exoScopes },
  );
  const reg = new FakeGitLabRepo(
    { "registry/exo.md": descriptor("d-exo", EXO_URL), "registry/registry.md": descriptor("d-reg", REG_URL) },
    { host: HOST, projectId: 102, projectPath: "group/exoas-registry" },
  );
  const route = (input: unknown, init?: unknown): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url: string }).url;
    const seg = /\/api\/v4\/projects\/([^/?]+)/.exec(new URL(url).pathname)?.[1];
    const stand = seg === "102" || (seg !== undefined && decodeURIComponent(seg) === "group/exoas-registry") ? reg : exo;
    return stand.fetch(input as string, init as Parameters<FakeGitLabRepo["fetch"]>[1]);
  };
  return { exo, reg, route };
}

function sinks(): {
  out: string[];
  err: string[];
  text: () => string;
  deps: { out: (l: string) => void; err: (l: string) => void; stdout: (t: string) => void; stderr: (t: string) => void };
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    text: () => out.concat(err).join("\n"),
    deps: { out: (l) => out.push(l), err: (l) => err.push(l), stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
  };
}

const commitPosts = (stand: FakeGitLabRepo): number =>
  stand.requests.filter((r) => r.method === "POST" && r.path.endsWith("/repository/commits")).length;

describe("GitLab write chain — exosync push / sync / pull / parity on GitLab (req 8df8c12c)", () => {
  let spy: HttpSpy;
  let vault: string;
  const env = { GITLAB_TOKEN: TOKEN } as NodeJS.ProcessEnv;

  beforeEach(() => {
    vault = mkdtempSync(path.join(tmpdir(), "gitlab-write-"));
  });
  afterEach(() => {
    spy?.uninstall();
    rmSync(vault, { recursive: true, force: true });
  });

  async function mounted(scopes?: Array<"api" | "read_api">): Promise<{ exo: FakeGitLabRepo; reg: FakeGitLabRepo }> {
    const { exo, reg, route } = gitlabHost(scopes);
    spy = new HttpSpy().route(HOST, route as never).install();
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    return { exo, reg };
  }

  it(`C1 ${R} AC1 for the write commands: an edit goes as ONE commit on the previous head; pull and exosync-parity after it are clean; 0 requests to *.github.com and no gh call`, async () => {
    const { exo, reg } = await mounted();
    const before = exo.headSha()!;
    const localA = path.join(vault, "assetspaces/group/exoas-exo/exo/a.md");
    writeFileSync(localA, mdAsset("u-a", "alpha edited here"));

    const push = sinks();
    expect(await runExosyncSync("push", { vault, json: true }, { env, ...push.deps })).toBe(0);
    const results = JSON.parse(push.out.join("")) as Array<{ repoKey: string; status: string; pushedSha?: string }>;
    const exoResult = results.find((r) => r.repoKey === EXO_KEY);
    expect(exoResult?.status).toBe("synced");
    expect(commitPosts(exo)).toBe(1);
    expect(commitPosts(reg)).toBe(0);
    const after = exo.headSha()!;
    expect(exoResult?.pushedSha).toBe(after);
    expect(exo.store.commit(after)!.parents).toEqual([before]);
    expect(exo.headText("exo/a.md")).toBe(mdAsset("u-a", "alpha edited here"));

    const pull = sinks();
    expect(await runExosyncSync("pull", { vault }, { env, ...pull.deps })).toBe(0);
    expect(readFileSync(localA, "utf8")).toBe(mdAsset("u-a", "alpha edited here"));
    const parity = sinks();
    expect(await runExosyncParity({ vault }, { env, ...parity.deps })).toBe(0);

    expect(spy.countDomain("github.com")).toBe(0);
    expect(spy.ghCalls).toHaveLength(0);
    expect(push.text()).not.toMatch(/Ф4/);
  });

  it(`C2 ${R} exosync sync writes and reads in one run: the local edit goes up as one commit, the other device's edit comes down`, async () => {
    const { exo } = await mounted();
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", "alpha from here"));
    exo.commitDirect({ "exo/b.md": mdAsset("u-b", "beta from device B") });
    const remoteBefore = exo.headSha()!;

    const s = sinks();
    expect(await runExosyncSync("sync", { vault }, { env, ...s.deps })).toBe(0);

    expect(commitPosts(exo)).toBe(1);
    expect(exo.store.commit(exo.headSha()!)!.parents).toEqual([remoteBefore]);
    expect(exo.headText("exo/a.md")).toBe(mdAsset("u-a", "alpha from here"));
    expect(exo.headText("exo/b.md")).toBe(mdAsset("u-b", "beta from device B"));
    expect(readFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/b.md"), "utf8")).toBe(mdAsset("u-b", "beta from device B"));
    expect(spy.countDomain("github.com")).toBe(0);
  });

  it(`C3 ${R} a read_api (Reporter) token: the real write request is refused 403 and the unit names the write right and the reader mode`, async () => {
    const { exo } = await mounted(["read_api"]);
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", "reader edit"));

    const push = sinks();
    expect(await runExosyncSync("push", { vault }, { env, ...push.deps })).not.toBe(0);

    expect(commitPosts(exo)).toBe(1);
    expect(exo.headText("exo/a.md")).toBe(mdAsset("u-a", "alpha"));
    expect(push.text()).toContain("HTTP 403");
    expect(push.text()).toContain("this token may read but not push to the repository");
    expect(push.text()).toContain('mark it pull-only: a "group/exoas-exo" line in .exocortex/exosync-pull-only');
    expect(push.text()).not.toMatch(/expired, revoked or under-scoped/);
    expect(spy.countDomain("github.com")).toBe(0);
  });
});
