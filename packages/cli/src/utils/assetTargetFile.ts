import * as fs from "fs";
import * as path from "path";

/** The one capability the check needs from the vault adapter: its walk. */
export interface WalkedFiles {
  getAllFiles(): ReadonlyArray<{ path: string }>;
}

/**
 * Bug 8898e792 — why a FILE named as the target of `card` / `resolve-buttons`
 * is not a vault asset, or `null` when it is one.
 *
 * An asset is a file the vault loader loads, and the loader loads exactly the
 * paths of `FileSystemVaultAdapter.getAllFiles()` — the full parse walks it,
 * and the cache (`--use-cache`) walks a `FileSystemVaultAdapter` on the same
 * root. So the final answer is MEMBERSHIP in that walk, derived rather than
 * re-stated: it refuses, among others, a path through a folder link the walk
 * does not follow (a link to an ancestor of the vault, a link below a followed
 * link, a hidden folder) — there the file read would be outside the vault.
 *
 * Two cheap reasons come first, so the common refusals need no walk and say
 * what is wrong:
 * - a symbolic link to a file — the walk never follows file links, whatever
 *   their target (inside the vault or outside it);
 * - a name not ending in `.md` (case-sensitive, as the walk's filter):
 *   `x.png`, `board.canvas`, `README`, `Upper.MD`.
 *
 * Existence and the file/folder kind are judged by the callers before this.
 */
export function nonAssetFileReason(
  vault: WalkedFiles,
  vaultRoot: string,
  vaultRelative: string,
): string | null {
  let isLink = false;
  try {
    isLink = fs.lstatSync(path.join(vaultRoot, vaultRelative)).isSymbolicLink();
  } catch {
    // Gone since the caller's check: the membership test below refuses it.
  }
  if (isLink) {
    return "a symbolic link, not a vault asset file";
  }
  if (!vaultRelative.endsWith(".md")) {
    return "not a .md file";
  }
  if (!vault.getAllFiles().some((file) => file.path === vaultRelative)) {
    return "not a file the vault loader reads";
  }
  return null;
}
