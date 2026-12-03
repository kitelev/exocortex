#!/usr/bin/env node
/**
 * check-bundled-audit.mjs — a high advisory on code bundled into the published CLI fails the
 * `npm-audit-exocortex` job, even though that code is declared as a development dependency.
 *
 * ⚠ That job is NOT in branch protection's required set, and since #4488 Auto Release gates on the
 * required set only — so a red here (like a red `npm audit --omit=dev` step beside it) marks the
 * commit red and does NOT stop a release. This step restores the audit's COVERAGE of the bundled
 * code; whether the audit job should block releases is a separate branch-protection decision.
 *
 * RFC f4218cfc (stage 2) · req 4eaceacd-c639-47d5-b11d-d90dfb5e43a7.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 * `packages/cli` is bundled by esbuild and declares no runtime dependencies (stage 1). npm derives
 * the `dev` flag of a lockfile node from the dependency graph, so the packages esbuild copies into
 * `dist/index.js` (ora, commander, fs-extra, glob, js-yaml and their chains) are now `dev: true`
 * in the ROOT lock — and the job's `npm audit --omit=dev --audit-level=high` step no longer sees
 * them. Without this step, moving the declarations would narrow the audit by exactly the code we
 * ship. This step puts that code back under the same "high or critical turns the job red" rule,
 * keyed on WHAT IS BUNDLED rather than on how it is declared.
 *
 * ── Inputs, both derived — none hand-written ─────────────────────────────────
 *   · packages/cli/dist/bundled-packages.json — written by the CLI build from the esbuild
 *     metafile; each entry carries the lockfile path (`node_modules/ora`, `packages/cli/node_modules/glob`).
 *   · `npm audit --json` run in the repository ROOT, i.e. over `package-lock.json` — the lock
 *     `npm ci` installs from, which is the tree esbuild bundles. (A per-package lock would be a
 *     phantom: nothing installs from it.) No `--omit=dev`: the bundled nodes are dev now.
 * A finding blocks when one of the vulnerability's lockfile `nodes` is a bundled `lockPath` AND one
 * of its OWN advisories (a `via` object, not a carrier name) is high or critical AND that
 * advisory's vulnerable range contains the BUNDLED copy's version. npm groups every copy of a
 * name under one entry, so without the range test a high advisory on an old nested copy would be
 * pinned on the bundled one (a false red that skips a release). A range npm gives us but semver
 * cannot read blocks — the uncertain case fails closed.
 *
 * ⚠ What "bundled" covers: the packages esbuild resolved as separate modules (the metafile). A
 * package that ships its own dependencies pre-bundled inside its dist file (glob 14's
 * `index.min.js` inlines minimatch, brace-expansion, path-scurry and minipass) is judged under
 * that package's own entry only — the copies it inlined are not lockfile nodes of ours.
 *
 * Usage:  node scripts/check-bundled-audit.mjs [--root <dir>] [--bundled <file>]
 * Exit:   0 no high/critical advisory on a bundled node
 *         1 at least one — each is named
 *         2 the advisory endpoint failed (transient) — retryable, never reported as clean
 *         3 an input is missing or unreadable — not retryable, never reported as clean
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
};
const ROOT = resolve(arg("--root") ?? join(HERE, ".."));
const BUNDLED = resolve(arg("--bundled") ?? join(ROOT, "packages/cli/dist/bundled-packages.json"));
const TAG = "check-bundled-audit";
const BLOCKING = new Set(["high", "critical"]);

/** Same transient markers the audit step and the Dependabot ratchet retry on (ticket 60958576). */
const TRANSIENT =
  /audit endpoint returned an error|npm warn audit [45][0-9][0-9] |Bad Request|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up/i;

function stop(code, lines) {
  for (const l of lines) console.error(l);
  process.exit(code);
}

// Loaded dynamically so that a tree without node_modules is a broken input (rc 3), not an
// uncaught ERR_MODULE_NOT_FOUND that exits 1 and reads like a found advisory.
let semver;
try {
  semver = (await import("semver")).default;
} catch (err) {
  stop(3, [`⛔ ${TAG}: NOT JUDGED — cannot load semver (run npm ci first): ${err.message}`]);
}

// ── the bundled list ──────────────────────────────────────────────────────────
let bundled;
try {
  bundled = JSON.parse(readFileSync(BUNDLED, "utf8"));
} catch (err) {
  stop(3, [
    `⛔ ${TAG}: NOT JUDGED — cannot read the bundled list ${BUNDLED}: ${err.message}`,
    "   Build the CLI first (npm run build -w @kitelev/exocortex-cli); the list is derived from its metafile.",
  ]);
}
const entries = Array.isArray(bundled?.packages) ? bundled.packages : [];
if (entries.length === 0) {
  stop(3, [
    `⛔ ${TAG}: NOT JUDGED — ${BUNDLED} lists no bundled package.`,
    "   An empty list would make every advisory 'not bundled'; that is a broken input, not a clean result.",
  ]);
}

// ⛔ Every entry must name a node of the lock being audited. A path that is not a lock key (a
// list built from a symlinked node_modules resolves to `../../…` paths outside the repo) would
// match no advisory and read as clean — the gate would pass without judging anything.
let lockPackages;
try {
  lockPackages = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")).packages ?? {};
} catch (err) {
  stop(3, [`⛔ ${TAG}: NOT JUDGED — cannot read ${join(ROOT, "package-lock.json")}: ${err.message}`]);
}
const unknown = entries.filter(
  (p) => typeof p?.lockPath !== "string" || !Object.prototype.hasOwnProperty.call(lockPackages, p.lockPath),
);
if (unknown.length > 0) {
  stop(3, [
    `⛔ ${TAG}: NOT JUDGED — ${unknown.length} bundled entr(y/ies) name no node of the root lock:`,
    ...unknown.slice(0, 10).map((p) => `   ⛔ ${p?.name ?? "?"} → ${p?.lockPath ?? "(no lockPath)"}`),
    "   Rebuild the CLI from a tree installed with `npm ci` (not a symlinked node_modules).",
  ]);
}
const byLockPath = new Map(entries.map((p) => [p.lockPath, p]));

// ── the audit of the root lock ────────────────────────────────────────────────
let raw = "";
try {
  // `--include=dev` is explicit: an inherited `omit=dev` (NODE_ENV=production, npm_config_omit,
  // an .npmrc) would otherwise drop exactly the nodes this script exists to judge.
  raw = execFileSync("npm", ["audit", "--json", "--include=dev"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (err) {
  // `npm audit` exits 1 when it finds advisories — that is a result, not a failure.
  raw = String(err.stdout ?? "");
  const errText = String(err.stderr ?? "") + raw;
  if (TRANSIENT.test(errText)) {
    stop(2, [`⛔ ${TAG}: NOT JUDGED — advisory endpoint failed (transient): ${errText.slice(0, 300)}`]);
  }
  if (!raw.trim()) {
    stop(3, [`⛔ ${TAG}: NOT JUDGED — npm audit printed nothing: ${errText.slice(0, 300)}`]);
  }
}
// A transient registry failure always reaches the catch above (npm exits non-zero), so from here
// on a malformed or error-carrying report is a broken input, not a retryable one.
let report;
try {
  report = JSON.parse(raw);
} catch {
  stop(3, [`⛔ ${TAG}: NOT JUDGED — npm audit output is not JSON: ${raw.slice(0, 300)}`]);
}
// npm reports its own failures as JSON with `error` and no `vulnerabilities` — never read as empty.
const vulns = report?.vulnerabilities;
if (!vulns || typeof vulns !== "object") {
  const why = report?.error ? `: ${String(report.message ?? JSON.stringify(report.error)).slice(0, 300)}` : "";
  stop(3, [`⛔ ${TAG}: NOT JUDGED — npm audit JSON carries no "vulnerabilities" object${why}`]);
}

// ── match ─────────────────────────────────────────────────────────────────────
/** Does the advisory's vulnerable range contain this version? Unreadable range or version ⇒ true. */
function rangeHits(range, version) {
  if (typeof range !== "string" || !semver.valid(version) || !semver.validRange(range)) return true;
  return semver.satisfies(version, range, { includePrerelease: true });
}

const blocking = [];
const belowBar = [];
let vulnerableNames = 0;
for (const [name, info] of Object.entries(vulns)) {
  vulnerableNames += 1;
  // Only a package's OWN advisories (`via` objects) count; a carrier lists bare names there, and
  // the package it carries is judged under its own entry.
  const own = (info?.via ?? []).filter((v) => v && typeof v === "object");
  const hits = (info?.nodes ?? []).filter((n) => byLockPath.has(n));
  if (hits.length === 0) continue;
  for (const adv of own) {
    const affected = hits.filter((h) => rangeHits(adv.range, byLockPath.get(h).version));
    if (affected.length === 0) continue; // the advisory hits another copy of this name, not the bundled one
    const line =
      `${name} — ${adv.severity ?? "?"} · ${String(adv.title ?? "").slice(0, 80)} · ` +
      `${adv.url ?? "no url"} · range ${adv.range ?? "?"} · bundled at ` +
      affected.map((h) => `${h}@${byLockPath.get(h).version}`).join(", ");
    (BLOCKING.has(String(adv.severity)) ? blocking : belowBar).push(line);
  }
}

// ⚠ Report the size of the input beside the finding count: "0 over 33 bundled packages" and
// "0 because nothing matched anything" must not print the same.
console.log(
  `${TAG}: bundled packages ${byLockPath.size} · vulnerable names in the root lock ${vulnerableNames} · ` +
    `bundled advisories high+ ${blocking.length} · below high ${belowBar.length}`,
);
for (const l of belowBar) console.log(`   · below the bar (not blocking): ${l}`);

if (blocking.length > 0) {
  console.error(
    `\n❌ ${TAG}: ${blocking.length} high/critical advisory(ies) on code bundled into the published CLI.` +
      "\n   These packages are devDependencies only because esbuild bundles them — they DO ship.",
  );
  for (const l of blocking) console.error(`   ⛔ ${l}`);
  console.error("\n   Fix: bump the package (npm update --package-lock-only <name>), then rebuild the CLI.");
  process.exit(1);
}
console.log(`✅ ${TAG}: no high or critical advisory on the ${byLockPath.size} bundled package(s).`);
