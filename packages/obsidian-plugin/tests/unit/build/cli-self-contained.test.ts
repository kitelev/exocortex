import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";

/**
 * The published CLI is self-contained — revert-verify binding for
 * `scripts/assert-cli-self-contained.mjs` and `scripts/lib/cli-bundled-packages.mjs`
 * (RFC f4218cfc, req 4eaceacd-c639-47d5-b11d-d90dfb5e43a7).
 *
 * `packages/cli` declares no runtime dependencies: esbuild bundles everything it loads into
 * `dist/index.js`. The CLI's own `build` script runs the assertion, so a bundle that stops being
 * self-contained fails `npm run build` (root and `prepublishOnly`) before it can be published.
 *
 * The axes drive the REAL script as a process against a throw-away CLI directory (`--cli-dir`):
 * a manifest, a bundle and a bundled list written by the test. Nothing of the script is stood in
 * for — the scan, the sandbox copy, the isolation canary and the `--version` run are the ones the
 * build uses. Each axis builds the one defect it names and nothing else, so a red axis points at
 * exactly one guard.
 */
const repoRoot = path.resolve(__dirname, "../../../../..");
const assertScript = path.join(repoRoot, "scripts/assert-cli-self-contained.mjs");
const libModule = path.join(repoRoot, "scripts/lib/cli-bundled-packages.mjs");

type Fixture = {
  manifest?: Record<string, unknown>;
  bundle?: string;
  bundled?: unknown;
};

const GOOD_BUNDLE = [
  "// fixture CLI bundle",
  'const fs = require("fs");',
  'const path = require("node:path");',
  'async function lazy() { return await import("node:fs/promises"); }',
  'if (process.argv.includes("--version")) { console.log("9.9.9"); process.exit(0); }',
  "",
].join("\n");

const GOOD_LIST = {
  cli: { name: "@kitelev/exocortex-cli", version: "9.9.9" },
  packages: [
    { name: "commander", version: "15.1.0", lockPath: "packages/cli/node_modules/commander", engines: ">=22.12.0" },
    { name: "ora", version: "9.4.1", lockPath: "node_modules/ora", engines: ">=20" },
  ],
};

function makeCli(fx: Fixture = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cli-sc-fx-"));
  mkdirSync(path.join(dir, "dist"));
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      fx.manifest ?? { name: "@kitelev/exocortex-cli", version: "9.9.9", engines: { node: ">=22.12.0" } },
      null,
      2,
    ),
  );
  if (fx.bundle !== undefined || !("bundle" in fx)) {
    writeFileSync(path.join(dir, "dist/index.js"), fx.bundle ?? GOOD_BUNDLE);
  }
  if (fx.bundled !== null) {
    writeFileSync(path.join(dir, "dist/bundled-packages.json"), JSON.stringify(fx.bundled ?? GOOD_LIST));
  }
  return dir;
}

function runAssert(dir: string, env: Record<string, string> = {}): { rc: number; out: string } {
  const r = spawnSync(process.execPath, [assertScript, "--cli-dir", dir], {
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
  rmSync(dir, { recursive: true, force: true });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Evaluate an expression against the lib module in a child ESM process; returns parsed JSON. */
function lib(expr: string): unknown {
  const code = `import * as m from ${JSON.stringify(libModule)};\n` +
    `let r; try { r = { ok: await (async () => (${expr}))() }; } catch (e) { r = { threw: String(e.message) }; }\n` +
    `console.log(JSON.stringify(r));`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30_000 });
  if (res.status !== 0) throw new Error(`lib probe failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim().split("\n").pop() as string);
}

describe("assert-cli-self-contained.mjs — the published CLI runs without node_modules (RFC f4218cfc)", () => {
  it("S1 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundle loading only literal Node built-ins, starting from an isolated copy, with bundled engines within the CLI's, passes", () => {
    const { rc, out } = runAssert(makeCli());
    expect(out).toContain("3 module load(s), all Node built-ins");
    expect(out).toContain("--version 9.9.9 runs without node_modules");
    expect(out).toContain("2 bundled package(s) within engines.node >=22.12.0");
    expect(rc).toBe(0);
  });

  it("S2 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a require of a non-built-in fails the build and names the module", () => {
    const bundle = GOOD_BUNDLE.replace('const fs = require("fs");', 'const fs = require("fs"); const c = require("commander");');
    const { rc, out } = runAssert(makeCli({ bundle }));
    expect(out).toContain('require("commander")');
    expect(rc).toBe(1);
  });

  it("S3 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 esbuild's __require shim of a non-built-in is caught too", () => {
    const bundle = `var __require = require;\n${GOOD_BUNDLE.replace('const fs = require("fs");', 'const fs = require("fs"); if (process.env.NEVER) __require("ora");')}`;
    const { rc, out } = runAssert(makeCli({ bundle }));
    expect(out).toContain('__require("ora")');
    expect(rc).toBe(1);
  });

  it("S4 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a dynamic import() of a non-built-in is caught", () => {
    const bundle = GOOD_BUNDLE.replace('import("node:fs/promises")', 'import("glob")');
    const { rc, out } = runAssert(makeCli({ bundle }));
    expect(out).toContain('import("glob")');
    expect(rc).toBe(1);
  });

  it("S5 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a non-literal require argument is caught — the scan cannot tell what it loads", () => {
    const bundle = GOOD_BUNDLE.replace('const fs = require("fs");', 'const id = "fs"; const fs = require(id);');
    const { rc, out } = runAssert(makeCli({ bundle }));
    expect(out).toContain("require(<non-literal: id");
    expect(rc).toBe(1);
  });

  it("S6 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundle that cannot start without node_modules fails, though every load is a built-in", () => {
    const bundle = GOOD_BUNDLE.replace(
      'if (process.argv.includes("--version"))',
      'throw new Error("needs a sibling file"); if (process.argv.includes("--version"))',
    );
    const { rc, out } = runAssert(makeCli({ bundle }));
    expect(out).toContain("does not start without node_modules");
    expect(out).not.toContain("not a Node built-in");
    expect(rc).toBe(1);
  });

  it("S7 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundle that starts but prints another version fails", () => {
    const bundle = GOOD_BUNDLE.replace('console.log("9.9.9")', 'console.log("1.0.0")');
    const { rc, out } = runAssert(makeCli({ bundle }));
    expect(out).toContain('printed "1.0.0", not 9.9.9');
    expect(rc).toBe(1);
  });

  it("S8 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundled package needing a newer Node than the CLI promises fails and is named", () => {
    const { rc, out } = runAssert(
      makeCli({ manifest: { name: "@kitelev/exocortex-cli", version: "9.9.9", engines: { node: ">=20.0.0" } } }),
    );
    expect(out).toContain("bundled package commander@15.1.0");
    expect(out).toContain("requires engines.node >=22.12.0");
    expect(out).not.toContain("ora@");
    expect(rc).toBe(1);
  });

  it("S9 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a runtime dependency declared in the manifest fails — the install must fetch the CLI alone", () => {
    const { rc, out } = runAssert(
      makeCli({
        manifest: {
          name: "@kitelev/exocortex-cli",
          version: "9.9.9",
          engines: { node: ">=22.12.0" },
          dependencies: { minimatch: "^11.0.10" },
        },
      }),
    );
    expect(out).toContain("dependencies is not empty (minimatch)");
    expect(rc).toBe(1);
  });

  it("S10 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a missing or empty bundled list is NOT JUDGED (rc=2), never a pass", () => {
    const missing = runAssert(makeCli({ bundled: null }));
    expect(missing.out).toContain("NOT JUDGED");
    expect(missing.rc).toBe(2);
    const empty = runAssert(makeCli({ bundled: { packages: [] } }));
    expect(empty.out).toContain("lists no packages");
    expect(empty.rc).toBe(2);
  });

  it("S11 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundle with no module load at all is NOT JUDGED — the scan read the wrong file", () => {
    const { rc, out } = runAssert(makeCli({ bundle: 'console.log("9.9.9");\n' }));
    expect(out).toContain("no require/import call found");
    expect(rc).toBe(2);
  });
});

describe("assert-cli-self-contained.mjs — the isolation it relies on is proven, not assumed (RFC f4218cfc)", () => {
  it("S12 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a node_modules above the sandbox makes the run NOT JUDGED instead of a borrowed pass", () => {
    const outer = mkdtempSync(path.join(tmpdir(), "cli-sc-outer-"));
    mkdirSync(path.join(outer, "node_modules"));
    mkdirSync(path.join(outer, "tmp"));
    const { rc, out } = runAssert(makeCli(), { TMPDIR: path.join(outer, "tmp") });
    rmSync(outer, { recursive: true, force: true });
    expect(out).toContain("cannot isolate");
    expect(rc).toBe(2);
  });

  it("S13 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a module reachable through Node's global folders ($HOME/.node_modules) trips the isolation canary", () => {
    const home = mkdtempSync(path.join(tmpdir(), "cli-sc-home-"));
    mkdirSync(path.join(home, ".node_modules/commander"), { recursive: true });
    writeFileSync(path.join(home, ".node_modules/commander/index.js"), "module.exports = {};\n");
    const { rc, out } = runAssert(makeCli(), { HOME: home });
    rmSync(home, { recursive: true, force: true });
    expect(out).toContain("the sandbox is not isolated");
    expect(rc).toBe(2);
  });
});

describe("assert-cli-self-contained.mjs — inherited module paths are cleared before the sandbox run (RFC f4218cfc)", () => {
  it("S14 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a NODE_PATH that would resolve a bundled module is dropped, so the canary stays red and the run is judged", () => {
    const extra = mkdtempSync(path.join(tmpdir(), "cli-sc-nodepath-"));
    mkdirSync(path.join(extra, "commander"));
    writeFileSync(path.join(extra, "commander/index.js"), "module.exports = {};\n");
    const { rc, out } = runAssert(makeCli(), { NODE_PATH: extra });
    rmSync(extra, { recursive: true, force: true });
    expect(out).not.toContain("not isolated");
    expect(rc).toBe(0);
  });
});

describe("cli-bundled-packages.mjs — the bundled list is derived from the esbuild metafile (RFC f4218cfc)", () => {
  const repo = "/repo";
  const cliDir = "/repo/packages/cli";
  const manifests = `(d) => ({ name: d.split("/node_modules/").pop().replace(/^node_modules\\//, "").replace(/^packages\\//, "@ws/"), version: "1.0.0", engines: { node: ">=18" } })`;

  const METAFILE = `{ outputs: { "dist/index.js": { inputs: {
      "src/index.ts": { bytesInOutput: 900 },
      "../../node_modules/ora/index.js": { bytesInOutput: 10 },
      "../../node_modules/ora/node_modules/chalk/source/index.js": { bytesInOutput: 5 },
      "node_modules/glob/dist/esm/index.js": { bytesInOutput: 7 },
      "../../node_modules/@scope/pkg/lib/a.js": { bytesInOutput: 3 },
      "../core/dist/index.js": { bytesInOutput: 2 },
      "../../node_modules/tree-shaken/index.js": { bytesInOutput: 0 }
    } } } }`;
  const derived = (): string[] =>
    (lib(`m.deriveBundledPackages(${METAFILE}, { workingDir: ${JSON.stringify(cliDir)}, repoRoot: ${JSON.stringify(repo)}, selfPath: "packages/cli", readManifest: ${manifests} }).map((p) => p.lockPath + (p.workspace ? " ws" : ""))`) as { ok: string[] }).ok;

  it("D1 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a package esbuild loaded but tree-shook to zero bytes is not listed as bundled", () => {
    const list = derived();
    expect(list).toContain("node_modules/ora");
    expect(list).not.toContain("node_modules/tree-shaken");
  });

  it("D4 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 the CLI's own sources are not listed as a bundled package", () => {
    expect(derived().filter((p) => p.startsWith("packages/cli"))).toEqual(["packages/cli/node_modules/glob"]);
  });

  it("D5 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a scoped package maps to node_modules/@scope/name", () => {
    expect(derived()).toContain("node_modules/@scope/pkg");
  });

  it("D6 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a nested copy is its own lockfile node — the innermost node_modules names it", () => {
    expect(derived()).toContain("node_modules/ora/node_modules/chalk");
  });

  it("D8 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a workspace member is listed by its package directory and flagged as workspace", () => {
    expect(derived()).toContain("packages/core ws");
  });

  it("D2 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a metafile without outputs throws instead of yielding an empty list", () => {
    const noOutputs = lib(`m.deriveBundledPackages({ outputs: {} }, { workingDir: "/r/p", repoRoot: "/r", selfPath: "p" })`) as { threw?: string };
    expect(noOutputs.threw).toContain("no outputs");
    const missing = lib(`m.deriveBundledPackages(undefined, { workingDir: "/r/p", repoRoot: "/r", selfPath: "p" })`) as { threw?: string };
    expect(missing.threw).toContain("no outputs");
  });

  it("D7 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 an output listing no inputs throws instead of yielding an empty list", () => {
    const noInputs = lib(`m.deriveBundledPackages({ outputs: { "dist/index.js": { inputs: {} } } }, { workingDir: "/r/p", repoRoot: "/r", selfPath: "p" })`) as { threw?: string };
    expect(noInputs.threw).toContain("lists no inputs");
  });

  it("D3 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 engines floors are compared by the lowest admitted version, a disjunction by its smallest branch", () => {
    const r = lib(`[m.lowestAdmitted(">=22.12.0"), m.lowestAdmitted("18 || 20 || >=22"), m.lowestAdmitted("^12.17.0 || ^14.13 || >=16.0.0"), m.lowestAdmitted(null), m.lowestAdmitted(">=22 || 20"), m.compareVersions([22,12,0],[22,12,0]), m.compareVersions([22,13,0],[22,12,9]) > 0]`) as { ok: unknown[] };
    expect(r.ok).toEqual([[22, 12, 0], [18, 0, 0], [12, 17, 0], null, [20, 0, 0], 0, true]);
  });
});
