/**
 * Bug 71f73c67 — the exit code of a `card` (@req:5a88440e-012d-4b71-826a-95953b6f0aa0) /
 * `resolve-buttons` (@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652) refusal no longer depends on
 * the path the user typed.
 *
 * `ErrorHandler.classifyMessage` picks the exit code of a plain `Error` by SUBSTRINGS of its
 * message, checking `transition` / `transaction` / `concurrent` / `modified` BEFORE
 * `not found`. The refusal text embeds the target, so before the fix
 * `card Modified/no.md` exited 8 (`STATE_CONCURRENT_MODIFICATION`), `Transitions/no.md` 6,
 * `transaction/no.md` 7 — instead of 3 (`VALIDATION_FILE_NOT_FOUND`), the code of
 * `plain/no.md`. The refusals now throw `TargetNotFoundError`, whose codes come from the
 * TYPE; it is rendered as a plain error, so the printed text is unchanged.
 *
 * Expected bytes are DERIVED from the sealed reference `refusal-target-missing--*` of
 * `tests/fixtures/resolve-buttons-golden-e11cfb66/goldens.json` (not re-captured — a capture
 * before the fix would record the defect), as in the suites of bugs 6bda4218 / 8898e792.
 *
 * Axes per case — told apart by their mutants (§A147):
 * - `-refused`  — the refusal is there: non-zero exit, `Target file not found: <target>` printed;
 * - `-code`     — the code by contract: exit 3 (and `VALIDATION_FILE_NOT_FOUND` in JSON);
 * - `-contract` — the derived bytes, text and JSON.
 * Control cases (`plain/…`) — a path with no trigger word: exit 3 before and after.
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

const MISSING = "no-such-asset.md";
const NOT_A_FILE = "not a file";
const NON_MD = "not a .md file";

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
 * The golden vault plus folders whose NAMES carry the classifier's trigger words:
 *   Modified/, Transitions/, transaction/, concurrent/, plain/ — each holding `x.png`.
 */
function buildVault(): { parent: string; vault: string } {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "tec-71f7-"));
  const vault = path.join(parent, "vault");
  fs.mkdirSync(vault);
  buildGoldenVault(vault);
  for (const dir of ["Modified", "Transitions", "transaction", "concurrent", "plain"]) {
    fs.mkdirSync(path.join(vault, dir));
    fs.writeFileSync(path.join(vault, dir, "x.png"), "PNG");
  }
  return { parent, vault };
}

type Form = "json" | "text";

interface RefusalCase {
  name: string;
  target: string;
  /** `null` — refused as a missing target (no reason in parentheses). */
  reason: string | null;
  form: Form;
  /** A control: no trigger word in the path, exit 3 before the fix too. */
  control?: boolean;
}

const SHAPES: Array<Omit<RefusalCase, "form">> = [
  { name: "missing-modified", target: "Modified/no.md", reason: null },
  { name: "missing-transitions", target: "Transitions/no.md", reason: null },
  { name: "missing-transaction", target: "transaction/no.md", reason: null },
  { name: "missing-concurrent", target: "concurrent/no.md", reason: null },
  { name: "folder-modified", target: "Modified", reason: NOT_A_FILE },
  { name: "folder-transitions", target: "Transitions", reason: NOT_A_FILE },
  { name: "folder-transaction", target: "transaction", reason: NOT_A_FILE },
  { name: "non-md-modified", target: "Modified/x.png", reason: NON_MD },
  { name: "non-md-transitions", target: "Transitions/x.png", reason: NON_MD },
  { name: "control-missing-plain", target: "plain/no.md", reason: null, control: true },
  { name: "control-folder-plain", target: "plain", reason: NOT_A_FILE, control: true },
  { name: "control-non-md-plain", target: "plain/x.png", reason: NON_MD, control: true },
];

const CASES: RefusalCase[] = SHAPES.flatMap((s) => [
  { ...s, name: `${s.name}--json`, form: "json" as const },
  { ...s, name: `${s.name}--text`, form: "text" as const },
]);

const refusalText = (c: RefusalCase): string =>
  `Target file not found: ${c.target}${c.reason === null ? "" : ` (${c.reason})`}`;

/** Swap the reference's missing-target phrase for the refusal of `c`. */
function derive(c: RefusalCase): GoldenRun {
  const ref = goldens.cases[`refusal-target-missing--${c.form}`];
  const from = `Target file not found: ${MISSING}`;
  // The derivation must actually substitute something, or it proves nothing.
  expect(ref.stdout.includes(from) || ref.stderr.includes(from)).toBe(true);
  const to = refusalText(c);
  const swap = (s: string): string => s.split(from).join(to);
  return { stdout: swap(ref.stdout), stderr: swap(ref.stderr), exitCode: ref.exitCode };
}

const runs = new Map<string, Promise<CliRun>>();
function refusalRun(cmd: CommandName, c: RefusalCase): Promise<CliRun> {
  const key = `${cmd}:${c.name}`;
  let p = runs.get(key);
  if (p === undefined) {
    p = (async () => {
      const { parent, vault } = buildVault();
      try {
        return await run(cmd, [c.target, "--vault", vault, ...(c.form === "json" ? ["--json"] : [])]);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    })();
    runs.set(key, p);
  }
  return p;
}

for (const cmd of ["card", "rb"] as const) {
  const REQ = cmd === "card" ? REQ_CARD : REQ_RB;
  const title = cmd === "card" ? "card" : "resolve-buttons";

  describe(`${REQ} ${title}: the refusal's exit code does not depend on the target path (bug 71f73c67)`, () => {
    for (const c of CASES) {
      const axis = `${cmd}-${c.name}`;

      it(`${REQ} ${axis}-refused: non-zero exit, the refusal is printed`, async () => {
        const actual = await refusalRun(cmd, c);
        expect(actual.exitCode).not.toBe(0);
        expect(`${actual.stdout}${actual.stderr}`).toContain(refusalText(c));
      });

      it(`${REQ} ${axis}-code: exit 3${c.form === "json" ? " and VALIDATION_FILE_NOT_FOUND" : ""}`, async () => {
        const actual = await refusalRun(cmd, c);
        expect(actual.exitCode).toBe(3);
        if (c.form === "json") {
          const parsed = JSON.parse(actual.stdout) as {
            error: { code: string; exitCode: number };
          };
          expect(parsed.error.code).toBe("VALIDATION_FILE_NOT_FOUND");
          expect(parsed.error.exitCode).toBe(3);
        }
      });

      it(`${REQ} ${axis}-contract: the printed bytes are the derived reference`, async () => {
        const actual = await refusalRun(cmd, c);
        const expected = derive(c);
        expect(actual.stdout).toBe(expected.stdout);
        expect(actual.stderr).toBe(expected.stderr);
        expect(actual.exitCode).toBe(expected.exitCode);
      });
    }
  });
}
