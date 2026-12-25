/**
 * @req:66b5d674-f338-44de-a435-1ff3ddfa9198 — `card --json` carries the asset's relations by its
 * Layout (RFC 40ac205a phase 2). Axes R1 (the goal's relations equal the hand-written expectation:
 * Layout selected through the uid resolver, blocks in block order with rows and total, an empty
 * block, a query-table block, the remainder groups), R2 (a class without a Layout: every incoming
 * relation), R4 (`--use-cache` leaves stdout byte-identical), R5 (the text output names the blocks).
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { cardCommand } from "../../src/commands/card.js";
import { runCli } from "./helpers/card-fixture-5a88440e.js";
import {
  buildRelationsVault,
  GOAL,
  GOAL_PATH,
  GOAL_RELATIONS,
  TASK_CONTRIB_PATH,
  TASK_RELATIONS,
} from "./helpers/card-relations-fixture-66b5d674.js";

describe("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 card relations", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "card-relations-"));
  let goal: Record<string, unknown>;
  let goalStdout: string;

  beforeAll(async () => {
    buildRelationsVault(root);
    const run = await runCli(cardCommand, [GOAL_PATH, "--vault", root, "--json"]);
    expect(run.exitCode).toBe(0);
    goalStdout = run.stdout;
    goal = JSON.parse(run.stdout) as Record<string, unknown>;
  }, 120_000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R1 the goal's relations equal the hand-written expectation", () => {
    expect(goal.relations).toEqual(GOAL_RELATIONS);
  });

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R1k relations is the key after buttons", () => {
    expect(Object.keys(goal)).toEqual(["asset", "properties", "body", "buttons", "relations"]);
  });

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R1u the goal by uid gives the same relations", async () => {
    const run = await runCli(cardCommand, [GOAL, "--vault", root, "--json"]);
    expect(run.exitCode).toBe(0);
    expect((JSON.parse(run.stdout) as { relations: unknown }).relations).toEqual(GOAL_RELATIONS);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R2 a class without a Layout: every incoming relation by property", async () => {
    const run = await runCli(cardCommand, [TASK_CONTRIB_PATH, "--vault", root, "--json"]);
    expect(run.exitCode).toBe(0);
    expect((JSON.parse(run.stdout) as { relations: unknown }).relations).toEqual(TASK_RELATIONS);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R4 --use-cache leaves stdout byte-identical", async () => {
    const cached = await runCli(cardCommand, [GOAL_PATH, "--vault", root, "--json", "--use-cache"]);
    const again = await runCli(cardCommand, [GOAL_PATH, "--vault", root, "--json", "--use-cache"]);
    expect([cached.exitCode, again.exitCode]).toEqual([0, 0]);
    expect(cached.stdout).toBe(goalStdout);
    expect(again.stdout).toBe(goalStdout);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R5 the text output lists the blocks and the groups", async () => {
    const run = await runCli(cardCommand, [GOAL_PATH, "--vault", root]);
    expect(run.exitCode).toBe(0);
    const text = run.stdout.slice(run.stdout.indexOf("\nRelations"));
    for (const needle of ["Tasks (2):", "· Alpha task", "✓ Beta task", "Contributed (1):", "Notes about (0):", "exo__Asset_relates:", "(body links):"]) {
      expect([needle, text.includes(needle)]).toEqual([needle, true]);
    }
  }, 120_000);
});
