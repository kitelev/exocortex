/**
 * req bd51bdfc (RFC abf58840 Ф2, AC10) — until the plugin delivery the plugin
 * syncs with GitHub only, and its transport builds no per-host base URL. A
 * vault declaring a non-GitHub source (or a set the core classifier refuses)
 * must be refused while the set is COLLECTED — before the engine is built,
 * which is where the stored secret is read — so no request is made and no
 * secret leaves the device.
 */
import { collectSyncRepoSpecs } from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { SyncCommands } from "../../../src/infrastructure/adapters/SyncCommands";
import type { App } from "obsidian";
import { InMemoryAdapter, assetSpaceFm, makeApp } from "./syncTestHelpers";

const R = "@req:bd51bdfc-273a-4ab2-824f-3fb8cbe9bd3f";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";

function appWith(fms: Array<Record<string, unknown>>): App {
  const adapter = new InMemoryAdapter();
  adapter.mkdirAll("assetspaces/o/r");
  adapter.mkdirAll("assetspaces/g/r");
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

describe("collectSyncRepoSpecs — non-GitHub refused (req bd51bdfc, AC10)", () => {
  it(`K1 ${R} a GitLab descriptor (platform set) rejects the collection`, async () => {
    await expect(collectSyncRepoSpecs(appWith([gitlabFm()]))).rejects.toThrow(
      "this plugin version syncs with GitHub only",
    );
  });

  it(`K2 ${R} a non-GitHub host without the platform property rejects too (classifier refusal)`, async () => {
    await expect(
      collectSyncRepoSpecs(appWith([assetSpaceFm("uid-x", "https://gl.corp/g/r")])),
    ).rejects.toThrow("is not github.com and the declaration carries no exo__AssetSpace_platform");
  });

  it(`K3 ${R} a GitHub-only vault collects exactly as before`, async () => {
    const result = await collectSyncRepoSpecs(appWith([assetSpaceFm("uid-1", "https://github.com/o/r")]));
    expect(result.specs.map((s) => s.repoKey)).toEqual(["o/r#main"]);
  });

  it(`K4 ${R} the Sync command refuses before the engine (and its secret) is built`, async () => {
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
});
