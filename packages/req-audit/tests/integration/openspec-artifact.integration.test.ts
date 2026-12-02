import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import { createServer, type Server } from "http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DECLARED_REQS_ASSETSPACES } from "../../src/audit.js";
import {
  artifactName,
  artifactOnMain,
  buildArtifact,
  cloneCorpus,
  localHeads,
  OPENSPEC_VALIDATOR,
  publish,
  remoteHeads,
  repoRoot,
  run,
  type ArtifactSummary,
  type Gate,
} from "../../src/openspecArtifact.js";
import { BLOCK_WITH_BACKGROUND, simpleBlock, writeReq, writeSection } from "../helpers/openspec-fixtures.js";

/**
 * The OpenSpec artifact of CI — RFC `5e1cd48e` §«Этап 1» (CI), T7 of project
 * `ee13a9c5`:
 *  - req `ad69513f-4822-4ebe-9b32-fccf31536a61` — the step (axes A1…A14);
 *  - req `19b8d64c-74f1-4004-8591-e019138d4da7` — the poll (axes P1…P6).
 *
 * The step runs the REAL T6 build (`requirements-audit openspec` through tsx)
 * over a corpus of git clones in the shape of the live repositories. The
 * validator is the stub `../helpers/openspec-stub.mjs` (it reads the built
 * files, so its counts agree with the build only when the build wrote what it
 * printed), except A2, which runs the PINNED validator through npx exactly as
 * CI does. Revert-verify: the mutants in `openspec-artifact.*.spec.json`.
 */

const SEC_CLI = "702bc34f-ebeb-4665-98c6-c673508afd99";
const SEC_CORE = "5f0d1e2a-3b4c-4d5e-8f60-718293a4b5c6";
const SEC_SYNC = "2d7b0e55-a7cc-459f-9e6b-66009594340d";
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";
const EXO = "exoas-exo-reqs";
const EMS = "exoas-ems-reqs";

const STUB = join(repoRoot(), "packages", "req-audit", "tests", "helpers", "openspec-stub.mjs");
const TSX = join(repoRoot(), "node_modules", ".bin", "tsx");
const ENTRY = join(repoRoot(), "packages", "req-audit", "src", "openspec-artifact.ts");

// Every axis spawns the real T6 build (tsx) — seconds each, more under load
// (A9 runs five): the 5 s default would turn load into a red axis.
jest.setTimeout(120_000);

const roots: string[] = [];
const savedEnv = { ...process.env };

function tmp(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `req-audit-artifact-${tag}-`));
  roots.push(root);
  return root;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-C", dir, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function commitAll(dir: string): string {
  if (!existsSync(join(dir, ".git"))) git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "fixture");
  return git(dir, "rev-parse", "HEAD").trim();
}

/**
 * Two reqs assetspaces as git clones, the live layout: sections and two
 * requirements in exoas-exo-reqs (one in a NESTED section), one in exoas-ems-reqs.
 */
function corpus(tag: string, options: { refuse?: boolean; emptyEms?: boolean } = {}): { root: string; reqs: string; out: string } {
  const root = tmp(tag);
  const reqs = join(root, "reqs");
  const exo = join(reqs, EXO, "exo-reqs");
  writeSection(exo, { uid: SEC_CLI, label: "Команды CLI", folder: "cli", purpose: "Команды CLI: что команда принимает и что печатает." });
  writeSection(exo, { uid: SEC_CORE, label: "Ядро", folder: "core", purpose: "Ядро: модель графа и вычисления." });
  writeSection(exo, { uid: SEC_SYNC, label: "Синхронизация", folder: "sync", purpose: "Синхронизация хранилища.", parent: SEC_CORE });
  writeReq(exo, { uid: U1, label: "req(exo): a command prints its answer", section: SEC_CLI, shortName: "Command answer", body: simpleBlock() });
  writeReq(exo, {
    uid: U2,
    label: "req(exo): canonical IRIs for W3C prefixes",
    section: options.refuse ? null : SEC_SYNC,
    shortName: "Canonical W3C IRIs",
    body: BLOCK_WITH_BACKGROUND,
  });
  const ems = join(reqs, EMS, "ems-reqs");
  mkdirSync(ems, { recursive: true });
  if (options.emptyEms) writeFileSync(join(ems, "README.md"), "no requirement here\n");
  else writeReq(ems, { uid: U3, label: "req(ems): a domain command", section: SEC_CORE, shortName: "Domain command", body: simpleBlock("the domain behaves") });
  commitAll(join(reqs, EXO));
  commitAll(join(reqs, EMS));
  return { root, reqs, out: join(root, "artifact") };
}

function useStub(mode = "faithful"): void {
  process.env.REQ_AUDIT_OPENSPEC_CMD = JSON.stringify([process.execPath, STUB]);
  process.env.OPENSPEC_STUB_MODE = mode;
}

async function step(reqs: string, out: string, gate: Gate = "soft"): Promise<ArtifactSummary> {
  return buildArtifact({ reqs, out, gate, expect: [EXO, EMS] });
}

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("the OpenSpec artifact step of requirements-trace — req ad69513f", () => {
  it("A1 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a corpus that builds gives an artifact with the checked folder, the corpus shas and the gate in its summary", async () => {
    const { reqs, out } = corpus("a1");
    useStub();
    const s = await step(reqs, out);
    expect(s.problems).toEqual([]);
    expect(s.verdict).toBe("ok");
    expect(s.exitCode).toBe(0);
    const exoSha = git(join(reqs, EXO), "rev-parse", "HEAD").trim();
    const emsSha = git(join(reqs, EMS), "rev-parse", "HEAD").trim();
    expect(s.corpus).toEqual([{ assetspace: EXO, sha: exoSha }, { assetspace: EMS, sha: emsSha }]);
    expect(s.name).toBe(`openspec_${EXO}-${exoSha.slice(0, 12)}_${EMS}-${emsSha.slice(0, 12)}`);
    expect(s.audit).toEqual({ activeTotal: 3, inputIntegrityViolation: null });
    expect(s.build).toMatchObject({ exitCode: 0, requirements: 3, activeRequirements: 3, sections: 3 });
    expect(s.openspec).toMatchObject({ specFiles: 3, failed: 0, errors: [], requirements: 3, scenarios: s.build?.scenarios });
    expect(s.openspec?.specs.map((x) => x.id).sort()).toEqual(["cli", "core", "core/sync"]);
    expect(existsSync(join(out, "openspec", "specs", "core", "sync", "spec.md"))).toBe(true);

    const output = join(tmp("a1-gh"), "output");
    const stepSummary = join(tmp("a1-gh2"), "summary");
    process.env.GITHUB_OUTPUT = output;
    process.env.GITHUB_STEP_SUMMARY = stepSummary;
    publish(s, out);
    expect(readFileSync(output, "utf-8")).toBe(`name=${s.name}\n`);
    const written = JSON.parse(readFileSync(join(out, "openspec-artifact.json"), "utf-8")) as ArtifactSummary;
    expect(written).toMatchObject({ verdict: "ok", gate: "soft", validator: OPENSPEC_VALIDATOR, corpus: s.corpus });
    const readme = readFileSync(join(out, "README.md"), "utf-8");
    expect(readme).toContain("gate: `soft`");
    expect(readme).toContain(`\`${EXO}@${exoSha}\``);
    expect(readFileSync(stepSummary, "utf-8")).toBe(readme);
  });

  it("A2 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 the PINNED validator, run through npx as CI runs it, parses exactly what the build compiled", async () => {
    const { reqs, out } = corpus("a2");
    delete process.env.REQ_AUDIT_OPENSPEC_CMD;
    const s = await step(reqs, out, "hard");
    expect(s.problems).toEqual([]);
    expect(s.verdict).toBe("ok");
    expect(s.exitCode).toBe(0);
    expect(s.validator).toBe("@fission-ai/openspec@2.2.0");
    expect(s.openspec).toMatchObject({ specFiles: 3, failed: 0, errors: [], requirements: 3 });
    expect(s.openspec?.scenarios).toBe(s.build?.scenarios);
    expect(s.openspec?.specs.find((x) => x.id === "core/sync")?.scenarios).toBeGreaterThan(1);
  }, 240_000);

  it("A3 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a corpus the build refuses keeps a soft step green, warns, and the artifact carries the refusal report without a folder", async () => {
    const { reqs, out } = corpus("a3", { refuse: true });
    useStub();
    const s = await step(reqs, out, "soft");
    expect(s.verdict).toBe("refused");
    expect(s.exitCode).toBe(0);
    expect(s.openspec).toBeNull();
    expect(s.build?.refusals.map((r) => `${r.kind} ${r.subject}`)).toEqual([`no-section ${U2}`]);
    publish(s, out);
    expect(existsSync(join(out, "openspec"))).toBe(false);
    const readme = readFileSync(join(out, "README.md"), "utf-8");
    expect(readme).toContain("⚠️ OpenSpec artifact — refused (gate: `soft`)");
    expect(readme).toContain(`[no-section] ${U2}`);
  });

  it("A4 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 the same refusal under the hard gate blocks the step", async () => {
    const { reqs, out } = corpus("a4", { refuse: true });
    useStub();
    const s = await step(reqs, out, "hard");
    expect(s.verdict).toBe("refused");
    expect(s.exitCode).toBe(1);
    expect(s.build?.refusals.length).toBe(1);
  });

  it("A5 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a validator error after a successful build is red under the soft gate and names the error", async () => {
    const { reqs, out } = corpus("a5");
    useStub("error");
    const s = await step(reqs, out, "soft");
    expect(s.verdict).toBe("invalid");
    expect(s.exitCode).toBe(1);
    expect(s.openspec?.errors).toEqual([
      { spec: "cli", level: "ERROR", path: "requirements.0.scenarios", message: "Requirement must have at least one scenario" },
    ]);
    expect(s.problems.join("\n")).toContain("the validator failed 1 spec file(s), 1 error(s)");
  });

  it("A5c @req:ad69513f-4822-4ebe-9b32-fccf31536a61 an ERROR issue is red even on a spec the validator still marks valid", async () => {
    const { reqs, out } = corpus("a5e");
    useStub("error-only");
    const s = await step(reqs, out, "soft");
    expect(s.verdict).toBe("invalid");
    expect(s.exitCode).toBe(1);
    expect(s.problems).toEqual(["the validator failed 0 spec file(s), 1 error(s)"]);
  });

  it("A5b @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a spec the validator does not accept is red even without an ERROR issue; warnings alone pass", async () => {
    const failed = corpus("a5b");
    useStub("failed-only");
    const s = await step(failed.reqs, failed.out, "soft");
    expect(s.verdict).toBe("invalid");
    expect(s.exitCode).toBe(1);
    const warned = corpus("a5c");
    useStub("warn");
    const w = await step(warned.reqs, warned.out, "soft");
    expect(w.verdict).toBe("ok");
    expect(w.openspec?.warnings).toBe(3);
  });

  it("A6 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 OpenSpec parsing fewer requirements than were compiled is red in any gate", async () => {
    const { reqs, out } = corpus("a6");
    useStub("drop-requirement");
    const s = await step(reqs, out, "soft");
    expect(s.verdict).toBe("invalid");
    expect(s.exitCode).toBe(1);
    expect(s.problems).toContain("OpenSpec parsed 2 requirement(s), the build compiled 3");
  });

  it("A7 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 OpenSpec parsing fewer scenarios than the build printed is red in any gate", async () => {
    const { reqs, out } = corpus("a7");
    useStub("drop-scenario");
    const s = await step(reqs, out, "soft");
    expect(s.verdict).toBe("invalid");
    expect(s.exitCode).toBe(1);
    expect(s.problems).toEqual([`OpenSpec parsed ${(s.build?.scenarios ?? 0) - 1} scenario(s), the build printed ${s.build?.scenarios}`]);
  });

  it("A8 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 the validator seeing fewer spec files than the build wrote is red in any gate", async () => {
    const { reqs, out } = corpus("a8");
    useStub("drop-spec");
    const s = await step(reqs, out, "soft");
    expect(s.verdict).toBe("invalid");
    expect(s.exitCode).toBe(1);
    expect(s.problems).toEqual(["the validator saw 2 spec file(s), the build wrote 3"]);
  });

  it("A8b @req:ad69513f-4822-4ebe-9b32-fccf31536a61 OpenSpec naming other spec files than the build wrote, or listing a count its own show does not give, is red in any gate", async () => {
    const renamed = corpus("a8b");
    useStub("rename-spec");
    const r = await step(renamed.reqs, renamed.out, "soft");
    expect([r.verdict, r.exitCode]).toEqual(["invalid", 1]);
    expect(r.problems).toEqual(["OpenSpec lists spec(s) [cli-renamed, core, core/sync], the build wrote [cli, core, core/sync]"]);
    const off = corpus("a8c");
    useStub("list-count-off");
    const o = await step(off.reqs, off.out, "soft");
    expect([o.verdict, o.exitCode]).toEqual(["invalid", 1]);
    expect(o.problems).toEqual(["OpenSpec lists 2 requirement(s) in cli, shows 1"]);
  });

  const brokenValidator: [string, string, string][] = [
    ["A9", "crash", "the validator gave no JSON (exit 127)"],
    ["A9b", "garbage", "the validator gave no JSON (exit 0)"],
    ["A9c", "foreign-root-validate", "the validator judged /nonexistent/openspec-root"],
    ["A9d", "foreign-root-list", "`list --specs` read /nonexistent/openspec-root"],
    ["A9e", "exit-1-clean", "the validator exited 1 with no failed spec"],
    ["A9f", "list-exit-1", "`list --specs` exited 1"],
    ["A9g", "show-exit-1", "`show cli` exited 1"],
  ];
  for (const [axis, mode, problem] of brokenValidator) {
    it(`${axis} @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a validator that answers «${mode}» is a broken tool under the soft gate, named`, async () => {
      const { reqs, out } = corpus(`${axis}-${mode}`);
      useStub(mode);
      const s = await step(reqs, out, "soft");
      expect([s.verdict, s.exitCode]).toEqual(["broken", 2]);
      expect(s.problems).toEqual([expect.stringContaining(problem)]);
    });
  }

  it("A10 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a declared reqs assetspace that gave no requirement, or was not cloned, is a broken input under the soft gate", async () => {
    const empty = corpus("a10", { emptyEms: true });
    useStub();
    const s = await step(empty.reqs, empty.out, "soft");
    expect(s.verdict).toBe("broken");
    expect(s.exitCode).toBe(2);
    expect(s.problems.join("\n")).toMatch(/^input integrity: .*exoas-ems-reqs/);
    expect(s.build).toBeNull();

    const missing = corpus("a10b");
    rmSync(join(missing.reqs, EMS), { recursive: true, force: true });
    const m = await step(missing.reqs, missing.out, "soft");
    expect([m.verdict, m.exitCode, m.name]).toEqual(["broken", 2, null]);
    expect(m.problems.join("\n")).toContain("exoas-ems-reqs is not under");

    const none = corpus("a10c");
    const n = await buildArtifact({ reqs: none.reqs, out: none.out, gate: "soft", expect: [] });
    expect([n.verdict, n.exitCode, n.name]).toEqual(["broken", 2, null]);
    expect(n.problems).toEqual(["no declared reqs assetspace — an empty corpus list is a broken input"]);
  });

  const fake = (summary: unknown, code: number): string =>
    JSON.stringify([process.execPath, "-e", `process.stdout.write(${JSON.stringify(JSON.stringify(summary ?? ""))}); process.exit(${code})`, "--"]);
  const fakeBase = { written: true, activeRequirements: 3, requirements: 3, scenarios: 3, sections: 0, specs: [], refusals: [], error: null };
  const brokenBuild: [string, string, string, string, number, string][] = [
    ["A11", "a build with no output", fake(undefined, 2), "broken", 2, "the build gave no verdict (exit 2)"],
    ["A11b", "a summary with exit 3", fake(fakeBase, 3), "broken", 2, "the build gave no verdict (exit 3)"],
    ["A11c", "exit 1 without a refusal", fake({ ...fakeBase, written: false }, 1), "broken", 2, "the build exited 1 without naming a refusal"],
    ["A11d", "nothing compiled", fake({ ...fakeBase, activeRequirements: 0, requirements: 0, scenarios: 0 }, 0), "broken", 2, "the build compiled no requirement"],
    ["A11e", "another active count than the audit", fake({ ...fakeBase, activeRequirements: 2, requirements: 2 }, 0), "invalid", 1, "the build saw 2 active requirement(s), the audit of the same corpus 3"],
    ["A11f", "a partial build", fake({ ...fakeBase, requirements: 2 }, 0), "invalid", 1, "the build compiled 2 of 3 active requirement(s)"],
  ];
  for (const [axis, label, cmd, verdict, exitCode, problem] of brokenBuild) {
    it(`${axis} @req:ad69513f-4822-4ebe-9b32-fccf31536a61 ${label} is ${verdict} under the soft gate, named`, async () => {
      const { reqs, out } = corpus(axis);
      useStub();
      process.env.REQ_AUDIT_OPENSPEC_BUILD_CMD = cmd;
      const s = await step(reqs, out, "soft");
      expect([s.verdict, s.exitCode]).toEqual([verdict, exitCode]);
      expect(s.problems.some((p) => p.includes(problem))).toBe(true);
    });
  }

  it("A12 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 the shipped entry maps verdicts to exit codes and writes the artifact name for the upload", async () => {
    const ok = corpus("a12");
    const refused = corpus("a12r", { refuse: true });
    const output = join(tmp("a12-gh"), "output");
    const env = {
      ...process.env,
      REQ_AUDIT_OPENSPEC_CMD: JSON.stringify([process.execPath, STUB]),
      OPENSPEC_STUB_MODE: "faithful",
      GITHUB_OUTPUT: output,
    };
    const entry = (...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      run([TSX, ENTRY, ...args], { env, timeoutMs: 120_000 });

    const green = await entry("build", "--reqs", ok.reqs, "--out", ok.out, "--gate", "hard");
    expect(green.code).toBe(0);
    expect(green.stdout).toContain("✅ OpenSpec artifact: ok (gate hard, exit 0)");
    expect(readFileSync(output, "utf-8")).toMatch(/^name=openspec_exoas-exo-reqs-[0-9a-f]{12}_exoas-ems-reqs-[0-9a-f]{12}\n$/);

    const hard = await entry("build", "--reqs", refused.reqs, "--out", refused.out, "--gate", "hard");
    expect(hard.code).toBe(1);
    expect(hard.stderr).toContain("❌ OpenSpec artifact: refused (gate hard, exit 1)");

    const usage = await entry("build", "--reqs", ok.reqs, "--out", join(ok.root, "o2"), "--gate", "medium");
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain("--gate must be soft or hard");
    const typo = await entry("build", "--reqs", ok.reqs, "--out", join(ok.root, "o3"), "--gate", "soft", "--gtae", "x");
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("Unknown option: --gtae");
    const reused = await entry("build", "--reqs", ok.reqs, "--out", ok.out, "--gate", "soft");
    expect(reused.code).toBe(2);
    expect(reused.stderr).toContain("is not empty");
  }, 180_000);

  it("A13 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 requirements-trace runs the one shared step over its anonymous clones; the gate is set once; the validator version is pinned once", () => {
    const root = repoRoot();
    const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf-8");
    const job = ci.slice(ci.indexOf("\n  requirements-trace:"));
    const nextJob = job.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    const scope = nextJob === -1 ? job : job.slice(0, nextJob + 1);
    // the clone step is anonymous: plain https, no token, no secret
    const clone = scope.slice(scope.indexOf("- name: Clone reqs assetspaces"), scope.indexOf("- name: Run traceability audit"));
    expect(clone).toContain('"https://github.com/kitelev/$name.git"');
    expect(clone).not.toMatch(/secrets\.|token|@github\.com/i);
    // …and no token is persisted into the checkout's git config for it to pick up
    expect(scope).toMatch(/- name: Checkout\n\s+uses: actions\/checkout@v\d+\n\s+with:\n(?:\s+#[^\n]*\n)*\s+persist-credentials: false\n/);
    // the step runs the shared action over those clones, after the clone, even when the gate step is red
    const use = /- name: OpenSpec artifact[^\n]*\n(?:\s+#[^\n]*\n)*\s+if: (.+)\n\s+uses: \.\/\.github\/actions\/openspec-artifact\n\s+with:\n\s+reqs: \$\{\{ runner\.temp \}\}\/reqs\n/.exec(scope);
    expect(use).not.toBeNull();
    expect(use?.[1]).toBe("always() && steps.clone.outcome == 'success'");
    expect(scope).toMatch(/- name: Clone reqs assetspaces \(public\)\n\s+id: clone\n/);
    expect(scope.indexOf("id: clone")).toBeLessThan(scope.indexOf("uses: ./.github/actions/openspec-artifact"));

    const action = readFileSync(join(root, ".github", "actions", "openspec-artifact", "action.yml"), "utf-8");
    expect(action).toContain(
      'npx tsx packages/req-audit/src/openspec-artifact.ts build \\\n          --reqs "$REQS" --out "$RUNNER_TEMP/openspec-artifact" --gate "$OPENSPEC_GATE"',
    );
    expect(action).toMatch(/\n\s+if: always\(\) && steps\.build\.outputs\.name != ''\n\s+uses: actions\/upload-artifact@v\d+\n/);
    expect(action).toContain("name: ${{ steps.build.outputs.name }}");
    expect(action).toContain("path: ${{ runner.temp }}/openspec-artifact");
    expect(action).toContain("if-no-files-found: error");
    // ONE gate switch across the workflows and the action
    const gates = [ci, action, readFileSync(join(root, ".github", "workflows", "requirements-openspec.yml"), "utf-8")]
      .flatMap((text) => [...text.matchAll(/^\s+OPENSPEC_GATE: (\S+)$/gm)].map((m) => m[1]));
    expect(gates.length).toBe(1);
    expect(["soft", "hard"]).toContain(gates[0]);
    // the validator: pinned, and named nowhere else in the code under another version
    expect(OPENSPEC_VALIDATOR).toBe("@fission-ai/openspec@2.2.0");
    const src = readFileSync(join(root, "packages", "req-audit", "src", "openspecArtifact.ts"), "utf-8");
    expect([...src.matchAll(/@fission-ai\/openspec@[\w.-]+/g)].map((m) => m[0])).toEqual(["@fission-ai/openspec@2.2.0"]);
  });

  it("A14 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a local build's openspec/ at the repository root is ignored by git and absent from the tree", () => {
    const root = repoRoot();
    // The shipped .gitignore, judged by git itself in a scratch repository — the
    // check holds in a clone and in a copy without .git (the mutant driver's tree).
    const probe = tmp("a14");
    execFileSync("git", ["init", "-q", probe]);
    writeFileSync(join(probe, ".gitignore"), readFileSync(join(root, ".gitignore")));
    const res = spawnSync("git", ["-C", probe, "check-ignore", "openspec/specs/cli/spec.md", "openspec/README.md", "docs/openspec/specs/cli/spec.md", "docs/openspec.md"], {
      encoding: "utf-8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim().split("\n")).toEqual(["openspec/specs/cli/spec.md", "openspec/README.md"]);
    // Absent from the tree: the committed tree in a clone, the disk in a copy.
    if (existsSync(join(root, ".git"))) {
      expect(execFileSync("git", ["-C", root, "ls-files", "--", "openspec"], { encoding: "utf-8" })).toBe("");
    } else {
      expect(existsSync(join(root, "openspec"))).toBe(false);
    }
  });

  it("A15 @req:ad69513f-4822-4ebe-9b32-fccf31536a61 a broken run uploads under «-broken-<run>-<attempt>», so it never stands for a built state; ok, refused and invalid keep the state name", async () => {
    process.env.GITHUB_RUN_ID = "777";
    process.env.GITHUB_RUN_ATTEMPT = "2";
    const names: string[] = [];
    for (const [tag, mode, refuse] of [["a15b", "crash", false], ["a15o", "faithful", false], ["a15r", "faithful", true], ["a15i", "drop-scenario", false]] as const) {
      const { reqs, out } = corpus(tag, { refuse });
      useStub(mode);
      const s = await step(reqs, out, "soft");
      const output = join(tmp(`${tag}-gh`), "output");
      process.env.GITHUB_OUTPUT = output;
      publish(s, out);
      names.push(`${s.verdict} ${readFileSync(output, "utf-8").trim()} ${s.name}`);
      const written = JSON.parse(readFileSync(join(out, "openspec-artifact.json"), "utf-8")) as { artifact: string };
      expect(readFileSync(output, "utf-8")).toBe(`name=${written.artifact}\n`);
      expect(readFileSync(join(out, "README.md"), "utf-8")).toContain(`**Artifact:** \`${written.artifact}\``);
    }
    const [broken, ok, refused, invalid] = names.map((n) => n.split(" "));
    expect(broken[1]).toBe(`name=${broken[2]}-broken-777-2`);
    for (const v of [ok, refused, invalid]) expect(v[1]).toBe(`name=${v[2]}`);
    expect([broken[0], ok[0], refused[0], invalid[0]]).toEqual(["broken", "ok", "refused", "invalid"]);
  });
});

describe("the poll — a requirements edit yields a new artifact without a code edit — req 19b8d64c", () => {
  let server: Server;
  let api = "";
  let artifacts: unknown[] = [];
  let status = 200;
  const calls: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      calls.push(req.url ?? "");
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ total_count: artifacts.length, artifacts }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    api = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  /** Bare remotes named like the declared repos, from a fixture corpus. */
  function remotes(tag: string): { base: string; reqs: string } {
    const { root, reqs } = corpus(tag);
    const base = join(root, "remote");
    mkdirSync(base);
    for (const name of DECLARED_REQS_ASSETSPACES) {
      execFileSync("git", ["clone", "-q", "--bare", join(reqs, name), join(base, `${name}.git`)]);
    }
    return { base: `file://${base}/`, reqs };
  }

  it("P1 @req:19b8d64c-74f1-4004-8591-e019138d4da7 the poll keys on the HEAD of each DECLARED reqs repository read by git ls-remote, and the poll workflow repeats no list of its own", async () => {
    expect([...DECLARED_REQS_ASSETSPACES]).toEqual([EXO, EMS]);
    const { base, reqs } = remotes("p1");
    const heads = await remoteHeads(DECLARED_REQS_ASSETSPACES, base);
    expect(heads).toEqual(
      DECLARED_REQS_ASSETSPACES.map((assetspace) => ({ assetspace, sha: git(join(reqs, assetspace), "rev-parse", "HEAD").trim() })),
    );
    await expect(remoteHeads([...DECLARED_REQS_ASSETSPACES, "exoas-missing-reqs"], base)).rejects.toThrow(/exoas-missing-reqs/);
    await expect(remoteHeads([], base)).rejects.toThrow(/empty corpus list/);
    expect(() => artifactName([])).toThrow(/empty corpus list/);
    // an EMPTY repository answers ls-remote with exit 0 and no line: no sha is no key
    execFileSync("git", ["init", "-q", "--bare", join(base.replace("file://", ""), "exoas-empty-reqs.git")]);
    await expect(remoteHeads(["exoas-empty-reqs"], base)).rejects.toThrow(/exoas-empty-reqs\.git HEAD gave no sha/);

    const wf = readFileSync(join(repoRoot(), ".github", "workflows", "requirements-openspec.yml"), "utf-8");
    expect(wf.match(/exoas-[\w-]*reqs/g)).toBeNull();
    expect(wf).not.toMatch(/secrets\./);
  });

  it("P2 @req:19b8d64c-74f1-4004-8591-e019138d4da7 an unexpired artifact of the same name on main means already built; expired, another branch, another name or --force mean build", async () => {
    process.env.GITHUB_API_URL = api;
    process.env.GITHUB_REPOSITORY = "kitelev/exocortex";
    const name = "openspec_exoas-exo-reqs-aaaaaaaaaaaa_exoas-ems-reqs-bbbbbbbbbbbb";
    const run = { head_branch: "main", repository_id: 42, head_repository_id: 42 };
    const on = (over: Record<string, unknown>): unknown => ({ name, expired: false, workflow_run: run, ...over });
    status = 200;
    artifacts = [on({})];
    expect(await artifactOnMain(name)).toBe(true);
    expect(calls.at(-1)).toBe(`/repos/kitelev/exocortex/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`);
    artifacts = [on({ expired: true })];
    expect(await artifactOnMain(name)).toBe(false);
    artifacts = [on({ workflow_run: { ...run, head_branch: "feat/x" } })];
    expect(await artifactOnMain(name)).toBe(false);
    // a fork's main is not this repository's main
    artifacts = [on({ workflow_run: { ...run, head_repository_id: 7 } })];
    expect(await artifactOnMain(name)).toBe(false);
    artifacts = [on({ workflow_run: { head_branch: "main" } })];
    expect(await artifactOnMain(name)).toBe(false);
    artifacts = [on({ name: `${name}x` })];
    expect(await artifactOnMain(name)).toBe(false);
    status = 500;
    await expect(artifactOnMain(name)).rejects.toThrow(/HTTP 500/);
    status = 200;
  });

  it("P3 @req:19b8d64c-74f1-4004-8591-e019138d4da7 the shipped poll prints build=false for a state already built on main, and build=true for a new one or under --force", async () => {
    const { base } = remotes("p3");
    const heads = await remoteHeads(DECLARED_REQS_ASSETSPACES, base);
    const name = artifactName(heads);
    const env = { ...process.env, GITHUB_API_URL: api, GITHUB_REPOSITORY: "kitelev/exocortex", REQ_AUDIT_REQS_REMOTE_BASE: base };
    const poll = (...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      run([TSX, ENTRY, "poll", ...args], { env, timeoutMs: 120_000 });

    status = 200;
    artifacts = [{ name, expired: false, workflow_run: { head_branch: "main", repository_id: 1, head_repository_id: 1 } }];
    const seen = await poll();
    expect(seen.code).toBe(0);
    expect(seen.stdout).toBe(`name=${name}\nrepos=${DECLARED_REQS_ASSETSPACES.join(",")}\nbuild=false\n`);

    const before = calls.length;
    const forced = await poll("--force");
    expect(forced.stdout).toBe(`name=${name}\nrepos=${DECLARED_REQS_ASSETSPACES.join(",")}\nbuild=true\n`);
    expect(calls.length).toBe(before);

    const typo = await poll("--forse");
    expect(typo.code).toBe(2);
    expect(typo.stdout).toBe("");
    expect(typo.stderr).toContain("Unknown option: --forse");

    artifacts = [];
    const fresh = await poll();
    expect(fresh.stdout.split("\n")[2]).toBe("build=true");

    status = 500;
    const down = await poll();
    expect(down.code).toBe(2);
    expect(down.stdout).toBe("");
    status = 200;
  }, 120_000);

  it("P4 @req:19b8d64c-74f1-4004-8591-e019138d4da7 a new state is cloned and built by the same step, and the artifact name equals the key the poll computed", async () => {
    const { base } = remotes("p4");
    process.env.REQ_AUDIT_REQS_REMOTE_BASE = base;
    const key = artifactName(await remoteHeads(DECLARED_REQS_ASSETSPACES));
    const work = tmp("p4-work");
    await cloneCorpus(join(work, "reqs"), DECLARED_REQS_ASSETSPACES);
    expect(await localHeads(join(work, "reqs"), DECLARED_REQS_ASSETSPACES)).toEqual(await remoteHeads(DECLARED_REQS_ASSETSPACES));
    useStub();
    const s = await buildArtifact({ reqs: join(work, "reqs"), out: join(work, "artifact"), gate: "soft" });
    expect(s.verdict).toBe("ok");
    expect(s.name).toBe(key);
  });

  it("P5 @req:19b8d64c-74f1-4004-8591-e019138d4da7 the poll workflow runs every 15 minutes and by hand with force, and builds only when the poll says so, through the same action and anonymous clones", () => {
    const wf = readFileSync(join(repoRoot(), ".github", "workflows", "requirements-openspec.yml"), "utf-8");
    const cron = /schedule:\n\s+- cron: "([^"]+)"/.exec(wf)?.[1] ?? "";
    expect(cron.split(" ")[0].split(",").map(Number)).toEqual([7, 22, 37, 52]);
    expect(cron.split(" ").slice(1)).toEqual(["*", "*", "*", "*"]);
    expect(wf).toMatch(/workflow_dispatch:\n\s+inputs:\n\s+force:\n/);
    expect(wf).toContain('npx tsx packages/req-audit/src/openspec-artifact.ts poll "${args[@]}" >> "$GITHUB_OUTPUT"');
    expect(wf).toContain('if [ "$FORCE" = "true" ]; then args+=(--force); fi');
    const gated = [...wf.matchAll(/\n\s+if: steps\.poll\.outputs\.build == 'true'\n\s+(run|uses): ([^\n]+)/g)].map((m) => `${m[1]}: ${m[2]}`);
    expect(gated).toEqual([
      'run: npx tsx packages/req-audit/src/openspec-artifact.ts clone --to "$RUNNER_TEMP/reqs"',
      "uses: ./.github/actions/openspec-artifact",
    ]);
    expect(wf).toContain("reqs: ${{ runner.temp }}/reqs");
    expect(wf).toMatch(/uses: actions\/checkout@v\d+\n\s+with:\n(?:\s+#[^\n]*\n)*\s+persist-credentials: false\n/);
  });

  it("P7 @req:19b8d64c-74f1-4004-8591-e019138d4da7 ls-remote and clone carry no credential the surrounding git configuration holds — no persisted header, no credential helper", async () => {
    const requests: { url: string; headers: Record<string, unknown> }[] = [];
    const stand = createServer((req, res) => {
      requests.push({ url: req.url ?? "", headers: { ...req.headers } });
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="probe"' });
      res.end();
    });
    await new Promise<void>((done) => stand.listen(0, "127.0.0.1", done));
    const address = stand.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const base = `http://127.0.0.1:${address.port}/`;
    // What actions/checkout persists (an AUTHORIZATION extra header) and what a
    // credential helper hands out — from the environment config scope, which any
    // git command in this process tree inherits.
    Object.assign(process.env, {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: "X-Probe: persisted-token",
      GIT_CONFIG_KEY_1: "credential.helper",
      GIT_CONFIG_VALUE_1: "!f() { echo username=probe; echo password=helper-secret; }; f",
    });
    try {
      // canary: plain git under the same configuration DOES send both
      await run(["git", "ls-remote", `${base}canary.git`, "HEAD"], { cwd: tmpdir(), timeoutMs: 60_000 });
      const canary = requests.splice(0);
      expect(canary.some((r) => r.headers["x-probe"] === "persisted-token")).toBe(true);
      expect(canary.some((r) => typeof r.headers.authorization === "string")).toBe(true);

      await expect(remoteHeads([EXO], base)).rejects.toThrow(/gave no sha/);
      await expect(cloneCorpus(join(tmp("p7"), "reqs"), [EXO], base)).rejects.toThrow(/git clone/);
    } finally {
      await new Promise<void>((done) => stand.close(() => done()));
    }
    expect(requests.map((r) => r.url.split("?")[0])).toEqual([`/${EXO}.git/info/refs`, `/${EXO}.git/info/refs`]);
    for (const r of requests) {
      expect(r.headers["x-probe"]).toBeUndefined();
      expect(r.headers.authorization).toBeUndefined();
    }
  });

  it("P6 @req:19b8d64c-74f1-4004-8591-e019138d4da7 the poll's clones are anonymous: no credential prompt, a private or missing repository fails loudly", async () => {
    const { base } = remotes("p6");
    const work = tmp("p6-work");
    await expect(cloneCorpus(join(work, "reqs"), ["exoas-missing-reqs"], base)).rejects.toThrow(/git clone .*exoas-missing-reqs/);
    const src = readFileSync(join(repoRoot(), "packages", "req-audit", "src", "openspecArtifact.ts"), "utf-8");
    expect(src).toContain('export const REQS_REMOTE_BASE = "https://github.com/kitelev/";');
    expect(src).toContain('GIT_TERMINAL_PROMPT: "0"');
  });
});
