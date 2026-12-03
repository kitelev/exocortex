/**
 * req d6469d12-35af-4ec7-ac96-a8f9c56614ea (RFC c9ba1882, step 2) —
 * `cli set-property --remove-value` removes ONE value from a property and
 * leaves the other values as they are. Same list-item identity as `--append`
 * (req 0aaee5d2). A value that is not there is refused (exit 1, file
 * untouched); the last value removed removes the key.
 *
 * Drives the REAL `setPropertyCommand()` with command-line arguments — the form
 * a user (or a bot wrapper) types — for BOTH entry doors (`--property/--value`
 * and `--input`), against a temp vault, and judges the bytes read back from disk.
 *
 * Axis names are the machine keys of
 * `set-property.remove-value-d6469d12.spec.json` (`red_re`), the first token of
 * each title (integration-test-revert-verify §A104).
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { expectNaturalExit, expectRefused } from "./helpers/exit-assertions.js";

const { setPropertyCommand } = await import("../../src/commands/set-property.js");

const REQ = "@req:d6469d12-35af-4ec7-ac96-a8f9c56614ea";

const DIR = "assetspaces/kitelev/exoas-my/things";
const ANCHOR = "a1a1a1a1-0000-4000-8000-0000000000a1";
const ASSET = "b1b1b1b1-0000-4000-8000-0000000000b1";
const L1 = "c1c1c1c1-0000-4000-8000-0000000000c1";
const L2 = "c2c2c2c2-0000-4000-8000-0000000000c2";
const L3 = "c3c3c3c3-0000-4000-8000-0000000000c3";
/** A link target with NO file in the vault — a broken link. */
const GONE = "deadbeef-0000-4000-8000-00000000dead";
const STALE = "2020-01-01T00:00:00";
const CLOCK = "2026-12-03T10:00:00Z";
const STAMP = "2026-12-03T15:00:00";
const OLD_MTIME = new Date("2019-06-01T00:00:00Z");

const REL = `${DIR}/${ASSET}.md`;

/** An ordinary asset (a class that is not an ontology) in ANOTHER folder. */
const OTHER_DIR = "assetspaces/kitelev/exoas-other/stuff";
const NON = "e1e1e1e1-0000-4000-8000-0000000000e1";

function writeNonOntology(vault: string): void {
  const dir = path.join(vault, OTHER_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${NON}.md`),
    `---\nexo__Asset_uid: ${NON}\nexo__Instance_class: "[[${L3}]]"\nexo__Asset_label: "Not an ontology"\n---\n`,
  );
}

/** An asset whose frontmatter lines are given RAW (lists included). */
function assetText(extraLines: string[], eol = "\n"): string {
  return [
    "---",
    `exo__Asset_uid: ${ASSET}`,
    `exo__Asset_isDefinedBy: "[[${ANCHOR}]]"`,
    `exo__Asset_label: "A thing"`,
    ...extraLines,
    `exo__Asset_updatedAt: ${STALE}`,
    "---",
    "body",
    "",
  ].join(eol);
}

const LIST_OF_THREE = [
  "exo__Asset_relates:",
  `  - "[[${L1}]]"`,
  `  - "[[${L2}]]"`,
  `  - "[[${L3}]]"`,
];

describe(`req d6469d12: set-property --remove-value removes one value from a list`, () => {
  let vault: string;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let logSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;
  let stdoutChunks: string[];
  let stderrChunks: string[];
  let exitCodes: number[];

  const abs = (): string => path.join(vault, REL);

  function seedRaw(text: string): Buffer {
    fs.writeFileSync(abs(), text);
    fs.utimesSync(abs(), OLD_MTIME, OLD_MTIME);
    return fs.readFileSync(abs());
  }

  function seed(extraLines: string[]): Buffer {
    return seedRaw(assetText(extraLines));
  }

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "cli-d6469d12-"));
    const dir = path.join(vault, DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${ANCHOR}.md`),
      `---\nexo__Asset_uid: ${ANCHOR}\nexo__Asset_label: concept__Things\n---\n`,
    );
    for (const uid of [L1, L2, L3]) {
      fs.writeFileSync(
        path.join(dir, `${uid}.md`),
        `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: "Link ${uid.slice(0, 2)}"\n---\n`,
      );
    }

    stdoutChunks = [];
    stderrChunks = [];
    exitCodes = [];
    exitSpy = jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
      return undefined as never;
    }) as never);
    stdoutSpy = jest.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdoutChunks.push(String(chunk));
      return true;
    }) as never);
    stderrSpy = jest.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as never);
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  interface RunResult {
    exit: number[];
    bytes: Buffer;
    content: string;
    mtimeMs: number;
    message: string;
    echo: Record<string, unknown>;
  }

  async function run(args: string[]): Promise<RunResult> {
    const outBefore = stdoutChunks.length;
    const errBefore = stderrChunks.length;
    const exitBefore = exitCodes.length;
    const logBefore = errorSpy.mock.calls.length;
    await setPropertyCommand().parseAsync(
      [REL, "--vault", vault, "--frozen-clock", CLOCK, ...args],
      { from: "user" },
    );
    const out = stdoutChunks.slice(outBefore).join("");
    const lines = out.trim().split("\n").filter((l) => l.startsWith("{"));
    const bytes = fs.readFileSync(abs());
    return {
      exit: exitCodes.slice(exitBefore),
      bytes,
      content: bytes.toString("utf-8"),
      mtimeMs: fs.statSync(abs()).mtimeMs,
      message: [
        out,
        stderrChunks.slice(errBefore).join(""),
        errorSpy.mock.calls.slice(logBefore).flat().join("\n"),
      ].join("\n"),
      echo: lines.length ? (JSON.parse(lines[lines.length - 1]) as Record<string, unknown>) : {},
    };
  }

  /** Refused with exit code 1 and the file untouched (bytes and mtime). */
  function expectRefusedUntouched(out: RunResult, before: Buffer): void {
    expectRefused(out.exit);
    expect(out.exit).toContain(1);
    expect(out.bytes.equals(before)).toBe(true);
    expect(out.mtimeMs).toBe(OLD_MTIME.getTime());
  }

  const stamped = (text: string): string =>
    text.replace(`exo__Asset_updatedAt: ${STALE}`, `exo__Asset_updatedAt: ${STAMP}`);

  const removeArgs = (property: string, value: string): string[] => [
    "--property",
    property,
    "--value",
    value,
    "--remove-value",
  ];

  // ── the removal ──────────────────────────────────────────────────────────

  it(`V1 removes the middle value of three — the others kept in order, byte for byte, updatedAt stamped ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE).toString("utf-8");
    const out = await run(removeArgs("exo__Asset_relates", `[[${L2}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(stamped(before.replace(`  - "[[${L2}]]"\n`, "")));
    expect(out.echo).toMatchObject({
      changed: true,
      removeValue: true,
      removed: 1,
      propertyRemoved: false,
      updatedAt: STAMP,
    });
  });

  it(`V2 a value that is NOT in the list is refused (exit 1, file untouched, message names property and count) ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE.slice(0, 3));
    const out = await run(removeArgs("exo__Asset_relates", `[[${L3}]]`));
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("exo__Asset_relates");
    expect(out.message).toContain("2 values");
  });

  it(`V3 an ABSENT property is refused — 0 values on disk ${REQ}`, async () => {
    const before = seed([]);
    const out = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("0 values");
  });

  it(`V4 an EMPTY list (key: []) and a BARE key are refused — nothing to remove ${REQ}`, async () => {
    const emptyBefore = seed(["exo__Asset_relates: []"]);
    const empty = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectRefusedUntouched(empty, emptyBefore);
    expect(empty.message).toContain("0 values");

    const bareBefore = seed(["exo__Asset_relates:"]);
    const bare = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectRefusedUntouched(bare, bareBefore);
  });

  it(`V5 a bare link removes the same link written with an alias ${REQ}`, async () => {
    seed(["exo__Asset_relates:", `  - "[[${L1}|Link one]]"`, `  - "[[${L2}]]"`]);
    const out = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toContain(`exo__Asset_relates:\n  - "[[${L2}]]"\nexo__Asset_updatedAt`);
    expect(out.content).not.toContain(L1);
  });

  it(`V6 removing the LAST value of a list removes the key ${REQ}`, async () => {
    const before = seed(["exo__Asset_relates:", `  - "[[${L1}]]"`]).toString("utf-8");
    const out = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(
      stamped(before.replace(`exo__Asset_relates:\n  - "[[${L1}]]"\n`, "")),
    );
    expect(out.echo).toMatchObject({ removed: 1, propertyRemoved: true });
  });

  it(`V7 a SCALAR equal to the value removes the key; a different scalar is refused ${REQ}`, async () => {
    const before = seed([`exo__Asset_relates: "[[${L1}]]"`]).toString("utf-8");
    const same = await run(removeArgs("exo__Asset_relates", `[[${L1}|alias]]`));
    expectNaturalExit(same.exit);
    expect(same.content).toBe(stamped(before.replace(`exo__Asset_relates: "[[${L1}]]"\n`, "")));

    const otherBefore = seed([`exo__Asset_relates: "[[${L1}]]"`]);
    const other = await run(removeArgs("exo__Asset_relates", `[[${L2}]]`));
    expectRefusedUntouched(other, otherBefore);
    expect(other.message).toContain("1 value on disk");
  });

  it(`V8 comment lines and blank lines inside the list are kept — only the removed item's line goes, even when a comment follows it ${REQ}`, async () => {
    const before = seed([
      "aliases:",
      "  # Русские",
      '  - "Alpha"',
      "  # second group",
      '  - "Beta"',
      "",
      '  - "Gamma"',
    ]).toString("utf-8");
    // Alpha is followed by a comment line — it is not Alpha's and must stay;
    // the blank line between Beta and Gamma stays too.
    // ⛔ No blank line between the comments and the first item: the core line
    // reader reads \`key:\` + comment + blank + item as an EMPTY list, so the
    // checked edit would fall back to a whole-list write (comments dropped).
    const out = await run(removeArgs("exo__Asset_aliases", "Alpha"));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(stamped(before.replace('  - "Alpha"\n', "")));
  });

  it(`V9 a FLOW list [Alpha, Beta, Gamma] loses Beta, the rest kept in order ${REQ}`, async () => {
    seed(["aliases: [Alpha, Beta, Gamma]"]);
    const out = await run(removeArgs("exo__Asset_aliases", "Beta"));
    expectNaturalExit(out.exit);
    expect(out.content).toContain("aliases:\n  - Alpha\n  - Gamma\nexo__Asset_updatedAt");
  });

  it(`V10 the flag works with --input (scalar value) ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE).toString("utf-8");
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L2}]]` }),
      "--remove-value",
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toBe(stamped(before.replace(`  - "[[${L2}]]"\n`, "")));
  });

  it(`V11 --remove-value together with --append (flag or "append": true) is refused ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE);
    const both = await run([...removeArgs("exo__Asset_relates", `[[${L2}]]`), "--append"]);
    expectRefusedUntouched(both, before);
    expect(both.message).toContain("--remove-value");

    const viaInput = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L2}]]`, append: true }),
      "--remove-value",
    ]);
    expectRefusedUntouched(viaInput, before);
  });

  it(`V12 an ARRAY value with --remove-value is refused before any write ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: [`[[${L2}]]`] }),
      "--remove-value",
    ]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("ONE value");
  });

  it(`V13 a guarded property is refused with the dedicated command named ${REQ}`, async () => {
    const before = seed([`ems__Effort_status: "[[${L1}]]"`]);
    const out = await run(removeArgs("ems__Effort_status", `[[${L1}]]`));
    expectRefused(out.exit);
    expect(out.bytes.equals(before)).toBe(true);
    expect(out.message).toContain("ems__Effort_status");
    expect(out.message).toMatch(/apply|mark-done|start-effort/);
  });

  it(`V14 a BROKEN link (target not in the vault) can be removed ${REQ}`, async () => {
    seed(["exo__Asset_relates:", `  - "[[${GONE}]]"`, `  - "[[${L1}]]"`]);
    const out = await run(removeArgs("exo__Asset_relates", `[[${GONE}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toContain(`exo__Asset_relates:\n  - "[[${L1}]]"\nexo__Asset_updatedAt`);
    expect(out.content).not.toContain(GONE);
  });

  it(`V15 --dry-run refuses an absent value like the real call, and previews a present one without writing ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE);
    const absent = await run([...removeArgs("exo__Asset_relates", `[[${GONE}]]`), "--dry-run"]);
    expectRefusedUntouched(absent, before);
    expect(absent.message).not.toContain("DRY RUN PREVIEW");

    const present = await run([...removeArgs("exo__Asset_relates", `[[${L2}]]`), "--dry-run"]);
    expectNaturalExit(present.exit);
    expect(present.bytes.equals(before)).toBe(true);
    expect(present.mtimeMs).toBe(OLD_MTIME.getTime());
    expect(present.message).toContain("DRY RUN PREVIEW");
    expect(present.message).not.toContain(`  - "[[${L2}]]"`);
  });

  it(`V16 every item with the value's identity goes — [[x]] and [[x|alias]] together, removed: 2 ${REQ}`, async () => {
    seed([
      "exo__Asset_relates:",
      `  - "[[${L1}]]"`,
      `  - "[[${L2}]]"`,
      `  - "[[${L1}|Other name]]"`,
    ]);
    const out = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toContain(`exo__Asset_relates:\n  - "[[${L2}]]"\nexo__Asset_updatedAt`);
    expect(out.echo).toMatchObject({ removed: 2 });
  });

  it(`V17 a key that stands TWICE in the frontmatter is refused, file untouched ${REQ}`, async () => {
    const before = seed([
      "exo__Asset_relates:",
      `  - "[[${L1}]]"`,
      "exo__Asset_relates:",
      `  - "[[${L2}]]"`,
    ]);
    const out = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("appears 2 times");
  });

  it(`V18 a bare id is not the link to it — refused, and the message suggests the link form ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE);
    const out = await run(removeArgs("exo__Asset_relates", L2));
    expectRefusedUntouched(out, before);
    expect(out.message).toContain(`use --value "[[${L2}]]"`);
  });

  it(`V19 the property NAME is not validated — a value is removed from a property absent from the mounted TBox ${REQ}`, async () => {
    // A non-empty mounted property-name set, so the name validator is ARMED.
    const tbox = path.join(vault, "assetspaces/kitelev/exoas-exo/exo");
    fs.mkdirSync(tbox, { recursive: true });
    fs.writeFileSync(
      path.join(tbox, "0000-p-1.md"),
      `---\nexo__Asset_uid: 0000-p-1\nexo__Instance_class: "[[exo__ObjectProperty]]"\nexo__Asset_label: exo__Asset_relates\n---\n`,
    );
    seed(["concept__Gone_tags:", "  - alpha", "  - beta"]);
    const out = await run(removeArgs("concept__Gone_tags", "alpha"));
    expectNaturalExit(out.exit);
    expect(out.content).toContain("concept__Gone_tags:\n  - beta\nexo__Asset_updatedAt");
  });

  it(`V20 a block-scalar item keeps all its lines when another item is removed ${REQ}`, async () => {
    const before = seed([
      "exo__Asset_note:",
      "  - |-",
      "    first line",
      "    # not a comment",
      "",
      "    after a blank",
      "  - drop me",
      "  - keep me",
    ]).toString("utf-8");
    const out = await run(removeArgs("exo__Asset_note", "drop me"));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(stamped(before.replace("  - drop me\n", "")));
  });

  it(`V21 removing an item keeps the block's CRLF line endings ${REQ}`, async () => {
    const before = seedRaw(assetText(LIST_OF_THREE, "\r\n")).toString("utf-8");
    const out = await run(removeArgs("exo__Asset_relates", `[[${L2}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toContain(`  - "[[${L1}]]"\r\n  - "[[${L3}]]"\r\n`);
    expect(out.content).not.toContain(`[[${L2}]]`);
    expect(out.content).not.toMatch(/[^\r]\n/);
    expect(before).toContain("\r\n");
  });

  it(`V22 removing the LAST item of a list that ends the frontmatter keeps the closing fence intact ${REQ}`, async () => {
    const text = [
      "---",
      `exo__Asset_uid: ${ASSET}`,
      `exo__Asset_isDefinedBy: "[[${ANCHOR}]]"`,
      `exo__Asset_updatedAt: ${STALE}`,
      "exo__Asset_relates:",
      `  - "[[${L1}]]"`,
      `  - "[[${L2}]]"`,
      "---",
      "body",
      "",
    ].join("\n");
    seedRaw(text);
    const out = await run(removeArgs("exo__Asset_relates", `[[${L2}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(
      stamped(text.replace(`  - "[[${L2}]]"\n`, "")),
    );
  });

  it(`V23 the "not there" refusal exits 1 even when the PROPERTY NAME holds a word the message classifier routes on ${REQ}`, async () => {
    const before = seed(["ems__Effort_transitionModified:", "  - alpha"]);
    const out = await run(removeArgs("ems__Effort_transitionModified", "beta"));
    // The FIRST exit is the one a real process ends on: jest mocks process.exit,
    // so the handler falls through after it and may record a second code.
    expect(out.exit[0]).toBe(1);
    expect(out.bytes.equals(before)).toBe(true);
  });

  it(`V24 a layout the line reader does not see as a list is refused (YAML cross-check), file untouched ${REQ}`, async () => {
    const before = seed(["exo__Asset_relates:", `    - "[[${L1}]]"`, `    - "[[${L2}]]"`]);
    const out = await run(removeArgs("exo__Asset_relates", `[[${L1}]]`));
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("--input");
  });

  it(`V26 a block-scalar item WITH a blank line inside is removed whole — the blank line goes with it ${REQ}`, async () => {
    // The item stands BETWEEN two others: a stray blank line left by a partial
    // removal would then still read as the same list, so only the bytes tell.
    const before = seed([
      "exo__Asset_note:",
      "  - keep first",
      "  - |-",
      "    first line",
      "",
      "    after a blank",
      "  - keep me",
    ]).toString("utf-8");
    const out = await run(removeArgs("exo__Asset_note", "first line\n\nafter a blank"));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(
      stamped(before.replace("  - |-\n    first line\n\n    after a blank\n", "")),
    );
  });

  it(`V27 a block-scalar item whose body holds a "#" line is removed whole — that line is text, not a comment ${REQ}`, async () => {
    const before = seed([
      "exo__Asset_note:",
      "  - |-",
      "    first line",
      "    # not a comment",
      "  - keep me",
    ]).toString("utf-8");
    const out = await run(removeArgs("exo__Asset_note", "first line\n# not a comment"));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(
      stamped(before.replace("  - |-\n    first line\n    # not a comment\n", "")),
    );
  });

  it(`V28 exo__Asset_isDefinedBy: removing a value is not judged by the ontology range guard ${REQ}`, async () => {
    seedRaw(
      assetText([]).replace(
        `exo__Asset_isDefinedBy: "[[${ANCHOR}]]"`,
        `exo__Asset_isDefinedBy:\n  - "[[${ANCHOR}]]"\n  - "[[${NON}]]"`,
      ),
    );
    writeNonOntology(vault);
    const out = await run(removeArgs("exo__Asset_isDefinedBy", `[[${NON}]]`));
    expectNaturalExit(out.exit);
    expect(out.content).toContain(`exo__Asset_isDefinedBy:\n  - "[[${ANCHOR}]]"\nexo__Asset_label`);
  });

  it(`V29 exo__Asset_isDefinedBy: removing a value raises no co-location warning about the removed value ${REQ}`, async () => {
    seedRaw(
      assetText([]).replace(
        `exo__Asset_isDefinedBy: "[[${ANCHOR}]]"`,
        `exo__Asset_isDefinedBy:\n  - "[[${ANCHOR}]]"\n  - "[[${NON}]]"`,
      ),
    );
    writeNonOntology(vault);
    const out = await run(removeArgs("exo__Asset_isDefinedBy", `[[${NON}]]`));
    expect(out.message).not.toContain("co-location");
    expect(out.echo.coLocationWarning).toBeUndefined();
  });

  it(`V30 an edit the line reader would misread falls back to writing the remaining items whole ${REQ}`, async () => {
    // Removing Alpha would leave \`aliases:\` + comment + blank line + item,
    // which the core line reader reads as an EMPTY list. The checked edit
    // refuses that result and writes the remaining items whole instead.
    seed(["aliases:", '  - "Alpha"', "  # c", "", '  - "Beta"']);
    const out = await run(removeArgs("exo__Asset_aliases", "Alpha"));
    expectNaturalExit(out.exit);
    expect(out.content).toContain('aliases:\n  - "Beta"\nexo__Asset_updatedAt');
  });

  it(`V31 a second block list after the target list keeps the comment of the target list (the walk stops at the next key) ${REQ}`, async () => {
    const before = seed([
      "aliases:",
      "  # c",
      '  - "Alpha"',
      '  - "Beta"',
      "exo__Asset_relates:",
      `  - "[[${L1}]]"`,
    ]).toString("utf-8");
    const out = await run(removeArgs("exo__Asset_aliases", "Alpha"));
    expectNaturalExit(out.exit);
    expect(out.content).toBe(stamped(before.replace('  - "Alpha"\n', "")));
  });

  it(`V32 a column-0 list whose items run over several lines is refused, not rewritten into unparseable YAML ${REQ}`, async () => {
    const before = seed([
      "exo__Asset_note:",
      "- a",
      "",
      "- |-",
      "  body line",
      "- c",
    ]);
    const out = await run(removeArgs("exo__Asset_note", "a"));
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("--input");
  });

  it(`V33 removing a YAML anchor that an alias still uses is refused (no dangling alias) ${REQ}`, async () => {
    const before = seed(["exo__Asset_note:", "  - &x foo", "  - *x"]);
    const out = await run(removeArgs("exo__Asset_note", "&x foo"));
    expectRefusedUntouched(out, before);
  });

  it(`V34 "removeValue" in --input is refused with the flag named — it is not silently ignored ${REQ}`, async () => {
    const before = seed([]);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L1}]]`, removeValue: true }),
    ]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("--remove-value");
  });

  it(`V35 a removal that would change what ANOTHER key reads (an anchor redefined inside the list) is refused ${REQ}`, async () => {
    const before = seed([
      "exo__Asset_note:",
      "  - &x one",
      "  - &x two",
      "exo__Asset_other: *x",
    ]);
    const out = await run(removeArgs("exo__Asset_note", "&x two"));
    expectRefusedUntouched(out, before);
  });

  it(`V36 removing the LAST value is refused when another key still refers to its YAML anchor ${REQ}`, async () => {
    const before = seed(["exo__Asset_note:", "  - &x foo", "exo__Asset_other: *x"]);
    const out = await run(removeArgs("exo__Asset_note", "&x foo"));
    expectRefusedUntouched(out, before);
  });

  it(`V37 removing an equal SCALAR is refused when another key still refers to its YAML anchor ${REQ}`, async () => {
    const before = seed(["exo__Asset_note: &x foo", "exo__Asset_other: *x"]);
    const out = await run(removeArgs("exo__Asset_note", "&x foo"));
    expectRefusedUntouched(out, before);
  });

  it(`V38 a key written with a space before the colon (key : v) is refused — not reported as removed while the file stays the same ${REQ}`, async () => {
    const before = seed(["exo__Asset_note : foo"]);
    const out = await run(removeArgs("exo__Asset_note", "foo"));
    expectRefusedUntouched(out, before);
    expect(out.message).not.toContain('"removed"');
  });

  it(`V25 without --remove-value the same call is the plain set-property (control: scalar over a list is refused, not a removal) ${REQ}`, async () => {
    const before = seed(LIST_OF_THREE);
    const out = await run(["--property", "exo__Asset_relates", "--value", `[[${L2}]]`]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("Refusing to replace a list with a scalar");
  });
});
