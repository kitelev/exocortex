/**
 * The OpenSpec artifact of CI — RFC `5e1cd48e` §«Этап 1» (CI), T7 of project
 * `ee13a9c5`. Two requirements:
 *
 *  - `ad69513f-4822-4ebe-9b32-fccf31536a61` — the step of the
 *    `requirements-trace` job: build the folder with the T6 command, check it
 *    with the PINNED validator in its normal mode, cross-check the counts and
 *    leave everything in one directory that the workflow uploads;
 *  - `19b8d64c-74f1-4004-8591-e019138d4da7` — the poll: a requirements edit
 *    yields a new artifact without a code edit (cron every 15 min, early exit
 *    when the state of the corpus already has an artifact on main).
 *
 * Why the counts are cross-checked: the validator alone is green on an EMPTY
 * folder, and a scenario whose header has no steps silently drops out of
 * OpenSpec's own parse (RFC §«Чего проверка не ловит»). So the step compares
 * what OpenSpec itself parsed (requirements, scenarios, spec files) with what
 * the build printed and with `activeTotal` of the audit of the same corpus.
 *
 * Verdicts: `ok`; `refused` — the build named requirements it cannot compile
 * (red only under `--gate hard`); `invalid` — the build succeeded but the
 * validator or a count disagrees (red in any gate); `broken` — the tool or the
 * input is broken: a declared reqs assetspace gave no requirement, the build or
 * the validator did not run or printed what does not parse, the validator
 * judged another folder (red in any gate).
 *
 * Only public content reaches the artifact: CI clones the declared reqs
 * repositories anonymously over https, so a private repository cannot be read.
 */
import { spawn } from "child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { auditTraceability, DECLARED_REQS_ASSETSPACES, loadCorpus } from "./audit.js";

/** The validator, pinned. A version bump is a deliberate edit of this line. */
export const OPENSPEC_VALIDATOR = "@fission-ai/openspec@2.2.0";

/** Where the declared reqs assetspaces live; clones and `ls-remote` are anonymous. */
export const REQS_REMOTE_BASE = "https://github.com/kitelev/";

/** The artifact directory always carries this summary (next to `openspec/` when built). */
export const SUMMARY_FILE = "openspec-artifact.json";
export const README_FILE = "README.md";

export type Gate = "soft" | "hard";
export type Verdict = "ok" | "refused" | "invalid" | "broken";

export interface Head {
  assetspace: string;
  sha: string;
}

export interface Proc {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Spawn error (command not found, timeout) — the process gave no verdict. */
  error?: string;
}

interface BuildSpec {
  path: string;
  requirements: number;
  scenarios: number;
}

interface BuildRefusal {
  kind: string;
  subject: string;
  path: string;
  message: string;
}

interface BuildSummary {
  written: boolean;
  activeRequirements: number;
  requirements: number;
  scenarios: number;
  sections: number;
  specs: BuildSpec[];
  refusals: BuildRefusal[];
  error: string | null;
}

export interface ValidatorIssue {
  spec: string;
  level: string;
  path: string;
  message: string;
}

export interface ArtifactSummary {
  verdict: Verdict;
  gate: Gate;
  exitCode: number;
  name: string | null;
  validator: string;
  corpus: Head[];
  audit: { activeTotal: number; inputIntegrityViolation: string | null } | null;
  build: (Omit<BuildSummary, "error"> & { exitCode: number | null }) | null;
  openspec: {
    specFiles: number;
    passed: number;
    failed: number;
    errors: ValidatorIssue[];
    warnings: number;
    requirements: number;
    scenarios: number;
    specs: { id: string; requirements: number; scenarios: number }[];
  } | null;
  problems: string[];
}

/* ------------------------------------------------------------------ */
/* processes                                                           */
/* ------------------------------------------------------------------ */

/** Run a command; collect stdout/stderr as bytes and decode once (no split characters). */
export function run(
  argv: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<Proc> {
  return new Promise((resolvePromise) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (proc: Proc): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(proc);
    };
    const child = spawn(argv[0], argv.slice(1), {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout: Buffer.concat(out).toString("utf-8"), stderr: Buffer.concat(err).toString("utf-8"), error: `timed out after ${options.timeoutMs} ms` });
    }, options.timeoutMs ?? 300_000);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => finish({ code: null, stdout: "", stderr: "", error: error.message }));
    child.on("close", (code) =>
      finish({ code, stdout: Buffer.concat(out).toString("utf-8"), stderr: Buffer.concat(err).toString("utf-8") }),
    );
  });
}

/** A command prefix from a JSON array in the environment — the test seam; production uses the default. */
function commandFromEnv(variable: string, fallback: string[]): string[] {
  const raw = process.env[variable];
  if (raw === undefined || raw === "") return fallback;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((p) => typeof p === "string")) {
    throw new Error(`${variable} must be a JSON array of strings`);
  }
  return parsed as string[];
}

/** The repository root: the nearest ancestor of cwd that carries the req-audit CLI. */
export function repoRoot(from = process.cwd()): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, "packages", "req-audit", "src", "cli.ts"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`packages/req-audit/src/cli.ts not found above ${from}`);
    dir = parent;
  }
}

/** The T6 build command — `requirements-audit openspec` run through tsx, as CI runs the audit. */
function buildCommand(): string[] {
  const root = repoRoot();
  return commandFromEnv("REQ_AUDIT_OPENSPEC_BUILD_CMD", [
    join(root, "node_modules", ".bin", "tsx"),
    join(root, "packages", "req-audit", "src", "cli.ts"),
    "openspec",
  ]);
}

function validatorCommand(): string[] {
  return commandFromEnv("REQ_AUDIT_OPENSPEC_CMD", ["npx", "-y", OPENSPEC_VALIDATOR]);
}

/** OpenSpec sends no telemetry and checks for no update from CI or from a test. */
function validatorEnv(): NodeJS.ProcessEnv {
  return { ...process.env, DO_NOT_TRACK: "1", OPENSPEC_TELEMETRY: "0", OPENSPEC_NO_UPDATE_CHECK: "1" };
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" };
}

/**
 * A git command that talks to a remote ANONYMOUSLY. Git adds credentials from
 * any configuration it reads — an extra header (actions/checkout persists
 * `http.https://github.com/.extraheader` = `AUTHORIZATION: basic …` in the
 * checkout's LOCAL config, keyed by URL), a credential helper, a URL-keyed
 * setting in the GLOBAL config — and a `-c` reset does not reach a URL-keyed
 * key. So the command reads no configuration at all:
 *  - every `GIT_*` variable of the caller is dropped: no `GIT_CONFIG_COUNT` /
 *    `GIT_CONFIG_KEY_*` / `GIT_CONFIG_PARAMETERS`, no `GIT_DIR` naming a repo;
 *  - the global config is `/dev/null` (both `~/.gitconfig` and the XDG file);
 *  - the system config is off (defensive: no axis may write `/etc/gitconfig`);
 *  - it runs in a fresh empty directory with `GIT_CEILING_DIRECTORIES` at its
 *    parent, so no enclosing repository is discovered — not the cwd of the
 *    caller, not a repository the temp directory happens to live in;
 *  - the credential prompt is off.
 */
let gitHome: { base: string; dir: string } | null = null;

function anonymousGit(args: string[]): [string[], { cwd: string; env: NodeJS.ProcessEnv }] {
  const base = tmpdir();
  if (gitHome === null || gitHome.base !== base || !existsSync(gitHome.dir)) {
    gitHome = { base, dir: mkdtempSync(join(base, "openspec-git-")) };
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: dirname(gitHome.dir),
  });
  return [["git", ...args], { cwd: gitHome.dir, env }];
}

/** An empty list of reqs repositories is a broken input, never the state «openspec». */
function requireNames(names: readonly string[]): void {
  if (names.length === 0) throw new Error("no declared reqs assetspace — an empty corpus list is a broken input");
}

/* ------------------------------------------------------------------ */
/* the state of the corpus                                             */
/* ------------------------------------------------------------------ */

const SHA_RE = /^[0-9a-f]{40}$/;

/** The artifact name of a corpus state — one `_<assetspace>-<sha12>` per declared repository, in declared order. */
export function artifactName(heads: readonly Head[]): string {
  if (heads.length === 0) throw new Error("no declared reqs assetspace — an empty corpus list is a broken input");
  return `openspec${heads.map((h) => `_${h.assetspace}-${h.sha.slice(0, 12)}`).join("")}`;
}

/** HEAD of each declared assetspace as cloned under `reqs`. */
export async function localHeads(reqs: string, names: readonly string[]): Promise<Head[]> {
  requireNames(names);
  const heads: Head[] = [];
  for (const assetspace of names) {
    const dir = join(reqs, assetspace);
    if (!existsSync(dir)) throw new Error(`declared reqs assetspace ${assetspace} is not under ${reqs}`);
    const res = await run(["git", "-C", dir, "rev-parse", "HEAD"], { env: gitEnv(), timeoutMs: 30_000 });
    const sha = res.stdout.trim();
    if (res.code !== 0 || !SHA_RE.test(sha)) {
      throw new Error(`${dir} is not a git clone (git rev-parse HEAD: ${res.error ?? res.stderr.trim()})`);
    }
    heads.push({ assetspace, sha });
  }
  return heads;
}

/** HEAD of each declared assetspace on the remote — `git ls-remote`, anonymous. */
export async function remoteHeads(names: readonly string[], base = remoteBase()): Promise<Head[]> {
  requireNames(names);
  const heads: Head[] = [];
  for (const assetspace of names) {
    const url = `${base}${assetspace}.git`;
    const [argv, where] = anonymousGit(["ls-remote", url, "HEAD"]);
    const res = await run(argv, { ...where, timeoutMs: 60_000 });
    const sha = res.stdout.split("\t")[0].trim();
    if (res.code !== 0 || !SHA_RE.test(sha)) {
      throw new Error(`git ls-remote ${url} HEAD gave no sha (${res.error ?? res.stderr.trim()})`);
    }
    heads.push({ assetspace, sha });
  }
  return heads;
}

/** Shallow anonymous clones of the declared assetspaces into `to/<assetspace>`. */
export async function cloneCorpus(to: string, names: readonly string[], base = remoteBase()): Promise<void> {
  requireNames(names);
  mkdirSync(to, { recursive: true });
  for (const assetspace of names) {
    const url = `${base}${assetspace}.git`;
    const [argv, where] = anonymousGit(["clone", "--quiet", "--depth", "1", url, join(resolve(to), assetspace)]);
    const res = await run(argv, { ...where, timeoutMs: 180_000 });
    if (res.code !== 0) throw new Error(`git clone ${url} failed: ${res.error ?? res.stderr.trim()}`);
  }
}

function remoteBase(): string {
  return process.env.REQ_AUDIT_REQS_REMOTE_BASE || REQS_REMOTE_BASE;
}

/**
 * True when main already has an unexpired artifact of this exact name — the
 * state of the corpus was built (by the poll or by `requirements-trace` on a
 * push to main). Reads the Actions API of `GITHUB_REPOSITORY`. «Main» is the
 * branch of THIS repository: a fork's `main` (`head_repository_id` ≠
 * `repository_id`) does not count. A broken run never uploads under the state
 * name (see {@link uploadName}), so it never counts either.
 */
export async function artifactOnMain(name: string): Promise<boolean> {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const url = `${api}/repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`;
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`GET ${url} → HTTP ${response.status}`);
  const body = (await response.json()) as {
    artifacts?: {
      name?: string;
      expired?: boolean;
      workflow_run?: { head_branch?: string | null; repository_id?: number; head_repository_id?: number };
    }[];
  };
  if (!Array.isArray(body.artifacts)) throw new Error(`GET ${url} → no artifacts array`);
  return body.artifacts.some(
    (a) =>
      a.name === name &&
      a.expired === false &&
      a.workflow_run?.head_branch === "main" &&
      typeof a.workflow_run.repository_id === "number" &&
      a.workflow_run.head_repository_id === a.workflow_run.repository_id,
  );
}

/* ------------------------------------------------------------------ */
/* the build step                                                      */
/* ------------------------------------------------------------------ */

export interface BuildOptions {
  reqs: string;
  out: string;
  gate: Gate;
  expect?: readonly string[];
}

function parseJson(text: string): unknown {
  return JSON.parse(text.trim());
}

function isBuildSummary(v: unknown): v is BuildSummary {
  const s = v as BuildSummary;
  return (
    typeof s === "object" && s !== null &&
    typeof s.written === "boolean" && typeof s.activeRequirements === "number" &&
    typeof s.requirements === "number" && typeof s.scenarios === "number" &&
    typeof s.sections === "number" && Array.isArray(s.specs) && Array.isArray(s.refusals)
  );
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** The spec id OpenSpec gives a build spec — its folder (`specs/core/sync/spec.md` → `core/sync`). */
function specId(path: string): string {
  return path.replace(/^specs\//, "").replace(/\/spec\.md$/, "");
}

function rootPath(v: unknown): string | null {
  const root = (v as { root?: { path?: unknown } }).root;
  return root && typeof root.path === "string" ? root.path : null;
}

/**
 * The step: audit floor → T6 build → pinned validator → count cross-check →
 * summary in `out`. Returns the summary; `summary.exitCode` is the step's exit.
 */
export async function buildArtifact(options: BuildOptions): Promise<ArtifactSummary> {
  const summary = await evaluateArtifact(options);
  summary.exitCode = exitCodeOf(summary.verdict, summary.gate);
  return summary;
}

async function evaluateArtifact(options: BuildOptions): Promise<ArtifactSummary> {
  const expectNames = options.expect ?? DECLARED_REQS_ASSETSPACES;
  const out = resolve(options.out);
  const summary: ArtifactSummary = {
    verdict: "broken",
    gate: options.gate,
    exitCode: 2,
    name: null,
    validator: OPENSPEC_VALIDATOR,
    corpus: [],
    audit: null,
    build: null,
    openspec: null,
    problems: [],
  };
  const broken = (problem: string): ArtifactSummary => {
    summary.verdict = "broken";
    summary.problems.push(problem);
    return summary;
  };

  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length > 0) return broken(`${out} is not empty — the artifact never mixes with an earlier one`);

  try {
    summary.corpus = await localHeads(options.reqs, expectNames);
  } catch (error) {
    return broken((error as Error).message);
  }
  summary.name = artifactName(summary.corpus);

  // The audit of the same corpus: the per-assetspace floor and `activeTotal`.
  const corpus = await loadCorpus(resolve(options.reqs));
  const audit = auditTraceability(corpus.requirements, [], {
    expectedAssetspaces: expectNames,
    droppedAssets: corpus.dropped,
  });
  summary.audit = { activeTotal: audit.activeTotal, inputIntegrityViolation: audit.inputIntegrityViolation };
  if (audit.inputIntegrityViolation) return broken(`input integrity: ${audit.inputIntegrityViolation}`);

  // The T6 command.
  const built = await run([...buildCommand(), "--reqs", resolve(options.reqs), "--out", out, "--output", "json"], {
    timeoutMs: 300_000,
  });
  let parsed: unknown;
  try {
    parsed = parseJson(built.stdout);
  } catch {
    parsed = undefined;
  }
  if ((built.code !== 0 && built.code !== 1) || !isBuildSummary(parsed)) {
    return broken(
      `the build gave no verdict (exit ${built.code ?? built.error}): ${(built.stderr || built.stdout).trim().slice(0, 500)}`,
    );
  }
  summary.build = {
    exitCode: built.code,
    written: parsed.written,
    activeRequirements: parsed.activeRequirements,
    requirements: parsed.requirements,
    scenarios: parsed.scenarios,
    sections: parsed.sections,
    specs: parsed.specs,
    refusals: parsed.refusals,
  };

  if (built.code === 1) {
    summary.verdict = "refused";
    if (parsed.refusals.length === 0) return broken("the build exited 1 without naming a refusal");
    return summary;
  }
  if (parsed.requirements === 0) return broken("the build compiled no requirement");
  if (parsed.activeRequirements !== audit.activeTotal) {
    summary.problems.push(
      `the build saw ${parsed.activeRequirements} active requirement(s), the audit of the same corpus ${audit.activeTotal}`,
    );
  }
  if (parsed.requirements !== parsed.activeRequirements) {
    summary.problems.push(`the build compiled ${parsed.requirements} of ${parsed.activeRequirements} active requirement(s)`);
  }

  // The pinned validator, normal mode.
  const validator = validatorCommand();
  const env = validatorEnv();
  const validate = await run([...validator, "validate", "--specs", "--json", "--no-interactive"], { cwd: out, env });
  let v: unknown;
  try {
    v = parseJson(validate.stdout);
  } catch {
    return broken(
      `the validator gave no JSON (exit ${validate.code ?? validate.error}): ${(validate.stderr || validate.stdout).trim().slice(0, 500)}`,
    );
  }
  const vRoot = rootPath(v);
  if (vRoot === null || !samePath(vRoot, out)) return broken(`the validator judged ${vRoot ?? "no folder"}, not ${out}`);
  const items = (v as { items?: { id?: string; valid?: boolean; issues?: { level?: string; path?: string; message?: string }[] }[] }).items;
  const totals = (v as { summary?: { totals?: { items?: number; passed?: number; failed?: number } } }).summary?.totals;
  if (!Array.isArray(items) || !totals || typeof totals.items !== "number" || typeof totals.failed !== "number") {
    return broken("the validator JSON has no items or summary.totals");
  }
  const errors: ValidatorIssue[] = [];
  let warnings = 0;
  for (const item of items) {
    for (const issue of item.issues ?? []) {
      if (issue.level === "ERROR") {
        errors.push({ spec: String(item.id), level: "ERROR", path: String(issue.path ?? ""), message: String(issue.message ?? "") });
      } else if (issue.level === "WARNING") warnings += 1;
    }
  }
  summary.openspec = {
    specFiles: totals.items,
    passed: totals.passed ?? 0,
    failed: totals.failed,
    errors,
    warnings,
    requirements: 0,
    scenarios: 0,
    specs: [],
  };
  if (validate.code !== 0 && totals.failed === 0 && errors.length === 0) {
    return broken(`the validator exited ${validate.code ?? validate.error} with no failed spec`);
  }
  if (totals.failed > 0 || errors.length > 0) {
    summary.problems.push(`the validator failed ${totals.failed} spec file(s), ${errors.length} error(s)`);
  }
  if (totals.items !== parsed.sections) {
    summary.problems.push(`the validator saw ${totals.items} spec file(s), the build wrote ${parsed.sections}`);
  }

  // What OpenSpec itself parsed: requirements per spec, then scenarios per spec.
  const list = await run([...validator, "list", "--specs", "--json"], { cwd: out, env });
  let l: unknown;
  try {
    l = parseJson(list.stdout);
  } catch {
    return broken(`\`list --specs\` gave no JSON (exit ${list.code ?? list.error})`);
  }
  const listRoot = rootPath(l);
  if (listRoot === null || !samePath(listRoot, out)) return broken(`\`list --specs\` read ${listRoot ?? "no folder"}, not ${out}`);
  const listed = (l as { specs?: { id?: unknown; requirementCount?: unknown }[] }).specs;
  if (list.code !== 0) return broken(`\`list --specs\` exited ${list.code ?? list.error}`);
  if (!Array.isArray(listed)) return broken("`list --specs` gave no specs array");
  const expectedIds = parsed.specs.map((s) => specId(s.path)).sort();
  const listedIds = listed.map((s) => String(s.id)).sort();
  if (JSON.stringify(expectedIds) !== JSON.stringify(listedIds)) {
    summary.problems.push(`OpenSpec lists spec(s) [${listedIds.join(", ")}], the build wrote [${expectedIds.join(", ")}]`);
  }
  for (const s of listed) {
    const id = String(s.id);
    const show = await run([...validator, "show", id, "--type", "spec", "--json", "--no-interactive"], { cwd: out, env });
    let sh: unknown;
    try {
      sh = parseJson(show.stdout);
    } catch {
      return broken(`\`show ${id}\` gave no JSON (exit ${show.code ?? show.error})`);
    }
    const reqs = (sh as { requirements?: { scenarios?: unknown[] }[] }).requirements;
    if (show.code !== 0) return broken(`\`show ${id}\` exited ${show.code ?? show.error}`);
    if (!Array.isArray(reqs)) return broken(`\`show ${id}\` gave no requirements array`);
    const scenarios = reqs.reduce((n, r) => n + (Array.isArray(r.scenarios) ? r.scenarios.length : 0), 0);
    summary.openspec.specs.push({ id, requirements: reqs.length, scenarios });
    summary.openspec.requirements += reqs.length;
    summary.openspec.scenarios += scenarios;
    if (typeof s.requirementCount === "number" && s.requirementCount !== reqs.length) {
      summary.problems.push(`OpenSpec lists ${s.requirementCount} requirement(s) in ${id}, shows ${reqs.length}`);
    }
  }
  if (summary.openspec.requirements !== parsed.requirements) {
    summary.problems.push(
      `OpenSpec parsed ${summary.openspec.requirements} requirement(s), the build compiled ${parsed.requirements}`,
    );
  }
  if (summary.openspec.scenarios !== parsed.scenarios) {
    summary.problems.push(`OpenSpec parsed ${summary.openspec.scenarios} scenario(s), the build printed ${parsed.scenarios}`);
  }

  summary.verdict = summary.problems.length > 0 ? "invalid" : "ok";
  return summary;
}

/** The exit code of the step for a verdict under a gate. */
export function exitCodeOf(verdict: Verdict, gate: Gate): number {
  if (verdict === "ok") return 0;
  if (verdict === "refused") return gate === "hard" ? 1 : 0;
  if (verdict === "invalid") return 1;
  return 2;
}

/* ------------------------------------------------------------------ */
/* report                                                              */
/* ------------------------------------------------------------------ */

const REFUSALS_IN_README = 40;

export function renderReport(s: ArtifactSummary): string {
  const icon = s.exitCode !== 0 ? "❌" : s.verdict === "ok" ? "✅" : "⚠️";
  const lines = [
    `## ${icon} OpenSpec artifact — ${s.verdict} (gate: \`${s.gate}\`)`,
    "",
    `- **Artifact:** \`${uploadName(s) ?? "—"}\``,
    `- **Validator:** \`${s.validator}\`, normal mode`,
    `- **Corpus:** ${s.corpus.length > 0 ? s.corpus.map((h) => `\`${h.assetspace}@${h.sha}\``).join(", ") : "—"}`,
  ];
  if (s.audit) lines.push(`- **Active requirements (req-audit):** ${s.audit.activeTotal}`);
  if (s.build) {
    lines.push(
      `- **Build:** exit ${s.build.exitCode}; ${s.build.requirements} of ${s.build.activeRequirements} compiled into ${s.build.sections} spec file(s), ${s.build.scenarios} scenario(s)`,
    );
  }
  if (s.openspec) {
    lines.push(
      `- **OpenSpec parse:** ${s.openspec.specFiles} spec file(s), ${s.openspec.failed} failed, ${s.openspec.errors.length} error(s), ${s.openspec.warnings} warning(s); ${s.openspec.requirements} requirement(s), ${s.openspec.scenarios} scenario(s)`,
    );
  }
  if (s.problems.length > 0) {
    lines.push("", "### Problems", "", ...s.problems.map((p) => `- ${p}`));
  }
  if (s.openspec && s.openspec.errors.length > 0) {
    lines.push("", "### Validator errors", "", ...s.openspec.errors.slice(0, 50).map((e) => `- \`${e.spec}\` ${e.path}: ${e.message.split("\n")[0]}`));
  }
  if (s.verdict === "refused" && s.build) {
    const byKind = new Map<string, number>();
    for (const r of s.build.refusals) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
    lines.push(
      "",
      `### Build refused — ${s.build.refusals.length} problem(s)`,
      "",
      s.gate === "soft"
        ? "Gate `soft`: the step stays green until the corpus can be compiled; flip `OPENSPEC_GATE` to `hard` once it can."
        : "Gate `hard`: an uncompilable requirement blocks the step.",
      "",
      "| kind | count |",
      "| --- | --- |",
      ...[...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `| \`${k}\` | ${n} |`),
      "",
      ...s.build.refusals.slice(0, REFUSALS_IN_README).map((r) => `- [${r.kind}] ${r.subject} (${r.path}): ${r.message}`),
    );
    if (s.build.refusals.length > REFUSALS_IN_README) {
      lines.push(`- … ${s.build.refusals.length - REFUSALS_IN_README} more in \`${SUMMARY_FILE}\``);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Write the summary and the README into the artifact directory; publish name and report to Actions. */
/**
 * The name the artifact is uploaded under: the state name, except for a BROKEN
 * run — that one carries `-broken-<run>-<attempt>`, so the poll does not read a
 * transient tool failure (npm down, a validator that did not start) as «this
 * state is built» and keeps retrying it. `refused` and `invalid` are verdicts
 * about the state itself and keep the state name.
 */
export function uploadName(s: ArtifactSummary): string | null {
  if (s.name === null) return null;
  if (s.verdict !== "broken") return s.name;
  return `${s.name}-broken-${process.env.GITHUB_RUN_ID || "local"}-${process.env.GITHUB_RUN_ATTEMPT || "1"}`;
}

export function publish(s: ArtifactSummary, out: string): void {
  const report = renderReport(s);
  if (existsSync(out) && s.name !== null) {
    writeFileSync(join(out, SUMMARY_FILE), `${JSON.stringify({ ...s, artifact: uploadName(s) }, null, 2)}\n`, "utf-8");
    writeFileSync(join(out, README_FILE), report, "utf-8");
  }
  const upload = uploadName(s);
  if (process.env.GITHUB_OUTPUT && upload !== null) appendFileSync(process.env.GITHUB_OUTPUT, `name=${upload}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}
