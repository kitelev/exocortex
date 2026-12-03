import esbuild from "esbuild";
import { readFileSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { deriveBundledPackages } from "../../scripts/lib/cli-bundled-packages.mjs";

const CLI_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CLI_DIR, "../..");

const packageJson = JSON.parse(readFileSync("./package.json", "utf-8"));

const banner = `// ${packageJson.name} v${packageJson.version}
// ${packageJson.description}
// License: ${packageJson.license}
`;

const prod = process.argv[2] === "production";

const result = await esbuild.build({
  absWorkingDir: CLI_DIR,
  // The metafile is how dist/bundled-packages.json is DERIVED (RFC f4218cfc): the CLI declares
  // no runtime dependencies, so the build itself is the only honest record of what ships.
  metafile: true,
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  outfile: "dist/index.js",
  banner: {
    js: banner,
  },
  minify: prod,
  sourcemap: !prod,
  treeShaking: true,
  keepNames: true,
  external: [
    // Node.js built-ins (not bundled)
    "fs",
    "path",
    "os",
    "util",
    "events",
    "stream",
    "readline",
    "child_process",
    "crypto",
    "url",
    "http",
    "https",
    "net",
    "tls",
    "zlib",
    "buffer",
    "string_decoder",
    "assert",
    "tty",
    "constants",
    "module",
    "worker_threads",
    "perf_hooks",
    "async_hooks",
    "v8",
    "vm",
    "inspector",
    "process",
  ],
  define: {
    "process.env.NODE_ENV": prod ? '"production"' : '"development"',
    "__CLI_VERSION__": JSON.stringify(packageJson.version),
  },
  logLevel: "info",
});

// What the published bundle actually contains, with versions and lockfile paths. It ships in the
// tarball (`files` includes dist), so "which version of X does this CLI run" is answered by one
// file of the INSTALLED package — not by a node_modules tree that never matched the bundle.
// ⛔ deriveBundledPackages throws on an empty metafile: an empty list must not be written as
// "nothing bundled", the bundled-package audit (scripts/check-bundled-audit.mjs) would read it as clean.
const bundled = deriveBundledPackages(result.metafile, {
  workingDir: CLI_DIR,
  repoRoot: REPO_ROOT,
  selfPath: "packages/cli",
});
writeFileSync(
  resolve(CLI_DIR, "dist/bundled-packages.json"),
  JSON.stringify(
    {
      $comment:
        "Packages bundled into dist/index.js, derived from the esbuild metafile at build time. " +
        "The CLI declares no runtime dependencies: these are the versions it runs. A package that " +
        "ships its own dependencies pre-bundled (glob inlines minimatch) appears once, by itself.",
      cli: { name: packageJson.name, version: packageJson.version },
      packages: bundled,
    },
    null,
    2,
  ) + "\n",
);

console.log(
  `✅ CLI built successfully (${prod ? "production" : "development"}); ` +
    `${bundled.length} bundled package(s) → dist/bundled-packages.json`,
);
