/**
 * cli-bundled-packages.mjs — which npm packages esbuild put INSIDE the CLI bundle.
 *
 * RFC f4218cfc (req 4eaceacd). `packages/cli` is bundled into one file and declares no runtime
 * dependencies, so the manifest no longer says what the published CLI runs. This module derives
 * that from the build itself — the esbuild metafile — instead of from a hand-written list: a list
 * kept by hand drifts from the bundle silently, a list read off the metafile cannot.
 *
 * Consumers:
 *   · packages/cli/esbuild.config.mjs        — writes dist/bundled-packages.json (ships in the tarball)
 *   · scripts/assert-cli-self-contained.mjs   — axis 3 (engines of every bundled package)
 *   · scripts/check-bundled-audit.mjs         — the npm-audit-exocortex job's audit of bundled lockfile nodes
 *
 * ⚠ "Bundled package" means a package esbuild resolved as a separate module. A package whose own
 * dist file already inlines its dependencies (glob 14's `dist/esm/index.min.js` carries minimatch,
 * brace-expansion, path-scurry and minipass) appears once, by itself: the inlined copies are not
 * modules esbuild saw, nor lockfile nodes of this repository.
 *
 * ⛔ The OUTPUT inputs (`bytesInOutput > 0`) are read, not the metafile's top-level `inputs`: the
 * latter lists every file esbuild LOADED, including modules tree-shaken out of the bundle entirely.
 * A package that contributes zero bytes is not shipped and must not be reported as bundled.
 */
import { readFileSync } from "node:fs";
import { resolve, relative, sep } from "node:path";

const NM = "node_modules/";

/**
 * The lockfile path of the package that owns a repo-relative file path, or null when the file
 * does not live inside a package directory we can name.
 *   node_modules/ora/index.js                         → node_modules/ora
 *   packages/cli/node_modules/glob/dist/esm/index.js  → packages/cli/node_modules/glob
 *   node_modules/@scope/name/lib/x.js                 → node_modules/@scope/name
 *   packages/core/dist/index.js                       → packages/core   (workspace member)
 */
export function owningPackagePath(repoRelPath) {
  const p = repoRelPath.split(sep).join("/");
  const at = p.lastIndexOf(NM);
  if (at !== -1) {
    const rest = p.slice(at + NM.length).split("/");
    const name = rest[0]?.startsWith("@") ? `${rest[0]}/${rest[1] ?? ""}` : rest[0];
    if (!name || name.endsWith("/")) return null;
    return p.slice(0, at + NM.length) + name;
  }
  const ws = /^(packages\/[^/]+)\//.exec(p);
  return ws ? ws[1] : null;
}

/**
 * Derive the bundled-package list from an esbuild metafile.
 *
 * @param {object} metafile   esbuild `result.metafile`
 * @param {object} opts
 * @param {string} opts.workingDir  esbuild absWorkingDir (metafile paths are relative to it)
 * @param {string} opts.repoRoot    repository root (lockfile paths are relative to it)
 * @param {string} opts.selfPath    lockfile path of the package being built (excluded)
 * @param {(dir: string) => object} [opts.readManifest]  injectable for tests
 * @returns {{ name: string, version: string, lockPath: string, engines: string|null, workspace: boolean, bytes: number }[]}
 * @throws when the metafile has no output or the output lists no inputs — an empty list must
 *   never be written as "nothing is bundled" (it would read as a clean audit downstream).
 */
export function deriveBundledPackages(metafile, opts) {
  const { workingDir, repoRoot, selfPath } = opts;
  const readManifest =
    opts.readManifest ??
    ((dir) => JSON.parse(readFileSync(resolve(repoRoot, dir, "package.json"), "utf8")));

  const outputs = Object.values(metafile?.outputs ?? {});
  if (outputs.length === 0) {
    throw new Error("esbuild metafile has no outputs — was the build run with metafile: true?");
  }
  const bytesByPackage = new Map();
  let inputCount = 0;
  for (const out of outputs) {
    for (const [inputPath, info] of Object.entries(out.inputs ?? {})) {
      inputCount += 1;
      if (!info || !(info.bytesInOutput > 0)) continue;
      const rel = relative(repoRoot, resolve(workingDir, inputPath));
      const owner = owningPackagePath(rel);
      if (!owner || owner === selfPath) continue;
      bytesByPackage.set(owner, (bytesByPackage.get(owner) ?? 0) + info.bytesInOutput);
    }
  }
  if (inputCount === 0) {
    throw new Error("esbuild metafile output lists no inputs — refusing to write an empty bundled list");
  }

  const list = [];
  for (const [lockPath, bytes] of bytesByPackage) {
    const manifest = readManifest(lockPath);
    list.push({
      name: manifest.name,
      version: manifest.version,
      lockPath,
      engines: manifest.engines?.node ?? null,
      workspace: !lockPath.includes(NM),
      bytes,
    });
  }
  list.sort((a, b) => (a.lockPath < b.lockPath ? -1 : a.lockPath > b.lockPath ? 1 : 0));
  return list;
}

/**
 * The lowest Node version a range admits — the same reading as archgate CI-002 (lower bounds
 * only; a disjunction's floor is the minimum across branches). Returns null when the range names
 * no version.
 */
export function lowestAdmitted(range) {
  if (!range) return null;
  let lowest = null;
  for (const branch of String(range).split("||")) {
    const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(branch);
    if (!m) continue;
    const v = [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)];
    if (lowest === null || compareVersions(v, lowest) < 0) lowest = v;
  }
  return lowest;
}

export function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
