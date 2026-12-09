/**
 * The GitLab token never reaches the output of the CLI (req
 * 90220a12-6e9a-43d6-b391-ee53edbc63b2, RFC abf58840 §Ч5 «Маскировка», AC5).
 *
 * Every axis runs the production commands over the PRODUCTION transport with
 * the process-level HTTP spy: the GitLab host is the `FakeGitLabRepo` stand,
 * and where an axis needs a server error that ECHOES the credential, a route
 * in front of the stand answers it. The verdict reads stdout, stderr and every
 * file the run wrote outside the AssetSpace folders (run log, quarantine
 * store, watermarks). Mutants: gitlab-token-masking.spec.json.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import { HttpSpy } from "../../../../core/tests/unit/services/sync/httpSpy";
import { mdAsset } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { runBootstrap } from "../../../src/commands/bootstrap";
import { runAssetSpaceAdd } from "../../../src/commands/assetspace-add";
import { runExosyncSync } from "../../../src/commands/exosync-sync";
import { runExosyncParity } from "../../../src/commands/exosync-parity";

const R = "@req:90220a12-6e9a-43d6-b391-ee53edbc63b2";
const HOST = "gitlab.stand.test";
/** The configured token: no family shape (its body is short) — only value masking hides it. */
const TOKEN = "glpat-stand-token";
/** Another GitLab token in a server answer — family shape, 24 characters. */
const FOREIGN = `glptt-${"Zq9_".repeat(6)}`;
const AS_CLASS = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";
const EXO_URL = `https://${HOST}/group/exoas-exo`;
const REG_URL = `https://${HOST}/group/exoas-registry`;

function descriptor(uid: string, source: string): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Instance_class:\n  - "[[${AS_CLASS}]]"\nexo__AssetSpace_source: ${source}\nexo__AssetSpace_platform: "${GITLAB}"\n---\n\nDescriptor\n`;
}

type Route = (input: unknown, init?: unknown) => Promise<Response>;

/**
 * Two projects on one host. While `leak.re` is set, the requests whose path it
 * matches get a server error that echoes the credentials.
 */
function gitlabHost(leak: { re?: RegExp } = {}): { exo: FakeGitLabRepo; route: Route } {
  const exo = new FakeGitLabRepo(
    { "exo/a.md": mdAsset("u-a", "alpha"), "exo/b.md": mdAsset("u-b", "beta") },
    { host: HOST, projectId: 101, projectPath: "group/exoas-exo" },
  );
  const reg = new FakeGitLabRepo(
    { "registry/exo.md": descriptor("d-exo", EXO_URL), "registry/registry.md": descriptor("d-reg", REG_URL) },
    { host: HOST, projectId: 102, projectPath: "group/exoas-registry" },
  );
  const route: Route = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url: string }).url;
    const p = new URL(url).pathname;
    if (leak.re?.test(p) === true) {
      return new Response(JSON.stringify({ message: `500 Internal Error — token ${TOKEN}, another ${FOREIGN}` }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    const seg = /\/api\/v4\/projects\/([^/?]+)/.exec(p)?.[1];
    const stand = seg === "102" || (seg !== undefined && decodeURIComponent(seg) === "group/exoas-registry") ? reg : exo;
    return stand.fetch(input as string, init as Parameters<FakeGitLabRepo["fetch"]>[1]);
  };
  return { exo, route };
}

function sinks(): { text: () => string; deps: { out: (l: string) => void; err: (l: string) => void; stdout: (t: string) => void; stderr: (t: string) => void } } {
  const all: string[] = [];
  return {
    text: () => all.join("\n"),
    deps: { out: (l) => all.push(l), err: (l) => all.push(l), stdout: (t) => all.push(t), stderr: (t) => all.push(t) },
  };
}

/** Every file the runs wrote outside the AssetSpace folders (logs, stores, watermarks), concatenated. */
function stateText(vault: string): string {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (path.relative(vault, full) === "assetspaces") continue;
      if (statSync(full).isDirectory()) walk(full);
      else parts.push(`${path.relative(vault, full)}\n${readFileSync(full, "utf8")}`);
    }
  };
  walk(vault);
  return parts.join("\n");
}

const NO_TOKEN = (text: string): void => {
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(FOREIGN);
};

describe("GitLab token masking in the CLI output (req 90220a12)", () => {
  let spy: HttpSpy;
  let vault: string;
  const env = { GITLAB_TOKEN: TOKEN } as NodeJS.ProcessEnv;

  beforeEach(() => {
    vault = mkdtempSync(path.join(tmpdir(), "gitlab-mask-"));
  });
  afterEach(() => {
    spy?.uninstall();
    rmSync(vault, { recursive: true, force: true });
  });

  async function mounted(leak: { re?: RegExp } = {}): Promise<FakeGitLabRepo> {
    const { exo, route } = gitlabHost(leak);
    spy = new HttpSpy().route(HOST, route as never).install();
    const s = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...s.deps })).toBe(0);
    expect(await runExosyncSync("pull", { vault }, { env, ...s.deps })).toBe(0);
    return exo;
  }

  it(`T1 ${R} a server refusal of the write that echoes the token and a family token: neither reaches stdout, stderr, --json or the run's files`, async () => {
    const exo = await mounted();
    exo.preReceiveError = `GitLab: push rule rejected — token ${TOKEN}, another ${FOREIGN}`;
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", "edit"));
    for (const json of [false, true]) {
      const s = sinks();
      expect(await runExosyncSync("push", { vault, json }, { env, ...s.deps })).not.toBe(0);
      expect(s.text()).toContain("push rule rejected");
      expect(s.text()).toContain("***REDACTED***");
      NO_TOKEN(s.text());
    }
    NO_TOKEN(stateText(vault));
  });

  it(`T2 ${R} exosync pull and exosync-parity: a read error that echoes the token is masked`, async () => {
    const leak: { re?: RegExp } = {};
    await mounted(leak);
    leak.re = /\/repository\/(tree|branches)/;
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", "edit"));
    const pull = sinks();
    await runExosyncSync("pull", { vault, json: true }, { env, ...pull.deps });
    const parity = sinks();
    await runExosyncParity({ vault, json: true }, { env, ...parity.deps });
    for (const text of [pull.text(), parity.text(), stateText(vault)]) NO_TOKEN(text);
    expect(pull.text() + parity.text()).toContain("***REDACTED***");
  });

  it(`T3 ${R} bootstrap and assetspace add: an archive error that echoes the token is masked`, async () => {
    const { route } = gitlabHost({ re: /\/repository\/archive/ });
    spy = new HttpSpy().route(HOST, route as never).install();
    const boot = sinks();
    expect(await runBootstrap({ vault, exo: EXO_URL, platform: "gitlab", json: true }, { env, ...boot.deps }).catch((e: unknown) => {
      boot.deps.err(String(e));
      return 1;
    })).not.toBe(0);
    const add = sinks();
    await runAssetSpaceAdd({ vault, url: REG_URL, platform: "gitlab" }, { env, ...add.deps }).catch((e: unknown) => {
      add.deps.err(String(e instanceof Error ? e.message : e));
    });
    for (const text of [boot.text(), add.text(), stateText(vault)]) NO_TOKEN(text);
    expect(boot.text()).toContain("***REDACTED***");
  });

  it(`T4 ${R} a file carrying a GitLab token is skipped from the push (gitlab-token) — the rest of the change goes, nothing echoes the token`, async () => {
    const exo = await mounted();
    const secretLine = `token: ${FOREIGN}`;
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/a.md"), mdAsset("u-a", secretLine));
    writeFileSync(path.join(vault, "assetspaces/group/exoas-exo/exo/b.md"), mdAsset("u-b", "beta edited"));
    const s = sinks();
    await runExosyncSync("push", { vault }, { env, ...s.deps });
    expect(exo.headText("exo/b.md")).toBe(mdAsset("u-b", "beta edited"));
    expect(exo.headText("exo/a.md")).toBe(mdAsset("u-a", "alpha"));
    expect(s.text()).toContain("secret-scan (R5)");
    expect(s.text()).toContain("gitlab-token");
    NO_TOKEN(s.text());
    NO_TOKEN(stateText(vault));
  });
});
