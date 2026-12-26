/**
 * @req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 — `card --query <uid>`: the rows of named queries for
 * the card's asset, in the same call, as card values (RFC 71e8ef4a phase 1). The shared loader is
 * wrapped by a counter for Q7 and delegates to the real one.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from "@jest/globals";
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
const { sparqlIndexCommand } = await import("../../src/commands/sparql-index.js");
const { runCli, snapshotNotes } = await import("./helpers/card-fixture-5a88440e.js");
const F = await import("./helpers/card-queries-fixture-ab30f4c5.js");

interface Query {
  uid: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  problem?: string;
}

describe("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 card --query", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "card-queries-"));
  const card = (...args: string[]): ReturnType<typeof runCli> =>
    runCli(cardCommand, [F.TASK_PATH, "--vault", root, ...args]);
  const queriesOf = (stdout: string): Query[] => (JSON.parse(stdout) as { queries: Query[] }).queries;

  beforeAll(() => {
    F.buildQueriesVault(root);
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q1 the rows equal the hand-written expectation: declared columns, links, dates of the file, null for unbound", async () => {
    const run = await card("--json", "--query", F.Q_FIELDS);
    expect(run.exitCode).toBe(0);
    expect(queriesOf(run.stdout)).toEqual([F.FIELDS_ANSWER]);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q1f every form of a term is the cell the property rule gives", async () => {
    const run = await card("--json", "--query", F.Q_FORMS);
    expect(run.exitCode).toBe(0);
    const rows = queriesOf(run.stdout)[0].rows as Array<{ form: { text: string }; value: unknown }>;
    expect(rows.map((row) => [row.form.text, row.value])).toEqual(F.FORMS_ANSWER);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q2 without the flag the document is the one with the flag minus its last key", async () => {
    const plain = await card("--json");
    const asked = await card("--json", "--query", F.Q_FIELDS);
    expect([plain.exitCode, asked.exitCode]).toEqual([0, 0]);
    const document = JSON.parse(asked.stdout) as Record<string, unknown>;
    expect(Object.keys(document)).toEqual(["asset", "properties", "body", "buttons", "relations", "queries"]);
    delete document.queries;
    expect(plain.stdout).toBe(`${JSON.stringify(document, null, 2)}\n`);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q3 one entry per flag in flag order, a repeated uid included", async () => {
    const run = await card("--json", "--query", F.Q_STAR, "--query", F.Q_FIELDS, "--query", F.Q_STAR);
    expect(queriesOf(run.stdout).map((q) => [q.uid, q.rows.length])).toEqual([
      [F.Q_STAR, 1],
      [F.Q_FIELDS, 6],
      [F.Q_STAR, 1],
    ]);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q4 a query that cannot give rows says why, and the card is printed", async () => {
    const uids = [F.Q_UNKNOWN, F.Q_ASK, F.Q_CONSTRUCT, F.Q_UNSET, F.Q_BROKEN];
    const run = await card("--json", ...uids.flatMap((uid) => ["--query", uid]), "--query", F.Q_FIELDS);
    expect(run.exitCode).toBe(0);
    const queries = queriesOf(run.stdout);
    const refused = queries.slice(0, uids.length);
    expect(refused.map((q) => [q.uid, q.columns, q.rows])).toEqual(uids.map((uid) => [uid, [], []]));
    expect(refused.slice(0, 3).map((q) => q.problem)).toEqual(["query not found", "not a SELECT: ask", "not a SELECT: construct"]);
    expect(refused[3].problem).toContain("$topic");
    expect((refused[4].problem ?? "").length).toBeGreaterThan(0);
    // The queries after a failed one still run.
    expect(queries[uids.length]).toEqual(F.FIELDS_ANSWER);
    expect((JSON.parse(run.stdout) as { asset: { uid: string } }).asset.uid).toBe(F.TASK);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q4e an empty answer is not a problem: columns stay, rows are empty", async () => {
    const run = await card("--json", "--query", F.Q_EMPTY);
    expect(queriesOf(run.stdout)).toEqual([{ uid: F.Q_EMPTY, columns: ["none"], rows: [] }]);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q5 a --query that is not a uid is refused before the vault is loaded", async () => {
    for (const bad of ["zone", F.Q_FIELDS.slice(0, 8), `${F.Q_FIELDS}x`]) {
      loads = 0;
      const run = await card("--json", "--query", F.Q_FIELDS, "--query", bad);
      expect([bad, run.exitCode === 0, loads, run.stdout.includes('"asset"')]).toEqual([bad, false, 0, false]);
      expect(run.stdout + run.stderr).toContain("--query");
    }
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q6 SELECT * takes the variables the rows bind", async () => {
    const run = await card("--json", "--query", F.Q_STAR);
    const [query] = queriesOf(run.stdout);
    expect([...query.columns].sort()).toEqual(["name", "zone"]);
    expect(query.rows).toEqual([
      {
        name: { kind: "text", text: "Card task", uid: null, path: null },
        zone: { kind: "link", text: "Today zone", uid: F.ZONE, path: `${F.ZONE}.md` },
      },
    ]);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q7 one graph load for several queries, with and without the cache; notes untouched", async () => {
    const before = snapshotNotes(root);
    const args = ["--json", "--query", F.Q_FIELDS, "--query", F.Q_STAR];
    const outputs: string[] = [];
    for (const extra of [[], ["--use-cache"], ["--use-cache"]]) {
      loads = 0;
      const run = await card(...args, ...extra);
      expect([run.exitCode, loads]).toEqual([0, 1]);
      outputs.push(run.stdout);
    }
    expect(new Set(outputs).size).toBe(1);
    expect(snapshotNotes(root)).toEqual(before);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q8 the text output lists the queries, their rows and the reason", async () => {
    const run = await card("--query", F.Q_FIELDS, "--query", F.Q_UNKNOWN);
    expect(run.exitCode).toBe(0);
    for (const needle of [F.Q_FIELDS, "Zone | Today zone", "2026-12-26T00:00:00", F.Q_UNKNOWN, "query not found"]) {
      expect([needle, run.stdout.includes(needle)]).toEqual([needle, true]);
    }
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q9 values SUM left out are named on stderr, not in the document", async () => {
    const run = await card("--json", "--query", F.Q_SUM);
    expect(queriesOf(run.stdout)[0].rows).toEqual([{ total: { kind: "text", text: "3", uid: null, path: null } }]);
    expect(run.stderr).toMatch(/SUM/i);
  }, 120_000);

  it("@req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 Q10 a value inherited from a prototype is not read (cache built by index)", async () => {
    const index = await runCli(sparqlIndexCommand, ["--vault", root, "--force"]);
    expect(index.exitCode).toBe(0);
    // Canary: the cache carries the inherited value, else the axis would be vacuous.
    const cache = JSON.parse(fs.readFileSync(path.join(root, ".exocortex", "cache", "triples.json"), "utf-8")) as {
      inferred: Array<{ subject: { value: string }; predicate: { value: string } }>;
    };
    expect(cache.inferred.some((t) => t.subject.value.endsWith(encodeURI(F.TASK_PATH)) && t.predicate.value.endsWith("#Task_effort"))).toBe(true);
    const run = await card("--json", "--use-cache", "--query", F.Q_INHERITED);
    expect(queriesOf(run.stdout)).toEqual([{ uid: F.Q_INHERITED, columns: ["effort"], rows: [] }]);
  }, 120_000);
});
