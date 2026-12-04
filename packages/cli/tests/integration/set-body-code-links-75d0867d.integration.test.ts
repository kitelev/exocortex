/**
 * Ticket 75d0867d — `set-body` must not treat a `[[…]]` inside code as a link.
 *
 * Reproduced on CLI v17.38.0 against a temp vault: a body quoting a bash test
 * in inline code was refused
 *
 *     ❌ Error: Wikilink [["$a" > "$b"]] — file not found in vault      (rc=3)
 *
 * and the only way through — `--skip-wikilink-validation` — unguarded every
 * real link of the note. Drives the REAL `setBodyCommand()` against a temp
 * fixture vault and reads the bytes back (test-fixture-realism): the
 * production path is `set-body` → `WikilinkValidator.validateBody` → core
 * `bodyWikilinks`.
 *
 * Revert-verify (mutant-driver, set-body-code-links-75d0867d.wiring.spec.json):
 * the former `validateValue(newBody)` reddens S1 and S3 (both refused); dropping
 * validation altogether reddens S2 alone — S2 is the guard that the fix did not
 * become a blanket skip.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const { setBodyCommand } = await import("../../src/commands/set-body.js");

const DIR = "assetspaces/kitelev/exoas-my/notes";
const NOTE_UID = "c1c1c1c1-7500-4000-8000-000000000001";
const TARGET_UID = "d2d2d2d2-7500-4000-8000-000000000002";
const MISSING_UID = "eeeeeeee-7500-4000-8000-000000000009";
const FROZEN_CLOCK = "2026-12-05T00:00:00Z";

/** The reported shape: a bash test in inline code + a fenced block + a live link. */
const CODE_BODY =
  `Live link [[${TARGET_UID}]].\n\n` +
  'String compare: `[[ "$a" > "$b" ]]` (bash only).\n\n' +
  "```bash\nif [[ -n fenced-missing-target ]]; then echo ok; fi\n```\n";

describe("Ticket 75d0867d: set-body skips [[…]] inside code and comments", () => {
  let vault: string;
  let exitCodes: number[];
  const spies: Array<{ mockRestore: () => void }> = [];
  const notePath = `${DIR}/${NOTE_UID}.md`;
  const original =
    `---\nexo__Asset_uid: ${NOTE_UID}\nexo__Asset_label: "A note"\n` +
    `exo__Asset_updatedAt: 2020-01-01T00:00:00\n---\nOLD BODY\n`;

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "cli-75d0867d-"));
    fs.mkdirSync(path.join(vault, DIR), { recursive: true });
    fs.writeFileSync(path.join(vault, notePath), original);
    fs.writeFileSync(
      path.join(vault, DIR, `${TARGET_UID}.md`),
      `---\nexo__Asset_uid: ${TARGET_UID}\nexo__Asset_label: "Target"\n---\nbody\n`,
    );
    exitCodes = [];
    spies.push(
      jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
        exitCodes.push(code ?? 0);
        return undefined as never;
      }) as never),
      jest.spyOn(process.stdout, "write").mockImplementation((() => true) as never),
      jest.spyOn(process.stderr, "write").mockImplementation((() => true) as never),
      jest.spyOn(console, "log").mockImplementation(() => {}),
      jest.spyOn(console, "error").mockImplementation(() => {}),
    );
  });

  afterEach(() => {
    while (spies.length > 0) spies.pop()!.mockRestore();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  async function run(body: string): Promise<{ exit: number[]; content: string }> {
    const bodyFile = path.join(vault, "new-body.md");
    fs.writeFileSync(bodyFile, body);
    await setBodyCommand().parseAsync(
      [notePath, "--vault", vault, "--frozen-clock", FROZEN_CLOCK, "--body-file", bodyFile],
      { from: "user" },
    );
    return {
      exit: [...exitCodes],
      content: fs.readFileSync(path.join(vault, notePath), "utf-8"),
    };
  }

  it("S1 a body with [[…]] in inline code and in a fenced block is written (no skip flag)", async () => {
    const out = await run(CODE_BODY);
    // Success = the action fell off the end; process.exit never called.
    expect(out.exit).toEqual([]);
    expect(out.content).toContain('`[[ "$a" > "$b" ]]`');
    expect(out.content).toContain("fenced-missing-target");
    expect(out.content).not.toContain("OLD BODY");
  });

  it("S2 ⛔ a real dangling link next to the same code is still refused, file byte-unchanged", async () => {
    const out = await run(`${CODE_BODY}\nBroken [[${MISSING_UID}]].\n`);
    expect(out.exit.length).toBeGreaterThan(0);
    expect(out.exit.some((c) => c !== 0)).toBe(true);
    expect(out.content).toBe(original);
  });

  it("S3 a dangling link inside an HTML comment does not block the write", async () => {
    const out = await run(`Note.\n<!-- old: [[${MISSING_UID}]] -->\n`);
    expect(out.exit).toEqual([]);
    expect(out.content).toContain(`<!-- old: [[${MISSING_UID}]] -->`);
  });
});
