/**
 * The repositories a vault already holds, and the check that a vault holds
 * none declared for other audiences before it is bound to one (req f4d7a278).
 *
 * Without it the rule has a way around: `store unbind --force` and then
 * `store bind` under another audience would leave a repository mounted
 * legitimately into a work vault inside a vault of a personal audience.
 *
 * A repository counts when the vault holds a watermark of it (the record names
 * its host), a folder `assetspaces/<owner>/<repo>`, or a parked copy of one
 * under `.exocortex/parked/`. A folder without a watermark is read as a
 * repository on the default host.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_STORE_HOST,
  PARKED_ROOT,
  repositoryAudienceKey,
} from "@kitelev/exocortex-core";
import type { StoreContext } from "./cliStore.js";
import { nodeWatermarkStore } from "./mountContext.js";

export interface HeldRepository {
  host: string;
  owner: string;
  repo: string;
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** Every repository `vault` holds, by its canonical key; sorted. */
export async function repositoriesOfVault(
  vault: string,
  configDir = ".obsidian",
): Promise<HeldRepository[]> {
  const held = new Map<string, HeldRepository>();
  const byPair = new Set<string>();
  const add = (host: string, owner: string, repo: string): void => {
    let key: string;
    try {
      key = repositoryAudienceKey(host, owner, repo);
    } catch {
      return; // not a repository name (a stray folder)
    }
    if (!held.has(key)) held.set(key, { host, owner, repo });
    byPair.add(`${owner}/${repo}`.toLowerCase());
  };
  const records = await nodeWatermarkStore(vault, configDir)
    .getAll()
    .catch(() => ({}));
  for (const [repoKey, record] of Object.entries(records)) {
    const m = /^([^/#]+)\/([^/#]+)#/.exec(repoKey);
    if (m !== null) add(record.host ?? DEFAULT_STORE_HOST, m[1], m[2]);
  }
  for (const base of [join(vault, "assetspaces"), join(vault, PARKED_ROOT)]) {
    if (!existsSync(base)) continue;
    for (const owner of subdirs(base)) {
      for (const repo of subdirs(join(base, owner))) {
        if (!byPair.has(`${owner}/${repo}`.toLowerCase()))
          add(DEFAULT_STORE_HOST, owner, repo);
      }
    }
  }
  return [...held.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, r]) => r);
}

/**
 * Refuse to bind `vault` to `audience` while it holds a repository declared
 * for other audiences; the refusal names each one.
 */
export async function assertVaultFitsAudience(
  ctx: StoreContext,
  vault: string,
  audience: string,
): Promise<void> {
  const foreign: string[] = [];
  for (const r of await repositoriesOfVault(vault)) {
    const allowed = await ctx.registry.repositoryAudiences(
      r.host,
      r.owner,
      r.repo,
    );
    if (allowed !== null && !allowed.includes(audience)) {
      foreign.push(
        `${repositoryAudienceKey(r.host, r.owner, r.repo)} (declared for ${allowed.map((a) => `"${a}"`).join(", ")})`,
      );
    }
  }
  if (foreign.length > 0) {
    throw new Error(
      `store: the vault ${vault} holds ${foreign.length === 1 ? "a repository" : "repositories"} declared for other audiences, so it cannot be bound to "${audience}": ${foreign.join("; ")} — remove ${foreign.length === 1 ? "it" : "them"} from the vault first`,
    );
  }
}
