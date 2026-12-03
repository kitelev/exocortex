/**
 * Requirement 8fe9d75d-2faf-4add-b75f-a3accecd6602 — `exocortex delete-asset
 * <path>` moves an asset with no incoming references (in THIS vault) into
 * `<vault>/.trash/<path>`; refuses (exit 5, nothing moved) when it is
 * referenced, when it is an ontology definition, when its repo is pull-only.
 * RFC 118592f5 step 1, founder's clarification of 2026-12-03: CLI only, no
 * button; references are searched in the vault the command runs in.
 *
 * Drives the REAL `deleteAssetCommand()` action against temp fixture vaults and
 * asserts on the files on disk (test-fixture-realism: the product is the moved
 * file, not a printed line).
 *
 * Axes (each reddened by its own mutant in delete-asset-8fe9d75d.spec.json):
 *   D1  no references → file moved to .trash/<path>, bytes identical, natural exit
 *   D2  wikilink by uid (with and without alias) → exit 5, file untouched,
 *       message names the count and the referencing files (up to five + "more")
 *   D3  bare uid in a property value → refused
 *   D4  wikilink by LABEL → refused (kind "link by name")
 *   D5  wikilink by ALIAS → refused
 *   D6  self-reference and a referencing file inside .trash/ do not count
 *   D7  without --yes and --dry-run → exit 2, nothing moved
 *   D8  --dry-run: exit 0, plan printed, nothing moved; with refs → exit 5
 *   D9  a taken trash name is never overwritten — the new file gets a suffix
 *   D10 ontology definition (label prefix__Name) → refused
 *   D11 pull-only repo → refused; a repo NOT on the list is deletable (control)
 *   D12 non-asset / missing / outside the vault / hidden dir → refused
 *   D13 a reference from ANOTHER vault does not block (own-vault scope)
 *   D14 WIRING — delete-asset registered in createProgram()
 *   D15 --json result carries deleted:true and the trash path
 *   D18 wikilink by FILE NAME of a non-uid-named asset → refused
 *   D19 wikilink by an all-lower-case label → refused (separates M10 from M12)
 *   D20–D26 more reference forms: upper-case uid, partial path, second alias,
 *       `.md` in the link, markdown link (and an external URL that must NOT
 *       count), table-escaped pipe
 *   D27 cross-filesystem copy fallback never overwrites the trash
 *   D28 failed removal of the source rolls the trash entry back
 *   D29 the source vanishing mid-delete (ENOENT) keeps the trash copy
 *   D30–D34 markdown-link forms: <angle brackets>, URL-encoded, vault-absolute,
 *       bare file name from another folder, #heading
 *   D35 a link with a URL scheme is external even when a file has that name
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const { deleteAssetCommand, moveToTrash, REAL_FS_OPS } = await import(
  "../../src/commands/delete-asset.js"
);
const { createProgram } = await import("../../src/program.js");

const DIR = "assetspaces/kitelev/exoas-my/notes";
const UID = "a1b2c3d4-0000-4000-8000-00000000d001";
const REF_UID = "a1b2c3d4-0000-4000-8000-00000000d002";
const LABEL = "Ошибочная отметка самочувствия";
const ALIAS = "Тестовая запись";
const TARGET = `${DIR}/${UID}.md`;
const TARGET_BODY =
  `---\nexo__Asset_uid: ${UID}\nexo__Asset_label: "${LABEL}"\naliases:\n  - "${ALIAS}"\n---\n` +
  `Тело ассета, ссылается на себя: [[${UID}]].\n`;

class ExitSignal extends Error {}

function asset(uid: string, extraFm: string, body: string): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: "Ref ${uid.slice(-4)}"\n${extraFm}---\n${body}`;
}

describe("req 8fe9d75d: `cli delete-asset` moves an unreferenced asset to the vault trash", () => {
  let root: string;
  let vault: string;
  let exitCodes: number[];
  let stdoutChunks: string[];
  let errLines: string[];
  const spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-8fe9d75d-"));
    vault = path.join(root, "vault");
    fs.mkdirSync(path.join(vault, DIR), { recursive: true });
    fs.writeFileSync(path.join(vault, TARGET), TARGET_BODY);
    exitCodes = [];
    stdoutChunks = [];
    errLines = [];
    spies.push(
      // The mock THROWS: ErrorHandler.handle() falls through to its generic
      // branch after process.exit() for a typed CLIError, so a returning mock
      // would record a second, spurious exit code.
      jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
        exitCodes.push(code ?? 0);
        throw new ExitSignal();
      }) as never),
      jest.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => {
        stdoutChunks.push(String(c));
        return true;
      }) as never),
      jest.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
        stdoutChunks.push(a.map(String).join(" "));
      }),
      jest.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
        errLines.push(a.map(String).join(" "));
      }),
    );
  });

  afterEach(() => {
    while (spies.length) spies.pop()!.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(rel: string, extra: string[] = ["--yes"]): Promise<void> {
    exitCodes = [];
    stdoutChunks = [];
    errLines = [];
    try {
      await deleteAssetCommand().parseAsync([rel, "--vault", vault, ...extra], {
        from: "user",
      });
    } catch (e) {
      if (!(e instanceof ExitSignal)) throw e;
    }
  }

  const trashOf = (rel: string) => path.join(vault, ".trash", rel);
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), text);
  };
  const expectUntouched = () => {
    expect(fs.readFileSync(path.join(vault, TARGET), "utf-8")).toBe(TARGET_BODY);
    expect(fs.existsSync(path.join(vault, ".trash"))).toBe(false);
  };

  it("D1 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 no references → moved to .trash/<path> byte-identical, natural exit", async () => {
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, "", "Unrelated body\n"));
    await run(TARGET);
    expect(exitCodes).toEqual([]);
    expect(fs.existsSync(path.join(vault, TARGET))).toBe(false);
    expect(fs.readFileSync(trashOf(TARGET), "utf-8")).toBe(TARGET_BODY);
    expect(stdoutChunks.join("")).toContain(`.trash/${TARGET}`);
  });

  it("D2 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink by uid → exit 5, untouched, count + up to five files named", async () => {
    for (let i = 0; i < 7; i++) {
      const u = `a1b2c3d4-0000-4000-8000-0000000e00${i}0`;
      const link = i % 2 === 0 ? `[[${UID}]]` : `[[${UID}|подпись]]`;
      write(`${DIR}/${u}.md`, asset(u, "", `see ${link}\n`));
    }
    await run(TARGET);
    expect(exitCodes).toEqual([5]);
    expectUntouched();
    const msg = errLines.join("\n");
    expect(msg).toContain("7 file(s) of this vault refer to it");
    expect(msg).toContain(`${DIR}/a1b2c3d4-0000-4000-8000-0000000e0000.md (uid)`);
    expect(msg).toContain("… and 2 more");
  });

  it("D3 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 bare uid in a property value → refused", async () => {
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, `exo__Asset_isDefinedBy: ${UID}\n`, "x\n"));
    await run(TARGET);
    expect(exitCodes).toEqual([5]);
    expectUntouched();
    expect(errLines.join("\n")).toContain(`${DIR}/${REF_UID}.md (uid)`);
  });

  it("D4 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink by label → refused as a link by name", async () => {
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, "", `see [[${LABEL.toUpperCase()}#раздел]]\n`));
    await run(TARGET);
    expect(exitCodes).toEqual([5]);
    expectUntouched();
    expect(errLines.join("\n")).toContain(`${DIR}/${REF_UID}.md (link by name)`);
  });

  it("D5 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink by alias → refused", async () => {
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, "", `see ![[${ALIAS}|x]]\n`));
    await run(TARGET);
    expect(exitCodes).toEqual([5]);
    expectUntouched();
  });

  it("D6 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 self-reference and a referencing file in .trash/ do not count", async () => {
    write(`.trash/old/${REF_UID}.md`, asset(REF_UID, "", `see [[${UID}]]\n`));
    await run(TARGET);
    expect(exitCodes).toEqual([]);
    expect(fs.readFileSync(trashOf(TARGET), "utf-8")).toBe(TARGET_BODY);
  });

  it("D7 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 without --yes and --dry-run → exit 2, nothing moved", async () => {
    await run(TARGET, []);
    expect(exitCodes).toEqual([2]);
    expectUntouched();
  });

  it("D8 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 --dry-run prints the plan and moves nothing; with refs exits 5", async () => {
    await run(TARGET, ["--dry-run"]);
    expect(exitCodes).toEqual([]);
    expectUntouched();
    expect(stdoutChunks.join("")).toContain(`DRY RUN: ${TARGET}`);
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, "", `[[${UID}]]\n`));
    await run(TARGET, ["--dry-run"]);
    expect(exitCodes).toEqual([5]);
    expectUntouched();
  });

  it("D9 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 a taken trash name is never overwritten", async () => {
    write(`.trash/${TARGET}`, "PREVIOUSLY DELETED\n");
    await run(TARGET);
    expect(exitCodes).toEqual([]);
    expect(fs.readFileSync(trashOf(TARGET), "utf-8")).toBe("PREVIOUSLY DELETED\n");
    const siblings = fs
      .readdirSync(path.dirname(trashOf(TARGET)))
      .filter((n) => n !== `${UID}.md`);
    expect(siblings).toHaveLength(1);
    expect(siblings[0]).toMatch(new RegExp(`^${UID}\\.\\d{8}-\\d{6}\\.md$`));
    expect(
      fs.readFileSync(path.join(path.dirname(trashOf(TARGET)), siblings[0]), "utf-8"),
    ).toBe(TARGET_BODY);
    expect(fs.existsSync(path.join(vault, TARGET))).toBe(false);
  });

  it("D10 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 ontology definition (label prefix__Name) → refused", async () => {
    const tbox = `${DIR}/${REF_UID}.md`;
    const text = `---\nexo__Asset_uid: ${REF_UID}\nexo__Asset_label: ems__Widget_size\n---\n`;
    write(tbox, text);
    await run(tbox);
    expect(exitCodes).toEqual([5]);
    expect(fs.readFileSync(path.join(vault, tbox), "utf-8")).toBe(text);
    expect(errLines.join("\n")).toContain("ontology definition");
  });

  it("D11 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 pull-only repo → refused; an unlisted repo is deletable", async () => {
    write(".exocortex/exosync-pull-only", "# device-local\nKitelev/Exoas-My\n");
    await run(TARGET);
    expect(exitCodes).toEqual([5]);
    expectUntouched();
    expect(errLines.join("\n")).toContain("pull-only");
    write(".exocortex/exosync-pull-only", "kitelev/exoas-other\n");
    await run(TARGET);
    expect(exitCodes).toEqual([]);
    expect(fs.existsSync(trashOf(TARGET))).toBe(true);
  });

  it("D12 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 non-asset, missing file, outside the vault, hidden dir → refused, nothing moved", async () => {
    const nonAsset = `${DIR}/plain.md`;
    write(nonAsset, `---\ntitle: notes\n---\nbody mentions exo__Asset_uid: x\n`);
    await run(nonAsset);
    expect(exitCodes.length).toBe(1);
    expect(exitCodes[0]).not.toBe(0);
    expect(fs.existsSync(path.join(vault, nonAsset))).toBe(true);

    await run(`${DIR}/missing.md`);
    expect(exitCodes).toEqual([3]);

    const outside = path.join(root, `${REF_UID}.md`);
    fs.writeFileSync(outside, asset(REF_UID, "", "outside\n"));
    await run(`../${REF_UID}.md`);
    expect(exitCodes.length).toBe(1);
    expect(exitCodes[0]).not.toBe(0);
    expect(fs.existsSync(outside)).toBe(true);

    const hidden = `.obsidian/${REF_UID}.md`;
    write(hidden, asset(REF_UID, "", "hidden\n"));
    await run(hidden);
    expect(exitCodes.length).toBe(1);
    expect(exitCodes[0]).not.toBe(0);
    expect(fs.existsSync(path.join(vault, hidden))).toBe(true);
    expect(fs.existsSync(path.join(vault, ".trash"))).toBe(false);
  });

  it("D13 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 a reference from another vault does not block (own-vault scope)", async () => {
    const other = path.join(root, "other-vault", DIR);
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, `${REF_UID}.md`), asset(REF_UID, "", `[[${UID}]]\n`));
    await run(TARGET);
    expect(exitCodes).toEqual([]);
    expect(fs.existsSync(trashOf(TARGET))).toBe(true);
  });

  it("D18 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink by FILE NAME of a non-uid-named asset (daily note) → refused", async () => {
    const daily = "assetspaces/kitelev/exoas-my/daily/2026-12-03.md";
    const text = `---\nexo__Asset_uid: ${REF_UID}\nexo__Asset_label: "Day"\n---\n`;
    write(daily, text);
    const referrer = "a1b2c3d4-0000-4000-8000-00000000d018";
    write(`${DIR}/${referrer}.md`, asset(referrer, "", "see [[2026-12-03]]\n"));
    await run(daily);
    expect(exitCodes).toEqual([5]);
    expect(fs.readFileSync(path.join(vault, daily), "utf-8")).toBe(text);
  });

  it("D19 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink by an all-lower-case label → refused (separates M10 from M12)", async () => {
    const target = `${DIR}/a1b2c3d4-0000-4000-8000-00000000d019.md`;
    const text = `---\nexo__Asset_uid: a1b2c3d4-0000-4000-8000-00000000d019\nexo__Asset_label: "лишняя запись"\n---\n`;
    write(target, text);
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, "", "see [[лишняя запись]]\n"));
    await run(target);
    expect(exitCodes).toEqual([5]);
    expect(fs.readFileSync(path.join(vault, target), "utf-8")).toBe(text);
  });

  const DAILY = "assetspaces/kitelev/exoas-my/daily/2026-12-03.md";
  const DAILY_TEXT = `---\nexo__Asset_uid: a1b2c3d4-0000-4000-8000-00000000da11\nexo__Asset_label: "Day"\n---\n`;
  const REFERRER = "a1b2c3d4-0000-4000-8000-00000000d020";
  async function dailyRefusedBy(body: string): Promise<void> {
    write(DAILY, DAILY_TEXT);
    write(`${DIR}/${REFERRER}.md`, asset(REFERRER, "", body));
    await run(DAILY);
  }
  const expectDailyRefused = () => {
    expect(exitCodes).toEqual([5]);
    expect(fs.readFileSync(path.join(vault, DAILY), "utf-8")).toBe(DAILY_TEXT);
  };

  it("D20 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 bare uid in UPPER case → refused (uid search ignores case)", async () => {
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, `exo__Asset_relates: ${UID.toUpperCase()}\n`, "x\n"));
    await run(TARGET);
    expect(exitCodes).toEqual([5]);
    expectUntouched();
  });

  it("D21 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink by a partial path → refused", async () => {
    await dailyRefusedBy("see [[daily/2026-12-03]]\n");
    expectDailyRefused();
  });

  it("D22 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink by the SECOND alias → refused", async () => {
    const target = `${DIR}/a1b2c3d4-0000-4000-8000-00000000d022.md`;
    const text = `---\nexo__Asset_uid: a1b2c3d4-0000-4000-8000-00000000d022\nexo__Asset_label: "Главная"\naliases:\n  - "Первый"\n  - "Второй алиас"\n---\n`;
    write(target, text);
    write(`${DIR}/${REF_UID}.md`, asset(REF_UID, "", "see [[Второй алиас]]\n"));
    await run(target);
    expect(exitCodes).toEqual([5]);
    expect(fs.readFileSync(path.join(vault, target), "utf-8")).toBe(text);
  });

  it("D23 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink written with the .md extension → refused", async () => {
    await dailyRefusedBy("see [[2026-12-03.md]]\n");
    expectDailyRefused();
  });

  it("D24 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 markdown link, relative path → refused", async () => {
    await dailyRefusedBy("see [день](../daily/2026-12-03.md)\n");
    expectDailyRefused();
  });

  it("D25 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 an external URL ending in the same file name does not block", async () => {
    write(DAILY, DAILY_TEXT);
    write(`${DIR}/${REFERRER}.md`, asset(REFERRER, "", "see [x](https://example.org/daily/2026-12-03.md)\n"));
    await run(DAILY);
    expect(exitCodes).toEqual([]);
    expect(fs.existsSync(trashOf(DAILY))).toBe(true);
  });

  it("D26 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 wikilink with a table-escaped pipe → refused", async () => {
    await dailyRefusedBy("| день | [[2026-12-03\\|день]] |\n");
    expectDailyRefused();
  });

  it("D27 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 cross-filesystem fallback never overwrites a taken trash name", () => {
    write(`.trash/${TARGET}`, "PREVIOUSLY DELETED\n");
    const exdev = Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    const rel = moveToTrash(vault, TARGET, path.join(vault, TARGET), new Date(2026, 11, 3, 12, 0, 0), {
      ...REAL_FS_OPS,
      link: () => { throw exdev; },
    });
    expect(fs.readFileSync(trashOf(TARGET), "utf-8")).toBe("PREVIOUSLY DELETED\n");
    expect(rel).toBe(`.trash/${DIR}/${UID}.20261203-120000.md`);
    expect(fs.readFileSync(path.join(vault, rel), "utf-8")).toBe(TARGET_BODY);
    expect(fs.existsSync(path.join(vault, TARGET))).toBe(false);
  });

  it("D28 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 a failed removal of the source rolls the trash entry back and reports it", () => {
    const source = path.join(vault, TARGET);
    expect(() =>
      moveToTrash(vault, TARGET, source, new Date(), {
        ...REAL_FS_OPS,
        unlink: (p) => {
          if (p === source) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          fs.unlinkSync(p);
        },
      }),
    ).toThrow(/Could not remove .* \(EACCES\); the copy placed in .* was removed again\. Nothing was deleted\./);
    expect(fs.readFileSync(source, "utf-8")).toBe(TARGET_BODY);
    expect(fs.existsSync(trashOf(TARGET))).toBe(false);
  });

  const SPACED = `${DIR}/my note.md`;
  const SPACED_TEXT = `---\nexo__Asset_uid: a1b2c3d4-0000-4000-8000-00000000d030\nexo__Asset_label: "Spaced"\n---\n`;
  async function spacedRefusedBy(body: string): Promise<void> {
    write(SPACED, SPACED_TEXT);
    write(`${DIR}/${REFERRER}.md`, asset(REFERRER, "", body));
    await run(SPACED);
    expect(exitCodes).toEqual([5]);
    expect(fs.readFileSync(path.join(vault, SPACED), "utf-8")).toBe(SPACED_TEXT);
  }

  it("D29 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 the source vanishing mid-delete (ENOENT) keeps the trash copy and says so", () => {
    const source = path.join(vault, TARGET);
    expect(() =>
      moveToTrash(vault, TARGET, source, new Date(), {
        ...REAL_FS_OPS,
        unlink: (p) => {
          fs.unlinkSync(p);
          if (p === source) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    ).toThrow(/disappeared while it was being deleted \(ENOENT\); its copy is kept in \.trash\//);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(trashOf(TARGET), "utf-8")).toBe(TARGET_BODY);
  });

  it("D30 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 markdown link in angle brackets → refused", async () => {
    await spacedRefusedBy("see [x](<my note.md>)\n");
  });

  it("D31 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 URL-encoded markdown link → refused", async () => {
    await spacedRefusedBy("see [x](my%20note.md)\n");
  });

  it("D32 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 vault-absolute markdown link → refused", async () => {
    await dailyRefusedBy(`see [x](/${DAILY})\n`);
    expectDailyRefused();
  });

  it("D33 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 markdown link by the bare file name from another folder → refused", async () => {
    await dailyRefusedBy("see [x](2026-12-03.md)\n");
    expectDailyRefused();
  });

  it("D34 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 markdown link with a #heading → refused", async () => {
    await dailyRefusedBy("see [x](../daily/2026-12-03.md#Утро)\n");
    expectDailyRefused();
  });

  it("D35 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 a link with a URL scheme is external even when a file has that name", async () => {
    const target = `${DIR}/q1:plan.md`;
    write(target, `---\nexo__Asset_uid: a1b2c3d4-0000-4000-8000-00000000d035\nexo__Asset_label: "Plan"\n---\n`);
    write(`${DIR}/${REFERRER}.md`, asset(REFERRER, "", "see [x](q1:plan.md)\n"));
    await run(target);
    expect(exitCodes).toEqual([]);
    expect(fs.existsSync(trashOf(target))).toBe(true);
  });

  it("D14 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 WIRING — delete-asset is registered in the CLI program", () => {
    const names = createProgram("0.0.0-test").commands.map((c) => c.name());
    expect(names).toContain("delete-asset");
  });

  it("D15 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 --json reports deleted:true and the trash path", async () => {
    await run(TARGET, ["--yes", "--json"]);
    expect(exitCodes).toEqual([]);
    const out = JSON.parse(stdoutChunks.join("").trim());
    expect(out).toMatchObject({
      path: TARGET,
      uid: UID,
      deleted: true,
      dryRun: false,
      trashPath: `.trash/${TARGET}`,
    });
  });
});
