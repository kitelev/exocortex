/**
 * The mount-pipeline context of a vault (RFC daa1988f Ф1, req 5822b8f4): the
 * vault's watermark store, and the store of its audience when the vault is
 * registered in the device store — otherwise `null` (mount from the network,
 * through the same staging, lock and watermark steps) — and the repository
 * audience rule every mount checks first (req f4d7a278).
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FileWatermarkStore,
  WATERMARK_STORE_FILENAME,
  checkRepositoryAudience,
  repositoryAudienceKey,
} from "@kitelev/exocortex-core";
import { nodeWatermarkFileIO } from "../../commands/exosync-sync.js";
import {
  nodeStoreSha1,
  registryVaultPath,
  resolveStoreRoot,
  storeContext,
  type StoreContext,
} from "./cliStore.js";
import type { MountAudienceGate, MountPipelineContext } from "./mountPipeline.js";

/**
 * The audience gate of `vault` (req f4d7a278): the declarations are read at
 * every check — a declaration made while a profile switch runs applies to its
 * next mount — and a file that cannot be read refuses. `audience` is the
 * vault's, `null` for a vault outside the store (it cannot mount a declared
 * repository).
 */
export function repositoryAudienceGate(
  store: StoreContext,
  vault: string,
  audience: string | null,
  registryProblem?: string,
): MountAudienceGate {
  return {
    async check(host, owner, repo) {
      checkRepositoryAudience({
        repository: repositoryAudienceKey(host, owner, repo),
        allowed: await store.registry.repositoryAudiences(host, owner, repo),
        audience,
        vault,
        ...(registryProblem !== undefined ? { registryProblem } : {}),
      });
    },
  };
}

/** The vault's ExoSync watermark store (same file `exosync` reads and writes). */
export function nodeWatermarkStore(
  vaultPath: string,
  configDir = ".obsidian",
): FileWatermarkStore {
  return new FileWatermarkStore(
    nodeWatermarkFileIO(
      join(
        vaultPath,
        configDir,
        "plugins",
        "exocortex",
        WATERMARK_STORE_FILENAME,
      ),
    ),
  );
}

export async function mountPipelineContext(
  vaultPath: string,
  opts: {
    env?: NodeJS.ProcessEnv;
    log?: (line: string) => void;
    configDir?: string;
    storeRoot?: string;
  } = {},
): Promise<Omit<MountPipelineContext, "mountBaseStore">> {
  const env = opts.env ?? process.env;
  const ctx = storeContext(resolveStoreRoot(opts.storeRoot, env), undefined, env);
  // A registry that cannot be read must not stop a mount of an undeclared
  // repository: it mounts from the network, as a vault outside the store does
  // — and, like one, it has no audience for a declared repository.
  let registryProblem: string | undefined;
  const audience = await ctx.registry
    .audienceOf(registryVaultPath(vaultPath))
    .catch((err: unknown) => {
      registryProblem = err instanceof Error ? err.message : String(err);
      opts.log?.(
        `[mount] store registry unreadable (${registryProblem}) — the vault is treated as outside the store`,
      );
      return null;
    });
  if (audience !== null)
    opts.log?.(
      `[mount] vault is in the "${audience}" store — revisions come from ${ctx.root}`,
    );
  return {
    vaultPath,
    watermarkStore: nodeWatermarkStore(vaultPath, opts.configDir),
    assertWatermarksReadable: async () => {
      const file = join(vaultPath, opts.configDir ?? ".obsidian", "plugins", "exocortex", WATERMARK_STORE_FILENAME);
      try {
        JSON.parse(await readFile(file, "utf8"));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new Error(`mount: the watermark file ${file} cannot be read (${err instanceof Error ? err.message : String(err)}) — nothing was mounted`);
      }
    },
    store: audience !== null ? ctx.open(audience) : null,
    audienceGate: repositoryAudienceGate(ctx, vaultPath, audience, registryProblem),
    sha1: nodeStoreSha1,
    ...(opts.log !== undefined ? { log: opts.log } : {}),
  };
}
