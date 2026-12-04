/**
 * SyncEngine on the remote-repository port (req 8523b2d5, RFC abf58840 §Ч1,
 * scenario «потребители идут через порт»).
 *
 * The golden recording (req f54823ff) proves the DEFAULT construction issues
 * the same requests as before the port. These axes prove the other half: an
 * injected port is the one the engine talks to — its reads, its commit, its
 * error classification — and it rides on the engine's decorated transport.
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";

import {
  GitHubRemoteRepository,
  SyncEngine,
  enrichRateLimitError,
  type RemoteErrorKind,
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
    // The real verdict was a race; the port said "fatal", so no retry: the
    // push loop asked once, and the sync's error branch asked once more.
    expect(kinds).toEqual(["race", "race"]);
    expect(result.status).toBe("error");
    expect(gh.headFiles().get(A)).toBe(mdAsset("u1"));
  });

  /**
   * Both directions of the retry decision: a failure the port calls a race
   * is retried (a second commitBatch, the sync lands); every other kind
   * stops the push after exactly one commitBatch.
   */
  it.each<[RemoteErrorKind, number, string]>([
    ["race", 2, "synced"],
    ["rejected", 1, "error"],
    ["auth", 1, "auth-required"],
    ["rate-limit", 1, "error"],
    ["not-found", 1, "error"],
    ["fatal", 1, "error"],
  ])(
    "E4 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a a push failure the port classifies %s → %i commitBatch call(s)",
    async (kind, batches, status) => {
      const seed = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
      const gh = new FakeGitHubRepo(seed);
      const files = new FakeLocalFiles(seed);
      // A message no text matcher reads as anything: only the port decides.
      const failure = new Error("provider-specific push failure 9c1e");
      let calls = 0;
      const engine = engineFor(gh, files, {
        remoteFor: (spec, transport) => {
          const real = githubOver(spec, transport);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === "classify") {
                return (err: unknown) => (err === failure ? kind : real.classify(err));
              }
              if (prop === "commitBatch") {
                return async (params: Parameters<RemoteRepository["commitBatch"]>[0]) => {
                  calls += 1;
                  if (calls === 1) throw failure;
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
      expect((await engine.sync(gh.spec())).status).toBe("synced");
      await files.write(A, mdAsset("u1", "local edit"));
      calls = 0;

      const result = await engine.sync(gh.spec());

      expect(calls).toBe(batches);
      expect(result.status).toBe(status);
    },
  );

  it("E6 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a an unknown watermark base is what the port classifies commit-unknown", async () => {
    const seed = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const gh = new FakeGitHubRepo(seed);
    const files = new FakeLocalFiles(seed);
    const watermarks = new FakeWatermarkStore();
    const failure = new Error("provider-specific missing object 4be2");
    let armed = false;
    let base = "";
    const engine = engineFor(gh, files, {
      watermarkStore: watermarks,
      remoteFor: (spec, transport) => {
        const real = githubOver(spec, transport);
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === "classify") {
              return (err: unknown) => (err === failure ? "commit-unknown" : real.classify(err));
            }
            if (prop === "commit") {
              return async (sha: string) => {
                if (armed && sha === base) throw failure;
                return real.commit(sha);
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
    const record = await watermarks.get(gh.spec().repoKey);
    if (record === null) throw new Error("E6: no watermark after the first sync");
    base = record.lastSyncedSha;
    await files.write(A, mdAsset("u1", "local edit"));
    gh.commitDirect("main", { [B]: mdAsset("u2", "remote edit") }, "device B");
    armed = true;

    const result = await engine.sync(gh.spec());

    // The port said "the remote does not know this base": the engine treats it
    // as a lost base, never as a sync error carrying the provider's message.
    expect(`${result.status} ${result.detail ?? ""}`).not.toMatch(/4be2/);
    expect(result.status).not.toBe("error");
  });

  it("E5 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a the engine imports no GitHub helper as a value — every remote call goes through the port", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../../../src/services/sync/SyncEngine.ts"),
      "utf-8",
    );
    const valueImports = [...source.matchAll(/^import\s+(?!type\b)\{([^}]*)\}\s+from\s+"([^"]+)";/gm)]
      .filter(([, , from]) => from.endsWith("/githubRepoReader") || from.endsWith("/restCommit"))
      .map(([, names, from]) => [
        from,
        names
          .split(",")
          .map((n) => n.trim())
          .filter((n) => n.length > 0 && !n.startsWith("type ")),
      ])
      .filter(([, names]) => (names as string[]).length > 0);
    expect(valueImports).toEqual([]);
  });
});
