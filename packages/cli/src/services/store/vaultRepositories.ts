/**
 * The repositories a vault already holds, and the check that a vault holds
 * none declared for other audiences before it is bound to one (req f4d7a278).
 *
 * Without it the rule has a way around: `store unbind --force` and then
 * `store bind` under another audience would leave a repository mounted
 * legitimately into a work vault inside a vault of a personal audience.
 *
 * A repository is held when its folder exists — a `.gitmodules` entry whose
 * path is present (any layout, `--folder` included), a folder
 * `assetspaces/<owner>/<repo>`, or a parked copy under `.exocortex/parked/`. A
 * watermark or a `.gitmodules` entry whose folder is gone (both outlive an
 * unmount) is not. The identity comes from the `.gitmodules` URL (host,
 * owner, repo), else from the folder's watermark; a folder of unknown host is
 * matched against the declarations of every host — a false refusal is safer
 * than a pass. A watermark file that cannot be read refuses the check.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  GITHUB_HOST,
  PARKED_ROOT,
  WATERMARK_STORE_FILENAME,
  repositoryAudienceKey,
} from "@kitelev/exocortex-core";
import type { StoreContext } from "./cliStore.js";

export interface HeldRepository {
  /** `null` — the host is unknown (no `.gitmodules` entry, no watermark). */
  host: string | null;
  owner: string;
  repo: string;
  /** Where it was found, for the refusal: the folder and the record naming it. */
  source: string;
}

/** Subfolders of `dir`, a link to a folder included. */
function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => {
        if (e.name.startsWith(".")) return false;
        if (e.isDirectory()) return true;
        if (!e.isSymbolicLink()) return false;
        try {
          return statSync(join(dir, e.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** `owner/repo` (lower-cased) → host of each watermark record. */
function watermarkHosts(vault: string, configDirs: string[]): Map<string, string> {
  const hosts = new Map<string, string>();
  for (const configDir of configDirs) {
    const file = join(vault, configDir, "plugins", "exocortex", WATERMARK_STORE_FILENAME);
    if (!existsSync(file)) continue;
    let repos: Record<string, { host?: unknown }>;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { repos?: unknown };
      repos =
        raw !== null && typeof raw === "object" && raw.repos !== null && typeof raw.repos === "object"
          ? (raw.repos as Record<string, { host?: unknown }>)
          : {};
    } catch (err) {
      throw new Error(
        `store: the watermark ${file} cannot be read (${err instanceof Error ? err.message : String(err)}), so the repositories this vault holds are unknown — fix it before binding the vault`,
      );
    }
    for (const [repoKey, record] of Object.entries(repos)) {
      const m = /^([^/#]+)\/([^/#]+)#/.exec(repoKey);
      if (m === null) continue;
      const host =
        record !== null && typeof record === "object" && typeof record.host === "string"
          ? record.host
          : GITHUB_HOST;
      hosts.set(`${m[1]}/${m[2]}`.toLowerCase(), host);
    }
  }
  return hosts;
}

/** GitHub's host for GitHub or a subdomain of it (any port); other hosts as written. */
function normalHost(host: string): string {
  const h = host.replace(/\.$/, "").toLowerCase();
  const name = h.replace(/:\d+$/, "");
  return name === GITHUB_HOST || name.endsWith(`.${GITHUB_HOST}`) ? GITHUB_HOST : h;
}

/** Every `.gitmodules` entry: its folder (vault-relative) and the repository its URL names. */
function gitmodulesEntries(
  vault: string,
): Array<{ path: string; host: string; owner: string; repo: string }> {
  const file = join(vault, ".gitmodules");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(
      `store: ${file} cannot be read (${err instanceof Error ? err.message : String(err)}), so the repositories this vault holds are unknown — fix it before binding the vault`,
    );
  }
  const out: Array<{ path: string; host: string; owner: string; repo: string }> = [];
  for (const section of text.split(/^\s*\[submodule /m)) {
    const p = /^\s*path\s*=\s*"?([^"\s;#]+)"?/m.exec(section);
    const u = /^\s*url\s*=\s*"?([^"\s;#]+)"?/m.exec(section);
    if (p === null || u === null) continue;
    let host: string;
    let rest: string;
    try {
      const url = new URL(u[1]);
      host = url.host;
      rest = url.pathname;
    } catch {
      const scp = /^[^@\s]+@([^:\s]+):(.+)$/.exec(u[1]);
      if (scp === null) continue;
      host = scp[1];
      rest = scp[2];
    }
    const segs = rest.replace(/\.git\/?$/i, "").split("/").filter((x) => x.length > 0);
    if (segs.length < 2) continue;
    out.push({
      path: p[1],
      host: normalHost(host),
      owner: segs[segs.length - 2],
      repo: segs[segs.length - 1],
    });
  }
  return out;
}

/** Every repository `vault` holds, sorted by its identity. */
export function repositoriesOfVault(
  vault: string,
  configDir = ".obsidian",
): HeldRepository[] {
  const fromWatermark = watermarkHosts(
    vault,
    configDir === ".obsidian" ? [configDir] : [configDir, ".obsidian"],
  );
  const held = new Map<string, HeldRepository>();
  for (const e of gitmodulesEntries(vault)) {
    const parked = e.path.startsWith("assetspaces/")
      ? join(PARKED_ROOT, e.path.slice("assetspaces/".length))
      : null;
    const where = existsSync(join(vault, e.path))
      ? e.path
      : parked !== null && existsSync(join(vault, parked))
        ? parked
        : null;
    if (where === null) continue; // unmounted: the entry stays as an address book
    const id = `${e.host}/${e.owner}/${e.repo}`.toLowerCase();
    if (!held.has(id))
      held.set(id, { host: e.host, owner: e.owner, repo: e.repo, source: `${where} (.gitmodules)` });
  }
  for (const base of ["assetspaces", PARKED_ROOT]) {
    if (!existsSync(join(vault, base))) continue;
    for (const owner of subdirs(join(vault, base))) {
      for (const repo of subdirs(join(vault, base, owner))) {
        // Judged by its own name too, whatever a .gitmodules entry says of it
        // (a stale entry must not hide the folder): a false refusal is safer.
        const rel = `${base}/${owner}/${repo}`;
        const pair = `${owner}/${repo}`.toLowerCase();
        const host = fromWatermark.get(pair) ?? null;
        const id = `${host ?? "?"}/${pair}`;
        if (!held.has(id))
          held.set(id, {
            host,
            owner,
            repo,
            source: host !== null ? `${rel} (watermark)` : `${rel} (folder)`,
          });
      }
    }
  }
  return [...held.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, r]) => r);
}

/**
 * Refuse to bind `vault` to `audience` while it holds a repository declared
 * for other audiences; the refusal names each one and where it was found.
 */
export async function assertVaultFitsAudience(
  ctx: StoreContext,
  vault: string,
  audience: string,
): Promise<void> {
  const held = repositoriesOfVault(vault);
  if (held.length === 0) return;
  const declarations = await ctx.registry.listRepositories();
  const foreign = new Map<string, string>();
  for (const r of held) {
    let keys: string[];
    if (r.host !== null) {
      try {
        keys = [repositoryAudienceKey(r.host, r.owner, r.repo)];
      } catch {
        continue; // not a repository name (a stray folder)
      }
    } else {
      // Unknown host: every declared repository of this owner/repo counts.
      const tail = `/${r.owner}/${r.repo}`.toLowerCase();
      keys = declarations.map((d) => d.repository).filter((k) => k.endsWith(tail));
    }
    for (const key of keys) {
      const d = declarations.find((x) => x.repository === key);
      if (d !== undefined && !d.audiences.includes(audience) && !foreign.has(key)) {
        foreign.set(
          key,
          `${key} (declared for ${d.audiences.map((a) => `"${a}"`).join(", ")}; found at ${r.source})`,
        );
      }
    }
  }
  if (foreign.size > 0) {
    const list = [...foreign.values()];
    throw new Error(
      `store: the vault ${vault} holds ${list.length === 1 ? "a repository" : "repositories"} declared for other audiences, so it cannot be bound to "${audience}": ${list.join("; ")} — remove ${list.length === 1 ? "it" : "them"} from the vault first`,
    );
  }
}
