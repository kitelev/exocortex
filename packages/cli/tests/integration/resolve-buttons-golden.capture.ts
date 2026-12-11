/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — axis A3, the CAPTURE half.
 *
 * Writes the `resolve-buttons` reference outputs. Not a test (the name does not
 * match `*.test.ts`, so a normal jest run never executes it); run it explicitly,
 * on code BEFORE the button computation moved into core:
 *
 *   cd packages/cli && node --experimental-vm-modules ../../node_modules/jest/bin/jest.js \
 *     --testMatch '<rootDir>/tests/integration/resolve-buttons-golden.capture.ts'
 *
 * Refuses to run when:
 *   - the reference already exists — it is never rewritten; to capture again,
 *     delete it by hand and check out the pre-move code first;
 *   - `packages/cli/src` or `packages/core/src` has uncommitted changes — the
 *     header names the commit whose code produced the outputs, so that commit
 *     must be exactly what ran.
 */
import { describe, it, expect } from "@jest/globals";
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  GOLDEN_CASES,
  GOLDENS_PATH,
  runGoldenCase,
} from "./helpers/resolve-buttons-golden.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(here, "helpers", "resolve-buttons-golden.ts");

describe("resolve-buttons reference capture (e11cfb66 A3)", () => {
  it("captures every case once, on clean pre-move code", async () => {
    expect(fs.existsSync(GOLDENS_PATH)).toBe(false);
    const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: here,
      encoding: "utf-8",
    }).trim();
    const dirty = execFileSync(
      "git",
      ["status", "--porcelain", "--", "packages/cli/src", "packages/core/src"],
      { cwd: repo, encoding: "utf-8" },
    ).trim();
    expect(dirty).toBe("");
    const codeSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf-8",
    }).trim();

    const cases: Record<string, unknown> = {};
    for (const c of GOLDEN_CASES) {
      cases[c.name] = await runGoldenCase(c);
    }
    const doc = {
      _header: {
        requirement: "e11cfb66-dfdb-44d5-b3c9-0ee042d58652",
        axis: "A3",
        codeSha,
        note:
          "Captured by the code at codeSha, before the button computation moved into core. " +
          "Never rewritten: the comparison test only reads this file.",
        generator: "packages/cli/tests/integration/helpers/resolve-buttons-golden.ts",
        generatorSha256: createHash("sha256")
          .update(fs.readFileSync(HELPER))
          .digest("hex"),
      },
      cases,
    };
    fs.mkdirSync(path.dirname(GOLDENS_PATH), { recursive: true });
    fs.writeFileSync(GOLDENS_PATH, `${JSON.stringify(doc, null, 2)}\n`, "utf-8");
  }, 120_000);
});
