/**
 * Jest transform for ESM-only dependencies loaded by CommonJS test runs.
 *
 * `uuid` ships ESM only since v12 (`"type": "module"`, no `require`
 * condition in `exports`). Up to uuid 11 the tests resolved a CommonJS build;
 * from 13/14 on, every suite that imports `uuid` (directly or through core
 * services) fails to load with «Must use import to load ES Module».
 *
 * Un-ignoring the package in `transformIgnorePatterns` is not enough on its
 * own:
 *   - a config whose `transform` matches only `.ts`/`.tsx` never transforms
 *     the package's `.js` files at all;
 *   - a bare `babel-jest` entry does nothing useful either: babel resolves
 *     `babel.config.js` from its `cwd`, which jest sets to the package
 *     `rootDir` (`packages/<name>`), so the repo-root config with
 *     `@babel/preset-env` is never found and ESM syntax survives.
 *
 * Hence the entry carries its own preset and ignores config files, so the
 * result does not depend on where jest is started from.
 *
 * Usage in a jest config (key order matters — jest takes the first match,
 * so spread this BEFORE any catch-all `.js` entry):
 *
 *   transformIgnorePatterns: [esmDependenciesIgnorePattern()],
 *   transform: { ...esmDependencyTransform, "^.+\\.ts$": "ts-jest" },
 */

/** Packages that are ESM-only and must be compiled to CommonJS for jest. */
const ESM_DEPENDENCIES = ["uuid"];

const babelOptions = {
  babelrc: false,
  configFile: false,
  presets: [["@babel/preset-env", { targets: { node: "current" } }]],
};

const esmDependencyTransform = {
  [`/node_modules/(${ESM_DEPENDENCIES.join("|")})/.+\\.js$`]: [
    "babel-jest",
    babelOptions,
  ],
};

/**
 * Pattern for `transformIgnorePatterns`: ignore node_modules except the ESM
 * dependencies above (and any extra package names passed in).
 */
function esmDependenciesIgnorePattern(extra = []) {
  return `node_modules/(?!(${[...extra, ...ESM_DEPENDENCIES].join("|")})/)`;
}

module.exports = {
  ESM_DEPENDENCIES,
  esmDependencyTransform,
  esmDependenciesIgnorePattern,
};
