/**
 * ems__Bug 4b159e4d — the main sync loop's R5 secret-scan record survives the
 * cycle that wrote it.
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
 */

import { describe, expect, it } from "@jest/globals";
import {
  LocalConflictCacheStore,
  SyncEngine,
  type MergeDecision,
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

/** Real engine + production cache store; the first two syncs pin a conflict. */
async function pinnedConflict() {
  const gh = new FakeGitHubRepo({ [FILE_A]: mdAsset("u1") });
  const local = new FakeLocalFiles({ [FILE_A]: mdAsset("u1") });
  const watermarks = new FakeWatermarkStore();
  const cache = new LocalConflictCacheStore({ io: memIO() });
  const resolved: string[] = [];
  // Spy around the production store: every call reaches the real cache.
  const quarantine: QuarantinePort = {
    quarantine: (e) => cache.quarantine(e),
    quarantineAll: (es) => cache.quarantineAll(es),
    markResolved: async (repoKey, path) => {
      resolved.push(path);
      await cache.markResolved(repoKey, path);
    },
  };
  const box: { verdict: MergeDecision } = {
    verdict: { action: "quarantine", reason: "overlap" },
  };
  const engine = new SyncEngine({
    transport: gh.transport(),
    watermarkStore: watermarks,
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => local,
    sha1: sha1Hex,
    mergeLayer: { resolve: async () => box.verdict },
    quarantine,
  });
  expect((await engine.sync(gh.spec())).status).toBe("synced");
  gh.commitDirect("main", { [FILE_A]: mdAsset("u1", "remote edit") }, "B");
  local.files.set(FILE_A, mdAsset("u1", "local edit"));
  expect((await engine.sync(gh.spec())).quarantinedCount).toBe(1);
  expect(watermarks.records.get(gh.spec().repoKey)?.pinnedPaths).toContain(FILE_A);
  return { gh, local, watermarks, cache, resolved, box, engine };
}

describe("SyncEngine — R5 record of a pinned path that merges cleanly (ems__Bug 4b159e4d)", () => {
  it(`K1 ${REQ} a clean merge carrying a token keeps its redacted quarantine record`, async () => {
    const s = await pinnedConflict();
    s.box.verdict = { action: "use-merged", content: mdAsset("u1", `merged, token: ${PAT}`) };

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
    const record = await s.cache.get(s.gh.spec().repoKey, FILE_A);
    expect(record?.reason).toMatch(/^secret-scan \(R5\)/);
    expect(record?.localContent).toContain("[REDACTED:github-token]");
    expect(record?.localContent).not.toContain(PAT);
  });

  it(`K2 ${REQ} control: a clean merge without a token still closes the cleared pin`, async () => {
    const s = await pinnedConflict();
    const clean = mdAsset("u1", "merged, nothing secret");
    s.box.verdict = { action: "use-merged", content: clean };

    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    expect(s.gh.headFiles().get(FILE_A)).toBe(clean);
    expect(s.resolved).toEqual([FILE_A]);
    expect(await s.cache.get(s.gh.spec().repoKey, FILE_A)).toBeNull();
  });

  it(`K3 ${REQ} exit: once the token is removed, the next sync pushes the file`, async () => {
    const s = await pinnedConflict();
    s.box.verdict = { action: "use-merged", content: mdAsset("u1", `merged, token: ${PAT}`) };
    expect((await s.engine.sync(s.gh.spec())).status).toBe("synced");

    // The user removes the token from the file on disk.
    const cleaned = mdAsset("u1", "merged, token removed");
    s.local.files.set(FILE_A, cleaned);
    const r = await s.engine.sync(s.gh.spec());

    expect(r.status).toBe("synced");
    expect(s.gh.headFiles().get(FILE_A)).toBe(cleaned);
    expect(r.warnings.some((w) => w.includes("secret-scan"))).toBe(false);
    expect(r.quarantinedCount ?? 0).toBe(0);
    expect(s.watermarks.records.get(s.gh.spec().repoKey)?.pinnedPaths ?? []).not.toContain(FILE_A);
  });
});
