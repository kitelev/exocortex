/**
 * The last core consumers on the remote-repository port (req 8523b2d5 п. 5,
 * scenario «потребители идут через порт»; RFC abf58840 §Ч1): the history-base
 * probes of the engine and the parked-staleness check.
 *
 * The golden recording of req f54823ff proves the DEFAULT construction (no
 * port injected) issues the same requests as before. These axes prove the
 * other half: an injected port is the one asked — the probes over the
 * engine's backoff-free probe transport — and, on a GitLab stand, the probes
 * recover a base through the GitLab provider (req 10ae04a4 п. 6, changed
 * 05.12: the recovery is no longer skipped on GitLab).
 */

import { createHash } from "node:crypto";
import * as yaml from "js-yaml";

import {
  GatedStructuredMerger,
  GitHubRemoteRepository,
  InMemoryQuarantineStore,
  StructuredMerger,
  SyncEngine,
  checkParkedStaleness,
  enrichRateLimitError,
  gitLabRemoteFor,
  type RemoteRepository,
  type RestCommitRequest,
  type RestCommitTransport,
  type SyncEngineDeps,
  type SyncRepoSpec,
  type RepoSyncResult,
  type WatermarkRecord,
  type YamlCodec,
} from "../../../../src";
import {
  FakeGitHubRepo,
  FakeLocalFiles,
  FakeMountBaseStore,
  FakeWatermarkStore,
  alwaysMaterialized,
  sha1Hex,
} from "./fakeGitHub";
import { FakeGitLabRepo } from "./fakeGitLab";
import { standTransport, type FetchLike } from "./remote/gitlabStandTransport";

const R = "@req:8523b2d5-8544-4c09-8e40-c981ac38af7a";
const RG = "@req:10ae04a4-080d-457e-9575-de1376fc459f";

const codec: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) => yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

const DESC = "registry/3c2fb27e-12a2-4793-a5dd-7a72c6e41def.md";

function descriptor(updatedAt: string, dependsOn: string[]): string {
  return [
    "---",
    "exo__Asset_uid: 3c2fb27e-12a2-4793-a5dd-7a72c6e41def",
    'exo__Asset_label: "kitelev/exoas-lit"',
    "exo__Asset_createdAt: 2026-09-11T19:25:42",
    `exo__Asset_updatedAt: ${updatedAt}`,
    "exo__AssetSpace_dependsOn:",
    ...dependsOn.map((d) => `  - "[[${d}]]"`),
    "---",
    "",
    "Дескриптор.",
    "",
  ].join("\n");
}

/** An earlier and a later version of the same asset: local = V1 is merely behind. */
const V1 = descriptor("2026-09-11T19:25:42", ["aaaaaaaa-0000-4000-8000-000000000001"]);
const V2 = descriptor("2026-09-12T15:24:18", [
  "aaaaaaaa-0000-4000-8000-000000000001",
  "bbbbbbbb-0000-4000-8000-000000000002",
]);
const RECOVERED = /no 3-way base recorded — the local copy matches the remote version at [0-9a-f]{7}, treated as behind and used as the base/;

/** Every method call on the port, by name, in order. */
function counting(inner: RemoteRepository, calls: string[]): RemoteRepository {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

function engine(
  transport: RestCommitTransport,
  local: FakeLocalFiles,
  overrides: Partial<SyncEngineDeps> = {},
): { engine: SyncEngine; store: InMemoryQuarantineStore } {
  const store = new InMemoryQuarantineStore();
  return {
    store,
    engine: new SyncEngine({
      transport,
      watermarkStore: new FakeWatermarkStore(),
      materializationCheck: alwaysMaterialized(),
      localFilesFor: () => local,
      sha1: sha1Hex,
      mergeLayer: new GatedStructuredMerger(new StructuredMerger(codec)),
      quarantine: store,
      // The REST/tarball/bot shape: no recorded mount base, no submodule HEAD.
      mountBaseStore: new FakeMountBaseStore(),
      localBaseShaProvider: async () => null,
      ...overrides,
    }),
  };
}

describe("history-base probes and parked staleness on the remote port", () => {
  it(`X1 ${R} the history-base probes go through the injected port and recover the base`, async () => {
    const gh = new FakeGitHubRepo({ [DESC]: V1 });
    gh.commitDirect(gh.branch, { [DESC]: V2 }, "feat(registry): dependsOn");
    const local = new FakeLocalFiles({ [DESC]: V1 });
    const calls: string[] = [];
    const { engine: e, store } = engine(gh.transport(), local, {
      remoteFor: (spec, transport) =>
        counting(new GitHubRemoteRepository({ transport, owner: spec.owner, repo: spec.repo }), calls),
    });

    const result = await e.sync(gh.spec());

    expect(result.quarantinedCount).toBe(0);
    expect(store.entries).toHaveLength(0);
    expect(local.files.get(DESC)).toBe(V2);
    expect(result.warnings.join("\n")).toMatch(RECOVERED);
    for (const op of ["pathHistory", "blobIdAt"]) expect(calls).toContain(op);
  });

  async function rateLimitedProbe(): Promise<{ sleeps: number; warnings: string }> {
    const gh = new FakeGitHubRepo({ [DESC]: V1 });
    gh.commitDirect(gh.branch, { [DESC]: V2 }, "feat(registry): dependsOn");
    const local = new FakeLocalFiles({ [DESC]: V1 });
    const inner = gh.transport();
    const limited: RestCommitTransport = async (req: RestCommitRequest) => {
      if (req.method === "GET" && req.url.includes("/commits?")) {
        throw enrichRateLimitError(
          new Error(`GitHub request GET ${req.url} → HTTP 429: rate limited`),
          (name) => (name.toLowerCase() === "retry-after" ? "0" : undefined),
        );
      }
      return inner(req);
    };
    let sleeps = 0;
    const { engine: e } = engine(limited, local, {
      remoteFor: (spec, transport) => new GitHubRemoteRepository({ transport, owner: spec.owner, repo: spec.repo }),
      backoff: {
        sleep: async () => {
          sleeps++;
        },
        random: () => 0,
      },
    });
    const result = await e.sync(gh.spec());
    return { sleeps, warnings: result.warnings.join("\n") };
  }

  it(`X2 ${R} the probes ride the backoff-free probe transport — a rate limit on a probe is not waited out and nothing is recovered`, async () => {
    const { sleeps, warnings } = await rateLimitedProbe();
    expect(sleeps).toBe(0);
    expect(warnings).not.toMatch(RECOVERED);
  });

  it(`X5 ${R} ${RG} an aborted probe says «rate limit» without naming GitHub — on GitLab the same line is reachable now`, async () => {
    const { warnings } = await rateLimitedProbe();
    expect(warnings).toContain("not fully checked this pass (rate limit)");
  });

  it(`X3 ${R} ${RG} on a GitLab stand the probes recover the base through the GitLab provider — the copy behind the remote takes the remote side`, async () => {
    const stand = new FakeGitLabRepo({ [DESC]: V1 });
    stand.commitDirect({ [DESC]: V2 }, "feat(registry): dependsOn");
    const spec: SyncRepoSpec = {
      owner: "group",
      repo: "repo",
      branch: "main",
      repoKey: "group/repo#main",
      localPath: "assetspaces/group/repo",
      host: stand.host,
    };
    const local = new FakeLocalFiles({ [DESC]: V1 });
    const fetchOf: FetchLike = (url, init) => stand.fetch(url, init);
    const { engine: e, store } = engine(standTransport(fetchOf), local, {
      remoteFor: gitLabRemoteFor({ host: stand.host }),
    });

    const result = await e.sync(spec);

    expect(result.status).toBe("synced");
    expect(result.quarantinedCount).toBe(0);
    expect(store.entries).toHaveLength(0);
    expect(local.files.get(DESC)).toBe(V2);
    expect(result.warnings.join("\n")).toMatch(RECOVERED);
    expect(stand.requests.some((r) => /\/repository\/commits\?/.test(r.path) && r.path.includes("path="))).toBe(true);
  });

  /** The X3 stand, with the probe request matched by `probe` (default: the path-history list) answered by `status` / `body`. */
  async function gitlabProbeFailure(
    status: number,
    body: string,
    probe: (url: string) => boolean = (url) => /\/repository\/commits\?/.test(url) && url.includes("path="),
  ): Promise<{ result: RepoSyncResult; quarantined: number }> {
    const stand = new FakeGitLabRepo({ [DESC]: V1 });
    stand.commitDirect({ [DESC]: V2 }, "feat(registry): dependsOn");
    const spec: SyncRepoSpec = {
      owner: "group",
      repo: "repo",
      branch: "main",
      repoKey: "group/repo#main",
      localPath: "assetspaces/group/repo",
      host: stand.host,
    };
    const local = new FakeLocalFiles({ [DESC]: V1 });
    const fetchOf: FetchLike = (url, init) =>
      probe(url)
        ? Promise.resolve(new Response(body, { status, headers: { "content-type": "application/json" } }))
        : stand.fetch(url, init);
    const { engine: e, store } = engine(standTransport(fetchOf), local, {
      remoteFor: gitLabRemoteFor({ host: stand.host }),
    });
    const result = await e.sync(spec);
    return { result, quarantined: store.entries.length };
  }

  it(`X6 ${R} ${RG} a probe refused for access (401) is a failed probe, not a «no such version» answer — nothing is recovered and the pass says the conflict was not fully checked`, async () => {
    const { result, quarantined } = await gitlabProbeFailure(401, '{"message":"401 Unauthorized"}');
    const warnings = result.warnings.join("\n");
    expect(warnings).not.toMatch(RECOVERED);
    expect(warnings).toContain("not fully checked this pass (a probe request failed)");
    expect(quarantined + result.quarantinedCount).toBeGreaterThan(0);
  });

  it(`X7 ${R} ${RG} a probe answered «404 Project Not Found» is a failed probe too — the project, not the version, is missing`, async () => {
    const { result } = await gitlabProbeFailure(404, '{"message":"404 Project Not Found"}');
    const warnings = result.warnings.join("\n");
    expect(warnings).not.toMatch(RECOVERED);
    expect(warnings).toContain("not fully checked this pass (a probe request failed)");
  });

  it(`X8 ${R} ${RG} an access refusal on the existence check of the local blob is a failed probe too, not «never on the remote»`, async () => {
    // Only the probe's read of the LOCAL copy's blob — the sync's own reads of
    // remote blobs must still succeed.
    const localBytes = Buffer.from(V1, "utf8");
    const localSha = createHash("sha1")
      .update(Buffer.concat([Buffer.from(`blob ${localBytes.length}\0`), localBytes]))
      .digest("hex");
    const { result } = await gitlabProbeFailure(401, '{"message":"401 Unauthorized"}', (url) =>
      url.includes(`/repository/blobs/${localSha}/raw`),
    );
    const warnings = result.warnings.join("\n");
    expect(warnings).not.toMatch(RECOVERED);
    expect(warnings).toContain("not fully checked this pass (a probe request failed)");
  });

  it(`X9 ${R} ${RG} an access refusal on the per-version blob read is a failed probe, not a skipped version`, async () => {
    const { result } = await gitlabProbeFailure(401, "", (url) => /\/repository\/files\//.test(url));
    const warnings = result.warnings.join("\n");
    expect(warnings).not.toMatch(RECOVERED);
    expect(warnings).toContain("not fully checked this pass (a probe request failed)");
  });

  it(`X4 ${R} parked staleness reads the head through an injected port — the transport is not asked`, async () => {
    const record: WatermarkRecord = { lastSyncedSha: "a".repeat(40), rootTreeSha: "c".repeat(40), files: [] };
    const transportCalls: string[] = [];
    const calls: string[] = [];
    const port = counting(
      {
        headSha: async () => "b".repeat(40),
      } as unknown as RemoteRepository,
      calls,
    );
    const verdict = await checkParkedStaleness(
      { owner: "o", repo: "r", branch: "main", repoKey: "o/r#main", localPath: "assetspaces/o/r" },
      {
        transport: async (req) => {
          transportCalls.push(req.url);
          return { status: 200, json: { object: { sha: "a".repeat(40) } } };
        },
        watermarks: { get: async () => record },
        remote: port,
      },
    );
    expect(verdict.freshness).toBe("behind");
    expect(verdict.remoteHeadSha).toBe("b".repeat(40));
    expect(calls).toEqual(["headSha"]);
    expect(transportCalls).toEqual([]);
  });
});
