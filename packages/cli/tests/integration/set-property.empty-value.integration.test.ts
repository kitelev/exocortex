/**
 * req 501cdf2c — `set-property --value ""` MUST be refused fail-loud instead of
 * writing a junk `prop: ""` key.
 *
 * Drives the REAL `setPropertyCommand()` end-to-end against a temp fixture vault
 * and reads the written bytes back from disk (test-fixture-realism: the command's
 * own JSON echo reports what it INTENDED to write — precisely what was misleading
 * in ems__Bug 94fe70ac).
 *
 * ⛔ The boundary is STRICT (`value === ""`), deliberately NOT `value.trim() === ""`.
 * A whitespace-ONLY value is legitimate and live: a measurement of all three
 * canonical vaults (34 327 files / 331 263 top-level keys, 2026-08-23) found
 * **0** carriers of `key: ""` but **15** of `key: " "` — `exo__PrintedLiteral_literal`
 * (9) and `exo__DisplayNameSpec_separator` (6). `create --property k=<value>` strips
 * surrounding spaces, so `set-property --value ' · '` is the ONLY documented way to
 * write them; a trim() predicate would make those two properties unwritable by any
 * command. Hence the THIRD axis below — the first two pass with a trim() regression,
 * only `" "` catches it.
 *
 * Revert-verify (~/dotfiles/.claude/rules/integration-test-revert-verify.md) —
 * each axis reddens exactly its own assertions when the guard is Edit-broken:
 *   1. `assertNonEmptyValue` neutralised (`if (value !== "") return;` →
 *      unconditional `return`) → axes 1+2 (refusal) RED, axes 3+4+5 GREEN.
 *   2. predicate widened to `String(value).trim() === ""` → axis 4 (`" "` written)
 *      RED, all others GREEN.
 *   3. the call moved ABOVE the guarded-route check (i.e. into
 *      `resolvePropertyAndValue`, which the req's §Где чинить names) → axis 5
 *      (guarded property keeps its dedicated-command refusal) RED.
 * The negative controls (`false`, `" "`, guarded route) isolate non-vacuity.
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { parseFrontmatterAsReader } from "@kitelev/exocortex-test-utils";
import { expectNaturalExit, expectRefused } from "./helpers/exit-assertions.js";

const { setPropertyCommand } = await import(
  "../../src/commands/set-property.js"
);

const REQ = "@req:501cdf2c-5b1a-4cd7-8b4b-c76445ae48f9";
// ems__Bug 9519c786 amends req 5d2c7ede §Границы (an EMPTY ITEM of a populated list).
const REQ_ITEM = "@req:5d2c7ede-b053-4dac-a667-7c4f5e4b22da";

const ASSETS_DIR = "assetspaces/kitelev/exoas-my/assets";
const ANCHOR_UID = "a0a0a0a0-0000-4000-8000-000000000001";
const ASSET_UID = "b0b0b0b0-0000-4000-8000-000000000002";
const STALE_UPDATED_AT = "2020-01-01T00:00:00";
const FROZEN_CLOCK = "2026-08-23T10:00:00Z";

/** Read the written frontmatter back with the REAL YAML reader. */
function parseFrontmatter(content: string): Record<string, unknown> {
  return (parseFrontmatterAsReader(content) ?? {}) as Record<string, unknown>;
}

function md(frontmatter: Record<string, string>): string {
  const lines = ["---"];
  for (const [k, v] of Object.entries(frontmatter)) lines.push(`${k}: ${v}`);
  lines.push("---", "body", "");
  return lines.join("\n");
}

describe(`req 501cdf2c: \`set-property\` refuses an EMPTY value (junk \`prop: ""\` key)`, () => {
  let vault: string;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let logSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;
  let stdoutChunks: string[];
  let stderrChunks: string[];
  let exitCodes: number[];

  const assetRel = `${ASSETS_DIR}/${ASSET_UID}.md`;

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "cli-501cdf2c-"));
    const dir = path.join(vault, ASSETS_DIR);
    fs.mkdirSync(dir, { recursive: true });

    // Ontology anchor (co-location target for the asset's isDefinedBy).
    fs.writeFileSync(
      path.join(dir, `${ANCHOR_UID}.md`),
      md({ exo__Asset_uid: ANCHOR_UID, exo__Asset_label: "concept__Assets" }),
    );

    // The asset under test. `concept__Movie_watched: false` is the negative
    // control for "a falsy-but-not-empty value still writes bare".
    fs.writeFileSync(
      path.join(dir, `${ASSET_UID}.md`),
      md({
        exo__Asset_uid: ASSET_UID,
        exo__Asset_isDefinedBy: `"[[${ANCHOR_UID}]]"`,
        exo__Asset_label: '"An asset"',
        concept__Movie_watched: "true",
        youtube__Video_channel: '"Existing channel"',
        exo__Asset_updatedAt: STALE_UPDATED_AT,
      }),
    );

    stdoutChunks = [];
    stderrChunks = [];
    exitCodes = [];
    exitSpy = jest.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      exitCodes.push(code ?? 0);
      return undefined as never;
    }) as never);
    stdoutSpy = jest
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: unknown) => {
        stdoutChunks.push(String(chunk));
        return true;
      }) as never);
    stderrSpy = jest
      .spyOn(process.stderr, "write")
      .mockImplementation(((chunk: unknown) => {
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

  /** Run the real set-property command; returns exit codes + on-disk content. */
  async function run(extraArgs: string[]): Promise<{
    exit: number[];
    content: string;
    stdout: string;
    stderr: string;
    errorLog: string;
  }> {
    const cmd = setPropertyCommand();
    await cmd.parseAsync(
      [assetRel, "--vault", vault, "--frozen-clock", FROZEN_CLOCK, ...extraArgs],
      { from: "user" },
    );
    return {
      exit: [...exitCodes],
      content: fs.readFileSync(path.join(vault, assetRel), "utf-8"),
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      errorLog: errorSpy.mock.calls.flat().join("\n"),
    };
  }

  // ── AXIS 1 — the defect itself: `--value ""` must refuse, not write `prop: ""` ──

  it(`--property/--value with an EMPTY string is REFUSED and writes nothing ${REQ}`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--property",
      "youtube__Video_description",
      "--value",
      "",
    ]);

    // Non-zero exit (fail-loud), never a silent success.
    expectRefused(out.exit);
    expect(out.exit.some((c) => c !== 0)).toBe(true);

    // The refusal must NAME the dedicated clearing command (req Gherkin).
    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("remove-property");
    expect(message).toContain("youtube__Video_description");

    // The file is byte-identical — no junk key, no updatedAt bump.
    expect(out.content).toBe(before);
    expect(out.content).not.toContain('youtube__Video_description: ""');
    expect(out.content).toContain(`exo__Asset_updatedAt: ${STALE_UPDATED_AT}`);
  });

  // ── AXIS 2 — the SECOND door: `--input {"value":""}` on an EXISTING property ──

  it(`--input with an EMPTY value is REFUSED and does not clobber the existing value ${REQ}`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--input",
      '{"property":"youtube__Video_channel","value":""}',
    ]);

    expectRefused(out.exit);
    expect(out.exit.some((c) => c !== 0)).toBe(true);

    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("remove-property");

    // The pre-existing value survives untouched.
    const fm = parseFrontmatter(out.content);
    expect(fm.youtube__Video_channel).toBe("Existing channel");
    expect(out.content).toBe(before);
  });

  // ── AXIS 3 — negative control: falsy-but-not-empty values still WRITE ──

  it(`--value false / 0 are NOT empty and are written bare ${REQ}`, async () => {
    const boolOut = await run([
      "--input",
      '{"property":"concept__Movie_watched","value":false}',
    ]);

    expectNaturalExit(boolOut.exit);
    // Boolean serialises bare (YAML-native), NOT quoted.
    expect(boolOut.content).toContain("concept__Movie_watched: false");
    expect(boolOut.content).not.toContain('concept__Movie_watched: "false"');

    const numOut = await run([
      "--input",
      '{"property":"concept__Movie_rating","value":0}',
    ]);

    expectNaturalExit(numOut.exit);
    expect(numOut.content).toContain("concept__Movie_rating: 0");
    expect(numOut.content).not.toContain('concept__Movie_rating: "0"');
  });

  // ── AXIS 4 — the trim() catcher: a WHITESPACE-ONLY value is legitimate ──
  //
  // 15 live carriers across the three canonical vaults (exo__PrintedLiteral_literal,
  // exo__DisplayNameSpec_separator) and `set-property` is their ONLY writer, since
  // `create --property k=<v>` strips the surrounding spaces. Axes 1-3 all pass with
  // a `trim()`-widened predicate; only this one reddens.

  it(`--value " " (whitespace-only) is NOT empty and IS written, quoted ${REQ}`, async () => {
    // ⛤ The fixture value is a SINGLE SPACE, not " · ": all 15 live carriers
    // measured 2026-08-23 hold exactly `" "` (exo__PrintedLiteral_literal 9,
    // exo__DisplayNameSpec_separator 6). A " · " fixture would NOT redden a
    // trim()-widened predicate (" · ".trim() === "·"), making this axis vacuous
    // — the mutant proved exactly that before the value was corrected.
    const out = await run([
      "--property",
      "exo__DisplayNameSpec_separator",
      "--value",
      " ",
    ]);

    expectNaturalExit(out.exit);

    // Round-trips through the real YAML reader with the space intact.
    const fm = parseFrontmatter(out.content);
    expect(fm.exo__DisplayNameSpec_separator).toBe(" ");
    // Significant whitespace MUST be quoted or YAML eats it.
    expect(out.content).toContain('exo__DisplayNameSpec_separator: " "');
  });

  it(`--value " · " (separator with padding) is written verbatim ${REQ}`, async () => {
    // The other live shape of the same class: `create --property k=' · '` strips
    // the padding, so set-property is its only writer.
    const out = await run([
      "--property",
      "exo__PrintedLiteral_literal",
      "--value",
      " · ",
    ]);

    expectNaturalExit(out.exit);
    const fm = parseFrontmatter(out.content);
    expect(fm.exo__PrintedLiteral_literal).toBe(" · ");
  });

  // ── AXIS 5 — guard ORDER: a guarded property keeps its dedicated-command refusal ──
  //
  // Measured on the published CLI 16.234.0 (2026-08-23): `--property
  // ems__Effort_status --value ""` already refuses via the guarded route, and that
  // is the CORRECT answer — the property name is real, only the route is wrong.
  // Validating the value inside `resolvePropertyAndValue` (which the req's §Где
  // чинить names) would run BEFORE the guarded-route check and hijack this into an
  // "empty value" refusal, REGRESSING a behaviour the ticket records as correct.
  // Hence the guard lives with the other VALUE checks, after every NAME guard.

  it(`a GUARDED property with an empty value keeps the dedicated-command refusal ${REQ}`, async () => {
    const out = await run(["--property", "ems__Effort_status", "--value", ""]);

    expectRefused(out.exit);

    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    // Routed by the NAME guard (dedicated command), NOT by the empty-value guard.
    expect(message).toContain("ems__Effort_status");
    expect(message).not.toContain("EMPTY value");
  });

  // ── ems__Bug 230bd5d6 — the SAME junk key through a second door: the value `""` ──
  //
  // The writer hands a complete double-quoted scalar to the file verbatim, so the
  // two-character value `""` (a pair of quote characters) lands as `prop: ""` —
  // the very key AXIS 1 refuses — and passed the `=== ""` check until the fix.
  // Q3–Q5 are the controls that keep the boundary strict: they pass with the
  // fix and redden a predicate widened to `''`, to a trim, or to any quoted value.
  // Mutants: `set-property-quoted-empty-230bd5d6.predicate.spec.json`.

  it(`Q1 ${REQ} --value '""' (a pair of quotes) is REFUSED and writes nothing`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--property",
      "youtube__Video_description",
      "--value",
      '""',
    ]);

    expectRefused(out.exit);
    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("EMPTY value");
    expect(message).toContain("quoted scalar that decodes to an empty string");
    expect(message).toContain("remove-property");
    expect(out.content).toBe(before);
  });

  it(`Q2 ${REQ} --input {"value":"\\"\\""} does not clobber the existing value`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--input",
      '{"property":"youtube__Video_channel","value":"\\"\\""}',
    ]);

    expectRefused(out.exit);
    const fm = parseFrontmatter(out.content);
    expect(fm.youtube__Video_channel).toBe("Existing channel");
    expect(out.content).toBe(before);
  });

  it(`Q3 ${REQ} control — --value "''" is a real two-character string and IS written`, async () => {
    const out = await run([
      "--property",
      "exo__PrintedLiteral_literal",
      "--value",
      "''",
    ]);

    expectNaturalExit(out.exit);
    expect(parseFrontmatter(out.content).exo__PrintedLiteral_literal).toBe("''");
  });

  it(`Q4 ${REQ} control — a QUOTED space ('" "') decodes to a space and IS written`, async () => {
    const out = await run([
      "--property",
      "exo__DisplayNameSpec_separator",
      "--value",
      '" "',
    ]);

    expectNaturalExit(out.exit);
    expect(parseFrontmatter(out.content).exo__DisplayNameSpec_separator).toBe(" ");
  });

  it(`Q5 ${REQ} control — a quoted NON-empty value ('"x"') IS written`, async () => {
    const out = await run([
      "--property",
      "youtube__Video_description",
      "--value",
      '"x"',
    ]);

    expectNaturalExit(out.exit);
    expect(parseFrontmatter(out.content).youtube__Video_description).toBe("x");
  });

  // Review MEDIUM-1: on `--remove-value` the value is the RAW identity of a
  // stored item, so `'""'` names an item that IS the two-character string. The
  // quoted-empty refusal must not reach this path — base removed the item.
  it(`Q6 ${REQ} control — --remove-value '""' still removes an item that IS the quote pair`, async () => {
    const file = path.join(vault, assetRel);
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf-8")
        .replace("---\nbody", `concept__Movie_tags:\n  - '""'\n  - a\n---\nbody`),
    );

    const out = await run([
      "--property",
      "concept__Movie_tags",
      "--value",
      '""',
      "--remove-value",
    ]);

    expectNaturalExit(out.exit);
    expect(parseFrontmatter(out.content).concept__Movie_tags).toEqual(["a"]);
  });

  // Review round 2, LOW-1: the exemption is the quoted-empty form ONLY. The
  // plain empty string on `--remove-value` is still refused, as before the bug.
  it(`Q7 ${REQ} --remove-value with a PLAIN empty value is still REFUSED`, async () => {
    const file = path.join(vault, assetRel);
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf-8")
        .replace("---\nbody", `concept__Movie_tags:\n  - a\n---\nbody`),
    );
    const before = fs.readFileSync(file, "utf-8");

    const out = await run([
      "--property",
      "concept__Movie_tags",
      "--value",
      "",
      "--remove-value",
    ]);

    expectRefused(out.exit);
    expect(`${out.stdout}\n${out.stderr}\n${out.errorLog}`).toContain("EMPTY value");
    expect(out.content).toBe(before);
  });

  // ── ems__Bug 9519c786 — the same junk one level down: an EMPTY ITEM of a list ──
  //
  // The empty-list branch refused only `[]`; a populated list whose item is an
  // empty value wrote a junk `- ""` item. Every item is now judged by the same
  // predicate, so the item boundary is the scalar one (Q10 keeps it strict).
  // Mutants: `set-property-empty-item-9519c786.predicate.spec.json` and
  // `set-property-empty-item-9519c786.setproperty-wiring.spec.json`.

  it(`Q8 ${REQ_ITEM} --input with an EMPTY ITEM in a list is REFUSED and writes nothing`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--input",
      '{"property":"concept__Movie_tags","value":["","a"]}',
    ]);

    expectRefused(out.exit);
    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("EMPTY value");
    expect(message).toContain("item 1 is empty");
    expect(out.content).toBe(before);
  });

  it(`Q9 ${REQ_ITEM} --input with a QUOTE-PAIR item (not first) is REFUSED and writes nothing`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--input",
      '{"property":"concept__Movie_tags","value":["a","\\"\\""]}',
    ]);

    expectRefused(out.exit);
    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("item 2 is empty");
    expect(message).toContain("quoted scalar that decodes to an empty string");
    expect(out.content).toBe(before);
  });

  it(`Q10 ${REQ_ITEM} control — a list whose items are real (a space included) IS written`, async () => {
    const out = await run([
      "--input",
      '{"property":"concept__Movie_tags","value":[" ","a"]}',
    ]);

    expectNaturalExit(out.exit);
    expect(parseFrontmatter(out.content).concept__Movie_tags).toEqual([" ", "a"]);
  });

  // `--remove-value` with an ARRAY keeps its own refusal ("removes ONE value"),
  // as in base: the empty-item branch must not take that message over.
  it(`Q11 ${REQ_ITEM} control — --remove-value with an array keeps the "removes ONE value" refusal`, async () => {
    const file = path.join(vault, assetRel);
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf-8")
        .replace("---\nbody", `concept__Movie_tags:\n  - a\n---\nbody`),
    );
    const before = fs.readFileSync(file, "utf-8");

    const out = await run([
      "--input",
      '{"property":"concept__Movie_tags","value":["","a"]}',
      "--remove-value",
    ]);

    expectRefused(out.exit);
    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("removes ONE value");
    expect(message).not.toContain("EMPTY value");
    expect(out.content).toBe(before);
  });

  // Review MEDIUM-1: `--append` with an ARRAY keeps ITS base refusal too
  // ("adds ONE value"), not the empty-item wording.
  it(`Q12 ${REQ_ITEM} control — --append with an array keeps the "adds ONE value" refusal`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--input",
      '{"property":"concept__Movie_tags","value":["","b"]}',
      "--append",
    ]);

    expectRefused(out.exit);
    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("adds ONE value");
    expect(message).not.toContain("EMPTY value");
    expect(out.content).toBe(before);
  });

  // Review LOW: the exemption is for a POPULATED array only — `[]` on
  // `--remove-value` is still refused by the empty-list branch, as before.
  it(`Q13 ${REQ_ITEM} --remove-value with an EMPTY list is still refused as an EMPTY value`, async () => {
    const file = path.join(vault, assetRel);
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf-8")
        .replace("---\nbody", `concept__Movie_tags:\n  - a\n---\nbody`),
    );
    const before = fs.readFileSync(file, "utf-8");

    const out = await run([
      "--input",
      '{"property":"concept__Movie_tags","value":[]}',
      "--remove-value",
    ]);

    expectRefused(out.exit);
    expect(`${out.stdout}\n${out.stderr}\n${out.errorLog}`).toContain("EMPTY value");
    expect(out.content).toBe(before);
  });

  // Review round 3, MEDIUM: a BOOLEAN item is a scalar, so the empty string
  // next to it is still refused (mutant Y9 narrows the scalar guard to strings).
  it(`Q14 ${REQ_ITEM} --input with a BOOLEAN item and an EMPTY item is REFUSED and writes nothing`, async () => {
    const before = fs.readFileSync(path.join(vault, assetRel), "utf-8");

    const out = await run([
      "--input",
      '{"property":"concept__Movie_tags","value":[true,""]}',
    ]);

    expectRefused(out.exit);
    const message = `${out.stdout}\n${out.stderr}\n${out.errorLog}`;
    expect(message).toContain("EMPTY value");
    expect(message).toContain("item 2 is empty");
    expect(out.content).toBe(before);
  });
});
