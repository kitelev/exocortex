/**
 * req bd51bdfc п. 9 as amended by RFC abf58840 Ф5 (AC10 in its Ф5 form) and
 * req de7e45bc п. 1 — the plugin binds the sync set to ONE host while it is
 * COLLECTED, before the engine is built (which is where the stored secret is
 * read): a set the core classifier refuses, a malformed device pin and a set on
 * a host the device does not expect are refused there, so no request is made
 * and no secret leaves the device. A GitLab set with the device pin naming its
 * host is no longer refused — it binds to GitLab.
 */
import { collectSyncRepoSpecs } from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { SyncCommands } from "../../../src/infrastructure/adapters/SyncCommands";
import type { App } from "obsidian";
import { InMemoryAdapter, assetSpaceFm, makeApp } from "./syncTestHelpers";

const R = "@req:bd51bdfc-273a-4ab2-824f-3fb8cbe9bd3f";
const R5 = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";

function appWith(fms: Array<Record<string, unknown>>, pin: string | null = null): App {
  const adapter = new InMemoryAdapter();
  adapter.mkdirAll("assetspaces/o/r");
  adapter.mkdirAll("assetspaces/g/r");
  if (pin !== null) {
    adapter.mkdirAll(".exocortex");
    adapter.seedFile(".exocortex/exosync-host", pin);
  }
  return makeApp({
    adapter,
    mdFiles: fms.map((_, i) => ({ path: `as${i}.md` })),
    frontmatters: new Map(fms.map((fm, i) => [`as${i}.md`, fm])),
  }) as unknown as App;
}

const gitlabFm = (): Record<string, unknown> => ({
  ...assetSpaceFm("uid-gl", "https://gl.corp/g/r"),
  exo__AssetSpace_platform: GITLAB,
});

describe("collectSyncRepoSpecs — the set binds to one host before the secret (req bd51bdfc п. 9, Ф5)", () => {
  it(`K1 ${R} a GitLab descriptor without the device pin is refused — the device expects github.com`, async () => {
    await expect(collectSyncRepoSpecs(appWith([gitlabFm()]))).rejects.toThrow(
      "ExoSync refused before the first request: the declared sync units point at gl.corp, but this device expects github.com (default — no .exocortex/exosync-host) — no request is made and no token is sent",
    );
  });

  it(`K2 ${R} a non-GitHub host without the platform property rejects too (classifier refusal)`, async () => {
    await expect(
      collectSyncRepoSpecs(appWith([assetSpaceFm("uid-x", "https://gl.corp/g/r")], "gl.corp\n")),
    ).rejects.toThrow("is not github.com and the declaration carries no exo__AssetSpace_platform");
  });

  it(`K3 ${R} a GitHub-only vault collects exactly as before and binds to github.com`, async () => {
    const result = await collectSyncRepoSpecs(appWith([assetSpaceFm("uid-1", "https://github.com/o/r")]));
    expect(result.specs.map((s) => s.repoKey)).toEqual(["o/r#main"]);
    expect(result.binding).toEqual({ host: "github.com", platform: "github", expectedHostSource: "default" });
  });

  it(`K4 ${R} the Sync command refuses a GitLab set without the pin before the engine (and its secret) is built`, async () => {
    let engineBuilds = 0;
    const notices: string[] = [];
    const commands = new SyncCommands({
      collectSpecs: () => collectSyncRepoSpecs(appWith([gitlabFm()])),
      buildEngine: (() => {
        engineBuilds += 1;
        throw new Error("engine must not be built");
      }) as never,
      isSwitchInProgress: () => false,
      notify: (m) => notices.push(m),
      log: () => undefined,
    });
    await commands.invokeSync();
    expect(engineBuilds).toBe(0);
    expect(notices.join("\n")).toContain("ExoSync refused before the first request");
  });

  it(`K5 ${R5} a GitLab descriptor with the pin on its host binds to GitLab — no refusal`, async () => {
    const result = await collectSyncRepoSpecs(appWith([gitlabFm()], "gl.corp\n"));
    expect(result.specs.map((s) => s.repoKey)).toEqual(["g/r#main"]);
    expect(result.binding).toEqual({ host: "gl.corp", platform: "gitlab", expectedHostSource: "device" });
  });

  it(`K6 ${R5} a pin naming another host or a malformed pin is refused while collecting`, async () => {
    await expect(collectSyncRepoSpecs(appWith([gitlabFm()], "gl.other\n"))).rejects.toThrow(
      "this device expects gl.other (.exocortex/exosync-host)",
    );
    await expect(collectSyncRepoSpecs(appWith([gitlabFm()], "https://gl.corp/\n"))).rejects.toThrow(
      "invalid expected-host file .exocortex/exosync-host",
    );
  });

  it(`K7 ${R5} a GitHub set on a device pinned to a GitLab host is refused (the CLI rule)`, async () => {
    await expect(
      collectSyncRepoSpecs(appWith([assetSpaceFm("uid-1", "https://github.com/o/r")], "gl.corp\n")),
    ).rejects.toThrow("the declared sync units point at github.com, but this device expects gl.corp");
  });

  it(`K8 ${R5} the Sync command passes the GitLab binding to the engine builder`, async () => {
    const bindings: unknown[] = [];
    const commands = new SyncCommands({
      collectSpecs: () => collectSyncRepoSpecs(appWith([gitlabFm()], "gl.corp\n")),
      buildEngine: (async (_m: unknown, binding: unknown) => {
        bindings.push(binding);
        return { engine: {} as never, pat: null, quarantineConfigured: true };
      }) as never,
      isSwitchInProgress: () => false,
      notify: () => undefined,
      log: () => undefined,
    });
    await commands.invokeSync();
    expect(bindings).toEqual([{ host: "gl.corp", platform: "gitlab", expectedHostSource: "device" }]);
  });
});
