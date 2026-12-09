#!/usr/bin/env node
/**
 * Guard: the literal `github.com` in code, ratcheted over a baseline of
 * (file → count) — req 7bc5b61e-8215-4eec-acae-49d6577b18a6, RFC abf58840 §Ч4
 * «Статический ратчет», AC1.
 *
 * WHY. The guarantee "no request to github.com" for a vault bound to a GitLab
 * host is held by CONFIGURATION (RFC abf58840, decision: no ban in the HTTP
 * layer): every address comes from the source's descriptor and its platform.
 * A `github.com` literal that appears in a NEW place of the code is the one way
 * that guarantee erodes without any test noticing — the spy of the AC1 chain
 * only sees the paths the chain happens to take.
 *
 * WHAT COUNTS. Occurrences of `github.com` (also written `github\.com` in a
 * regular expression or `github\\.com` in a string that becomes one) inside
 * string literals, template literal parts, regular expression literals and JSX
 * text of `packages/<p>/src/**\/*.{ts,tsx}` (no `.d.ts`). Comments do not count:
 * they send no request, and the corpus names GitHub in prose everywhere.
 * Parsed with the TypeScript compiler, so a literal is a literal and a comment
 * is a comment — no regex over source text.
 *
 * A RATCHET, not an invariant: the existing literals — the GitHub provider,
 * the onboarding and help texts, the host checks that compare against
 * github.com — are the baseline. A new file with the literal, or more of it in
 * a listed file, is red; FEWER than the baseline is red too, with the
 * instruction to shrink the baseline (`--update`), so the ratchet only ever
 * tightens and a stale line never hides a regression.
 *
 * Exit codes: 0 — clean; 1 — a violation (new / grown / shrunk-not-recorded);
 * 2 — broken (no file parsed, the baseline missing or unreadable).
 *
 *   node scripts/check-github-literal.mjs            # check
 *   node scripts/check-github-literal.mjs --update   # rewrite the baseline
 *   node scripts/check-github-literal.mjs --report   # print every counted file
 *
 * GITHUB_LITERAL_ROOT overrides the repository root (fixture trees in tests).
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = process.env.GITHUB_LITERAL_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = path.join(ROOT, "scripts/github-literal.baseline.json");
const LITERAL_RE = /github(?:\\\\|\\)?\.com/gi;
const args = new Set(process.argv.slice(2));

/** `packages/<p>/src/**\/*.{ts,tsx}`, no `.d.ts`, no node_modules — repo-relative, sorted. */
function sourceFiles() {
  const out = [];
  const pkgs = path.join(ROOT, "packages");
  let names = [];
  try {
    names = readdirSync(pkgs);
  } catch {
    return out;
  }
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === "node_modules") continue;
      const full = path.join(dir, e.name);
      // statSync follows links; a dangling one is skipped.
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  };
  for (const n of names.sort()) walk(path.join(pkgs, n, "src"));
  return out.sort();
}

const COUNTED = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.JsxText,
]);

/** Occurrences of the literal in the literal nodes of one file. */
function countFile(rel) {
  const text = readFileSync(path.join(ROOT, rel), "utf8");
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let n = 0;
  const visit = (node) => {
    if (COUNTED.has(node.kind)) {
      // The source spelling AND the value the literal stands for: an escape
      // ("github\x2ecom", "github\u002ecom") hides the literal from the first,
      // not from the second; the larger count, so a literal is never counted
      // twice (review r1 of PR #4715). A concatenation ("github" + ".com") is
      // an expression, not a literal — out of a static ratchet's reach.
      const raw = node.getText(sf);
      const cooked = typeof node.text === "string" ? node.text : "";
      n += Math.max((raw.match(LITERAL_RE) ?? []).length, (cooked.match(LITERAL_RE) ?? []).length);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

const files = sourceFiles();
if (files.length === 0) {
  console.error(`⛔ check-github-literal: no source file under ${ROOT}/packages/*/src — nothing judged (exit 2)`);
  process.exit(2);
}
const actual = {};
for (const rel of files) {
  const n = countFile(rel);
  if (n > 0) actual[rel] = n;
}
const total = Object.values(actual).reduce((a, b) => a + b, 0);

if (args.has("--update")) {
  const doc = {
    _doc: "Baseline of scripts/check-github-literal.mjs (req 7bc5b61e, RFC abf58840 §Ч4): file → occurrences of the literal github.com in string, template, regex literals and JSX text of packages/*/src. A ratchet: never grow it by hand; shrink it with --update.",
    files: Object.fromEntries(Object.keys(actual).sort().map((k) => [k, actual[k]])),
  };
  writeFileSync(BASELINE, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`check-github-literal: baseline written — ${Object.keys(actual).length} file(s), ${total} literal(s) over ${files.length} parsed file(s)`);
  process.exit(0);
}

let baseline;
try {
  baseline = JSON.parse(readFileSync(BASELINE, "utf8")).files;
} catch (e) {
  console.error(`⛔ check-github-literal: baseline ${path.relative(ROOT, BASELINE)} is missing or unreadable (${e.message}) — exit 2`);
  process.exit(2);
}
if (typeof baseline !== "object" || baseline === null || Array.isArray(baseline)) {
  console.error(`⛔ check-github-literal: baseline ${path.relative(ROOT, BASELINE)} has no "files" object — exit 2`);
  process.exit(2);
}

const grown = [];
const shrunk = [];
for (const [rel, n] of Object.entries(actual)) {
  const b = baseline[rel] ?? 0;
  if (n > b) grown.push(`${rel} → ${n} (baseline ${b})`);
  else if (n < b) shrunk.push(`${rel} → ${n} (baseline ${b})`);
}
for (const [rel, b] of Object.entries(baseline)) {
  if (!(rel in actual)) shrunk.push(`${rel} → 0 (baseline ${b})`);
}

if (args.has("--report")) {
  for (const rel of Object.keys(actual).sort()) console.log(`${rel} → ${actual[rel]}`);
}
console.log(
  `check-github-literal: parsed ${files.length} file(s) · literal github.com in ${Object.keys(actual).length} file(s), ${total} occurrence(s) · baseline ${Object.keys(baseline).length} file(s)`,
);
if (grown.length > 0) {
  console.error(`\n❌ check-github-literal: the literal github.com appeared in a new place (RFC abf58840 §Ч4 — an address comes from the source's platform, req 7bc5b61e):`);
  for (const g of grown) console.error(`   ⛔ ${g}`);
  console.error(`\n   Fix: derive the address from the platform (core platformApiBase / the descriptor), or — for a GitHub-only text — say why in the PR and grow the baseline consciously.`);
}
if (shrunk.length > 0) {
  console.error(`\n❌ check-github-literal: fewer literals than the baseline records — the ratchet must tighten:`);
  for (const s of shrunk) console.error(`   ⛔ ${s}`);
  console.error(`\n   Fix: node scripts/check-github-literal.mjs --update`);
}
if (grown.length > 0 || shrunk.length > 0) process.exit(1);
console.log("✅ check-github-literal: no new literal github.com in packages/*/src");
