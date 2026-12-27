/**
 * @req:66b5d674-f338-44de-a435-1ff3ddfa9198 — axis R3: the relations are computed in the SAME
 * `card` call — the vault graph is loaded once and no child process is started. The shared loader
 * is wrapped by a counter (as axis A4 of req 5a88440e does), and `child_process` by counters of
 * every way to start a process, so a second CLI call for the relations — a spawned `run-query`,
 * an exec, a second load — turns this axis red.
 */
import { describe, it, expect, jest, afterAll } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const actualLoader = await import("../../src/cache/loadVaultTriples.js");
let loads = 0;
jest.unstable_mockModule("../../src/cache/loadVaultTriples.js", () => ({
  ...actualLoader,
  loadVaultTriples: (...args: Parameters<typeof actualLoader.loadVaultTriples>) => {
    loads += 1;
    return actualLoader.loadVaultTriples(...args);
  },
}));

const actualCp = await import("child_process");
let spawned = 0;
const counted = <F extends (...a: never[]) => unknown>(fn: F): F =>
  ((...a: never[]) => {
    spawned += 1;
    return fn(...a);
  }) as F;
const cpMock = (): Record<string, unknown> => ({
  ...actualCp,
  default: actualCp,
  spawn: counted(actualCp.spawn),
  spawnSync: counted(actualCp.spawnSync),
  exec: counted(actualCp.exec),
  execSync: counted(actualCp.execSync),
  execFile: counted(actualCp.execFile),
  execFileSync: counted(actualCp.execFileSync),
  fork: counted(actualCp.fork),
});
jest.unstable_mockModule("child_process", cpMock);
jest.unstable_mockModule("node:child_process", cpMock);

const { cardCommand } = await import("../../src/commands/card.js");
const { runCli } = await import("./helpers/card-fixture-5a88440e.js");
const { buildRelationsVault, GOAL_PATH, GOAL_RELATIONS } = await import(
  "./helpers/card-relations-fixture-66b5d674.js"
);
const cp = await import("child_process");

describe("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 card relations in one process", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "card-relations-one-"));
  buildRelationsVault(root);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R3 one graph load and no child process, with and without the cache", async () => {
    // Canary: the process counter sees a start through the mocked module.
    spawned = 0;
    cp.execFileSync(process.execPath, ["-e", "0"]);
    expect(spawned).toBe(1);

    for (const args of [[GOAL_PATH, "--json"], [GOAL_PATH, "--json", "--use-cache"]]) {
      loads = 0;
      spawned = 0;
      const run = await runCli(cardCommand, [...args, "--vault", root]);
      const relations = run.exitCode === 0 ? (JSON.parse(run.stdout) as { relations: unknown }).relations : null;
      expect([args.join(" "), run.exitCode, loads, spawned]).toEqual([args.join(" "), 0, 1, 0]);
      expect(relations).toEqual(GOAL_RELATIONS);
    }
  }, 120_000);
});
