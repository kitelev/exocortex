/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — axis A3 (RFC 40ada8af AC2): after
 * the button computation moved into core, `resolve-buttons` prints byte for byte
 * what it printed before the move — stdout, stderr and exit code, in every form
 * (`--json`, `--json --show-hidden`, text, text `--show-hidden`, each with and
 * without `--use-cache`, a warm cache) and on every refusal (target missing,
 * target outside the vault, vault missing).
 *
 * The reference (`tests/fixtures/resolve-buttons-golden-e11cfb66/goldens.json`)
 * was captured by `resolve-buttons-golden.capture.ts` running the code BEFORE the
 * move (its sha is in the file header). This test only reads it: it never
 * rewrites the reference. If the generator changes, the sha256 guard below fails
 * and the reference has to be captured again by pre-move code.
 *
 * Mutants this axis must turn red (spec `resolve-buttons-golden-e11cfb66.*.spec.json`):
 * "change the order of hidden commands", "drop reason from a hidden command",
 * "move the cache notice line to stdout".
 */
import { describe, it, expect } from "@jest/globals";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  GOLDEN_CASES,
  GOLDENS_PATH,
  runGoldenCase,
  type GoldenRun,
} from "./helpers/resolve-buttons-golden.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(here, "helpers", "resolve-buttons-golden.ts");

interface Goldens {
  _header: { codeSha: string; generatorSha256: string };
  cases: Record<string, GoldenRun>;
}

const goldens = JSON.parse(fs.readFileSync(GOLDENS_PATH, "utf-8")) as Goldens;

describe("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 resolve-buttons output is byte-identical to the pre-move reference", () => {
  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 the reference was produced by this very generator and covers every case", () => {
    const sha = createHash("sha256").update(fs.readFileSync(HELPER)).digest("hex");
    expect(sha).toBe(goldens._header.generatorSha256);
    expect(goldens._header.codeSha).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(goldens.cases)).toEqual(GOLDEN_CASES.map((c) => c.name));
  });

  for (const c of GOLDEN_CASES) {
    it(`@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 ${c.name}: stdout, stderr and exit code equal the reference`, async () => {
      const expected = goldens.cases[c.name];
      expect(expected).toBeDefined();
      const actual = await runGoldenCase(c);
      expect(actual.stdout).toBe(expected.stdout);
      expect(actual.stderr).toBe(expected.stderr);
      expect(actual.exitCode).toBe(expected.exitCode);
    }, 60_000);
  }
});
