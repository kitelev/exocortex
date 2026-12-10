/**
 * req c0810b83 — the parity harness and pull-only repos.
 *
 *  - V1: the plugin's POST-SYNC round snapshots dirty paths before the sync
 *    and flags an edit that «survived nowhere» as an M1 conservation
 *    violation. A pull-only mirror erases local edits BY CONTRACT, so for a
 *    pull-only repo that detector must stay silent — otherwise every pull
 *    that undoes a substitution would be journalled as a lost edit.
 *  - V2: every report of a pull-only repo carries `pullOnly: true` (also when
 *    the check itself errors); an ordinary repo's report has no such key.
 */

import { describe, expect, it } from "@jest/globals";
import * as yaml from "js-yaml";
import {
  ParityValidator,
  SyncEngine,
  type SyncRepoSpec,
  type YamlCodec,
} from "../../../../src";
import {
  FakeGitHubRepo,
  FakeLocalFiles,
  FakeWatermarkStore,
  alwaysMaterialized,
  mdAsset,
  sha1Hex,
} from "./fakeGitHub";

const codec: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) =>
    yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

const FILE = "assets/a.md";
const BASE = mdAsset("u1", "canonical");
const INJECTED = mdAsset("u1", "INJECTED");

function setup() {
  const gh = new FakeGitHubRepo({ [FILE]: BASE });
  const local = new FakeLocalFiles({ [FILE]: BASE });
  const watermarks = new FakeWatermarkStore();
  const engine = new SyncEngine({
    transport: gh.transport(),
    watermarkStore: watermarks,
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => local,
    sha1: sha1Hex,
  });
  const validator = new ParityValidator({
    transport: gh.transport(),
    sha1: sha1Hex,
    localFilesFor: () => local,
    watermarks,
    yaml: codec,
    now: () => "2026-10-09T00:00:00.000Z",
  });
  const pullOnly: SyncRepoSpec = { ...gh.spec(), pullOnly: true };
  return { gh, local, watermarks, engine, validator, spec: gh.spec(), pullOnly };
}

describe("ParityValidator × pull-only repos (req c0810b83)", () => {
  it("V1 @req:c0810b83-8554-403e-bff0-d341c7d90926 a post-sync round does not report the mirror's overwrite of a local edit as a lost edit", async () => {
    const h = setup();
    await h.engine.sync(h.spec); // bootstrap the watermark (disk == remote)
    h.local.files.set(FILE, INJECTED);
    const snapshot = await h.validator.captureSnapshot([h.pullOnly]);
    expect(snapshot.dirtyByRepo.get(h.spec.repoKey)?.has(FILE)).toBe(true);
    const r = await h.engine.sync(h.pullOnly, "pull");
    expect(h.local.files.get(FILE)).toBe(BASE);
    const round = await h.validator.runRound([h.pullOnly], {
      trigger: "post-sync",
      snapshot,
      syncResults: [r],
    });
    expect(round.repos[0].status).toBe("checked");
    expect(round.m1Total).toBe(0);
    expect(round.repos[0].m1Violations).toEqual([]);
  });

  it("V2 @req:c0810b83-8554-403e-bff0-d341c7d90926 every report of a pull-only repo carries pullOnly: true, an ordinary one does not", async () => {
    const h = setup();
    await h.engine.sync(h.spec);
    const marked = await h.validator.runRound([h.pullOnly], { trigger: "standalone" });
    expect(marked.repos[0].pullOnly).toBe(true);
    const plain = await h.validator.runRound([h.spec], { trigger: "standalone" });
    expect(plain.repos[0]).not.toHaveProperty("pullOnly");
    const failing = new ParityValidator({
      transport: async () => {
        throw new Error("GitHub request GET url → HTTP 401: Bad credentials");
      },
      sha1: sha1Hex,
      localFilesFor: () => h.local,
      watermarks: h.watermarks,
      yaml: codec,
    });
    const errored = await failing.runRound([h.pullOnly], { trigger: "standalone" });
    expect(errored.repos[0].status).toBe("auth-required");
    expect(errored.repos[0].pullOnly).toBe(true);
  });
  it("V3 ems__Bug a1666e2b: a local delete in a pull-only repo is not promised to propagate — the next pull restores the file", async () => {
    const h = setup();
    await h.engine.sync(h.spec); // bootstrap the watermark (disk == remote)
    h.local.files.delete(FILE);
    const ro = await h.validator.runRound([h.pullOnly], { trigger: "standalone" });
    const d = ro.repos[0].discrepancies;
    expect(d).toMatchObject([
      { path: FILE, presence: "remote-only", cls: "deferred-local-delete" },
    ]);
    expect(d[0].detail).toMatch(/pull-only/);
    expect(d[0].detail).toMatch(/next pull restores the file/);
    expect(d[0].detail).not.toMatch(/propagates/);
    // the class and the round verdict are unchanged — only the text differs
    expect(ro.ok).toBe(false);
    // control: an ordinary repo keeps the propagate wording byte-for-byte
    const rw = await h.validator.runRound([h.spec], { trigger: "standalone" });
    expect(rw.repos[0].discrepancies[0].detail).toBe(
      "locally deleted; the delete propagates on the next sync (#3476) — escalates if it survives a converged round",
    );
    // and the promise in the pull-only text is true: a pull brings the file back
    await h.engine.sync(h.pullOnly, "pull");
    expect(h.local.files.get(FILE)).toBe(BASE);
  });
});
