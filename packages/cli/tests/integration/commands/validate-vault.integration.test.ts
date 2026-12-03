import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { mkdirSync, rmSync, writeFileSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { validateVaultCommand } from "../../../src/commands/validate-vault.js";
import { scaffoldValidationCommand } from "../../../src/commands/scaffold-validation.js";

const ONTO_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DUP_UID = "11111111-1111-4111-8111-111111111111";
const FILENAME_UID_KEY = "0f0a0f51-429f-4f96-a4db-bace52c1e62b";
const UID_UNIQUENESS_KEY = "ac10db25-231c-4677-8cac-647d3cf15c64";
const NAME_UID = "2222abcd-3333-4444-8555-66666666cccc";
const OTHER_UID = "7777dcba-6666-4555-8444-3333333ddddd";
const QUOTED_UID = "4444beef-5555-4666-8777-88888888eeee";
const NUMBER_NAME_UID = "5555cafe-6666-4777-8888-99999999ffff";
const SETTING_CLASS_UID = "35cf35fb-935f-4d35-a150-939f29109aec";
const BROKEN_LINKS_KEY = "1be5789d-a8aa-4a09-afa5-2c1abb7c6790";
const GONE_UID = "9999fedc-8888-4777-8666-4444444bbbbb";

/**
 * The broken-links fixture (req 58d05ded) — the same notes the plugin axis P2
 * (PluginVaultCheckReader.test.ts) reads, so both surfaces must name the same
 * findings.
 */
function writeLinkFixture(vaultRoot: string, withGone: boolean): void {
  // The key and the class the enabling setting links to.
  writeAsset(join(vaultRoot, "ontology"), BROKEN_LINKS_KEY, []);
  writeAsset(join(vaultRoot, "ontology"), SETTING_CLASS_UID, []);
  mkdirSync(join(vaultRoot, "notes"), { recursive: true });
  mkdirSync(join(vaultRoot, "files"), { recursive: true });
  mkdirSync(join(vaultRoot, ".hidden"), { recursive: true });
  writeFileSync(join(vaultRoot, "files", "img 1.png"), "png", "utf-8");
  writeFileSync(join(vaultRoot, ".hidden", "hidden-note.md"), "[[also-gone]]\n", "utf-8");
  writeFileSync(
    join(vaultRoot, "notes", "src.md"),
    [
      "---",
      `exo__Asset_relates: "[[${ONTO_UID}]]"`,
      "---",
      `[[${ONTO_UID}#Heading]] ![[img 1.png]] [[#local]]`,
      "```",
      `[[${GONE_UID}]]`,
      "```",
      withGone ? `[[${GONE_UID}]] [[hidden-note]]` : "",
      "",
    ].join("\n"),
    "utf-8",
  );
}

/** Write a file under an explicit name (the name need not be the uid). */
function writeNamed(dir: string, name: string, uid: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, name),
    ["---", `exo__Asset_uid: ${uid}`, "---", "", `# ${name}`, ""].join("\n"),
    "utf-8",
  );
}

/** Enable exactly one check via a validation-check setting__Setting instance. */
function enableOnly(vaultRoot: string, checkKey: string): void {
  const uid = "33333333-4444-4555-8666-777777777777";
  writeAsset(join(vaultRoot, "ontology"), uid, [
    `exo__Asset_isDefinedBy: "[[${ONTO_UID}]]"`,
    "exo__Instance_class:",
    `  - "[[${SETTING_CLASS_UID}]]"`,
    `setting__Setting_key: "[[${checkKey}]]"`,
    "setting__Setting_value: true",
  ]);
}

function writeAsset(dir: string, uid: string, fm: string[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${uid}.md`),
    ["---", `exo__Asset_uid: ${uid}`, ...fm, "---", "", `# ${uid}`, ""].join("\n"),
    "utf-8",
  );
}

/** Capture console + process.exitCode around a command run. */
async function run(cmd: () => Promise<unknown>): Promise<{ out: string; code: number | undefined }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
  console.error = (...a: unknown[]) => logs.push(a.join(" "));
  try {
    await cmd();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const code = process.exitCode;
  process.exitCode = origCode;
  return { out: logs.join("\n"), code };
}

describe("validate vault + scaffold (RFC f402002b M1.5)", () => {
  let vault: string;
  const onto = () => join(vault, "ontology");

  beforeEach(() => {
    vault = join(tmpdir(), `vv-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    mkdirSync(vault, { recursive: true });
    // A resolvable ontology to co-locate the scaffolded check settings into.
    writeAsset(onto(), ONTO_UID, [
      'exo__Asset_isDefinedBy: "[[' + ONTO_UID + ']]"',
      'exo__Asset_label: "$test-onto"',
    ]);
  });
  afterEach(() => rmSync(vault, { recursive: true, force: true }));

  it("@req:5b7c66a1-d32c-4369-a0c5-656f59ee0f77 scaffold creates the validation-check settings co-located in the chosen ontology, uid-uniqueness enabled", async () => {
    const { out } = await run(() =>
      scaffoldValidationCommand().parseAsync(
        ["--vault", vault, "--ontology", ONTO_UID, "--output", "json"],
        { from: "user" },
      ),
    );
    const result = JSON.parse(out);
    // All co-located in the ontology folder.
    expect(result.targetDir).toBe(onto());
    const files = readdirSync(onto()).filter((f) => f !== `${ONTO_UID}.md`);
    expect(files).toHaveLength(result.created.length);
    // uid-uniqueness is among the enabled settings. The count and the full enabled
    // set are req f1d250e9 (SUPERSEDES the «4, exactly one» clause of 5b7c66a1) — V3.
    const enabled = files
      .map((f) => readFileSync(join(onto(), f), "utf-8"))
      .filter((c) => c.includes("setting__Setting_value: true"));
    expect(enabled.some((c) => c.includes("ac10db25-231c-4677-8cac-647d3cf15c64"))).toBe(true);
  });

  it("V3 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e scaffold creates 5 settings, one per check key", async () => {
    await run(() =>
      scaffoldValidationCommand().parseAsync(
        ["--vault", vault, "--ontology", ONTO_UID, "--output", "json"],
        { from: "user" },
      ),
    );
    const contents = readdirSync(onto())
      .filter((f) => f !== `${ONTO_UID}.md`)
      .map((f) => readFileSync(join(onto(), f), "utf-8"));
    expect(contents).toHaveLength(5);
    const keyOf = (c: string) => /setting__Setting_key: "\[\[([0-9a-f-]+)\]\]"/.exec(c)?.[1];
    expect(new Set(contents.map(keyOf)).size).toBe(5);
    expect(contents.some((c) => keyOf(c) === FILENAME_UID_KEY)).toBe(true);
  });

  it("V5 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e scaffold enables exactly uid-uniqueness and filename-uid", async () => {
    await run(() =>
      scaffoldValidationCommand().parseAsync(
        ["--vault", vault, "--ontology", ONTO_UID, "--output", "json"],
        { from: "user" },
      ),
    );
    const contents = readdirSync(onto())
      .filter((f) => f !== `${ONTO_UID}.md`)
      .map((f) => readFileSync(join(onto(), f), "utf-8"));
    const keyOf = (c: string) => /setting__Setting_key: "\[\[([0-9a-f-]+)\]\]"/.exec(c)?.[1];
    const enabledKeys = contents
      .filter((c) => c.includes("setting__Setting_value: true"))
      .map(keyOf)
      .sort();
    expect(enabledKeys).toEqual([FILENAME_UID_KEY, UID_UNIQUENESS_KEY].sort());
  });

  it("@req:767f7d7c-3b3f-4bbe-86cd-6e02802611ae validate vault runs the scaffolded enabled-set (uid-uniqueness) and fails on a duplicate uid; passes when the duplicate is removed (revert-verify)", async () => {
    // Scaffold the enabled-set (uid-uniqueness=true).
    await run(() =>
      scaffoldValidationCommand().parseAsync(
        ["--vault", vault, "--ontology", ONTO_UID],
        { from: "user" },
      ),
    );
    // Inject a duplicate uid across two paths — the uid-uniqueness check must catch it.
    writeAsset(join(vault, "a"), DUP_UID, []);
    writeAsset(join(vault, "b"), DUP_UID, []);

    const fail = await run(() =>
      validateVaultCommand().parseAsync(
        ["--vault", vault, "--output", "json"],
        { from: "user" },
      ),
    );
    const report = JSON.parse(fail.out);
    const uidResult = report.results.find((r: { label: string }) => r.label === "uid-uniqueness");
    expect(uidResult.status).toBe("fail");
    expect(report.ok).toBe(false);
    expect(fail.code).toBe(1);

    // revert: remove the duplicate (rename one) → uid-uniqueness passes → exit 0.
    rmSync(join(vault, "b", `${DUP_UID}.md`));
    const pass = await run(() =>
      validateVaultCommand().parseAsync(
        ["--vault", vault, "--output", "json"],
        { from: "user" },
      ),
    );
    const passReport = JSON.parse(pass.out);
    expect(passReport.ok).toBe(true);
    expect(pass.code).toBeUndefined();
  });

  it("@req:767f7d7c-3b3f-4bbe-86cd-6e02802611ae --all runs every known check and fails LOUD on the checks whose CLI runner is not wired (SHACL/DAG) — never a silent pass", async () => {
    const { out } = await run(() =>
      validateVaultCommand().parseAsync(
        ["--vault", vault, "--all", "--output", "json"],
        { from: "user" },
      ),
    );
    const report = JSON.parse(out);
    const dag = report.results.find((r: { label: string }) => r.label === "dag-ontology-imports");
    const shacl = report.results.find((r: { label: string }) => r.label === "shacl");
    // SHACL/DAG have no CLI runner wired (M2 unification) → fail-loud error, not a silent skip.
    expect(dag.status).toBe("error");
    expect(dag.errorMessage).toMatch(/runDag/);
    expect(shacl.status).toBe("error");
    expect(shacl.errorMessage).toMatch(/runShacl/);
    // The portable checks (uid-uniqueness, co-location) still run.
    const uid = report.results.find((r: { label: string }) => r.label === "uid-uniqueness");
    expect(uid.status).toBe("pass");
  });

  it("V1 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e with only filename-uid enabled, a UUID-named file declaring another uid fails the run (exit 1) and is named", async () => {
    enableOnly(vault, FILENAME_UID_KEY);
    writeNamed(join(vault, "notes"), `${NAME_UID}.md`, OTHER_UID);
    const { out, code } = await run(() =>
      validateVaultCommand().parseAsync(["--vault", vault, "--output", "json"], { from: "user" }),
    );
    const report = JSON.parse(out);
    expect(report.results.map((r: { label: string }) => r.label)).toEqual(["filename-uid"]);
    expect(report.results[0].status).toBe("fail");
    expect(report.results[0].findings.map((f: { path: string }) => f.path)).toEqual([
      `notes/${NAME_UID}.md`,
    ]);
    expect(report.ok).toBe(false);
    expect(code).toBe(1);
  });

  it("V2 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e daily, weekly and non-UUID names, a case-only difference, a quoted padded uid and a number uid pass (exit 0, no findings)", async () => {
    enableOnly(vault, FILENAME_UID_KEY);
    writeNamed(join(vault, "pn"), "2026-12-02.md", OTHER_UID);
    writeNamed(join(vault, "period"), "2026-W49.md", NAME_UID);
    writeNamed(join(vault, "legacy"), "idx-rules.md", OTHER_UID);
    writeNamed(join(vault, "notes"), `${NAME_UID}.md`, NAME_UID.toUpperCase());
    // a quoted uid with surrounding spaces equal to the name, and a number uid
    writeNamed(join(vault, "notes"), `${QUOTED_UID}.md`, `"  ${QUOTED_UID}  "`);
    writeNamed(join(vault, "notes"), `${NUMBER_NAME_UID}.md`, "12345");
    const { out, code } = await run(() =>
      validateVaultCommand().parseAsync(["--vault", vault, "--output", "json"], { from: "user" }),
    );
    const report = JSON.parse(out);
    expect(report.results.map((r: { label: string }) => r.label)).toEqual(["filename-uid"]);
    expect(report.results[0].status).toBe("pass");
    expect(report.results[0].findings).toEqual([]);
    expect(code).toBeUndefined();
  });

  it("L1 @req:58d05ded-cc00-4a2f-b32a-6869d0902b06 with only broken-links enabled, links that open no file of the vault fail the run (exit 1) with path, link text, kind and byKind; resolvable, anchored, attachment, code and same-note links do not", async () => {
    enableOnly(vault, BROKEN_LINKS_KEY);
    writeLinkFixture(vault, true);
    const { out, code } = await run(() =>
      validateVaultCommand().parseAsync(["--vault", vault, "--output", "json"], { from: "user" }),
    );
    const report = JSON.parse(out);
    expect(report.results.map((r: { label: string }) => r.label)).toEqual(["broken-links"]);
    const res = report.results[0];
    expect(res.status).toBe("fail");
    expect(
      res.findings.map((f: { path: string; link: string; kind: string }) => [f.path, f.link, f.kind]),
    ).toEqual([
      ["notes/src.md", GONE_UID, "uuid"],
      ["notes/src.md", "hidden-note", "text"],
    ]);
    expect(res.byKind).toEqual({ text: 1, uuid: 1 });
    expect(report.ok).toBe(false);
    expect(code).toBe(1);
  });

  it("L2 @req:58d05ded-cc00-4a2f-b32a-6869d0902b06 the same vault with every link resolvable passes (exit 0, no findings)", async () => {
    enableOnly(vault, BROKEN_LINKS_KEY);
    writeLinkFixture(vault, false);
    const { out, code } = await run(() =>
      validateVaultCommand().parseAsync(["--vault", vault, "--output", "json"], { from: "user" }),
    );
    const report = JSON.parse(out);
    expect(report.results[0].label).toBe("broken-links");
    expect(report.results[0].status).toBe("pass");
    expect(report.results[0].findings).toEqual([]);
    expect(code).toBeUndefined();
  });

  it("L3 @req:58d05ded-cc00-4a2f-b32a-6869d0902b06 text output prints the count by kind and each finding with its path and link", async () => {
    enableOnly(vault, BROKEN_LINKS_KEY);
    writeLinkFixture(vault, true);
    const { out, code } = await run(() =>
      validateVaultCommand().parseAsync(["--vault", vault], { from: "user" }),
    );
    expect(out).toContain("FAIL broken-links: 2 violation(s)");
    expect(out).toContain("by kind: text 1, uuid 1");
    expect(out).toContain(`notes/src.md — broken link [[${GONE_UID}]] (uuid) in body`);
    expect(code).toBe(1);
  });

  it("V4 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e --all runs filename-uid in the CLI and reports the offending file", async () => {
    writeNamed(join(vault, "notes"), `${NAME_UID}.md`, OTHER_UID);
    const { out } = await run(() =>
      validateVaultCommand().parseAsync(["--vault", vault, "--all", "--output", "json"], { from: "user" }),
    );
    const report = JSON.parse(out);
    const fu = report.results.find((r: { label: string }) => r.label === "filename-uid");
    expect(fu.status).toBe("fail");
    expect(fu.findings.map((f: { path: string }) => f.path)).toEqual([`notes/${NAME_UID}.md`]);
  });
});
