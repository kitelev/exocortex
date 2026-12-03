/**
 * ValidationScaffolder tests (RFC f402002b, M1.5 plugin half). The scaffold
 * writes the validation-check setting__Setting instances, co-located in the
 * chosen ontology's folder. The default set (5 settings, uid-uniqueness and
 * filename-uid ON, rest OFF) is req f1d250e9, which SUPERSEDES the «4, exactly
 * one» clause of 0b7ce59c (P2 is its revert-verify anchor).
 */
import {
  ValidationScaffolder,
  SCAFFOLD_DEFAULTS,
  type ScaffoldFileWriter,
} from "../../../src/infrastructure/adapters/ValidationScaffolder";
import {
  CHECK_ID_UID_UNIQUENESS,
  CHECK_ID_FILENAME_UID,
  CHECK_ID_BROKEN_LINKS,
  KNOWN_CHECK_IDS,
} from "@kitelev/exocortex-core";

function fakeWriter(): { writer: ScaffoldFileWriter; written: Map<string, string> } {
  const written = new Map<string, string>();
  return {
    written,
    writer: {
      exists: (path) => Promise.resolve(written.has(path)),
      write: (path, content) => {
        written.set(path, content);
        return Promise.resolve();
      },
    },
  };
}

describe("ValidationScaffolder", () => {
  const ONTOLOGY_UID = "abcd1234-0000-0000-0000-000000000000";
  const FOLDER = "assetspaces/kitelev/exoas-exo/exo";

  it("writes the check-settings co-located in the chosen folder, uid-uniqueness enabled, isDefinedBy=ontology — @req:0b7ce59c-0486-45b7-94a4-66f266484b1f", async () => {
    const { writer, written } = fakeWriter();
    let n = 0;
    const scaffolder = new ValidationScaffolder(
      writer,
      () => `uid-${n++}`,
      () => "2026-06-27T16:20:00+05:00",
    );

    const created = await scaffolder.scaffold(ONTOLOGY_UID, FOLDER);

    expect(created).toHaveLength(SCAFFOLD_DEFAULTS.length);
    // co-located: every file under the chosen folder
    for (const c of created) expect(c.path.startsWith(`${FOLDER}/`)).toBe(true);

    // uid-uniqueness is enabled (the full enabled set is req f1d250e9 — P2)
    expect(created.some((c) => c.value && c.checkId === CHECK_ID_UID_UNIQUENESS)).toBe(true);

    // every written asset carries the chosen ontology as isDefinedBy + the setting class
    for (const content of written.values()) {
      expect(content).toContain(`exo__Asset_isDefinedBy: "[[${ONTOLOGY_UID}]]"`);
      expect(content).toContain(`"[[35cf35fb-935f-4d35-a150-939f29109aec]]"`);
      expect(content).toMatch(/setting__Setting_key: "\[\[[a-f0-9-]+\]\]"/);
    }
  });

  async function scaffoldOnce() {
    const { writer } = fakeWriter();
    let n = 0;
    const scaffolder = new ValidationScaffolder(
      writer,
      () => `uid-${n++}`,
      () => "2026-12-03T01:30:00+05:00",
    );
    return scaffolder.scaffold(ONTOLOGY_UID, FOLDER);
  }

  it("P2 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e scaffolds 5 settings, one per known check", async () => {
    const created = await scaffoldOnce();
    expect(created).toHaveLength(5);
    // broken-links (req 58d05ded) is known but not scaffolded: it is enabled
    // only after the links of a vault are repaired.
    expect(new Set(created.map((c) => c.checkId))).toEqual(
      new Set([...KNOWN_CHECK_IDS].filter((id) => id !== CHECK_ID_BROKEN_LINKS)),
    );
  });

  it("P3 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e enables exactly uid-uniqueness and filename-uid", async () => {
    const created = await scaffoldOnce();
    expect(
      created
        .filter((c) => c.value)
        .map((c) => c.checkId)
        .sort(),
    ).toEqual([CHECK_ID_FILENAME_UID, CHECK_ID_UID_UNIQUENESS].sort());
  });

  it("never clobbers an existing asset (skips when the path already exists)", async () => {
    const { writer, written } = fakeWriter();
    written.set(`${FOLDER}/uid-0.md`, "PRE-EXISTING");
    const scaffolder = new ValidationScaffolder(
      writer,
      () => "uid-0", // collide on the first write only
      () => "2026-06-27T16:20:00+05:00",
    );
    const created = await scaffolder.scaffold(ONTOLOGY_UID, FOLDER);
    // the colliding write is skipped → fewer than 4, and the pre-existing file is untouched
    expect(written.get(`${FOLDER}/uid-0.md`)).toBe("PRE-EXISTING");
    expect(created.every((c) => c.path !== `${FOLDER}/uid-0.md`)).toBe(true);
  });
});
