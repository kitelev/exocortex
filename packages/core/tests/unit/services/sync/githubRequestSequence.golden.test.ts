/**
 * Golden recording of the ExoSync GitHub request sequence — core layer
 * (req f54823ff, RFC abf58840 AC2).
 *
 * Every scenario drives the production consumers of the remote repository —
 * `SyncEngine` (sync / pull / push, the D16 race retry, the no-op fast path,
 * file mode, history-base recovery), `ParityValidator`, `QuarantineResolver`,
 * `checkParkedStaleness` — over the production-shape `FakeGitHubRepo`, and
 * records every request that reached the transport: method, URL, content
 * type, body. The record and the watermarks each scenario leaves behind are
 * compared with the committed fixture byte for byte.
 *
 * The fixture was taken BEFORE the first change of the port work; each PR of
 * that work must leave it untouched. Regenerate only on purpose:
 *   EXOSYNC_GOLDEN_UPDATE=1 npx jest <this file>
 *
 * `FakeGitHubRepo` itself is not changed: the recorder wraps its transport.
 */

import * as path from "node:path";
import * as yaml from "js-yaml";

import {
  GatedStructuredMerger,
  LocalConflictCacheStore,
  LocalOutboxStore,
  ParityValidator,
  QuarantineResolver,
  StructuredMerger,
  SyncEngine,
  checkParkedStaleness,
  enrichRateLimitError,
  gitBlobSha,
  type RestCommitRequest,
  type RestCommitTransport,
  type SyncEngineDeps,
  type SyncRepoSpec,
  type WatermarkFileIO,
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
import {
  GOLDEN_REQUIREMENT,
  describeScenarioDiff,
  finishGolden,
  goldenUpdateRequested,
  readGolden,
  recordTransport,
  watermarkSnapshot,
  type GoldenFile,
  type GoldenScenario,
} from "./goldenRequestLog";

const FIXTURE = path.resolve(
  __dirname,
  "../../../fixtures/exosync-golden/core-request-sequence.json",
);

const codec: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) =>
    yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

const A = "assets/a.md";
const B = "assets/b.md";
const C = "assets/c.md";
const IMG = "attachments/image.png";
const PNG_V1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const PNG_V2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);

/** Frontmatter + body asset, so the structured merger has two regions. */
function asset(uid: string, label: string, body: string): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: "${label}"\n---\n\n${body}\n`;
}

const NOW = (): string => "2026-12-05T00:00:00.000Z";

/** In-memory single-file store (the `.local.` JSON stores' IO contract). */
function memoryIO(): WatermarkFileIO {
  let content: string | null = null;
  return {
    read: async () => content,
    writeAtomic: async (next) => {
      content = next;
    },
  };
}

interface Bench {
  gh: FakeGitHubRepo;
  local: FakeLocalFiles;
  watermarks: FakeWatermarkStore;
  /** The production quarantine sink: the device-local conflict cache. */
  conflictCache: LocalConflictCacheStore;
  /** The production deferred-push outbox, shared by the engine and the resolver. */
  outbox: LocalOutboxStore;
  transport: RestCommitTransport;
  /** Requests recorded so far (the setup is not part of the scenario). */
  log: GoldenScenario["requests"];
  engine: SyncEngine;
}

/**
 * The production composition of CLI and plugin alike: conflict cache as the
 * quarantine sink, an outbox the engine flushes, the structured merger.
 * `inner` wraps the fake below the recorder (fault injection).
 */
function bench(
  remote: Record<string, string | Uint8Array>,
  local: Record<string, string | Uint8Array>,
  overrides: Partial<SyncEngineDeps> = {},
  inner: (t: RestCommitTransport) => RestCommitTransport = (t) => t,
): Bench {
  const gh = new FakeGitHubRepo(remote);
  const files = new FakeLocalFiles(local);
  const watermarks = new FakeWatermarkStore();
  const conflictCache = new LocalConflictCacheStore({ io: memoryIO(), now: NOW });
  const outbox = new LocalOutboxStore({ io: memoryIO(), now: NOW });
  const { transport, log } = recordTransport(inner(gh.transport()));
  const engine = new SyncEngine({
    transport,
    watermarkStore: watermarks,
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => files,
    sha1: sha1Hex,
    mergeLayer: new GatedStructuredMerger(new StructuredMerger(codec)),
    quarantine: conflictCache,
    outbox,
    mountBaseStore: new FakeMountBaseStore(),
    localBaseShaProvider: async () => null,
    ...overrides,
  });
  return { gh, local: files, watermarks, conflictCache, outbox, transport, log, engine };
}

/** The production resolver over a bench: conflict cache + outbox (deferred mode). */
function resolverOf(b: Bench): QuarantineResolver {
  return new QuarantineResolver({
    transport: b.transport,
    watermarkStore: b.watermarks,
    localFilesFor: () => b.local,
    sha1: sha1Hex,
    conflictCache: b.conflictCache,
    outbox: b.outbox,
  });
}

/** Drop the setup requests so the scenario starts with an empty record. */
function startRecording(b: Bench): void {
  b.log.length = 0;
}

function finish(b: Bench): GoldenScenario {
  return {
    requests: [...b.log],
    watermarks: watermarkSnapshot(b.watermarks.records),
  };
}

async function synced(b: Bench, spec: SyncRepoSpec = b.gh.spec()): Promise<void> {
  const result = await b.engine.sync(spec);
  expect(result.status).toBe("synced");
}

const scenarios: Record<string, () => Promise<GoldenScenario>> = {
  /** First sync, disk equals the remote head: the watermark is adopted. */
  "sync-first-adopt": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, files);
    await synced(b);
    return finish(b);
  },

  /** First sync, disk is a superset of the remote head: additions are pushed. */
  "sync-first-additive": async () => {
    const b = bench({ [A]: mdAsset("u1") }, { [A]: mdAsset("u1"), [B]: mdAsset("u2") });
    await synced(b);
    return finish(b);
  },

  /** Steady state: a local edit + add, a remote edit + delete, in one sync. */
  "sync-bidirectional": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2"), [C]: mdAsset("u3") };
    const b = bench(files, files);
    await synced(b);
    startRecording(b);
    await b.local.write(A, mdAsset("u1", "local edit"));
    await b.local.write("assets/d.md", mdAsset("u4", "local add"));
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "remote edit") }, "device B", [C]);
    await synced(b);
    return finish(b);
  },

  /** A local delete propagates as a deletion in the pushed tree. */
  "sync-local-delete": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, files);
    await synced(b);
    startRecording(b);
    await b.local.delete(B);
    await synced(b);
    return finish(b);
  },

  /** Both sides edit one asset in different regions: structured merge pushes. */
  "sync-structured-merge": async () => {
    const base = asset("u1", "Label", "base body");
    const b = bench({ [A]: base }, { [A]: base });
    await synced(b);
    startRecording(b);
    await b.local.write(A, asset("u1", "Label", "local body"));
    b.gh.commitDirect("main", { [A]: asset("u1", "Remote label", "base body") }, "device B");
    await synced(b);
    return finish(b);
  },

  /** Both sides edit the same region: the conflict is quarantined. */
  "sync-conflict-quarantine": async () => {
    const base = asset("u1", "Label", "base body");
    const b = bench({ [A]: base }, { [A]: base });
    await synced(b);
    startRecording(b);
    await b.local.write(A, asset("u1", "Label", "local body"));
    b.gh.commitDirect("main", { [A]: asset("u1", "Label", "remote body") }, "device B");
    const result = await b.engine.sync(b.gh.spec());
    expect(result.quarantinedCount).toBe(1);
    return finish(b);
  },

  /** Pull: the remote addition lands on disk, the local edit stays unpushed. */
  pull: async () => {
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files);
    await synced(b);
    startRecording(b);
    await b.local.write(A, mdAsset("u1", "local edit"));
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "remote add") }, "device B");
    const result = await b.engine.sync(b.gh.spec(), "pull");
    expect(result.pushedCount).toBe(0);
    return finish(b);
  },

  /** Push: the local edit goes out, the remote addition is deferred. */
  push: async () => {
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files);
    await synced(b);
    startRecording(b);
    await b.local.write(A, mdAsset("u1", "local edit"));
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "remote add") }, "device B");
    const result = await b.engine.sync(b.gh.spec(), "push");
    expect(result.pushedCount).toBe(1);
    return finish(b);
  },

  /** A concurrent push lands between the commit and the ref update (D16 retry). */
  "push-race-retry": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, files);
    await synced(b);
    startRecording(b);
    await b.local.write(A, mdAsset("u1", "local edit"));
    let raced = false;
    b.gh.onBeforePatch = () => {
      if (raced) return;
      raced = true;
      b.gh.commitDirect("main", { [B]: mdAsset("u2", "racing edit") }, "racer");
    };
    await synced(b);
    expect(raced).toBe(true);
    return finish(b);
  },

  /** Nothing changed on either side: the no-op fast path. */
  "sync-noop": async () => {
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files);
    await synced(b);
    startRecording(b);
    await synced(b);
    return finish(b);
  },

  /** File mode: binary attachments both ways (blob upload + byte read). */
  "sync-filespace-binary": async () => {
    const b = bench({ [IMG]: PNG_V1 }, { [IMG]: PNG_V1 });
    const spec = b.gh.spec("file");
    await synced(b, spec);
    startRecording(b);
    await b.local.writeBinary(IMG, PNG_V2);
    b.gh.commitDirect("main", { "attachments/other.pdf": new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xfe]) }, "device B");
    await synced(b, spec);
    return finish(b);
  },

  /** No recorded base, local copy = an earlier remote version (history walk). */
  "sync-history-base": async () => {
    const v1 = asset("u1", "Label", "version one");
    const v2 = asset("u1", "Label", "version two");
    const b = bench({ [A]: v1 }, { [A]: v1 });
    b.gh.commitDirect("main", { [A]: v2 }, "device B");
    startRecording(b);
    await synced(b);
    return finish(b);
  },

  /** Parity round after a sync, with pending changes on both sides. */
  parity: async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, files);
    await synced(b);
    startRecording(b);
    await b.local.write(A, mdAsset("u1", "pending local"));
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "pending remote") }, "device B");
    const validator = new ParityValidator({
      transport: b.transport,
      sha1: sha1Hex,
      localFilesFor: () => b.local,
      watermarks: b.watermarks,
      yaml: codec,
      now: () => "2026-12-04T00:00:00.000Z",
    });
    await validator.runRound([b.gh.spec()], { trigger: "standalone" });
    return finish(b);
  },

  /** Quarantine: list the open conflict, then resolve it by taking local. */
  "quarantine-resolve-local": async () => {
    const base = mdAsset("uid-1", "base body");
    const gh = new FakeGitHubRepo({ "alpha.md": base });
    const baseSha = gh.headSha();
    const baseTreeSha = gh.commits.get(baseSha)!.treeSha;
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
    const { transport, log } = recordTransport(gh.transport());
    const resolver = new QuarantineResolver({
      transport,
      watermarkStore: watermarks,
      localFilesFor: () => disk,
      sha1: sha1Hex,
    });
    const conflicts = await resolver.listOpenConflicts([spec]);
    expect(conflicts).toHaveLength(1);
    await resolver.resolve(spec, "alpha.md", { take: "local" });
    return { requests: [...log], watermarks: watermarkSnapshot(watermarks.records) };
  },

  /** Parked staleness: the remote moved past the parked watermark. */
  "parked-staleness": async () => {
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files);
    await synced(b);
    b.gh.commitDirect("main", { [B]: mdAsset("u2") }, "device B");
    startRecording(b);
    const verdict = await checkParkedStaleness(b.gh.spec(), {
      transport: b.transport,
      watermarks: b.watermarks,
    });
    expect(verdict.freshness).toBe("behind");
    return finish(b);
  },

  /**
   * The production keep-local path: a sync quarantines a conflict into the
   * conflict cache, the resolver queues the local choice into the outbox
   * (deferred mode, offline), the next sync flushes it — head read, then the
   * batch commit guarded by `expectedHeadSha`.
   */
  "quarantine-deferred-flush": async () => {
    const base = asset("u1", "Label", "base body");
    const b = bench({ [A]: base, [B]: mdAsset("u2") }, { [A]: base, [B]: mdAsset("u2") });
    await synced(b);
    startRecording(b);
    await b.local.write(A, asset("u1", "Label", "local body"));
    b.gh.commitDirect("main", { [A]: asset("u1", "Label", "remote body") }, "device B");
    expect((await b.engine.sync(b.gh.spec())).quarantinedCount).toBe(1);
    const resolved = await resolverOf(b).resolve(b.gh.spec(), A, { take: "local" });
    expect(resolved.awaitingPush).toBe(true);
    await synced(b);
    return finish(b);
  },

  /**
   * Same, but the remote edits the resolved path again before the flush: the
   * per-path TOCTOU check re-conflicts it instead of pushing over the change.
   */
  "quarantine-flush-path-moved": async () => {
    const base = asset("u1", "Label", "base body");
    const b = bench({ [A]: base, [B]: mdAsset("u2") }, { [A]: base, [B]: mdAsset("u2") });
    await synced(b);
    startRecording(b);
    await b.local.write(A, asset("u1", "Label", "local body"));
    b.gh.commitDirect("main", { [A]: asset("u1", "Label", "remote body") }, "device B");
    expect((await b.engine.sync(b.gh.spec())).quarantinedCount).toBe(1);
    await resolverOf(b).resolve(b.gh.spec(), A, { take: "local" });
    b.gh.commitDirect("main", { [A]: asset("u1", "Label", "remote body again") }, "device B again");
    await b.engine.sync(b.gh.spec());
    return finish(b);
  },

  /**
   * The flush's compare-and-swap fires: a concurrent commit (on ANOTHER path)
   * lands between the flush's head read and the commit chain's own ref read.
   * The chain refuses BEFORE any write — no tree, no commit, no PATCH — and
   * the whole batch stays queued.
   */
  "quarantine-flush-cas-refused": async () => {
    const base = asset("u1", "Label", "base body");
    const b = bench({ [A]: base, [B]: mdAsset("u2") }, { [A]: base, [B]: mdAsset("u2") });
    await synced(b);
    startRecording(b);
    await b.local.write(A, asset("u1", "Label", "local body"));
    b.gh.commitDirect("main", { [A]: asset("u1", "Label", "remote body") }, "device B");
    expect((await b.engine.sync(b.gh.spec())).quarantinedCount).toBe(1);
    await resolverOf(b).resolve(b.gh.spec(), A, { take: "local" });
    let first: number | undefined;
    let raced = false;
    b.gh.onGetRef = (n) => {
      first ??= n;
      if (n === first + 1 && !raced) {
        raced = true;
        b.gh.commitDirect("main", { [C]: mdAsset("u3", "racer") }, "racer");
      }
    };
    const result = await b.engine.sync(b.gh.spec());
    expect(raced).toBe(true);
    expect(result.warnings.join("\n")).toMatch(/outbox: batch push deferred for 1 resolution\(s\)/);
    expect(
      b.log.some((r) => r.body?.includes("resolved conflict") === true),
    ).toBe(false);
    // The keep-local choice is not lost: the whole batch stays queued.
    expect(await b.outbox.has(b.gh.spec().repoKey, A)).toBe(true);
    return finish(b);
  },

  /** Parity with ONE file edited on both sides: the semantic blob fetch runs. */
  "parity-semantic": async () => {
    const base = asset("u1", "Label", "base body");
    const b = bench({ [A]: base }, { [A]: base });
    await synced(b);
    startRecording(b);
    await b.local.write(A, asset("u1", "Label", "local body"));
    b.gh.commitDirect("main", { [A]: asset("u1", "Label", "remote body") }, "device B");
    const validator = new ParityValidator({
      transport: b.transport,
      sha1: sha1Hex,
      localFilesFor: () => b.local,
      watermarks: b.watermarks,
      yaml: codec,
      now: NOW,
    });
    await validator.runRound([b.gh.spec()], { trigger: "standalone" });
    return finish(b);
  },

  /**
   * The first head read is rate-limited (429, Retry-After: 0): the engine's
   * backoff retries it. Both attempts are on the wire, so both are recorded.
   */
  "sync-rate-limited-retry": async () => {
    let limited = false;
    const flaky = (t: RestCommitTransport): RestCommitTransport => async (req: RestCommitRequest) => {
      if (!limited && req.method === "GET" && req.url.includes("/git/refs/heads/")) {
        limited = true;
        throw enrichRateLimitError(
          new Error(`GitHub request GET ${req.url} → HTTP 429: rate limited`),
          (name) => (name.toLowerCase() === "retry-after" ? "0" : undefined),
        );
      }
      return t(req);
    };
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files, { backoff: { sleep: async () => {}, random: () => 0 } }, flaky);
    await synced(b);
    expect(limited).toBe(true);
    return finish(b);
  },
};

describe("ExoSync GitHub request sequence — golden recording, core layer", () => {
  const golden: GoldenFile | null = readGolden(FIXTURE);
  const recorded: GoldenFile = {
    requirement: GOLDEN_REQUIREMENT,
    layer: "core",
    scenarios: {},
  };

  Object.entries(scenarios).forEach(([name, run], i) => {
    it(`G${i + 1} ${name} @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 the request sequence and watermarks equal the golden recording`, async () => {
      const scenario = await run();
      expect(scenario.requests.length).toBeGreaterThan(0);
      recorded.scenarios[name] = scenario;
      if (goldenUpdateRequested()) return;
      const diff = describeScenarioDiff(name, scenario, golden?.scenarios[name]);
      if (diff !== null) throw new Error(diff);
    });
  });

  it(`G0 fixture @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 holds exactly the recorded scenarios, byte for byte`, () => {
    expect(Object.keys(recorded.scenarios).sort()).toEqual(Object.keys(scenarios).sort());
    finishGolden(FIXTURE, recorded);
  });
});
