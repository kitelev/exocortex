/**
 * Host label of the watermark record through the CLI (req bd51bdfc п. 11,
 * RFC abf58840 §Ч3) — over the production transport and the process-level
 * HTTP spy, like the GitLab read chain (req 10ae04a4).
 *
 * `exosync pull` of a GitLab set writes the host into each record; a record
 * of the same key without the label (a GitHub-era base, or a record of
 * versions 17.44–17.46) is refused before any request for that repo, and the
 * refusal names the file the CLI keeps watermarks in; deleting the repo's
 * entry there — the way out the refusal names — lets the next pull start the
 * repo over on its host.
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

const R = "@req:bd51bdfc-273a-4ab2-824f-3fb8cbe9bd3f";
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

function stand(): { exo: FakeGitLabRepo; route: (input: unknown, init?: unknown) => Promise<Response> } {
  const exo = new FakeGitLabRepo(
    { "exo/a.md": mdAsset("u-a", "alpha") },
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
    const target =
      seg !== undefined && (seg === "102" || decodeURIComponent(seg) === "group/exoas-registry") ? reg : exo;
    return target.fetch(input as string, init as Parameters<FakeGitLabRepo["fetch"]>[1]);
  };
  return { exo, route };
}

describe("watermark host label through the CLI (req bd51bdfc п. 11)", () => {
  let spy: HttpSpy;
  let vault: string;
  const env = { GITLAB_TOKEN: TOKEN } as NodeJS.ProcessEnv;
  const out: string[] = [];
  const deps = {
    env,
    out: (l: string) => out.push(l),
    err: (l: string) => out.push(l),
    stdout: (t: string) => out.push(t),
    stderr: (t: string) => out.push(t),
  };

  beforeEach(() => {
    vault = mkdtempSync(path.join(tmpdir(), "gitlab-wm-host-"));
    out.length = 0;
  });
  afterEach(() => {
    spy?.uninstall();
    rmSync(vault, { recursive: true, force: true });
  });

  function watermarkFile(): string {
    return path.join(vault, ".obsidian", "plugins", "exocortex", "exosync-watermarks.local.json");
  }
  function records(): Record<string, { host?: string }> {
    return (JSON.parse(readFileSync(watermarkFile(), "utf8")) as { repos: Record<string, { host?: string }> }).repos;
  }
  function rewrite(edit: (repos: Record<string, { host?: string }>) => void): void {
    const store = JSON.parse(readFileSync(watermarkFile(), "utf8")) as { repos: Record<string, { host?: string }> };
    edit(store.repos);
    writeFileSync(watermarkFile(), JSON.stringify(store, null, 2));
  }

  async function mountAndPull(): Promise<FakeGitLabRepo> {
    const { exo, route } = stand();
    spy = new HttpSpy().route(HOST, route as never).install();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, deps)).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, deps)).toBe(0);
    expect(await runExosyncSync("pull", { vault }, deps)).toBe(0);
    return exo;
  }

  it(`C1 ${R} exosync pull of a GitLab set writes the host into every record it keeps`, async () => {
    await mountAndPull();
    const repos = records();
    expect(Object.keys(repos).sort()).toEqual(["group/exoas-exo#main", "group/exoas-registry#main"]);
    for (const record of Object.values(repos)) expect(record.host).toBe(HOST);
  });

  it(`C2 ${R} a record of the same key without the label is refused before any request for that repo, naming the watermark file`, async () => {
    const exo = await mountAndPull();
    rewrite((repos) => {
      delete repos[EXO_KEY].host;
    });
    const before = exo.requests.length;
    out.length = 0;
    const code = await runExosyncSync("pull", { vault }, deps);
    expect(code).not.toBe(0);
    const text = out.join("\n");
    expect(text).toContain(`watermark of ${EXO_KEY} was written for host github.com (the record carries no host label`);
    expect(text).toContain(`but the declaration now points at ${HOST}`);
    expect(text).toContain(`delete the "${EXO_KEY}" entry from ${watermarkFile()}`);
    // Nothing reached the refused repo's project (the version probe of the
    // host has no project segment; the stand answers it, so it is filtered).
    expect(exo.requests.slice(before).filter((r) => r.path.includes("/projects/"))).toEqual([]);
    expect(records()[EXO_KEY].host).toBeUndefined();
    expect(spy.countDomain("github.com")).toBe(0);
  });

  it(`C3 ${R} deleting the entry the refusal names lets the next pull start the repo over on its host`, async () => {
    await mountAndPull();
    rewrite((repos) => {
      delete repos[EXO_KEY].host;
    });
    expect(await runExosyncSync("pull", { vault }, deps)).not.toBe(0);
    rewrite((repos) => {
      delete repos[EXO_KEY];
    });
    out.length = 0;
    expect(await runExosyncSync("pull", { vault }, deps)).toBe(0);
    expect(records()[EXO_KEY].host).toBe(HOST);
  });

  it(`C4 ${R} the run summary does not count the pins of a refused record of another host`, async () => {
    await mountAndPull();
    rewrite((repos) => {
      delete repos[EXO_KEY].host;
      (repos[EXO_KEY] as { pinnedPaths?: string[] }).pinnedPaths = ["exo/a.md"];
    });
    out.length = 0;
    expect(await runExosyncSync("pull", { vault }, deps)).not.toBe(0);
    const summary = out.find((l) => l.startsWith("Summary:"));
    expect(summary).toBeDefined();
    expect(summary).not.toContain("pinned");
  });
});
