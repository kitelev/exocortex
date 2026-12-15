/**
 * `exocortex-cli store` — the device store of asset-space revisions
 * (RFC daa1988f Ф1, req 842520ce): `fetch`, `stats`, `verify`, `gc`.
 *
 * The store lives in `~/.exocortex/store` (`--store-root` /
 * `EXOCORTEX_STORE_ROOT` relocate it), one root per audience. A vault is
 * bound to its audience on its first `fetch --audience <name>`; the binding
 * never changes afterwards.
 */

import { Command } from "commander";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_STORE_HOST,
  GitHubRemoteRepository,
  MOUNT_BASE_STORE_FILENAME,
  WATERMARK_STORE_FILENAME,
  formatRevisionKey,
  redactTokens,
  type GcRoot,
  type RemoteRepository,
} from "@kitelev/exocortex-core";
import { RestPushService } from "../services/RestPushService.js";
import {
  gitLabMountRemote,
  gitLabMountToken,
  resolveMountPlatform,
} from "../services/platformMount.js";
import {
  audienceForVault,
  fetchIntoStore,
  resolveStoreRoot,
  storeContext,
  type StoreContext,
} from "../services/store/cliStore.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import {
  InvalidArgumentsError,
  VaultNotFoundError,
} from "../utils/errors/index.js";

/** Archive size cap of a fetch — the same 50 MB the mount path uses. */
export const STORE_FETCH_MAX_BYTES = 50 * 1024 * 1024;

/** Revisions per repository `gc` keeps besides the vaults' roots. */
export const STORE_GC_DEFAULT_KEEP = 2;

export interface StoreCommonOptions {
  storeRoot?: string;
  json?: boolean;
}

export interface StoreFetchOptions extends StoreCommonOptions {
  vault: string;
  ref?: string;
  audience?: string;
  platform?: string;
  token?: string;
  tokenFromGh?: boolean;
}

export interface StoreScopeOptions extends StoreCommonOptions {
  vault?: string;
  audience?: string;
}

export interface StoreGcOptions extends StoreScopeOptions {
  keep?: string;
  dryRun?: boolean;
  configDir?: string;
}

export interface StoreDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** `gh auth token` runner for `--token-from-gh` (tests). */
  ghToken?: () => string;
  /** The remote of a fetch (tests); default — built from the URL. */
  remoteFor?: (target: {
    host: string;
    owner: string;
    repo: string;
  }) => RemoteRepository;
}

// The GitHub address is derived from the platform constant, never spelled
// out (RFC abf58840 §Ч4, req 7bc5b61e).
const GITHUB_HOST_PATTERN = DEFAULT_STORE_HOST.replace(
  /[.*+?^${}()|[\]\\]/g,
  "\\$&",
);
const GITHUB_REPO = new RegExp(
  `^(?:https://${GITHUB_HOST_PATTERN}/)?([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\\.git)?/?$`,
);

/** Where `repo` lives: a GitHub `owner/repo` or URL, or a GitLab project URL. */
export function parseStoreRepoArg(
  repo: string,
  platform: string | undefined,
): { host: string; owner: string; repo: string; gitlab: boolean } {
  if (platform === "gitlab") {
    const target = resolveMountPlatform(repo, "gitlab");
    if (target === null) {
      throw new InvalidArgumentsError(
        `--platform gitlab needs a https://<host>/<group>/<repo> URL, got ${redactTokens(repo)}`,
      );
    }
    return {
      host: target.host.toLowerCase(),
      owner: target.owner,
      repo: target.repo,
      gitlab: true,
    };
  }
  if (platform !== undefined && platform !== "github") {
    throw new InvalidArgumentsError(
      `--platform must be github or gitlab, got "${platform}"`,
    );
  }
  const m = GITHUB_REPO.exec(repo.trim());
  if (m === null) {
    throw new InvalidArgumentsError(
      `expected owner/repo or https://${DEFAULT_STORE_HOST}/<owner>/<repo>, got ${redactTokens(repo)}`,
    );
  }
  return { host: DEFAULT_STORE_HOST, owner: m[1], repo: m[2], gitlab: false };
}

function vaultOrThrow(vault: string | undefined): string {
  if (vault === undefined || vault.length === 0)
    throw new InvalidArgumentsError("--vault is required");
  const abs = resolve(vault);
  if (!existsSync(abs)) throw new VaultNotFoundError(abs);
  // The registry keys a vault by its real path: a symlinked or differently
  // cased path must not bind the same vault a second time.
  return realpathSync(abs);
}

/** The audiences a scope option selects: one, or every one the store knows. */
async function audiencesInScope(
  ctx: StoreContext,
  opts: StoreScopeOptions,
): Promise<string[]> {
  if (opts.audience !== undefined) return [opts.audience];
  if (opts.vault !== undefined) {
    const vault = vaultOrThrow(opts.vault);
    const a = await ctx.registry.audienceOf(vault);
    if (a === null)
      throw new InvalidArgumentsError(
        `vault ${vault} is not registered in the store (run store fetch with --audience first)`,
      );
    return [a];
  }
  const set = new Set<string>();
  for (const v of await ctx.registry.list()) set.add(v.audience);
  for (const e of await ctx.fs.list(ctx.root)) {
    if (e.kind === "dir" && e.name !== "snapshots" && !e.name.startsWith("."))
      set.add(e.name);
  }
  return [...set].sort();
}

export async function runStoreFetch(
  repoArg: string,
  opts: StoreFetchOptions,
  deps: StoreDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const out =
    deps.stdout ?? ((t: string): void => void process.stdout.write(t));
  const err =
    deps.stderr ?? ((t: string): void => void process.stderr.write(t));
  const vault = vaultOrThrow(opts.vault);
  const target = parseStoreRepoArg(repoArg, opts.platform);
  const ctx = storeContext(resolveStoreRoot(opts.storeRoot, env));
  const audience = await audienceForVault(ctx, vault, opts.audience);
  if (audience === null) {
    throw new InvalidArgumentsError(
      `vault ${vault} is not registered in the store — pass --audience <name> to bind it (nothing was fetched)`,
    );
  }
  const remote =
    deps.remoteFor?.(target) ?? buildRemote(target, opts, env, deps);
  const ref = opts.ref ?? "main";
  err(
    `[store] fetching ${target.host}/${target.owner}/${target.repo}@${ref} into the "${audience}" store\n`,
  );
  const result = await fetchIntoStore({
    store: ctx.open(audience),
    remote,
    host: target.host,
    owner: target.owner,
    repo: target.repo,
    ref,
    maxBytes: STORE_FETCH_MAX_BYTES,
  });
  const summary = {
    audience,
    revision: formatRevisionKey(result.key),
    stored: result.created,
    downloaded: result.downloaded,
    files: result.manifest.files.length,
    written: result.written,
    ...(result.clonedFrom !== undefined
      ? { clonedFrom: result.clonedFrom }
      : {}),
  };
  if (opts.json === true) {
    out(JSON.stringify(summary, null, 2) + "\n");
  } else if (!result.created) {
    out(`✓ already stored: ${summary.revision} (${summary.files} files)\n`);
  } else {
    out(
      `✓ stored ${summary.revision} (${summary.files} files, ${summary.written} written${result.clonedFrom !== undefined ? `, cloned from ${result.clonedFrom.slice(0, 7)}` : ""})\n`,
    );
  }
  return 0;
}

function buildRemote(
  target: { host: string; owner: string; repo: string; gitlab: boolean },
  opts: StoreFetchOptions,
  env: NodeJS.ProcessEnv,
  deps: StoreDeps,
): RemoteRepository {
  if (target.gitlab) {
    const gl = { host: target.host, owner: target.owner, repo: target.repo };
    const token = gitLabMountToken(gl, { token: opts.token }, env);
    return gitLabMountRemote(gl, token, deps.fetchImpl);
  }
  const token =
    opts.tokenFromGh === true
      ? (deps.ghToken ?? ((): string => RestPushService.resolveGhToken()))()
      : opts.token || env.GITHUB_TOKEN || env.GH_TOKEN || undefined;
  const service = new RestPushService({
    ...(token !== undefined ? { token } : {}),
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
  });
  return new GitHubRemoteRepository({
    transport: service.transport(),
    owner: target.owner,
    repo: target.repo,
    redact: (m) => service.redact(m),
  });
}

export async function runStoreStats(
  opts: StoreScopeOptions,
  deps: StoreDeps = {},
): Promise<number> {
  const out =
    deps.stdout ?? ((t: string): void => void process.stdout.write(t));
  const ctx = storeContext(
    resolveStoreRoot(opts.storeRoot, deps.env ?? process.env),
  );
  const rows = [];
  for (const audience of await audiencesInScope(ctx, opts))
    rows.push(await ctx.open(audience).stats());
  if (opts.json === true) {
    out(JSON.stringify({ root: ctx.root, audiences: rows }, null, 2) + "\n");
    return 0;
  }
  out(`Store ${ctx.root}\n`);
  if (rows.length === 0) out("  (empty)\n");
  for (const r of rows) {
    out(
      `  ${r.audience}: ${r.repositories} repositories, ${r.revisions} revisions, ${r.files} files, ${formatBytes(r.bytes)}${r.tempDirs > 0 ? `, ${r.tempDirs} interrupted build(s)` : ""}\n`,
    );
  }
  return 0;
}

export async function runStoreVerify(
  opts: StoreScopeOptions,
  deps: StoreDeps = {},
): Promise<number> {
  const out =
    deps.stdout ?? ((t: string): void => void process.stdout.write(t));
  const ctx = storeContext(
    resolveStoreRoot(opts.storeRoot, deps.env ?? process.env),
  );
  const reports = [];
  for (const audience of await audiencesInScope(ctx, opts)) {
    for (const r of await ctx.open(audience).verifyAll())
      reports.push({ audience, ...r });
  }
  const bad = reports.filter((r) => !r.ok);
  if (opts.json === true) {
    out(
      JSON.stringify(
        {
          root: ctx.root,
          revisions: reports.length,
          problems: bad.length,
          reports,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    for (const r of bad) {
      out(`✗ ${r.audience} ${r.key}\n`);
      for (const p of r.mismatched) out(`    altered: ${p}\n`);
      for (const p of r.missing) out(`    missing: ${p}\n`);
      for (const p of r.extra) out(`    extra:   ${p}\n`);
    }
    out(
      `${bad.length === 0 ? "✓" : "✗"} ${reports.length} revision(s) checked, ${bad.length} with problems\n`,
    );
  }
  return bad.length === 0 ? 0 : 1;
}

/**
 * Revisions registered vaults still need: each vault's watermark
 * (`lastSyncedSha`) and mount base, read from its device-local ExoSync files.
 * An absent file contributes nothing; a file that cannot be read or parsed
 * refuses the gc — removing what a vault records is not undoable. A mount
 * base without a watermark of its repository carries no host: it protects
 * the repository on every host.
 */
export function gcRootsOfVault(
  vault: string,
  configDir = ".obsidian",
): GcRoot[] {
  const dir = join(vault, configDir, "plugins", "exocortex");
  const roots: GcRoot[] = [];
  const readRepos = (file: string): Record<string, unknown> => {
    const abs = join(dir, file);
    let text: string;
    try {
      text = readFileSync(abs, "utf8");
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return {};
      throw new Error(
        `store gc: cannot read ${abs} (${(e as Error).message}) — nothing removed`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(
        `store gc: ${abs} is not valid JSON (${(e as Error).message}) — nothing removed`,
      );
    }
    const repos = (parsed as { repos?: unknown } | null)?.repos;
    if (repos === null || typeof repos !== "object" || Array.isArray(repos)) {
      throw new Error(
        `store gc: ${abs} has no "repos" object — nothing removed`,
      );
    }
    return repos as Record<string, unknown>;
  };
  const hostByRepo = new Map<string, string>();
  for (const [repoKey, rec] of Object.entries(
    readRepos(WATERMARK_STORE_FILENAME),
  )) {
    const r = rec as { lastSyncedSha?: unknown; host?: unknown };
    const [ownerRepo] = repoKey.split("#");
    const [owner, repo] = ownerRepo.split("/");
    if (
      owner === undefined ||
      repo === undefined ||
      typeof r.lastSyncedSha !== "string"
    )
      continue;
    const host =
      typeof r.host === "string" && r.host.length > 0
        ? r.host
        : DEFAULT_STORE_HOST;
    hostByRepo.set(ownerRepo, host);
    roots.push({ host, owner, repo, sha: r.lastSyncedSha });
  }
  for (const [repoKey, sha] of Object.entries(
    readRepos(MOUNT_BASE_STORE_FILENAME),
  )) {
    const [ownerRepo] = repoKey.split("#");
    const [owner, repo] = ownerRepo.split("/");
    if (owner === undefined || repo === undefined || typeof sha !== "string")
      continue;
    roots.push({ host: hostByRepo.get(ownerRepo) ?? "", owner, repo, sha });
  }
  return roots;
}

export async function runStoreGc(
  opts: StoreGcOptions,
  deps: StoreDeps = {},
): Promise<number> {
  const out =
    deps.stdout ?? ((t: string): void => void process.stdout.write(t));
  const keep =
    opts.keep === undefined ? STORE_GC_DEFAULT_KEEP : Number(opts.keep);
  if (!Number.isInteger(keep) || keep < 0)
    throw new InvalidArgumentsError(
      `--keep must be a non-negative integer, got "${opts.keep}"`,
    );
  const ctx = storeContext(
    resolveStoreRoot(opts.storeRoot, deps.env ?? process.env),
  );
  const results = [];
  const vaults = await ctx.registry.list();
  const audiences = await audiencesInScope(ctx, opts);
  // Every root is read before anything is removed: one unreadable vault
  // file refuses the whole run.
  const rootsBy = new Map(
    audiences.map((audience) => [
      audience,
      vaults
        .filter((v) => v.audience === audience)
        .flatMap((v) => gcRootsOfVault(v.vault, opts.configDir)),
    ]),
  );
  for (const audience of audiences) {
    const roots = rootsBy.get(audience) ?? [];
    const report = await ctx
      .open(audience)
      .gc({ roots, keep, dryRun: opts.dryRun === true });
    results.push({ audience, ...report });
  }
  if (opts.json === true) {
    out(
      JSON.stringify(
        {
          root: ctx.root,
          dryRun: opts.dryRun === true,
          keep,
          audiences: results,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }
  const verb = opts.dryRun === true ? "would remove" : "removed";
  for (const r of results) {
    for (const k of r.removed) out(`  ${verb}: ${r.audience} ${k}\n`);
    for (const t of r.tempRemoved) out(`  ${verb} interrupted build: ${t}\n`);
    for (const t of r.orphansRemoved)
      out(`  ${verb} tree without a manifest: ${t}\n`);
    for (const t of r.leasesRemoved) out(`  ${verb} stale lease: ${t}\n`);
    out(
      `${r.audience}: kept ${r.kept.length}, ${verb} ${r.removed.length}${r.leased.length > 0 ? `, ${r.leased.length} in use by a running mount` : ""}\n`,
    );
  }
  return 0;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function withCommon(cmd: Command): Command {
  return cmd
    .option(
      "--store-root <path>",
      "Store root (default: EXOCORTEX_STORE_ROOT or ~/.exocortex/store)",
    )
    .option("--json", "Machine-readable output");
}

export function storeCommand(): Command {
  const store = new Command("store").description(
    "The device store of asset-space revisions (one root per audience): fetch, stats, verify, gc",
  );

  withCommon(
    store
      .command("fetch <repo>")
      .description(
        "Store a revision of a repository (owner/repo, a GitHub URL, or a GitLab URL with --platform gitlab)",
      )
      .requiredOption(
        "--vault <path>",
        "Vault whose audience store receives the revision",
      )
      .option("--ref <ref>", "Branch or full commit sha", "main")
      .option(
        "--audience <name>",
        "Bind an unregistered vault to this audience (a registered one must match)",
      )
      .option("--platform <name>", "github (default) or gitlab")
      .option(
        "--token <pat>",
        "Token (GitHub: or GITHUB_TOKEN / GH_TOKEN; GitLab: or GITLAB_TOKEN)",
      )
      .option("--token-from-gh", "Read the GitHub token from `gh auth token`"),
  ).action(async (repo: string, opts: StoreFetchOptions) => {
    try {
      process.exitCode = await runStoreFetch(repo, opts);
    } catch (error) {
      ErrorHandler.handle(error as Error);
    }
  });

  withCommon(
    store
      .command("stats")
      .description("Repositories, revisions, files and size per audience")
      .option("--vault <path>", "Only the audience of this vault")
      .option("--audience <name>", "Only this audience"),
  ).action(async (opts: StoreScopeOptions) => {
    try {
      process.exitCode = await runStoreStats(opts);
    } catch (error) {
      ErrorHandler.handle(error as Error);
    }
  });

  withCommon(
    store
      .command("verify")
      .description(
        "Re-hash every stored file against its manifest (exit 1 on any problem)",
      )
      .option("--vault <path>", "Only the audience of this vault")
      .option("--audience <name>", "Only this audience"),
  ).action(async (opts: StoreScopeOptions) => {
    try {
      process.exitCode = await runStoreVerify(opts);
    } catch (error) {
      ErrorHandler.handle(error as Error);
    }
  });

  withCommon(
    store
      .command("gc")
      .description(
        "Remove revisions no registered vault records (watermark, mount base) beyond the newest --keep per repository",
      )
      .option("--vault <path>", "Only the audience of this vault")
      .option("--audience <name>", "Only this audience")
      .option(
        "--keep <n>",
        `Newest revisions kept per repository (default ${STORE_GC_DEFAULT_KEEP})`,
      )
      .option("--dry-run", "List what would be removed, remove nothing")
      .option(
        "--config-dir <dir>",
        "Vault config dir holding the ExoSync files",
        ".obsidian",
      ),
  ).action(async (opts: StoreGcOptions) => {
    try {
      process.exitCode = await runStoreGc(opts);
    } catch (error) {
      ErrorHandler.handle(error as Error);
    }
  });

  return store;
}
