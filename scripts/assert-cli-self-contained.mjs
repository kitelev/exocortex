#!/usr/bin/env node
/**
 * assert-cli-self-contained.mjs — the published CLI must run without node_modules.
 *
 * RFC f4218cfc · req 4eaceacd-c639-47d5-b11d-d90dfb5e43a7. `packages/cli` is bundled by esbuild
 * into `dist/index.js` and declares NO runtime dependencies: an install fetches the CLI alone. That
 * is only true while the bundle carries everything it loads, so this script — run by the CLI's own
 * `build` script, which `npm run build` (root) and `prepublishOnly` both go through — fails the
 * build the moment it stops being true. It also takes over, for the CLI, the job archgate CI-002
 * used to do through `dependencies` (engines of what the CLI runs).
 *
 *   Axis 1  every require / __require / import() in the bundle is a string literal naming a Node
 *           built-in. Anything else is named in the failure.
 *   Axis 2  a copy of the bundle, placed in a temporary directory with no node_modules on any
 *           ancestor, runs `--version`: exit 0 and the package.json version in the output.
 *           A canary first proves the directory is isolated (`require('commander')` must fail
 *           there) — otherwise the run could borrow a module and pass for the wrong reason.
 *   Axis 3  the engines.node floor of every bundled package (dist/bundled-packages.json, derived
 *           from the esbuild metafile) is not above the CLI's own floor.
 *
 * Usage: node scripts/assert-cli-self-contained.mjs [--cli-dir <packages/cli>]
 * Exit:  0 self-contained · 1 a violation (named) · 2 an input is missing or unreadable.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, lowestAdmitted } from "./lib/cli-bundled-packages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argIdx = process.argv.indexOf("--cli-dir");
const CLI_DIR =
  argIdx !== -1 && process.argv[argIdx + 1]
    ? resolve(process.argv[argIdx + 1])
    : resolve(HERE, "../packages/cli");

const TAG = "[cli-self-contained]";

function broken(msg) {
  console.error(`❌ ${TAG} NOT JUDGED: ${msg}`);
  process.exit(2);
}

function readJson(path, what) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return broken(`cannot read ${what} ${path}: ${err.message}`);
  }
}

const bundlePath = join(CLI_DIR, "dist/index.js");
const manifest = readJson(join(CLI_DIR, "package.json"), "manifest");
const bundledList = readJson(join(CLI_DIR, "dist/bundled-packages.json"), "bundled list");
let code;
try {
  code = readFileSync(bundlePath, "utf8");
} catch (err) {
  broken(`cannot read bundle ${bundlePath}: ${err.message}`);
}

const failures = [];

// ── Axis 0: the manifest declares nothing to install ────────────────────────
// The point of the change. A runtime dependency re-added by a bump PR would quietly bring back
// the install of packages the bundle never loads.
for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
  const names = Object.keys(manifest[field] ?? {});
  if (names.length > 0) {
    failures.push(
      `${field} is not empty (${names.join(", ")}): the CLI is a bundle — declare build inputs in devDependencies`,
    );
  }
}

// ── Axis 1: only literal Node built-ins are loaded at runtime ────────────────
const BUILTINS = new Set(builtinModules);
const isBuiltin = (id) => BUILTINS.has(id.startsWith("node:") ? id.slice(5) : id);
// `(?<![\w$.])` keeps `foo.require(`, `myrequire(` out; `__require(` is esbuild's ESM shim.
const CALL = /(?<![\w$.])(__require|require|import)\s*\(\s*/g;
let calls = 0;
const offenders = new Map();
for (let m; (m = CALL.exec(code)); ) {
  calls += 1;
  const after = code.slice(CALL.lastIndex, CALL.lastIndex + 200);
  const lit = /^(["'`])([^"'`\\]*)\1\s*[),]/.exec(after);
  let key;
  if (!lit || (lit[1] === "`" && lit[2].includes("${"))) {
    key = `${m[1]}(<non-literal: ${after.slice(0, 40).replace(/\s+/g, " ")}>)`;
  } else if (!isBuiltin(lit[2])) {
    key = `${m[1]}("${lit[2]}")`;
  } else {
    continue;
  }
  offenders.set(key, (offenders.get(key) ?? 0) + 1);
}
if (calls === 0) {
  // A bundle with zero module loads is not a Node CLI we built — the scan read the wrong file.
  broken(`no require/import call found in ${bundlePath}; the scan cannot have read the CLI bundle`);
}
for (const [k, n] of offenders) {
  failures.push(`bundle loads a module that is not a Node built-in: ${k} ×${n}`);
}

// ── Axis 3: bundled packages do not need a newer Node than the CLI promises ──
const packages = Array.isArray(bundledList?.packages) ? bundledList.packages : null;
if (!packages || packages.length === 0) {
  broken("dist/bundled-packages.json lists no packages — the build must derive it from the esbuild metafile");
}
const ours = lowestAdmitted(manifest.engines?.node);
if (ours === null) {
  failures.push("packages/cli/package.json declares no engines.node — nothing to compare the bundled packages with");
} else {
  for (const p of packages) {
    const theirs = lowestAdmitted(p.engines);
    if (theirs !== null && compareVersions(theirs, ours) > 0) {
      failures.push(
        `bundled package ${p.name}@${p.version} (${p.lockPath}) requires engines.node ${p.engines} ` +
          `(floor ${theirs.join(".")}), above the CLI's ${manifest.engines.node} (floor ${ours.join(".")})`,
      );
    }
  }
}

// ── Axis 2: the bundle starts with no node_modules anywhere above it ─────────
const sandbox = mkdtempSync(join(tmpdir(), "cli-self-contained-"));
try {
  for (let dir = sandbox; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules"))) {
      broken(`cannot isolate: ${join(dir, "node_modules")} exists above the sandbox ${sandbox}`);
    }
    if (dir === parse(dir).root) break;
  }
  const copy = join(sandbox, "index.js");
  copyFileSync(bundlePath, copy);
  const env = { ...process.env };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;

  const canary = spawnSync(process.execPath, ["-e", "require('commander')"], {
    cwd: sandbox,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (canary.status === 0) {
    broken(`the sandbox is not isolated: require('commander') succeeded in ${sandbox}`);
  }

  const run = spawnSync(process.execPath, [copy, "--version"], {
    cwd: sandbox,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
  if (run.status !== 0) {
    failures.push(
      `the bundle does not start without node_modules: \`node index.js --version\` exited ` +
        `${run.status ?? run.signal} — ${out.split("\n").slice(0, 3).join(" | ")}`,
    );
  } else if (!out.includes(manifest.version)) {
    failures.push(
      `the bundle started without node_modules but printed "${out.slice(0, 80)}", not ${manifest.version}`,
    );
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`❌ ${TAG} the CLI bundle is not self-contained:`);
  for (const f of failures) console.error(`   ⛔ ${f}`);
  process.exit(1);
}
console.log(
  `✅ ${TAG} ${calls} module load(s), all Node built-ins; --version ${manifest.version} runs ` +
    `without node_modules; ${packages.length} bundled package(s) within engines.node ${manifest.engines.node}.`,
);
