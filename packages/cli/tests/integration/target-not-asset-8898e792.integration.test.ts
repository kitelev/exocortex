/**
 * Bug 8898e792 — `card` (@req:5a88440e-012d-4b71-826a-95953b6f0aa0, item 12) and
 * `resolve-buttons` (@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652, axis A3) refuse a target
 * FILE that the vault loader does not load as an asset, exactly like a missing target:
 * - a file whose name does not end in `.md` (`x.png`, `board.canvas`, `Upper.MD`);
 * - a symbolic link to a file — the walk never follows file links, whatever their target.
 *   Before the fix a link to a file OUTSIDE the vault passed the lexical boundary test,
 *   and `card` printed the properties and body of that outside file (rc 0).
 *
 * The refusal text is the folder refusal's form (bug 6bda4218): `Target file not found:
 * <target> (<reason>)` — the "not found" substring keeps VALIDATION_FILE_NOT_FOUND, exit 3.
 *
 * Expected bytes are DERIVED, not written by hand:
 * - resolve-buttons — from the sealed reference `refusal-target-missing--*` of
 *   `tests/fixtures/resolve-buttons-golden-e11cfb66/goldens.json` (generator pinned by
 *   sha256, so the case is not added there; same derivation as the folder suite);
 * - card — card has no sealed reference: from card's own run on a missing target in the
 *   same vault and form.
 * The target name is swapped in and ` (<reason>)` appended.
 *
 * Axes per case (§A147 — mutants are told apart): `-refused` (non-zero exit, no card /
 * button set on stdout) and `-contract` (the derived bytes); the `--use-cache` case adds
 * `-no-write` (a check moved after the graph load writes `.exocortex/cache`).
 * Control axes `-accepted`: a `.md` file reached through a DIRECTORY link that leads out
 * of the vault is an asset (the walk follows such links, req 84520b18) — a boundary
 * judged by real path would refuse it.
 */
import { describe, it, expect } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Command } from "commander";
import { cardCommand } from "../../src/commands/card.js";
import { resolveButtonsCommand } from "../../src/commands/resolve-buttons.js";
import { runCli, type CliRun } from "./helpers/card-fixture-5a88440e.js";
import {
  GOLDENS_PATH,
  buildGoldenVault,
  type GoldenRun,
} from "./helpers/resolve-buttons-golden.js";

const REQ_CARD = "@req:5a88440e-012d-4b71-826a-95953b6f0aa0";
const REQ_RB = "@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652";

const NON_MD = "not a .md file";
const LINK = "a symbolic link, not a vault asset file";
const MISSING = "no-such-asset.md";

interface Goldens {
  cases: Record<string, GoldenRun>;
}
const goldens = JSON.parse(fs.readFileSync(GOLDENS_PATH, "utf-8")) as Goldens;

type CommandName = "card" | "rb";
const FACTORY: Record<CommandName, () => Command> = {
  card: cardCommand,
  rb: resolveButtonsCommand,
};

/** Node's own ESM process warnings are not the command's output. */
const clean = (s: string): string =>
  s
    .split("\n")
    .filter(
      (line) =>
        !/^\(node:\d+\) /.test(line) &&
        !line.startsWith("(Use `node --trace-warnings"),
    )
    .join("\n");

async function run(cmd: CommandName, argv: string[]): Promise<CliRun> {
  const savedDebug = process.env.EXOCORTEX_DEBUG;
  delete process.env.EXOCORTEX_DEBUG;
  try {
    const r = await runCli(FACTORY[cmd], argv);
    return { stdout: clean(r.stdout), stderr: clean(r.stderr), exitCode: r.exitCode };
  } finally {
    if (savedDebug !== undefined) process.env.EXOCORTEX_DEBUG = savedDebug;
  }
}

/**
 * A vault for one run: the golden vault plus the bug's targets, and a folder OUTSIDE it.
 *   T/x.png, T/board.canvas, T/Upper.MD — files that are not assets
 *   T/link-out.md -> <outside>/secret.md  — a file link out of the vault
 *   T/link-in.md  -> T/real.md            — a file link inside the vault
 *   Out -> <outside>                       — a directory link out (the walk follows it)
 */
function buildVault(): { parent: string; vault: string } {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "tna-8898-"));
  const vault = path.join(parent, "vault");
  const outside = path.join(parent, "outside");
  fs.mkdirSync(vault);
  fs.mkdirSync(outside);
  buildGoldenVault(vault);
  const t = path.join(vault, "T");
  fs.mkdirSync(t);
  const note = (label: string): string =>
    `---\nexo__Asset_label: ${label}\n---\nbody of ${label}\n`;
  fs.writeFileSync(path.join(t, "real.md"), note("Real"));
  fs.writeFileSync(path.join(t, "x.png"), "PNG");
  fs.writeFileSync(path.join(t, "board.canvas"), "{}");
  fs.writeFileSync(path.join(t, "Upper.MD"), note("Upper"));
  fs.writeFileSync(path.join(outside, "secret.md"), note("Outside secret"));
  fs.symlinkSync(path.join("..", "..", "outside", "secret.md"), path.join(t, "link-out.md"));
  fs.symlinkSync("real.md", path.join(t, "link-in.md"));
  fs.symlinkSync(path.join("..", "outside"), path.join(vault, "Out"));
  return { parent, vault };
}

type Form = "json" | "text";

interface RefusalCase {
  name: string;
  target: string;
  reason: string;
  form: Form;
  useCache?: boolean;
}

const REFUSALS: RefusalCase[] = [
  { name: "png--json", target: "T/x.png", reason: NON_MD, form: "json" },
  { name: "png--text", target: "T/x.png", reason: NON_MD, form: "text" },
  { name: "canvas--json", target: "T/board.canvas", reason: NON_MD, form: "json" },
  { name: "upper-md--json", target: "T/Upper.MD", reason: NON_MD, form: "json" },
  { name: "link-out--json", target: "T/link-out.md", reason: LINK, form: "json" },
  { name: "link-out--text", target: "T/link-out.md", reason: LINK, form: "text" },
  { name: "link-in--json", target: "T/link-in.md", reason: LINK, form: "json" },
  {
    name: "link-out--json-use-cache",
    target: "T/link-out.md",
    reason: LINK,
    form: "json",
    useCache: true,
  },
];

const formArgs = (form: Form, useCache?: boolean): string[] => [
  ...(form === "json" ? ["--json"] : []),
  ...(useCache ? ["--use-cache"] : []),
];

/** Swap the missing-target phrase for the refusal of `target` with `reason`. */
function swapTarget(ref: GoldenRun | CliRun, target: string, reason: string): GoldenRun {
  const from = `Target file not found: ${MISSING}`;
  const to = `Target file not found: ${target} (${reason})`;
  // The derivation must actually substitute something, or it proves nothing.
  expect(ref.stdout.includes(from) || ref.stderr.includes(from)).toBe(true);
  const swap = (s: string): string => s.split(from).join(to);
  return { stdout: swap(ref.stdout), stderr: swap(ref.stderr), exitCode: ref.exitCode };
}

async function expectedRefusal(
  cmd: CommandName,
  vault: string,
  c: RefusalCase,
): Promise<GoldenRun> {
  if (cmd === "rb") {
    return swapTarget(goldens.cases[`refusal-target-missing--${c.form}`], c.target, c.reason);
  }
  const ref = await run("card", [MISSING, "--vault", vault, ...formArgs(c.form)]);
  expect(ref.exitCode).not.toBe(0);
  return swapTarget(ref, c.target, c.reason);
}

async function runRefusal(
  cmd: CommandName,
  c: RefusalCase,
): Promise<{ actual: CliRun; expected: GoldenRun; cacheWritten: boolean }> {
  const { parent, vault } = buildVault();
  try {
    const actual = await run(cmd, [c.target, "--vault", vault, ...formArgs(c.form, c.useCache)]);
    const cacheWritten = fs.existsSync(path.join(vault, ".exocortex"));
    const expected = await expectedRefusal(cmd, vault, c);
    return { actual, expected, cacheWritten };
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

/** A card or a button set on stdout — whatever was printed for an asset. */
const printedAnAsset = (stdout: string): boolean =>
  stdout.includes('"asset"') ||
  stdout.includes('"visible"') ||
  stdout.includes("Command buttons on") ||
  stdout.includes("Outside secret") ||
  stdout.includes("body of");

for (const cmd of ["card", "rb"] as const) {
  const REQ = cmd === "card" ? REQ_CARD : REQ_RB;
  const title = cmd === "card" ? "card" : "resolve-buttons";

  describe(`${REQ} ${title} refuses a target file that is not an asset (bug 8898e792)`, () => {
    for (const c of REFUSALS) {
      const axis = `${cmd}-${c.name}`;

      it(`${REQ} ${axis}-refused: non-zero exit, nothing printed for an asset`, async () => {
        const { actual } = await runRefusal(cmd, c);
        expect([actual.exitCode === 0, printedAnAsset(actual.stdout)]).toEqual([false, false]);
      }, 60_000);

      it(`${REQ} ${axis}-contract: stdout, stderr and exit code equal the derived missing-target refusal`, async () => {
        const { actual, expected } = await runRefusal(cmd, c);
        expect(actual).toEqual(expected);
      }, 60_000);

      if (c.useCache) {
        it(`${REQ} ${axis}-no-write: refused before the graph load, no cache written`, async () => {
          const { actual, cacheWritten } = await runRefusal(cmd, c);
          expect([actual.exitCode === 0, cacheWritten]).toEqual([false, false]);
        }, 60_000);
      }
    }

    // Control: a .md file behind a directory link out of the vault IS an asset.
    it(`${REQ} ${cmd}-dir-link-accepted: a file reached through an outward folder link stays an asset`, async () => {
      const { parent, vault } = buildVault();
      try {
        const r = await run(cmd, ["Out/secret.md", "--vault", vault, "--json"]);
        const doc = r.exitCode === 0 ? (JSON.parse(r.stdout) as Record<string, unknown>) : null;
        const shown =
          doc === null
            ? null
            : cmd === "card"
              ? (doc.asset as { path: string }).path
              : (doc.target as string);
        expect([r.exitCode, shown]).toEqual([0, "Out/secret.md"]);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    }, 60_000);
  });
}
