/**
 * Issue #4630 — `resolve <uid>` answered "UUID not found" for an asset whose
 * file is on disk, declares that uid in its frontmatter and is visible to
 * `query`.
 *
 * `resolve` looked at file NAMES only. Reproduced on the published CLI
 * 17.22.28 with every shape below except R1: a title-named note, a date-named
 * daily note, and a file whose name carries another uid than the one it
 * declares all answered "UUID not found", while `query` listed each of them
 * under its declared uid.
 *
 * The real command runs against a temp vault on the real file system — the
 * unit file next door cannot mock `fs` for this command (see its own note).
 *
 * ⛔ Boundaries kept on purpose (GREEN before and after):
 *   - R1 / R7: a file NAMED after the uid still wins, and alone;
 *   - R5 / R15: mentioning the uid is not declaring it;
 *   - R9: an unknown uid is still "UUID not found", exit 1;
 *   - R13: hidden folders are still not searched;
 *   - R14: without `--partial` a fragment does not match a longer declared uid;
 *   - R16: a file that cannot be read does not fail the lookup.
 *
 * R17 and R18 lock how the lookup is kept affordable (one unknown uid cost 14
 * to 23 seconds on a 74,000-file vault while every file was read whole): only
 * the head of a file is read, so a frontmatter block longer than the head must
 * still be read right (R17); and the files named by date or title are searched
 * before the files named after another uuid, whose turn comes only when the
 * first found nothing (R18). R19a and R19b lock that head and whole file are
 * one read of one open file: a block whose closing fence starts right after the
 * head is read from its START (R19a), not from where the head ended — where a
 * line of the body would pass for a declaration (R19b).
 *
 * R20 – R24 come from the review of PR #4654: a run of byte order marks before
 * a long block (R20); a leading segment of a declared uid, which the file-name
 * test has always accepted (R21); and `--partial`, which lists name matches
 * and declarations together (R22) without changing either the exact lookup
 * (R23) or a partial lookup that only names answer (R24).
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

const { resolveCommand, RESOLVE_FRONTMATTER_HEAD_BYTES } =
  await import("../../src/commands/resolve.js");

const NAMED = "46300000-0000-4000-8000-0000000000a1";
const TITLED = "46300000-0000-4000-8000-0000000000a2";
const DAILY = "46300000-0000-4000-8000-0000000000a3";
const NAME_SAYS = "46300000-0000-4000-8000-0000000000a4";
const FRONTMATTER_SAYS = "46300000-0000-4000-8000-0000000000a5";
const ONLY_MENTIONED = "46300000-0000-4000-8000-0000000000a6";
const UNKNOWN = "46300000-0000-4000-8000-0000000000a7";
const UPPER_ONLY = "46300000-0000-4000-8000-0000000000b1";
const UPPER_AND_MENTIONED = "46300000-0000-4000-8000-0000000000b2";
const QUOTED = "46300000-0000-4000-8000-0000000000b3";
const HIDDEN = "46300000-0000-4000-8000-0000000000b4";
const NOT_A_STRING = "46300000-0000-4000-8000-0000000000b5";
const BROKEN_YAML = "46300000-0000-4000-8000-0000000000b6";
/** Two declared uids share this fragment; no file NAME contains it. */
const PARTIAL_A = "46300000-0000-4000-8000-00000000c0c1";
const PARTIAL_B = "46300000-0000-4000-8000-00000000c0c2";
const PARTIAL_FRAGMENT = "00000000c0c";
const LONG_FRONTMATTER = "46300000-0000-4000-8000-0000000000d1";
/** Declared twice: by a title-named note and by a file named after another uuid. */
const DECLARED_TWICE = "46300000-0000-4000-8000-0000000000d3";
const NAME_OF_THE_SECOND_DECLARER = "46300000-0000-4000-8000-0000000000d4";
/** Declared by a block whose closing fence starts on the byte the head ends at. */
const FENCE_AT_THE_CUT = "46300000-0000-4000-8000-0000000000e1";
/** Written in the BODY of that note, between two rules — never declared. */
const ONLY_BEHIND_THE_FENCE = "46300000-0000-4000-8000-0000000000e2";
/** Declared by a long block that follows TWO byte order marks. */
const BEHIND_TWO_BOMS = "46300000-0000-4000-8000-0000000000e3";
/** Declared only; no file name starts with its first segment. */
const DECLARED_LEADING_SEGMENT = "4630f1f1";
const DECLARED_BY_ITS_SEGMENT = `${DECLARED_LEADING_SEGMENT}-0000-4000-8000-0000000000f1`;
/** One fragment in a file NAME and in a uid another file only DECLARES. */
const SHARED_SEGMENT = "4630abab";
const NAMED_WITH_THE_SEGMENT = `${SHARED_SEGMENT}-0000-4000-8000-0000000000a9`;
const DECLARED_WITH_THE_SEGMENT = `${SHARED_SEGMENT}-0000-4000-8000-0000000000aa`;
/** A tail only that file's NAME carries: no other file declares a uid with it. */
const TAIL_ONLY_A_NAME_CARRIES = "0000000000a9";

const asset = (uidLine: string, extra: string[] = [], body = "Body"): string =>
  [
    "---",
    uidLine,
    `exo__Asset_label: "A note"`,
    `exo__Instance_class:`,
    `  - "[[ems__Task]]"`,
    ...extra,
    "---",
    "",
    body,
    "",
  ].join("\n");

function buildVault(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "exo-4630-resolve-"));
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content, "utf-8");
  };
  write(`notes/${NAMED}.md`, asset(`exo__Asset_uid: ${NAMED}`));
  // A SECOND file declaring the uid a file is already named after.
  write("notes/Copy of the named one.md", asset(`exo__Asset_uid: ${NAMED}`));
  write("notes/A title for a name.md", asset(`exo__Asset_uid: ${TITLED}`));
  write("daily/2026-11-28.md", asset(`exo__Asset_uid: ${DAILY}`));
  write(`notes/${NAME_SAYS}.md`, asset(`exo__Asset_uid: ${FRONTMATTER_SAYS}`));
  // Mentions a uid twice — in another property and in the body — declares another.
  write(
    "notes/Mentions only.md",
    asset(
      `exo__Asset_uid: 46300000-0000-4000-8000-0000000000ff`,
      [`exo__Asset_prototype: "[[${ONLY_MENTIONED}]]"`],
      `See [[${ONLY_MENTIONED}]].`,
    ),
  );
  write(
    "notes/Upper case uid.md",
    asset(`exo__Asset_uid: ${UPPER_ONLY.toUpperCase()}`),
  );
  write(
    "notes/Upper case uid, mentioned in lower case.md",
    // The lower-case spelling sits in the FRONTMATTER (another property): the
    // body is not looked at, so a mention there would not reach the pre-filter.
    asset(`exo__Asset_uid: ${UPPER_AND_MENTIONED.toUpperCase()}`, [
      `exo__Asset_relates: "[[${UPPER_AND_MENTIONED}]]"`,
    ]),
  );
  write("notes/Quoted uid.md", asset(`exo__Asset_uid: "${QUOTED}"`));
  write(".trash/Hidden.md", asset(`exo__Asset_uid: ${HIDDEN}`));
  write(
    "notes/Uid is a list.md",
    asset(`exo__Asset_uid:\n  - ${NOT_A_STRING}`),
  );
  write(
    "notes/Broken frontmatter.md",
    `---\nexo__Asset_uid: ${BROKEN_YAML}\nexo__Asset_label: "unterminated\n  bad: [indent\n---\n\nBody\n`,
  );
  write("notes/Partial A.md", asset(`exo__Asset_uid: ${PARTIAL_A}`));
  write("notes/Partial B.md", asset(`exo__Asset_uid: ${PARTIAL_B}`));

  // The uid is declared AFTER more frontmatter than the head holds.
  write(
    "notes/Long frontmatter.md",
    [
      "---",
      `exo__Asset_label: "A note"`,
      `padding: "${"a".repeat(RESOLVE_FRONTMATTER_HEAD_BYTES + 512)}"`,
      `exo__Asset_uid: ${LONG_FRONTMATTER}`,
      "---",
      "",
      "Body",
      "",
    ].join("\n"),
  );

  // The closing fence starts on the very byte the head ends at, so the head
  // holds an opened block with no end. Behind the fence the BODY carries a
  // uid-looking line and a rule: the "block" a read that started after the
  // head would see.
  const opening = `---\nexo__Asset_uid: ${FENCE_AT_THE_CUT}\npadding: "`;
  const closingQuote = `"\n`;
  const fill =
    RESOLVE_FRONTMATTER_HEAD_BYTES -
    Buffer.byteLength(opening) -
    Buffer.byteLength(closingQuote);
  write(
    "notes/Fence right after the head.md",
    `${opening}${"a".repeat(fill)}${closingQuote}---\nexo__Asset_uid: ${ONLY_BEHIND_THE_FENCE}\n---\n\nBody\n`,
  );

  // Two byte order marks, then a block longer than the head: the reader skips
  // the whole run (#4452), so the pre-check before the whole-file read must too.
  write(
    "notes/Two byte order marks.md",
    [
      `\uFEFF\uFEFF---`,
      `padding: "${"a".repeat(RESOLVE_FRONTMATTER_HEAD_BYTES + 512)}"`,
      `exo__Asset_uid: ${BEHIND_TWO_BOMS}`,
      "---",
      "",
      "Body",
      "",
    ].join("\n"),
  );
  write(
    "notes/Leading segment.md",
    asset(`exo__Asset_uid: ${DECLARED_BY_ITS_SEGMENT}`),
  );
  write(
    `notes/${NAMED_WITH_THE_SEGMENT}.md`,
    asset(`exo__Asset_uid: ${NAMED_WITH_THE_SEGMENT}`),
  );
  write(
    "notes/Declares a uid with the segment.md",
    asset(`exo__Asset_uid: ${DECLARED_WITH_THE_SEGMENT}`),
  );

  write("notes/Declares it too.md", asset(`exo__Asset_uid: ${DECLARED_TWICE}`));
  write(
    `notes/${NAME_OF_THE_SECOND_DECLARER}.md`,
    asset(`exo__Asset_uid: ${DECLARED_TWICE}`),
  );
  return root;
}

describe("Issue #4630 — resolve finds the asset that DECLARES the uid", () => {
  let root: string;
  let exitCode: number | undefined;
  let processExitSpy: jest.SpiedFunction<typeof process.exit>;
  let consoleLogSpy: jest.SpiedFunction<typeof console.log>;
  let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;
  let consoleWarnSpy: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    root = buildVault();
    exitCode = undefined;
    processExitSpy = jest.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      exitCode = code ?? 0;
      throw new Error(`__process_exit_${code ?? 0}__`);
    }) as never);
    consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    consoleWarnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(uuid: string, extra: string[] = []): Promise<void> {
    const cmd = resolveCommand();
    try {
      await cmd.parseAsync([
        "node",
        "resolve",
        uuid,
        "--vault",
        root,
        "--format",
        "path",
        ...extra,
      ]);
    } catch (err) {
      if (!/^__process_exit_/.test(String((err as Error)?.message))) throw err;
    }
  }

  /** What the command printed to stdout, as vault-relative paths, sorted. */
  const found = (): string[] =>
    consoleLogSpy.mock.calls
      .map((c) => path.relative(root, String(c[0])))
      .sort();
  const stderr = (): string =>
    consoleErrorSpy.mock.calls.map((c) => String(c[0])).join("\n");

  const expectNotFound = (uuid: string): void => {
    expect(exitCode).toBe(1);
    expect(stderr()).toContain(`UUID not found: ${uuid}`);
    expect(consoleLogSpy).not.toHaveBeenCalled();
  };

  it("R1 a file named after the uid resolves, as before", async () => {
    await run(NAMED);
    expect(found()).toEqual([path.join("notes", `${NAMED}.md`)]);
    expect(exitCode).toBeUndefined();
  });

  it("R2 a note with a title for a name resolves by the uid it declares", async () => {
    await run(TITLED);
    expect(found()).toEqual([path.join("notes", "A title for a name.md")]);
    expect(exitCode).toBeUndefined();
  });

  it("R3 a date-named daily note resolves by the uid it declares", async () => {
    await run(DAILY);
    expect(found()).toEqual([path.join("daily", "2026-11-28.md")]);
  });

  it("R4 a file whose name carries ANOTHER uid resolves by the uid it declares", async () => {
    await run(FRONTMATTER_SAYS);
    expect(found()).toEqual([path.join("notes", `${NAME_SAYS}.md`)]);
  });

  it("R5 a uid only MENTIONED — in another property and in the body — is not found", async () => {
    await run(ONLY_MENTIONED);
    expectNotFound(ONLY_MENTIONED);
  });

  it("R6 the reported uuid is the DECLARED one, not the file name", async () => {
    consoleLogSpy.mockClear();
    const cmd = resolveCommand();
    await cmd.parseAsync([
      "node",
      "resolve",
      TITLED,
      "--vault",
      root,
      "--format",
      "json",
    ]);
    const printed = JSON.parse(String(consoleLogSpy.mock.calls[0][0])) as {
      uuid: string;
      path: string;
    };
    expect(printed.uuid).toBe(TITLED);
    expect(printed.path).toBe(path.join("notes", "A title for a name.md"));
  });

  it("R7 a file named after the uid wins alone — another file declaring it is not added", async () => {
    await run(NAMED);
    expect(found()).not.toContain(
      path.join("notes", "Copy of the named one.md"),
    );
    expect(found()).toHaveLength(1);
  });

  it("R8 --partial lists every asset whose declared uid contains the fragment", async () => {
    await run(PARTIAL_FRAGMENT, ["--partial"]);
    expect(found()).toEqual([
      path.join("notes", "Partial A.md"),
      path.join("notes", "Partial B.md"),
    ]);
  });

  it("R9 a uid nothing is named after and nothing declares is still not found", async () => {
    await run(UNKNOWN);
    expectNotFound(UNKNOWN);
  });

  it("R10a the uid on the command line may be upper case", async () => {
    await run(TITLED.toUpperCase());
    expect(found()).toEqual([path.join("notes", "A title for a name.md")]);
  });

  it("R10b a uid DECLARED in upper case is found by its lower-case form", async () => {
    await run(UPPER_ONLY);
    expect(found()).toEqual([path.join("notes", "Upper case uid.md")]);
  });

  it("R10c the same when the frontmatter also carries the uid in lower case", async () => {
    await run(UPPER_AND_MENTIONED);
    expect(found()).toEqual([
      path.join("notes", "Upper case uid, mentioned in lower case.md"),
    ]);
  });

  it("R11 a file with unparseable frontmatter does not break the lookup", async () => {
    await run(BROKEN_YAML);
    expectNotFound(BROKEN_YAML);
  });

  it("R12 a quoted uid is a declared uid", async () => {
    await run(QUOTED);
    expect(found()).toEqual([path.join("notes", "Quoted uid.md")]);
  });

  it("R13 a hidden folder is not searched for declarations either", async () => {
    await run(HIDDEN);
    expectNotFound(HIDDEN);
  });

  it("R14 without --partial a fragment does not match a longer declared uid", async () => {
    await run(PARTIAL_FRAGMENT);
    expectNotFound(PARTIAL_FRAGMENT);
  });

  it("R15 a uid that is not a plain string is not a declaration", async () => {
    await run(NOT_A_STRING);
    expectNotFound(NOT_A_STRING);
  });

  it("R16 a file that cannot be read is passed over, not a reason to fail", async () => {
    const unreadable = path.join(root, "notes", "0 unreadable.md");
    fs.writeFileSync(unreadable, asset(`exo__Asset_uid: ${UNKNOWN}`), "utf-8");
    fs.chmodSync(unreadable, 0o000);
    try {
      await run(TITLED);
    } finally {
      fs.chmodSync(unreadable, 0o644);
    }
    expect(found()).toEqual([path.join("notes", "A title for a name.md")]);
    expect(exitCode).toBeUndefined();
  });

  it("R17 a uid declared beyond the head of the file is found — the block is read whole", async () => {
    await run(LONG_FRONTMATTER);
    expect(found()).toEqual([path.join("notes", "Long frontmatter.md")]);
  });

  it("R19a a block whose closing fence starts right after the head is read whole, from its start", async () => {
    await run(FENCE_AT_THE_CUT);
    expect(found()).toEqual([
      path.join("notes", "Fence right after the head.md"),
    ]);
  });

  it("R19b a uid-looking line behind that fence, in the body, is not a declaration", async () => {
    await run(ONLY_BEHIND_THE_FENCE);
    expectNotFound(ONLY_BEHIND_THE_FENCE);
  });

  it("R20 a long block behind a RUN of byte order marks is read whole too", async () => {
    await run(BEHIND_TWO_BOMS);
    expect(found()).toEqual([path.join("notes", "Two byte order marks.md")]);
  });

  it("R21 the leading segment of a DECLARED uid resolves it, as it resolves a file name", async () => {
    await run(DECLARED_LEADING_SEGMENT);
    expect(found()).toEqual([path.join("notes", "Leading segment.md")]);
  });

  it("R22 --partial lists the file whose NAME contains the fragment together with the asset that DECLARES a uid containing it", async () => {
    await run(SHARED_SEGMENT, ["--partial"]);
    expect(found()).toEqual([
      path.join("notes", `${NAMED_WITH_THE_SEGMENT}.md`),
      path.join("notes", "Declares a uid with the segment.md"),
    ]);
  });

  it("R23 without --partial the file NAMED after that segment still wins alone", async () => {
    await run(SHARED_SEGMENT);
    expect(found()).toEqual([
      path.join("notes", `${NAMED_WITH_THE_SEGMENT}.md`),
    ]);
  });

  it("R24 --partial still lists a file by its NAME when nothing else declares the fragment", async () => {
    await run(TAIL_ONLY_A_NAME_CARRIES, ["--partial"]);
    expect(found()).toEqual([
      path.join("notes", `${NAMED_WITH_THE_SEGMENT}.md`),
    ]);
  });

  it("R18 a declaration in a file named by title is returned alone — files named after another uuid are searched only when it is not there", async () => {
    await run(DECLARED_TWICE);
    expect(found()).toEqual([path.join("notes", "Declares it too.md")]);
  });
});
