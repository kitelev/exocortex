/**
 * @jest-environment node
 *
 * Reason: the GitLab provider decompresses archives via Web Streams and the
 * stand answers real `Response` bodies — jest-environment-jsdom lacks both.
 *
 * req de7e45bc (RFC abf58840 Ф5) — the plugin's sync commands on a vault bound
 * to a GitLab host, through the REAL composition: `collectSyncRepoSpecs` (host
 * binding over `vault.adapter`) → `buildSyncEngine` / `buildParityCheck` /
 * `buildQuarantineResolver` (the bound platform's secret, the GitLab
 * `requestUrl` transport, the core GitLab provider) → `FakeGitLabRepo`. The
 * only fake is `requestUrl` itself, routed to the stand by host; every call is
 * logged so the axes assert «0 requests to *.github.com» and «the GitHub PAT
 * never rides a request» on the log.
 */

jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
}));

import { requestUrl } from "obsidian";
import type { App } from "obsidian";
import { CONFLICT_CACHE_STORE_FILENAME } from "@kitelev/exocortex-core";
import { sha1Hex } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import {
  buildQuarantineResolver,
  buildSyncEngine,
  collectSyncRepoSpecs,
} from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { buildParityCheck } from "../../../src/infrastructure/adapters/ExoSyncParityFactory";
import { SyncCommands } from "../../../src/infrastructure/adapters/SyncCommands";
import { QuarantineResolverCommands } from "../../../src/infrastructure/adapters/QuarantineResolverCommands";
import { PluginLocalDataStore } from "../../../src/infrastructure/adapters/PluginLocalDataStore";
import { RegisterForSyncCommand } from "../../../src/infrastructure/adapters/RegisterForSyncCommand";
import { InMemoryAdapter, assetSpaceFm, makeApp } from "./syncTestHelpers";
import { fakeGitLabRequestUrl, isGitHubHost, type RecordedRequest } from "./gitLabRequestUrlStand";

const requestUrlMock = requestUrl as unknown as jest.Mock;
const R = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";
const HOST = "gitlab.stand.test";
const MOUNT = "assetspaces/group/repo";
const SOURCE = `https://${HOST}/group/repo`;
const GITLAB_PLATFORM = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";
const GITLAB_TOKEN = "glpat-stand-token";
const GITHUB_PAT = `ghp_${"P".repeat(36)}`;

const asset = (uid: string, label: string): string =>
  `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\n---\n\nbody\n`;

interface Harness {
  stand: FakeGitLabRepo;
  adapter: InMemoryAdapter;
  app: App;
  log: RecordedRequest[];
  localDataStore: PluginLocalDataStore;
}

async function makeHarness(opts: {
  files: Record<string, string>;
  secrets?: Record<string, string>;
  pin?: string | null;
  /** The stand's token and the stored gitlab-pat (default {@link GITLAB_TOKEN}). */
  token?: string;
}): Promise<Harness> {
  const token = opts.token ?? GITLAB_TOKEN;
  const stand = new FakeGitLabRepo(opts.files, { host: HOST, token });
  const log: RecordedRequest[] = [];
  requestUrlMock.mockImplementation(fakeGitLabRequestUrl([stand], log));

  const adapter = new InMemoryAdapter();
  adapter.mkdirAll(".obsidian/plugins/exocortex");
  adapter.seedFile(
    ".obsidian/plugins/exocortex/data.local.json",
    JSON.stringify(opts.secrets ?? { pat: GITHUB_PAT, "gitlab-pat": token }),
  );
  const pin = opts.pin === undefined ? `${HOST}\n` : opts.pin;
  if (pin !== null) {
    adapter.mkdirAll(".exocortex");
    adapter.seedFile(".exocortex/exosync-host", pin);
  }
  adapter.mkdirAll(MOUNT);
  for (const [path, content] of Object.entries(opts.files)) {
    adapter.seedFile(`${MOUNT}/${path}`, content);
  }
  const app = makeApp({
    adapter,
    mdFiles: [{ path: "as1.md" }],
    frontmatters: new Map([
      ["as1.md", { ...assetSpaceFm("as-uid-gl", SOURCE), exo__AssetSpace_platform: GITLAB_PLATFORM }],
    ]),
  }) as unknown as App;
  const localDataStore = new PluginLocalDataStore({ app });
  await localDataStore.init();
  return { stand, adapter, app, log, localDataStore };
}

async function sync(h: Harness): ReturnType<Awaited<ReturnType<typeof buildSyncEngine>>["engine"]["syncAll"]> {
  const collection = await collectSyncRepoSpecs(h.app);
  const { engine, pat } = await buildSyncEngine({
    app: h.app,
    localDataStore: h.localDataStore,
    asUidByRepoKey: collection.asUidByRepoKey,
    binding: collection.binding,
    sha1: sha1Hex,
  });
  expect(pat).toBe(GITLAB_TOKEN);
  return engine.syncAll(collection.specs);
}

function expectGitLabOnly(log: readonly RecordedRequest[]): void {
  expect(log.length).toBeGreaterThan(0);
  expect(log.filter((r) => isGitHubHost(r.url))).toEqual([]);
  for (const r of log) {
    expect(new URL(r.url).host).toBe(HOST);
    expect(JSON.stringify(r)).not.toContain(GITHUB_PAT);
    expect(r.headers.Authorization).toBe(`Bearer ${GITLAB_TOKEN}`);
  }
}

beforeEach(() => {
  requestUrlMock.mockReset();
});

describe("plugin ExoSync on a GitLab-bound vault (req de7e45bc)", () => {
  it(`G1 ${R} the set binds to GitLab; a local edit is pushed and a remote edit pulled — only the GitLab host is reached`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one"), "b.md": asset("u2", "two") } });
    const collection = await collectSyncRepoSpecs(h.app);
    expect(collection.binding).toEqual({ host: HOST, platform: "gitlab", expectedHostSource: "device" });
    expect(collection.specs.map((s) => s.repoKey)).toEqual(["group/repo#main"]);

    const first = await sync(h);
    expect(first[0].status).toBe("synced");

    h.adapter.seedFile(`${MOUNT}/a.md`, asset("u1", "one-local"));
    const pushed = await sync(h);
    expect(pushed[0].status).toBe("synced");
    expect(pushed[0].pushedCount).toBe(1);
    expect(h.stand.headText("a.md")).toContain("one-local");

    h.stand.commitDirect({ "b.md": asset("u2", "two-remote") }, "device B");
    const pulled = await sync(h);
    expect(pulled[0].status).toBe("synced");
    expect(pulled[0].pulledCount).toBe(1);
    expect(await h.adapter.read(`${MOUNT}/b.md`)).toContain("two-remote");

    expectGitLabOnly(h.log);
    expect(h.log.some((r) => r.method === "POST" && r.url.endsWith("/repository/commits"))).toBe(true);
  });

  it(`G2 ${R} the GitHub PAT is not used for GitLab: no gitlab-pat ⇒ the Sync command asks for a GitLab token and sends nothing`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") }, secrets: { pat: GITHUB_PAT } });
    const notices: string[] = [];
    const commands = new SyncCommands({
      collectSpecs: () => collectSyncRepoSpecs(h.app),
      buildEngine: (asUidByRepoKey, binding) =>
        buildSyncEngine({ app: h.app, localDataStore: h.localDataStore, asUidByRepoKey, binding, sha1: sha1Hex }),
      isSwitchInProgress: () => false,
      notify: (m) => notices.push(m),
      log: () => undefined,
    });
    await commands.invokeSync();
    expect(notices.join("\n")).toContain(
      `ExoSync needs a GitLab token for ${HOST} — configure it in Settings → Exocortex`,
    );
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it(`G3 ${R} Check sync status reads the GitLab project through the provider on its host`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") } });
    await sync(h);
    h.log.length = 0;
    const collection = await collectSyncRepoSpecs(h.app);
    const parity = buildParityCheck({ app: h.app, log: () => undefined, sha1: sha1Hex, nowIso: () => "2026-12-10T00:00:00Z" });
    const summary = await parity.runStandalone(collection.specs, collection.binding);
    expect(summary).toBe("ExoSync parity: M1=0, M2=∅ (1 repo(s) checked)");
    expectGitLabOnly(h.log);
  });

  it(`G4 ${R} the conflict resolver reads the GitLab project live through the provider on its host`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") } });
    await sync(h);
    h.adapter.seedFile(`${MOUNT}/a.md`, asset("u1", "local-version"));
    h.stand.commitDirect({ "a.md": asset("u1", "remote-version") }, "device B");
    const quarantined = await sync(h);
    expect(quarantined[0].quarantinedCount).toBe(1);
    // Drop the offline cache: the resolver must read the remote version live.
    for (const k of [...h.adapter.files.keys()]) {
      if (k.endsWith(CONFLICT_CACHE_STORE_FILENAME)) h.adapter.files.delete(k);
    }
    h.log.length = 0;
    const collection = await collectSyncRepoSpecs(h.app);
    const { resolver, pat } = await buildQuarantineResolver({
      app: h.app,
      binding: collection.binding,
      sha1: sha1Hex,
    });
    expect(pat).toBe(GITLAB_TOKEN);
    await resolver.resolve(collection.specs[0], "a.md", { take: "remote" });
    expect(await h.adapter.read(`${MOUNT}/a.md`)).toContain("remote-version");
    expectGitLabOnly(h.log);
  });

  it(`G5 ${R} a GitLab set without the device pin is refused while collecting — no secret read, no request`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") }, pin: null });
    await expect(collectSyncRepoSpecs(h.app)).rejects.toThrow(
      `the declared sync units point at ${HOST}, but this device expects github.com`,
    );
    expect(requestUrlMock).not.toHaveBeenCalled();
  });
  it(`G6 ${R} Sync through the command runs the post-sync parity round on the GitLab host too`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") } });
    const notices: string[] = [];
    const commands = new SyncCommands({
      collectSpecs: () => collectSyncRepoSpecs(h.app),
      buildEngine: (asUidByRepoKey, binding) =>
        buildSyncEngine({ app: h.app, localDataStore: h.localDataStore, asUidByRepoKey, binding, sha1: sha1Hex }),
      isSwitchInProgress: () => false,
      notify: (m) => notices.push(m),
      log: () => undefined,
      parity: buildParityCheck({ app: h.app, log: () => undefined, sha1: sha1Hex, nowIso: () => "2026-12-10T00:00:00Z" }),
    });
    await commands.invokeSync();
    expect(notices).toContain("ExoSync parity: M1=0, M2=∅ (1 repo(s) checked)");
    expectGitLabOnly(h.log);
  });

  it(`G7 ${R} «Check sync status» through the command reads the GitLab host`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") } });
    await sync(h);
    h.log.length = 0;
    const notices: string[] = [];
    const commands = new SyncCommands({
      collectSpecs: () => collectSyncRepoSpecs(h.app),
      buildEngine: (() => {
        throw new Error("not used");
      }) as never,
      isSwitchInProgress: () => false,
      notify: (m) => notices.push(m),
      log: () => undefined,
      parity: buildParityCheck({ app: h.app, log: () => undefined, sha1: sha1Hex, nowIso: () => "2026-12-10T00:00:00Z" }),
    });
    await commands.invokeParityReport();
    expect(notices).toContain("ExoSync parity: M1=0, M2=∅ (1 repo(s) checked)");
    expectGitLabOnly(h.log);
  });

  it(`G8 ${R} the resolver command asks for the GitLab token, not the GitHub PAT, and sends nothing`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") }, secrets: { pat: GITHUB_PAT } });
    const notices: string[] = [];
    const commands = new QuarantineResolverCommands({
      collectSpecs: () => collectSyncRepoSpecs(h.app),
      buildResolver: (binding) => buildQuarantineResolver({ app: h.app, binding, sha1: sha1Hex }),
      isSwitchInProgress: () => false,
      isSyncBusy: () => false,
      notify: (m) => notices.push(m),
      log: () => undefined,
      openResolver: () => undefined,
    });
    await commands.invokeResolve();
    expect(notices).toContain(`ExoSync needs a GitLab token for ${HOST} — configure it in Settings → Exocortex`);
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it(`G9 ${R} «Register for sync» on a GitLab-bound vault is refused — no request, no probe, no descriptor written`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") } });
    h.adapter.mkdirAll("assetspaces/someone/pack");
    h.adapter.seedFile("assetspaces/someone/pack/x.md", asset("u9", "nine"));
    // Control: the folder is a mounted-but-undeclared pack of this set.
    expect((await collectSyncRepoSpecs(h.app)).mountedNotDeclared).toContain("assetspaces/someone/pack");
    const notices: string[] = [];
    const probe = jest.fn(async () => true);
    const write = jest.fn(async () => undefined);
    await new RegisterForSyncCommand({
      // The production wiring (ExocortexPlugin): the collected set as is.
      collectMountedPacks: () => collectSyncRepoSpecs(h.app),
      probeOwnership: probe,
      newUid: () => "11111111-2222-4333-8444-555555555555",
      now: () => "2026-12-10T00:00:00+05:00",
      codec: { parse: () => ({}), stringify: () => "" },
      writeDescriptor: write,
      notify: (m) => notices.push(m),
    }).invoke();
    expect(notices).toEqual([
      `Register for sync: this vault syncs with ${HOST}, and the plugin registers only github.com packs — connect a GitLab pack with the CLI (assetspace-add --platform gitlab)`,
    ]);
    expect(probe).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it(`G10 ${R} «Check sync status» without a GitLab token names the token and sends nothing`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") }, secrets: { pat: GITHUB_PAT } });
    const notices: string[] = [];
    const commands = new SyncCommands({
      collectSpecs: () => collectSyncRepoSpecs(h.app),
      buildEngine: (() => {
        throw new Error("not used");
      }) as never,
      isSwitchInProgress: () => false,
      notify: (m) => notices.push(m),
      log: () => undefined,
      parity: buildParityCheck({ app: h.app, log: () => undefined, sha1: sha1Hex, nowIso: () => "2026-12-10T00:00:00Z" }),
    });
    await commands.invokeParityReport();
    expect(notices).toContain(`ExoSync needs a GitLab token for ${HOST} — configure it in Settings → Exocortex`);
    expect(notices.join("\n")).not.toMatch(/VACUOUS/);
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it(`G11 ${R} the built engine and resolver mask the stored GitLab token VALUE — a self-managed token without a known prefix`, async () => {
    const value = "selfmanaged-token-value-0042";
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") }, token: value });
    const collection = await collectSyncRepoSpecs(h.app);
    const built = await buildSyncEngine({
      app: h.app,
      localDataStore: h.localDataStore,
      asUidByRepoKey: collection.asUidByRepoKey,
      binding: collection.binding,
      sha1: sha1Hex,
    });
    expect(built.redact(`boom ${value} end`)).not.toContain(value);
    const resolver = await buildQuarantineResolver({ app: h.app, binding: collection.binding, sha1: sha1Hex });
    expect(resolver.redact(`boom ${value} end`)).not.toContain(value);
    // The run itself works with such a token.
    const results = await built.engine.syncAll(collection.specs);
    expect(results[0].status).toBe("synced");
  });
});
