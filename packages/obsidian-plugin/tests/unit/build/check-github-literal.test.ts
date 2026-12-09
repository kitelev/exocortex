import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { spawnSync } from "child_process";

/**
 * Static ratchet of the literal `github.com` in packages/*\/src — req
 * 7bc5b61e-8215-4eec-acae-49d6577b18a6, RFC abf58840 §Ч4 «Статический ратчет»,
 * AC1 («статический ратчет зелёный»).
 *
 * These axes drive the REAL guard (`scripts/check-github-literal.mjs`) against
 * fixture trees through `GITHUB_LITERAL_ROOT`, plus once against the repository
 * itself (R8: the committed baseline is current — the CI step is green).
 * Mutants: check-github-literal.spec.json.
 */
const REQ = "@req:7bc5b61e-8215-4eec-acae-49d6577b18a6";

describe("check-github-literal.mjs — the github.com ratchet (req 7bc5b61e)", () => {
  const repoRoot = path.resolve(__dirname, "../../../../..");
  const scriptPath = path.join(repoRoot, "scripts/check-github-literal.mjs");
  let root: string;

  const write = (rel: string, body: string): void => {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  };
  const baseline = (files: Record<string, number>): void =>
    write("scripts/github-literal.baseline.json", JSON.stringify({ _doc: "fixture", files }));
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, GITHUB_LITERAL_ROOT: root },
      encoding: "utf8",
    });
    return { rc: r.status, out: `${r.stdout}${r.stderr}` };
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "gh-literal-"));
    write("packages/core/src/clean.ts", 'export const a = "gitlab.example.org";\n');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it(`R1 ${REQ} a new file with a github.com string literal is red and names the file and the count`, () => {
    baseline({});
    write("packages/cli/src/new.ts", 'export const u = "https://github.com/o/r";\nexport const v = "https://api.github.com";\n');
    const r = run();
    expect(r.rc).toBe(1);
    expect(r.out).toContain("packages/cli/src/new.ts → 2 (baseline 0)");
  });

  it(`R2 ${REQ} github.com in a comment (line or block) is not counted`, () => {
    baseline({});
    write("packages/cli/src/doc.ts", "// talks to github.com\n/* see https://github.com/o/r */\nexport const x = 1;\n");
    const r = run();
    expect(r.out).toContain("literal github.com in 0 file(s)");
    expect(r.rc).toBe(0);
  });

  it(`R3 ${REQ} template parts, regular expressions (github\\.com) and JSX text are counted`, () => {
    baseline({});
    write("packages/core/src/t.ts", "const h = 'x';\nexport const t = `https://${h}.github.com/${h}`;\nexport const re = /^https:\\/\\/github\\.com\\//;\nexport const s = new RegExp(\"github\\\\.com\");\n");
    write("packages/obsidian-plugin/src/v.tsx", "export const V = () => <p>see github.com</p>;\n");
    const r = run("--report");
    expect(r.rc).toBe(1);
    expect(r.out).toContain("packages/core/src/t.ts → 3");
    expect(r.out).toContain("packages/obsidian-plugin/src/v.tsx → 1");
  });

  it(`R4 ${REQ} more literals in a listed file than its baseline is red`, () => {
    write("packages/core/src/p.ts", 'export const a = "github.com";\nexport const b = "github.com";\n');
    baseline({ "packages/core/src/p.ts": 1 });
    const r = run();
    expect(r.rc).toBe(1);
    expect(r.out).toContain("packages/core/src/p.ts → 2 (baseline 1)");
  });

  it(`R5 ${REQ} fewer literals than the baseline is red with the --update hint; after --update the ratchet is green`, () => {
    write("packages/core/src/p.ts", 'export const a = "github.com";\n');
    baseline({ "packages/core/src/p.ts": 2, "packages/core/src/gone.ts": 1 });
    const r = run();
    expect(r.rc).toBe(1);
    expect(r.out).toContain("packages/core/src/p.ts → 1 (baseline 2)");
    expect(r.out).toContain("packages/core/src/gone.ts → 0 (baseline 1)");
    expect(r.out).toContain("node scripts/check-github-literal.mjs --update");
    expect(run("--update").rc).toBe(0);
    expect(JSON.parse(readFileSync(path.join(root, "scripts/github-literal.baseline.json"), "utf8")).files).toEqual({
      "packages/core/src/p.ts": 1,
    });
    expect(run().rc).toBe(0);
  });

  it(`R6 ${REQ} no source file at all is broken (exit 2), not clean`, () => {
    rmSync(path.join(root, "packages"), { recursive: true, force: true });
    baseline({});
    const r = run();
    expect(r.rc).toBe(2);
    expect(r.out).toContain("nothing judged");
  });

  it(`R7 ${REQ} a missing baseline is broken (exit 2); .d.ts and node_modules are not scanned`, () => {
    write("packages/core/src/types.d.ts", 'declare const u: "https://github.com";\n');
    write("packages/core/src/node_modules/dep/index.ts", 'export const u = "https://github.com";\n');
    expect(run().rc).toBe(2);
    baseline({});
    expect(run().rc).toBe(0);
  });

  it(`R8 ${REQ} the repository itself is green against its committed baseline`, () => {
    const env = { ...process.env };
    delete env.GITHUB_LITERAL_ROOT;
    const r = spawnSync(process.execPath, [scriptPath], { encoding: "utf8", env });
    expect([r.status, `${r.stdout}${r.stderr}`]).toEqual([0, expect.stringContaining("✅ check-github-literal")]);
  });
  it(`R9 ${REQ} a template literal without substitutions is counted`, () => {
    baseline({});
    write("packages/core/src/n.ts", "export const u = `https://github.com/o/r`;\n");
    expect(run("--report").out).toContain("packages/core/src/n.ts → 1");
  });

  it(`R10 ${REQ} the head of a template literal is counted`, () => {
    baseline({});
    write("packages/core/src/h.ts", "const r = 'x';\nexport const u = `https://github.com/${r}`;\n");
    expect(run("--report").out).toContain("packages/core/src/h.ts → 1");
  });

  it(`R11 ${REQ} the tail of a template literal is counted`, () => {
    baseline({});
    write("packages/core/src/t2.ts", "const r = 'x';\nexport const u = `${r}.github.com`;\n");
    expect(run("--report").out).toContain("packages/core/src/t2.ts → 1");
  });

  it(`R12 ${REQ} an escaped spelling of the literal counts by the value it stands for — once, not twice`, () => {
    baseline({});
    write("packages/core/src/e.ts", 'export const a = "github\\x2ecom";\nexport const b = "github\\u002ecom";\nexport const c = "github\\\\.com";\n');
    expect(run("--report").out).toContain("packages/core/src/e.ts → 3");
  });

  it(`R13 ${REQ} a baseline without a "files" object is broken (exit 2), not read as empty`, () => {
    for (const doc of ['{"_doc":"x"}', '{"files":[]}', '{"files":3}', "[]"]) {
      write("scripts/github-literal.baseline.json", doc);
      expect([doc, run().rc]).toEqual([doc, 2]);
    }
  });
});
