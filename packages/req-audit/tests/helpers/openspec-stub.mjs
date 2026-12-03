#!/usr/bin/env node
/**
 * A stand-in for `@fission-ai/openspec` 2.2.0 in the axes of the CI artifact
 * step (req ad69513f). It answers the three calls the step makes —
 * `validate --specs --json`, `list --specs --json`, `show <id> --type spec
 * --json` — in the JSON shapes the real 2.2.0 prints (captured 2026-12-03), and
 * it READS THE BUILT FILES to count requirements and scenarios: in `faithful`
 * mode it agrees with the build only when the build really wrote what it
 * printed. Other modes play one way the validator can disagree or break:
 *
 *   error           — validate: one ERROR on the first spec, exit 1
 *   error-only      — validate: one ERROR on the first spec that stays `valid`, exit 0
 *   failed-only     — validate: the first spec `valid: false`, no ERROR issue, exit 1
 *   warn            — validate: WARNINGs only (normal mode passes), exit 0
 *   drop-spec       — validate: the last spec file missing from items
 *   drop-requirement— list and show: the first spec lost its last requirement
 *   drop-scenario   — show: the first requirement lost its last scenario
 *   foreign-root-validate / foreign-root-list — that call reports another root folder
 *   rename-spec     — list and show call the first spec by another id
 *   list-count-off  — list: the first spec claims one requirement more than show gives
 *   garbage         — prints no JSON
 *   crash           — exits 127 with nothing on stdout
 *   exit-1-clean    — validate: nothing failed, yet exit 1
 *   list-exit-1 / show-exit-1 — that call prints its usual JSON, yet exits 1
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "fs";
import { join, relative } from "path";

const mode = process.env.OPENSPEC_STUB_MODE || "faithful";
const [command, ...args] = process.argv.slice(2);
const cwd = realpathSync(process.cwd());
const foreign = (call) => mode === `foreign-root-${call}`;
const root = (call) => ({ path: foreign(call) ? "/nonexistent/openspec-root" : cwd, source: "nearest" });

if (mode === "crash") {
  process.stderr.write("stub openspec: crashed\n");
  process.exit(127);
}
if (mode === "garbage") {
  process.stdout.write("openspec: something went wrong\n");
  process.exit(0);
}

function walk(dir, out) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name === "spec.md") out.push(p);
  }
  return out;
}

function specs() {
  const base = join(cwd, "openspec", "specs");
  return walk(base, [])
    .map((file) => {
      const id = relative(base, file).replace(/\/spec\.md$/, "");
      const text = readFileSync(file, "utf-8");
      const parts = text.split(/^### Requirement: /m).slice(1);
      const requirements = parts.map((part) => ({
        name: part.split("\n")[0],
        text: "",
        scenarios: part.split(/^#### Scenario: /m).slice(1).map((s) => ({ rawText: s.split("\n")[0] })),
      }));
      return { id, requirements };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const all = specs();
if (mode === "drop-requirement" && all.length > 0) all[0].requirements.pop();
if (mode === "drop-scenario" && all.length > 0 && all[0].requirements.length > 0) all[0].requirements[0].scenarios.pop();
if (mode === "rename-spec" && all.length > 0) all[0].id = `${all[0].id}-renamed`;

if (command === "validate") {
  let shown = all;
  if (mode === "drop-spec") shown = all.slice(0, -1);
  const items = shown.map((s) => ({ id: s.id, type: "spec", valid: true, issues: [], durationMs: 1 }));
  if (mode === "error" && items.length > 0) {
    items[0].valid = false;
    items[0].issues.push({ level: "ERROR", path: "requirements.0.scenarios", message: "Requirement must have at least one scenario" });
  }
  if (mode === "error-only" && items.length > 0) {
    items[0].issues.push({ level: "ERROR", path: "requirements.0", message: "Requirement text is empty" });
  }
  if (mode === "failed-only" && items.length > 0) items[0].valid = false;
  if (mode === "warn") {
    for (const item of items) {
      item.issues.push({ level: "WARNING", path: "requirements[0]", message: "Requirement must contain SHALL or MUST keyword" });
    }
  }
  const failed = items.filter((i) => !i.valid).length;
  print({
    items,
    summary: { totals: { items: items.length, passed: items.length - failed, failed }, byType: { spec: { items: items.length, passed: items.length - failed, failed } } },
    version: "1.0",
    root: root("validate"),
  });
  process.exit(failed > 0 || mode === "exit-1-clean" ? 1 : 0);
}
if (command === "list") {
  const listed = all.map((s) => ({ id: s.id, requirementCount: s.requirements.length }));
  if (mode === "list-count-off" && listed.length > 0) listed[0].requirementCount += 1;
  print({ specs: listed, root: root("list") });
  process.exit(mode === "list-exit-1" ? 1 : 0);
}
if (command === "show") {
  const s = all.find((x) => x.id === args[0]);
  if (!s) {
    process.stderr.write(`stub openspec: no spec ${args[0]}\n`);
    process.exit(1);
  }
  print({ id: s.id, title: s.id, overview: "", requirementCount: s.requirements.length, requirements: s.requirements, metadata: {}, root: root("show") });
  process.exit(mode === "show-exit-1" ? 1 : 0);
}
process.stderr.write(`stub openspec: unknown command ${command}\n`);
process.exit(2);
