/**
 * ParityValidator and QuarantineResolver on the remote-repository port (req
 * 8523b2d5, RFC abf58840 §Ч1, scenario «потребители идут через порт»).
 *
 * The golden recording (req f54823ff) proves the DEFAULT construction issues
 * the same requests as before the port. These axes prove the other half: an
 * injected port is the one each consumer talks to — its reads, its commit,
 * its error classification — over the transport the consumer decorates.
 * V3b and V5 cover the default construction itself: its provider rides the
 * backoff-wrapped transport, and only the port's classify decides auth.
 */

import * as yaml from "js-yaml";

import {
  GitHubRemoteRepository,
  ParityValidator,
  QuarantineResolver,
  SyncEngine,
  enrichRateLimitError,
  gitBlobSha,
  type RemoteErrorKind,
  type RemoteRepository,
  type RestCommitRequest,
  type RestCommitTransport,
  type SyncRepoSpec,
  type WatermarkRecord,
  type YamlCodec,
} from "../../../../src";
import {
  FakeGitHubRepo,
  FakeLocalFiles,
  FakeMountBaseStore,
  FakeWatermarkStore,
  alwaysMaterialized,
  mdAsset,
  sha1Hex,
} from "./fakeGitHub";

const codec: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) => yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

const A = "assets/a.md";
const NOW = (): string => "2026-12-05T00:00:00.000Z";

function asset(uid: string, label: string, body: string): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: "${label}"\n---\n\n${body}\n`;
}

function githubOver(spec: SyncRepoSpec, transport: RestCommitTransport): GitHubRemoteRepository {
  return new GitHubRemoteRepository({ transport, owner: spec.owner, repo: spec.repo });
}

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

/** One repo synced once, then edited on both sides: parity has work to do. */
async function divergedBench(): Promise<{
  gh: FakeGitHubRepo;
  local: FakeLocalFiles;
  watermarks: FakeWatermarkStore;
}> {
  const base = asset("u1", "Label", "base body");
  const gh = new FakeGitHubRepo({ [A]: base });
  const local = new FakeLocalFiles({ [A]: base });
  const watermarks = new FakeWatermarkStore();
  const engine = new SyncEngine({
    transport: gh.transport(),
    watermarkStore: watermarks,
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => local,
    sha1: sha1Hex,
    mountBaseStore: new FakeMountBaseStore(),
    localBaseShaProvider: async () => null,
  });
  expect((await engine.sync(gh.spec())).status).toBe("synced");
  await local.write(A, asset("u1", "Label", "local body"));
  gh.commitDirect("main", { [A]: asset("u1", "Label", "remote body") }, "device B");
  return { gh, local, watermarks };
}

/** A port whose every read throws `err`, classified as `kind`. */
function failingPort(real: RemoteRepository, err: Error, kind: RemoteErrorKind): RemoteRepository {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "classify") return (e: unknown) => (e === err ? kind : real.classify(e));
      if (prop === "headSha") return async () => { throw err; };
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

describe("ParityValidator — the remote-repository port", () => {
  it("V1 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a an injected port carries the round's reads", async () => {
    const { gh, local, watermarks } = await divergedBench();
    const calls: string[] = [];
    const validator = new ParityValidator({
      transport: gh.transport(),
      sha1: sha1Hex,
      localFilesFor: () => local,
      watermarks,
      yaml: codec,
      now: NOW,
      remoteFor: (spec, transport) => counting(githubOver(spec, transport), calls),
    });

    const round = await validator.runRound([gh.spec()], { trigger: "standalone" });

    expect(round.repos.map((r) => r.status)).not.toContain("error");
    for (const op of ["headSha", "commit", "listTree", "blobText"]) {
      expect(calls).toContain(op);
    }
    // Both head reads — the snapshot and the moved-head guard after the walk.
    expect(calls.filter((c) => c === "headSha")).toHaveLength(2);
  });

  it.each<[string, RemoteErrorKind, string]>([
    ["auth", "auth", "auth-required"],
    ["ref-not-found", "ref-not-found", "error"],
  ])(
    "V2 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a the port's classify decides the %s branch",
    async (_label, kind, status) => {
      const { gh, local, watermarks } = await divergedBench();
      // A message no text matcher would read as auth or a missing ref.
      const err = new Error("provider-specific failure 7f3a");
      const validator = new ParityValidator({
        transport: gh.transport(),
        sha1: sha1Hex,
        localFilesFor: () => local,
        watermarks,
        yaml: codec,
        now: NOW,
        remoteFor: (spec, transport) => failingPort(githubOver(spec, transport), err, kind),
      });

      const [report] = (await validator.runRound([gh.spec()], { trigger: "standalone" })).repos;

      expect(report.status).toBe(status);
      if (kind === "ref-not-found") expect(report.detail).toMatch(/is not reachable/);
      if (kind === "auth") expect(report.detail).toMatch(/authentication failed/);
    },
  );

  it("V3 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a the injected port gets the backoff-wrapped transport (a 429 is waited out)", async () => {
    const { gh, local, watermarks } = await divergedBench();
    let limited = false;
    const inner = gh.transport();
    const flaky: RestCommitTransport = async (req: RestCommitRequest) => {
      if (!limited && req.method === "GET" && req.url.includes("/git/refs/heads/")) {
        limited = true;
        throw enrichRateLimitError(
          new Error(`GitHub request GET ${req.url} → HTTP 429: rate limited`),
          (name) => (name.toLowerCase() === "retry-after" ? "0" : undefined),
        );
      }
      return inner(req);
    };
    const validator = new ParityValidator({
      transport: flaky,
      sha1: sha1Hex,
      localFilesFor: () => local,
      watermarks,
      yaml: codec,
      now: NOW,
      backoff: { sleep: async () => {}, random: () => 0 },
      remoteFor: (spec, transport) => githubOver(spec, transport),
    });

    const [report] = (await validator.runRound([gh.spec()], { trigger: "standalone" })).repos;

    expect(limited).toBe(true);
    expect(report.status).not.toBe("error");
  });
});

describe("ParityValidator — default construction and the named verdict change", () => {
  it("V3b @req:8523b2d5-8544-4c09-8e40-c981ac38af7a WITHOUT an injected port the default provider still rides the backoff-wrapped transport", async () => {
    const { gh, local, watermarks } = await divergedBench();
    let limited = false;
    const inner = gh.transport();
    const flaky: RestCommitTransport = async (req: RestCommitRequest) => {
      if (!limited && req.method === "GET" && req.url.includes("/git/refs/heads/")) {
        limited = true;
        throw enrichRateLimitError(
          new Error(`GitHub request GET ${req.url} → HTTP 429: rate limited`),
          (name) => (name.toLowerCase() === "retry-after" ? "0" : undefined),
        );
      }
      return inner(req);
    };
    const validator = new ParityValidator({
      transport: flaky,
      sha1: sha1Hex,
      localFilesFor: () => local,
      watermarks,
      yaml: codec,
      now: NOW,
      backoff: { sleep: async () => {}, random: () => 0 },
    });

    const [report] = (await validator.runRound([gh.spec()], { trigger: "standalone" })).repos;

    expect(limited).toBe(true);
    expect(report.status).toBe("checked");
  });

  it("V5 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a a non-transport error that merely quotes HTTP 401 is an error, not auth-required", async () => {
    const { gh, watermarks } = await divergedBench();
    const validator = new ParityValidator({
      transport: gh.transport(),
      sha1: sha1Hex,
      localFilesFor: () => {
        throw new Error("cannot read notes/HTTP 401 screenshot.md");
      },
      watermarks,
      yaml: codec,
      now: NOW,
    });

    const [report] = (await validator.runRound([gh.spec()], { trigger: "standalone" })).repos;

    expect(report.status).toBe("error");
    expect(report.detail).toMatch(/HTTP 401 screenshot/);
  });
});

describe("ParityValidator — a port that throws while classifying", () => {
  it("V4 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a ends the repo in error, it does not reject the round", async () => {
    const { gh, local, watermarks } = await divergedBench();
    const validator = new ParityValidator({
      transport: gh.transport(),
      sha1: sha1Hex,
      localFilesFor: () => local,
      watermarks,
      yaml: codec,
      now: NOW,
      remoteFor: (spec, transport) => {
        const real = githubOver(spec, transport);
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === "headSha") return async () => { throw new Error("read failed 2c7d"); };
            if (prop === "classify") return () => { throw new Error("classifier failed"); };
            const value: unknown = Reflect.get(target, prop, receiver);
            return typeof value === "function"
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value;
          },
        });
      },
    });

    const [report] = (await validator.runRound([gh.spec()], { trigger: "standalone" })).repos;

    expect(report.status).toBe("error");
    expect(report.detail).toMatch(/2c7d/);
  });
});

describe("QuarantineResolver — the remote-repository port", () => {
  it("Q1 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a an injected port carries the resolver's reads and its commit", async () => {
    const base = mdAsset("uid-1", "base body");
    const gh = new FakeGitHubRepo({ "alpha.md": base });
    const baseSha = gh.headSha();
    const baseCommit = gh.commits.get(baseSha);
    if (baseCommit === undefined) throw new Error("Q1: the seed commit is missing");
    const baseTreeSha = baseCommit.treeSha;
    gh.commitDirect("main", { "alpha.md": mdAsset("uid-1", "REMOTE edit") }, "remote edit");
    const spec = gh.spec();
    const disk = new FakeLocalFiles({ "alpha.md": mdAsset("uid-1", "LOCAL edit") });
    const watermarks = new FakeWatermarkStore();
    const record: WatermarkRecord = {
      lastSyncedSha: baseSha,
      rootTreeSha: baseTreeSha,
      files: [{ path: "alpha.md", blobSha: await gitBlobSha(base, sha1Hex), uid: "uid-1" }],
      pinnedPaths: ["alpha.md"],
    };
    await watermarks.set(spec.repoKey, record);
    const calls: string[] = [];
    const resolver = new QuarantineResolver({
      transport: gh.transport(),
      watermarkStore: watermarks,
      localFilesFor: () => disk,
      sha1: sha1Hex,
      remoteFor: (s, transport) => counting(githubOver(s, transport), calls),
    });

    expect(await resolver.listOpenConflicts([spec])).toHaveLength(1);
    await resolver.resolve(spec, "alpha.md", { take: "local" });

    expect(gh.headFiles().get("alpha.md")).toBe(mdAsset("uid-1", "LOCAL edit"));
    for (const op of ["headSha", "commit", "listTree", "blobText", "commitBatch"]) {
      expect(calls).toContain(op);
    }
  });

  it("Q2 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a the resolution commit carries no compare-and-swap, as before the port", async () => {
    const base = mdAsset("uid-1", "base body");
    const gh = new FakeGitHubRepo({ "alpha.md": base });
    const baseSha = gh.headSha();
    const baseCommit = gh.commits.get(baseSha);
    if (baseCommit === undefined) throw new Error("Q2: the seed commit is missing");
    gh.commitDirect("main", { "alpha.md": mdAsset("uid-1", "REMOTE edit") }, "remote edit");
    const spec = gh.spec();
    const disk = new FakeLocalFiles({ "alpha.md": mdAsset("uid-1", "LOCAL edit") });
    const watermarks = new FakeWatermarkStore();
    await watermarks.set(spec.repoKey, {
      lastSyncedSha: baseSha,
      rootTreeSha: baseCommit.treeSha,
      files: [{ path: "alpha.md", blobSha: await gitBlobSha(base, sha1Hex), uid: "uid-1" }],
      pinnedPaths: ["alpha.md"],
    });
    const batches: Array<Parameters<RemoteRepository["commitBatch"]>[0]> = [];
    const resolver = new QuarantineResolver({
      transport: gh.transport(),
      watermarkStore: watermarks,
      localFilesFor: () => disk,
      sha1: sha1Hex,
      remoteFor: (s, transport) => {
        const real = githubOver(s, transport);
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === "commitBatch") {
              return (params: Parameters<RemoteRepository["commitBatch"]>[0]) => {
                batches.push(params);
                return real.commitBatch(params);
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            return typeof value === "function"
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value;
          },
        });
      },
    });

    await resolver.resolve(spec, "alpha.md", { take: "local" });

    expect(batches).toHaveLength(1);
    expect(batches[0].requireHead).toBeUndefined();
    expect(batches[0].examinedHead).toBeUndefined();
  });
});
