/**
 * @req:5a88440e-012d-4b71-826a-95953b6f0aa0 — axis A4 of the `card` command: one call loads the
 * vault graph exactly once (requirement item 10). The shared loader module is replaced for this
 * file by a wrapper that counts calls and delegates to the real loader, so the count covers every
 * caller of `loadVaultTriples` inside the command — a second load for the buttons, whichever way
 * it is written, turns it red.
 */
import { describe, it, expect, jest, afterAll } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const actual = await import("../../src/cache/loadVaultTriples.js");
let loads = 0;
jest.unstable_mockModule("../../src/cache/loadVaultTriples.js", () => ({
  ...actual,
  loadVaultTriples: (...args: Parameters<typeof actual.loadVaultTriples>) => {
    loads += 1;
    return actual.loadVaultTriples(...args);
  },
}));

const { cardCommand } = await import("../../src/commands/card.js");
const { resolveButtonsCommand } = await import("../../src/commands/resolve-buttons.js");
const { buildCardVault, runCli, TASK_PATH, TASK } = await import(
  "./helpers/card-fixture-5a88440e.js"
);

describe("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 card loads the graph once", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "card-one-load-"));
  buildCardVault(root);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A4 exactly one graph load per call (path or uid, with or without the cache)", async () => {
    // Canary: the counter sees the loader at all (resolve-buttons loads once).
    loads = 0;
    expect((await runCli(resolveButtonsCommand, [TASK_PATH, "--vault", root, "--json"])).exitCode).toBe(0);
    expect(loads).toBe(1);

    for (const args of [
      [TASK_PATH, "--json", "--show-hidden"],
      [TASK, "--json"],
      [TASK_PATH, "--json", "--use-cache"],
    ]) {
      loads = 0;
      const run = await runCli(cardCommand, [...args, "--vault", root]);
      expect([args.join(" "), run.exitCode, loads]).toEqual([args.join(" "), 0, 1]);
    }
  }, 120_000);
});
