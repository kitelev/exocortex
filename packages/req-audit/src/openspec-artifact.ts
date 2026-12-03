#!/usr/bin/env node
/**
 * Runnable entry of the CI OpenSpec artifact (RFC `5e1cd48e` §«Этап 1», CI;
 * reqs `ad69513f-4822-4ebe-9b32-fccf31536a61` and
 * `19b8d64c-74f1-4004-8591-e019138d4da7`). Logic lives in `openspecArtifact.ts`.
 *
 * @example
 *   npx tsx packages/req-audit/src/openspec-artifact.ts build --reqs "$RUNNER_TEMP/reqs" --out "$RUNNER_TEMP/openspec-artifact" --gate soft
 *   npx tsx packages/req-audit/src/openspec-artifact.ts poll [--force]       # prints name=, repos=, build=
 *   npx tsx packages/req-audit/src/openspec-artifact.ts clone --to "$RUNNER_TEMP/reqs"
 */
import { resolve } from "path";
import { DECLARED_REQS_ASSETSPACES } from "./audit.js";
import {
  artifactName,
  artifactOnMain,
  buildArtifact,
  cloneCorpus,
  publish,
  remoteHeads,
  type Gate,
} from "./openspecArtifact.js";

const USAGE = `openspec-artifact — the OpenSpec artifact of CI (RFC 5e1cd48e)

  build --reqs <dir> --out <dir> --gate soft|hard [--expect a,b]
        build with \`requirements-audit openspec\`, check with the pinned
        validator, cross-check the counts, write the artifact directory.
        Exit: 0 ok or refused under soft; 1 refused under hard, or invalid;
        2 broken tool/input or usage.
  poll [--force]
        print name=<artifact>, repos=<declared>, build=true|false — false when
        main already has an unexpired artifact of the remote state.
  clone --to <dir>
        shallow anonymous clones of the declared reqs assetspaces.`;

/**
 * One line to stdout. `process.stdout.write`, not `console.log`: the repo's
 * eslint config forbids console logging in package sources, and this tool's
 * stdout is its product (`poll` feeds $GITHUB_OUTPUT).
 */
function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

function take(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
  return value;
}

function checkFlags(argv: string[], allowed: string[]): void {
  for (const arg of argv) {
    if (arg.startsWith("--") && !allowed.includes(arg)) throw new Error(`Unknown option: ${arg}`);
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "build") {
      checkFlags(rest, ["--reqs", "--out", "--gate", "--expect"]);
      const reqs = take(rest, "--reqs");
      const out = take(rest, "--out");
      const gate = take(rest, "--gate");
      if (!reqs || !out) throw new Error("build needs --reqs and --out");
      if (gate !== "soft" && gate !== "hard") throw new Error(`--gate must be soft or hard, got ${gate ?? "nothing"}`);
      const expectRaw = take(rest, "--expect");
      const expect = expectRaw?.split(",").map((n) => n.trim()).filter((n) => n.length > 0);
      const summary = await buildArtifact({ reqs, out, gate: gate as Gate, expect });
      publish(summary, resolve(out));
      const counts = summary.build
        ? `${summary.build.requirements}/${summary.build.activeRequirements} compiled, ${summary.build.scenarios} scenario(s)`
        : "no build";
      const line = `OpenSpec artifact: ${summary.verdict} (gate ${summary.gate}, exit ${summary.exitCode}) — ${summary.name ?? "no name"}; ${counts}`;
      if (summary.exitCode === 0) print(`${summary.verdict === "ok" ? "✅" : "⚠️"} ${line}`);
      else console.error(`❌ ${line}`);
      for (const p of summary.problems) console.error(`  - ${p}`);
      if (summary.verdict === "refused" && summary.build) {
        console.error(`  build refused: ${summary.build.refusals.length} problem(s) — see the artifact`);
      }
      return summary.exitCode;
    }
    if (command === "poll") {
      checkFlags(rest, ["--force"]);
      const heads = await remoteHeads(DECLARED_REQS_ASSETSPACES);
      const name = artifactName(heads);
      const seen = rest.includes("--force") ? false : await artifactOnMain(name);
      print(`name=${name}`);
      print(`repos=${DECLARED_REQS_ASSETSPACES.join(",")}`);
      print(`build=${seen ? "false" : "true"}`);
      console.error(
        seen
          ? `poll: ${name} is already built on main — nothing to do`
          : `poll: ${name} has no artifact on main — build`,
      );
      return 0;
    }
    if (command === "clone") {
      checkFlags(rest, ["--to"]);
      const to = take(rest, "--to");
      if (!to) throw new Error("clone needs --to");
      await cloneCorpus(resolve(to), DECLARED_REQS_ASSETSPACES);
      return 0;
    }
    if (command === "-h" || command === "--help") {
      print(USAGE);
      return 0;
    }
    throw new Error(`Unknown command: ${command ?? "(none)"}`);
  } catch (error) {
    console.error(`❌ ${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
}

void main().then((code) => {
  process.exitCode = code;
});
