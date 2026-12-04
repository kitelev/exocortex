/**
 * SyncEngine on the remote-repository port (req 8523b2d5, RFC abf58840 §Ч1,
 * scenario «потребители идут через порт»).
 *
 * The golden recording (req f54823ff) proves the DEFAULT construction issues
 * the same requests as before the port. These axes prove the other half: an
 * injected port is the one the engine talks to — its reads, its commit, its
 * error classification — and it rides on the engine's decorated transport.
 */

import {
  GitHubRemoteRepository,
  SyncEngine,
  enrichRateLimitError,
  type RemoteRepository,
  type RestCommitRequest,
  type RestCommitTransport,
  type SyncEngineDeps,
  type SyncRepoSpec,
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

const A = "assets/a.md";
const B = "assets/b.md";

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

function githubOver(spec: SyncRepoSpec, transport: RestCommitTransport): GitHubRemoteRepository {
  return new GitHubRemoteRepository({ transport, owner: spec.owner, repo: spec.repo });
}

function engineFor(
  gh: FakeGitHubRepo,
  files: FakeLocalFiles,
  overrides: Partial<SyncEngineDeps>,
  transport: RestCommitTransport = gh.transport(),
): SyncEngine {
  return new SyncEngine({
    transport,
    watermarkStore: new FakeWatermarkStore(),
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => files,
    sha1: sha1Hex,
    mountBaseStore: new FakeMountBaseStore(),
    localBaseShaProvider: async () => null,
    ...overrides,
  });
}

describe("SyncEngine — the remote-repository port", () => {
  it("E1 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a an injected port carries the engine's reads and its commit", async () => {
    const seed = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const gh = new FakeGitHubRepo(seed);
    const files = new FakeLocalFiles(seed);
    const calls: string[] = [];
    const engine = engineFor(gh, files, {
      remoteFor: (spec, transport) => counting(githubOver(spec, transport), calls),
    });
    expect((await engine.sync(gh.spec())).status).toBe("synced");
    await files.write(A, mdAsset("u1", "local edit"));
    calls.length = 0;

    expect((await engine.sync(gh.spec())).status).toBe("synced");

    expect(gh.headFiles().get(A)).toBe(mdAsset("u1", "local edit"));
    for (const op of ["headSha", "commit", "listTree", "commitBatch"]) {
      expect(calls).toContain(op);
    }
  });

  it("E2 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a the port receives the engine's decorated transport (a 429 is waited out, not surfaced)", async () => {
    const seed = { [A]: mdAsset("u1") };
    const gh = new FakeGitHubRepo(seed);
    const files = new FakeLocalFiles(seed);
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
    const engine = engineFor(
      gh,
      files,
      {
        remoteFor: (spec, transport) => githubOver(spec, transport),
        backoff: { sleep: async () => {}, random: () => 0 },
      },
      flaky,
    );

    const result = await engine.sync(gh.spec());

    expect(limited).toBe(true);
    expect(result.status).toBe("synced");
  });

  it("E3 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a the push loop retries only what the port classifies as a race", async () => {
    const seed = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const gh = new FakeGitHubRepo(seed);
    const files = new FakeLocalFiles(seed);
    const kinds: string[] = [];
    const engine = engineFor(gh, files, {
      remoteFor: (spec, transport) => {
        const real = githubOver(spec, transport);
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === "classify") {
              return (err: unknown) => {
                kinds.push(real.classify(err));
                return "fatal";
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
    expect((await engine.sync(gh.spec())).status).toBe("synced");
    await files.write(A, mdAsset("u1", "local edit"));
    let raced = false;
    gh.onBeforePatch = () => {
      if (raced) return;
      raced = true;
      gh.commitDirect("main", { [B]: mdAsset("u2", "racing edit") }, "racer");
    };

    const result = await engine.sync(gh.spec());

    expect(raced).toBe(true);
    // The real verdict was a race; the port said "fatal", so no retry.
    expect(kinds).toEqual(["race"]);
    expect(result.status).toBe("error");
    expect(gh.headFiles().get(A)).toBe(mdAsset("u1"));
  });
});
