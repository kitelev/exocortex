/**
 * @jest-environment node
 *
 * Reason: WebCrypto SHA-1 (`crypto.subtle`) and real `Response` bodies of the
 * stand — jest-environment-jsdom lacks both.
 *
 * req de7e45bc п. 8 (RFC abf58840 Ф6) — mounting a knowledge pack from GitLab
 * in the plugin, through the REAL composition: `BootstrapAssetSpaceCommands`
 * («Add a knowledge pack», «Set up the engine») → `buildGitLabAssetSpaceMounter`
 * (device pin over `vault.adapter`, the stored `gitlab-pat`, the `requestUrl`
 * GitLab transport under the engine's rate-limit backoff, the core GitLab
 * provider's `revisionFiles`) → `RestAssetSpaceMount.mountRevision` →
 * `vault.adapter`. The only fake is `requestUrl`, routed to `FakeGitLabRepo` by
 * host; every call is logged, so the axes assert «no request before the
 * checks», «0 requests to *.github.com» and «no archive» on the log itself.
 */

// The production builders under test load modules that define modal classes
// — never constructed here, but they must be extendable.
jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
  Modal: class {},
  Notice: class {},
  Platform: { isMobile: false },
}));

import { requestUrl } from "obsidian";
import type { App } from "obsidian";
import { MOUNT_BASE_STORE_FILENAME } from "@kitelev/exocortex-core";
import { sha1Hex } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { FakeGitLabRepo, type StandResponse } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import {
  BootstrapAssetSpaceCommands,
  type BootstrapResultInfo,
  type PackPlatform,
} from "../../../src/infrastructure/adapters/BootstrapAssetSpaceCommands";
import {
  buildGitLabAssetSpaceMounter,
  buildGitLabRestMount,
} from "../../../src/infrastructure/adapters/GitLabMountFactory";
import {
  GitLabAssetSpaceMounter,
  checkGitHubMountHost,
  pinnedGitLabHost,
} from "../../../src/infrastructure/adapters/GitLabAssetSpaceMount";
import { GITLAB_PAT_SECRET_KEY } from "../../../src/infrastructure/adapters/SyncHostBinding";
import { buildSyncEngine, collectSyncRepoSpecs } from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { PluginLocalDataStore } from "../../../src/infrastructure/adapters/PluginLocalDataStore";
import { InMemoryAdapter, assetSpaceFm, makeApp } from "./syncTestHelpers";
import { fakeGitLabRequestUrl, isGitHubHost, type RecordedRequest } from "./gitLabRequestUrlStand";

const requestUrlMock = requestUrl as unknown as jest.Mock;
const R = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";
const HOST = "gitlab.stand.test";
const URL_ = `https://${HOST}/group/repo`;
const MOUNT = "assetspaces/group/repo";
const PIN_PATH = ".exocortex/exosync-host";
const GITLAB_TOKEN = "glpat-stand-token";
const GITHUB_PAT = `ghp_${"P".repeat(36)}`;
const GITLAB_PLATFORM = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";
const BINARY = new Uint8Array([0, 1, 2, 255, 254, 0x0d, 0x0a, 0x00, 0x80]);

const asset = (uid: string, label: string): string =>
  `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\n---\n\nbody\n`;

interface Harness {
  stand: FakeGitLabRepo;
  adapter: InMemoryAdapter;
  app: App;
  log: RecordedRequest[];
  notices: string[];
  confirms: string[];
  results: BootstrapResultInfo[];
  githubMounts: string[];
  /** Every `listFolder` call, in order (bug cd954022: the materialised check stops early). */
  listings: string[];
  /** The arguments of every «Add a knowledge pack» prompt (bug 189b027f). */
  prompts: unknown[][];
  commands: BootstrapAssetSpaceCommands;
}

async function makeHarness(opts: {
  files?: Record<string, string | Uint8Array>;
  pin?: string | null;
  secrets?: Record<string, string>;
  /** Extra vault files (a pack already mounted, an empty pack folder…). */
  seed?: (adapter: InMemoryAdapter) => void;
  answer: { url: string; platform?: PackPlatform };
  projectPath?: string;
  confirm?: boolean;
  /**
   * Desktop wiring: no `restMount`; a git vault whose `.gitmodules` names a flat
   * legacy folder `assetspaces/exo` (the layout before #3538).
   */
  desktop?: boolean;
}): Promise<Harness> {
  const stand = new FakeGitLabRepo(opts.files ?? { "a.md": asset("u1", "one") }, {
    host: HOST,
    token: GITLAB_TOKEN,
    ...(opts.projectPath !== undefined ? { projectPath: opts.projectPath } : {}),
  });
  const log: RecordedRequest[] = [];
  requestUrlMock.mockImplementation(fakeGitLabRequestUrl([stand], log));

  const adapter = new InMemoryAdapter();
  adapter.mkdirAll(".obsidian/plugins/exocortex");
  adapter.seedFile(
    ".obsidian/plugins/exocortex/data.local.json",
    JSON.stringify(opts.secrets ?? { pat: GITHUB_PAT, [GITLAB_PAT_SECRET_KEY]: GITLAB_TOKEN }),
  );
  if (opts.pin !== undefined && opts.pin !== null) {
    adapter.mkdirAll(".exocortex");
    adapter.seedFile(PIN_PATH, opts.pin);
  }
  opts.seed?.(adapter);
  const app = makeApp({ adapter }) as unknown as App;
  const realMount = buildGitLabRestMount(app);
  const notices: string[] = [];
  const confirms: string[] = [];
  const results: BootstrapResultInfo[] = [];
  const githubMounts: string[] = [];
  const listings: string[] = [];
  const prompts: unknown[][] = [];
  const commands = new BootstrapAssetSpaceCommands({
    ...(opts.desktop === true
      ? {
          gitOps: {
            readGitmodulesEntries: async () => [
              { submodulePath: "assetspaces/exo", url: "https://github.com/someone/exo" },
            ],
          } as never,
        }
      : {
          restMount: {
            // The GitHub path is a spy: a GitHub mount must never run on these
            // axes unless the axis expects it.
            mount: async (url: string) => {
              githubMounts.push(url);
              return { sha: "abc1234" };
            },
            listMountedAssetSpaces: () => realMount.listMountedAssetSpaces(),
          },
        }),
    vaultExists: (p) => adapter.exists(p),
    listFolder: (d) => {
      listings.push(d);
      return adapter.list(d);
    },
    isGitVault: async () => false,
    validateUrl: (url) => {
      if (!/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(url)) throw new Error(`Invalid GitHub repo URL: ${url}`);
    },
    deriveFolderName: (url) => url.split("/").pop() ?? "x",
    promptBootstrapUrls: async () => ({
      exoUrl: opts.answer.url,
      ...(opts.answer.platform === "gitlab" ? { platform: "gitlab" as const } : {}),
    }),
    promptAddAssetSpaceUrl: async (...args: unknown[]) => {
      prompts.push(args);
      return opts.answer;
    },
    confirm: async (m: string) => {
      confirms.push(m);
      return opts.confirm ?? true;
    },
    notify: (m) => notices.push(m),
    showResult: (r) => results.push(r),
    getGitLabMount: async () => buildGitLabAssetSpaceMounter({ app }),
    checkGitHubMountHost: () => checkGitHubMountHost(adapter as never),
    pinnedGitLabHost: () => pinnedGitLabHost(adapter as never),
  });
  return { stand, adapter, app, log, notices, confirms, results, githubMounts, listings, prompts, commands };
}

const fileText = (h: Harness, path: string): string | undefined => {
  const v = h.adapter.files.get(path);
  return v === undefined ? undefined : typeof v === "string" ? v : Buffer.from(v).toString("utf-8");
};
const fileBytes = (h: Harness, path: string): Buffer | undefined => {
  const v = h.adapter.files.get(path);
  return v === undefined ? undefined : typeof v === "string" ? Buffer.from(v, "utf-8") : Buffer.from(v);
};
const mountedPaths = (h: Harness): string[] =>
  [...h.adapter.files.keys()].filter((p) => p.startsWith(`${MOUNT}/`)).sort();

/** The GraphQL requests of the log, as «size» (the sizes read) or «text» (the texts read). */
const gqlKinds = (log: readonly RecordedRequest[]): string[] =>
  log
    .filter((r) => r.url.endsWith("/api/graphql"))
    .map((r) => (/nodes \{ path size \}/.test(r.body ?? "") ? "size" : "text"));

/** A filled CR-1 pack: the files one folder below `assetspaces/<group>/<repo>/` (bug cd954022). */
function seedCr1Pack(a: InMemoryAdapter, pack: string, files = 3): void {
  a.mkdirAll(`${pack}/ns`);
  for (let i = 0; i < files; i++) a.seedFile(`${pack}/ns/f${i}.md`, `local ${i}\n`);
}

function expectGitLabOnly(log: readonly RecordedRequest[]): void {
  expect(log.length).toBeGreaterThan(0);
  expect(log.filter((r) => isGitHubHost(r.url))).toEqual([]);
  expect(log.filter((r) => r.url.includes("archive"))).toEqual([]);
  for (const r of log) {
    expect(new URL(r.url).host).toBe(HOST);
    expect(JSON.stringify(r)).not.toContain(GITHUB_PAT);
    expect(r.headers.Authorization).toBe(`Bearer ${GITLAB_TOKEN}`);
  }
}

beforeEach(() => {
  requestUrlMock.mockReset();
});

describe("plugin: mounting a GitLab knowledge pack (req de7e45bc п. 8)", () => {
  it(`P1 ${R} «Add a knowledge pack» with GitLab writes the files under assetspaces/<group>/<repo>, records the first-sync base and pins the host — GitLab only, GraphQL, no archive`, async () => {
    const h = await makeHarness({
      files: { "a.md": asset("u1", "one"), "sub/b.md": asset("u2", "two") },
      answer: { url: URL_, platform: "gitlab" },
    });
    await h.commands.invokeAddAssetSpace();

    expect(mountedPaths(h)).toEqual([`${MOUNT}/a.md`, `${MOUNT}/sub/b.md`]);
    expect(fileText(h, `${MOUNT}/a.md`)).toBe(asset("u1", "one"));
    expect(fileText(h, `${MOUNT}/sub/b.md`)).toBe(asset("u2", "two"));
    const base = JSON.parse(fileText(h, `.obsidian/plugins/exocortex/${MOUNT_BASE_STORE_FILENAME}`)!) as Record<string, unknown>;
    expect(JSON.stringify(base)).toContain("group/repo#main");
    expect(JSON.stringify(base)).toContain(h.stand.headSha()!);
    expect(fileText(h, PIN_PATH)).toBe(`${HOST}\n`);
    expectGitLabOnly(h.log);
    // bug 189b027f — the sizes first (the byte cap is judged before any
    // content), then the texts: one GraphQL request each.
    expect(gqlKinds(h.log)).toEqual(["size", "text"]);
    expect(h.log.filter((r) => /\/repository\/blobs\/[^/]+\/raw$/.test(r.url))).toEqual([]);
    expect(h.notices.some((n) => n.startsWith(`AssetSpace added — ${MOUNT}@${h.stand.headSha()!.slice(0, 7)} ← ${URL_}.`))).toBe(true);
    expect(h.githubMounts).toEqual([]);
  });

  it(`P2 ${R} the first sync after the GitLab mount merges from the mount's SHA (recorded under group/repo#main) — the remote advanced, nothing is quarantined`, async () => {
    const h = await makeHarness({
      files: { "a.md": asset("u1", "one"), "b.md": asset("u2", "two") },
      answer: { url: URL_, platform: "gitlab" },
    });
    await h.commands.invokeAddAssetSpace();
    // Without the recorded base the engine has no 3-way base for an advanced
    // remote and routes the overlap to quarantine (the conservative fallback).
    h.stand.commitDirect({ "b.md": asset("u2", "two-remote") }, "remote edit");
    h.adapter.seedFile(`${MOUNT}/a.md`, asset("u1", "one-local"));
    const app = makeApp({
      adapter: h.adapter,
      mdFiles: [{ path: "as1.md" }],
      frontmatters: new Map([
        ["as1.md", { ...assetSpaceFm("as-uid-gl", URL_), exo__AssetSpace_platform: GITLAB_PLATFORM }],
      ]),
    }) as unknown as App;
    const localDataStore = new PluginLocalDataStore({ app });
    await localDataStore.init();
    const collection = await collectSyncRepoSpecs(app);
    const { engine } = await buildSyncEngine({
      app,
      localDataStore,
      asUidByRepoKey: collection.asUidByRepoKey,
      binding: collection.binding,
      sha1: sha1Hex,
    });
    const [result] = await engine.syncAll(collection.specs);
    expect(result.status).toBe("synced");
    expect(result.quarantinedCount).toBe(0);
    expect(h.stand.headText("a.md")).toBe(asset("u1", "one-local"));
    expect(fileText(h, `${MOUNT}/b.md`)).toBe(asset("u2", "two-remote"));
  });

  it(`P3 ${R} «Set up the engine» with GitLab mounts the engine pack the same way and reports «bootstrapped»`, async () => {
    const h = await makeHarness({
      files: { "exo.md": asset("e1", "exo") },
      projectPath: "group/exoas-exo",
      answer: { url: `https://${HOST}/group/exoas-exo`, platform: "gitlab" },
    });
    await h.commands.invokeBootstrap();
    expect(fileText(h, "assetspaces/group/exoas-exo/exo.md")).toBe(asset("e1", "exo"));
    // bug 189b027f — the result names the pinned host: the panel offers the
    // next pack from it, not the GitHub registry.
    expect(h.results).toEqual([
      { kind: "bootstrapped", folderName: "assetspaces/group/exoas-exo", sha: h.stand.headSha()!.slice(0, 7), host: HOST },
    ]);
    expect(fileText(h, PIN_PATH)).toBe(`${HOST}\n`);
    expectGitLabOnly(h.log);
  });

  it(`P4 ${R} a device pinned to another host refuses the GitLab mount before any request`, async () => {
    const h = await makeHarness({ pin: "gitlab.other.test\n", answer: { url: URL_, platform: "gitlab" } });
    await h.commands.invokeAddAssetSpace();
    expect(h.log).toEqual([]);
    expect(mountedPaths(h)).toEqual([]);
    expect(h.results).toEqual([
      expect.objectContaining({ kind: "failed", operation: "add", cause: "bad-url", detail: expect.stringMatching(/expects gitlab\.other\.test/) }),
    ]);
    expect(fileText(h, PIN_PATH)).toBe("gitlab.other.test\n");
  });

  it(`P5 ${R} no pin while the vault already has a pack — refused before any request, no pin written`, async () => {
    const h = await makeHarness({
      answer: { url: URL_, platform: "gitlab" },
      seed: (a) => a.seedFile("assetspaces/kitelev/exoas-exo/x.md", "x"),
    });
    await h.commands.invokeAddAssetSpace();
    expect(h.log).toEqual([]);
    expect(h.adapter.files.has(PIN_PATH)).toBe(false);
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "bad-url", detail: expect.stringMatching(/one vault syncs with one host/) }));
  });

  it(`P6 ${R} no GitLab token — the notice names the GitLab token and no request is made; the GitHub PAT is not used instead`, async () => {
    const h = await makeHarness({ secrets: { pat: GITHUB_PAT }, answer: { url: URL_, platform: "gitlab" } });
    await h.commands.invokeAddAssetSpace();
    expect(h.log).toEqual([]);
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "auth", detail: expect.stringMatching(/no GitLab token for gitlab\.stand\.test/) }));
    expect(h.notices.join("\n")).toMatch(/GitLab token/);
  });

  it(`P7 ${R} a github.com address with GitLab hosting is refused before any request`, async () => {
    for (const url of ["https://github.com/group/repo", "https://api.github.com/group/repo"]) {
      const h = await makeHarness({ answer: { url, platform: "gitlab" } });
      await h.commands.invokeAddAssetSpace();
      expect(h.log).toEqual([]);
      expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "bad-url" }));
    }
  });

  it(`P16 ${R} a subgroup address with GitLab hosting is refused before any request`, async () => {
    const h = await makeHarness({ answer: { url: `https://${HOST}/a/b/c`, platform: "gitlab" } });
    await h.commands.invokeAddAssetSpace();
    expect(h.log).toEqual([]);
    expect(h.results[0]).toEqual(
      expect.objectContaining({ kind: "failed", cause: "bad-url", detail: expect.stringMatching(/one group, no subgroups/) }),
    );
  });

  it(`P18 ${R} a credential typed into the address is masked in the refusal`, async () => {
    const h = await makeHarness({ answer: { url: `https://oauth2:${GITLAB_TOKEN}@${HOST}/group/repo`, platform: "gitlab" } });
    await h.commands.invokeAddAssetSpace();
    expect(h.log).toEqual([]);
    expect(h.notices.join("\n")).not.toContain(GITLAB_TOKEN);
    expect(JSON.stringify(h.results)).not.toContain(GITLAB_TOKEN);
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "bad-url" }));
  });

  it(`P8 ${R} a GitHub address on a device pinned to a GitLab host is refused before any request; an unpinned device keeps the GitHub path`, async () => {
    const pinned = await makeHarness({ pin: `${HOST}\n`, answer: { url: "https://github.com/me/thing" } });
    await pinned.commands.invokeAddAssetSpace();
    expect(pinned.githubMounts).toEqual([]);
    expect(pinned.log).toEqual([]);
    expect(pinned.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "bad-url", detail: expect.stringMatching(/cannot be mounted into it/) }));

    const unpinned = await makeHarness({ answer: { url: "https://github.com/me/thing" } });
    await unpinned.commands.invokeAddAssetSpace();
    expect(unpinned.githubMounts).toEqual(["https://github.com/me/thing"]);

    const githubPin = await makeHarness({ pin: "github.com\n", answer: { url: "https://github.com/me/thing" } });
    await githubPin.commands.invokeBootstrap();
    expect(githubPin.githubMounts).toEqual(["https://github.com/me/thing"]);
  });

  it(`P17 ${R} «Set up the engine» with a GitHub address on a GitLab-pinned device is refused before any request`, async () => {
    const h = await makeHarness({ pin: `${HOST}\n`, answer: { url: "https://github.com/me/exo" } });
    await h.commands.invokeBootstrap();
    expect(h.githubMounts).toEqual([]);
    expect(h.log).toEqual([]);
    expect(h.results[0]).toEqual(
      expect.objectContaining({ kind: "failed", operation: "bootstrap", cause: "bad-url", detail: expect.stringMatching(/cannot be mounted into it/) }),
    );
  });

  it(`P9 ${R} on a GitLab-pinned device «Set up the engine» re-fetches empty pack folders from that host, never from github.com`, async () => {
    const h = await makeHarness({
      pin: `${HOST}\n`,
      files: { "a.md": asset("u1", "one") },
      answer: { url: "unused" },
      seed: (a) => a.mkdirAll(MOUNT),
    });
    await h.commands.invokeBootstrap();
    expect(h.githubMounts).toEqual([]);
    expect(fileText(h, `${MOUNT}/a.md`)).toBe(asset("u1", "one"));
    expectGitLabOnly(h.log);
    expect(h.results).toEqual([{ kind: "fetched", fetched: 1, total: 1, host: HOST }]);
  });

  it(`P10 ${R} a binary file reaches the vault byte for byte through the REST fallback`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one"), "img.bin": BINARY }, answer: { url: URL_, platform: "gitlab" } });
    await h.commands.invokeAddAssetSpace();
    expect(fileBytes(h, `${MOUNT}/img.bin`)).toEqual(Buffer.from(BINARY));
    expect(h.log.filter((r) => /\/repository\/blobs\/[^/]+\/raw$/.test(r.url))).toHaveLength(1);
    expectGitLabOnly(h.log);
  });

  it(`P11 ${R} a 429 is waited out by the mount's backoff and only the refused request is repeated — the files arrive`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") }, answer: { url: URL_, platform: "gitlab" } });
    let graphqlSeen = 0;
    h.stand.interceptor = (req): StandResponse | undefined => {
      if (req.path !== "/api/graphql") return undefined;
      graphqlSeen++;
      return graphqlSeen === 1
        ? { status: 429, headers: { "content-type": "application/json", "retry-after": "3" }, body: new Uint8Array(Buffer.from('{"message":"Retry later"}')) }
        : undefined;
    };
    const restMount = buildGitLabRestMount(h.app);
    const waits: number[] = [];
    const mounter = new GitLabAssetSpaceMounter({
      adapter: h.adapter as never,
      getToken: async () => GITLAB_TOKEN,
      hasMountedPacks: async () => false,
      mountRevision: (o, r, p, rev) => restMount.mountRevision(o, r, p, rev),
      sha1: sha1Hex,
      backoff: {
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    });
    const plan = await mounter.prepare(URL_);
    await mounter.mount(plan, MOUNT);
    expect(waits).toEqual([3000]);
    // bug 189b027f — the first GraphQL request is the sizes read: the 429
    // lands on it, it is repeated once, then the texts.
    expect(gqlKinds(h.log)).toEqual(["size", "size", "text"]);
    expect(h.log.filter((r) => r.url.includes("/repository/tree"))).toHaveLength(1);
    expect(fileText(h, `${MOUNT}/a.md`)).toBe(asset("u1", "one"));
  });

  it(`P12 ${R} a failure after the checks masks the GitLab token in the notice and writes nothing`, async () => {
    const h = await makeHarness({ answer: { url: URL_, platform: "gitlab" } });
    h.stand.interceptor = (req): StandResponse | undefined =>
      req.path.includes("/repository/tree")
        ? { status: 500, headers: { "content-type": "application/json" }, body: new Uint8Array(Buffer.from(`{"message":"boom ${GITLAB_TOKEN}"}`)) }
        : undefined;
    await h.commands.invokeAddAssetSpace();
    expect(mountedPaths(h)).toEqual([]);
    expect(h.adapter.files.has(PIN_PATH)).toBe(false);
    expect(h.notices.join("\n")).not.toContain(GITLAB_TOKEN);
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", operation: "add" }));
    expect(JSON.stringify(h.results)).not.toContain(GITLAB_TOKEN);
  });

  it(`P13 ${R} mountRevision refuses an unsafe entry path before writing anything — even when the reader let it through`, async () => {
    const h = await makeHarness({ answer: { url: URL_, platform: "gitlab" } });
    const restMount = buildGitLabRestMount(h.app);
    for (const bad of ["../escape.md", "a/../../x.md", "/abs.md", "./a.md", "a\u0000b.md"]) {
      await expect(
        restMount.mountRevision("group", "repo", MOUNT, {
          commitSha: "f".repeat(40),
          files: [
            { relPath: "ok.md", content: new Uint8Array(Buffer.from("ok")) },
            { relPath: bad, content: new Uint8Array(Buffer.from("x")) },
          ],
        }),
      ).rejects.toThrow(/not a safe relative path/);
    }
    expect([...h.adapter.files.keys()].filter((p) => p.startsWith("assetspaces/"))).toEqual([]);
    expect(h.adapter.files.has(`.obsidian/plugins/exocortex/${MOUNT_BASE_STORE_FILENAME}`)).toBe(false);
  });

  it(`P14 ${R} a pin naming another host that appears during the mount fails the mount; the same host is kept as is`, async () => {
    const h = await makeHarness({ answer: { url: URL_, platform: "gitlab" } });
    h.stand.interceptor = (req): StandResponse | undefined => {
      if (req.path === "/api/graphql") h.adapter.seedFile(PIN_PATH, "gitlab.other.test\n");
      return undefined;
    };
    await h.commands.invokeAddAssetSpace();
    expect(h.results[0]).toEqual(
      expect.objectContaining({ kind: "failed", detail: expect.stringMatching(/appeared during the mount and names gitlab\.other\.test/) }),
    );
    expect(fileText(h, PIN_PATH)).toBe("gitlab.other.test\n");
    expect(mountedPaths(h)).toEqual([]);

    const same = await makeHarness({ answer: { url: URL_, platform: "gitlab" } });
    same.stand.interceptor = (req): StandResponse | undefined => {
      if (req.path === "/api/graphql") same.adapter.seedFile(PIN_PATH, `  ${HOST.toUpperCase()}  \n`);
      return undefined;
    };
    await same.commands.invokeAddAssetSpace();
    expect(same.results).toEqual([]);
    expect(fileText(same, PIN_PATH)).toBe(`  ${HOST.toUpperCase()}  \n`);
  });

  it(`P15 ${R} a malformed device pin refuses the mount before any request, as a bad-url refusal`, async () => {
    const h = await makeHarness({ pin: "a b c\n", answer: { url: URL_, platform: "gitlab" } });
    await h.commands.invokeAddAssetSpace();
    expect(h.log).toEqual([]);
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "bad-url" }));
  });

  it(`P21 ${R} a mount that fails while writing has already pinned the host — the retry mounts instead of being refused`, async () => {
    const h = await makeHarness({ answer: { url: URL_, platform: "gitlab" } });
    const restMount = buildGitLabRestMount(h.app);
    let failOnce = true;
    const mounter = new GitLabAssetSpaceMounter({
      adapter: h.adapter as never,
      getToken: async () => GITLAB_TOKEN,
      hasMountedPacks: async () => (await restMount.listMountedAssetSpaces()).length > 0,
      mountRevision: async (o, r, p, rev) => {
        if (failOnce) {
          failOnce = false;
          h.adapter.mkdirAll(p);
          throw new Error("disk full");
        }
        return restMount.mountRevision(o, r, p, rev);
      },
      sha1: sha1Hex,
    });
    await expect(mounter.mount(await mounter.prepare(URL_), MOUNT)).rejects.toThrow(/disk full/);
    expect(fileText(h, PIN_PATH)).toBe(`${HOST}\n`);
    const retry = await mounter.prepare(URL_);
    expect(retry.pinAfter).toBe(false);
    await mounter.mount(retry, MOUNT);
    expect(fileText(h, `${MOUNT}/a.md`)).toBe(asset("u1", "one"));
  });

  it(`P22 ${R} a pin naming another host is refused before the token is read — with no GitLab token stored the cause is still bad-url, not auth`, async () => {
    const h = await makeHarness({ pin: "gitlab.other.test\n", secrets: { pat: GITHUB_PAT }, answer: { url: URL_, platform: "gitlab" } });
    await h.commands.invokeAddAssetSpace();
    expect(h.log).toEqual([]);
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "bad-url" }));

    const getToken = jest.fn(async () => GITLAB_TOKEN);
    const mounter = new GitLabAssetSpaceMounter({
      adapter: h.adapter as never,
      getToken,
      hasMountedPacks: async () => false,
      mountRevision: async () => {
        throw new Error("no write expected");
      },
      sha1: sha1Hex,
    });
    await expect(mounter.prepare(URL_)).rejects.toThrow(/expects gitlab\.other\.test/);
    expect(getToken).not.toHaveBeenCalled();
  });

  it(`P23 ${R} on desktop a GitLab-pinned «Set up the engine» re-fetches the empty pack folder found on disk — a flat .gitmodules folder asks nothing`, async () => {
    const h = await makeHarness({
      desktop: true,
      pin: `${HOST}\n`,
      files: { "a.md": asset("u1", "one") },
      answer: { url: "unused" },
      seed: (a) => {
        a.mkdirAll(MOUNT);
        a.mkdirAll("assetspaces/exo");
      },
    });
    await h.commands.invokeBootstrap();
    expect(h.results).toEqual([{ kind: "fetched", fetched: 1, total: 1, host: HOST }]);
    expect(h.confirms).toEqual([expect.stringContaining(`from ${HOST}: group/repo?`)]);
    expect(fileText(h, `${MOUNT}/a.md`)).toBe(asset("u1", "one"));
    expect(h.log.filter((r) => decodeURIComponent(r.url).includes("assetspaces/exo"))).toEqual([]);
    expectGitLabOnly(h.log);
  });

  it(`P24 ${R} a GitLab-pinned «Set up the engine» never fetches over a pack with content — a pack holding no .md (the materialised check does not count it) stays as it is`, async () => {
    // bug cd954022 — an `.md` at any depth now makes the vault «already set
    // up», so the «never fetch over content» guard is reached only by content
    // the materialised check does not see: files that are not `.md`.
    const h = await makeHarness({
      pin: `${HOST}\n`,
      answer: { url: "unused" },
      seed: (a) => {
        a.mkdirAll(`${MOUNT}/exo`);
        a.seedFile(`${MOUNT}/exo/a.json`, "local edit\n");
        // A pack whose root holds only a non-markdown file is not empty either.
        a.mkdirAll("assetspaces/group/other");
        a.seedFile("assetspaces/group/other/att.bin", "x");
      },
    });
    await h.commands.invokeBootstrap();
    expect(h.log).toEqual([]);
    expect(h.githubMounts).toEqual([]);
    expect(h.confirms).toEqual([]);
    expect(fileText(h, `${MOUNT}/exo/a.json`)).toBe("local edit\n");
  });

  it(`P25 ${R} a pin that cannot be read and appears during the read stops the mount before any file is written`, async () => {
    const h = await makeHarness({ answer: { url: URL_, platform: "gitlab" } });
    h.stand.interceptor = (req): StandResponse | undefined => {
      if (req.path === "/api/graphql") h.adapter.seedFile(PIN_PATH, "a b c\n");
      return undefined;
    };
    await h.commands.invokeAddAssetSpace();
    expect(h.results[0]).toEqual(
      expect.objectContaining({ kind: "failed", detail: expect.stringMatching(/appeared during the mount and cannot be read/) }),
    );
    expect(mountedPaths(h)).toEqual([]);
    expect(fileText(h, PIN_PATH)).toBe("a b c\n");
  });

  it(`P26 ${R} a pin that cannot be read does not break «Set up the engine» — the command still ends in a bad-url refusal before any request`, async () => {
    const h = await makeHarness({ pin: "a b c\n", answer: { url: "https://github.com/kitelev/exoas-exo" } });
    await h.commands.invokeBootstrap();
    expect(h.log).toEqual([]);
    expect(h.githubMounts).toEqual([]);
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", cause: "bad-url" }));
  });

  it(`P27 ${R} a GitLab mount into a folder that already has content is refused before any request — «Set up the engine» and «Add a knowledge pack»`, async () => {
    // «Set up the engine» reaches the mount only on a vault with no `.md`
    // anywhere (bug cd954022 — a pack with `.md` at any depth is «already set
    // up», P32), so its leg seeds a non-markdown file one level down.
    for (const run of ["bootstrap", "add"] as const) {
      const content = run === "bootstrap" ? `${MOUNT}/exo/att.bin` : `${MOUNT}/exo/a.md`;
      const h = await makeHarness({
        pin: `${HOST}\n`,
        answer: { url: URL_, platform: "gitlab" },
        seed: (a) => {
          a.mkdirAll(`${MOUNT}/exo`);
          a.seedFile(content, "local edit\n");
        },
      });
      if (run === "bootstrap") await h.commands.invokeBootstrap();
      else await h.commands.invokeAddAssetSpace();
      expect(h.log).toEqual([]);
      expect(fileText(h, content)).toBe("local edit\n");
      expect(h.results[0]).toEqual(
        expect.objectContaining({ kind: "failed", cause: "bad-url", detail: expect.stringMatching(/already has content/) }),
      );
    }

    // Files at the pack root count as content too; an existing EMPTY folder mounts.
    const rootFiles = await makeHarness({
      pin: `${HOST}\n`,
      answer: { url: URL_, platform: "gitlab" },
      seed: (a) => {
        a.mkdirAll(MOUNT);
        a.seedFile(`${MOUNT}/a.md`, "local edit\n");
      },
    });
    await rootFiles.commands.invokeAddAssetSpace();
    expect(rootFiles.log).toEqual([]);
    expect(fileText(rootFiles, `${MOUNT}/a.md`)).toBe("local edit\n");
    const empty = await makeHarness({ pin: `${HOST}\n`, answer: { url: URL_, platform: "gitlab" }, seed: (a) => a.mkdirAll(MOUNT) });
    await empty.commands.invokeAddAssetSpace();
    expect(empty.results).toEqual([]);
    expect(fileText(empty, `${MOUNT}/a.md`)).toBe(asset("u1", "one"));
  });

  it(`P20 ${R} mountRevision refuses a backslash path (a separator on Windows) before writing anything`, async () => {
    const h = await makeHarness({ answer: { url: URL_, platform: "gitlab" } });
    const restMount = buildGitLabRestMount(h.app);
    await expect(
      restMount.mountRevision("group", "repo", MOUNT, {
        commitSha: "f".repeat(40),
        files: [{ relPath: "a\\..\\..\\x.md", content: new Uint8Array(Buffer.from("x")) }],
      }),
    ).rejects.toThrow(/not a safe relative path/);
    expect([...h.adapter.files.keys()].filter((p) => p.startsWith("assetspaces/"))).toEqual([]);
  });

  it(`P19 ${R} the mount's size cap reaches the read: files larger together than maxBytes are refused and nothing is written`, async () => {
    const h = await makeHarness({ files: { "a.md": "aaaaaaaaaa\n", "b.md": "bbbbbbbbbb\n" }, answer: { url: URL_, platform: "gitlab" } });
    const restMount = buildGitLabRestMount(h.app);
    const mounter = new GitLabAssetSpaceMounter({
      adapter: h.adapter as never,
      getToken: async () => GITLAB_TOKEN,
      hasMountedPacks: async () => false,
      mountRevision: (o, r, p, rev) => restMount.mountRevision(o, r, p, rev),
      sha1: sha1Hex,
      maxBytes: 15,
    });
    const plan = await mounter.prepare(URL_);
    // bug 189b027f — refused by the sizes, before any content is requested.
    await expect(mounter.mount(plan, MOUNT)).rejects.toThrow(/exceed maxBytes by their sizes \(22 > 15\) — no content was read/);
    expect(gqlKinds(h.log)).toEqual(["size"]);
    expect(h.log.filter((r) => /\/repository\/blobs\/[^/]+\/raw$/.test(r.url))).toEqual([]);
    expect(mountedPaths(h)).toEqual([]);
    expect(h.adapter.files.has(PIN_PATH)).toBe(false);
  });

  // ─── bugs cd954022, 189b027f (req de7e45bc п. 8, delta 11.12.2026) ───

  it(`P28 ${R} a filled CR-1 vault (files in assetspaces/<group>/<repo>/<ns>/) is «already set up» on the GitHub path — no fetch over it, no confirm, no request (bug cd954022)`, async () => {
    const h = await makeHarness({
      answer: { url: "unused" },
      seed: (a) => {
        seedCr1Pack(a, "assetspaces/kitelev/exoas-public");
        seedCr1Pack(a, "assetspaces/kitelev/exoas-exocmd");
      },
    });
    await h.commands.invokeBootstrap();
    expect(h.results).toEqual([{ kind: "already-bootstrapped" }]);
    expect(h.confirms).toEqual([]);
    expect(h.githubMounts).toEqual([]);
    expect(h.log).toEqual([]);
    expect(fileText(h, "assetspaces/kitelev/exoas-public/ns/f0.md")).toBe("local 0\n");
  });

  it(`P29 ${R} the same on desktop (a git vault with .gitmodules) — a filled Maven CR-1 pack is «already set up», no fetch (bug cd954022)`, async () => {
    const h = await makeHarness({
      desktop: true,
      answer: { url: "unused" },
      seed: (a) => seedCr1Pack(a, "assetspaces/kitelev/exoas-exo"),
    });
    await h.commands.invokeBootstrap();
    expect(h.results).toEqual([{ kind: "already-bootstrapped" }]);
    expect(h.confirms).toEqual([]);
    expect(h.log).toEqual([]);
  });

  it(`P30 ${R} the materialised check stops at the first .md: one listing per level of the first filled pack, the rest of the vault is not walked (bug cd954022)`, async () => {
    const h = await makeHarness({
      answer: { url: "unused" },
      seed: (a) => {
        seedCr1Pack(a, "assetspaces/a/first", 50);
        for (let i = 0; i < 20; i++) seedCr1Pack(a, `assetspaces/b/pack${i}`, 5);
      },
    });
    h.listings.length = 0;
    expect(await h.commands.detectVaultState()).toBe("bootstrapped");
    // listTrackedEntries (folder enumeration) runs first; the check itself
    // reads assetspaces → a → a/first → a/first/ns and stops.
    const checkReads = h.listings.slice(h.listings.lastIndexOf("assetspaces"));
    expect(checkReads).toEqual(["assetspaces", "assetspaces/a", "assetspaces/a/first", "assetspaces/a/first/ns"]);
  });

  it(`P31 ${R} an empty pack before a filled one is walked, hidden folders are not entered, files of assetspaces/ itself do not count (bug cd954022)`, async () => {
    const h = await makeHarness({
      answer: { url: "unused" },
      seed: (a) => {
        a.mkdirAll("assetspaces/a/empty/ns");
        a.mkdirAll("assetspaces/a/hidden/.git");
        a.seedFile("assetspaces/a/hidden/.git/readme.md", "not a pack file\n");
        a.seedFile("assetspaces/stray.md", "a top-level file\n");
      },
    });
    h.listings.length = 0;
    expect(await h.commands.detectVaultState()).toBe("clone-needs-fetch");
    expect(h.listings.some((d) => d.includes(".git"))).toBe(false);
    seedCr1Pack(h.adapter, "assetspaces/z/filled", 1);
    expect(await h.commands.detectVaultState()).toBe("bootstrapped");
  });

  it(`P32 ${R} on a GitLab-pinned device a filled CR-1 vault is «already set up» and the result names the host (bugs cd954022, 189b027f)`, async () => {
    const h = await makeHarness({
      pin: `${HOST}\n`,
      answer: { url: "unused" },
      seed: (a) => seedCr1Pack(a, MOUNT),
    });
    await h.commands.invokeBootstrap();
    expect(h.results).toEqual([{ kind: "already-bootstrapped", host: HOST }]);
    expect(h.confirms).toEqual([]);
    expect(h.log).toEqual([]);
  });

  it(`P33 ${R} after a GitLab «Set up the engine» the next-step button opens «Add a knowledge pack» on GitLab with an empty address — no GitHub registry (bug 189b027f)`, async () => {
    const h = await makeHarness({
      files: { "exo.md": asset("e1", "exo") },
      projectPath: "group/exoas-exo",
      answer: { url: `https://${HOST}/group/exoas-exo`, platform: "gitlab" },
    });
    await h.commands.invokeBootstrap();
    h.log.length = 0;
    await h.commands.invokeAddRecommended("https://github.com/kitelev/exoas-registry");
    expect(h.prompts).toEqual([[undefined, "gitlab"]]);
    expect(h.githubMounts).toEqual([]);
    expect(h.log.filter((r) => isGitHubHost(r.url))).toEqual([]);
  });

  for (const [axis, pin, desktop] of [
    ["P34", null, false],
    ["P35", "github.com\n", false],
    ["P36", null, true],
    ["P37", "github.com\n", true],
  ] as const) {
    it(`${axis} ${R} ${pin === null ? "no pin" : "a github.com pin"}${desktop ? " (desktop)" : " (REST)"}: the next-step button keeps the GitHub registry pre-filled, the result carries no host (bug 189b027f)`, async () => {
      const REGISTRY = "https://github.com/kitelev/exoas-registry";
      const h = await makeHarness({
        ...(pin !== null ? { pin } : {}),
        ...(desktop ? { desktop: true } : {}),
        answer: { url: "unused" },
        seed: (a) => seedCr1Pack(a, desktop ? "assetspaces/kitelev/exoas-exo" : "assetspaces/kitelev/exoas-public"),
      });
      await h.commands.invokeBootstrap();
      expect(h.results).toEqual([{ kind: "already-bootstrapped" }]);
      expect("host" in h.results[0]).toBe(false);
      await h.commands.invokeAddRecommended(REGISTRY);
      await h.commands.invokeAddRecommended();
      expect(h.prompts).toEqual([[REGISTRY], [undefined]]);
    });
  }

  it(`P38 ${R} a GitLab pack holding a symbolic link is refused through the plugin mount: no content request, nothing written, no pin (bug 189b027f)`, async () => {
    const h = await makeHarness({ files: { "a.md": asset("u1", "one") }, answer: { url: URL_, platform: "gitlab" } });
    const okId = h.stand.store.blobAt(h.stand.headSha()!, "a.md")!;
    h.stand.interceptor = (req): StandResponse | undefined =>
      req.path.includes("/repository/tree")
        ? {
            status: 200,
            headers: { "content-type": "application/json" },
            body: new Uint8Array(
              Buffer.from(
                JSON.stringify([
                  { id: okId, name: "a.md", type: "blob", path: "a.md", mode: "100644" },
                  { id: okId, name: "l.md", type: "blob", path: "l.md", mode: "120000" },
                ]),
              ),
            ),
          }
        : undefined;
    await h.commands.invokeAddAssetSpace();
    expect(h.results[0]).toEqual(expect.objectContaining({ kind: "failed", detail: expect.stringMatching(/"l\.md", a symbolic link/) }));
    expect(gqlKinds(h.log)).toEqual([]);
    expect(h.log.filter((r) => /\/repository\/blobs\//.test(r.url))).toEqual([]);
    expect(mountedPaths(h)).toEqual([]);
    expect(h.adapter.files.has(PIN_PATH)).toBe(false);
  });

  it(`P39 ${R} the materialised check is bounded: at most ${2000} listings — a tree of more empty folders (a symlink loop on desktop looks the same) is read no further (review round 1)`, async () => {
    const h = await makeHarness({
      answer: { url: "unused" },
      seed: (a) => {
        for (let i = 0; i < 60; i++) for (let j = 0; j < 40; j++) a.mkdirAll(`assetspaces/g${i}/r${j}`);
        a.mkdirAll("assetspaces/zz/late/ns");
        a.seedFile("assetspaces/zz/late/ns/f.md", "x\n");
      },
    });
    h.listings.length = 0;
    await h.commands.detectVaultState();
    const checkReads = h.listings.slice(h.listings.lastIndexOf("assetspaces"));
    expect(checkReads.length).toBe(2000);
  });

  it(`P40 ${R} the materialised check enters 16 folder levels below assetspaces/ — an .md at level 16 counts, at level 17 does not (review round 1)`, async () => {
    // `deep(n)` is a folder n levels below assetspaces/ (assetspaces/<owner> is level 1).
    const deep = (n: number): string => `assetspaces/${Array.from({ length: n }, (_, i) => `d${i}`).join("/")}`;
    const at16 = await makeHarness({ answer: { url: "unused" }, seed: (a) => { a.mkdirAll(deep(16)); a.seedFile(`${deep(16)}/f.md`, "x\n"); } });
    expect(await at16.commands.detectVaultState()).toBe("bootstrapped");
    const at17 = await makeHarness({ answer: { url: "unused" }, seed: (a) => { a.mkdirAll(deep(17)); a.seedFile(`${deep(17)}/f.md`, "x\n"); } });
    expect(await at17.commands.detectVaultState()).not.toBe("bootstrapped");
  });
});
