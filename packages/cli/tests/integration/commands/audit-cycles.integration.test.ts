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
  symlinkSync,
  unlinkSync,
  renameSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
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
  it("refuses symbolic links without reading targets and preserves known cycles @req:8be3b3c4-c048-568a-9e33-b8f03a76083b", () => {
    const args = ["--level", "profile"];
    write(1, "Profile", []);
    const outside = mkdtempSync(join(root, "external-only-"));
    const target = join(outside, "external.md");
    const externalContent = [
      "---",
      "exo__Asset_uid: " + uid(99),
      'exo__Instance_class: "[[exo__Profile]]"',
      "exo__Asset_label: EXTERNAL_CANARY_DO_NOT_READ",
      'exo__Profile_imports: "[[' + uid(99) + ']]"',
      "---",
    ].join("\n");
    writeFileSync(target, externalContent);
    const links = [
      ["directory-link", outside, "dir"],
      ["file-link.md", target, "file"],
      ["dangling-no-extension", join(outside, "missing"), "file"],
      ["directory-link.md", outside, "dir"],
    ] as const;
    // Individually exercise each link on an otherwise populated clean vault.
    // In particular a non-Markdown directory link must not be silently skipped.
    for (const [name, destination, kind] of links) {
      symlinkSync(destination, join(vault, name), kind);
      const result = report(2, ...args);
      expect(result).toMatchObject({
        verdict: "BROKEN",
        clean: false,
        diagnostics: [{ code: "symbolic-link", path: name }],
        levels: [{ verdict: "OK", nodeCount: 1, edgeCount: 0, components: [] }],
      });
      expect(JSON.stringify(result)).not.toContain(outside);
      expect(JSON.stringify(result)).not.toContain(
        "EXTERNAL_CANARY_DO_NOT_READ",
      );
      unlinkSync(join(vault, name));
      expect(report(0, ...args).clean).toBe(true);
    }
    // A known cycle remains visible with all symlinks present. Excluded
    // directory names are ignored before type inspection, including aliases
    // named templates, node_modules, a dot name, and nested excluded entries.
    write(1, "Profile", [1]);
    for (const [name, destination, kind] of links)
      symlinkSync(destination, join(vault, name), kind);
    for (const name of ["templates", "node_modules", ".hidden"])
      symlinkSync(outside, join(vault, name), "dir");
    mkdirSync(join(vault, "ordinary"));
    symlinkSync(outside, join(vault, "ordinary", "09 Templates"), "dir");
    symlinkSync(outside, join(vault, "ordinary", ".hidden"), "dir");
    const result = report(2, ...args);
    expect(
      result.diagnostics.map((d: { code: string; path: string }) => [
        d.code,
        d.path,
      ]),
    ).toEqual(
      links
        .map(([name]) => ["symbolic-link", name])
        .sort((a, b) => a[1].localeCompare(b[1])),
    );
    expect(result.levels[0]).toMatchObject({
      verdict: "FAIL",
      nodeCount: 1,
      edgeCount: 1,
      components: [{ witness: [uid(1), uid(1)] }],
    });
    expect(JSON.stringify(result)).not.toContain(outside);
    expect(JSON.stringify(result)).not.toContain("EXTERNAL_CANARY_DO_NOT_READ");
    expect(run("--output", "json", "--check", ...args).stdout).toEqual(
      run("--output", "json", ...args).stdout,
    );
    const text = run("--check", ...args);
    expect(text.status).toBe(2);
    expect(text.stderr).toContain("directory-link");
    expect(text.stderr).toContain("Profile1 -> Profile1");
    expect(readFileSync(target, "utf8")).toBe(externalContent);
    for (const [name] of links) unlinkSync(join(vault, name));
    write(1, "Profile", []);
    expect(report(0, ...args).clean).toBe(true);
  }, 30000);
  (process.platform === "win32" ? it.skip : it)(
    "keeps POSIX literal backslashes distinct from directory separators @req:8be3b3c4-c048-568a-9e33-b8f03a76083b",
    () => {
      const args = ["--level", "profile"];
      mkdirSync(join(vault, "a"));
      write(1, "Profile", []);
      renameSync(join(vault, uid(1) + ".md"), join(vault, "a", "b.md"));
      write(2, "Profile", [2]);
      renameSync(join(vault, uid(2) + ".md"), join(vault, "a\\b.md"));
      const result = report(1, ...args);
      expect(result.levels[0]).toMatchObject({
        nodeCount: 2,
        edgeCount: 1,
        components: [
          {
            members: [{ uid: uid(2), path: "a\\b.md" }],
            witness: [uid(2), uid(2)],
          },
        ],
      });
      // Removing only the closing declaration, not the colliding path, must
      // restore a populated clean graph with BOTH identities included.
      writeFileSync(
        join(vault, "a\\b.md"),
        [
          "---",
          "exo__Asset_uid: " + uid(2),
          'exo__Instance_class: "[[exo__Profile]]"',
          "---",
        ].join("\n"),
      );
      expect(report(0, ...args).levels[0].nodeCount).toBe(2);
    },
    20000,
  );
  (process.platform === "win32" ? it.skip : it)(
    "reads literal enumerated path even if it resembles the stripped absolute root @req:8be3b3c4-c048-568a-9e33-b8f03a76083b",
    () => {
      const args = ["--level", "profile"];
      write(1, "Profile", []);
      write(2, "Profile", [2]);
      const nested = vault.replace(/^\/+/, "") + "/shadow.md";
      mkdirSync(dirname(join(vault, nested)), { recursive: true });
      renameSync(join(vault, uid(2) + ".md"), join(vault, nested));
      writeFileSync(join(vault, "shadow.md"), "ordinary Markdown");
      const result = report(1, ...args);
      expect(result.levels[0]).toMatchObject({
        nodeCount: 2,
        edgeCount: 1,
        components: [
          {
            members: [{ uid: uid(2), path: nested }],
            witness: [uid(2), uid(2)],
          },
        ],
      });
    },
    20000,
  );
  it("resolves qualified paths exactly without basename fallback @req:8be3b3c4-c048-568a-9e33-b8f03a76083b", () => {
    const args = ["--level", "profile"];
    mkdirSync(join(vault, "other"));
    write(2, "Profile", []);
    renameSync(join(vault, uid(2) + ".md"), join(vault, "other", "B.md"));
    function source(ref: string) {
      writeFileSync(
        join(vault, "source.md"),
        [
          "---",
          "exo__Asset_uid: " + uid(1),
          'exo__Instance_class: "[[exo__Profile]]"',
          "exo__Profile_imports: " + JSON.stringify("[[" + ref + "]]"),
          "---",
        ].join("\n"),
      );
    }
    // A matching basename elsewhere cannot repair a missing qualified path.
    for (const ref of [
      "missing/B.md",
      "missing/B",
      "/other/B.md",
      "./other/B.md",
      "../other/B.md",
      "other//B.md",
      "other/B.md/",
    ]) {
      source(ref);
      const result = report(2, ...args);
      expect(result.levels[0]).toMatchObject({
        edgeCount: 0,
        diagnostics: [{ code: "unresolved", path: "source.md" }],
      });
    }
    // Exact relative paths and ordinary unqualified unique basename forms
    // keep their old behavior, including the optional .md suffix.
    for (const ref of ["other/B.md", "other/B", "B", "B.md"]) {
      source(ref);
      expect(report(0, ...args).levels[0].edgeCount).toBe(1);
    }
    if (process.platform === "win32") {
      source("other\\B.md");
      expect(report(0, ...args).levels[0].edgeCount).toBe(1);
    }
  }, 25000);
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
