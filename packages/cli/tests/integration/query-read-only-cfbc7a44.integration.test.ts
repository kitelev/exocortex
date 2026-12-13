/**
 * req cfbc7a44 — `query --read-only` answers only SELECT and ASK, and `--max-rows N` caps a
 * SELECT at N rows with `limited`, over a temp vault read by the REAL loader.
 *
 * Axes (the FIRST token of each title — the mutant driver keys on it):
 *   O1  SELECT under --read-only: the same rows as without it.
 *   O2  ASK under --read-only is answered (true and false), the same as without it — bug 3254ccba.
 *   O3a–O3h every other form is refused with INVALID_ARGUMENTS before execution: CONSTRUCT,
 *       DESCRIBE, INSERT DATA, DELETE DATA, LOAD, FROM, SERVICE at top level, SERVICE inside
 *       FILTER EXISTS. A value only the answer would carry never reaches stdout.
 *   O4  the argument is query text, never a file: a path to a file holding a SELECT is not
 *       read (it fails as text), while plain `query` reads the same path (positive control).
 *   O5  the query result cache is neither read (a warmed entry does not answer) nor written.
 *   O6  --max-rows N: exactly N rows and limited: true when more matched.
 *   O7  --max-rows N: every row and limited: false when at most N matched; plain --read-only
 *       carries no `limited` field at all.
 *   O8  text mode prints the cut notice only when the answer was cut.
 *   O9a–O9g flags that do not fit the mode are refused before the vault is loaded.
 *   O10 the query's own LIMIT / ORDER BY apply before the row budget.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import os from "os";

const { sparqlQueryCommand } = await import("../../src/commands/sparql-query.js");
const { ExitCodes } = await import("../../src/utils/ExitCodes.js");

const PFX = [
  "PREFIX exo: <https://exocortex.my/ontology/exo#>",
  "PREFIX ems: <https://exocortex.my/ontology/ems#>",
].join("\n");

let seq = 0;
const uid = (): string => `cfbc7a44-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`;
/** A value only the answer of a query carries: a refused query never prints it. */
const SECRET = "SECRET-VALUE-cfbc7a44";
const ASSETS = Array.from({ length: 5 }, (_, i) => ({ u: uid(), label: `Asset ${i + 1}` }));

function noteText(fm: Record<string, unknown>): string {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fm)) {
    if (Array.isArray(v)) {
      lines.push(`${k}:`);
      for (const item of v) lines.push(`  - ${JSON.stringify(item)}`);
    } else {
      lines.push(`${k}: ${typeof v === "string" ? JSON.stringify(v) : String(v)}`);
    }
  }
  lines.push("---", "", "");
  return lines.join("\n");
}

const Q = {
  labels: `${PFX}\nSELECT ?s ?l WHERE { ?s exo:Asset_label ?l } ORDER BY ?l`,
  secret: `${PFX}\nSELECT ?v WHERE { ?s ems:Effort_status ?v }`,
  ask: `${PFX}\nASK { ?s exo:Asset_label "Asset 1" }`,
  askNo: `${PFX}\nASK { ?s exo:Asset_label "No such asset" }`,
  ordered2: `${PFX}\nSELECT ?l WHERE { ?s exo:Asset_label ?l } ORDER BY DESC(?l) LIMIT 2`,
};

const REFUSED: Array<[string, string, string]> = [
  ["O3a", "CONSTRUCT", `${PFX}\nCONSTRUCT { ?s ems:Effort_status ?v } WHERE { ?s ems:Effort_status ?v }`],
  ["O3b", "DESCRIBE", `${PFX}\nDESCRIBE ?s WHERE { ?s ems:Effort_status ?v }`],
  ["O3c", "UPDATE", `${PFX}\nINSERT DATA { <http://example.org/a> ems:Effort_status "${SECRET}" }`],
  ["O3d", "UPDATE", `${PFX}\nDELETE DATA { <http://example.org/a> ems:Effort_status "x" }`],
  ["O3e", "LOAD", "LOAD <http://127.0.0.1:9/data.ttl>"],
  ["O3f", "FROM", `${PFX}\nSELECT ?v FROM <http://example.org/g> WHERE { ?s ems:Effort_status ?v }`],
  ["O3g", "SERVICE", `${PFX}\nSELECT ?v WHERE { ?s ems:Effort_status ?v . SERVICE <http://127.0.0.1:9/sparql> { ?x ?y ?z } }`],
  ["O3h", "SERVICE", `${PFX}\nSELECT ?v WHERE { ?s ems:Effort_status ?v FILTER EXISTS { SERVICE <http://127.0.0.1:9/sparql> { ?x ?y ?z } } }`],
];

let vaultDir: string;
let workDir: string;
let homeDir: string;

type Run = { log: string[]; err: string[]; exitError: string | null };

async function command(args: string[]): Promise<Run> {
  const log: string[] = [];
  const err: string[] = [];
  const logSpy = jest.spyOn(console, "log").mockImplementation(((...a: unknown[]) => {
    log.push(a.map(String).join(" "));
  }) as never);
  const errSpy = jest.spyOn(console, "error").mockImplementation(((...a: unknown[]) => {
    err.push(a.map(String).join(" "));
  }) as never);
  const exitSpy = jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit:${code}`);
  }) as never);
  try {
    await sparqlQueryCommand().parseAsync(["node", "query", ...args, "--vault", vaultDir]);
    return { log, err, exitError: null };
  } catch (e) {
    return { log, err, exitError: (e as Error).message };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

const json = (r: Run): Record<string, any> => JSON.parse(r.log.join("\n")) as Record<string, any>;
const cacheFiles = (): string[] => {
  const dir = path.join(homeDir, ".exocortex", "cache", "query-results");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
const labelsOf = (r: Run): string[] =>
  (json(r).data.bindings as Array<Record<string, string>>).map((b) => String(b.l)).sort();

beforeAll(() => {
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "exo-cfbc7a44-vault-"));
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "exo-cfbc7a44-work-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "exo-cfbc7a44-home-"));
  jest.spyOn(os, "homedir").mockReturnValue(homeDir);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  for (const a of ASSETS) {
    fs.writeFileSync(
      path.join(vaultDir, `${a.u}.md`),
      noteText({ exo__Asset_uid: a.u, exo__Asset_label: a.label, exo__Instance_class: ["[[exo__Asset]]"] }),
    );
  }
  const s = uid();
  fs.writeFileSync(
    path.join(vaultDir, `${s}.md`),
    noteText({ exo__Asset_uid: s, exo__Asset_label: "Secret holder", exo__Instance_class: ["[[exo__Asset]]"], ems__Effort_status: SECRET }),
  );
});

afterAll(() => {
  jest.restoreAllMocks();
  for (const d of [vaultDir, workDir, homeDir]) fs.rmSync(d, { recursive: true, force: true });
});

describe("query --read-only / --max-rows (req cfbc7a44)", () => {
  it("O1 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 SELECT under --read-only returns the same rows as without it", async () => {
    const plain = await command([Q.labels, "--output", "json", "--no-cache"]);
    const ro = await command([Q.labels, "--read-only", "--output", "json"]);
    expect(plain.exitError).toBeNull();
    expect(ro.exitError).toBeNull();
    expect(labelsOf(ro)).toEqual(labelsOf(plain));
    expect(labelsOf(ro)).toHaveLength(6);
  });

  it("O2 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 ASK under --read-only is answered", async () => {
    const ro = await command([Q.ask, "--read-only", "--output", "json"]);
    expect(ro.exitError).toBeNull();
    expect(json(ro).data).toMatchObject({ kind: "ask", result: true });
    const plain = await command([Q.ask, "--output", "json", "--no-cache"]);
    expect(plain.exitError).toBeNull();
    expect(json(plain).data.result).toBe(json(ro).data.result);
    const no = await command([Q.askNo, "--read-only", "--output", "json"]);
    expect(no.exitError).toBeNull();
    expect(json(no).data.result).toBe(false);
    const text = await command([Q.ask, "--read-only"]);
    expect(text.exitError).toBeNull();
    expect(text.log[text.log.length - 1]).toBe("true");
  });

  it.each(REFUSED)("%s @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 %s is refused before execution", async (_axis, form, query) => {
    const r = await command([query, "--read-only"]);
    expect(r.exitError).toBe(`exit:${ExitCodes.INVALID_ARGUMENTS}`);
    const all = [...r.log, ...r.err].join("\n");
    expect(all).toContain(`--read-only refuses ${form}`);
    expect(all).not.toContain(SECRET);
    expect(all).not.toMatch(/Found \d+ result|Generated \d+ triple|Executing SPARQL UPDATE/);
  });

  it("O4 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 the argument is query text: a path to a query file is not read", async () => {
    const file = path.join(workDir, "q.rq");
    fs.writeFileSync(file, Q.secret);
    const plain = await command([file, "--output", "json", "--no-cache"]);
    expect(plain.exitError).toBeNull();
    expect(plain.log.join("\n")).toContain(SECRET);
    const ro = await command([file, "--read-only", "--output", "json"]);
    expect(ro.exitError).toBe(`exit:${ExitCodes.INVALID_ARGUMENTS}`);
    expect([...ro.log, ...ro.err].join("\n")).not.toContain(SECRET);
  });

  it("O5 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 the result cache is neither read nor written", async () => {
    const before = cacheFiles().length;
    const ro = await command([Q.secret, "--read-only", "--output", "json"]);
    expect(ro.exitError).toBeNull();
    expect(cacheFiles().length).toBe(before);
    // positive control: plain query writes an entry for the same text in the same home
    const plain = await command([Q.secret, "--output", "json"]);
    expect(plain.exitError).toBeNull();
    expect(cacheFiles().length).toBe(before + 1);
    // a warmed entry does not answer the read-only run
    const again = await command([Q.secret, "--read-only", "--output", "json"]);
    expect(again.exitError).toBeNull();
    expect(json(again).meta.queryResultCacheHit).toBe(false);
  });

  it("O6 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 --max-rows N cuts a larger answer to N rows and marks it limited", async () => {
    const r = await command([Q.labels, "--read-only", "--max-rows", "4", "--output", "json"]);
    expect(r.exitError).toBeNull();
    const data = json(r).data;
    expect(data.bindings).toHaveLength(4);
    expect(data.count).toBe(4);
    expect(data.limited).toBe(true);
  });

  it("O7 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 an answer within the budget is whole and not limited; without --max-rows there is no limited field", async () => {
    const exact = await command([Q.labels, "--read-only", "--max-rows", "6", "--output", "json"]);
    expect(exact.exitError).toBeNull();
    expect(json(exact).data.bindings).toHaveLength(6);
    expect(json(exact).data.limited).toBe(false);
    const plain = await command([Q.labels, "--read-only", "--output", "json"]);
    expect("limited" in json(plain).data).toBe(false);
  });

  it("O8 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 text mode prints the cut notice only when the answer was cut", async () => {
    const cut = await command([Q.labels, "--read-only", "--max-rows", "2"]);
    expect(cut.exitError).toBeNull();
    expect(cut.log.join("\n")).toContain("Output limited to 2 row(s) by --max-rows");
    const whole = await command([Q.labels, "--read-only", "--max-rows", "50"]);
    expect(whole.log.join("\n")).not.toContain("Output limited");
  });

  it.each([
    ["O9a", ["--max-rows", "5"], "--max-rows requires --read-only"],
    ["O9b", ["--read-only", "--batch", "x.json"], "--read-only cannot be combined with --batch"],
    ["O9c", ["--read-only", "--prune-report"], "--read-only cannot be combined with --prune-report"],
    ["O9d", ["--read-only", "--prune-oracle"], "--read-only cannot be combined with --prune-oracle"],
    ["O9e", ["--read-only", "--dry-run"], "--read-only cannot be combined with --dry-run"],
    ["O9f", ["--read-only", "--max-rows", "0"], "--max-rows must be a positive integer"],
    ["O9g", ["--read-only", "--max-rows", "-1"], "--max-rows must be a positive integer"],
  ])("%s @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 refused before loading: %j", async (_axis, flags, message) => {
    const args = (flags as string[]).includes("--batch") ? (flags as string[]) : [Q.labels, ...(flags as string[])];
    const r = await command(args);
    expect(r.exitError).toBe(`exit:${ExitCodes.INVALID_ARGUMENTS}`);
    const all = [...r.log, ...r.err].join("\n");
    expect(all).toContain(message as string);
    expect(all).not.toContain("Loading vault");
  });

  it("O10 @req:cfbc7a44-3935-4054-8e9b-ef46f062c2b6 the query's own ORDER BY and LIMIT apply before the row budget", async () => {
    const r = await command([Q.ordered2, "--read-only", "--max-rows", "1", "--output", "json"]);
    expect(r.exitError).toBeNull();
    const data = json(r).data;
    expect(data.bindings.map((b: Record<string, string>) => String(b.l))).toEqual(['"Secret holder"']);
    expect(data.limited).toBe(true);
  });
});
