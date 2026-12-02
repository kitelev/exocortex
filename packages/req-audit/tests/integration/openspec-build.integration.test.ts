import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { runOpenSpec, type Refusal } from "../../src/openspec.js";
import { parseArgs } from "../../src/bin.js";
import { repoRoot } from "../helpers/blocking-gate.js";
import {
  BLOCK_CONTINUATIONS,
  BLOCK_STEPS_ONLY,
  BLOCK_WITH_BACKGROUND,
  simpleBlock,
  tempRoot,
  writeReq,
  writeSection,
} from "../helpers/openspec-fixtures.js";

/**
 * The OpenSpec build of `requirements-audit` — RFC `5e1cd48e` §«Этап 1».
 *
 *  - req `b58b31fd-aef8-49b4-96cc-e39c4ee27995` — the build (axes O1…O11);
 *  - req `6bee44a9-ee72-4fa1-a91c-4de425911913` — refusal instead of silent
 *    loss (axes R1…R17).
 *
 * Every axis drives the REAL `runOpenSpec` over a corpus written to disk, and
 * O11 runs the shipped `cli.ts` through tsx the way CI will.
 */

const SEC_CLI = "702bc34f-ebeb-4665-98c6-c673508afd99";
const SEC_CORE = "5f0d1e2a-3b4c-4d5e-8f60-718293a4b5c6";
const SEC_SYNC = "2d7b0e55-a7cc-459f-9e6b-66009594340d";
const PURPOSE_CLI =
  "Команды CLI: что команда принимает, что печатает и с каким кодом выходит; механизм под командой — в своих разделах.";
const PURPOSE_CORE = "Ядро: модель графа, разбор ассетов и вычисления, на которых стоят все поверхности продукта.";
const PURPOSE_SYNC = "Синхронизация хранилища с удалёнными репозиториями: сверка, слияние, карантин и доставка правок.";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";
const U4 = "44444444-4444-4444-8444-444444444444";

interface Summary {
  written: boolean;
  activeRequirements: number;
  requirements: number;
  scenarios: number;
  sections: number;
  specs: { path: string; requirements: number; scenarios: number }[];
  refusals: Refusal[];
  error: string | null;
}

const roots: string[] = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function corpus(tag: string): { root: string; reqs: string; dir: string } {
  const root = tempRoot(tag);
  roots.push(root);
  const reqs = join(root, "reqs");
  return { root, reqs, dir: join(reqs, "exoas-exo-reqs", "exo-reqs") };
}

function standardSections(dir: string): void {
  writeSection(dir, { uid: SEC_CLI, label: "Команды CLI", folder: "cli", purpose: PURPOSE_CLI });
  writeSection(dir, { uid: SEC_CORE, label: "Ядро", folder: "core", purpose: PURPOSE_CORE });
  writeSection(dir, { uid: SEC_SYNC, label: "Синхронизация", folder: "sync", purpose: PURPOSE_SYNC, parent: SEC_CORE });
}

async function build(reqs: string, out: string): Promise<{ code: number; summary: Summary }> {
  const logs: string[] = [];
  jest.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    logs.push(String(chunk));
    return true;
  });
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  const code = await runOpenSpec({ reqs, out, output: "json" });
  jest.restoreAllMocks();
  return { code, summary: JSON.parse(logs.join("")) as Summary };
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

function spec(out: string, folder: string): string {
  return readFileSync(join(out, "openspec", "specs", ...folder.split("/"), "spec.md"), "utf-8");
}

/** A healthy one-requirement corpus — the base every refusal axis breaks in ONE way. */
function healthy(tag: string): { root: string; reqs: string; dir: string; out: string } {
  const c = corpus(tag);
  standardSections(c.dir);
  writeReq(c.dir, { uid: U1, label: "req(exo): a healthy requirement", section: SEC_CLI, shortName: "Healthy one", body: simpleBlock() });
  return { ...c, out: join(c.root, "out") };
}

/** Expect a refusal of `kind` naming `subject`, exit 1 and nothing written. */
async function expectRefused(reqs: string, out: string, kind: string, subject: string): Promise<Refusal[]> {
  const { code, summary } = await build(reqs, out);
  expect(code).toBe(1);
  expect(summary.written).toBe(false);
  expect(existsSync(join(out, "openspec"))).toBe(false);
  const hits = summary.refusals.filter((r) => r.kind === kind);
  expect(hits.map((r) => r.subject).join(" ")).toContain(subject);
  return summary.refusals;
}

describe("OpenSpec build — req b58b31fd (the folder)", () => {
  it("O1 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 only active requirements are built, the status read by the link target in both forms", async () => {
    const c = corpus("o1");
    standardSections(c.dir);
    writeReq(c.dir, { uid: U1, label: "req(exo): alias-form active", status: "active-alias", section: SEC_CLI, shortName: "Alias form", body: simpleBlock() });
    writeReq(c.dir, { uid: U2, label: "req(exo): bare-uid active", status: "active-bare", section: SEC_CLI, shortName: "Bare form", body: simpleBlock() });
    writeReq(c.dir, { uid: U3, label: "req(exo): approved, not yet in force", status: "approved", section: SEC_CLI, shortName: "Approved one", body: simpleBlock() });
    const out = join(c.root, "out");
    const { code, summary } = await build(c.reqs, out);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    expect(text).toContain(`**ID**: ${U1}`);
    expect(text).toContain(`**ID**: ${U2}`);
    expect(text).not.toContain(U3);
    expect(summary.activeRequirements).toBe(2);
  });

  it("O2 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 the folder is the requirement's section, nested through the parent, with the section purpose", async () => {
    const c = corpus("o2");
    standardSections(c.dir);
    writeReq(c.dir, { uid: U1, label: "req(exo): a CLI behavior", section: SEC_CLI, shortName: "CLI one", body: simpleBlock() });
    // The alias form of the link (`[[uid|label]]`) resolves by its uid as well.
    writeReq(c.dir, { uid: U2, label: "req(exo): a sync behavior", sectionRaw: `"[[${SEC_SYNC}|Синхронизация]]"`, shortName: "Sync one", body: simpleBlock() });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    expect(listFiles(join(out, "openspec"))).toEqual(["specs/cli/spec.md", "specs/core/sync/spec.md"]);
    const sync = spec(out, "core/sync");
    expect(sync).toContain(`## Purpose\n\n${PURPOSE_SYNC}\n`);
    expect(sync).toContain(`**ID**: ${U2}`);
    expect(spec(out, "cli")).not.toContain(U2);
  });

  it("O3 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 the heading is the short name, then the ID line, then the label as the text", async () => {
    const { reqs, out } = healthy("o3");
    const { code } = await build(reqs, out);
    expect(code).toBe(0);
    expect(spec(out, "cli")).toContain(
      `### Requirement: Healthy one\n**ID**: ${U1}\n\nreq(exo): a healthy requirement\n\n#### Scenario: the behavior holds\n`,
    );
  });

  it("O4 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 scenario headers become scenarios; steps become bold keywords; wrapped lines join, comments drop", async () => {
    const c = corpus("o4");
    standardSections(c.dir);
    writeReq(c.dir, { uid: U1, label: "req(exo): headed", section: SEC_CLI, shortName: "Headed", body: simpleBlock("one named scenario") });
    writeReq(c.dir, { uid: U2, label: "req(exo): wrapped", section: SEC_CLI, shortName: "Wrapped", body: BLOCK_CONTINUATIONS });
    // ```npm test``` is inline code (CommonMark: a backtick fence's info has no backtick), not a fence.
    const inline = ["```gherkin", "Feature: f", "  Scenario: inline code", "    Given the command", "      ```npm test``` runs", "    Then it passes", "```"].join("\n");
    writeReq(c.dir, { uid: U3, label: "req(exo): inline code", section: SEC_CLI, shortName: "Inline code", body: inline });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    expect(text).toContain("- **GIVEN** the command ```npm test``` runs\n");
    expect(text).toContain(
      "#### Scenario: one named scenario\n- **GIVEN** a precondition\n- **WHEN** the action happens\n- **THEN** the outcome is observed\n",
    );
    expect(text).toContain(
      "- **GIVEN** a page whose Layout carries a query-table block naming the query Q (by uid) and the index is stable\n",
    );
    expect(text).not.toContain("A complete index");
    expect(text).not.toContain("# «indexing");
  });

  it("O5 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a block without headers splits on a GIVEN after a THEN, and only there", async () => {
    const c = corpus("o5");
    standardSections(c.dir);
    writeReq(c.dir, { uid: U1, label: "req(exo): two cycles", section: SEC_CLI, shortName: "Two cycles", body: BLOCK_CONTINUATIONS });
    writeReq(c.dir, { uid: U2, label: "req(exo): when after then", section: SEC_CLI, shortName: "One scenario", body: BLOCK_STEPS_ONLY });
    // A NAMED scenario is never split, whatever its steps.
    const named = ["```gherkin", "Feature: f", "  Scenario: two cycles, one name", "    Given a", "    When b", "    Then c", "    Given d", "    Then e", "```"].join("\n");
    writeReq(c.dir, { uid: U3, label: "req(exo): named", section: SEC_CLI, shortName: "Named", body: named });
    const out = join(c.root, "out");
    const { code, summary } = await build(c.reqs, out);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    const [first, second, third] = text.split("### Requirement: ").filter((b) => b.includes("**ID**"));
    expect(first.match(/^#### Scenario: /gm)).toHaveLength(2);
    expect(first).toContain("#### Scenario: Scenario — 1\n");
    expect(first).toContain("#### Scenario: Scenario — 2\n- **GIVEN** no complete index exists yet");
    expect(second.match(/^#### Scenario: /gm)).toHaveLength(1);
    expect(third.match(/^#### Scenario: /gm)).toHaveLength(1);
    expect(summary.scenarios).toBe(4);
  });

  it("O6 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 Background steps go first, and only into a scenario that has steps of its own", async () => {
    const c = corpus("o6");
    standardSections(c.dir);
    writeReq(c.dir, { uid: U1, label: "req(exo): with background", section: SEC_CLI, shortName: "With background", body: BLOCK_WITH_BACKGROUND });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    expect(text).toContain(
      "#### Scenario: an rdfs-prefixed label emits the canonical RDFS IRI\n" +
        "- **GIVEN** the engine already holds canonical Namespace constants for rdf, rdfs, owl and xsd\n" +
        "- **AND** RDFVocabularyMapper already emits predicates under those canonical IRIs\n" +
        '- **GIVEN** a vault asset whose exo__Asset_label is "rdfs__subClassOf"\n',
    );
    expect(text.match(/canonical Namespace constants/g)).toHaveLength(3);
  });

  it("O7 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a scenario outline expands into one scenario per Examples row, placeholders substituted", async () => {
    const c = corpus("o7");
    standardSections(c.dir);
    writeReq(c.dir, { uid: U1, label: "req(exo): outline", section: SEC_CLI, shortName: "Outline", body: BLOCK_WITH_BACKGROUND });
    const out = join(c.root, "out");
    const { code, summary } = await build(c.reqs, out);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    expect(text).toContain(
      "#### Scenario: every registered W3C prefix resolves canonically — example 1\n" +
        "- **GIVEN** the engine already holds canonical Namespace constants for rdf, rdfs, owl and xsd\n" +
        "- **AND** RDFVocabularyMapper already emits predicates under those canonical IRIs\n" +
        '- **WHEN** Namespace.forPrefix is asked for "rdf"\n' +
        '- **THEN** it returns the canonical namespace whose IRI is "http://www.w3.org/1999/02/22-rdf-syntax-ns#"\n',
    );
    expect(text).toContain('#### Scenario: every registered W3C prefix resolves canonically — example 2\n');
    expect(text).toContain('- **THEN** it returns the canonical namespace whose IRI is "http://www.w3.org/ns/shacl#"\n');
    expect(text).not.toContain("<prefix>");
    expect(summary.scenarios).toBe(3);
  });

  it("O8 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 two builds of one state are byte-identical; requirements go by uid, files by section path", async () => {
    const c = corpus("o8");
    standardSections(c.dir);
    // The scan walks files by PATH; U3 sits in a folder that sorts first, so
    // only an explicit uid order puts U1 above it.
    writeReq(join(c.reqs, "aaa-reqs", "r"), { uid: U3, label: "req(exo): third", section: SEC_CLI, shortName: "Third", body: BLOCK_STEPS_ONLY });
    writeReq(join(c.reqs, "zzz-reqs", "r"), { uid: U1, label: "req(exo): first", section: SEC_CLI, shortName: "First", body: BLOCK_WITH_BACKGROUND });
    writeReq(c.dir, { uid: U2, label: "req(exo): second", section: SEC_SYNC, shortName: "Second", body: BLOCK_CONTINUATIONS });
    const a = join(c.root, "a");
    const b = join(c.root, "b");
    expect((await build(c.reqs, a)).code).toBe(0);
    expect((await build(c.reqs, b)).code).toBe(0);
    const filesA = listFiles(a);
    expect(filesA).toEqual(listFiles(b));
    for (const f of filesA) expect(readFileSync(join(b, f))).toEqual(readFileSync(join(a, f)));
    const cli = spec(a, "cli");
    expect(cli.indexOf(`**ID**: ${U1}`)).toBeLessThan(cli.indexOf(`**ID**: ${U3}`));
    expect(cli.endsWith("\n")).toBe(true);
    expect(cli.endsWith("\n\n")).toBe(false);
  });

  it("O9 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 the build exits 0 and prints its numbers — built equals active, scenarios equal the headers written", async () => {
    const c = corpus("o9");
    standardSections(c.dir);
    // U1 (first by uid) is in core/sync, U2 in cli: the files still go by folder.
    writeReq(c.dir, { uid: U1, label: "req(exo): a", section: SEC_SYNC, shortName: "A", body: BLOCK_CONTINUATIONS });
    writeReq(c.dir, { uid: U2, label: "req(exo): b", section: SEC_CLI, shortName: "B", body: BLOCK_WITH_BACKGROUND });
    writeReq(c.dir, { uid: U3, label: "req(exo): c", status: "approved", section: SEC_CLI, shortName: "C", body: simpleBlock() });
    const out = join(c.root, "out");
    const { code, summary } = await build(c.reqs, out);
    expect(code).toBe(0);
    expect(summary.written).toBe(true);
    expect(summary.activeRequirements).toBe(2);
    expect(summary.requirements).toBe(2);
    const headers = listFiles(join(out, "openspec")).reduce(
      (n, f) => n + (readFileSync(join(out, "openspec", f), "utf-8").match(/^#### Scenario: /gm) ?? []).length,
      0,
    );
    expect(summary.scenarios).toBe(5);
    expect(headers).toBe(summary.scenarios);
    expect(summary.specs).toEqual([
      { path: "specs/cli/spec.md", requirements: 1, scenarios: 3 },
      { path: "specs/core/sync/spec.md", requirements: 1, scenarios: 2 },
    ]);
  });

  it("O10 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 an existing openspec folder in --out is a usage error; nothing is written into it", async () => {
    const { reqs, out } = healthy("o10");
    mkdirSync(join(out, "openspec"), { recursive: true });
    writeFileSync(join(out, "openspec", "stale.md"), "stale\n");
    const { code, summary } = await build(reqs, out);
    expect(code).toBe(2);
    expect(summary.written).toBe(false);
    expect(summary.error).toContain("already exists");
    expect(listFiles(join(out, "openspec"))).toEqual(["stale.md"]);
  });

  it("O11 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 the shipped cli.ts runs the build with `openspec`; --out outside that mode is refused", () => {
    expect(parseArgs(["openspec", "--reqs", "r", "--out", "o"])).toMatchObject({ mode: "openspec", reqs: "r", out: "o" });
    expect(parseArgs(["--reqs", "r"]).mode).toBe("audit");
    expect(() => parseArgs(["--reqs", "r", "--out", "o"])).toThrow(/openspec mode/);
    expect(() => parseArgs(["openspec", "--reqs", "r", "--out", "o", "--gate", "hard"])).toThrow(/does not apply/);
    const { reqs, out } = healthy("o11");
    const root = repoRoot();
    const res = spawnSync(
      join(root, "node_modules", ".bin", "tsx"),
      [join(root, "packages", "req-audit", "src", "cli.ts"), "openspec", "--reqs", reqs, "--out", out],
      { encoding: "utf-8" },
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("1 active requirement(s) in the corpus, 1 compiled into 1 spec file(s), 1 scenario(s)");
    expect(existsSync(join(out, "openspec", "specs", "cli", "spec.md"))).toBe(true);
  });

  it("O12 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 Gherkin keywords are case-sensitive — a wrapped line that starts with «background:» or «example:» stays part of its step", async () => {
    const c = corpus("o12");
    standardSections(c.dir);
    const body = [
      "```gherkin",
      "Feature: f",
      "  Scenario: wrapped keywords",
      "    Given a note whose text is",
      "      background: the second line",
      "    When it is read, as in the",
      "      example: [[uid|label]] in a frontmatter value",
      "    Then nothing moves",
      "```",
    ].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): wrapped keywords", section: SEC_CLI, shortName: "Wrapped keywords", body });
    const out = join(c.root, "out");
    const { code, summary } = await build(c.reqs, out);
    expect(code).toBe(0);
    expect(summary.scenarios).toBe(1);
    expect(spec(out, "cli")).toContain(
      "#### Scenario: wrapped keywords\n- **GIVEN** a note whose text is background: the second line\n" +
        "- **WHEN** it is read, as in the example: [[uid|label]] in a frontmatter value\n- **THEN** nothing moves\n",
    );
  });

  it("O13 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a block is gherkin by the FIRST word of its info string («gherkin title=…» too)", async () => {
    const c = corpus("o13");
    standardSections(c.dir);
    const body = [simpleBlock("first block"), "", simpleBlock("second block").replace("```gherkin", "```gherkin title=second")].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): two blocks", section: SEC_CLI, shortName: "Two blocks", body });
    const out = join(c.root, "out");
    const { code, summary } = await build(c.reqs, out);
    expect(code).toBe(0);
    expect(summary.scenarios).toBe(2);
    expect(spec(out, "cli")).toContain("#### Scenario: second block\n");
  });

  it("O14 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a Rule's own Background applies only inside that Rule; the Feature's applies everywhere", async () => {
    const c = corpus("o14");
    standardSections(c.dir);
    const body = [
      "```gherkin",
      "Feature: rules",
      "  Background:",
      "    Given the feature holds",
      "  Rule: one",
      "    Background:",
      "      Given only rule one holds",
      "    Scenario: in rule one",
      "      When a",
      "      Then b",
      "  Rule: two",
      "    Scenario: in rule two",
      "      When c",
      "      Then d",
      "```",
    ].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): rules", section: SEC_CLI, shortName: "Rules", body });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    expect(text).toContain("#### Scenario: in rule one\n- **GIVEN** the feature holds\n- **GIVEN** only rule one holds\n- **WHEN** a\n");
    expect(text).toContain("#### Scenario: in rule two\n- **GIVEN** the feature holds\n- **WHEN** c\n");
  });

  it("O15 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 unnamed scenarios take the Feature line's name and are numbered per requirement, across its blocks", async () => {
    const c = corpus("o15");
    standardSections(c.dir);
    const featured = ["```gherkin", "Feature: catalog import", "Given a catalog", "When it is imported", "Then rows appear", "Given an empty catalog", "Then nothing appears", "```"].join("\n");
    const one = ["```gherkin", "Given a", "Then b", "```"].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): featured", section: SEC_CLI, shortName: "Featured", body: featured });
    writeReq(c.dir, { uid: U2, label: "req(exo): two blocks, one unnamed each", section: SEC_CLI, shortName: "Two blocks", body: `${one}\n\n${one.replace("Given a", "Given c")}` });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    const [first, second] = spec(out, "cli").split("### Requirement: ").filter((b) => b.includes("**ID**"));
    expect(first).toContain("#### Scenario: catalog import — 1\n- **GIVEN** a catalog\n");
    expect(first).toContain("#### Scenario: catalog import — 2\n- **GIVEN** an empty catalog\n");
    expect(second).toContain("#### Scenario: Scenario — 1\n- **GIVEN** a\n");
    expect(second).toContain("#### Scenario: Scenario — 2\n- **GIVEN** c\n");
  });

  it("O16 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a But step is a step of its own, not a wrapped line of the previous one", async () => {
    const c = corpus("o16");
    standardSections(c.dir);
    const body = ["```gherkin", "Feature: f", "  Scenario: with but", "    Given g", "    When w", "    Then the asset moves", "    But its uid does not change", "```"].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): but", section: SEC_CLI, shortName: "But step", body });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    expect(spec(out, "cli")).toContain("- **THEN** the asset moves\n- **BUT** its uid does not change\n");
  });

  it("O17 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 an existing openspec folder is a usage error (2) even when the corpus is refused too", async () => {
    const { reqs, out, dir } = healthy("o17");
    writeReq(dir, { uid: U2, label: "req(exo): no section", section: null, shortName: "No section", body: simpleBlock() });
    mkdirSync(join(out, "openspec"), { recursive: true });
    const { code, summary } = await build(reqs, out);
    expect(code).toBe(2);
    expect(summary.error).toContain("already exists");
    expect(listFiles(join(out, "openspec"))).toEqual([]);
  });

  it("O18 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a placeholder in an outline's NAME is substituted per Examples row too", async () => {
    const c = corpus("o18");
    standardSections(c.dir);
    const body = ["```gherkin", "Feature: f", "  Scenario Outline: prefix <p> resolves", '    When asked for "<p>"', "    Then it answers", "    Examples:", "      | p |", "      | rdf |", "      | sh |", "```"].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): named outline", section: SEC_CLI, shortName: "Named outline", body });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    expect(text).toContain("#### Scenario: prefix rdf resolves — example 1\n");
    expect(text).toContain("#### Scenario: prefix sh resolves — example 2\n");
  });

  it("O19 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a gherkin block inside a list item (opener and closer indented alike) is read — the closer bound is relative to the opener", async () => {
    const c = corpus("o19");
    standardSections(c.dir);
    const body = ["- the behavior:", "", "    ```gherkin", "    Feature: f", "      Scenario: in a list item", "        Given g", "        Then t", "    ```"].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): list item", section: SEC_CLI, shortName: "List item", body });
    const out = join(c.root, "out");
    const { code } = await build(c.reqs, out);
    expect(code).toBe(0);
    expect(spec(out, "cli")).toContain("#### Scenario: in a list item\n");
  });

  it("O20 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 prose quoted in a LABELLED block (text, markdown) that starts with «When …» or «Example:» is not mistaken for gherkin", async () => {
    const c = corpus("o20");
    standardSections(c.dir);
    const body = [
      simpleBlock(),
      "",
      "```text",
      "When I ship a change, I want the spec to follow, so that nothing drifts.",
      "Then I read it in one place.",
      "```",
      "",
      "```markdown",
      "Example: a quoted snippet",
      "```",
    ].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): labelled prose", section: SEC_CLI, shortName: "Labelled prose", body });
    const { code, summary } = await build(c.reqs, join(c.root, "out"));
    expect(summary.refusals).toEqual([]);
    expect(code).toBe(0);
  });

  it("O21 @req:b58b31fd-aef8-49b4-96cc-e39c4ee27995 a Background is in place at the head of a new Rule or a new Feature, even after earlier scenarios", async () => {
    const c = corpus("o21");
    standardSections(c.dir);
    const rules = ["```gherkin", "Feature: f", "  Rule: a", "    Scenario: in a", "      Given g", "      Then t", "  Rule: b", "    Background:", "      Given only b", "    Scenario: in b", "      When w", "      Then t", "```"].join("\n");
    const features = ["```gherkin", "Feature: one", "  Scenario: in one", "    Given g", "    Then t", "Feature: two", "  Background:", "    Given only two", "  Scenario: in two", "    When w", "    Then t", "```"].join("\n");
    writeReq(c.dir, { uid: U1, label: "req(exo): rules", section: SEC_CLI, shortName: "Rule backgrounds", body: rules });
    writeReq(c.dir, { uid: U2, label: "req(exo): features", section: SEC_CLI, shortName: "Feature backgrounds", body: features });
    const out = join(c.root, "out");
    const { code, summary } = await build(c.reqs, out);
    expect(summary.refusals).toEqual([]);
    expect(code).toBe(0);
    const text = spec(out, "cli");
    expect(text).toContain("#### Scenario: in b\n- **GIVEN** only b\n- **WHEN** w\n");
    expect(text).toContain("#### Scenario: in two\n- **GIVEN** only two\n- **WHEN** w\n");
  });
});

describe("OpenSpec build refuses instead of losing — req 6bee44a9", () => {
  it("R1 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 no gherkin block: exit 1, the requirement and its file named, nothing written", async () => {
    const { reqs, out, dir } = healthy("r1");
    writeReq(dir, { uid: U2, label: "req(exo): no block", section: SEC_CLI, shortName: "No block", body: "Just prose, no scenario block." });
    const refusals = await expectRefused(reqs, out, "no-scenario-block", U2);
    expect(refusals.find((r) => r.subject === U2)?.path).toBe(`exoas-exo-reqs/exo-reqs/${U2}.md`);
  });

  it("R2 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 blocks without a single scenario (Feature and Background only) are refused", async () => {
    const { reqs, out, dir } = healthy("r2");
    const body = ["```gherkin", "Feature: only a frame", "  Background:", "    Given a shared precondition", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): no scenario", section: SEC_CLI, shortName: "No scenario", body });
    await expectRefused(reqs, out, "no-scenario", U2);
  });

  it("R3 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a scenario header without steps is refused by name — OpenSpec would drop it silently", async () => {
    const { reqs, out, dir } = healthy("r3");
    const body = [
      "```gherkin",
      "Feature: f",
      "  Scenario: a real one",
      "    Given g",
      "    When w",
      "    Then t",
      "  Scenario: the hollow one",
      "```",
    ].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): hollow", section: SEC_CLI, shortName: "Hollow", body });
    const refusals = await expectRefused(reqs, out, "empty-scenario", U2);
    expect(refusals.find((r) => r.kind === "empty-scenario")?.message).toContain("the hollow one");
  });

  it("R4 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 an unclosed gherkin block is refused", async () => {
    const { reqs, out, dir } = healthy("r4");
    writeReq(dir, { uid: U2, label: "req(exo): unclosed", section: SEC_CLI, shortName: "Unclosed", body: "```gherkin\nFeature: f\n  Scenario: s\n    Given g\n    Then t\n" });
    await expectRefused(reqs, out, "unclosed-block", U2);
  });

  it("R5 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a line that opens a code block inside the scenarios is refused", async () => {
    const { reqs, out, dir } = healthy("r5");
    const body = ["```gherkin", "Feature: f", "  Scenario: s", "    Given a payload", "    ```json", '    {"a": 1}', "    Then t", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): fence inside", section: SEC_CLI, shortName: "Fence inside", body });
    // A ~~~ line does not close a ``` block (another fence char) — it opens one.
    // At the opener's own column, so only the fence CHAR keeps it from closing the block.
    const tilde = ["```gherkin", "Feature: f", "  Scenario: s", "    Given a payload", "~~~", "    Then t", "```"].join("\n");
    writeReq(dir, { uid: U3, label: "req(exo): tilde inside", section: SEC_CLI, shortName: "Tilde inside", body: tilde });
    const refusals = await expectRefused(reqs, out, "fence-in-block", U2);
    expect(refusals.filter((r) => r.kind === "fence-in-block").map((r) => r.subject)).toEqual([U2, U3]);
    // The tilde line is refused as a fence INSIDE the block — the block is not cut there.
    expect(refusals.filter((r) => r.subject === U3).map((r) => r.kind)).toEqual(["fence-in-block"]);
  });

  it("R6 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 an outline with no Examples rows, or a row of another width, is refused", async () => {
    const { reqs, out, dir } = healthy("r6");
    const noRows = ["```gherkin", "Feature: f", "  Scenario Outline: o", '    When asked for "<x>"', "    Then <x> answers", "    Examples:", "      | x |", "```"].join("\n");
    const ragged = ["```gherkin", "Feature: f", "  Scenario Outline: o", '    When asked for "<x>"', "    Then <y> answers", "    Examples:", "      | x | y |", "      | 1 |", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): no rows", section: SEC_CLI, shortName: "No rows", body: noRows });
    writeReq(dir, { uid: U3, label: "req(exo): ragged", section: SEC_CLI, shortName: "Ragged", body: ragged });
    const refusals = await expectRefused(reqs, out, "outline-without-examples", U2);
    expect(refusals.filter((r) => r.kind === "examples-malformed").map((r) => r.subject)).toContain(U3);
  });

  it("R7 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 no section, and a section reference that is not a section of the corpus, are refused", async () => {
    const { reqs, out, dir } = healthy("r7");
    writeReq(dir, { uid: U2, label: "req(exo): no section", section: null, shortName: "No section", body: simpleBlock() });
    writeReq(dir, { uid: U3, label: "req(exo): stray section", section: U1, shortName: "Stray section", body: simpleBlock() });
    const refusals = await expectRefused(reqs, out, "no-section", U2);
    expect(refusals.filter((r) => r.kind === "unknown-section").map((r) => r.subject)).toEqual([U3]);
  });

  it("R8 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 no short name, and a name OpenSpec would trim, are refused", async () => {
    const { reqs, out, dir } = healthy("r8");
    writeReq(dir, { uid: U2, label: "req(exo): nameless", section: SEC_CLI, shortName: null, body: simpleBlock() });
    writeReq(dir, { uid: U3, label: "req(exo): closing hashes", section: SEC_CLI, shortName: "Closed name ##", body: simpleBlock() });
    const refusals = await expectRefused(reqs, out, "no-short-name", U2);
    expect(refusals.filter((r) => r.kind === "no-short-name").map((r) => r.subject)).toEqual([U2, U3]);
  });

  it("R9 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 two requirements of one section with one name (case and spaces aside) are both named", async () => {
    const { reqs, out, dir } = healthy("r9");
    writeReq(dir, { uid: U2, label: "req(exo): twin", section: SEC_CLI, shortName: "healthy  ONE", body: simpleBlock() });
    writeReq(dir, { uid: U3, label: "req(exo): same name, other section", section: SEC_SYNC, shortName: "Healthy one", body: simpleBlock() });
    const refusals = await expectRefused(reqs, out, "name-collision", `${U1}, ${U2}`);
    expect(refusals.filter((r) => r.kind === "name-collision")).toHaveLength(1);
  });

  it("R10 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a file whose frontmatter does not parse is refused by path", async () => {
    const { reqs, out, dir } = healthy("r10");
    writeFileSync(join(dir, `${U2}.md`), '---\nexo__Asset_uid: x\nexo__Asset_label: "unterminated\n---\n\nbody\n');
    await expectRefused(reqs, out, "unparseable-file", `exoas-exo-reqs/exo-reqs/${U2}.md`);
  });

  it("R11 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a section with no folder, a bad folder, no purpose, an unknown parent, a cycle or a shared folder is refused by name", async () => {
    const c = corpus("r11");
    const out = join(c.root, "out");
    const S = ["a1a1a1a1-0000-4000-8000-000000000001", "a1a1a1a1-0000-4000-8000-000000000002", "a1a1a1a1-0000-4000-8000-000000000003", "a1a1a1a1-0000-4000-8000-000000000004", "a1a1a1a1-0000-4000-8000-000000000005", "a1a1a1a1-0000-4000-8000-000000000006", "a1a1a1a1-0000-4000-8000-000000000007", "a1a1a1a1-0000-4000-8000-000000000008"];
    writeSection(c.dir, { uid: S[0], label: "Без папки", folder: null, purpose: PURPOSE_CLI });
    writeSection(c.dir, { uid: S[1], label: "Плохая папка", folder: "../escape", purpose: PURPOSE_CLI });
    writeSection(c.dir, { uid: S[2], label: "Без назначения", folder: "nopurpose", purpose: null });
    writeSection(c.dir, { uid: S[3], label: "Сирота", folder: "orphan", purpose: PURPOSE_CLI, parent: U4 });
    writeSection(c.dir, { uid: S[4], label: "Цикл А", folder: "cycle-a", purpose: PURPOSE_CLI, parent: S[5] });
    writeSection(c.dir, { uid: S[5], label: "Цикл Б", folder: "cycle-b", purpose: PURPOSE_CLI, parent: S[4] });
    writeSection(c.dir, { uid: S[6], label: "Двойник 1", folder: "twin", purpose: PURPOSE_CLI });
    writeSection(c.dir, { uid: S[7], label: "Двойник 2", folder: "twin", purpose: PURPOSE_CLI });
    // A healthy child of the purpose-less section: it is not buildable, and its
    // parent's refusal is not repeated when the child's walk reaches it.
    const CHILD = "a1a1a1a1-0000-4000-8000-000000000009";
    writeSection(c.dir, { uid: CHILD, label: "Дочерний", folder: "child", purpose: PURPOSE_CLI, parent: S[2] });
    [...S, CHILD].forEach((sec, k) =>
      writeReq(c.dir, { uid: `b2b2b2b2-0000-4000-8000-00000000000${k + 1}`, label: `req(exo): r${k}`, section: sec, shortName: `Name ${k}`, body: simpleBlock() }),
    );
    const { code, summary } = await build(c.reqs, out);
    expect(code).toBe(1);
    expect(existsSync(join(out, "openspec"))).toBe(false);
    const kinds = (k: string): string[] => summary.refusals.filter((r) => r.kind === k).map((r) => r.subject);
    expect(kinds("section-no-folder")).toEqual([S[0]]);
    expect(kinds("section-bad-folder")).toEqual([S[1]]);
    expect(kinds("section-no-purpose")).toEqual([S[2]]);
    expect(kinds("section-parent-unknown")).toEqual([S[3]]);
    expect(kinds("section-cycle")).toHaveLength(1);
    expect([S[4], S[5]]).toContain(kinds("section-cycle")[0]);
    expect(kinds("section-folder-collision")).toEqual([`${S[6]}, ${S[7]}`]);
  });

  it("R12 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a label or a section purpose that OpenSpec would read as markup is refused", async () => {
    const c = corpus("r12");
    const out = join(c.root, "out");
    standardSections(c.dir);
    const SEC_FENCE = "c3c3c3c3-0000-4000-8000-000000000001";
    writeSection(c.dir, { uid: SEC_FENCE, label: "Фенс", folder: "fence", purpose: "```json opens a block" });
    writeReq(c.dir, { uid: U1, label: "## a heading, not a text", section: SEC_CLI, shortName: "Heading label", body: simpleBlock() });
    writeReq(c.dir, { uid: U2, label: "**Note**: read as metadata", section: SEC_CLI, shortName: "Metadata label", body: simpleBlock() });
    writeReq(c.dir, { uid: U3, label: "req(exo): fine label", section: SEC_FENCE, shortName: "Fine", body: simpleBlock() });
    const refusals = await expectRefused(c.reqs, out, "markup-text", U1);
    expect(refusals.filter((r) => r.kind === "markup-text").map((r) => r.subject)).toEqual([U1, U2, SEC_FENCE]);
  });

  it("R13 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 two active requirements with one uid are refused with both files", async () => {
    const { reqs, out } = healthy("r13");
    writeReq(join(reqs, "exoas-ems-reqs", "ems-reqs"), { uid: U1, label: "req(ems): same uid elsewhere", section: SEC_CLI, shortName: "Other", body: simpleBlock() });
    const refusals = await expectRefused(reqs, out, "duplicate-uid", U1);
    expect(refusals.find((r) => r.kind === "duplicate-uid")?.path).toBe(
      `exoas-ems-reqs/ems-reqs/${U1}.md, exoas-exo-reqs/exo-reqs/${U1}.md`,
    );
  });

  it("R14 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 every problem of the corpus is listed in one run, not only the first", async () => {
    const { reqs, out, dir } = healthy("r14");
    writeReq(dir, { uid: U2, label: "req(exo): two problems", section: null, shortName: null, body: "no block" });
    writeReq(dir, { uid: U3, label: "req(exo): third problem", section: SEC_CLI, shortName: "Third", body: "```gherkin\nFeature: f\n  Scenario: s\n" });
    const refusals = await expectRefused(reqs, out, "no-section", U2);
    expect(refusals.map((r) => `${r.kind}:${r.subject}`).sort()).toEqual(
      [`no-scenario-block:${U2}`, `no-section:${U2}`, `no-short-name:${U2}`, `unclosed-block:${U3}`].sort(),
    );
  });

  it("R15 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a corpus with no active requirement is refused — an empty folder would pass the validator vacuously", async () => {
    const c = corpus("r15");
    standardSections(c.dir);
    writeReq(c.dir, { uid: U1, label: "req(exo): approved only", status: "approved", section: SEC_CLI, shortName: "Approved", body: simpleBlock() });
    await expectRefused(c.reqs, join(c.root, "out"), "empty-corpus", c.reqs);
  });

  it("R16 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a requirement that is not active is not judged — an approved draft without section, name or block does not stop the build", async () => {
    const { reqs, out, dir } = healthy("r16");
    writeReq(dir, { uid: U2, label: "req(exo): approved draft", status: "approved", section: null, shortName: null, body: "no block yet" });
    const { code, summary } = await build(reqs, out);
    expect(code).toBe(0);
    expect(summary.refusals).toEqual([]);
    expect(summary.requirements).toBe(1);
  });

  it("R17 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a broken section no active requirement uses is not judged — it reaches no file", async () => {
    const { reqs, out, dir } = healthy("r17");
    writeSection(dir, { uid: "d4d4d4d4-0000-4000-8000-000000000001", label: "Пустой", folder: null, purpose: null });
    const { code, summary } = await build(reqs, out);
    expect(code).toBe(0);
    expect(summary.refusals).toEqual([]);
  });
  it("R18 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a DocString fenced with backticks inside a scenario is refused — its indented closer must not end the gherkin block", async () => {
    const { reqs, out, dir } = healthy("r18");
    const body = [
      "```gherkin",
      "Feature: f",
      "  Scenario: a doc string",
      "    Given a note whose body is",
      "      ```",
      "      line one",
      "      ```",
      "    When it is read",
      "    Then it is whole",
      "  Scenario: after it",
      "    Given g",
      "    Then t",
      "```",
    ].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): doc string", section: SEC_CLI, shortName: "Doc string", body });
    await expectRefused(reqs, out, "fence-in-block", U2);
  });

  it("R19 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a Background after a scenario of its Feature is refused — its steps would reach no scenario", async () => {
    const { reqs, out, dir } = healthy("r19");
    const body = ["```gherkin", "Feature: f", "  Scenario: s", "    Given g", "    Then t", "  Background:", "    Given too late", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): late background", section: SEC_CLI, shortName: "Late background", body });
    await expectRefused(reqs, out, "background-after-scenario", U2);
  });

  it("R20 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a status link whose label and target disagree on «active» is refused, in both directions", async () => {
    const { reqs, out, dir } = healthy("r20");
    writeReq(dir, { uid: U2, label: "req(exo): target active, label approved", section: SEC_CLI, shortName: "Target active", statusRaw: '"[[fccf8fa4-8004-41ee-9102-595a588e9be7|req__RequirementStatusApproved]]"', body: simpleBlock() });
    writeReq(dir, { uid: U3, label: "req(exo): target approved, label active", section: SEC_CLI, shortName: "Target approved", statusRaw: '"[[4bd932c2-2507-4a2d-b3f2-163e096bfa81|req__RequirementStatusActive]]"', body: simpleBlock() });
    const refusals = await expectRefused(reqs, out, "status-mismatch", U2);
    expect(refusals.filter((r) => r.kind === "status-mismatch").map((r) => r.subject)).toEqual([U2, U3]);
  });

  it("R21 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a requirement file with a byte order mark or CRLF line ends is refused by path, not dropped from the corpus", async () => {
    const { reqs, out, dir } = healthy("r21");
    const plain = readFileSync(writeReq(dir, { uid: U2, label: "req(exo): bom", section: SEC_CLI, shortName: "Bom", body: simpleBlock() }), "utf-8");
    writeFileSync(join(dir, `${U2}.md`), `\uFEFF${plain}`);
    const crlf = readFileSync(writeReq(dir, { uid: U3, label: "req(exo): crlf", section: SEC_CLI, shortName: "Crlf", body: simpleBlock() }), "utf-8");
    writeFileSync(join(dir, `${U3}.md`), crlf.replace(/\n/g, "\r\n"));
    const refusals = await expectRefused(reqs, out, "unparseable-file", `exoas-exo-reqs/exo-reqs/${U2}.md`);
    expect(refusals.filter((r) => r.kind === "unparseable-file").map((r) => r.subject)).toEqual([
      `exoas-exo-reqs/exo-reqs/${U2}.md`,
      `exoas-exo-reqs/exo-reqs/${U3}.md`,
    ]);
  });

  it("R22 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 two specification sections with one uid are refused with both files", async () => {
    const { reqs, out } = healthy("r22");
    writeSection(join(reqs, "exoas-ems-reqs", "ems-reqs"), { uid: SEC_CLI, label: "Другой раздел", folder: "zzz", purpose: PURPOSE_CORE });
    const refusals = await expectRefused(reqs, out, "duplicate-uid", SEC_CLI);
    expect(refusals.find((r) => r.kind === "duplicate-uid")?.path).toBe(
      `exoas-ems-reqs/ems-reqs/${SEC_CLI}.md, exoas-exo-reqs/exo-reqs/${SEC_CLI}.md`,
    );
  });

  it("R23 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 Examples outside an outline, a non-row line in Examples, and a row WIDER than its header are refused", async () => {
    const { reqs, out, dir } = healthy("r23");
    const outside = ["```gherkin", "Feature: f", "  Scenario: s", "    Given g", "    Then t", "    Examples:", "      | x |", "      | 1 |", "```"].join("\n");
    const stray = ["```gherkin", "Feature: f", "  Scenario Outline: o", "    Given <x>", "    Then <y>", "    Examples:", "      | x | y |", "      | 1 | 2 |", "    Then x", "```"].join("\n");
    const wide = ["```gherkin", "Feature: f", "  Scenario Outline: o", "    Given <x>", "    Then t", "    Examples:", "      | x |", "      | 1 | 2 |", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): examples outside", section: SEC_CLI, shortName: "Outside", body: outside });
    writeReq(dir, { uid: U3, label: "req(exo): stray line", section: SEC_CLI, shortName: "Stray", body: stray });
    writeReq(dir, { uid: U4, label: "req(exo): wide row", section: SEC_CLI, shortName: "Wide", body: wide });
    const refusals = await expectRefused(reqs, out, "examples-malformed", U2);
    const bad = refusals.filter((r) => r.kind === "examples-malformed");
    expect(bad.map((r) => r.subject)).toEqual([U2, U3, U4]);
    expect(bad[1].message).toContain("is not a table row");
  });

  it("R24 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a label that opens with a level-1 heading or a tilde fence is refused as markup", async () => {
    const { reqs, out, dir } = healthy("r24");
    writeReq(dir, { uid: U2, label: "# a level-one heading", section: SEC_CLI, shortName: "H1 label", body: simpleBlock() });
    writeReq(dir, { uid: U3, label: "~~~ a tilde fence", section: SEC_CLI, shortName: "Tilde label", body: simpleBlock() });
    const refusals = await expectRefused(reqs, out, "markup-text", U2);
    expect(refusals.filter((r) => r.kind === "markup-text").map((r) => r.subject)).toEqual([U2, U3]);
  });

  it("R25 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a scenario with Background steps but none of its own is refused as empty", async () => {
    const { reqs, out, dir } = healthy("r25");
    const body = ["```gherkin", "Feature: f", "  Background:", "    Given shared", "  Scenario: real", "    When w", "    Then t", "  Scenario: only the background", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): background only", section: SEC_CLI, shortName: "Background only", body });
    const refusals = await expectRefused(reqs, out, "empty-scenario", U2);
    expect(refusals.find((r) => r.kind === "empty-scenario")?.message).toContain("only the background");
  });

  it("R26 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 two active uids that differ only in case are one uid — refused", async () => {
    const { reqs, out, dir } = healthy("r26");
    writeReq(join(dir, "..", "..", "exoas-ems-reqs", "ems-reqs"), { uid: "AAAAAAAA-0000-4000-8000-000000000001", label: "req(ems): upper", section: SEC_CLI, shortName: "Upper", body: simpleBlock() });
    writeReq(dir, { uid: "aaaaaaaa-0000-4000-8000-000000000001", label: "req(exo): lower", section: SEC_CORE, shortName: "Lower", body: simpleBlock() });
    await expectRefused(reqs, out, "duplicate-uid", "aaaaaaaa-0000-4000-8000-000000000001");
  });

  it("R27 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a short name ending in one closing «#» is refused like a longer run", async () => {
    const { reqs, out, dir } = healthy("r27");
    writeReq(dir, { uid: U2, label: "req(exo): one hash", section: SEC_CLI, shortName: "Name #", body: simpleBlock() });
    await expectRefused(reqs, out, "no-short-name", U2);
  });

  it("R28 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a section folder «..» is refused and nothing is written outside --out", async () => {
    const c = corpus("r28");
    const DOTS = "e5e5e5e5-0000-4000-8000-000000000001";
    writeSection(c.dir, { uid: DOTS, label: "Наверх", folder: "..", purpose: PURPOSE_CLI });
    writeReq(c.dir, { uid: U1, label: "req(exo): climbs", section: DOTS, shortName: "Climbs", body: simpleBlock() });
    const out = join(c.root, "deep", "out");
    await expectRefused(c.reqs, out, "section-bad-folder", DOTS);
    expect(listFiles(join(c.root, "deep"))).toEqual([]);
  });
  it("R29 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 the text report names each refusal with its kind, subject and file path", async () => {
    const { reqs, out, dir } = healthy("r29");
    writeReq(dir, { uid: U2, label: "req(exo): no section", section: null, shortName: "No section", body: simpleBlock() });
    const errors: string[] = [];
    jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    jest.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await runOpenSpec({ reqs, out, output: "text" });
    jest.restoreAllMocks();
    expect(code).toBe(1);
    expect(errors).toContain(`  [no-section] ${U2} (exoas-exo-reqs/exo-reqs/${U2}.md): the requirement has no req__Requirement_section`);
  });

  it("R30 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a bare fence inside a gherkin block (a nested payload) cuts it short — the steps it pushes out are refused, not lost", async () => {
    const { reqs, out, dir } = healthy("r30");
    const body = ["```gherkin", "Feature: f", "  Scenario: a payload", "    Given the payload", "  ```", '  {"a": 1}', "  ```", "    Then it is accepted", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): nested payload", section: SEC_CLI, shortName: "Nested payload", body });
    await expectRefused(reqs, out, "gherkin-outside-block", U2);
  });

  it("R31 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 an unclosed fence of any kind, and a gherkin block swallowed by an unlabelled one, are refused", async () => {
    const { reqs, out, dir } = healthy("r31");
    const swallowed = [simpleBlock("kept"), "", "```text", "a note", "", simpleBlock("swallowed")].join("\n");
    const unclosed = [simpleBlock("kept"), "", "```json", '{"open": true}'].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): swallowed", section: SEC_CLI, shortName: "Swallowed", body: swallowed });
    writeReq(dir, { uid: U3, label: "req(exo): unclosed json", section: SEC_CLI, shortName: "Unclosed json", body: unclosed });
    const refusals = await expectRefused(reqs, out, "gherkin-outside-block", U2);
    expect(refusals.filter((r) => r.kind === "unclosed-block").map((r) => r.subject)).toEqual([U3]);
  });
  it("R32 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 the tail of a gherkin block cut short by a bare fence is refused whatever its steps — And, But, a star, When", async () => {
    const { reqs, out, dir } = healthy("r32");
    const cut = (tail: string[]): string =>
      ["```gherkin", "Given a request with the body", "```", '{"a": 1}', "```", ...tail, "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): and-but tail", section: SEC_CLI, shortName: "And but tail", body: cut(["And the status is 200", "But no cookie is set"]) });
    writeReq(dir, { uid: U3, label: "req(exo): star tail", section: SEC_CLI, shortName: "Star tail", body: cut(["* the status is 200"]) });
    writeReq(dir, { uid: U4, label: "req(exo): when tail", section: SEC_CLI, shortName: "When tail", body: cut(["When it is posted"]) });
    const refusals = await expectRefused(reqs, out, "gherkin-outside-block", U2);
    expect(refusals.filter((r) => r.kind === "gherkin-outside-block").map((r) => r.subject)).toEqual([U2, U3, U4]);
  });

  it("R33 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a DocString fence indented by tabs is measured in columns — it does not close the block", async () => {
    const { reqs, out, dir } = healthy("r33");
    const body = ["```gherkin", "Given a file with", "\t\t```", "\t\tline one", "\t\t```", "And it is read", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): tab doc string", section: SEC_CLI, shortName: "Tab doc string", body });
    const refusals = await expectRefused(reqs, out, "fence-in-block", U2);
    expect([...new Set(refusals.filter((r) => r.subject === U2).map((r) => r.kind))]).toEqual(["fence-in-block"]);
  });

  it("R34 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a DocString fence indented 4 is inside the block, not its closer — refused as a fence, its tail not set loose", async () => {
    const { reqs, out, dir } = healthy("r34");
    const body = ["```gherkin", "Given a note whose body is", "    ```", "    line one", "    ```", "And it is read", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): doc string at 4", section: SEC_CLI, shortName: "Doc string at 4", body });
    const refusals = await expectRefused(reqs, out, "fence-in-block", U2);
    expect([...new Set(refusals.filter((r) => r.subject === U2).map((r) => r.kind))]).toEqual(["fence-in-block"]);
  });

  it("R35 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a gherkin block «closed» by a fence indented deeper than its opener is refused — the tail would sit in prose, outside any block", async () => {
    const { reqs, out, dir } = healthy("r35");
    const body = ["```gherkin", "Scenario: s", "  Given a", "  ```", "  When b", "  Then c", "```", "", "```ts", "const x = 1;", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): prose tail", section: SEC_CLI, shortName: "Prose tail", body });
    await expectRefused(reqs, out, "fence-in-block", U2);
  });

  it("R36 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a Background after an UNNAMED scenario (a block of steps only) is refused too", async () => {
    const { reqs, out, dir } = healthy("r36");
    const body = ["```gherkin", "Given a", "Then b", "Background:", "Given too late", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): late background, unnamed", section: SEC_CLI, shortName: "Late background unnamed", body });
    await expectRefused(reqs, out, "background-after-scenario", U2);
  });

  it("R37 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a status label that disagrees with its target WITHOUT touching «active» is not refused", async () => {
    const { reqs, out, dir } = healthy("r37");
    writeReq(dir, { uid: U2, label: "req(exo): approved target, proposed label", section: SEC_CLI, shortName: "Not active either way", statusRaw: '"[[4bd932c2-2507-4a2d-b3f2-163e096bfa81|req__RequirementStatusProposed]]"', body: simpleBlock() });
    const { code, summary } = await build(reqs, out);
    expect(summary.refusals).toEqual([]);
    expect(code).toBe(0);
    expect(summary.requirements).toBe(1);
  });

  it("R38 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a requirement file with BOTH a byte order mark and CRLF line ends is refused by path", async () => {
    const { reqs, out, dir } = healthy("r38");
    const plain = readFileSync(writeReq(dir, { uid: U2, label: "req(exo): bom and crlf", section: SEC_CLI, shortName: "Bom crlf", body: simpleBlock() }), "utf-8");
    writeFileSync(join(dir, `${U2}.md`), `\uFEFF${plain.replace(/\n/g, "\r\n")}`);
    await expectRefused(reqs, out, "unparseable-file", `exoas-exo-reqs/exo-reqs/${U2}.md`);
  });
  it("R39 @req:6bee44a9-ee72-4fa1-a91c-4de425911913 a DocString as the LAST element of a scenario, at the opener's column, is refused — its text would land in prose and the step lose it", async () => {
    const { reqs, out, dir } = healthy("r39");
    const body = ["```gherkin", "Given x", "When y", "Then the output is", "```", "line1 of the doc", "```", "```"].join("\n");
    writeReq(dir, { uid: U2, label: "req(exo): doc string last", section: SEC_CLI, shortName: "Doc string last", body });
    await expectRefused(reqs, out, "empty-code-block", U2);
  });
});
