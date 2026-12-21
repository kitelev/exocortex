import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  afterAll,
} from "@jest/globals";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  mkdirSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { buildSync } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "audit-cycles-"));
const cli = join(root, "cli.cjs");
let vault: string;
beforeAll(() => {
  // Bundle the current sources so the subprocess never exercises a stale dist.
  const src = fileURLToPath(new URL("../../../", import.meta.url));
  buildSync({
    entryPoints: [join(src, "src/index.ts")],
    platform: "node",
    bundle: true,
    outfile: cli,
    alias: {
      "@kitelev/exocortex-core": resolve(src, "../core/src/index.ts"),
      "@kitelev/exocortex-services": resolve(src, "../services/src/index.ts"),
    },
    define: { __CLI_VERSION__: JSON.stringify("test") },
  });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vault = mkdtempSync(join(root, "vault-[local]-"));
});
afterEach(() => rmSync(vault, { recursive: true, force: true }));
function run(...args: string[]) {
  const r = spawnSync(
    process.execPath,
    [cli, "audit", "cycles", "--vault", vault, ...args],
    { encoding: "utf8" },
  );
  if (r.error) throw r.error;
  return r;
}
function report(status: number, ...args: string[]) {
  const r = run("--output", "json", ...args);
  expect(r.status).toBe(status);
  return JSON.parse(r.stdout);
}
function uid(i: number) {
  return "aaaaaaaa-aaaa-4aaa-8aaa-" + String(i).padStart(12, "0");
}
function write(i: number, kind: string, targets: number[], label = kind + i) {
  const key =
    "exo__" + kind + (kind === "AssetSpace" ? "_dependsOn" : "_imports");
  writeFileSync(
    join(vault, uid(i) + ".md"),
    [
      "---",
      "exo__Asset_uid: " + uid(i),
      'exo__Instance_class: "[[exo__' + kind + ']]"',
      "exo__Asset_label: " + label,
      key +
        ": " +
        JSON.stringify(targets.map((t) => "[[ " + uid(t) + "|display]]")),
      "---",
      "[[ignored]]",
    ].join("\n"),
  );
}
function snapshot() {
  return readdirSync(vault)
    .sort()
    .map((p) => [p, readFileSync(join(vault, p), "utf8")]);
}
describe("audit cycles #4755", () => {
  it("checks every declared level and retains evidence @req:8be3b3c4-c048-568a-9e33-b8f03a76083b", () => {
    const labels = [
      "exoas-public",
      "exoas-shared-identities",
      "exoas-team",
      "exoas-flow",
      "exoas-w3c-aggregated",
      "exoas-exo",
    ];
    function populate(close: boolean) {
      labels.forEach((label, i) =>
        write(
          i,
          "AssetSpace",
          i % 2 === 0 ? [i + 1, i + 1] : close ? [i - 1] : [],
          label,
        ),
      );
      write(6, "Profile", [7, 8]);
      write(7, "Profile", []);
      write(8, "Profile", close ? [6] : []);
      write(9, "Ontology", close ? [9] : []);
    }
    populate(true);
    const before = snapshot();
    const r = report(1);
    expect(r).toMatchObject({
      schemaVersion: 1,
      clean: false,
      verdict: "FAIL",
    });
    expect(r.levels.map((l: { level: string }) => l.level)).toEqual([
      "assetspace",
      "profile",
      "ontology",
    ]);
    expect(
      r.levels[0].components.map((c: { witness: string[] }) => c.witness),
    ).toEqual([0, 2, 4].map((i) => [uid(i), uid(i + 1), uid(i)]));
    expect(r.levels[0].edgeCount).toBe(6);
    expect(r.levels[1].components[0]?.witness).toEqual([
      uid(6),
      uid(8),
      uid(6),
    ]);
    expect(r.levels[2].components[0]?.witness).toEqual([uid(9), uid(9)]);
    expect(run("--output", "json", "--check").stdout).toEqual(
      run("--output", "json").stdout,
    );
    expect(run().stderr).toContain(
      "exoas-public -> exoas-shared-identities -> exoas-public",
    );
    expect(snapshot()).toEqual(before);
    populate(false);
    expect(report(0).clean).toBe(true);
    populate(true);
    expect(report(1, "--level", "assetspace").levels).toHaveLength(1);
    write(9, "Ontology", [42]);
    expect(report(2)).toMatchObject({
      verdict: "BROKEN",
      levels: [{ verdict: "FAIL" }, { verdict: "FAIL" }, { verdict: "BROKEN" }],
    });
  }, 20000);
  it("separates empty populations, malformed input and invocation errors", () => {
    write(1, "Profile", []);
    expect(report(2).verdict).toBe("BROKEN");
    const args = ["--level", "profile"];
    expect(run(...args, "--check").stdout).toContain("OK");
    mkdirSync(join(vault, "templates"));
    writeFileSync(join(vault, "templates", "skip.md"), "---\nbad: [\n---");
    writeFileSync(join(vault, "plain.md"), "---\n---\n");
    expect(report(0, ...args).clean).toBe(true);
    writeFileSync(join(vault, "bad.md"), "---\nbad: [\n---");
    expect(report(2, ...args).diagnostics[0].path).toBe("bad.md");
    expect(run("--level", "other").status).toBe(2);
    expect(run("--output", "csv").status).toBe(2);
    expect(run("--help").stdout).toContain("--check");
    rmSync(vault, { recursive: true });
    expect(run().status).toBe(3);
  }, 20000);
});
