/**
 * @req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 — the input fields of a `card` command button
 * (RFC 40ada8af, slice 3), axes I1-I3 of the requirement.
 *
 * ⛔ The expectations are WRITTEN BY HAND from the requirement text and the fixture's schemas
 * (`helpers/card-input-fields-fec5d5b6.ts`, `helpers/card-fixture-5a88440e.ts`) — never
 * captured from the command's own output.
 *
 * Axis ids (the machine keys of the mutant spec `card-input-fields-fec5d5b6.card.spec.json`):
 *   I1  the fields of Log Time's own schema, every projected kind, in schema order;
 *   I1h the hidden Archive carries the fields of its schema;
 *   I1c a composite whose step alone declares a schema lists no fields (the steps are not read);
 *   I1m a schema that is not valid JSON, an empty schema and no schema list no fields;
 *   I2  needsInput is exactly "inputFields is non-empty" on every button;
 *   I3  resolve-buttons --json --show-hidden carries no input fields (hand-written document);
 *   I4  the text output names the fields of a button that needs input.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { cardCommand } from "../../src/commands/card.js";
import { resolveButtonsCommand } from "../../src/commands/resolve-buttons.js";
import { CLASS_TASK, TASK_PATH, U, buildCardVault, runCli } from "./helpers/card-fixture-5a88440e.js";
import { ARCHIVE_FIELDS, LOG_TIME_FIELDS } from "./helpers/card-input-fields-fec5d5b6.js";

type Field = Record<string, unknown>;
type Button = { id: string; label: string; needsInput: boolean; inputFields: Field[] };

describe("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 card: the input fields of a command button", () => {
  let root: string;
  let vault: string;
  let visible: Button[];
  let hidden: Button[];

  const card = (...args: string[]) => runCli(cardCommand, args);
  const byId = (n: number): Button => {
    const b = [...visible, ...hidden].find((x) => x.id === U(n));
    if (b === undefined) throw new Error(`no button ${U(n)}`);
    return b;
  };

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "card-fec5-"));
    vault = path.join(root, "vault");
    fs.mkdirSync(vault);
    buildCardVault(vault);
    const run = await card(TASK_PATH, "--vault", vault, "--json", "--show-hidden");
    expect(run.exitCode).toBe(0);
    const doc = JSON.parse(run.stdout) as {
      buttons: { groups: Array<{ buttons: Button[] }>; hidden: Button[] };
    };
    visible = doc.buttons.groups.flatMap((g) => g.buttons);
    hidden = doc.buttons.hidden;
  }, 120_000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 I1 the fields of the command's own schema, every projected kind, in schema order", () => {
    const logTime = byId(103);
    expect(logTime.label).toBe("Log Time");
    expect(logTime.inputFields).toEqual(LOG_TIME_FIELDS);
    // Exactly the six keys of the element — no schema key (enum, description, format) leaks.
    for (const f of logTime.inputFields) {
      expect(Object.keys(f)).toEqual(["name", "type", "label", "required", "defaultValue", "targetClassUid"]);
    }
  });

  it("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 I1h a hidden button carries the fields of its schema", () => {
    const archive = byId(106);
    expect(hidden.map((b) => b.id)).toEqual([U(106)]);
    expect(archive.inputFields).toEqual(ARCHIVE_FIELDS);
  });

  it("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 I1c a composite whose step alone declares a schema lists no fields", () => {
    const ping = byId(104);
    expect(ping.label).toBe("Ping");
    expect([ping.inputFields, ping.needsInput]).toEqual([[], false]);
  });

  it("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 I1m an invalid, an empty and an absent schema list no fields", () => {
    // Start: not valid JSON; Empty Form: no properties; Delete Task: no schema.
    for (const n of [101, 105, 102]) {
      expect([byId(n).inputFields, byId(n).needsInput]).toEqual([[], false]);
    }
  });

  it("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 I2 needsInput is exactly a non-empty inputFields on every button", () => {
    const all = [...visible, ...hidden];
    expect(all).toHaveLength(6);
    expect(all.filter((b) => b.needsInput).map((b) => b.label).sort()).toEqual(["Archive", "Log Time"]);
    for (const b of all) expect(b.needsInput).toBe(b.inputFields.length > 0);
  });

  it("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 I3 resolve-buttons --json --show-hidden carries no input fields", async () => {
    const rb = await runCli(resolveButtonsCommand, [TASK_PATH, "--vault", vault, "--json", "--show-hidden"]);
    expect(rb.exitCode).toBe(0);
    const entry = (n: number, label: string, cliName: string | null, category: string | null) => ({
      id: U(n),
      label,
      cliName,
      category,
    });
    expect(JSON.parse(rb.stdout)).toEqual({
      target: TASK_PATH,
      // The raw uid leaf of the task's frontmatter, then the store's symbolic class
      // (core `resolveCommandButtonSet`: frontmatter classes ∪ store-symbolic classes).
      classes: [CLASS_TASK, "tst__Task"],
      prototype: null,
      // Render order: the bindings' `order` (10, 20, 30, 40, 50).
      visible: [
        entry(101, "Start", "start", "status"),
        entry(102, "Delete Task", "delete-task", "maintenance"),
        entry(103, "Log Time", "log-time", "planning"),
        entry(104, "Ping", null, null),
        entry(105, "Empty Form", "empty-form", "creation"),
      ],
      hidden: [{ ...entry(106, "Archive", "archive", "status"), reason: "precondition-false" }],
    });
    expect(rb.stdout).not.toMatch(/inputFields|needsInput/);
  }, 60_000);

  it("@req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 I4 the text output names the fields of a button that needs input", async () => {
    const text = await card(TASK_PATH, "--vault", vault);
    expect(text.exitCode).toBe(0);
    const line = text.stdout.split("\n").find((l) => l.includes("Log Time"));
    expect(line).toBe("    ✓ Log Time  (log-time) needs input: minutes*, parent*, count, when, note*, owner");
    const ping = text.stdout.split("\n").find((l) => l.includes("Ping"));
    expect(ping).toBe("    ✓ Ping");
  }, 60_000);
});
