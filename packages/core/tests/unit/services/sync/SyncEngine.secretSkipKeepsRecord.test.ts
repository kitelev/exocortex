/**
 * ems__Bug 4b159e4d — the main sync loop's R5 secret-scan record survives the
 * cycle that wrote it, and never stands in for a conflict record.
 *
 * A conflict is quarantined and its path pinned. On the next sync the merge
 * layer settles it cleanly, but the merged content carries a token: the R5
 * scan skips the file from the push and flushes a record with a REDACTED copy,
 * announcing «a redacted copy is quarantined». The same cycle clears the pin,
 * and `resolveClearedPins` used to close the path — dropping the record the
 * warning had just announced. Requirement 90220a12 item 3: a file with a token
 * is skipped from the push and goes to the quarantine with a masked copy.
 *
 * K1 — the record stays (production LocalConflictCacheStore), redacted.
 * K2 — control: a clean merge WITHOUT a token still closes the cleared pin.
 * K3 — exit: once the user removes the token, the next sync pushes the file;
 *      the path is not held back (no pin, no conflict).
 * K4 — one secret path and one clean path in the same cycle: only the secret
 *      one keeps its record, the clean one is closed.
 * K5 — two secret paths in the same cycle: both keep their records.
 * K6 — the secret records fail to persist: the cleared pin closes as before
 *      (no stale conflict record left behind on an unpinned path).
 * K7a-c — the R5 record holds no remote/base: when the path is pinned again by
 *      a run that writes nothing to the cache (`pull`), the resolver reads the
 *      live remote instead — classifyPins (a), loadConflict (b), take-remote
 *      writes it and never deletes the file (c).
 * K8 — control for the resolver filter: a GENUINE conflict record whose reason
 *      merely mentions "secret" is still read from the cache (offline).
 */

import { describe, expect, it } from "@jest/globals";
import {
  LocalConflictCacheStore,
  LocalOutboxStore,
  QuarantineResolver,
  SyncEngine,
  type MergeDecision,
  type QuarantineEntry,
  type QuarantinePort,
  type WatermarkFileIO,
} from "../../../../src";
import {
  FakeGitHubRepo,
  FakeLocalFiles,
  FakeWatermarkStore,
  alwaysMaterialized,
  mdAsset,
  sha1Hex,
} from "./fakeGitHub";

const REQ = "@req:90220a12-6e9a-43d6-b391-ee53edbc63b2";
const FILE_A = "assets/a.md";
const FILE_B = "assets/b.md";
/** Built at run time — no credential-shaped literal sits in the source. */
const PAT = `ghp_${"a1B2".repeat(10)}`;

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

/**
 * Real engine + production cache store; the first two syncs pin a conflict on
 * every path in `paths`. `failSecretFlush`: the sink refuses the R5 records.
 */
async function pinnedConflict(
  paths: string[] = [FILE_A],
  opts: { failSecretFlush?: boolean; conflictReason?: string } = {},
) {
  const base: Record<string, string> = {};
  paths.forEach((p, i) => (base[p] = mdAsset(`u${i + 1}`)));
  const gh = new FakeGitHubRepo({ ...base });
  const local = new FakeLocalFiles({ ...base });
  const watermarks = new FakeWatermarkStore();
  const cache = new LocalConflictCacheStore({ io: memIO() });
  const outbox = new LocalOutboxStore({ io: memIO() });
  const resolved: string[] = [];
  // Spy around the production store: every call reaches the real cache.
  const quarantine: QuarantinePort = {
    quarantine: (e) => cache.quarantine(e),
    quarantineAll: async (es: QuarantineEntry[]) => {
      if (opts.failSecretFlush && es.some((e) => e.reason.startsWith("secret-scan"))) {
        throw new Error("quarantine store unreachable");
      }
      await cache.quarantineAll(es);
    },
    markResolved: async (repoKey, path) => {
      resolved.push(path);
      await cache.markResolved(repoKey, path);
    },
  };
  const verdicts = new Map<string, MergeDecision>();
  const engine = new SyncEngine({
    transport: gh.transport(),
    watermarkStore: watermarks,
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => local,
    sha1: sha1Hex,
    mergeLayer: {
      resolve: async (input) =>
        verdicts.get(input.path) ?? {
          action: "quarantine",
          reason: opts.conflictReason ?? "overlap",
        },
    },
    quarantine,
    outbox,
  });
  const resolver = new QuarantineResolver({
    transport: gh.transport(),
    watermarkStore: watermarks,
    localFilesFor: () => local,
    sha1: sha1Hex,
    conflictCache: cache,
    outbox,
  });
  expect((await engine.sync(gh.spec())).status).toBe("synced");
  const remote: Record<string, string> = {};
  paths.forEach((p, i) => {
    remote[p] = mdAsset(`u${i + 1}`, "remote edit");
    local.files.set(p, mdAsset(`u${i + 1}`, "local edit"));
  });
  gh.commitDirect("main", remote, "B");
  expect((await engine.sync(gh.spec())).quarantinedCount).toBe(paths.length);
  const pins = () => watermarks.records.get(gh.spec().repoKey)?.pinnedPaths ?? [];
  for (const p of paths) expect(pins()).toContain(p);
  const record = (p: string) => cache.get(gh.spec().repoKey, p);
  return { gh, local, watermarks, cache, outbox, resolved, verdicts, engine, resolver, pins, record };
}

const withToken = (uid: string) => mdAsset(uid, `merged, token: ${PAT}`);

describe("SyncEngine — R5 record of a pinned path that merges cleanly (ems__Bug 4b159e4d)", () => {
  it(`K1 ${REQ} a clean merge carrying a token keeps its redacted quarantine record`, async () => {
    const s = await pinnedConflict();
    s.verdicts.set(FILE_A, { action: "use-merged", content: withToken("u1") });

    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    // The secret never reached the remote.
    for (const c of s.gh.headFiles().values()) expect(c).not.toContain(PAT);
    // The warning promises a quarantined redacted copy …
    expect(
      r.warnings.some((w) => w.includes(FILE_A) && w.includes("a redacted copy is quarantined")),
    ).toBe(true);
    // … and the record is there after the cycle: not closed by the cleared pin.
    expect(s.resolved).not.toContain(FILE_A);
    const record = await s.record(FILE_A);
    expect(record?.reason).toMatch(/^secret-scan \(R5\): detected/);
    expect(record?.localContent).toContain("[REDACTED:github-token]");
    expect(record?.localContent).not.toContain(PAT);
  });

  it(`K2 ${REQ} control: a clean merge without a token still closes the cleared pin`, async () => {
    const s = await pinnedConflict();
    const clean = mdAsset("u1", "merged, nothing secret");
    s.verdicts.set(FILE_A, { action: "use-merged", content: clean });

    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    expect(s.gh.headFiles().get(FILE_A)).toBe(clean);
    expect(s.resolved).toEqual([FILE_A]);
    expect(await s.record(FILE_A)).toBeNull();
  });

  it(`K3 ${REQ} exit: once the token is removed, the next sync pushes the file`, async () => {
    const s = await pinnedConflict();
    s.verdicts.set(FILE_A, { action: "use-merged", content: withToken("u1") });
    expect((await s.engine.sync(s.gh.spec())).status).toBe("synced");

    // The user removes the token from the file on disk.
    const cleaned = mdAsset("u1", "merged, token removed");
    s.local.files.set(FILE_A, cleaned);
    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    expect(s.gh.headFiles().get(FILE_A)).toBe(cleaned);
    expect(r.warnings.some((w) => w.includes("secret-scan"))).toBe(false);
    expect(r.quarantinedCount ?? 0).toBe(0);
    expect(s.pins()).not.toContain(FILE_A);
  });

  it(`K4 ${REQ} a secret path and a clean path in one cycle: only the secret one keeps its record`, async () => {
    const s = await pinnedConflict([FILE_A, FILE_B]);
    s.verdicts.set(FILE_A, { action: "use-merged", content: withToken("u1") });
    const clean = mdAsset("u2", "merged, nothing secret");
    s.verdicts.set(FILE_B, { action: "use-merged", content: clean });

    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    expect(s.gh.headFiles().get(FILE_B)).toBe(clean);
    expect(s.resolved).toEqual([FILE_B]);
    expect((await s.record(FILE_A))?.reason).toMatch(/^secret-scan \(R5\)/);
    expect(await s.record(FILE_B)).toBeNull();
  });

  it(`K5 ${REQ} two secret paths in one cycle: both keep their records`, async () => {
    const s = await pinnedConflict([FILE_A, FILE_B]);
    s.verdicts.set(FILE_A, { action: "use-merged", content: withToken("u1") });
    s.verdicts.set(FILE_B, { action: "use-merged", content: withToken("u2") });

    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    for (const c of s.gh.headFiles().values()) expect(c).not.toContain(PAT);
    expect(s.resolved).toEqual([]);
    expect((await s.record(FILE_A))?.reason).toMatch(/^secret-scan \(R5\)/);
    expect((await s.record(FILE_B))?.reason).toMatch(/^secret-scan \(R5\)/);
  });

  it(`K6 ${REQ} the R5 records fail to persist: the cleared pin closes as before`, async () => {
    const s = await pinnedConflict([FILE_A], { failSecretFlush: true });
    s.verdicts.set(FILE_A, { action: "use-merged", content: withToken("u1") });

    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    expect(r.warnings.some((w) => w.includes("quarantine sink failed"))).toBe(true);
    for (const c of s.gh.headFiles().values()) expect(c).not.toContain(PAT);
    // No stale «overlap» conflict record is left on the unpinned path.
    expect(s.resolved).toEqual([FILE_A]);
    expect(await s.record(FILE_A)).toBeNull();
  });

  /** K7 setup: R5 record kept, token removed + pushed, then pinned again by `pull`. */
  async function repinnedAfterR5() {
    const s = await pinnedConflict();
    s.verdicts.set(FILE_A, { action: "use-merged", content: withToken("u1") });
    expect((await s.engine.sync(s.gh.spec())).status).toBe("synced");
    // Token removed, file pushed; the R5 record stays in the cache.
    s.local.files.set(FILE_A, mdAsset("u1", "merged, token removed"));
    expect((await s.engine.sync(s.gh.spec())).status).toBe("synced");
    expect((await s.record(FILE_A))?.reason).toMatch(/^secret-scan \(R5\)/);
    // A new divergence synced with `pull`: the path is pinned again and
    // nothing is written to the cache.
    const remote2 = mdAsset("u1", "remote edit 2");
    s.gh.commitDirect("main", { [FILE_A]: remote2 }, "C");
    s.local.files.set(FILE_A, mdAsset("u1", "local edit 2"));
    await s.engine.sync(s.gh.spec(), "pull");
    expect(s.pins()).toContain(FILE_A);
    return { ...s, remote2 };
  }

  it(`K7a ${REQ} a later pin: classifyPins reports the live remote, not the R5 record`, async () => {
    const s = await repinnedAfterR5();
    const listed = (await s.resolver.classifyPins([s.gh.spec()])).conflicts;
    expect(listed.find((c) => c.path === FILE_A)?.hasRemote).toBe(true);
  });

  it(`K7b ${REQ} a later pin: loadConflict shows the live remote, not the R5 record`, async () => {
    const s = await repinnedAfterR5();
    const detail = await s.resolver.loadConflict(s.gh.spec(), FILE_A);
    expect(detail.remote).toBe(s.remote2);
  });

  it(`K7c ${REQ} a later pin: take-remote writes the live remote, never deletes the file`, async () => {
    const s = await repinnedAfterR5();
    const res = await s.resolver.resolve(s.gh.spec(), FILE_A, { take: "remote" });
    expect(res.resolvedTo).toBe("remote");
    expect(s.local.files.get(FILE_A)).toBe(s.remote2);
  });

  it(`K8 ${REQ} control: a genuine conflict record whose reason mentions "secret" is read from the cache offline`, async () => {
    const s = await pinnedConflict([FILE_A], {
      conflictReason: 'section "secrets": overlapping paragraph edits',
    });
    expect((await s.record(FILE_A))?.reason).toContain("secrets");
    // Offline: every remote call fails, so only the cache can answer.
    const offline = new QuarantineResolver({
      transport: async () => {
        throw new Error("offline (test)");
      },
      watermarkStore: s.watermarks,
      localFilesFor: () => s.local,
      sha1: sha1Hex,
      conflictCache: s.cache,
      outbox: s.outbox,
    });
    const detail = await offline.loadConflict(s.gh.spec(), FILE_A);
    expect(detail.remote).toBe(mdAsset("u1", "remote edit"));
  });
});
