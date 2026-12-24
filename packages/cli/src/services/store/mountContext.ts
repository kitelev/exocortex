/**
 * The mount-pipeline context of a vault (RFC daa1988f Ф1, req 5822b8f4): the
 * vault's watermark store, and the store of its audience when the vault is
 * registered in the device store — otherwise `null` (mount from the network,
 * through the same staging, lock and watermark steps).
 */

import { join } from "node:path";
import {
  FileWatermarkStore,
  WATERMARK_STORE_FILENAME,
} from "@kitelev/exocortex-core";
import { nodeWatermarkFileIO } from "../../commands/exosync-sync.js";
import {
  nodeStoreSha1,
  registryVaultPath,
  resolveStoreRoot,
  storeContext,
} from "./cliStore.js";
import type { MountPipelineContext } from "./mountPipeline.js";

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
  const ctx = storeContext(
    resolveStoreRoot(opts.storeRoot, opts.env ?? process.env),
  );
  // A registry that cannot be read must not stop a mount: it mounts from the
  // network, as a vault outside the store does.
  const audience = await ctx.registry
    .audienceOf(registryVaultPath(vaultPath))
    .catch((err: unknown) => {
      opts.log?.(
        `[mount] store registry unreadable (${err instanceof Error ? err.message : String(err)}) — the vault is treated as outside the store`,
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
    store: audience !== null ? ctx.open(audience) : null,
    sha1: nodeStoreSha1,
    ...(opts.log !== undefined ? { log: opts.log } : {}),
  };
}
