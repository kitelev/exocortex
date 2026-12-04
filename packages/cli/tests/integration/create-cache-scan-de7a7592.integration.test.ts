/**
 * ems__Bug de7a7592 — `cli create` with a valid triple cache still read EVERY
 * file of the vault (75 964 on a vault-exodev clone, 2026-12-04), although
 * #4291 had narrowed its other scans. Two readers had no narrowing at all:
 *
 *   1. the class index (`ClassResolverService.buildIndex`) — `--class` given as
 *      a short name (`ems__Task`) read the frontmatter of every file to find one
 *      class definition;
 *   2. the sibling scan (`scanClassNeighbours`) — every `create` whose
 *      `exo__Asset_isDefinedBy` does not lead to a folder (absent, `!`-anchor,
 *      unresolvable) read every file to find the class's existing homes.
 *
 * #4291's axes could not see either: they all pass `--class <uid>` AND a
 * resolving `isDefinedBy`, the one form that runs neither reader.
 *
 * Driven end to end through the REAL `createCommand()` with a cache built by the
 * REAL `CacheManager`; reads are counted where they happen, in
 * `PlanningFsAdapter.readFile` ("the ONE place a vault file's text is read
 * during planning").
 *
 * Axes (machine key for the mutant driver — `D<N>`):
 *   D1  short-name `--class` + resolving anchor: the class index reads no ABox
 *   D2  uid `--class`, no anchor: the sibling scan reads no other class's files
 *   D3  short-name `--class`, no anchor: both narrowed, placement as without cache
 *   D4  placement with a cache == placement without one (uid form, no anchor)
 *   D5  a sibling that names the class by LABEL still counts under `--class <uid>`
 *   D6  a converter-SKIPPED sibling still counts (the cache cannot judge it)
 *   D7  a legacy label-named class definition (found by its basename) resolves, narrowed
 *   D8  two definitions of one name: the same one wins as in the full scan
 *   D9  a converter-SKIPPED class definition resolves, narrowed
 *   D10 an unknown short name fails with the same text as without a cache
 *   D11 a vault changed after the cache was written: both readers scan fully, same output
 *   D12 the inbox refusal names the same homes and counts with and without a cache
 *   D13 a class named by a file name with a SPACE: resolved and its sibling counted, narrowed
 *
 * Revert-verify: mutants in `create-cache-scan-de7a7592.{create,helpers,resolver}.spec.json`.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import fs from "fs-extra";
import path from "path";
import os from "os";
import { realpathSync } from "fs";
import { createCommand } from "../../src/commands/create.js";
import { CacheManager } from "../../src/cache/CacheManager.js";
import { PlanningFsAdapter } from "../../src/adapters/PlanningFsAdapter.js";

// Real metaclass / property-metaclass uids (UID-canon TBox, CLAUDE.md).
const CLASS_CLASS = "8619c4fc-64f1-4869-b17e-e34186cacca9"; // exo__Class
const CLASS_PROPERTY = "38277bfa-d7f9-4a75-b856-b23276ab0db3"; // exo__Property
const CLASS_ONTOLOGY = "829b9b3b-6fc3-4276-be6a-27d3398c012e"; // exo__Ontology

const ONTO = "de7a0000-0000-4000-8000-000000000001";
const CLASS_EFFORT = "de7a0000-0000-4000-8000-000000000002"; // ems__Effort
const CLASS_TASK = "de7a0000-0000-4000-8000-000000000003"; // ems__Task ⊂ ems__Effort
const CLASS_STATUS = "de7a0000-0000-4000-8000-000000000004"; // ems__EffortStatus
const STATUS_BACKLOG = "de7a0000-0000-4000-8000-000000000005"; // ems__EffortStatusBacklog
const PROP_ISDEFINEDBY = "de7a0000-0000-4000-8000-000000000006"; // exo__Asset_isDefinedBy
const CLASS_NOTE = "de7a0000-0000-4000-8000-000000000007"; // zz__Note — the noise class
const CLASS_TWIN_A = "de7a0000-0000-4000-8000-000000000008"; // zz__Twin, a-twin (walks FIRST)
const CLASS_TWIN_B = "de7a0000-0000-4000-8000-000000000009"; // zz__Twin, b-twin (walks LAST — wins)
const CLASS_LEGACY = "de7a0000-0000-4000-8000-00000000000a"; // tbox/zz__Legacy.md, no label
const CLASS_SKIPPED = "de7a0000-0000-4000-8000-00000000000b"; // zz__Skipped, converter-skipped
const CLASS_SPACED = "de7a0000-0000-4000-8000-00000000000c"; // tbox/Legacy Note.md, no label
const SIB_SPACED = "de7a0000-0000-4000-8000-000000000106"; // spaced-home/, [[Legacy Note]]

const SIB_UID_FORM = "de7a0000-0000-4000-8000-000000000101"; // home/, [[CLASS_TASK]]
const SIB_LABEL_FORM = "de7a0000-0000-4000-8000-000000000102"; // home/, [[ems__Task]]
const SIB_SKIPPED = "de7a0000-0000-4000-8000-000000000103"; // home/, converter-skipped
const DECOY_A = "de7a0000-0000-4000-8000-000000000104"; // decoy/
const DECOY_B = "de7a0000-0000-4000-8000-000000000105"; // decoy/

const NOISE_COUNT = 12;
const noiseUid = (i: number): string =>
  `de7a0000-0000-4000-8000-0000000002${String(i).padStart(2, "0")}`;

interface Run {
  stdout: string;
  stderr: string;
  errors: string[];
  exitCode: number | null;
  /** Vault-relative paths whose TEXT the planning phase read. */
  reads: string[];
}

describe("ems__Bug de7a7592 create narrows the class index and the sibling scan by the cache", () => {
  const roots: string[] = [];
  let stdoutChunks: string[] = [];
  let stderrChunks: string[] = [];
  let consoleErrorSpy: ReturnType<typeof jest.spyOn>;
  let exitCodes: number[] = [];
  let readSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    stdoutChunks = [];
    stderrChunks = [];
    exitCodes = [];
    const writeTo = (sink: string[]) =>
      ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
        sink.push(String(chunk));
        const done =
          typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        if (typeof done === "function") (done as () => void)();
        return true;
      }) as unknown as typeof process.stdout.write;
    jest.spyOn(process.stdout, "write").mockImplementation(writeTo(stdoutChunks));
    jest.spyOn(process.stderr, "write").mockImplementation(writeTo(stderrChunks));
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
      return undefined as never;
    }) as never);
    readSpy = jest.spyOn(PlanningFsAdapter.prototype, "readFile");
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const root of roots.splice(0)) fs.removeSync(root);
  });

  // ── fixture ───────────────────────────────────────────────────────────────

  function write(root: string, rel: string, text: string): void {
    const file = path.join(root, rel);
    fs.ensureDirSync(path.dirname(file));
    fs.writeFileSync(file, text);
  }

  function asset(root: string, rel: string, uid: string, frontmatter: string): void {
    write(root, path.join(rel, `${uid}.md`), `---\nexo__Asset_uid: ${uid}\n${frontmatter}---\n`);
  }

  /** `exo__Asset_updatedAt` present but empty: the converter commits NOTHING for the file (#2997). */
  const SKIP = "exo__Asset_updatedAt:\n";

  /**
   * A TBox of a handful of files; two homes of `ems__Task` whose sizes decide
   * placement — `home/` (3) beats `decoy/` (2), and losing ANY one `home/`
   * sibling ties them, which the lexicographic tie-break hands to `decoy/`;
   * and noise of another class that no axis may read once the cache is valid.
   */
  function buildVault(): string {
    const root = fs.mkdtempSync(path.join(realpathSync(os.tmpdir()), "exo-de7a7592-"));
    roots.push(root);

    // The metaclass itself: the class index learns what a class definition is
    // from the file labelled `exo__Class` (no metaclass uid is hardcoded).
    asset(root, "tbox", CLASS_CLASS, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: exo__Class\n`);
    asset(root, "tbox", ONTO, `exo__Instance_class:\n  - "[[${CLASS_ONTOLOGY}]]"\nexo__Asset_label: onto-de7a7592\n`);
    asset(root, "tbox", CLASS_EFFORT, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: ems__Effort\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", CLASS_TASK, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Class_superClass:\n  - "[[${CLASS_EFFORT}]]"\nexo__Asset_label: ems__Task\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", CLASS_STATUS, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: ems__EffortStatus\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", STATUS_BACKLOG, `exo__Instance_class:\n  - "[[${CLASS_STATUS}]]"\nexo__Asset_label: ems__EffortStatusBacklog\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", PROP_ISDEFINEDBY, `exo__Instance_class:\n  - "[[${CLASS_PROPERTY}]]"\nexo__Asset_label: exo__Asset_isDefinedBy\nexo__Property_domain:\n  - "[[${CLASS_CLASS}]]"\nexo__Property_range:\n  - "[[${CLASS_ONTOLOGY}]]"\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", CLASS_NOTE, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: zz__Note\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);

    // D8: two definitions of ONE short name. `a-twin` walks before `b-twin`,
    // and the full index keeps the LAST one written — `b-twin`.
    asset(root, "tbox/a-twin", CLASS_TWIN_A, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: zz__Twin\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox/b-twin", CLASS_TWIN_B, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: zz__Twin\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);

    // D7: a legacy LABEL-NAMED definition whose label differs from its name.
    // The index keys it by BOTH, and the cache knows only the label — so only
    // the basename clause can make the file a candidate for `--class zz__Legacy`.
    // (Without a label it would not test that clause: the converter then
    // writes the basename as the label — measured 2026-12-04.)
    write(root, "tbox/zz__Legacy.md", `---\nexo__Asset_uid: ${CLASS_LEGACY}\nexo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: Legacy class (old name)\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);

    // D13: a legacy label-named definition whose NAME has a space, and its one
    // instance naming it by that name (the cache holds that reference as the
    // literal `[[Legacy Note]]`).
    write(root, "tbox/Legacy Note.md", `---\nexo__Asset_uid: ${CLASS_SPACED}\nexo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "spaced-home", SIB_SPACED, `exo__Instance_class:\n  - "[[Legacy Note]]"\nexo__Asset_label: spaced sibling\n`);

    // D9: a definition the converter skips — the cache knows nothing about it.
    asset(root, "tbox", CLASS_SKIPPED, `exo__Instance_class:\n  - "[[${CLASS_CLASS}]]"\nexo__Asset_label: zz__Skipped\n${SKIP}`);

    // The two homes of ems__Task. No `isDefinedBy` on the siblings: a create
    // without one is placed by the siblings sharing that (empty) anchor.
    asset(root, "home", SIB_UID_FORM, `exo__Instance_class:\n  - "[[${CLASS_TASK}]]"\nexo__Asset_label: home sibling by uid\n`);
    // D5: names the class by LABEL — under `--class <uid>` only the label read
    // from the class's own definition makes it a sibling.
    asset(root, "home", SIB_LABEL_FORM, `exo__Instance_class:\n  - "[[ems__Task]]"\nexo__Asset_label: home sibling by label\n`);
    // D6: skipped by the converter — the cache cannot say it is a sibling.
    asset(root, "home", SIB_SKIPPED, `exo__Instance_class:\n  - "[[${CLASS_TASK}]]"\nexo__Asset_label: home sibling skipped\n${SKIP}`);
    asset(root, "decoy", DECOY_A, `exo__Instance_class:\n  - "[[${CLASS_TASK}]]"\nexo__Asset_label: decoy a\n`);
    asset(root, "decoy", DECOY_B, `exo__Instance_class:\n  - "[[${CLASS_TASK}]]"\nexo__Asset_label: decoy b\n`);

    // Noise: what a real vault is mostly made of — instances of OTHER classes.
    for (let i = 0; i < NOISE_COUNT; i++) {
      asset(root, "noise", noiseUid(i), `exo__Instance_class:\n  - "[[${CLASS_NOTE}]]"\nexo__Asset_label: noise ${i}\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    }
    return root;
  }

  const homePaths = [SIB_UID_FORM, SIB_LABEL_FORM, SIB_SKIPPED].map((u) => `home/${u}.md`);

  async function indexVault(root: string): Promise<void> {
    await new CacheManager(root).buildCache();
  }

  async function runCreate(root: string, args: string[]): Promise<Run> {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    exitCodes.length = 0;
    consoleErrorSpy.mockClear();
    readSpy.mockClear();
    await createCommand().parseAsync(["node", "create", ...args, "--vault", root]);
    return {
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      errors: consoleErrorSpy.mock.calls.map((c: unknown[]) => String(c[0])),
      exitCode: exitCodes.length > 0 ? exitCodes[0] : null,
      reads: readSpy.mock.calls.map((c: unknown[]) => String(c[0]).replace(/\\/g, "/")),
    };
  }

  const args = (cls: string, extra: string[] = []): string[] => [
    "--class",
    cls,
    "--label",
    "probe de7a7592",
    "--dry-run",
    ...extra,
  ];
  const anchored = ["--property", `exo__Asset_isDefinedBy=[[${ONTO}]]`];

  /** Everything a run printed, with the fields that legitimately differ masked. */
  const output = (r: Run): string =>
    [r.stdout, r.stderr, ...r.errors]
      .join("\n")
      .replace(/(createdAt|updatedAt): \S+/g, "$1: <TS>")
      .replace(/exo__Asset_uid: [0-9a-f-]{36}/g, "exo__Asset_uid: <UID>")
      .replace(/"uuid":"[0-9a-f-]{36}"/g, '"uuid":"<UID>"')
      .replace(/\/[0-9a-f-]{36}\.md/g, "/<UID>.md");

  const abox = (r: Run): string[] =>
    [...new Set(r.reads)].filter((p) => p.startsWith("noise/"));

  /** Where the dry run would put the asset, read off its own preview. */
  const placedIn = (r: Run): string | undefined =>
    output(r).match(/\b(spaced-home|home|decoy|01 Inbox|tbox)\/<UID>\.md/)?.[1];

  // ── axes ──────────────────────────────────────────────────────────────────

  it("D1 a short-name --class with a resolving anchor reads no ABox file", async () => {
    const root = buildVault();
    await indexVault(root);

    const run = await runCreate(root, args("ems__Task", anchored));
    expect(run.exitCode).toBeNull();
    expect(abox(run)).toEqual([]);
    // The anchor placed the asset, so no sibling scan ran: the siblings the
    // cache knows about are not read. (The converter-skipped one is — the
    // cache cannot say what it is, so it stays a candidate of every lookup.)
    expect(run.reads).not.toContain(`home/${SIB_UID_FORM}.md`);
    expect(run.reads).not.toContain(`home/${SIB_LABEL_FORM}.md`);
    // Non-vacuous: the class index did read the definition it resolved.
    expect(run.reads).toContain(`tbox/${CLASS_TASK}.md`);
    expect(output(run)).toContain(`[[${CLASS_TASK}]]`);
  });

  it("D2 a uid --class with no anchor reads the class's siblings and no other class's files", async () => {
    const root = buildVault();
    await indexVault(root);

    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.exitCode).toBeNull();
    expect(abox(run)).toEqual([]);
    for (const p of homePaths) expect(run.reads).toContain(p);
    expect(placedIn(run)).toBe("home");
  });

  it("D3 a short-name --class with no anchor narrows both readers, placement unchanged", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    const a = await runCreate(cold, args("ems__Task"));
    const b = await runCreate(warm, args("ems__Task"));
    expect(a.exitCode).toBeNull();
    expect(b.exitCode).toBeNull();
    expect(abox(a).length).toBe(NOISE_COUNT); // the cold path is the full walk
    expect(abox(b)).toEqual([]);
    expect(placedIn(a)).toBe("home");
    expect(output(b)).toBe(output(a));
  });

  it("D4 placement with a cache equals placement without one (uid form, no anchor)", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    const a = await runCreate(cold, args(CLASS_TASK));
    const b = await runCreate(warm, args(CLASS_TASK));
    expect(placedIn(a)).toBe("home");
    expect(output(b)).toBe(output(a));
  });

  it("D5 a sibling naming the class by LABEL still counts under --class <uid>", async () => {
    const root = buildVault();
    await indexVault(root);

    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.reads).toContain(`home/${SIB_LABEL_FORM}.md`);
    // Without it `home/` has 2 like `decoy/`, and the tie goes to `decoy/`.
    expect(placedIn(run)).toBe("home");
  });

  it("D6 a converter-skipped sibling still counts", async () => {
    const root = buildVault();
    await indexVault(root);

    const index = await new CacheManager(root).assetLookupIndex();
    expect(index!.unknownPaths).toContain(`home/${SIB_SKIPPED}.md`);
    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.reads).toContain(`home/${SIB_SKIPPED}.md`);
    expect(placedIn(run)).toBe("home");
  });

  it("D7 a legacy label-named class definition resolves by its basename, narrowed", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    const a = await runCreate(cold, args("zz__Legacy", anchored));
    const b = await runCreate(warm, args("zz__Legacy", anchored));
    expect(a.exitCode).toBeNull();
    expect(output(a)).toContain(`[[${CLASS_LEGACY}]]`);
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D8 two definitions of one name: the same one wins as in the full scan", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    const a = await runCreate(cold, args("zz__Twin", anchored));
    const b = await runCreate(warm, args("zz__Twin", anchored));
    expect(output(a)).toContain(`[[${CLASS_TWIN_B}]]`);
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D9 a converter-skipped class definition resolves, narrowed", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    const a = await runCreate(cold, args("zz__Skipped", anchored));
    const b = await runCreate(warm, args("zz__Skipped", anchored));
    expect(output(a)).toContain(`[[${CLASS_SKIPPED}]]`);
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D10 an unknown short name fails with the same text as without a cache", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    const a = await runCreate(cold, args("zz__Nowhere", anchored));
    const b = await runCreate(warm, args("zz__Nowhere", anchored));
    expect(output(a)).toContain("Class 'zz__Nowhere' not found");
    // The list of available classes comes from the full index on both paths.
    expect(output(a)).toContain("ems__Task");
    expect(output(b)).toBe(output(a));
    expect(b.exitCode).toBe(a.exitCode);
  });

  it("D11 a vault changed after the cache was written: both readers scan fully, same output", async () => {
    const cold = buildVault();
    const stale = buildVault();
    await indexVault(stale);
    for (const root of [cold, stale]) {
      asset(root, "noise", "de7a0000-0000-4000-8000-0000000009ff", `exo__Instance_class:\n  - "[[${CLASS_NOTE}]]"\nexo__Asset_label: late arrival\n`);
    }

    const a = await runCreate(cold, args("ems__Task"));
    const b = await runCreate(stale, args("ems__Task"));
    expect(abox(b).length).toBe(NOISE_COUNT + 1);
    expect(output(b)).toBe(output(a));
  });

  it("D12 the inbox refusal names the same homes and counts with and without a cache", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    // zz__Note's instances all carry an anchor, so a create WITHOUT one has no
    // same-anchor sibling and is refused — the refusal lists the homes.
    const a = await runCreate(cold, args("zz__Note"));
    const b = await runCreate(warm, args("zz__Note"));
    expect(output(a)).toContain("CO_LOCATION_FAIL_OPEN_REFUSED");
    expect(output(a)).toContain(`noise (${NOISE_COUNT})`);
    expect(output(b)).toBe(output(a));
    expect(b.exitCode).toBe(a.exitCode);
  });

  it("D13 a sibling naming a class whose file name has a space still counts", async () => {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);

    const a = await runCreate(cold, args("Legacy Note"));
    const b = await runCreate(warm, args("Legacy Note"));
    // Its only sibling decides the home; lose it and the class has no home at
    // all, so the asset falls to the inbox.
    expect(placedIn(a)).toBe("spaced-home");
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });
});
