/**
 * req f719510f — `create` and `create-batch` REFUSE the `01 Inbox/` fail-open
 * when the class demonstrably has a home elsewhere: both co-location priorities
 * declined (no ontology folder from `exo__Asset_isDefinedBy`, no sibling that
 * shares the anchor) while instances of the class live in a folder other than
 * the vault root and the inbox. Exit 2, nothing written, the message lists the
 * homes with their anchors and names `--allow-inbox`; that flag (per item
 * `"allowInbox": true`, or `--allow-inbox` for the whole batch) restores the
 * previous write + warning (req ec3e7b15).
 *
 * The condition is the very one req ec3e7b15 warns on (same scan, same filter),
 * so its silent-case axes (W3, W5, W6 in create-failopen-inbox-warning) keep
 * locking the cases that must NOT be refused.
 *
 * Revert-verify (~/dotfiles/.claude/rules/integration-test-revert-verify.md):
 * the mutants live in `create-inbox-refusal-f719510f.{create,batch,helpers,errors}.spec.json`
 * (run with ~/.claude/bin/mutant-driver.py); each names the exact axes it reddens.
 * R3, R5, R6, R7, R20 are the controls that must stay green when the refusal
 * itself is dropped.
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

const { createCommand } = await import("../../src/commands/create.js");
const { createBatchCommand } = await import(
  "../../src/commands/create-batch.js"
);

const REQ = "@req:f719510f-021b-49ef-82dc-f763bb624b31";
const CLASS_UID = "b0474610-5fa7-4ec4-a947-f85f26e93455";
/** A class with no instances anywhere in the fixture vault. */
const LONELY_CLASS_UID = "aaaaaaaa-0000-0000-0000-000000000000";
const SIBLING_DIR = "assetspaces/kitelev/exoas-exodev/inbox";
const OTHER_DIR = "assetspaces/kitelev/exoas-other/notes";
const ONTOLOGY_UID = "32d2374c-aaaa-bbbb-cccc-000000000000";
const ONTOLOGY_DIR = "assetspaces/kitelev/exoas-exodev/exodev";
const HOME_ANCHOR_UID = "5eedf00d-0000-4000-8000-000000000001";
const INBOX = "01 Inbox";
const PREFIX = "CO_LOCATION_FAIL_OPEN_REFUSED:";

function md(frontmatter: Record<string, string>): string {
  const lines = ["---"];
  for (const [k, v] of Object.entries(frontmatter)) lines.push(`${k}: ${v}`);
  lines.push("---", "");
  return lines.join("\n");
}

function writeSibling(
  vault: string,
  dir: string,
  uid: string,
  classUid: string,
  isDefinedBy: string | null,
): void {
  const abs = path.join(vault, dir);
  fs.mkdirSync(abs, { recursive: true });
  const front: Record<string, string> = {
    exo__Asset_uid: uid,
    exo__Instance_class: `"[[${classUid}]]"`,
    exo__Asset_label: `sibling ${uid}`,
  };
  if (isDefinedBy !== null) front.exo__Asset_isDefinedBy = `"${isDefinedBy}"`;
  fs.writeFileSync(path.join(abs, `${uid}.md`), md(front));
}

function writeOntology(vault: string): void {
  const abs = path.join(vault, ONTOLOGY_DIR);
  fs.mkdirSync(abs, { recursive: true });
  fs.writeFileSync(
    path.join(abs, `${ONTOLOGY_UID}.md`),
    md({ exo__Asset_uid: ONTOLOGY_UID, exo__Asset_label: "$exodev" }),
  );
}

/** Every `.md` under the vault, vault-relative and sorted. */
function mdFiles(vault: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith(".md")) out.push(path.relative(vault, abs));
    }
  };
  walk(vault);
  return out.sort();
}

describe("req f719510f: `create` refuses the inbox fail-open when the class has a home", () => {
  let vault: string;
  let stdoutChunks: string[];
  let stderrChunks: string[];
  let exitCodes: number[];

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "cli-f719510f-"));
    fs.mkdirSync(path.join(vault, INBOX), { recursive: true });
    stdoutChunks = [];
    stderrChunks = [];
    exitCodes = [];
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
      return undefined as never;
    }) as never);
    const sink =
      (chunks: string[]) =>
      (chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
        chunks.push(String(chunk));
        const cb =
          typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        if (typeof cb === "function") (cb as () => void)();
        return true;
      };
    jest.spyOn(process.stdout, "write").mockImplementation(sink(stdoutChunks) as never);
    jest.spyOn(process.stderr, "write").mockImplementation(sink(stderrChunks) as never);
    // ErrorHandler prints refusals with console.error — part of the subject.
    jest.spyOn(console, "error").mockImplementation(((...args: unknown[]) => {
      stderrChunks.push(args.map(String).join(" ") + "\n");
    }) as never);
    jest.spyOn(console, "log").mockImplementation(((...args: unknown[]) => {
      stdoutChunks.push(args.map(String).join(" ") + "\n");
    }) as never);
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  async function runCreate(
    classArg: string,
    extraArgs: string[],
  ): Promise<{ exit: number[]; stdout: string; stderr: string }> {
    await createCommand().parseAsync(
      [
        "--class",
        classArg,
        "--label",
        "E2E-TEST inbox refusal",
        "--vault",
        vault,
        "--skip-wikilink-validation",
        ...extraArgs,
      ],
      { from: "user" },
    );
    return {
      exit: [...exitCodes],
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    };
  }

  async function runBatch(
    items: Record<string, unknown>[],
    extraArgs: string[] = [],
  ): Promise<{ exit: number[]; stdout: string; stderr: string }> {
    const input = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "cli-f719510f-in-")),
      "items.json",
    );
    fs.writeFileSync(input, JSON.stringify(items));
    try {
      await createBatchCommand().parseAsync(
        [input, "--vault", vault, "--skip-wikilink-validation", ...extraArgs],
        { from: "user" },
      );
    } finally {
      fs.rmSync(path.dirname(input), { recursive: true, force: true });
    }
    return {
      exit: [...exitCodes],
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    };
  }

  /** Two siblings of CLASS_UID with the `!kitelev` anchor in SIBLING_DIR. */
  function seedHome(): void {
    writeSibling(vault, SIBLING_DIR, "1111aaaa-0000-0000-0000-000000000001", CLASS_UID, "[[!kitelev]]");
    writeSibling(vault, SIBLING_DIR, "1111aaaa-0000-0000-0000-000000000002", CLASS_UID, "[[!kitelev]]");
  }

  it(`R1 ${REQ} no anchor + the class has a home → exit 2, nothing written, the homes and --allow-inbox named`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(PREFIX);
    expect(r.stderr).toContain("exo__Asset_isDefinedBy is absent");
    expect(r.stderr).toContain(`${SIBLING_DIR} (2) — anchor [[!kitelev]] (2)`);
    expect(r.stderr).toContain("--allow-inbox");
  });

  it(`R1b ${REQ} scripts key on the prefix at the START of a line`, async () => {
    seedHome();

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit[0]).toBe(2);
    expect(r.stderr.split("\n").some((line) => line.startsWith(PREFIX))).toBe(true);
  });

  it(`R2 ${REQ} the refusal is the same under --dry-run: exit 2, no preview`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, ["--dry-run"]);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(PREFIX);
    expect(r.stderr).not.toContain("DRY RUN PREVIEW");
  });

  it(`R3 ${REQ} --allow-inbox restores the previous behaviour: inbox, exit 0, the warning`, async () => {
    seedHome();

    const r = await runCreate(CLASS_UID, ["--allow-inbox"]);

    expect(r.exit).not.toContain(2);
    expect(r.exit.every((code) => code === 0)).toBe(true);
    const result = JSON.parse(r.stdout.trim());
    expect(result.path).toBe(`${INBOX}/${result.uuid}.md`);
    expect(fs.existsSync(path.join(vault, result.path))).toBe(true);
    expect(r.stderr).toContain("co-location fail-open");
    expect(r.stderr).not.toContain(PREFIX);
  });

  it(`R4 ${REQ} a !-anchor that resolves nothing and no sibling shares → exit 2, nothing written`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, [
      "--property",
      "exo__Asset_isDefinedBy=[[!someoneelse]]",
    ]);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(
      "exo__Asset_isDefinedBy=[[!someoneelse]] resolved no folder and no sibling shares that anchor",
    );
  });

  it(`R5 ${REQ} a class with no instances still falls back to the inbox (not refused)`, async () => {
    seedHome();

    const r = await runCreate(LONELY_CLASS_UID, []);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const result = JSON.parse(r.stdout.trim());
    expect(result.path).toBe(`${INBOX}/${result.uuid}.md`);
    expect(r.stderr).not.toContain(PREFIX);
  });

  it(`R6 ${REQ} an anchor-less sibling places an anchor-less asset next to it (priority 2 unchanged)`, async () => {
    seedHome();
    writeSibling(vault, OTHER_DIR, "6666aaaa-0000-0000-0000-000000000001", CLASS_UID, null);

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const result = JSON.parse(r.stdout.trim());
    expect(result.path).toBe(`${OTHER_DIR}/${result.uuid}.md`);
    expect(r.stderr).not.toContain(PREFIX);
  });

  it(`R7 ${REQ} an anchor that resolves to an ontology places into its folder (priority 1 unchanged)`, async () => {
    seedHome();
    writeOntology(vault);

    const r = await runCreate(CLASS_UID, [
      "--property",
      `exo__Asset_isDefinedBy=[[${ONTOLOGY_UID}]]`,
    ]);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const result = JSON.parse(r.stdout.trim());
    expect(result.path).toBe(`${ONTOLOGY_DIR}/${result.uuid}.md`);
    expect(r.stderr).not.toContain(PREFIX);
  });

  it(`R8 ${REQ} the message names the anchor uid of the most populated home first, with every home's anchors`, async () => {
    for (let i = 1; i <= 3; i++) {
      writeSibling(vault, OTHER_DIR, `8888aaaa-0000-0000-0000-00000000000${i}`, CLASS_UID, `[[${HOME_ANCHOR_UID}]]`);
    }
    // A minority anchor in the same home: anchors are listed most-used first.
    writeSibling(vault, OTHER_DIR, "8888aaaa-0000-0000-0000-000000000009", CLASS_UID, "[[!aaa-minority]]");
    writeSibling(vault, SIBLING_DIR, "8888bbbb-0000-0000-0000-000000000001", CLASS_UID, "[[!kitelev]]");

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit[0]).toBe(2);
    const home1 = r.stderr.indexOf(
      `${OTHER_DIR} (4) — anchor [[${HOME_ANCHOR_UID}]] (3), [[!aaa-minority]] (1)`,
    );
    const home2 = r.stderr.indexOf(`${SIBLING_DIR} (1) — anchor [[!kitelev]] (1)`);
    expect(home1).toBeGreaterThan(-1);
    expect(home2).toBeGreaterThan(home1);
  });

  it(`R9 ${REQ} create-batch: one refused item among three → exit 2, no file at all, the item index named`, async () => {
    seedHome();
    writeOntology(vault);
    const before = mdFiles(vault);

    const r = await runBatch([
      { class: CLASS_UID, label: "ok 0", properties: { exo__Asset_isDefinedBy: `[[${ONTOLOGY_UID}]]` } },
      { class: CLASS_UID, label: "refused 1" },
      { class: LONELY_CLASS_UID, label: "ok 2" },
    ]);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(`item[1] "refused 1": ${PREFIX}`);
    expect(r.stderr).not.toContain("item[0]");
    expect(r.stderr).not.toContain("item[2]");
  });

  it(`R10 ${REQ} create-batch: "allowInbox": true on the item writes it into the inbox`, async () => {
    seedHome();

    const r = await runBatch([
      { class: CLASS_UID, label: "consented", allowInbox: true },
    ]);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const inbox = mdFiles(vault).filter((f) => f.startsWith(`${INBOX}/`));
    expect(inbox).toHaveLength(1);
  });

  it(`R11 ${REQ} create-batch: --allow-inbox consents for every item`, async () => {
    seedHome();

    const r = await runBatch(
      [
        { class: CLASS_UID, label: "a" },
        { class: CLASS_UID, label: "b" },
      ],
      ["--allow-inbox"],
    );

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const inbox = mdFiles(vault).filter((f) => f.startsWith(`${INBOX}/`));
    expect(inbox).toHaveLength(2);
  });

  /** Four homes of one sibling each: exoas-h1 … exoas-h4 (ties sort by folder). */
  function seedFourHomes(): void {
    for (let i = 1; i <= 4; i++) {
      writeSibling(vault, `assetspaces/kitelev/exoas-h${i}/notes`, `d13d0000-0000-0000-0000-00000000000${i}`, CLASS_UID, `[[!h${i}]]`);
    }
  }

  it(`R13 ${REQ} more than three homes: only the top three are listed`, async () => {
    seedFourHomes();

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit[0]).toBe(2);
    expect(r.stderr).toContain("assetspaces/kitelev/exoas-h1/notes (1)");
    expect(r.stderr).toContain("assetspaces/kitelev/exoas-h3/notes (1)");
    expect(r.stderr).not.toContain("assetspaces/kitelev/exoas-h4/notes (1)");
  });

  it(`R13b ${REQ} more than three homes: the rest are counted`, async () => {
    seedFourHomes();

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit[0]).toBe(2);
    expect(r.stderr).toContain("+1 more home(s)");
  });

  it(`R14 ${REQ} a home whose siblings carry no anchor is listed as "no anchor"`, async () => {
    writeSibling(vault, OTHER_DIR, "d14d0000-0000-0000-0000-000000000001", CLASS_UID, null);

    const r = await runCreate(CLASS_UID, [
      "--property",
      "exo__Asset_isDefinedBy=[[!someoneelse]]",
    ]);

    expect(r.exit[0]).toBe(2);
    expect(r.stderr).toContain(`${OTHER_DIR} (1) — anchor no anchor (1)`);
  });

  it(`R15 ${REQ} create-batch: "allowInbox": null is an absent key — the item is refused for the inbox, not for its shape`, async () => {
    seedHome();

    const r = await runBatch([
      { class: CLASS_UID, label: "nulled", allowInbox: null },
    ]);

    expect(r.exit[0]).toBe(2);
    expect(r.stderr).toContain(`item[0] "nulled": ${PREFIX}`);
    expect(r.stderr).not.toContain("must be a boolean");
  });

  it(`R16 ${REQ} an EMPTY anchor is refused like an absent one, and named "empty"`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, ["--property", "exo__Asset_isDefinedBy="]);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(PREFIX);
  });

  it(`R16b ${REQ} an empty anchor is described as "empty", not "absent" (seen on the consented path)`, async () => {
    seedHome();

    const r = await runCreate(CLASS_UID, [
      "--property",
      "exo__Asset_isDefinedBy=",
      "--allow-inbox",
    ]);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    expect(r.stderr).toContain("exo__Asset_isDefinedBy is empty");
  });

  it(`R17 ${REQ} a uid anchor with no file behind it is refused`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, [
      "--property",
      "exo__Asset_isDefinedBy=[[0000beef-0000-4000-8000-000000000000]]",
    ]);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(PREFIX);
  });

  it(`R18 ${REQ} an anchor written as bare text (no [[ ]]) that resolves nothing is refused`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, [
      "--property",
      "exo__Asset_isDefinedBy=nowhere-anchor",
    ]);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(PREFIX);
  });

  it(`R19 ${REQ} the class passed by UID while its siblings reference it by LABEL still has a home`, async () => {
    // The class definition carries the label the siblings use.
    const defDir = path.join(vault, "assetspaces/kitelev/exoas-probe/probe");
    fs.mkdirSync(defDir, { recursive: true });
    fs.writeFileSync(
      path.join(defDir, `${CLASS_UID}.md`),
      md({ exo__Asset_uid: CLASS_UID, exo__Asset_label: "probe__Thing" }),
    );
    writeSibling(vault, SIBLING_DIR, "1919aaaa-0000-0000-0000-000000000001", "probe__Thing", "[[!kitelev]]");
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(`${SIBLING_DIR} (1) — anchor [[!kitelev]] (1)`);
  });

  it(`R20 ${REQ} a subfolder of the inbox is not a home: siblings only there → inbox, not refused`, async () => {
    writeSibling(vault, `${INBOX}/sub`, "2020aaaa-0000-0000-0000-000000000001", CLASS_UID, "[[!kitelev]]");

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const result = JSON.parse(r.stdout.trim());
    expect(result.path).toBe(`${INBOX}/${result.uuid}.md`);
    expect(r.stderr).not.toContain(PREFIX);
  });

  it(`R21 ${REQ} create-batch: an item's "allowInbox": false withdraws the batch-wide --allow-inbox`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runBatch(
      [{ class: CLASS_UID, label: "withdrawn", allowInbox: false }],
      ["--allow-inbox"],
    );

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(`item[0] "withdrawn": ${PREFIX}`);
  });

  /** The definition of CLASS_UID, labelled `probe__Thing`. */
  function writeClassDefinition(): void {
    const defDir = path.join(vault, "assetspaces/kitelev/exoas-probe/probe");
    fs.mkdirSync(defDir, { recursive: true });
    fs.writeFileSync(
      path.join(defDir, `${CLASS_UID}.md`),
      md({ exo__Asset_uid: CLASS_UID, exo__Asset_label: "probe__Thing" }),
    );
  }

  it(`R22 ${REQ} priority 2 places by a same-anchor sibling that references the class by LABEL when the class is passed by UID`, async () => {
    writeClassDefinition();
    writeSibling(vault, OTHER_DIR, "2222bbbb-0000-0000-0000-000000000001", "probe__Thing", "[[!kitelev]]");

    const r = await runCreate(CLASS_UID, [
      "--property",
      "exo__Asset_isDefinedBy=[[!kitelev]]",
    ]);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const result = JSON.parse(r.stdout.trim());
    expect(result.path).toBe(`${OTHER_DIR}/${result.uuid}.md`);
  });

  it(`R23 ${REQ} only the label of THIS class's definition is learned — another class's instances are not a home`, async () => {
    writeClassDefinition();
    const otherUid = "0be70000-0000-4000-8000-000000000001";
    const otherDir = path.join(vault, "assetspaces/kitelev/exoas-other/defs");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, `${otherUid}.md`),
      md({ exo__Asset_uid: otherUid, exo__Asset_label: "other__Thing" }),
    );
    writeSibling(vault, "assetspaces/kitelev/exoas-foreign/home", "2323aaaa-0000-0000-0000-000000000001", "other__Thing", "[[!foreign]]");

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit.every((code) => code === 0)).toBe(true);
    const result = JSON.parse(r.stdout.trim());
    expect(result.path).toBe(`${INBOX}/${result.uuid}.md`);
    expect(r.stderr).not.toContain(PREFIX);
  });

  it(`R24 ${REQ} a folder that merely starts with the inbox name ("01 Inbox-archive") is a home`, async () => {
    writeSibling(vault, `${INBOX}-archive`, "2424aaaa-0000-0000-0000-000000000001", CLASS_UID, "[[!kitelev]]");
    const before = mdFiles(vault);

    const r = await runCreate(CLASS_UID, []);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(`${INBOX}-archive (1)`);
  });

  it(`R12 ${REQ} create-batch: a non-boolean allowInbox is refused by name, not read as consent`, async () => {
    seedHome();
    const before = mdFiles(vault);

    const r = await runBatch([
      { class: CLASS_UID, label: "stringly", allowInbox: "true" },
    ]);

    expect(r.exit[0]).toBe(2);
    expect(mdFiles(vault)).toEqual(before);
    expect(r.stderr).toContain(`"allowInbox" must be a boolean`);
  });
});
