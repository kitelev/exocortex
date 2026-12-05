/**
 * Host label of the watermark record (req bd51bdfc п. 11, RFC abf58840 §Ч3 —
 * «метка хоста пишется в запись водяного знака, по образцу spaceKind»).
 *
 * The sync key `owner/repo#main` carries no host. These axes prove: every
 * write of a non-GitHub spec carries the host (each write site of the engine
 * and of the quarantine resolver is driven by its own scenario, and a spying
 * store sees EVERY write, not only the last one); a GitHub spec writes no
 * such key (the golden recording of req f54823ff holds the bytes); a record
 * of another host is refused before the first request, never read as a base
 * by the resolver, the parity check or the parked-staleness check; deleting
 * the entry the refusal names lets the repo start over.
 *
 * The stand is FakeGitHubRepo: the label is about the RECORD, not about the
 * transport, so a spec labelled with a GitLab host over the GitHub fake is a
 * faithful stand for the engine's bookkeeping.
 */

import * as yaml from "js-yaml";

import {
  FileWatermarkStore,
  LocalConflictCacheStore,
  LocalOutboxStore,
  ParityValidator,
  QuarantineResolver,
  SyncEngine,
  checkParkedStaleness,
  type MergeLayerPort,
  type RestCommitRequest,
  type RestCommitTransport,
  type SyncEngineDeps,
  type SyncRepoSpec,
  type WatermarkFileIO,
  type WatermarkRecord,
  type YamlCodec,
} from "../../../../src";
import { classifySpaceDeclaration } from "../../../../src/services/sync/spaceSpecCore";
import {
  foreignWatermarkHost,
  labelWatermark,
} from "../../../../src/services/sync/watermarkHost";
import {
  FakeGitHubRepo,
  FakeLocalFiles,
  FakeWatermarkStore,
  alwaysMaterialized,
  mdAsset,
  sha1Hex,
} from "./fakeGitHub";

const R = "@req:bd51bdfc-273a-4ab2-824f-3fb8cbe9bd3f";
const GL = "gitlab.example.org";
const FILE = "assets/a.md";
const BASE = mdAsset("u1", "base body");
const LOC = "/vault/.obsidian/plugins/exocortex/exosync-watermarks.local.json";

const codec: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) => yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

/** Remembers EVERY record written, in order — a later write cannot hide an earlier one. */
class SpyWatermarkStore extends FakeWatermarkStore {
  readonly writes: WatermarkRecord[] = [];
  override async set(repoKey: string, record: WatermarkRecord): Promise<void> {
    this.writes.push(record);
    await super.set(repoKey, record);
  }
}

function memIO(): WatermarkFileIO {
  let content: string | null = null;
  return {
    async read(): Promise<string | null> {
      return content;
    },
    async writeAtomic(c: string): Promise<void> {
      content = c;
    },
  };
}

/** Counts every request; the stand answers them. */
function counted(inner: RestCommitTransport, log: string[]): RestCommitTransport {
  return async (req: RestCommitRequest) => {
    log.push(`${req.method} ${req.url}`);
    return inner(req);
  };
}

const forceQuarantine: MergeLayerPort = {
  resolve: async () => ({ action: "quarantine", reason: "unmergeable (test)" }),
};

function labelled(gh: FakeGitHubRepo, host = GL): SyncRepoSpec {
  return { ...gh.spec(), host };
}

function setup(
  initial: Record<string, string> = { [FILE]: BASE },
  overrides: Partial<SyncEngineDeps> = {},
) {
  const gh = new FakeGitHubRepo(initial);
  const disk = new FakeLocalFiles(initial);
  const watermarks = new SpyWatermarkStore();
  const requests: string[] = [];
  const cache = new LocalConflictCacheStore({ io: memIO() });
  const outbox = new LocalOutboxStore({ io: memIO() });
  const engine = new SyncEngine({
    transport: counted(gh.transport(), requests),
    watermarkStore: watermarks,
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => disk,
    sha1: sha1Hex,
    quarantine: cache,
    outbox,
    watermarkLocation: LOC,
    ...overrides,
  });
  const resolver = new QuarantineResolver({
    transport: gh.transport(),
    watermarkStore: watermarks,
    localFilesFor: () => disk,
    sha1: sha1Hex,
    conflictCache: cache,
  });
  return { gh, disk, watermarks, requests, engine, resolver, cache, outbox };
}

function expectAllLabelled(writes: WatermarkRecord[], host: string): void {
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.map((w) => w.host)).toEqual(writes.map(() => host));
}

describe("watermark host label (req bd51bdfc п. 11)", () => {
  it(`W1 ${R} the first sync of a non-GitHub repo (clean mount seed) writes the host into the record`, async () => {
    const s = setup();
    expect((await s.engine.sync(labelled(s.gh))).status).toBe("synced");
    expectAllLabelled(s.watermarks.writes, GL);
  });

  it(`W2 ${R} a steady push/pull cycle of a non-GitHub repo keeps the host on every record it writes`, async () => {
    const s = setup();
    await s.engine.sync(labelled(s.gh));
    s.watermarks.writes.length = 0;
    await s.disk.write(FILE, mdAsset("u1", "local edit"));
    s.gh.commitDirect("main", { "assets/b.md": mdAsset("u2", "remote add") }, "device B");
    expect((await s.engine.sync(labelled(s.gh))).status).toBe("synced");
    expect(s.gh.headFiles().get(FILE)).toBe(mdAsset("u1", "local edit"));
    expectAllLabelled(s.watermarks.writes, GL);
  });

  it(`W3 ${R} a pull-only mirror of a non-GitHub repo writes the host into the record`, async () => {
    const s = setup();
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "remote edit") }, "device B");
    const r = await s.engine.sync({ ...labelled(s.gh), pullOnly: true }, "pull");
    expect(r.status).toBe("synced");
    expectAllLabelled(s.watermarks.writes, GL);
  });

  it(`W4 ${R} the outbox flush of a resolved conflict writes the host into the snapped record`, async () => {
    const s = setup({ [FILE]: BASE }, { mergeLayer: forceQuarantine });
    const spec = labelled(s.gh);
    await s.engine.sync(spec);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "REMOTE") }, "device B");
    s.disk.files.set(FILE, mdAsset("u1", "LOCAL"));
    expect((await s.engine.sync(spec)).quarantinedCount).toBe(1);
    const resolver = new QuarantineResolver({
      transport: s.gh.transport(),
      watermarkStore: s.watermarks,
      localFilesFor: () => s.disk,
      sha1: sha1Hex,
      conflictCache: s.cache,
      outbox: s.outbox,
    });
    expect((await resolver.resolve(spec, FILE, { take: "local" })).awaitingPush).toBe(true);
    s.watermarks.writes.length = 0;
    // The flush pushes and snaps; the detect phase that follows converges
    // without a second write, so the flush's record is the one under test.
    const flush = await s.engine.sync(spec);
    expect(flush.outboxPushedCount).toBe(1);
    expectAllLabelled(s.watermarks.writes, GL);
  });

  it(`W5 ${R} the quarantine resolver writes the host into the record it snaps`, async () => {
    const s = setup({ [FILE]: BASE }, { mergeLayer: forceQuarantine });
    const spec = labelled(s.gh);
    await s.engine.sync(spec);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "REMOTE") }, "device B");
    s.disk.files.set(FILE, mdAsset("u1", "LOCAL"));
    expect((await s.engine.sync(spec)).quarantinedCount).toBe(1);
    s.watermarks.writes.length = 0;
    await s.resolver.resolve(spec, FILE, { take: "remote" });
    expectAllLabelled(s.watermarks.writes, GL);
  });

  it(`W6 ${R} a GitHub repo writes no host key in any of these paths (the records keep their bytes)`, async () => {
    const s = setup({ [FILE]: BASE }, { mergeLayer: forceQuarantine });
    const spec = s.gh.spec();
    await s.engine.sync(spec);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "REMOTE") }, "device B");
    s.disk.files.set(FILE, mdAsset("u1", "LOCAL"));
    await s.engine.sync(spec);
    await s.resolver.resolve(spec, FILE, { take: "remote" });
    await s.engine.sync({ ...spec, pullOnly: true }, "pull");
    expect(s.watermarks.writes.length).toBeGreaterThan(2);
    expect(s.watermarks.writes.filter((w) => "host" in w)).toEqual([]);
  });

  it(`W7 ${R} a record without the label read for a non-GitHub repo is refused before any request, naming both hosts, the key and the file to edit`, async () => {
    const s = setup();
    const spec = labelled(s.gh);
    await s.engine.sync(s.gh.spec()); // a GitHub-era record of the same key
    const before = s.watermarks.records.get(spec.repoKey);
    s.requests.length = 0;
    s.watermarks.writes.length = 0;

    const r = await s.engine.sync(spec);

    expect(r.status).toBe("error");
    expect(r.detail).toContain("written for host github.com");
    expect(r.detail).toContain(`now points at ${GL}`);
    expect(r.detail).toContain(`delete the "${spec.repoKey}" entry from ${LOC}`);
    expect(s.requests).toEqual([]);
    expect(s.watermarks.writes).toEqual([]);
    expect(s.watermarks.records.get(spec.repoKey)).toBe(before);
  });

  it(`W8 ${R} a record labelled with another host read for a GitHub repo is refused the same way`, async () => {
    const s = setup();
    const spec = s.gh.spec();
    await s.engine.sync(labelled(s.gh));
    s.requests.length = 0;
    const r = await s.engine.sync(spec);
    expect(r.status).toBe("error");
    expect(r.detail).toContain(`written for host ${GL}`);
    expect(r.detail).toContain("now points at github.com");
    expect(r.detail).not.toContain("no host label");
    expect(s.requests).toEqual([]);
  });

  it(`W9 ${R} deleting the entry the refusal names lets the repo start over on its host`, async () => {
    const s = setup();
    const spec = labelled(s.gh);
    await s.engine.sync(s.gh.spec());
    expect((await s.engine.sync(spec)).status).toBe("error");
    s.watermarks.records.delete(spec.repoKey);
    s.watermarks.writes.length = 0;
    expect((await s.engine.sync(spec)).status).toBe("synced");
    expectAllLabelled(s.watermarks.writes, GL);
  });

  it(`W10 ${R} without a configured location the refusal names the device watermark store`, async () => {
    const s = setup({ [FILE]: BASE }, { watermarkLocation: undefined });
    await s.engine.sync(s.gh.spec());
    const r = await s.engine.sync(labelled(s.gh));
    expect(r.detail).toContain("entry from the device watermark store and re-run");
  });

  it(`W11 ${R} a matching label is no refusal: the second sync of a labelled repo proceeds`, async () => {
    const s = setup();
    const spec = labelled(s.gh);
    await s.engine.sync(spec);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "remote edit") }, "device B");
    const r = await s.engine.sync(spec);
    expect(r.status).toBe("synced");
    expect(s.disk.files.get(FILE)).toBe(mdAsset("u1", "remote edit"));
  });

  it(`W12 ${R} the quarantine resolver does not take a record of another host as this repo's base: no conflict listed, nothing rewritten`, async () => {
    const s = setup({ [FILE]: BASE }, { mergeLayer: forceQuarantine });
    const gh = s.gh.spec();
    await s.engine.sync(gh);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "REMOTE") }, "device B");
    s.disk.files.set(FILE, mdAsset("u1", "LOCAL"));
    expect((await s.engine.sync(gh)).quarantinedCount).toBe(1);
    const spec = labelled(s.gh);
    const before = s.watermarks.records.get(spec.repoKey);
    expect(before?.pinnedPaths).toContain(FILE);
    s.watermarks.writes.length = 0;

    expect(await s.resolver.listOpenConflicts([spec])).toEqual([]);
    expect((await s.resolver.classifyPins([spec])).pinned).toEqual([]);
    // Control: the GitHub spec of the same key still sees its conflict.
    expect((await s.resolver.listOpenConflicts([gh])).map((c) => c.path)).toEqual([FILE]);
    expect(s.watermarks.writes).toEqual([]);
    expect(s.watermarks.records.get(spec.repoKey)).toBe(before);
  });

  function parityHarness() {
    const s = setup();
    const validator = new ParityValidator({
      transport: s.gh.transport(),
      sha1: sha1Hex,
      localFilesFor: () => s.disk,
      watermarks: s.watermarks,
      yaml: codec,
    });
    return { s, validator, spec: labelled(s.gh) };
  }

  it(`W13 ${R} parity reports a repo whose record was written for another host as having no watermark`, async () => {
    const { s, validator, spec } = parityHarness();
    await s.engine.sync(s.gh.spec());
    const round = await validator.runRound([spec], { trigger: "standalone" });
    expect(round.repos[0].status).toBe("no-watermark");
    // Control: the GitHub spec of the same key is checked against its base.
    const control = await validator.runRound([s.gh.spec()], { trigger: "standalone" });
    expect(control.repos[0].status).not.toBe("no-watermark");
  });

  it(`W19 ${R} parity names the host the record was written for`, async () => {
    const { s, validator, spec } = parityHarness();
    await s.engine.sync(s.gh.spec());
    const round = await validator.runRound([spec], { trigger: "standalone" });
    expect(round.repos[0].detail).toContain("written for host github.com");
    expect(round.repos[0].detail).toContain(`, not ${GL}`);
  });

  it(`W18 ${R} parity takes no conservation snapshot from a record of another host`, async () => {
    const { s, validator, spec } = parityHarness();
    await s.engine.sync(s.gh.spec());
    await s.disk.write(FILE, mdAsset("u1", "local edit"));
    expect((await validator.captureSnapshot([spec])).dirtyByRepo.size).toBe(0);
    // Control: the GitHub spec of the same key snapshots its dirty path.
    expect((await validator.captureSnapshot([s.gh.spec()])).dirtyByRepo.size).toBe(1);
  });

  const PARKED_SPEC: SyncRepoSpec = {
    owner: "o",
    repo: "r",
    branch: "main",
    repoKey: "o/r#main",
    localPath: "assetspaces/o/r",
    host: GL,
  };

  async function parked(requests: string[]) {
    const record: WatermarkRecord = { lastSyncedSha: "a".repeat(40), rootTreeSha: "c".repeat(40), files: [] };
    return checkParkedStaleness(PARKED_SPEC, {
      transport: async (req) => {
        requests.push(req.url);
        return { status: 200, json: { object: { sha: "b".repeat(40) } } };
      },
      watermarks: { get: async () => record },
    });
  }

  it(`W14 ${R} parked staleness of a record of another host is unknown and reads no head`, async () => {
    const requests: string[] = [];
    const verdict = await parked(requests);
    expect(verdict.freshness).toBe("unknown");
    expect(verdict.lastSyncedSha).toBeNull();
    expect(requests).toEqual([]);
  });

  it(`W20 ${R} parked staleness names the host the record was written for`, async () => {
    const verdict = await parked([]);
    expect(verdict.reason).toContain("written for host github.com");
    expect(verdict.reason).toContain(`, not ${GL}`);
  });

  it(`W15 ${R} the store keeps the label through a round trip and rejects a label that is not a non-empty string`, async () => {
    const store = new FileWatermarkStore(memIO());
    const ok: WatermarkRecord = { lastSyncedSha: "a".repeat(40), rootTreeSha: "c".repeat(40), files: [], host: GL };
    await store.set("o/r#main", ok);
    expect((await store.get("o/r#main"))?.host).toBe(GL);
    for (const bad of ["", 42, null, ["x"]]) {
      await store.set("o/r#main", { ...ok, host: bad as unknown as string });
      expect(await store.get("o/r#main")).toBeNull();
    }
    expect(await store.getAll()).toEqual({});
  });

  it(`W16 ${R} the classifier puts the host on a GitLab spec and none on a GitHub spec`, () => {
    const gitlab = classifySpaceDeclaration(
      {
        exo__Instance_class: ["[[73bd00e4-ccc0-4f3f-b20d-c4388c4588fb]]"],
        exo__AssetSpace_source: `https://${GL}/group/exoas-exo`,
        exo__AssetSpace_platform: "[[771b62a0-162f-43e7-bc2b-5496919f0970]]",
      },
      "registry/exo.md",
    );
    const github = classifySpaceDeclaration(
      {
        exo__Instance_class: ["[[73bd00e4-ccc0-4f3f-b20d-c4388c4588fb]]"],
        exo__AssetSpace_source: "https://github.com/kitelev/exoas-exo",
      },
      "registry/exo.md",
    );
    expect(gitlab.kind).toBe("candidate");
    expect(github.kind).toBe("candidate");
    if (gitlab.kind !== "candidate" || github.kind !== "candidate") return;
    expect(gitlab.candidate.spec.host).toBe(GL);
    expect("host" in github.candidate.spec).toBe(false);
  });

  it(`W17 ${R} the label helpers: absent label = github.com, a GitHub write drops a stray label, a matching record is returned as is`, () => {
    const rec: WatermarkRecord = { lastSyncedSha: "a", rootTreeSha: "b", files: [] };
    expect(foreignWatermarkHost({}, rec)).toBeNull();
    expect(foreignWatermarkHost({ host: GL }, rec)).toBe("github.com");
    expect(foreignWatermarkHost({}, { ...rec, host: GL })).toBe(GL);
    expect(foreignWatermarkHost({ host: GL }, null)).toBeNull();
    expect(labelWatermark({}, rec)).toBe(rec);
    expect("host" in labelWatermark({}, { ...rec, host: GL })).toBe(false);
    const gl = { ...rec, host: GL };
    expect(labelWatermark({ host: GL }, gl)).toBe(gl);
    expect(labelWatermark({ host: GL }, rec)).toEqual(gl);
  });

  // ── Review r1 M2: the refusal holds on every path, before every request ──

  it(`W21 ${R} a pull-only repo with a record of another host is refused before any request`, async () => {
    const s = setup();
    await s.engine.sync(s.gh.spec());
    s.requests.length = 0;
    const r = await s.engine.sync({ ...labelled(s.gh), pullOnly: true }, "pull");
    expect(r.status).toBe("error");
    expect(r.detail).toContain(`now points at ${GL}`);
    expect(s.requests).toEqual([]);
  });

  it(`W22 ${R} a queued outbox entry is not flushed to a repo whose record is of another host`, async () => {
    const s = setup({ [FILE]: BASE }, { mergeLayer: forceQuarantine });
    const gh = s.gh.spec();
    await s.engine.sync(gh);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "REMOTE") }, "device B");
    s.disk.files.set(FILE, mdAsset("u1", "LOCAL"));
    expect((await s.engine.sync(gh)).quarantinedCount).toBe(1);
    const resolver = new QuarantineResolver({
      transport: s.gh.transport(),
      watermarkStore: s.watermarks,
      localFilesFor: () => s.disk,
      sha1: sha1Hex,
      conflictCache: s.cache,
      outbox: s.outbox,
    });
    expect((await resolver.resolve(gh, FILE, { take: "local" })).awaitingPush).toBe(true);
    s.requests.length = 0;

    const r = await s.engine.sync(labelled(s.gh));

    expect(r.status).toBe("error");
    expect(r.outboxPushedCount ?? 0).toBe(0);
    expect(s.requests).toEqual([]);
    expect(await s.outbox.listForRepo(gh.repoKey)).toHaveLength(1);
  });

  it(`W23 ${R} a file-mode repo with a record of another host is refused before any request`, async () => {
    const s = setup({});
    await s.engine.sync(s.gh.spec("file"));
    s.requests.length = 0;
    const r = await s.engine.sync({ ...s.gh.spec("file"), host: GL });
    expect(r.status).toBe("error");
    expect(r.detail).toContain(`now points at ${GL}`);
    expect(s.requests).toEqual([]);
  });

  it(`W24 ${R} two GitLab hosts are two hosts: a record of gitlab.a is refused for a declaration on gitlab.b`, async () => {
    const s = setup();
    await s.engine.sync(labelled(s.gh, "gitlab.a.example"));
    s.requests.length = 0;
    const r = await s.engine.sync(labelled(s.gh, "gitlab.b.example"));
    expect(r.status).toBe("error");
    expect(r.detail).toContain("written for host gitlab.a.example, but the declaration now points at gitlab.b.example");
    expect(s.requests).toEqual([]);
  });

  /** A store another process writes into: from the n-th read on it hands back a record of `host`. */
  class FlipStore extends SpyWatermarkStore {
    reads = 0;
    constructor(
      private readonly flipAt: number,
      private readonly host: string | undefined,
    ) {
      super();
    }
    override async get(repoKey: string): Promise<WatermarkRecord | null> {
      this.reads++;
      const record = await super.get(repoKey);
      if (record === null || this.reads < this.flipAt) return record;
      const flipped: WatermarkRecord = { ...record };
      if (this.host === undefined) delete flipped.host;
      else flipped.host = this.host;
      return flipped;
    }
  }

  it(`W25 ${R} a record of another host written by another process after the guard is refused at the base read — never taken as a base`, async () => {
    const store = new FlipStore(Number.MAX_SAFE_INTEGER, undefined);
    const s = setup({ [FILE]: BASE }, { watermarkStore: store });
    const spec = labelled(s.gh);
    await s.engine.sync(spec);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "remote edit") }, "device B");
    // The guard's read sees this repo's record; the next read sees one of
    // github.com, as if the plugin wrote it in between.
    store.reads = 0;
    (store as unknown as { flipAt: number }).flipAt = 2;
    store.writes.length = 0;

    const r = await s.engine.sync(spec);

    expect(r.status).toBe("error");
    expect(r.detail).toContain(`now points at ${GL}`);
    expect(s.disk.files.get(FILE)).toBe(BASE);
    expect(store.writes).toEqual([]);
  });

  /** A queued resolution, then a sync whose flush snap (read 2) sees a record of github.com written by another process. */
  async function snapFlip(): Promise<{ store: FlipStore; r: Awaited<ReturnType<SyncEngine["sync"]>> }> {
    const store = new FlipStore(Number.MAX_SAFE_INTEGER, undefined);
    const s = setup({ [FILE]: BASE }, { watermarkStore: store, mergeLayer: forceQuarantine });
    const spec = labelled(s.gh);
    await s.engine.sync(spec);
    s.gh.commitDirect("main", { [FILE]: mdAsset("u1", "REMOTE") }, "device B");
    s.disk.files.set(FILE, mdAsset("u1", "LOCAL"));
    expect((await s.engine.sync(spec)).quarantinedCount).toBe(1);
    const resolver = new QuarantineResolver({
      transport: s.gh.transport(),
      watermarkStore: store,
      localFilesFor: () => s.disk,
      sha1: sha1Hex,
      conflictCache: s.cache,
      outbox: s.outbox,
    });
    expect((await resolver.resolve(spec, FILE, { take: "local" })).awaitingPush).toBe(true);
    // The guard (read 1) sees this repo's record; the flush's snap (read 2)
    // sees one of github.com written in between.
    store.reads = 0;
    (store as unknown as { flipAt: number }).flipAt = 2;
    store.writes.length = 0;
    const r = await s.engine.sync(spec);
    return { store, r };
  }

  it(`W26 ${R} the outbox snap never relabels a record of another host into this repo's base`, async () => {
    const { store } = await snapFlip();
    expect(store.writes).toEqual([]);
  });

  it(`W28 ${R} a refusal at the base read after a queued resolution was pushed says «before the base read» and counts the push`, async () => {
    const { r } = await snapFlip();
    expect(r.status).toBe("error");
    expect(r.outboxPushedCount).toBe(1);
    expect(r.detail).toContain("refusing before the base read");
    expect(r.detail).not.toContain("refusing before any request");
  });

  it(`W27 ${R} the refusal of a record without a label says it reads as github.com and that a GitLab sync before the label wrote such records too`, async () => {
    const s = setup();
    await s.engine.sync(s.gh.spec());
    const r = await s.engine.sync(labelled(s.gh));
    expect(r.detail).toContain("carries no host label and reads as github.com");
    expect(r.detail).toContain("by a GitLab sync too");
  });

  it(`W23b ${R} a pull-only FileSpace with a record of another host is refused before any request — the mirror never runs`, async () => {
    const s = setup({});
    await s.engine.sync(s.gh.spec("file"));
    s.requests.length = 0;
    const r = await s.engine.sync({ ...s.gh.spec("file"), host: GL, pullOnly: true }, "pull");
    expect(r.status).toBe("error");
    expect(r.detail).toContain(`now points at ${GL}`);
    expect(r.detail).toContain("refusing before any request");
    expect(s.requests).toEqual([]);
  });

  it(`W29 ${R} parity says a record without a label reads as github.com — a GitLab sync before the label wrote such records too`, async () => {
    const { s, validator, spec } = parityHarness();
    await s.engine.sync(s.gh.spec());
    const round = await validator.runRound([spec], { trigger: "standalone" });
    expect(round.repos[0].detail).toContain("carries no host label and reads as github.com");
  });

  it(`W31 ${R} parity's report of a LABELLED record of another host carries no «no host label» note`, async () => {
    const c = parityHarness();
    await c.s.engine.sync(labelled(c.s.gh, "gitlab.a.example"));
    const other = await c.validator.runRound([labelled(c.s.gh, "gitlab.b.example")], { trigger: "standalone" });
    expect(other.repos[0].detail).toContain("written for host gitlab.a.example, not gitlab.b.example");
    expect(other.repos[0].detail).not.toContain("no host label");
  });

  it(`W30 ${R} parked staleness says a record without a label reads as github.com; a labelled record of another host gets no such note`, async () => {
    const verdict = await parked([]);
    expect(verdict.reason).toContain("carries no host label and reads as github.com");
    const labelled = await checkParkedStaleness(PARKED_SPEC, {
      transport: async () => ({ status: 200, json: { object: { sha: "b".repeat(40) } } }),
      watermarks: {
        get: async () => ({ lastSyncedSha: "a".repeat(40), rootTreeSha: "c".repeat(40), files: [], host: "gitlab.a.example" }),
      },
    });
    expect(labelled.reason).toContain(`written for host gitlab.a.example, not ${GL}`);
    expect(labelled.reason).not.toContain("no host label");
  });
});
