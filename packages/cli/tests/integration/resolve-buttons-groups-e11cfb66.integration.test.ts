/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — axis A2 on the CLI test vault:
 * core's grouping of the `resolve-buttons` visible set loses and repeats no
 * button, and no hidden command lands in a group. The vault is the A3 reference
 * vault (`helpers/resolve-buttons-golden.ts`): visible commands in six
 * categories (one padded and capitalised, one absent) and four hidden ones.
 *
 * Mutant "lose a button" (core `groupCommandButtons`) turns it red.
 */
import { describe, it, expect, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { groupCommandButtons } from "@kitelev/exocortex-core";
import { resolveButtons } from "../../src/commands/resolve-buttons.js";
import { buildGoldenVault } from "./helpers/resolve-buttons-golden.js";

const TARGET = "e11c0000-0000-4000-8000-000000000004.md";

describe("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 the groups of resolve-buttons' visible set on the CLI test vault", () => {
  let root: string | null = null;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = null;
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 V1 the union of all groups equals the visible set; no hidden command in a group", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rb-groups-"));
    buildGoldenVault(root);
    const result = await resolveButtons(root, TARGET);
    expect(result.visible.length).toBe(7);
    expect(result.hidden.length).toBe(4);

    const groups = groupCommandButtons(result.visible);
    const union = groups.flatMap((g) => g.buttons.map((b) => b.id));
    expect(union).toHaveLength(result.visible.length);
    expect([...union].sort()).toEqual(result.visible.map((b) => b.id).sort());
    for (const h of result.hidden) expect(union).not.toContain(h.id);

    expect(groups.map((g) => [g.category, g.title, g.buttons.map((b) => b.label)])).toEqual([
      ["creation", "Create", ["Proto Action", "Create Child"]],
      ["status", "Status", ["Start"]],
      ["planning", "Planning", ["Plan Today"]],
      ["maintenance", "Maintenance", ["Fix Folder"]],
      ["other", "Other", ["Note"]],
      ["review", "Review", ["Review Now"]],
    ]);
  }, 60_000);
});
