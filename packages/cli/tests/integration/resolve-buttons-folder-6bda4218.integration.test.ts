/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — addendum to axis A3 (bug 6bda4218):
 * a FOLDER named as the target is refused exactly like a missing target.
 *
 * Before the fix `resolve-buttons <folder>` exited 0 with an empty button set,
 * which reads as "this asset has no buttons" although there is no asset at all.
 * The same defect was fixed in `card` (req 5a88440e item 12, PR #4737); the
 * refusal text is the one `card` prints.
 *
 * The reference of A3 (`tests/fixtures/resolve-buttons-golden-e11cfb66/goldens.json`)
 * is sealed: captured by pre-move code, its generator pinned by sha256. It is not
 * rewritten here. Instead the expected folder refusal is DERIVED from its
 * `refusal-target-missing--*` cases: the same stdout, stderr and exit code, with
 * the target name swapped and ` (not a file)` appended to the message. So the
 * folder case cannot drift from the missing-target contract (error code, exit
 * code, recovery text, JSON shape).
 *
 * Mutant (spec `resolve-buttons-folder-6bda4218.resolve-buttons.spec.json`):
 * "drop the folder check" turns every case here red.
 */
import { describe, it, expect, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { format } from "util";
import { resolveButtonsCommand } from "../../src/commands/resolve-buttons.js";
import { ErrorHandler } from "../../src/utils/ErrorHandler.js";
import {
  GOLDENS_PATH,
  buildGoldenVault,
  type GoldenRun,
} from "./helpers/resolve-buttons-golden.js";

const REQ = "@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652";

interface Goldens {
  cases: Record<string, GoldenRun>;
}
const goldens = JSON.parse(fs.readFileSync(GOLDENS_PATH, "utf-8")) as Goldens;

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`__exit__:${code}`);
  }
}

/** Run the real command in-process; capture stdout, stderr and the first exit code. */
async function run(argv: string[]): Promise<GoldenRun> {
  let stdout = "";
  let stderr = "";
  const toOut = (...a: unknown[]): void => {
    stdout += `${format(...a)}\n`;
  };
  const toErr = (...a: unknown[]): void => {
    stderr += `${format(...a)}\n`;
  };
  const spies = [
    jest.spyOn(console, "log").mockImplementation(toOut),
    jest.spyOn(console, "error").mockImplementation(toErr),
    jest.spyOn(console, "warn").mockImplementation(toErr),
    jest.spyOn(console, "info").mockImplementation(toErr),
    jest.spyOn(console, "debug").mockImplementation(toErr),
    jest.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    }) as never),
    jest.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    }) as never),
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as never),
  ];
  const savedDebug = process.env.EXOCORTEX_DEBUG;
  delete process.env.EXOCORTEX_DEBUG;
  let exitCode = 0;
  try {
    await resolveButtonsCommand().parseAsync(argv, { from: "user" });
  } catch (e) {
    if (e instanceof ExitSignal) exitCode = e.code;
    else throw e;
  } finally {
    for (const s of spies) s.mockRestore();
    if (savedDebug !== undefined) process.env.EXOCORTEX_DEBUG = savedDebug;
    ErrorHandler.setFormat("text");
  }
  // Node's own ESM process warnings are not the command's output.
  const clean = (s: string): string =>
    s
      .split("\n")
      .filter(
        (line) =>
          !/^\(node:\d+\) /.test(line) &&
          !line.startsWith("(Use `node --trace-warnings"),
      )
      .join("\n");
  return { stdout: clean(stdout), stderr: clean(stderr), exitCode };
}

/** The missing-target reference, rewritten for a folder target named `name`. */
function expectedFolderRefusal(form: "json" | "text", name: string): GoldenRun {
  const ref = goldens.cases[`refusal-target-missing--${form}`];
  const from = "Target file not found: no-such-asset.md";
  const to = `Target file not found: ${name} (not a file)`;
  const swap = (s: string): string => s.split(from).join(to);
  // The derivation must actually substitute something, or it proves nothing.
  expect(ref.stdout.includes(from) || ref.stderr.includes(from)).toBe(true);
  return { stdout: swap(ref.stdout), stderr: swap(ref.stderr), exitCode: ref.exitCode };
}

const CASES: Array<{ name: string; target: string; form: "json" | "text" }> = [
  { name: "refusal-target-folder--json", target: "Projects", form: "json" },
  { name: "refusal-target-folder--text", target: "Projects", form: "text" },
  { name: "refusal-target-vault-root--json", target: ".", form: "json" },
  { name: "refusal-target-vault-root--text", target: ".", form: "text" },
];

describe(`${REQ} resolve-buttons refuses a folder target like a missing one (bug 6bda4218)`, () => {
  for (const c of CASES) {
    it(`${REQ} ${c.name}: stdout, stderr and exit code equal the derived reference`, async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "rb-folder-"));
      const vault = path.join(parent, "vault");
      fs.mkdirSync(vault);
      try {
        buildGoldenVault(vault);
        fs.mkdirSync(path.join(vault, "Projects"));
        const args = c.form === "json" ? ["--json"] : [];
        const actual = await run([c.target, "--vault", vault, ...args]);
        const expected = expectedFolderRefusal(c.form, c.target);
        expect(actual.exitCode).not.toBe(0);
        expect(actual).toEqual(expected);
        // A refusal writes nothing into the vault (no cache, no note).
        expect(fs.existsSync(path.join(vault, ".exocortex"))).toBe(false);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    }, 60_000);
  }
});
