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
 * The placement fixture: `home/` holds one sibling of ems__Task per reference
 * form the cache can lose (7), `decoy/` one fewer (6). Losing ANY `home/`
 * sibling ties them, and the lexicographic tie-break hands the asset to
 * `decoy/` — so every form is load-bearing for the placement axes. Placement
 * is asserted ONLY by D2/D3/D4; each form axis asserts that its input has the
 * intended form and that the file is read. Were the form axes to assert the
 * placement too, every lost sibling would redden all of them through the tie
 * and the mutant matrix could not tell the forms apart.
 *
 * Axes (machine key for the mutant driver — `D<N>`):
 *   D1  short-name `--class` + resolving anchor: the class index reads no ABox
 *   D2  uid `--class`, no anchor: the sibling scan reads no other class's files, placement as without cache
 *   D3  short-name `--class`, no anchor: both narrowed, placement as without cache
 *   D4  placement with a cache == placement without one (uid form, no anchor)
 *   D5  a sibling that names the class by LABEL still counts under `--class <uid>`
 *   D6  a converter-SKIPPED sibling still counts (the cache cannot judge it) — by placement:
 *       the creation gate reads such files anyway, so "it was read" proves nothing
 *   D7  a legacy label-named class definition (found by its basename) resolves, narrowed
 *   D8  two definitions of one name: the same one wins as in the full scan
 *   D9  a converter-SKIPPED class definition resolves, narrowed
 *   D10 an unknown short name fails with the same text as without a cache
 *   D11 a vault changed after the cache was written: both readers scan fully, same output
 *   D12 the inbox refusal names the same homes and counts with and without a cache
 *   D13 a class named by a file name with a SPACE: resolved and its sibling counted, narrowed
 *   D14 a legacy `[[exo__Class]]` definition before a UID-canon one: the UID-canon one wins
 *   D15 `scanClassNeighbours` reads only the candidates it is given (direct call)
 *   D16 `ClassResolverService.resolve` reads only what `narrow` names (direct call)
 *   D17 a sibling `[[uid|alias]]` whose alias names no asset still counts (PR #4684 review)
 *   D18 a SYMLINKED sibling — absent from the cache — still counts (PR #4684 review)
 *   D19 an Exo 0.0.3-format sibling — whose entry has no class triple — still counts
 *   D20 the LAST definition of a name in Exo 0.0.3 format still wins, narrowed
 *   D21 an upper-case uid `--class` with upper-case sibling references (PR #4684 review)
 *   D22 the narrowed answer for a name is computed once per resolver (create-batch)
 *   D23 a sibling whose alias lands in a W3C namespace (`skos__Concept`) still counts
 *   D24 `[[uid]]` of a label-named definition — cached as the literal, uid inside — still counts
 *   D25 an instance of another class cached as a LITERAL is not read
 *   D26 a skipped definition (no uid in the cache) referenced by its UPPER-case uid: its label still admits the sibling
 *   D27 an instance of another class cached as a FILE IRI is not read
 *   D28 `[[<UPPER-CASE UID>]]` cached as a file IRI (lower-case path) still counts under `--class <UPPER-CASE UID>`
 *   D29 a definition whose own frontmatter writes its uid in UPPER case is still found by that uid
 *   D30 `[[uid]]` resolved by FILE NAME to a file declaring another uid: that file's label still admits the sibling
 *   D31 a `<uid>.old.md` backup next to the declaring file — the walk is sorted per directory, so
 *       the backup is reached last and gives the cached label: that label still admits the sibling
 *   D32 a vault changed after the cache was written: the sibling scan stops trusting the cache (PR #4684 review r2)
 *   D33 a class defined through the `ims__Class` metaclass resolves narrowed, reading no ABox
 *   D34 a LABEL-named definition (found only by its declared uid): its label still admits a label-form sibling
 *   D35 the same, the definition skipped by the converter (reached as an unvouched file)
 *   D36 a file named by the uid BELOW a directory link (the cache walk follows it, the glob does not)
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
import { scanClassNeighbours } from "../../src/executors/folderRepairHelpers.js";
import { ClassResolverService } from "../../src/services/ClassResolverService.js";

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
const CLASS_LEGACY = "de7a0000-0000-4000-8000-00000000000a"; // tbox/zz__Legacy.md, label differs
const CLASS_SKIPPED = "de7a0000-0000-4000-8000-00000000000b"; // zz__Skipped, converter-skipped
const CLASS_SPACED = "de7a0000-0000-4000-8000-00000000000c"; // tbox/Legacy Note.md, no label
const CLASS_MIXED_A = "de7a0000-0000-4000-8000-00000000000d"; // zz__Mixed, legacy [[exo__Class]] (FIRST)
const CLASS_MIXED_B = "de7a0000-0000-4000-8000-00000000000e"; // zz__Mixed, UID-canon (LAST — wins)
const CLASS_EXO_A = "de7a0000-0000-4000-8000-00000000000f"; // zz__Exo, plain (FIRST)
const CLASS_EXO_B = "de7a0000-0000-4000-8000-000000000010"; // zz__Exo, Exo 0.0.3 format (LAST — wins)
const CLASS_UPPER = "de7a0000-0000-4000-8000-0000000000aa"; // zz__Upper, referenced in upper case
const CLASS_UPPER_ARG = CLASS_UPPER.toUpperCase();
const CLASS_UPPER2 = "de7a0000-0000-4000-8000-0000000000bb"; // zz__Upper2 — frontmatter uid in UPPER case
const SIB_UPPER2 = "de7a0000-0000-4000-8000-000000000110"; // upper2-home/, [[CLASS_UPPER2 upper-case]]
const CLASS_HUMAN = "de7a0000-0000-4000-8000-000000000011"; // uid-named, human label ⇒ file IRI
const CLASS_HUMAN_ARG = CLASS_HUMAN.toUpperCase();
const CLASS_LONE = "de7a0000-0000-4000-8000-000000000013"; // zz__Lone — one sibling, converter-skipped
const CLASS_P2 = "de7a0000-0000-4000-8000-000000000014"; // file NAME of zz__Ptwo; the file declares P2_DECLARED
const P2_DECLARED = "de7a0000-0000-4000-8000-000000000015";
const SIB_P2 = "de7a0000-0000-4000-8000-000000000111"; // p2-home/, [[CLASS_P2]]
const CLASS_STALE = "de7a0000-0000-4000-8000-000000000018"; // zz__Stale
const SIB_STALE = "de7a0000-0000-4000-8000-000000000112"; // shome/, [[CLASS_STALE]]
const staleUid = (i: number): string => `de7a0000-0000-4000-8000-0000000005${String(i).padStart(2, "0")}`;
const STALE_COUNT = 4; // snoise/: other-class instances until D32 rewrites them
const IMS_META = "de7a0000-0000-4000-8000-000000000019"; // labelled ims__Class
const CLASS_IMS = "de7a0000-0000-4000-8000-00000000001a"; // zz__Ims, typed by IMS_META
const CLASS_NAMED = "de7a0000-0000-4000-8000-00000000001b"; // tbox/zz__Named.md, label zz__Labelled
const SIB_NAMED = "de7a0000-0000-4000-8000-000000000113"; // labelled-home/, [[zz__Labelled]]
const CLASS_SKIPNAMED = "de7a0000-0000-4000-8000-00000000001c"; // tbox/zz__SkipNamed.md, skipped, label zz__SkipLabel
const SIB_SKIPNAMED = "de7a0000-0000-4000-8000-000000000114"; // skiplabel-home/, [[zz__SkipLabel]]
const SKIPLABEL_NAMESAKE = "de7a0000-0000-4000-8000-000000000115"; // misc/, NOT a class, labelled zz__SkipLabel
const CLASS_BAK = "de7a0000-0000-4000-8000-00000000001d"; // tbox/<uid>.md zz__Bnew + tbox/<uid>.old.md zz__Bold
const SIB_BAK = "de7a0000-0000-4000-8000-000000000116"; // bhome/, [[CLASS_BAK]]
const CLASS_DEEP = "de7a0000-0000-4000-8000-00000000001e"; // ext/deep/<uid>.md (behind a directory link)
const SIB_DEEP = "de7a0000-0000-4000-8000-000000000117"; // xhome/, [[CLASS_DEEP]]
const SIB_LONE = "de7a0000-0000-4000-8000-00000000010f"; // lone-home/, skipped by the converter
const SIB_HUMAN = "de7a0000-0000-4000-8000-00000000010e"; // human-home/, [[CLASS_HUMAN_ARG]]
const OTHER_LITERAL = "other-forms/de7a0000-0000-4000-8000-000000000401.md";
const OTHER_FILE_IRI = "other-forms/de7a0000-0000-4000-8000-000000000402.md";

const SIB_UID_FORM = "de7a0000-0000-4000-8000-000000000101"; // home/, [[CLASS_TASK]]
const SIB_LABEL_FORM = "de7a0000-0000-4000-8000-000000000102"; // home/, [[ems__Task]]
const SIB_SKIPPED = "de7a0000-0000-4000-8000-000000000103"; // home/, converter-skipped
const SIB_ALIAS_TYPO = "de7a0000-0000-4000-8000-000000000104"; // home/, [[CLASS_TASK|ems__Tsak]]
const SIB_EXO003 = "de7a0000-0000-4000-8000-000000000105"; // home/, Exo 0.0.3 format
const SIB_LINKED = "home/linked-sibling.md"; // home/, a symlink to a file outside the vault
const SIB_ALIAS_W3C = "de7a0000-0000-4000-8000-000000000109"; // home/, [[CLASS_TASK|skos__Concept]]
const SIB_SPACED = "de7a0000-0000-4000-8000-000000000106"; // spaced-home/, [[Legacy Note]]
const SIB_UPPER = "de7a0000-0000-4000-8000-000000000107"; // upper-home/, [[CLASS_UPPER_ARG]]
const SIB_LEGACY = "de7a0000-0000-4000-8000-00000000010a"; // legacy-home/, [[CLASS_LEGACY]]
const SIB_SKIPPED_CLASS = "de7a0000-0000-4000-8000-00000000010c"; // skipped-home/, [[CLASS_SKIPPED upper-case]]
const SKIPPED_NAMESAKE = "de7a0000-0000-4000-8000-00000000010d"; // misc/, NOT a class, labelled zz__Skipped
const DECOYS = 6; // one fewer than the seven `home/` siblings

const NOISE_COUNT = 12;
const noiseUid = (i: number): string =>
  `de7a0000-0000-4000-8000-0000000002${String(i).padStart(2, "0")}`;
const decoyUid = (i: number): string =>
  `de7a0000-0000-4000-8000-0000000003${String(i).padStart(2, "0")}`;

interface Run {
  stdout: string;
  stderr: string;
  errors: string[];
  exitCode: number | null;
  /** Vault-relative paths whose TEXT the planning phase read. */
  reads: string[];
}

describe("ems__Bug de7a7592 create narrows the class index and the sibling scan by the cache", () => {
  // Most axes build two vaults, a cache and two creates. Under a loaded machine
  // (load average ~50, measured 2026-12-04) one of them ran past jest's 5 s
  // default during a mutant run; a hang guard, not a speed limit.
  jest.setTimeout(30_000);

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
  /** The Exo 0.0.3 marker: the converter keeps only a filename triple for such a note. */
  const EXO003 = "metadata: namespace\nuri: https://example.org/ns#\n";
  const cls = (ref: string): string => `exo__Instance_class:\n  - "[[${ref}]]"\n`;

  function buildVault(): string {
    const root = fs.mkdtempSync(path.join(realpathSync(os.tmpdir()), "exo-de7a7592-"));
    roots.push(root);

    // The metaclass itself: the class index learns what a class definition is
    // from the file labelled `exo__Class` (no metaclass uid is hardcoded).
    asset(root, "tbox", CLASS_CLASS, `${cls(CLASS_CLASS)}exo__Asset_label: exo__Class\n`);
    asset(root, "tbox", ONTO, `${cls(CLASS_ONTOLOGY)}exo__Asset_label: onto-de7a7592\n`);
    asset(root, "tbox", CLASS_EFFORT, `${cls(CLASS_CLASS)}exo__Asset_label: ems__Effort\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", CLASS_TASK, `${cls(CLASS_CLASS)}exo__Class_superClass:\n  - "[[${CLASS_EFFORT}]]"\nexo__Asset_label: ems__Task\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", CLASS_STATUS, `${cls(CLASS_CLASS)}exo__Asset_label: ems__EffortStatus\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", STATUS_BACKLOG, `${cls(CLASS_STATUS)}exo__Asset_label: ems__EffortStatusBacklog\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", PROP_ISDEFINEDBY, `${cls(CLASS_PROPERTY)}exo__Asset_label: exo__Asset_isDefinedBy\nexo__Property_domain:\n  - "[[${CLASS_CLASS}]]"\nexo__Property_range:\n  - "[[${CLASS_ONTOLOGY}]]"\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", CLASS_NOTE, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Note\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);

    // D8: two definitions of ONE short name. `a-twin` walks before `b-twin`,
    // and the full index keeps the LAST one written — `b-twin`.
    asset(root, "tbox/a-twin", CLASS_TWIN_A, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Twin\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox/b-twin", CLASS_TWIN_B, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Twin\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);

    // D14: the FIRST definition of zz__Mixed names its metaclass the legacy way
    // (`[[exo__Class]]`, recognised by text); the LAST one by uid, recognised
    // only through the `exo__Class` definition. Without that file among the
    // candidates the narrowed index sees only the first — and answers it.
    asset(root, "tbox/a-mixed", CLASS_MIXED_A, `${cls("exo__Class")}exo__Asset_label: zz__Mixed\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox/b-mixed", CLASS_MIXED_B, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Mixed\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);

    // D20: two definitions of zz__Exo, the LAST in Exo 0.0.3 format — its cache
    // entry holds only a filename, so no label lookup names it.
    asset(root, "tbox/a-exo", CLASS_EXO_A, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Exo\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox/b-exo", CLASS_EXO_B, `${EXO003}${cls(CLASS_CLASS)}exo__Asset_label: zz__Exo\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);

    // D7: a legacy LABEL-NAMED definition whose label differs from its name.
    // The index keys it by BOTH, and the cache knows only the label — so only
    // the basename clause can make the file a candidate for `--class zz__Legacy`.
    // (Without a label it would not test that clause: the converter then
    // writes the basename as the label — measured 2026-12-04.)
    write(root, "tbox/zz__Legacy.md", `---\nexo__Asset_uid: ${CLASS_LEGACY}\n${cls(CLASS_CLASS)}exo__Asset_label: Legacy class (old name)\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    // D24: its one instance references it by uid. The link resolver finds a
    // label-named file by its NAME, not its uid, so the cache keeps the literal
    // `[[uid]]` (measured 2026-12-04; a symbolic `zz#Legacy` was expected).
    asset(root, "legacy-home", SIB_LEGACY, `${cls(CLASS_LEGACY)}exo__Asset_label: legacy sibling\n`);

    // D13: a legacy label-named definition whose NAME has a space, and its one
    // instance naming it by that name (the cache holds that reference as the
    // literal `[[Legacy Note]]`).
    write(root, "tbox/Legacy Note.md", `---\nexo__Asset_uid: ${CLASS_SPACED}\n${cls(CLASS_CLASS)}exo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "spaced-home", SIB_SPACED, `${cls("Legacy Note")}exo__Asset_label: spaced sibling\n`);

    // D9: a definition the converter skips — the cache knows nothing about it.
    asset(root, "tbox", CLASS_SKIPPED, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Skipped\n${SKIP}`);
    // D26: its one sibling names it by the UPPER-case uid (cached `zz#Skipped`,
    // from the definition's label), and an unrelated asset carries that label,
    // so only the label read from the definition itself admits it — and the
    // definition is reached as an unvouched file, not by a uid lookup.
    asset(root, "skipped-home", SIB_SKIPPED_CLASS, `${cls(CLASS_SKIPPED.toUpperCase())}exo__Asset_label: skipped-class sibling\n`);
    asset(root, "misc", SKIPPED_NAMESAKE, `${cls(CLASS_EFFORT)}exo__Asset_label: zz__Skipped\n`);

    // D21: a class whose siblings reference it by the UPPER-CASE uid.
    asset(root, "tbox", CLASS_UPPER, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Upper\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    // D29: the same, but the definition's own frontmatter writes the uid in
    // UPPER case too (file name lower-case).
    write(root, `tbox/${CLASS_UPPER2}.md`, `---\nexo__Asset_uid: ${CLASS_UPPER2.toUpperCase()}\n${cls(CLASS_CLASS)}exo__Asset_label: zz__Upper2\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "upper2-home", SIB_UPPER2, `${cls(CLASS_UPPER2.toUpperCase())}exo__Asset_label: upper2 sibling\n`);
    asset(root, "upper-home", SIB_UPPER, `${cls(CLASS_UPPER_ARG)}exo__Asset_label: upper sibling\n`);

    // The two homes of ems__Task. No `isDefinedBy` on the siblings: a create
    // without one is placed by the siblings sharing that (empty) anchor.
    asset(root, "home", SIB_UID_FORM, `${cls(CLASS_TASK)}exo__Asset_label: home sibling by uid\n`);
    // D5: names the class by LABEL — under `--class <uid>` only the label read
    // from the class's own definition makes it a sibling.
    asset(root, "home", SIB_LABEL_FORM, `${cls("ems__Task")}exo__Asset_label: home sibling by label\n`);
    // D6: skipped by the converter — the cache cannot say it is a sibling.
    asset(root, "home", SIB_SKIPPED, `${cls(CLASS_TASK)}exo__Asset_label: home sibling skipped\n${SKIP}`);
    // D17: an alias naming no asset — the cache holds `…/ems#Tsak`, no uid.
    asset(root, "home", SIB_ALIAS_TYPO, `${cls(`${CLASS_TASK}|ems__Tsak`)}exo__Asset_label: home sibling with a typo alias\n`);
    // D23: an alias in a namespace with an external IRI — the cache holds the
    // W3C IRI `…/skos/core#Concept`, no uid and no exocortex namespace.
    asset(root, "home", SIB_ALIAS_W3C, `${cls(`${CLASS_TASK}|skos__Concept`)}exo__Asset_label: home sibling with a W3C alias\n`);
    // D19: Exo 0.0.3 format — its cache entry holds no class triple at all.
    asset(root, "home", SIB_EXO003, `${EXO003}${cls(CLASS_TASK)}exo__Asset_label: home sibling exo003\n`);
    // D18: a symlink to a file outside the vault. The CLI's glob lists it; the
    // cache walk does not, so the cache has no entry for it.
    const outside = fs.mkdtempSync(path.join(realpathSync(os.tmpdir()), "exo-de7a7592-out-"));
    roots.push(outside);
    write(outside, "ext.md", `---\nexo__Asset_uid: de7a0000-0000-4000-8000-000000000108\n${cls(CLASS_TASK)}exo__Asset_label: linked sibling\n---\n`);
    fs.symlinkSync(path.join(outside, "ext.md"), path.join(root, SIB_LINKED));
    for (let i = 0; i < DECOYS; i++) {
      asset(root, "decoy", decoyUid(i), `${cls(CLASS_TASK)}exo__Asset_label: decoy ${i}\n`);
    }

    // D25: other classes whose instances the cache holds in the two rare forms —
    // the literal `[[Other Kind]]` (label-named definition) and the file IRI
    // (uid-named definition with a human label).
    write(root, "tbox/Other Kind.md", `---\nexo__Asset_uid: de7a0000-0000-4000-8000-000000000012\n${cls(CLASS_CLASS)}exo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "tbox", CLASS_HUMAN, `${cls(CLASS_CLASS)}exo__Asset_label: Human kind\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "other-forms", "de7a0000-0000-4000-8000-000000000401", `${cls("Other Kind")}exo__Asset_label: other kind 1\n`);
    asset(root, "other-forms", "de7a0000-0000-4000-8000-000000000402", `${cls(CLASS_HUMAN)}exo__Asset_label: human kind 1\n`);
    // D28: an instance of that class referencing it by the UPPER-case uid.
    asset(root, "human-home", SIB_HUMAN, `${cls(CLASS_HUMAN_ARG)}exo__Asset_label: human sibling\n`);

    // D6: a class whose ONLY sibling the converter skips — its home is decided by
    // a file the cache knows nothing about.
    asset(root, "tbox", CLASS_LONE, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Lone\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "lone-home", SIB_LONE, `${cls(CLASS_LONE)}exo__Asset_label: lone sibling\n${SKIP}`);

    // D30: the file NAMED by zz__Ptwo's uid declares a different uid. The
    // converter resolves `[[<CLASS_P2>]]` by file name and takes this file's
    // label (`zz#Ptwo`); no file declares CLASS_P2, so only reading the file
    // named by the uid gives the label.
    write(root, `tbox/${CLASS_P2}.md`, `---\nexo__Asset_uid: ${P2_DECLARED}\n${cls(CLASS_CLASS)}exo__Asset_label: zz__Ptwo\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "p2-home", SIB_P2, `${cls(CLASS_P2)}exo__Asset_label: p2 sibling\n`);

    // D32: zz__Stale has one sibling in shome/; D32 turns the snoise/ files
    // into its siblings AFTER the cache is written.
    asset(root, "tbox", CLASS_STALE, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Stale\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "shome", SIB_STALE, `${cls(CLASS_STALE)}exo__Asset_label: stale-class sibling\n`);
    for (let i = 0; i < STALE_COUNT; i++) {
      asset(root, "snoise", staleUid(i), `${cls(CLASS_EFFORT)}exo__Asset_label: snoise ${i}\n`);
    }

    // D33: a metaclass labelled `ims__Class` and a class defined through it.
    asset(root, "tbox", IMS_META, `${cls(CLASS_CLASS)}exo__Asset_label: ims__Class\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    asset(root, "tbox", CLASS_IMS, `${cls(IMS_META)}exo__Asset_label: zz__Ims\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);

    // D34: a label-named definition — no file is NAMED by its uid, so only its
    // declared uid leads to it — and a sibling naming the class by its label.
    write(root, "tbox/zz__Named.md", `---\nexo__Asset_uid: ${CLASS_NAMED}\n${cls(CLASS_CLASS)}exo__Asset_label: zz__Labelled\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "labelled-home", SIB_NAMED, `${cls("zz__Labelled")}exo__Asset_label: labelled sibling\n`);
    // D35: the same shape, the definition skipped by the converter; an unrelated
    // asset carries the label so the cache knows it.
    write(root, "tbox/zz__SkipNamed.md", `---\nexo__Asset_uid: ${CLASS_SKIPNAMED}\n${cls(CLASS_CLASS)}exo__Asset_label: zz__SkipLabel\n${SKIP}---\n`);
    asset(root, "skiplabel-home", SIB_SKIPNAMED, `${cls("zz__SkipLabel")}exo__Asset_label: skiplabel sibling\n`);
    asset(root, "misc", SKIPLABEL_NAMESAKE, `${cls(CLASS_EFFORT)}exo__Asset_label: zz__SkipLabel\n`);

    // D31: a backup of zz__Bnew's definition, named `<uid>.old.md`, declaring
    // another uid. The walk sorts each directory, so the backup comes after
    // `<uid>.md`, wins the uid index, and its label is what the cache holds.
    asset(root, "tbox", CLASS_BAK, `${cls(CLASS_CLASS)}exo__Asset_label: zz__Bnew\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    write(root, `tbox/${CLASS_BAK}.old.md`, `---\nexo__Asset_uid: de7a0000-0000-4000-8000-00000000001f\n${cls(CLASS_CLASS)}exo__Asset_label: zz__Bold\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "bhome", SIB_BAK, `${cls(CLASS_BAK)}exo__Asset_label: backup-class sibling\n`);

    // D36: the file named by CLASS_DEEP sits two levels below a directory
    // link (`ext -> <outside>`); the cache walk follows the link to any depth,
    // the glob one level only. It declares another uid; a visible label-named
    // file declares CLASS_DEEP so the class is found at all.
    const outsideDeep = fs.mkdtempSync(path.join(realpathSync(os.tmpdir()), "exo-de7a7592-deep-"));
    roots.push(outsideDeep);
    write(outsideDeep, `deep/${CLASS_DEEP}.md`, `---\nexo__Asset_uid: de7a0000-0000-4000-8000-000000000020\n${cls(CLASS_CLASS)}exo__Asset_label: zz__Px\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    fs.symlinkSync(outsideDeep, path.join(root, "ext"));
    write(root, "tbox/zz__Xdecl.md", `---\nexo__Asset_uid: ${CLASS_DEEP}\n${cls(CLASS_CLASS)}exo__Asset_label: Deep class declared here\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n---\n`);
    asset(root, "xhome", SIB_DEEP, `${cls(CLASS_DEEP)}exo__Asset_label: deep-class sibling\n`);

    // Noise: what a real vault is mostly made of — instances of OTHER classes.
    for (let i = 0; i < NOISE_COUNT; i++) {
      asset(root, "noise", noiseUid(i), `${cls(CLASS_NOTE)}exo__Asset_label: noise ${i}\nexo__Asset_isDefinedBy: "[[${ONTO}]]"\n`);
    }
    return root;
  }

  /** The file IRI the converter emits for a vault-relative path. */
  const vaultIri = (rel: string): string => `obsidian://vault/${rel.split("/").map(encodeURIComponent).join("/")}`;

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
  const otherForms = (r: Run): string[] =>
    [...new Set(r.reads)].filter((p) => p.startsWith("other-forms/"));

  /** Where the dry run would put the asset, read off its own preview. */
  const placedIn = (r: Run): string | undefined =>
    output(r).match(/\b(xhome|bhome|skiplabel-home|labelled-home|snoise|shome|p2-home|upper2-home|lone-home|human-home|skipped-home|legacy-home|upper-home|spaced-home|home|decoy|01 Inbox|tbox)\/<UID>\.md/)?.[1];

  /** Cold (no cache) and warm (valid cache) runs of the same create. */
  async function coldWarm(createArgs: string[]): Promise<{ a: Run; b: Run; warm: string }> {
    const cold = buildVault();
    const warm = buildVault();
    await indexVault(warm);
    return { a: await runCreate(cold, createArgs), b: await runCreate(warm, createArgs), warm };
  }

  // ── axes ──────────────────────────────────────────────────────────────────

  it("D1 a short-name --class with a resolving anchor reads no ABox file", async () => {
    const root = buildVault();
    await indexVault(root);

    const run = await runCreate(root, args("ems__Task", anchored));
    expect(run.exitCode).toBeNull();
    expect(abox(run)).toEqual([]);
    // The anchor placed the asset, so no sibling scan ran: the siblings the
    // cache vouches for are not read.
    expect(run.reads).not.toContain(`home/${SIB_UID_FORM}.md`);
    expect(run.reads).not.toContain(`home/${SIB_LABEL_FORM}.md`);
    // Non-vacuous: the class index did read the definition it resolved.
    expect(run.reads).toContain(`tbox/${CLASS_TASK}.md`);
    expect(output(run)).toContain(`[[${CLASS_TASK}]]`);
  });

  it("D2 a uid --class with no anchor reads no other class's files and still places the asset in home", async () => {
    const root = buildVault();
    await indexVault(root);

    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.exitCode).toBeNull();
    expect(abox(run)).toEqual([]);
    expect(placedIn(run)).toBe("home");
  });

  it("D3 a short-name --class with no anchor narrows both readers, placement unchanged", async () => {
    const { a, b } = await coldWarm(args("ems__Task"));
    expect(a.exitCode).toBeNull();
    expect(b.exitCode).toBeNull();
    expect(abox(a).length).toBe(NOISE_COUNT); // the cold path is the full walk
    expect(abox(b)).toEqual([]);
    expect(placedIn(a)).toBe("home");
    expect(output(b)).toBe(output(a));
  });

  it("D4 placement with a cache equals placement without one (uid form, no anchor)", async () => {
    const { a, b } = await coldWarm(args(CLASS_TASK));
    expect(placedIn(a)).toBe("home");
    expect(output(b)).toBe(output(a));
  });

  it("D5 a sibling naming the class by LABEL still counts under --class <uid>", async () => {
    const root = buildVault();
    await indexVault(root);

    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.reads).toContain(`home/${SIB_LABEL_FORM}.md`);
  });

  it("D6 a converter-skipped sibling still counts", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_LONE));
    const index = await new CacheManager(warm).assetLookupIndex();
    expect(index!.unknownPaths).toContain(`lone-home/${SIB_LONE}.md`);
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("lone-home");
    expect(output(b)).toBe(output(a));
  });

  it("D7 a legacy label-named class definition resolves by its basename, narrowed", async () => {
    const { a, b } = await coldWarm(args("zz__Legacy", anchored));
    expect(a.exitCode).toBeNull();
    expect(output(a)).toContain(`[[${CLASS_LEGACY}]]`);
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D8 two definitions of one name: the same one wins as in the full scan", async () => {
    const { a, b } = await coldWarm(args("zz__Twin", anchored));
    expect(output(a)).toContain(`[[${CLASS_TWIN_B}]]`);
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D9 a converter-skipped class definition resolves, narrowed", async () => {
    const { a, b } = await coldWarm(args("zz__Skipped", anchored));
    expect(output(a)).toContain(`[[${CLASS_SKIPPED}]]`);
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D10 an unknown short name fails with the same text as without a cache", async () => {
    const { a, b } = await coldWarm(args("zz__Nowhere", anchored));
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
      asset(root, "noise", "de7a0000-0000-4000-8000-0000000009ff", `${cls(CLASS_NOTE)}exo__Asset_label: late arrival\n`);
    }

    const a = await runCreate(cold, args("ems__Task"));
    const b = await runCreate(stale, args("ems__Task"));
    expect(abox(b).length).toBe(NOISE_COUNT + 1);
    expect(output(b)).toBe(output(a));
  });

  it("D12 the inbox refusal names the same homes and counts with and without a cache", async () => {
    // zz__Note's instances all carry an anchor, so a create WITHOUT one has no
    // same-anchor sibling and is refused — the refusal lists the homes.
    const { a, b } = await coldWarm(args("zz__Note"));
    expect(output(a)).toContain("CO_LOCATION_FAIL_OPEN_REFUSED");
    expect(output(a)).toContain(`noise (${NOISE_COUNT})`);
    expect(output(b)).toBe(output(a));
    expect(b.exitCode).toBe(a.exitCode);
  });

  it("D13 a class named by a file name with a space: resolved and its sibling counted, narrowed", async () => {
    const { a, b } = await coldWarm(args("Legacy Note"));
    // Its only sibling decides the home; lose it and the class has no home at
    // all, so the asset falls to the inbox.
    expect(placedIn(a)).toBe("spaced-home");
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D14 a legacy [[exo__Class]] definition before a UID-canon one: the UID-canon one wins", async () => {
    const { a, b } = await coldWarm(args("zz__Mixed", anchored));
    expect(output(a)).toContain(`[[${CLASS_MIXED_B}]]`);
    expect(output(b)).toBe(output(a));
  });

  it("D15 scanClassNeighbours reads only the candidates it is given", async () => {
    const root = buildVault();
    const adapter = new PlanningFsAdapter(root);
    readSpy.mockClear();
    const only = new Set([`decoy/${decoyUid(0)}.md`, `home/${SIB_UID_FORM}.md`]);
    const scan = await scanClassNeighbours(adapter, CLASS_TASK, CLASS_TASK, undefined, only);
    const read = [...new Set(readSpy.mock.calls.map((c: unknown[]) => String(c[0])))];
    expect(read.sort()).toEqual([...only].sort());
    expect(Object.fromEntries(scan.sameAnchor)).toEqual({ decoy: 1, home: 1 });
  });

  it("D16 ClassResolverService.resolve reads only what narrow names", async () => {
    const root = buildVault();
    const adapter = new PlanningFsAdapter(root);
    const named = new Set([`tbox/${CLASS_CLASS}.md`, `tbox/${CLASS_TASK}.md`]);
    const resolver = new ClassResolverService(adapter, { narrow: async () => named });
    readSpy.mockClear();
    expect(await resolver.resolve(root, "ems__Task")).toBe(CLASS_TASK);
    const read = [...new Set(readSpy.mock.calls.map((c: unknown[]) => String(c[0])))];
    expect(read.sort()).toEqual([...named].sort());
  });

  it("D17 a sibling whose [[uid|alias]] alias names no asset still counts", async () => {
    const root = buildVault();
    await indexVault(root);

    // The input is the lossy form: the cache holds the alias, not the uid.
    const scan = await new CacheManager(root).classScanIndex();
    const values = scan!.classValues.get(`home/${SIB_ALIAS_TYPO}.md`)!.map((v) => v.value);
    expect(values).toEqual(["https://exocortex.my/ontology/ems#Tsak"]);
    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.reads).toContain(`home/${SIB_ALIAS_TYPO}.md`);
  });

  it("D18 a symlinked sibling, which the cache has no entry for, still counts", async () => {
    const root = buildVault();
    await indexVault(root);

    const scan = await new CacheManager(root).classScanIndex();
    expect(scan!.paths.has(SIB_LINKED)).toBe(false);
    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.reads).toContain(SIB_LINKED);
  });

  it("D19 an Exo 0.0.3-format sibling, whose entry has no class triple, still counts", async () => {
    const root = buildVault();
    await indexVault(root);

    const scan = await new CacheManager(root).classScanIndex();
    expect(scan!.classValues.has(`home/${SIB_EXO003}.md`)).toBe(false);
    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.reads).toContain(`home/${SIB_EXO003}.md`);
  });

  it("D20 the last definition of a name in Exo 0.0.3 format still wins, narrowed", async () => {
    const { a, b } = await coldWarm(args("zz__Exo", anchored));
    expect(output(a)).toContain(`[[${CLASS_EXO_B}]]`);
    expect(output(b)).toBe(output(a));
  });

  it("D21 an upper-case uid --class with upper-case sibling references", async () => {
    const { a, b } = await coldWarm(args(CLASS_UPPER_ARG));
    expect(placedIn(a)).toBe("upper-home");
    expect(output(b)).toBe(output(a));
  });

  it("D23 a sibling whose alias lands in a W3C namespace still counts", async () => {
    const root = buildVault();
    await indexVault(root);

    const scan = await new CacheManager(root).classScanIndex();
    const values = scan!.classValues.get(`home/${SIB_ALIAS_W3C}.md`)!.map((v) => v.value);
    expect(values).toEqual(["http://www.w3.org/2004/02/skos/core#Concept"]);
    const run = await runCreate(root, args(CLASS_TASK));
    expect(run.reads).toContain(`home/${SIB_ALIAS_W3C}.md`);
  });

  it("D24 [[uid]] of a label-named definition, cached as the literal, still counts", async () => {
    const root = buildVault();
    await indexVault(root);
    const scan = await new CacheManager(root).classScanIndex();
    const values = scan!.classValues.get(`legacy-home/${SIB_LEGACY}.md`)!.map((v) => v.value);
    expect(values).toEqual([`[[${CLASS_LEGACY}]]`]);

    const { a, b } = await coldWarm(args(CLASS_LEGACY));
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("legacy-home");
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  /** The cached `exo__Instance_class` of one file, as `type:value`. */
  async function cachedClass(root: string, rel: string): Promise<string[]> {
    const scan = await new CacheManager(root).classScanIndex();
    return (scan!.classValues.get(rel) ?? []).map((v) => `${v.type}:${v.value}`);
  }

  it("D25 an instance of another class cached as a literal is not read", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_TASK));
    expect(await cachedClass(warm, OTHER_LITERAL)).toEqual(["Literal:[[Other Kind]]"]);
    expect(otherForms(a)).toContain(OTHER_LITERAL); // the full scan reads it
    expect(otherForms(b)).not.toContain(OTHER_LITERAL);
  });

  it("D27 an instance of another class cached as a file IRI is not read", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_TASK));
    expect(await cachedClass(warm, OTHER_FILE_IRI)).toEqual([
      `IRI:${vaultIri(`tbox/${CLASS_HUMAN}.md`)}`,
    ]);
    expect(otherForms(a)).toContain(OTHER_FILE_IRI);
    expect(otherForms(b)).not.toContain(OTHER_FILE_IRI);
  });

  it("D28 [[<UPPER-CASE UID>]] cached as a lower-case file IRI still counts under --class <UPPER-CASE UID>", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_HUMAN_ARG));
    expect(await cachedClass(warm, `human-home/${SIB_HUMAN}.md`)).toEqual([
      `IRI:${vaultIri(`tbox/${CLASS_HUMAN}.md`)}`,
    ]);
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("human-home");
    expect(output(b)).toBe(output(a));
  });

  it("D26 a skipped definition referenced by its upper-case uid: its label still admits the sibling", async () => {
    const root = buildVault();
    await indexVault(root);
    const scan = await new CacheManager(root).classScanIndex();
    const values = scan!.classValues.get(`skipped-home/${SIB_SKIPPED_CLASS}.md`)!.map((v) => v.value);
    expect(values).toEqual(["https://exocortex.my/ontology/zz#Skipped"]);
    expect(scan!.labels.has("zz__Skipped")).toBe(true);
    expect(scan!.byUid.has(CLASS_SKIPPED)).toBe(false);

    const { a, b } = await coldWarm(args(CLASS_SKIPPED.toUpperCase()));
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("skipped-home");
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D29 a definition whose frontmatter writes its uid in upper case is still found by it", async () => {
    const { a, b } = await coldWarm(args(CLASS_UPPER2.toUpperCase()));
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("upper2-home");
    expect(output(b)).toBe(output(a));
  });

  it("D30 [[uid]] resolved by file name to a file declaring another uid still counts", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_P2));
    expect(await cachedClass(warm, `p2-home/${SIB_P2}.md`)).toEqual([
      "IRI:https://exocortex.my/ontology/zz#Ptwo",
    ]);
    const scan = await new CacheManager(warm).classScanIndex();
    expect(scan!.byUid.has(CLASS_P2)).toBe(false); // nothing declares it
    expect(scan!.labels.has("zz__Ptwo")).toBe(true); // so the label is "known"
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("p2-home");
    expect(output(b)).toBe(output(a));
  });

  it("D32 a vault changed after the cache was written: the sibling scan stops trusting the cache", async () => {
    const cold = buildVault();
    const stale = buildVault();
    await indexVault(stale);
    // The four snoise/ files become siblings of zz__Stale; the cache still
    // records them as instances of ems__Effort.
    for (const root of [cold, stale]) {
      for (let i = 0; i < STALE_COUNT; i++) {
        asset(root, "snoise", staleUid(i), `${cls(CLASS_STALE)}exo__Asset_label: stale-class sibling ${i}\n`);
      }
    }
    expect(await new CacheManager(stale).classScanIndex()).toBeNull();

    const a = await runCreate(cold, args(CLASS_STALE));
    const b = await runCreate(stale, args(CLASS_STALE));
    expect(placedIn(a)).toBe("snoise"); // four siblings against one
    expect(output(b)).toBe(output(a));
  });

  it("D33 a class defined through the ims__Class metaclass resolves narrowed", async () => {
    const { a, b } = await coldWarm(args("zz__Ims", anchored));
    expect(output(a)).toContain(`[[${CLASS_IMS}]]`);
    expect(output(b)).toBe(output(a));
    expect(abox(b)).toEqual([]);
  });

  it("D34 a label-named definition found only by its declared uid still admits a label-form sibling", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_NAMED));
    expect(await cachedClass(warm, `labelled-home/${SIB_NAMED}.md`)).toEqual([
      "IRI:https://exocortex.my/ontology/zz#Labelled",
    ]);
    const scan = await new CacheManager(warm).classScanIndex();
    expect(scan!.byUid.get(CLASS_NAMED)).toEqual(["tbox/zz__Named.md"]);
    expect(scan!.labels.has("zz__Labelled")).toBe(true);
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("labelled-home");
    expect(output(b)).toBe(output(a));
  });

  it("D35 a skipped label-named definition still admits its label-form sibling", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_SKIPNAMED));
    expect(await cachedClass(warm, `skiplabel-home/${SIB_SKIPNAMED}.md`)).toEqual([
      "IRI:https://exocortex.my/ontology/zz#SkipLabel",
    ]);
    const scan = await new CacheManager(warm).classScanIndex();
    expect(scan!.byUid.has(CLASS_SKIPNAMED)).toBe(false);
    expect(scan!.labels.has("zz__SkipLabel")).toBe(true);
    expect(placedIn(a)).toBe("skiplabel-home");
    expect(output(b)).toBe(output(a));
  });

  it("D31 a <uid>.old.md backup reached last by the walk gives the cached label, which still admits the sibling", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_BAK));
    expect(await cachedClass(warm, `bhome/${SIB_BAK}.md`)).toEqual([
      "IRI:https://exocortex.my/ontology/zz#Bold",
    ]);
    // Its only sibling decides the home; lose it and the asset falls to the inbox.
    expect(placedIn(a)).toBe("bhome");
    expect(output(b)).toBe(output(a));
  });

  it("D36 a file named by the uid below a directory link still gives its label", async () => {
    const { a, b, warm } = await coldWarm(args(CLASS_DEEP));
    const scan = await new CacheManager(warm).classScanIndex();
    expect(scan!.paths.has(`ext/deep/${CLASS_DEEP}.md`)).toBe(true); // the walk sees it
    const glob = await new PlanningFsAdapter(warm).getMarkdownFiles();
    expect(glob).not.toContain(`ext/deep/${CLASS_DEEP}.md`); // the glob does not
    expect(await cachedClass(warm, `xhome/${SIB_DEEP}.md`)).toEqual([
      "IRI:https://exocortex.my/ontology/zz#Px",
    ]);
    expect(placedIn(a)).toBe("xhome");
    expect(output(b)).toBe(output(a));
  });

  it("D22 the narrowed answer for a name is computed once per resolver", async () => {
    const root = buildVault();
    const adapter = new PlanningFsAdapter(root);
    const narrow = jest.fn(async () => new Set([`tbox/${CLASS_CLASS}.md`, `tbox/${CLASS_TASK}.md`]));
    const resolver = new ClassResolverService(adapter, { narrow });
    expect(await resolver.resolve(root, "ems__Task")).toBe(CLASS_TASK);
    expect(await resolver.resolve(root, "ems__Task")).toBe(CLASS_TASK);
    expect(narrow).toHaveBeenCalledTimes(1);
  });
});
