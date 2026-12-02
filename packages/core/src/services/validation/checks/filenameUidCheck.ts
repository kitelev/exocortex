import type { CheckContext, CheckFinding } from "../types";
import { readUid } from "../frontmatterRefs";

/** A canonical UUID (8-4-4-4-12 hex), the whole basename — case-insensitive. */
const UUID_BASENAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Basename of a vault-relative path without the trailing `.md`. */
function basenameWithoutMd(path: string): string {
  const slash = path.lastIndexOf("/");
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

/**
 * filename-uid check (RFC dc99ef69, step 1): a UUID-named file (`<UUID>.md`)
 * whose `exo__Asset_uid` declares a DIFFERENT uid. Such a file breaks the
 * UID-canon contract: Obsidian and the graph converter resolve `[[uid]]` by
 * filename and miss the asset, while `resolve` and write-time validation find
 * it by the declared uid (#4543, #4630; the 01.07 sync rewrote 326 uids this
 * way).
 *
 * Out of scope by construction: non-UUID filenames (daily `YYYY-MM-DD`, weekly
 * `YYYY-Www`, legacy names — RFC step 2 decides on those) and assets without a
 * uid. The compare is case-insensitive: the same uid in another case is the
 * same identity, not a finding.
 *
 * Pure over the warm one-pass asset array (path + frontmatter); never re-reads
 * files, needs no triple-store — runs identically on CLI, desktop and mobile.
 */
export function filenameUidCheck(ctx: CheckContext): CheckFinding[] {
  const findings: CheckFinding[] = [];
  for (const asset of ctx.assets) {
    const stem = basenameWithoutMd(asset.path);
    if (!UUID_BASENAME.test(stem)) continue; // non-UUID names: not this check
    const uid = readUid(asset.frontmatter);
    if (uid === null) continue; // no declared uid: nothing to contradict
    if (uid.toLowerCase() === stem.toLowerCase()) continue;
    findings.push({
      path: asset.path,
      message: `filename uid "${stem}" differs from exo__Asset_uid "${uid}"`,
    });
  }
  // Code-unit order, like uidUniquenessCheck (locale-independent).
  findings.sort((a, b) => {
    const pa = a.path ?? "";
    const pb = b.path ?? "";
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
  return findings;
}
