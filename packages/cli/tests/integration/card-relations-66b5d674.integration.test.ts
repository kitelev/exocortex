/**
 * @req:66b5d674-f338-44de-a435-1ff3ddfa9198 — `card --json` carries the asset's relations by its
 * Layout (RFC 40ac205a phase 2). Axes R1 (the goal's relations equal the hand-written expectation:
 * Layout selected through the uid resolver, blocks in block order with rows and total, an empty
 * block, a query-table block, the remainder groups), R2 (a class without a Layout: every incoming
 * relation; a class referred to by symbolic IRI; an inferred body link is not a source), R4
 * (`--use-cache` leaves stdout byte-identical), R5 (the text output names the blocks).
 */
import { describe, it, expect, beforeAll, afterAll, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { InMemoryTripleStore } from "@kitelev/exocortex-core";
import { cardCommand } from "../../src/commands/card.js";
import { sparqlIndexCommand } from "../../src/commands/sparql-index.js";
import { runCli } from "./helpers/card-fixture-5a88440e.js";
import {
  buildRelationsVault,
  GOAL,
  GOAL_PATH,
  GOAL_RELATIONS,
  CLASS_TASK_PATH,
  CLASS_TASK_RELATIONS,
  NOTE_CLASS_PATH,
  NOTE_CLASS_RELATIONS,
  PROTO_INSTANCE,
  TASK_CONTRIB_PATH,
  TASK_RELATIONS,
  TOPIC_PATH,
  TOPIC_RELATIONS,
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

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R2c a class: its instances and subclasses, referred to by its symbolic IRI", async () => {
    const run = await runCli(cardCommand, [NOTE_CLASS_PATH, "--vault", root, "--json"]);
    expect(run.exitCode).toBe(0);
    expect((JSON.parse(run.stdout) as { relations: unknown }).relations).toEqual(NOTE_CLASS_RELATIONS);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R2l a link by the target's label is a property relation, not a body link", async () => {
    const run = await runCli(cardCommand, [CLASS_TASK_PATH, "--vault", root, "--json"]);
    expect(run.exitCode).toBe(0);
    expect((JSON.parse(run.stdout) as { relations: unknown }).relations).toEqual(CLASS_TASK_RELATIONS);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R2t a label-named file linked as [[prefix__Name]] has its relations", async () => {
    const run = await runCli(cardCommand, [TOPIC_PATH, "--vault", root, "--json"]);
    expect(run.exitCode).toBe(0);
    expect((JSON.parse(run.stdout) as { relations: unknown }).relations).toEqual(TOPIC_RELATIONS);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R4 --use-cache leaves stdout byte-identical", async () => {
    const cached = await runCli(cardCommand, [GOAL_PATH, "--vault", root, "--json", "--use-cache"]);
    const again = await runCli(cardCommand, [GOAL_PATH, "--vault", root, "--json", "--use-cache"]);
    expect([cached.exitCode, again.exitCode]).toEqual([0, 0]);
    expect(cached.stdout).toBe(goalStdout);
    expect(again.stdout).toBe(goalStdout);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R2p a body link inferred from a prototype is not a source (cache built by index)", async () => {
    const index = await runCli(sparqlIndexCommand, ["--vault", root, "--force"]);
    expect(index.exitCode).toBe(0);
    const cached = await runCli(cardCommand, [GOAL_PATH, "--vault", root, "--json", "--use-cache"]);
    expect(cached.exitCode).toBe(0);
    expect((JSON.parse(cached.stdout) as { relations: unknown }).relations).toEqual(GOAL_RELATIONS);
    // Canary: the index cache does carry the inferred body link (else the axis would be vacuous).
    const cache = JSON.parse(
      fs.readFileSync(path.join(root, ".exocortex", "cache", "triples.json"), "utf-8"),
    ) as { inferred: Array<{ subject: { value: string }; predicate: { value: string }; object: { value: string } }> };
    expect(
      cache.inferred.some(
        (t) =>
          t.subject.value.endsWith(`${PROTO_INSTANCE}.md`) &&
          t.predicate.value.endsWith("#Asset_bodyLink") &&
          t.object.value.endsWith(GOAL_PATH),
      ),
    ).toBe(true);
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R2i the buttons still read the whole graph: the inferred layer is added after the relations", async () => {
    // Runs after R2p: the cache built by index (with its inferred layer) is in place.
    const cache = JSON.parse(
      fs.readFileSync(path.join(root, ".exocortex", "cache", "triples.json"), "utf-8"),
    ) as { metadata: { tripleCount: number; inferredCount: number } };
    expect(cache.metadata.inferredCount).toBeGreaterThan(0);
    const addAll = jest.spyOn(InMemoryTripleStore.prototype, "addAll");
    try {
      const cached = await runCli(cardCommand, [GOAL_PATH, "--vault", root, "--json", "--use-cache"]);
      expect(cached.exitCode).toBe(0);
      const sizes = addAll.mock.calls.map(([triples]) => triples.length);
      // Two steps into one store: the explicit graph, then exactly the inferred layer.
      expect(sizes).toEqual([
        cache.metadata.tripleCount - cache.metadata.inferredCount,
        cache.metadata.inferredCount,
      ]);
    } finally {
      addAll.mockRestore();
    }
  }, 120_000);

  it("@req:66b5d674-f338-44de-a435-1ff3ddfa9198 R5 the text output lists the blocks and the groups", async () => {
    const run = await runCli(cardCommand, [GOAL_PATH, "--vault", root]);
    expect(run.exitCode).toBe(0);
    const text = run.stdout.slice(run.stdout.indexOf("\nRelations"));
    for (const needle of ["Tasks (3):", "· Epsilon task", "· Alpha task", "✓ Beta task", "Contributed (1):", "Notes about (1):", "Nothing (0):", "exo__Asset_relates:", "(body links):"]) {
      expect([needle, text.includes(needle)]).toEqual([needle, true]);
    }
  }, 120_000);
});
