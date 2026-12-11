/**
 * Bug 8898e792 — `card` (@req:5a88440e-012d-4b71-826a-95953b6f0aa0, item 12) and
 * `resolve-buttons` (@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652, axis A3) refuse a target
 * FILE that the vault loader does not load, exactly like a missing target. The loader
 * loads the paths of `FileSystemVaultAdapter.getAllFiles()`; the check is membership in
 * that walk, with two cheap reasons first:
 * - a symbolic link to a file (never followed by the walk, inward or outward);
 * - a name not ending in `.md` (`x.png`, `board.canvas`, `README`, `Upper.MD`, `Mixed.Md`);
 * - any other path the walk does not load: through a link to an ancestor of the vault,
 *   a link below a followed link, a hidden folder (link or plain), a folder link that
 *   points inside the vault (the file is in the graph under ANOTHER path).
 * Before the fix such targets gave rc 0, and `card` printed files OUTSIDE the vault.
 *
 * The refusal text is the folder refusal's form (bug 6bda4218): `Target file not found:
 * <target> (<reason>)` — the "not found" substring keeps VALIDATION_FILE_NOT_FOUND, exit 3.
 * A dangling link is refused as a plain missing target (no reason).
 *
 * Expected bytes are DERIVED, not written by hand:
 * - resolve-buttons — from the sealed reference `refusal-target-missing--*` of
 *   `tests/fixtures/resolve-buttons-golden-e11cfb66/goldens.json` (generator pinned by
 *   sha256, so the case is not added there; same derivation as the folder suite);
 * - card — prints the missing-target refusal through the same ErrorHandler, byte for byte
 *   the same reference, so it is derived from it too (not from a run of card itself);
 *   the `-code` axis also pins exit 3 and the error code as literals.
 *
 * Axes per case (§A147 — mutants are told apart): `-refused` (non-zero exit, nothing
 * printed for an asset), `-contract` (the derived bytes), `-code` on JSON cases; the
 * `--use-cache` cases add `-no-write` (a check moved after the graph load writes
 * `.exocortex/cache`). Control `-accepted` axes: a `.md` file behind a DIRECTORY link the
 * walk follows (out of the vault, req 84520b18) is an asset — with and without the cache.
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
const WALK = "not a file the vault loader reads";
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
 * A vault for one run: the golden vault plus the bug's targets, and folders OUTSIDE it.
 *   T/x.png, T/board.canvas, T/README, T/Upper.MD, T/Mixed.Md — not `.md`
 *   T/link-out.md -> <parent>/outside/secret.md — a file link out of the vault
 *   T/link-in.md  -> T/real.md                  — a file link inside the vault
 *   T/dangling.md -> T/nowhere.md               — a dangling link
 *   Out  -> <parent>/outside   — a folder link out: the walk FOLLOWS it
 *   outside/nested -> <parent>/elsewhere — a link below a followed link: not followed
 *   up   -> ..                 — a link to the vault's parent: not followed
 *   .hid -> <parent>/outside   — a hidden folder link: not followed
 *   .plain/x.md                — a file in a hidden folder: not walked
 *   Tin  -> T                  — a folder link inside the vault: not followed
 */
function buildVault(): { parent: string; vault: string } {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "tna-8898-"));
  const vault = path.join(parent, "vault");
  const outside = path.join(parent, "outside");
  const elsewhere = path.join(parent, "elsewhere");
  for (const d of [vault, outside, elsewhere]) fs.mkdirSync(d);
  buildGoldenVault(vault);
  const t = path.join(vault, "T");
  fs.mkdirSync(t);
  const note = (label: string): string =>
    `---\nexo__Asset_label: ${label}\n---\nbody of ${label}\n`;
  fs.writeFileSync(path.join(t, "real.md"), note("Real"));
  fs.writeFileSync(path.join(t, "x.png"), "PNG");
  fs.writeFileSync(path.join(t, "board.canvas"), "{}");
  fs.writeFileSync(path.join(t, "README"), note("Readme"));
  fs.writeFileSync(path.join(t, "Upper.MD"), note("Upper"));
  fs.writeFileSync(path.join(t, "Mixed.Md"), note("Mixed"));
  fs.writeFileSync(path.join(outside, "secret.md"), note("Outside secret"));
  fs.writeFileSync(path.join(elsewhere, "f.md"), note("Outside elsewhere"));
  fs.symlinkSync(path.join("..", "..", "outside", "secret.md"), path.join(t, "link-out.md"));
  fs.symlinkSync("real.md", path.join(t, "link-in.md"));
  fs.symlinkSync("nowhere.md", path.join(t, "dangling.md"));
  fs.symlinkSync(path.join("..", "outside"), path.join(vault, "Out"));
  fs.symlinkSync(path.join("..", "elsewhere"), path.join(outside, "nested"));
  fs.symlinkSync("..", path.join(vault, "up"));
  fs.symlinkSync(path.join("..", "outside"), path.join(vault, ".hid"));
  fs.mkdirSync(path.join(vault, ".plain"));
  fs.writeFileSync(path.join(vault, ".plain", "x.md"), note("Hidden plain"));
  fs.symlinkSync("T", path.join(vault, "Tin"));
  return { parent, vault };
}

type Form = "json" | "text";

interface RefusalCase {
  name: string;
  target: string;
  /** `null` — refused as a plain missing target (`existsSync` is false). */
  reason: string | null;
  form: Form;
  useCache?: boolean;
}

const REFUSALS: RefusalCase[] = [
  { name: "png--json", target: "T/x.png", reason: NON_MD, form: "json" },
  { name: "png--text", target: "T/x.png", reason: NON_MD, form: "text" },
  { name: "canvas--json", target: "T/board.canvas", reason: NON_MD, form: "json" },
  { name: "no-ext--json", target: "T/README", reason: NON_MD, form: "json" },
  { name: "upper-md--json", target: "T/Upper.MD", reason: NON_MD, form: "json" },
  { name: "mixed-md--json", target: "T/Mixed.Md", reason: NON_MD, form: "json" },
  { name: "link-out--json", target: "T/link-out.md", reason: LINK, form: "json" },
  { name: "link-out--text", target: "T/link-out.md", reason: LINK, form: "text" },
  { name: "link-in--json", target: "T/link-in.md", reason: LINK, form: "json" },
  { name: "link-out--json-use-cache", target: "T/link-out.md", reason: LINK, form: "json", useCache: true },
  { name: "up-link--json", target: "up/outside/secret.md", reason: WALK, form: "json" },
  { name: "up-link--text", target: "up/outside/secret.md", reason: WALK, form: "text" },
  { name: "up-link--json-use-cache", target: "up/outside/secret.md", reason: WALK, form: "json", useCache: true },
  { name: "nested-link--json", target: "Out/nested/f.md", reason: WALK, form: "json" },
  { name: "hidden-link--json", target: ".hid/secret.md", reason: WALK, form: "json" },
  { name: "hidden-folder--json", target: ".plain/x.md", reason: WALK, form: "json" },
  { name: "inward-link--json", target: "Tin/real.md", reason: WALK, form: "json" },
  { name: "dangling--json", target: "T/dangling.md", reason: null, form: "json" },
];

const formArgs = (form: Form, useCache?: boolean): string[] => [
  ...(form === "json" ? ["--json"] : []),
  ...(useCache ? ["--use-cache"] : []),
];

/** Swap the missing-target phrase for the refusal of `target` (with `reason`, if any). */
function swapTarget(ref: GoldenRun | CliRun, target: string, reason: string | null): GoldenRun {
  const from = `Target file not found: ${MISSING}`;
  const to = `Target file not found: ${target}${reason === null ? "" : ` (${reason})`}`;
  // The derivation must actually substitute something, or it proves nothing.
  expect(ref.stdout.includes(from) || ref.stderr.includes(from)).toBe(true);
  const swap = (s: string): string => s.split(from).join(to);
  return { stdout: swap(ref.stdout), stderr: swap(ref.stderr), exitCode: ref.exitCode };
}

interface RefusalRun {
  actual: CliRun;
  expected: GoldenRun;
  cacheWritten: boolean;
}

/** One run per (command, case); the axes read it. Each run gets its own vault. */
const runs = new Map<string, Promise<RefusalRun>>();
function refusalRun(cmd: CommandName, c: RefusalCase): Promise<RefusalRun> {
  const key = `${cmd}:${c.name}`;
  let p = runs.get(key);
  if (p === undefined) {
    p = (async () => {
      const { parent, vault } = buildVault();
      try {
        const actual = await run(cmd, [c.target, "--vault", vault, ...formArgs(c.form, c.useCache)]);
        const cacheWritten = fs.existsSync(path.join(vault, ".exocortex"));
        // Both commands print the missing-target refusal through the same ErrorHandler,
        // byte for byte the sealed reference (checked: card's run on a missing target).
        const expected = swapTarget(
          goldens.cases[`refusal-target-missing--${c.form}`],
          c.target,
          c.reason,
        );
        return { actual, expected, cacheWritten };
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    })();
    runs.set(key, p);
  }
  return p;
}

/** A card or a button set on stdout — whatever was printed for an asset. */
const printedAnAsset = (stdout: string): boolean =>
  stdout.includes('"asset"') ||
  stdout.includes('"visible"') ||
  stdout.includes("Command buttons on") ||
  stdout.includes("Outside") ||
  stdout.includes("body of");

for (const cmd of ["card", "rb"] as const) {
  const REQ = cmd === "card" ? REQ_CARD : REQ_RB;
  const title = cmd === "card" ? "card" : "resolve-buttons";

  describe(`${REQ} ${title} refuses a target file that is not an asset (bug 8898e792)`, () => {
    for (const c of REFUSALS) {
      const axis = `${cmd}-${c.name}`;

      it(`${REQ} ${axis}-refused: non-zero exit, nothing printed for an asset`, async () => {
        const { actual } = await refusalRun(cmd, c);
        expect([actual.exitCode === 0, printedAnAsset(actual.stdout)]).toEqual([false, false]);
      }, 60_000);

      it(`${REQ} ${axis}-contract: stdout, stderr and exit code equal the derived missing-target refusal`, async () => {
        const { actual, expected } = await refusalRun(cmd, c);
        expect(actual).toEqual(expected);
      }, 60_000);

      if (c.form === "json") {
        it(`${REQ} ${axis}-code: exit 3 and VALIDATION_FILE_NOT_FOUND, as literals`, async () => {
          const { actual } = await refusalRun(cmd, c);
          let code: unknown = null;
          try {
            code = (JSON.parse(actual.stdout) as { error?: { code?: unknown } }).error?.code;
          } catch {
            code = null;
          }
          expect([actual.exitCode, code]).toEqual([3, "VALIDATION_FILE_NOT_FOUND"]);
        }, 60_000);
      }

      if (c.useCache) {
        it(`${REQ} ${axis}-no-write: refused before the graph load, no cache written`, async () => {
          const { actual, cacheWritten } = await refusalRun(cmd, c);
          expect([actual.exitCode === 0, cacheWritten]).toEqual([false, false]);
        }, 60_000);
      }
    }

    // Control: a .md file behind a folder link the walk follows IS an asset — both load modes.
    for (const useCache of [false, true]) {
      const axis = `${cmd}-dir-link-accepted${useCache ? "-use-cache" : ""}`;
      it(`${REQ} ${axis}: a file reached through an outward folder link stays an asset`, async () => {
        const { parent, vault } = buildVault();
        try {
          const r = await run(cmd, ["Out/secret.md", "--vault", vault, ...formArgs("json", useCache)]);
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
    }
  });
}
