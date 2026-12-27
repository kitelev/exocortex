import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import os from "os";
import { sparqlQueryCommand } from "../../src/commands/sparql-query.js";

const UID = "a1b2c3d4-1000-4000-8000-000000000001";
const OTHER = "a1b2c3d4-2000-4000-8000-000000000002";
const PREFIX = "a1b2c3d4-1";
const AMBIGUOUS = "A1B2C3D4";
const NOTICE = "Short UID";

function query(value: string, predicate = "exo:Asset_uid"): string {
  return `SELECT ?s WHERE { VALUES ?u { ${value} } ?s ${predicate} ?u }`;
}

function writeAsset(dir: string, filename: string, uid: string, label: string): void {
  fs.writeFileSync(path.join(dir, filename), [
    "---",
    `exo__Asset_uid: "${uid}"`,
    `exo__Asset_label: "${label}"`,
    'exo__Instance_class: ["[[exo__Asset]]"]',
    "---",
    "",
  ].join("\n"));
}

describe("query short UID diagnostics (issue #4712)", () => {
  let vault: string;
  let work: string;
  let home: string;
  let stdout: string[];
  let stderr: string[];
  let exit: jest.SpiedFunction<typeof process.exit>;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "exo-4712-vault-"));
    work = fs.mkdtempSync(path.join(os.tmpdir(), "exo-4712-work-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "exo-4712-home-"));
    // The second asset has a title filename, not the UID: detect graph identity.
    writeAsset(vault, `${UID}.md`, UID, "alpha");
    writeAsset(vault, "title note.md", OTHER, PREFIX);
    writeAsset(vault, "numeric prefix.md", "12345678-1000-4000-8000-000000000003", "numeric");
    jest.spyOn(os, "homedir").mockReturnValue(home);
    stdout = [];
    stderr = [];
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    jest.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    jest.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      stdout.push(String(chunk));
      const cb = rest.find((arg) => typeof arg === "function") as ((err?: Error | null) => void) | undefined;
      cb?.(null);
      return true;
    }) as never);
    jest.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as never);
    exit = jest.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`Unexpected exit: ${code}`); }) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = savedExitCode;
    for (const dir of [vault, work, home]) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function run(...args: string[]): Promise<void> {
    stdout.length = 0;
    stderr.length = 0;
    await sparqlQueryCommand().parseAsync(["node", "query", ...args, "--vault", vault]);
    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  }

  function notices(): string[] {
    return stderr.join("\n").split("\n").filter((line) => line.includes(NOTICE));
  }

  function answer() {
    return JSON.parse(stdout.join("\n"));
  }

  function batch(name: string, sparql: string): string {
    const file = path.join(work, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify([{ name, sparql }]));
    return file;
  }

  it("U1 @req:fbd18308-26d5-4d3b-978b-592e17ce2fb8 warns on stderr for an existing proper prefix, without changing the JSON answer", async () => {
    await run(query(JSON.stringify(PREFIX)), "--output", "json", "--no-cache");
    expect(answer()).toMatchObject({ success: true, data: { count: 0, bindings: [] } });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("exact");
    expect(notices()[0]).toContain("resolve");
    expect(notices()[0]).not.toContain(PREFIX);
    expect(notices()[0]).not.toContain(UID);
    expect(stdout.join("\n")).not.toContain(NOTICE);
  });

  it("U2 warns for an ambiguous case-insensitive prefix without choosing either asset", async () => {
    await run(query(JSON.stringify(AMBIGUOUS)), "--no-cache");
    expect(stdout.join("\n")).toContain("No results found.");
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).not.toContain(AMBIGUOUS);
  });

  it.each([
    ["full UID", query(JSON.stringify(UID)), 1],
    ["nonexistent prefix", query('"deadbeef"'), 0],
    ["fewer than four characters", query('"a1b"'), 0],
    ["non-string numeric value", query("1234"), 0],
    ["non-UID predicate", query(JSON.stringify(PREFIX), "exo:Asset_label"), 1],
    ["non-UID VALUES column", `SELECT ?s WHERE { VALUES (?u ?l) { ("${UID}" "${PREFIX}") } ?s exo:Asset_uid ?u . ?s exo:Asset_label ?l }`, 0],
    ["other scope", `SELECT ?s WHERE { VALUES ?u { "${PREFIX}" } { SELECT ?s WHERE { ?s exo:Asset_uid ?u } } }`, 3],
  ])("U3 %s does not produce a short UID diagnostic", async (_name, sparql, count) => {
    await run(sparql, "--output", "json", "--no-cache");
    expect(answer()).toMatchObject({ success: true, data: { count } });
    expect(notices()).toEqual([]);
  });

  it("U4 multiple columns, explicit xsd:string, UNDEF and duplicate prefixes preserve actual rows", async () => {
    const sparql = `SELECT ?s WHERE { VALUES (?u ?x) { ("${UID}" UNDEF) ("${PREFIX}"^^<http://www.w3.org/2001/XMLSchema#string> "other") ("${PREFIX}" "again") } ?s exo:Asset_uid ?u }`;
    await run(sparql, "--output", "json", "--no-cache");
    expect(answer()).toMatchObject({ success: true, data: { count: 1 } });
    expect(notices()).toHaveLength(1);
  });

  it("U5 inline VALUES in a nested plain group are diagnosed", async () => {
    const sparql = `SELECT ?s WHERE { { VALUES ?u { "${PREFIX}" } ?s exo:Asset_uid ?u } }`;
    await run(sparql, "--output", "json", "--no-cache");
    expect(answer()).toMatchObject({ success: true, data: { count: 0 } });
    expect(notices()).toHaveLength(1);
  });

  it("U6 a single query cache hit replays the same diagnostic; read-only also diagnoses", async () => {
    const sparql = query(JSON.stringify(PREFIX));
    await run(sparql, "--output", "json");
    expect(answer().meta.queryResultCacheHit).toBe(false);
    const fresh = notices();
    expect(fresh).toHaveLength(1);
    await run(sparql, "--output", "json");
    expect(answer().meta.queryResultCacheHit).toBe(true);
    expect(notices()).toEqual(fresh);
    await run(sparql, "--output", "json", "--read-only");
    expect(answer().meta.queryResultCacheHit).toBe(false);
    expect(notices()).toEqual(fresh);
  });

  it("U7 a batch diagnostic uses only the current entry name, including cache hits and single-query replay", async () => {
    const sparql = query(JSON.stringify(PREFIX));
    const first = batch("first", sparql);
    await run("--batch", first);
    let records = stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    expect(records).toEqual([expect.objectContaining({ type: "result", name: "first", ok: true, count: 0, queryResultCacheHit: false }), expect.objectContaining({ type: "summary" })]);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain('"first"');
    expect(notices()[0]).not.toContain(PREFIX);
    await run("--batch", batch("second", sparql));
    records = stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    expect(records[0]).toMatchObject({ name: "second", count: 0, queryResultCacheHit: true });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain('"second"');
    expect(notices()[0]).not.toContain('"first"');
    await run(sparql, "--output", "json");
    expect(answer().meta.queryResultCacheHit).toBe(true);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).not.toContain('"first"');
    expect(notices()[0]).not.toContain('"second"');
  });
});
