/**
 * req 0aaee5d2-d0ab-4bb3-8cae-4a8189187352 (RFC c9ba1882, step 1) —
 * `cli set-property` refuses to replace a NON-EMPTY list on disk with a scalar,
 * and `--append` (or `"append": true` in --input) adds ONE value to the list.
 *
 * Measured on the published CLI 17.22.33 before the fix (RFC §С1): a scalar
 * `--value` over a list of two links answered rc=0 / "changed":true and left
 * ONE link on disk.
 *
 * Drives the REAL `setPropertyCommand()` with command-line arguments — the form
 * a user (or a bot wrapper) types — for BOTH entry doors (`--property/--value`
 * and `--input`), against a temp vault, and judges the bytes read back from disk.
 *
 * Axis names are the machine keys of `set-property.append-0aaee5d2.spec.json`
 * (`red_re`), the first token of each title (integration-test-revert-verify §A104).
 *
 *   R1–R5  the refusal (two doors, one-item list, flow list, --dry-run)
 *   R6–R12 controls and gate-2 axes: array replaces, scalar over scalar, empty
 *          list, bare key, exit code on a trigger-word name, canonical key
 *          (aliases), ISO timestamp is a scalar
 *   Y1–Y7  layouts the line reader misreads — refused (YAML cross-check)
 *   A1–A16 --append: order, no-op repeat, link identity, absent / scalar / empty
 *          list, --input append, array refused, guarded fence, bad append, empty
 *          list, block scalar, the flag with --input, empty value, flag beats
 *          "append": false, comments kept (one inserted line), aliases, CRLF,
 *          bare wikilink (A17), duplicated key (A18); R13 scalar over a bare link
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { expectNaturalExit, expectRefused } from "./helpers/exit-assertions.js";

const { setPropertyCommand } = await import("../../src/commands/set-property.js");

const REQ = "@req:0aaee5d2-d0ab-4bb3-8cae-4a8189187352";

const DIR = "assetspaces/kitelev/exoas-my/things";
const ANCHOR = "a1a1a1a1-0000-4000-8000-0000000000a1";
const ASSET = "b1b1b1b1-0000-4000-8000-0000000000b1";
const L1 = "c1c1c1c1-0000-4000-8000-0000000000c1";
const L2 = "c2c2c2c2-0000-4000-8000-0000000000c2";
const L3 = "c3c3c3c3-0000-4000-8000-0000000000c3";
const STALE = "2020-01-01T00:00:00";
const CLOCK = "2026-12-03T10:00:00Z";
const STAMP = "2026-12-03T15:00:00";
const OLD_MTIME = new Date("2019-06-01T00:00:00Z");

const REL = `${DIR}/${ASSET}.md`;

/** An asset whose frontmatter lines are given RAW (lists included). */
function assetText(extraLines: string[]): string {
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
  ].join("\n");
}

const LIST_OF_TWO = [
  "exo__Asset_relates:",
  `  - "[[${L1}]]"`,
  `  - "[[${L2}]]"`,
];

describe(`req 0aaee5d2: set-property refuses a scalar over a list and --append adds one value`, () => {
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

  function seed(extraLines: string[]): Buffer {
    fs.writeFileSync(abs(), assetText(extraLines));
    fs.utimesSync(abs(), OLD_MTIME, OLD_MTIME);
    return fs.readFileSync(abs());
  }

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "cli-0aaee5d2-"));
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

  // ── the refusal ──────────────────────────────────────────────────────────

  it(`R1 --value scalar over a list of two is refused (exit 1, file untouched, message names property, count and both exits) ${REQ}`, async () => {
    const before = seed(LIST_OF_TWO);
    const out = await run(["--property", "exo__Asset_relates", "--value", `[[${L3}]]`]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("exo__Asset_relates");
    expect(out.message).toContain("2 values");
    expect(out.message).toContain("--append");
    expect(out.message).toContain("--input");
    expect(out.message).toContain("array");
  });

  it(`R2 --input with a scalar value over a list is refused the same way ${REQ}`, async () => {
    const before = seed(LIST_OF_TWO);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L3}]]` }),
    ]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("2 values");
  });

  it(`R3 a list of ONE item is a list too — a different scalar over it is refused ${REQ}`, async () => {
    const before = seed(["exo__Asset_relates:", `  - "[[${L1}]]"`]);
    const out = await run(["--property", "exo__Asset_relates", "--value", `[[${L3}]]`]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("1 value on disk");
  });

  it(`R4 a FLOW list [a, b] is a list — a scalar over it is refused ${REQ}`, async () => {
    const before = seed(["ems__Effort_tags: [alpha, beta]"]);
    const out = await run(["--property", "ems__Effort_tags", "--value", "gamma"]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("2 values");
  });

  it(`R5 --dry-run refuses exactly like the real call ${REQ}`, async () => {
    const before = seed(LIST_OF_TWO);
    const out = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L3}]]`,
      "--dry-run",
    ]);
    expectRefusedUntouched(out, before);
    expect(out.message).not.toContain("DRY RUN PREVIEW");
    expect(out.message).toContain("Refusing to replace a list with a scalar");
  });

  // ── controls: what does NOT change ───────────────────────────────────────

  it(`R6 an array of ONE via --input replaces the list with exactly that value ${REQ}`, async () => {
    seed(LIST_OF_TWO);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: [`[[${L3}]]`] }),
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(`exo__Asset_relates:\n  - "[[${L3}]]"\nexo__Asset_updatedAt`);
    expect(out.content).not.toContain(L1);
  });

  it(`R7 a scalar over a scalar is written as before ${REQ}`, async () => {
    seed(["youtube__Video_channel: Old channel"]);
    const out = await run(["--property", "youtube__Video_channel", "--value", "New channel"]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain("youtube__Video_channel: New channel");
    expect(out.echo.changed).toBe(true);
  });

  it(`R8 a scalar over an EMPTY list (key: []) is written — nothing to lose ${REQ}`, async () => {
    seed(["ems__Effort_tags: []"]);
    const out = await run(["--property", "ems__Effort_tags", "--value", "gamma"]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain("ems__Effort_tags: gamma");
  });

  // ── --append ─────────────────────────────────────────────────────────────

  it(`A1 --append adds the value LAST, earlier items kept in order and byte-for-byte ${REQ}`, async () => {
    seed(LIST_OF_TWO);
    const out = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L3}]]`,
      "--append",
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(
      `exo__Asset_relates:\n  - "[[${L1}]]"\n  - "[[${L2}]]"\n  - "[[${L3}]]"\n`,
    );
    expect(out.content).toContain(`exo__Asset_updatedAt: ${STAMP}`);
    expect(out.echo.changed).toBe(true);
    expect(out.echo.append).toBe(true);
  });

  it(`A2 repeating the same --append is a no-op (bytes, mtime and updatedAt untouched, changed:false) ${REQ}`, async () => {
    seed(LIST_OF_TWO);
    const args = ["--property", "exo__Asset_relates", "--value", `[[${L3}]]`, "--append"];
    const first = await run(args);
    expectNaturalExit(first.exit);
    fs.utimesSync(abs(), OLD_MTIME, OLD_MTIME);
    const second = await run(args);
    expectNaturalExit(second.exit);
    expect(second.bytes.equals(first.bytes)).toBe(true);
    expect(second.mtimeMs).toBe(OLD_MTIME.getTime());
    expect(second.echo.changed).toBe(false);
    expect(second.echo).not.toHaveProperty("updatedAt");
  });

  it(`A3 a bare link equals the same link with an alias — --append is a no-op ${REQ}`, async () => {
    const before = seed([
      "exo__Asset_relates:",
      `  - "[[${L1}|Link one]]"`,
      `  - "[[${L2}]]"`,
    ]);
    const out = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L1}]]`,
      "--append",
    ]);
    expectNaturalExit(out.exit);
    expect(out.bytes.equals(before)).toBe(true);
    expect(out.echo.changed).toBe(false);
  });

  it(`A4 --append on an absent property gives a list of one; on a scalar gives [old, new] ${REQ}`, async () => {
    seed([]);
    const absent = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L1}]]`,
      "--append",
    ]);
    expectNaturalExit(absent.exit);
    expect(absent.content).toContain(`exo__Asset_relates:\n  - "[[${L1}]]"\n`);

    seed([`exo__Asset_relates: "[[${L1}]]"`]);
    const scalar = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L2}]]`,
      "--append",
    ]);
    expectNaturalExit(scalar.exit);
    expect(scalar.content).toContain(
      `exo__Asset_relates:\n  - "[[${L1}]]"\n  - "[[${L2}]]"\n`,
    );
  });

  it(`A5 "append": true in --input appends like the flag ${REQ}`, async () => {
    seed(LIST_OF_TWO);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L3}]]`, append: true }),
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(
      `exo__Asset_relates:\n  - "[[${L1}]]"\n  - "[[${L2}]]"\n  - "[[${L3}]]"\n`,
    );
  });

  it(`A6 --append with an ARRAY value is refused before any write ${REQ}`, async () => {
    const before = seed(LIST_OF_TWO);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: [`[[${L3}]]`] }),
      "--append",
    ]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("--append adds ONE value");
  });

  it(`A7 --append on a guarded property is refused with the dedicated command named ${REQ}`, async () => {
    const before = seed([`ems__Effort_status: "[[${L1}]]"`]);
    const out = await run([
      "--property",
      "ems__Effort_status",
      "--value",
      `[[${L2}]]`,
      "--append",
    ]);
    expectRefused(out.exit);
    expect(out.bytes.equals(before)).toBe(true);
    expect(out.message).toContain("ems__Effort_status");
    expect(out.message).toMatch(/apply|mark-done|start-effort/);
  });

  it(`A8 a non-boolean "append" in --input is refused ${REQ}`, async () => {
    const before = seed(LIST_OF_TWO);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L3}]]`, append: "yes" }),
    ]);
    expectRefused(out.exit);
    expect(out.bytes.equals(before)).toBe(true);
    expect(out.message).toContain("--input.append must be a boolean");
  });

  it(`A9 --append on an EMPTY list (key: []) gives a list of one ${REQ}`, async () => {
    seed(["ems__Effort_tags: []"]);
    const out = await run(["--property", "ems__Effort_tags", "--value", "gamma", "--append"]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain("ems__Effort_tags:\n  - gamma\n");
  });

  it(`A10 --append on a BLOCK scalar makes it the first item, body re-indented under its dash ${REQ}`, async () => {
    seed(["ztlk__Note_text: |-", "  first line", "  second line"]);
    const out = await run(["--property", "ztlk__Note_text", "--value", "added", "--append"]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(
      "ztlk__Note_text:\n  - |-\n    first line\n    second line\n  - added\n",
    );
  });

  it(`A11 the --append FLAG works with --input too (scalar value) ${REQ}`, async () => {
    seed(LIST_OF_TWO);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L3}]]` }),
      "--append",
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(
      `exo__Asset_relates:\n  - "[[${L1}]]"\n  - "[[${L2}]]"\n  - "[[${L3}]]"\n`,
    );
  });

  // ── gate-2 review round: layouts the line reader misreads, exit code, keys ──

  /** The YAML forms whose list (or mapping) the line-based reader does not see. */
  const MISREAD_FORMS: [string, string, string[]][] = [
    ["Y1 items indented four spaces", "exo__Asset_relates", ["exo__Asset_relates:", `    - "[[${L1}]]"`, `    - "[[${L2}]]"`]],
    ["Y2 a comment on the key line", "exo__Asset_relates", ["exo__Asset_relates: # links", `  - "[[${L1}]]"`, `  - "[[${L2}]]"`]],
    ["Y3 a flow list with a trailing comment", "ems__Effort_tags", ["ems__Effort_tags: [alpha, beta] # two"]],
    ["Y4 a blank line between the key and its items", "exo__Asset_relates", ["exo__Asset_relates:", "", `  - "[[${L1}]]"`, `  - "[[${L2}]]"`]],
    ["Y5 an anchor on the list", "ems__Effort_tags", ["ems__Effort_tags: &t", "  - alpha", "  - beta"]],
    ["Y6 a nested mapping under the key", "ems__Effort_meta", ["ems__Effort_meta:", "  a: one", "  b: two"]],
  ];
  for (const [title, prop, lines] of MISREAD_FORMS) {
    it(`${title} — a scalar over it is refused (exit 1, file untouched) ${REQ}`, async () => {
      const before = seed(lines);
      const out = await run(["--property", prop, "--value", "gamma"]);
      expectRefusedUntouched(out, before);
      expect(out.message).toContain(`Refusing to write "${prop}"`);
      if (title.startsWith("Y6")) {
        // A mapping is not a list: the way out is to remove it, not an array.
        expect(out.message).toContain("remove-property");
      } else {
        expect(out.message).toContain("--input");
        expect(out.message).toContain("array");
      }
    });
  }

  it(`Y7 --append onto a four-space-indented list is refused too (it would rewrite the list) ${REQ}`, async () => {
    const before = seed(["exo__Asset_relates:", `    - "[[${L1}]]"`, `    - "[[${L2}]]"`]);
    const out = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L3}]]`,
      "--append",
    ]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain(`Refusing to write "exo__Asset_relates"`);
  });

  it(`R9 a scalar over a BARE key (key: with no items) is written — nothing to lose ${REQ}`, async () => {
    seed(["ems__Effort_tags:"]);
    const out = await run(["--property", "ems__Effort_tags", "--value", "gamma"]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain("ems__Effort_tags: gamma");
  });

  it(`R10 the exit code is 1 even when the PROPERTY NAME holds a word the message classifier routes on ${REQ}`, async () => {
    const before = seed(["ems__Effort_transitionModifiedNotes:", "  - one", "  - two"]);
    const out = await run([
      "--property",
      "ems__Effort_transitionModifiedNotes",
      "--value",
      "three",
    ]);
    // The FIRST exit is the one a real process ends on: jest mocks process.exit,
    // so a handler that falls through after it would record a second code.
    expect(out.exit[0]).toBe(1);
    expect(out.bytes.equals(before)).toBe(true);
  });

  it(`R11 the form is read under the CANONICAL key — exo__Asset_aliases over aliases: [Alpha, Beta] is refused ${REQ}`, async () => {
    const before = seed(["aliases: [Alpha, Beta]"]);
    const out = await run(["--property", "exo__Asset_aliases", "--value", "Gamma"]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("2 values");
  });

  it(`R12 an ISO timestamp on disk is a scalar, not a mapping — a new scalar over it is written ${REQ}`, async () => {
    seed(["ems__Reminder_at: 2026-12-01T10:00:00"]);
    const out = await run(["--property", "ems__Reminder_at", "--value", "2026-12-02T11:00:00"]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain("ems__Reminder_at: 2026-12-02T11:00:00");
  });

  it(`A12 --append with an EMPTY value is refused by the empty-value guard ${REQ}`, async () => {
    const before = seed(LIST_OF_TWO);
    const out = await run(["--property", "exo__Asset_relates", "--value", "", "--append"]);
    expectRefused(out.exit);
    expect(out.bytes.equals(before)).toBe(true);
    expect(out.message).toContain("EMPTY value");
  });

  it(`A13 the --append FLAG wins over "append": false in --input ${REQ}`, async () => {
    seed(LIST_OF_TWO);
    const out = await run([
      "--input",
      JSON.stringify({ property: "exo__Asset_relates", value: `[[${L3}]]`, append: false }),
      "--append",
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(
      `exo__Asset_relates:\n  - "[[${L1}]]"\n  - "[[${L2}]]"\n  - "[[${L3}]]"\n`,
    );
  });

  it(`A14 --append keeps comment lines and blank lines inside the list — the file gains exactly ONE line ${REQ}`, async () => {
    const listLines = [
      "aliases:",
      "  # Русские",
      '  - "Alpha"',
      "  # second group",
      "",
      '  - "Beta"',
    ];
    const before = seed(listLines).toString("utf-8");
    const out = await run(["--property", "exo__Asset_aliases", "--value", "Gamma", "--append"]);
    expectNaturalExit(out.exit);
    const expected = before
      .replace('  - "Beta"\n', '  - "Beta"\n  - Gamma\n')
      .replace(`exo__Asset_updatedAt: ${STALE}`, `exo__Asset_updatedAt: ${STAMP}`);
    expect(out.content).toBe(expected);
  });

  it(`A15 --append via exo__Asset_aliases onto aliases: [Alpha, Beta] appends under the canonical key ${REQ}`, async () => {
    seed(["aliases: [Alpha, Beta]"]);
    const out = await run(["--property", "exo__Asset_aliases", "--value", "Gamma", "--append"]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain("aliases:\n  - Alpha\n  - Beta\n  - Gamma\n");
    expect(out.content).not.toContain("exo__Asset_aliases:");
  });

  it(`A16 the inserted line takes the block's line ending (CRLF stays CRLF) ${REQ}`, async () => {
    const crlf = assetText(LIST_OF_TWO).replace(/\n/g, "\r\n");
    fs.writeFileSync(abs(), crlf);
    const out = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L3}]]`,
      "--append",
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(
      `exo__Asset_relates:\r\n  - "[[${L1}]]"\r\n  - "[[${L2}]]"\r\n  - "[[${L3}]]"\r\n`,
    );
    expect(out.content.replace(/\r\n/g, "")).not.toContain("\n");
  });

  // ── gate-2 review round 3 ────────────────────────────────────────────────

  it(`R13 a scalar over an UNQUOTED wikilink scalar is written as on main (the form is repaired) ${REQ}`, async () => {
    seed([`exo__Asset_relates: [[${L1}]]`]);
    const out = await run(["--property", "exo__Asset_relates", "--value", `[[${L2}]]`]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(`exo__Asset_relates: "[[${L2}]]"`);
  });

  it(`A17 --append onto an UNQUOTED wikilink scalar makes it a QUOTED first item ${REQ}`, async () => {
    seed([`exo__Asset_relates: [[${L1}]]`]);
    const out = await run([
      "--property",
      "exo__Asset_relates",
      "--value",
      `[[${L2}]]`,
      "--append",
    ]);
    expectNaturalExit(out.exit);
    expect(out.content).toContain(
      `exo__Asset_relates:\n  - "[[${L1}]]"\n  - "[[${L2}]]"\n`,
    );
  });

  it(`A18 --append onto a key that stands TWICE in the frontmatter is refused, file untouched ${REQ}`, async () => {
    const before = seed([
      "ems__Effort_tags:",
      "  - a",
      "youtube__Video_channel: x",
      "ems__Effort_tags:",
      "  - b",
      "  - c",
    ]);
    const out = await run(["--property", "ems__Effort_tags", "--value", "new", "--append"]);
    expectRefusedUntouched(out, before);
    expect(out.message).toContain("appears 2 times");
  });
});
