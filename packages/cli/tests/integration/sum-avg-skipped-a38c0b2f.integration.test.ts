/**
 * req a38c0b2f (founder decision 26.12.2026) — SUM / AVG skip a value that is not a number and
 * the CLI names how many: ONE line on stderr per SELECT, stdout unchanged, in `query`,
 * `query --batch`, `run-query <uid>` and `run-query --batch`; a result-cache hit repeats it.
 *
 * Every axis drives the REAL command in-process against a real temp vault, stdout and stderr
 * captured SEPARATELY (§A160). «stdout unchanged» is measured against the same command whose
 * executor reports nothing skipped (the record spied empty): the answer document must be the
 * same, timings aside.
 *
 * Axes (FIRST token of each title — the mutant driver keys on it):
 *   Q1  `query`: one notice line on stderr, after the answer; the answer is 12.
 *   Q2  `query --output json` and `--format json|csv|table`: stdout is the document of a run
 *       that skipped nothing.
 *   Q3  nothing skipped: no notice.
 *   Q4  a result-cache hit repeats the notice.
 *   Q5  a cache entry with no stored notice (an older CLI, a clean answer) prints nothing on
 *       stderr, and a malformed stored value prints nothing either (nor fails the hit).
 *   Q6  the cache entry stores the notice outside `result`.
 *   B1  `query --batch`: one notice for the entry that skipped, on stderr; NDJSON unchanged.
 *   B4  … and it is led by the entry name.
 *   B2  `query --batch` cache hit repeats the notice.
 *   B3  the cache stores the notice without the entry name: a `query` hit after a batch
 *       prints it unnamed.
 *   B5  a batch hit names the notice by its own entry, not by the one that stored it.
 *   R1  `run-query <uid>`: the notice on stderr; stdout unchanged.
 *   R2  `run-query --batch`: the notice led by the entry name; NDJSON unchanged.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import os from "os";

const { sparqlQueryCommand } = await import("../../src/commands/sparql-query.js");
const { runQueryCommand } = await import("../../src/commands/run-query.js");
const { QueryResultCache } = await import("../../src/cache/QueryResultCache.js");
const core = await import("@kitelev/exocortex-core");

const REQ = "@req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682";
const NQ = "a38c0b2f-0000-4000-8000-0000000000a1";
const Q_SUM = "PREFIX test: <https://exocortex.my/ontology/test#>\nSELECT (SUM(?v) AS ?s) (AVG(?v) AS ?a) WHERE { ?x test:Item_v ?v }";
const Q_CLEAN = "PREFIX test: <https://exocortex.my/ontology/test#>\nSELECT (SUM(?v) AS ?s) WHERE { ?x test:Item_v ?v FILTER(isNumeric(?v)) }";
const NOTICE =
  "⚠️ SUM/AVG skipped values that are not numbers or failed to evaluate; the answers are computed over the remaining values: SUM(?v) AS ?s — 1, AVG(?v) AS ?a — 1";

class ExitSignal extends Error {
  constructor(public readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

function item(uid: string, v: string): string {
  return ["---", `exo__Asset_uid: ${uid}`, `exo__Asset_label: "Item ${uid.slice(-2)}"`, "exo__Instance_class:", '  - "[[exo__Asset]]"', `test__Item_v: ${v}`, "---", "", ""].join("\n");
}

describe("SUM / AVG skipped values are named on stderr (req a38c0b2f)", () => {
  jest.setTimeout(60_000);
  let vaultDir: string;
  let workDir: string;
  let homeDir: string;
  let stdout: string[];
  let stderr: string[];
  let consoleOut: string[];
  let consoleErr: string[];
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "exo-a38c0b2f-vault-"));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "exo-a38c0b2f-work-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "exo-a38c0b2f-home-"));
    const w = (name: string, body: string) => fs.writeFileSync(path.join(vaultDir, name), body);
    w("i1.md", item("a38c0b2f-1111-4111-8111-000000000001", "5"));
    w("i2.md", item("a38c0b2f-1111-4111-8111-000000000002", '"12кг"'));
    w("i3.md", item("a38c0b2f-1111-4111-8111-000000000003", '"7"'));
    w(
      "nq.md",
      ["---", `exo__Asset_uid: ${NQ}`, 'exo__Asset_label: "Sum of v"', "exo__Instance_class:", '  - "[[query__NamedQuery]]"', "---", "# Sum of v", "", "```sparql", Q_SUM, "```", ""].join("\n"),
    );
    jest.spyOn(os, "homedir").mockReturnValue(homeDir);
    stdout = [];
    stderr = [];
    consoleOut = [];
    consoleErr = [];
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    jest.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      stdout.push(String(chunk));
      const cb = rest.find((r) => typeof r === "function") as ((e?: Error | null) => void) | undefined;
      if (cb) cb(null);
      return true;
    }) as never);
    jest.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as never);
    jest.spyOn(console, "log").mockImplementation((...a: unknown[]) => void consoleOut.push(a.map(String).join(" ")));
    jest.spyOn(console, "error").mockImplementation((...a: unknown[]) => void consoleErr.push(a.map(String).join(" ")));
    jest.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void consoleErr.push(a.map(String).join(" ")));
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code);
    }) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = savedExitCode;
    for (const d of [vaultDir, workDir, homeDir]) fs.rmSync(d, { recursive: true, force: true });
  });

  const reset = () => {
    stdout.length = 0;
    stderr.length = 0;
    consoleOut.length = 0;
    consoleErr.length = 0;
  };
  const errText = () => [...consoleErr, ...stderr].join("\n");
  const notices = () => errText().split("\n").filter((l) => l.includes("SUM/AVG skipped"));
  /** stdout as a document, timings removed: every «N ms» / «Nms» and every *Ms field. */
  const normalized = (lines: string[]) =>
    lines
      .join("\n")
      .replace(/"[A-Za-z]*(?:durationMs|DurationMs)":\s*\d+/g, '"ms":0')
      .replace(/\d+ ?ms\b/g, "Nms")
      .replace(/in \d+ms/g, "in Nms");

  async function query(args: string[]): Promise<void> {
    try {
      await sparqlQueryCommand().parseAsync(["node", "query", ...args, "--vault", vaultDir]);
    } catch (e) {
      if (!(e instanceof ExitSignal)) throw e;
    }
  }
  async function runQuery(args: string[]): Promise<void> {
    try {
      await runQueryCommand().parseAsync(["node", "run-query", ...args, "--vault", vaultDir]);
    } catch (e) {
      if (!(e instanceof ExitSignal)) throw e;
    }
  }
  /** Run `fn` twice — as is, and with the executor reporting nothing skipped — and give both stdouts. */
  async function withAndWithout(fn: () => Promise<void>): Promise<{ real: string; silent: string; realErr: string[] }> {
    reset();
    await fn();
    const real = normalized([...consoleOut, ...stdout]);
    const realErr = notices();
    reset();
    const spy = jest.spyOn(core.ExoQLQueryExecutor.prototype, "aggregateSkips").mockReturnValue([]);
    await fn();
    spy.mockRestore();
    const silent = normalized([...consoleOut, ...stdout]);
    expect(notices()).toEqual([]);
    return { real, silent, realErr };
  }
  function batchFile(entries: unknown): string {
    const p = path.join(workDir, `batch-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(p, JSON.stringify(entries));
    return p;
  }

  it(`Q1 ${REQ} query: one notice on stderr; the answer is 12`, async () => {
    await query([Q_SUM, "--no-cache", "--format", "json"]);
    expect(notices()).toEqual([NOTICE]);
    const doc = JSON.parse(consoleOut.find((l) => l.startsWith("[")) as string) as Array<Record<string, string>>;
    expect(doc[0].s).toContain("12");
    expect(consoleOut.join("\n")).not.toContain("SUM/AVG skipped");
  });

  it(`Q2 ${REQ} query: stdout is the document of a run that skipped nothing, in every output mode`, async () => {
    for (const args of [["--output", "json"], ["--format", "json"], ["--format", "csv"], ["--format", "table"]]) {
      const r = await withAndWithout(() => query([Q_SUM, "--no-cache", ...args]));
      expect(r.realErr).toEqual([NOTICE]);
      expect(r.real).toBe(r.silent);
    }
  });

  it(`Q3 ${REQ} nothing skipped: no notice`, async () => {
    await query([Q_CLEAN, "--no-cache"]);
    expect(consoleOut.join("\n")).toContain("Found 1 result");
    expect(notices()).toEqual([]);
  });

  it(`Q4 ${REQ} a result-cache hit repeats the notice`, async () => {
    await query([Q_SUM]);
    expect(notices()).toEqual([NOTICE]);
    reset();
    await query([Q_SUM]);
    expect(consoleOut.join("\n")).toContain("(cached)");
    expect(notices()).toEqual([NOTICE]);
  });

  it(`Q6 ${REQ} the cache entry stores the notice outside result`, async () => {
    await query([Q_SUM]);
    const dir = path.join(homeDir, ".exocortex", "cache", "query-results");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const entry = JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf-8")) as Record<string, unknown>;
    expect(entry.notices).toEqual([NOTICE]);
    expect(JSON.stringify(entry.result)).not.toContain("SUM/AVG skipped");
  });

  it(`Q5 ${REQ} a cache entry without a stored notice, or a malformed one, prints none`, async () => {
    const cache = new QueryResultCache();
    await cache.set(Q_SUM, { type: "select", count: 1, bindings: [{ s: "12" }] }, 300);
    await query([Q_SUM, "--cache-ttl", "300"]);
    expect(consoleOut.join("\n")).toContain("(cached)");
    expect(errText()).toBe("");
    const dir = path.join(homeDir, ".exocortex", "cache", "query-results");
    const file = path.join(dir, fs.readdirSync(dir).filter((f) => f.endsWith(".json"))[0]);
    for (const bad of [42, "⚠️ SUM/AVG skipped 9", [7, null, ""]]) {
      const entry = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
      fs.writeFileSync(file, JSON.stringify({ ...entry, notices: bad }));
      reset();
      await query([Q_SUM, "--cache-ttl", "300"]);
      expect(consoleOut.join("\n")).toContain("(cached)");
      // Nothing at all on stderr: a malformed value is neither printed nor allowed to fail the hit.
      expect(errText()).toBe("");
    }
  });

  const BODY = NOTICE.slice("⚠️ ".length);

  it(`B1 ${REQ} query --batch: one notice for the entry that skipped, on stderr; NDJSON unchanged`, async () => {
    const f = batchFile([{ name: "costs", sparql: Q_SUM }, { name: "clean", sparql: Q_CLEAN }]);
    const r = await withAndWithout(() => query(["--batch", f, "--no-cache"]));
    expect(r.realErr).toHaveLength(1);
    expect(r.realErr[0].endsWith(BODY)).toBe(true);
    expect(r.real).toBe(r.silent);
    expect(r.real).not.toContain("skipped");
  });

  it(`B4 ${REQ} query --batch: the notice is led by the entry name`, async () => {
    await query(["--batch", batchFile([{ name: "costs", sparql: Q_SUM }]), "--no-cache"]);
    expect(notices()).toEqual([`⚠️ "costs": ${BODY}`]);
  });

  it(`B2 ${REQ} query --batch: a cache hit repeats the notice`, async () => {
    const f = batchFile([{ name: "costs", sparql: Q_SUM }]);
    await query(["--batch", f]);
    reset();
    await query(["--batch", f]);
    expect(stdout.join("")).toContain('"queryResultCacheHit":true');
    expect(notices()).toHaveLength(1);
    expect(notices()[0].endsWith(BODY)).toBe(true);
  });

  it(`B3 ${REQ} the cache stores the notice without the entry name: a query hit after a batch prints it unnamed`, async () => {
    await query(["--batch", batchFile([{ name: "costs", sparql: Q_SUM }])]);
    reset();
    await query([Q_SUM]);
    expect(consoleOut.join("\n")).toContain("(cached)");
    expect(notices()).toEqual([NOTICE]);
  });

  it(`B5 ${REQ} a batch hit names the notice by its OWN entry, not by the entry that stored it`, async () => {
    await query(["--batch", batchFile([{ name: "costs", sparql: Q_SUM }])]);
    reset();
    await query(["--batch", batchFile([{ name: "spend", sparql: Q_SUM }])]);
    expect(stdout.join("")).toContain('"queryResultCacheHit":true');
    expect(notices()).toEqual([`⚠️ "spend": ${BODY}`]);
  });

  it(`R1 ${REQ} run-query: the notice on stderr; stdout unchanged`, async () => {
    for (const args of [[], ["--format", "json"]]) {
      const r = await withAndWithout(() => runQuery([NQ, ...args]));
      expect(r.realErr).toEqual([NOTICE]);
      expect(r.real).toBe(r.silent);
    }
  });

  it(`R2 ${REQ} run-query --batch: the notice led by the entry name; NDJSON unchanged`, async () => {
    const f = batchFile([{ name: "costs", uid: NQ }]);
    const r = await withAndWithout(() => runQuery(["--batch", f]));
    expect(r.realErr).toEqual([NOTICE.replace("⚠️ ", '⚠️ "costs": ')]);
    expect(r.real).toBe(r.silent);
  });
});
