import { Command } from "commander";
import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { derivePath, redactTokens } from "@kitelev/exocortex-core";
import { BootstrapAssetSpaceService } from "../services/BootstrapAssetSpaceService.js";
import {
  checkExpectedHostForMount,
  checkGitHubMountHost,
  gitLabMountRemote,
  gitLabMountToken,
  checkPullOnlyListForMount,
  pullOnlyRepoOf,
  recordExpectedHost,
  recordPullOnlyRepo,
  resolveMountPlatform,
} from "../services/platformMount.js";
import { nodeMountBaseStore } from "./exosync-sync.js";
import { mountPipelineContext } from "../services/store/mountContext.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { InvalidArgumentsError, VaultNotFoundError } from "../utils/errors/index.js";

export interface AssetSpaceAddOptions {
  vault: string;
  url: string;
  folder?: string;
  ref?: string;
  json?: boolean;
  token?: string;
  /** `github` (default) or `gitlab` — RFC abf58840 Ф3, req 10ae04a4. */
  platform?: string;
  /** Mark the mounted repository pull-only (req ee0da967). */
  pullOnly?: boolean;
}

/** Injection points of {@link runAssetSpaceAdd} (tests). */
export interface AssetSpaceAddDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

/**
 * Resolve the vault-relative mount path for `assetspace-add` (#3538).
 *
 * Defaults to the canonical Maven path `assetspaces/<owner>/<repo>` — the SAME
 * path `bootstrap` (`bootstrap.ts`) and `apply-profile`
 * (`CliApplyProfileService`) derive via `derivePath`. Aligning here closes the
 * latent double-mount gap: a flat `assetspaces/<name>` folder is not recognised
 * as materialised by `apply-profile` (which checks the canonical `derivePath`),
 * so the same AssetSpace UID would re-mount at the Maven path.
 *
 * An explicit `--folder` override still maps to the flat `assetspaces/<folder>`
 * (the documented manual escape hatch). Falls back to the flat
 * `deriveFolderName` only when the URL is un-derivable (`derivePath` → null),
 * mirroring `bootstrap.ts`'s `?? "assetspaces/exo"` fallback.
 *
 * @returns A vault-relative path rooted at `assetspaces/` (never absolute).
 */
export function resolveAddAssetSpacePath(
  url: string,
  folderOverride?: string,
): string {
  if (folderOverride !== undefined && folderOverride.length > 0) {
    return `assetspaces/${folderOverride}`;
  }
  return (
    derivePath(url) ??
    `assetspaces/${BootstrapAssetSpaceService.deriveFolderName(url)}`
  );
}

/**
 * `exocortex assetspace-add`
 *
 * Phase 6.3 CLI Add AssetSpace per RFC 13da049f.
 *
 * Adds a single AssetSpace к existing vault by GitHub URL. Pulls tarball,
 * extracts к `assetspaces/<folder>/`, updates `.gitmodules`. Idempotent on
 * `.gitmodules` — re-running с same URL is no-op for the registry entry.
 *
 * Default folder name derived from URL: `exoas-pmbok` → `pmbok` (strips
 * `exoas-` prefix). Override с `--folder`.
 */
export function assetSpaceAddCommand(): Command {
  return new Command("assetspace-add")
    .description(
      "Phase 6.3: add single AssetSpace к existing vault by public GitHub URL. Pulls tarball, extracts к assetspaces/<folder>/, updates .gitmodules.",
    )
    .requiredOption("--vault <path>", "Path к target vault")
    .requiredOption(
      "--url <url>",
      "Public GitHub URL для the AssetSpace (e.g. https://github.com/kitelev/exoas-pmbok-ontology)",
    )
    .option(
      "--folder <name>",
      "Local folder name под assetspaces/. Defaults к URL-derived (strips exoas- prefix)",
    )
    .option("--ref <branch>", "Branch ref к pull from", "main")
    .option(
      "--token <pat>",
      "GitHub PAT for private repos (or env GITHUB_TOKEN / GH_TOKEN). Optional — anonymous for public repos. With --platform gitlab: the GitLab token (or env GITLAB_TOKEN), required.",
    )
    .option(
      "--platform <platform>",
      "github (default) or gitlab — a self-hosted GitLab project https://<host>/<group>/<repo>",
    )
    .option(
      "--pull-only",
      "Reader mode: list the mounted repository in .exocortex/exosync-pull-only — exosync never pushes it, pull restores its local edits",
      false,
    )
    .option("--json", "Emit result as JSON", false)
    .action(async (options: AssetSpaceAddOptions) => {
      try {
        process.exit(await runAssetSpaceAdd(options));
      } catch (e) {
        ErrorHandler.handle(e as Error);
      }
    });
}

/**
 * The body of `exocortex assetspace-add`; returns the exit code, throws on a
 * refusal (the command hands it to ErrorHandler). The GitHub path is the
 * historical one; `--platform gitlab` mounts through the GitLab provider.
 */
export async function runAssetSpaceAdd(
  options: AssetSpaceAddOptions,
  deps: AssetSpaceAddDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((t: string): void => void process.stdout.write(t));
  const stderr = deps.stderr ?? ((t: string): void => void process.stderr.write(t));
  if (!options.vault) {
    throw new InvalidArgumentsError("--vault is required");
  }
  if (!options.url) {
    throw new InvalidArgumentsError("--url is required");
  }
  const vaultPath = resolve(options.vault);
  if (!existsSync(vaultPath)) {
    throw new VaultNotFoundError(vaultPath);
  }

  // RFC abf58840 Ф3 — the platform of the bare URL, the device's expected
  // host and the token are all decided before the first request.
  const gitlab = resolveMountPlatform(options.url, options.platform);
  const hostCheck =
    gitlab !== null ? checkExpectedHostForMount(vaultPath, gitlab.host) : null;
  if (gitlab === null) checkGitHubMountHost(vaultPath);
  // req ee0da967 — the reader-mode line is decided before the first request too.
  const pullOnlyRepo = options.pullOnly === true ? pullOnlyRepoOf(options.url, gitlab) : null;
  if (pullOnlyRepo !== null) checkPullOnlyListForMount(vaultPath);
  const gitlabToken =
    gitlab !== null ? gitLabMountToken(gitlab, options, env) : undefined;

  // Token precedence: --token flag > GITHUB_TOKEN env > GH_TOKEN env.
  // `||` (not `??`) so an empty-string env var (`GITHUB_TOKEN=""`) falls
  // through to the next source instead of pinning anonymous mode.
  // All-empty → undefined → anonymous mode (public repos), unchanged.
  const token =
    gitlab !== null
      ? gitlabToken
      : options.token || env.GITHUB_TOKEN || env.GH_TOKEN || undefined;
  // #3590 — record the mounted commit SHA as the first-sync 3-way merge
  // base (same device-local file `exosync sync` reads).
  const svc = new BootstrapAssetSpaceService({
    token,
    mountBaseStore: nodeMountBaseStore(vaultPath),
    // RFC daa1988f Ф1 — staging, vault lock, watermark last; the device store
    // when the vault is registered in it.
    pipeline: await mountPipelineContext(vaultPath, { env, log: (l) => stderr(`${l}\n`) }),
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const ref = options.ref ?? "main";
  // #3538: default to the canonical Maven path `assetspaces/<owner>/<repo>`
  // (parity with bootstrap + apply-profile). `--folder` still overrides to
  // a flat `assetspaces/<folder>`.
  const assetspaceRel = resolveAddAssetSpacePath(options.url, options.folder);
  const targetDir = join(vaultPath, assetspaceRel);

  stderr(`[assetspace-add] Pulling ${redactTokens(options.url)}@${ref} → ${assetspaceRel}/...\n`);
  const result =
    gitlab !== null
      ? await svc.pullAssetSpaceFromRemote(
          gitLabMountRemote(gitlab, gitlabToken!, deps.fetchImpl),
          gitlab.owner,
          gitlab.repo,
          ref,
          targetDir,
          gitlab.host,
        )
      : await svc.pullAssetSpace(options.url, ref, targetDir);
  const gitmodulesResult = svc.ensureGitmodulesEntry(
    vaultPath,
    assetspaceRel,
    options.url,
  );
  if (gitlab !== null && hostCheck?.writeAfter === true) {
    recordExpectedHost(vaultPath, gitlab.host);
  }
  if (pullOnlyRepo !== null) {
    const mark = recordPullOnlyRepo(vaultPath, pullOnlyRepo.owner, pullOnlyRepo.repo);
    stderr(
      `[assetspace-add] reader mode: ${pullOnlyRepo.owner}/${pullOnlyRepo.repo} ${mark === "added" ? "listed in" : "already in"} .exocortex/exosync-pull-only — exosync never pushes it\n`,
    );
  }

  if (options.json) {
    stdout(
      JSON.stringify(
        {
          vault: vaultPath,
          folder: assetspaceRel,
          url: options.url,
          sha: result.sha,
          fileCount: result.fileCount,
          gitmodulesEntryAdded: gitmodulesResult.added,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    stdout(`\n✓ AssetSpace added\n`);
    stdout(`  Folder: ${assetspaceRel}\n`);
    stdout(`  URL: ${options.url}\n`);
    stdout(`  SHA: ${result.sha} (${result.fileCount} files)\n`);
    stdout(`  .gitmodules: ${gitmodulesResult.added ? "entry added" : "entry already present"}\n`);
  }
  return 0;
}
